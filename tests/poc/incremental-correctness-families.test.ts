import { afterAll, describe, expect, test } from "vitest";
import { LIMITS } from "../../src/compiler/limits.ts";
import {
	edit,
	expectConsumedFamilies,
	kept,
	mark,
	pack,
	rebuild,
	setupIncrementalTests,
} from "./incremental-testing.ts";
import type { FamilyProgram } from "./incremental-testing.ts";
import {
	build,
	buildsNative,
	cleanCopy,
	removeProjects,
	sourceProject,
} from "./support.ts";

afterAll(removeProjects);

describe.skipIf(!buildsNative)("incremental correctness across CLI restarts", () => {
	setupIncrementalTests();

	const commonJsMain =
		"import { use, other } from './use.cjs'\nconsole.log(use(7), other(7))\n";
	const exporting = (a: string, b: string, read: "A" | "B", noise = 1) =>
		`function A(s) { return ${a} }
function B(s) { return ${b} }
exports.read = ${read}
exports.noise = function noise() { return ${noise} }
`;
	const numbers = (
		a: string,
		b: string,
	) => `${kept}export function A(s) { ${mark} return ${a} }
export function B(s) { ${mark} return ${b} }
`;
	const forwarding = (read: "A" | "B") => `import { A, B } from "./numbers.js"
${kept}export function read(s) { ${mark} return ${read}(s) }
`;
	const store = (at: string, noise = 1) => `${kept}export class Store {
	constructor(base) { this.base = base }
	at(i) { ${mark} return ${at} }
	noise() { return ${noise} }
}
`;
	const parsing = (rest = "") => `function A(s) { return Object(s) | 0 }
function B(s) { return \`b\${Object(s)}\` }
exports.read = A
exports.settle = function settle() { Object() }
${rest}`;
	const readingConstants = (range: string) => `import { LIMIT } from "./values.js"
const Range = { ${range} }
export const below = (x) => x < LIMIT
export const special = (x) => x === Range.first || x === Range.last
`;
	const namespaced = (members: string) => `export let amount = 1
export function label() { return "a" + (() => amount)() }
${members}`;
	const scaling = (
		result: string,
		passed = "+i",
		noise = 1,
	) => `${kept}export function scale(a, b) { ${mark} return ${result} }
export function use(i) { ${mark} return scale(${passed}, 2) + 1 }
export function label(i) { ${mark} return [scale(i, 2)] }
export function noise() { return ${noise} }
`;
	const sorting = (order: string, passed = "ascending", noise = 1) => `
function ascending(a, b) { return ${order} }
function descending(a, b) { return b - a }
export function use(list) { return list.sort(${passed}).join() }
export function noise() { return ${noise} }
`;
	const copying = (result: string, noise = 1) => `export function scale(a, b) {
	return ${result}
}
export function use(i) { return [scale(i, 2)] }
export function noise() { return ${noise} }
export class Box { constructor(of) { this.of = of } get(key) { return this.of[key] } }
`;
	/** Too long for a copy unless a constant picks the field, and just short enough to offer one. */
	const picking = (last: string, noise = 1) => `export function pick(record, name) {
	${Array.from({ length: LIMITS.standard.copy / 4 - 3 }, (_, at) => `if (name === "f${at}") return record.f${at}`).join("\n\t")}
	if (name === "from") return record.from
	if (name === "to") return record.to
	if (name === "by") return record.by
	return ${last}
}
export function first(record) { return pick(record, "from") }
export function noise() { return ${noise} }
`;
	const pickingUse = (name: string) => `import { pick } from "./pick.js"
export function use(record) { return pick(record, "${name}") }
export function other(record) { return record.to - 1 }
`;
	const passing = Array.from({ length: 64 }, (_, at) => `by${at}`);
	const passingUse = `import { pick } from "./pick.js"
export function to(record) { return pick(record, "to") }
${passing
	.map((name) => `export function ${name}(record, key) { return pick(record, key) }`)
	.join("\n")}
`;
	const zeroUse = (zero: string) => `import { inverse, same } from "./zero.js"
export function use() { return inverse(${zero}) }
export function back() { return same(${zero}) }
`;
	const making = (
		constructor: string,
		noise = 1,
	) => `${kept}export ${constructor.replace("BODY", `${mark} this.all = [${passing.map((name) => `value.${name}`).join(", ")}]; this.value = value`)}
export function noise() { return ${noise} }
`;
	const wide = Array.from({ length: 12 }, (_, at) => `record.r${at}`).join(" + ");

	const programs: Record<string, FamilyProgram> = {
		"a constructor that a `new` calls itself": {
			files: {
				"main.js": `import { noise } from "./made.js"
import { use } from "./use.js"
const made = use({ by3: 4 })
console.log(noise(), made.value, made.all, made.extra)
`,
				"made.js": making("class Made { constructor(value) { BODY } }"),
				"use.js": `import { Made } from "./made.js"
export function use(value) { return new Made(value) }
`,
			},
			edits: [
				{
					change: "what it stores",
					files: {
						"made.js": making(
							"class Made { constructor(value) { BODY; this.extra = 1 } }",
						),
					},
					emitted: ["made.js#<module>/<class Made>"],
				},
				{
					change: "that it returns an object of its own",
					files: {
						"made.js": making(
							"class Made { constructor(value) { BODY; return { value, all: this } } }",
						),
					},
					emitted: ["made.js#<module>/<class Made>", "use.js#use"],
				},
			],
		},
		"a body that a constant argument shortens": {
			files: {
				"main.js": `import { first, noise } from "./pick.js"
import { other, use } from "./use.js"
const record = { from: 3, to: 7, rest: { kind: 11 }, kind: 5 }
console.log(first(record), noise(), use(record), other(record))
`,
				"pick.js": picking("record.rest[name]"),
				"use.js": pickingUse("to"),
			},
			edits: [
				{
					change: "an unrelated function of the module",
					files: { "pick.js": picking("record.rest[name]", 2) },
					emitted: ["pick.js#noise"],
				},
				{
					change: "the constant argument",
					files: { "use.js": pickingUse("kind") },
					emitted: ["use.js#use"],
				},
				{
					change: "the body",
					files: { "pick.js": picking("record[name]", 2) },
					emitted: ["pick.js#first", "pick.js#pick", "use.js#use"],
				},
				{
					change: "the body, over the size that is copied",
					files: { "pick.js": picking(wide, 2) },
					emitted: ["pick.js#first", "pick.js#pick", "use.js#use"],
				},
				{
					change: "the body, back to one whose products are stored",
					files: { "pick.js": picking("record[name]", 2) },
					emitted: [],
				},
				{
					change: "the body, which now calls itself on one path",
					files: {
						"pick.js": picking('name === "kind" ? pick(record, "to") : record[name]', 2),
					},
					emitted: ["pick.js#first", "pick.js#pick", "use.js#use"],
				},
				{
					// For a caller this equals the earlier body over the size: there is none to
					// copy, and the record of `use.js` still holds that product.
					change: "the body, again over the size that is copied",
					files: { "pick.js": picking(`${wide} + 1`, 2) },
					emitted: ["pick.js#first", "pick.js#pick"],
				},
			],
		},
		"a body that one of many calls copies": {
			files: {
				"main.js": `import * as calls from "./use.js"
import { pass } from "./pass.js"
const record = { from: 3, to: 7, alt: 9, rest: { kind: 11 }, kind: 5 }
console.log(calls.to(record), pass(record, "to"))
for (const name in calls) console.log(name, calls[name](record, "kind"))
`,
				"pass.js": `import { pick } from "./pick.js"
export function pass(record, key) { return pick(record, key) }
`,
				"pick.js": picking("record.rest[name]"),
				"use.js": passingUse,
			},
			edits: [
				{
					change: "the field that a constant argument picks",
					files: {
						"pick.js": picking("record.rest[name]").replace(
							"return record.to",
							"return record.alt",
						),
					},
					emitted: ["pick.js#pick", "use.js#to"],
				},
				{
					change: "the body into one that every call copies",
					files: {
						"pick.js": `export function pick(record, name) { return record[name] }
export function first(record) { return pick(record, "from") }
export function noise() { return 1 }
`,
					},
					emitted: [
						"pass.js#pass",
						"pick.js#pick",
						...["to", ...passing].map((name) => `use.js#${name}`).toSorted(),
					],
				},
				{
					change: "the body back to one that only a constant shortens",
					files: { "pick.js": picking("record.rest[name]") },
					emitted: [],
				},
			],
		},
		"a zero whose sign a copied body shows": {
			files: {
				"main.js": `import { back, use } from "./use.js"
console.log(use(), Object.is(back(), -0))
`,
				"zero.js": `export function inverse(value) { if (value) return value; return 1 / value }
export function same(value) { if (value) return 1; return value }
`,
				"use.js": zeroUse("0"),
			},
			edits: [
				{
					change: "zero to minus zero",
					files: { "use.js": zeroUse("-0") },
					emitted: ["use.js#back", "use.js#use"],
				},
				{
					change: "minus zero to the quotient that is one",
					files: { "use.js": zeroUse("0 / -3") },
					emitted: ["use.js#back", "use.js#use"],
				},
				{
					change: "minus zero back to zero",
					files: { "use.js": zeroUse("0") },
					emitted: [],
				},
			],
		},
		"a body that its callers copied": {
			files: {
				"main.js": `import { noise, use } from "./scale.js"
import { area, other, read } from "./use.js"
console.log(use(7), area(7), other(7), read("a"), noise())
`,
				"scale.js": copying("a * b"),
				"use.js": `import { Box, scale } from "./scale.js"
const box = new Box({ a: 1 })
export function area(i) { return scale(i, 3) - 1 }
export function other(i) { return i - 1 }
export function read(key) { return box.get(key) }
`,
			},
			edits: [
				{
					change: "another function",
					files: { "scale.js": copying("a * b", 2) },
					emitted: ["scale.js#noise"],
				},
				{
					change: "the body",
					files: { "scale.js": copying("a + b", 2) },
					emitted: ["scale.js#scale", "scale.js#use", "use.js#area"],
				},
				{
					change: "only where the body reports a throw",
					files: { "scale.js": copying("  a + b", 2) },
					emitted: ["scale.js#scale", "scale.js#use", "use.js#area"],
				},
				{
					change: "the body into one that is not copied",
					files: { "scale.js": copying("[a, b].reverse().join()", 2) },
					emitted: ["scale.js#scale", "scale.js#use", "use.js#area"],
				},
				{
					change: "a body that is not copied",
					files: { "scale.js": copying("[b, a].reverse().join()", 2) },
					emitted: ["scale.js#scale"],
				},
				{
					change: "a copied method",
					files: {
						"scale.js": copying("[b, a].reverse().join()", 2).replace(
							"this.of[key]",
							'this.of["a"]',
						),
					},
					emitted: ["scale.js#<module>/<get>", "use.js#read"],
				},
			],
		},
		"a CommonJS export": {
			files: {
				"main.js": commonJsMain,
				"parse.cjs": exporting("s | 0", "s | 0", "A"),
				"use.cjs": `const parse = require("./parse.cjs")
exports.use = function use(s) { return parse.read(s) + 1 }
exports.other = function other(s) { return s + 1 }
`,
			},
			edits: [
				{
					change: "another export of the module",
					files: { "parse.cjs": exporting("s | 0", "s | 0", "A", 2) },
					emitted: ["parse.cjs#<commonjs>/noise"],
				},
				{
					change: "the name onto an equal function",
					files: { "parse.cjs": exporting("s | 0", "s | 0", "B", 2) },
					emitted: [
						"parse.cjs#<commonjs>",
						"parse.cjs#<commonjs>/B",
						"use.cjs#<commonjs>/use",
					],
				},
				{
					change: "the function the name reaches",
					files: { "parse.cjs": exporting("s | 0", "`b${s}`", "B", 2) },
					emitted: ["parse.cjs#<commonjs>/B", "use.cjs#<commonjs>/use"],
				},
				{
					change: "the function the name left",
					files: { "parse.cjs": exporting("`a${s}`", "`b${s}`", "B", 2) },
					emitted: [],
				},
			],
		},
		"a result behind an unchanged function": {
			files: {
				"main.js": `import { A } from "./numbers.js"
import { other, use } from "./use.js"
console.log(use(7), other(7), typeof A)
`,
				"numbers.js": numbers("s | 0", "s | 0"),
				"parse.js": forwarding("A"),
				"use.js": `import { read } from "./parse.js"
${kept}export function use(s) { ${mark} return read(s) + 1 }
export function other(s) { return s + 1 }
`,
			},
			edits: [
				{
					change: "the call onto an equal function that no code called",
					files: { "parse.js": forwarding("B") },
					emitted: ["numbers.js#B", "parse.js#read"],
				},
				{
					change: "the function the call reaches",
					files: { "numbers.js": numbers("s | 0", "`b${s}`") },
					emitted: ["numbers.js#B", "use.js#use"],
				},
				{
					change: "the function the call left",
					files: { "numbers.js": numbers("`a${s}`", "`b${s}`") },
					emitted: ["numbers.js#A"],
				},
			],
		},
		"a function that is passed Numbers": {
			files: {
				"main.js": `import { label, noise, use } from "./scale.js"
import { area, other } from "./use.js"
console.log(noise())
for (const i of [7, 12]) console.log(use(i), label(i), area(i), other(i))
`,
				"scale.js": scaling("a * b - 1"),
				"use.js": `import { scale } from "./scale.js"
${kept}export function area(i) { ${mark} return scale(+i, 3) + 1 }
export function other(i) { ${mark} return scale(i, 3) }
`,
			},
			edits: [
				{
					change: "another function",
					files: { "scale.js": scaling("a * b - 1", undefined, 2) },
					emitted: ["scale.js#noise"],
				},
				{
					change: "the body with a result of the same kind",
					files: { "scale.js": scaling("a * b - 2", undefined, 2) },
					emitted: ["scale.js#scale", "scale.js#scale:numbers"],
				},
				{
					change: "the kind of its result",
					files: { "scale.js": scaling("a > 9 ? 'most' : a * b", undefined, 2) },
					emitted: [
						"scale.js#scale",
						"scale.js#scale:numbers",
						"scale.js#use",
						"use.js#area",
					],
				},
				{
					change: "the only caller in its module that passes Numbers",
					files: { "scale.js": scaling("a > 9 ? 'most' : a * b", "i", 2) },
					emitted: ["scale.js#use", "use.js#area"],
				},
				{
					change: "both back to a result that is always a Number",
					files: { "scale.js": scaling("a * b - 2", undefined, 2) },
					emitted: [],
				},
				{
					change: "the kind of its result again",
					files: { "scale.js": scaling("a > 9 ? 'most' : a * b", undefined, 2) },
					emitted: [],
				},
			],
		},
		"a copied body that reads constants": {
			files: {
				"main.js": `import { use } from "./use.js"
console.log(use(20))
`,
				"use.js": `import { below, special } from "./lib.js"
export function use(n) {
	let sum = 0
	for (let i = 0; i < n; i++) sum += (below(i) ? 1 : 0) + (special(i) ? 100 : 0)
	return sum
}
`,
				"lib.js": readingConstants("first: 1, last: 7, toString() { return 'range' }"),
				"values.js": "export const LIMIT = 10\n",
			},
			edits: [
				{
					change: "a constant of a third module",
					files: { "values.js": "export const LIMIT = 12\n" },
					emitted: ["lib.js#below", "use.js#use"],
				},
				{
					change: "an object that becomes constant",
					files: { "lib.js": readingConstants("first: 1, last: 7") },
					emitted: ["lib.js#<module>", "lib.js#special", "use.js#use"],
				},
				{
					change: "a property of the constant object",
					files: { "lib.js": readingConstants("first: 1, last: 8") },
					emitted: ["lib.js#<module>", "lib.js#special", "use.js#use"],
				},
			],
		},
		"members of a namespace import": {
			files: {
				"main.js": `import { use } from "./use.js"
import { through } from "./facade.js"
console.log(use(), through())
`,
				"use.js": `import * as leaf from "./leaf.js"
export function use() { return [leaf.amount, leaf.label(), typeof leaf.extra].join() }
`,
				"facade.js": `import { inner } from "./barrel.js"
export function through() { return [inner.label(), typeof inner.extra].join() }
`,
				"barrel.js": `export * as inner from "./leaf.js"
`,
				"leaf.js": namespaced(""),
			},
			edits: [
				{
					change: "a member that appears",
					files: { "leaf.js": namespaced("export const extra = 2\n") },
					emitted: ["facade.js#through", "main.js#<main>", "use.js#use"],
				},
				{
					change: "a member that becomes a function",
					files: { "leaf.js": namespaced("export function extra() {}\n") },
					emitted: ["facade.js#through", "leaf.js#extra", "main.js#<main>", "use.js#use"],
				},
				{
					change: "a method that looks at its receiver",
					files: {
						"leaf.js": `export let amount = 1
export function label() { return typeof this }
`,
					},
					emitted: ["facade.js#through", "leaf.js#label", "main.js#<main>", "use.js#use"],
				},
				{
					change: "a member that nobody read before",
					files: {
						"leaf.js": namespaced("export function extra() {}\n"),
						"use.js": `import * as leaf from "./leaf.js"
export function use() { return [leaf.amount, leaf.extra(), leaf.gone].join() }
`,
					},
					emitted: ["use.js#use"],
				},
				{
					change: "an object that gets away",
					files: {
						"use.js": `import * as leaf from "./leaf.js"
export function use() { return Object.keys(leaf).join() }
`,
					},
					emitted: ["use.js#use"],
				},
			],
		},
		"a callback that a builtin calls": {
			files: {
				"main.js": `import { use, noise } from "./order.js"
console.log(use([10, 9, 1, 30]), use(["b", "a"]), noise())
`,
				"order.js": sorting("a - b"),
			},
			edits: [
				{
					change: "another function",
					files: { "order.js": sorting("a - b", undefined, 2) },
					emitted: ["order.js#noise"],
				},
				{
					change: "its body with a result of the same kind",
					files: { "order.js": sorting("a < b ? 1 : a > b ? -1 : 0", undefined, 2) },
					emitted: ["order.js#ascending", "order.js#ascending:numbers"],
				},
				{
					change: "the kind of its result",
					files: { "order.js": sorting("a < b ? '1' : '-1'", undefined, 2) },
					emitted: ["order.js#ascending"],
				},
				{
					change: "its body back to a result that is always a Number",
					files: { "order.js": sorting("a < b ? 1 : a > b ? -1 : 0", undefined, 2) },
					emitted: [],
				},
				{
					change: "the kind of its result again",
					files: { "order.js": sorting("a < b ? '1' : '-1'", undefined, 2) },
					emitted: [],
				},
				{
					change: "another callback",
					files: { "order.js": sorting("a < b ? '1' : '-1'", "descending", 2) },
					emitted: ["order.js#descending", "order.js#descending:numbers", "order.js#use"],
				},
			],
		},
		"a method of an imported class": {
			files: {
				"main.js": `import { other, use } from "./use.js"
console.log(use(7), other(7))
`,
				"store.js": store("this.base + i | 0"),
				"use.js": `import { Store } from "./store.js"
const store = new Store(3)
export function use(i) { return store.at(i) + 1 }
export function other(s) { return s + 1 }
`,
			},
			edits: [
				{
					change: "another method",
					files: { "store.js": store("this.base + i | 0", 2) },
					emitted: ["store.js#<module>/<noise>"],
				},
				{
					change: "the body with the same result",
					files: { "store.js": store("this.base - i | 0", 2) },
					emitted: ["store.js#<module>/<at>"],
				},
				{
					change: "the kind of its result",
					files: { "store.js": store("`at ${i}`", 2) },
					emitted: [
						"store.js#<module>/<at>",
						// Nothing reads the field that it gives a fixed place any more.
						"store.js#<module>/<class Store>",
						"use.js#use",
					],
				},
				{
					change: "a second writer of the method",
					files: {
						"store.js": `${store("`at ${i}`", 2)}Store.prototype.at = Store.prototype.noise\n`,
					},
					emitted: ["store.js#<module>", "use.js#use"],
				},
			],
		},
		"an export that other code can replace": {
			files: {
				"main.js": `import "./patch.cjs"
import { use, other, settle } from "./use.cjs"
console.log(use(7), other(7))
settle()
console.log(use(7), other(7))
`,
				"patch.cjs": "",
				"parse.cjs": parsing(),
				"use.cjs": `const parse = require("./parse.cjs")
exports.use = function use(s) { return parse.read(s) + 1 }
exports.other = function other(s) { return s + 1 }
exports.settle = function settle() { parse.settle() }
`,
			},
			edits: [
				{
					change: "a writer that runs later",
					files: {
						"parse.cjs": parsing("exports.settle = () => { exports.read = B }\n"),
					},
					emitted: [
						"parse.cjs#<commonjs>",
						"parse.cjs#<commonjs>/<arrow 1>",
						"parse.cjs#<commonjs>/B",
						"use.cjs#<commonjs>/settle",
						"use.cjs#<commonjs>/use",
					],
				},
				{
					change: "one writer again",
					files: { "parse.cjs": parsing() },
					emitted: [],
				},
				{
					change: "another object as the exports",
					files: { "parse.cjs": parsing("module.exports = { read: B, settle: A }\n") },
					emitted: [
						"parse.cjs#<commonjs>",
						"parse.cjs#<commonjs>/B",
						"use.cjs#<commonjs>/settle",
						"use.cjs#<commonjs>/use",
					],
				},
				{
					change: "another function in that object",
					files: { "parse.cjs": parsing("module.exports = { read: A, settle: A }\n") },
					emitted: ["parse.cjs#<commonjs>"],
				},
				{
					change: "a cycle that reads the exports before they are complete",
					files: {
						"parse.cjs": parsing(
							'const { use } = require("./use.cjs")\nexports.settle = () => { console.log(typeof use) }\n',
						),
					},
					emitted: [
						"parse.cjs#<commonjs>",
						"parse.cjs#<commonjs>/<arrow 1>",
						"use.cjs#<commonjs>/settle",
					],
				},
				{
					change: "a write through an alias in a third module",
					files: {
						"parse.cjs": parsing(),
						"patch.cjs":
							'const alias = require("./parse.cjs")\nalias["re" + "ad"] = (s) => `patched ${s}`\n',
					},
					emitted: ["patch.cjs#<commonjs>", "patch.cjs#<commonjs>/<arrow 1>"],
				},
				{
					change: "that alias writing another property",
					files: {
						"patch.cjs":
							'const alias = require("./parse.cjs")\nalias["re" + "st"] = (s) => `patched ${s}`\n',
					},
					emitted: ["patch.cjs#<commonjs>"],
				},
			],
		},
	};

	test("an export that only a copied body reads goes missing with the message of a clean build", () => {
		const project = sourceProject({
			"main.js": `import { use } from "./use.js"
console.log(use(20))
`,
			"use.js": `import { below } from "./lib.js"
export function use(n) { let sum = 0; for (let i = 0; i < n; i++) sum += below(i) ? 1 : 0; return sum }
`,
			"lib.js": `import { LIMIT } from "./values.js"
export const below = (x) => x < LIMIT
`,
			"values.js": "export const LIMIT = 10\n",
		});
		rebuild(project, "seed");
		edit(project, "values.js", "export const LIMT = 10\n");
		const { status, stderr } = build(project, pack);
		expect(status).not.toBe(0);
		expect(stderr).toContain("has no export `LIMIT`");
		expect(stderr).toBe(build(cleanCopy(project), pack).stderr);
	});

	test.each(Object.entries(programs))(
		"an edit behind %s compiles exactly the families that consumed it",
		expectConsumedFamilies,
	);
});

import { describe, expect, test } from "vitest";
import { HELPERS } from "../../src/compiler/abi.ts";
import { emitFamily } from "../../src/compiler/compile.ts";
import { readElf, RelocationType as ElfRelocationType } from "../../src/compiler/elf.ts";
import { EntryContradiction } from "../../src/compiler/entries.ts";
import { familyInputs, programScope, solveProgram } from "../../src/compiler/facts.ts";
import { Op } from "../../src/compiler/ir.ts";
import type { FamilyIr } from "../../src/compiler/ir.ts";
import { LIMITS } from "../../src/compiler/limits.ts";
import {
	readMachO,
	relocationsOf,
	RelocationType as MachRelocationType,
} from "../../src/compiler/macho.ts";
import { calledSymbol, checkEntries, planFamily } from "../../src/compiler/plan.ts";
import type { FamilyPlan } from "../../src/compiler/plan.ts";
import { runtime } from "../../src/compiler/runtime-operations.ts";
import { Type } from "../../src/compiler/value-types.ts";
import { verifySsa } from "../../src/compiler/verify-ssa.ts";
import { analyzeProgram, mapTargets, planUse } from "./program.ts";

/**
 * Owner: J, records passed to calls that stay calls. A function that only reads fields of
 * an argument gets those from the callers whose object defines them, and neither side makes
 * the object. All other callers go on passing it to the function itself.
 */

/** The operations that make a record, or read or write a field of one by its name. */
const RECORD_OPERATIONS = [Op.Object, Op.GetNamed, Op.SetNamed] as ReadonlyArray<number>;
const recordOperations = ({ op }: FamilyIr) =>
	[...op].filter((code) => RECORD_OPERATIONS.includes(code)).length;
const objects = ({ op }: FamilyIr) => [...op].filter((code) => code === Op.Object).length;

/** The plans of `use` and of every function that calls lead to from there. */
function reached(
	source: string,
	imported: Readonly<Record<string, string>> = {},
): Array<FamilyPlan> {
	const use = planUse({ "main.js": source, ...imported }, { keepCalls: true });
	const plans = new Map<string, FamilyPlan>([[use.symbol, use]]);
	for (const plan of plans.values()) {
		verifySsa(plan.ir);
		for (let index = 0; index < plan.ir.length; index++) {
			if (plan.ir.op[index] !== Op.Call) continue;
			const symbol = calledSymbol(plan, plan.ir.a[index]!);
			if (!plans.has(symbol)) plans.set(symbol, use.planOf(symbol));
		}
	}
	return [...plans.values()];
}

const nameOf = ({ symbol }: FamilyPlan) =>
	symbol.slice(symbol.lastIndexOf("$") + 1).replace("_3a", ":");

/** The plans of every function as a build makes them, with the bodies that calls copy. */
function builtPlans(source: string): Array<FamilyPlan> {
	const id = "main.js";
	const module = analyzeProgram(new Map([[id, source]]), id).get(id)!;
	const { outline } = module;
	const program = solveProgram(id, new Map([[id, outline]]), () => undefined);
	return outline.families.map((family) =>
		planFamily(
			module,
			family.name,
			familyInputs(outline, family, false, programScope(program))!.inputs,
		),
	);
}

/** What the only family that starts with `name` does, and what its code takes per target. */
function codeOf(source: string, name: string) {
	const id = "main.js";
	const module = analyzeProgram(new Map([[id, source]]), id).get(id)!;
	const { outline } = module;
	const program = solveProgram(id, new Map([[id, outline]]), () => undefined);
	const family = outline.families.find((one) => one.name.startsWith(name))!;
	const { inputs } = familyInputs(outline, family, false, programScope(program))!;
	const targets = [
		{ arch: "arm64", minimumOs: "13.0", sdk: "15.0" },
		{ arch: "x86-64" },
	] as const;
	return {
		operations: [...planFamily(module, family.name, inputs).ir.op],
		emitted: targets.map((target) => {
			const { object, ...code } = emitFamily(module, family.name, inputs, target);
			let generic: boolean;
			if (target.arch === "arm64") {
				const image = readMachO(object);
				const text = image.sections[0]!;
				generic = relocationsOf(image, text).some(
					({ type, symbol }) =>
						type === MachRelocationType.branch26 && symbol === HELPERS.binary,
				);
			} else {
				const image = readElf(object);
				const text = image.sections.find(({ name }) => name === ".text")!;
				generic = image
					.relocations(text.index)
					.some(
						({ type, symbol }) =>
							type === ElfRelocationType.plt32 && symbol.name === HELPERS.binary.slice(1),
					);
			}
			return { relocations: code.relocations, frameSize: code.frameSize, generic };
		}),
	};
}

type Case = readonly [name: string, source: string];

describe("Object.defineProperty can take private descriptor fields", () => {
	test("passes a private descriptor's own data, including an accessor function", () => {
		const { ir } = planUse({
			"main.js": `export function use(target, key, value) {
				return Object.defineProperty(target, key, { configurable: true, get: () => value });
			}`,
		});
		verifySsa(ir);
		expect(objects(ir)).toBe(0);
		expect(
			ir.op.some(
				(op, at) => op === Op.Runtime && ir.a[at] === runtime("definePropertyFields"),
			),
		).toBe(true);
	});

	test("preserves a descriptor whose own accessor can publish it", () => {
		const { ir } = planUse({
			"main.js": `export function use(target, key, publish) {
				return Object.defineProperty(target, key, { get value() { publish(this); return 1 } });
			}`,
		});
		verifySsa(ir);
		expect(objects(ir)).toBe(1);
	});

	test("keeps the fetched callee of a mutable built-in", () => {
		const { ir } = planUse(
			{
				"main.js": `export function use(target, key, value) {
				return Object.defineProperty(target, key, { value });
			}`,
			},
			{ mutablePrimordials: true },
		);
		verifySsa(ir);
		expect(objects(ir)).toBe(0);
		expect(
			ir.op.some(
				(op, at) => op === Op.GetNamed && ir.names[ir.b[at]!] === "defineProperty",
			),
		).toBe(true);
	});

	test("preserves the diagnostic name if a replaced built-in is not callable", () => {
		const { positions } = planUse(
			{
				"main.js": `export const use = (target) => Object.defineProperty(target, "x", { value: 1 });`,
			},
			{ mutablePrimordials: true },
		);
		expect(positions.names.some(({ text }) => text === "Object.defineProperty")).toBe(
			true,
		);
	});
});

describe("a function that only reads fields of its argument gets those alone", () => {
	test.each<readonly [name: string, source: string, called: ReadonlyArray<string>]>([
		[
			"from two callers that order them differently",
			`function width(p) { return p.end - p.start }
export const use = (a, b) => width({ start: a, end: b }) - width({ end: a, start: b })`,
			["width:fields"],
		],
		[
			"next to arguments that are no records",
			`function scaled(by, p, more) { return (p.end - p.start) * by + more }
export const use = (a, b) => scaled(a, { start: a, end: b }, b)`,
			["scaled:fields"],
		],
		[
			"in more places than there are registers",
			`function area(p, q) { return (p.right - p.left) * (p.bottom - p.top) * q.x - q.y }
export const use = (a, b) => area({ left: a, right: b, top: 1, bottom: 2 }, { x: a, y: b })`,
			["area:fields"],
		],
		[
			"through a function that hands the argument on",
			`function width(p) { return p.end - p.start }
function twice(p) { return width(p) + width(p) }
export const use = (a, b) => twice({ start: a, end: b })`,
			["twice:fields", "width:fields"],
		],
		[
			"in every round of a recursion",
			`function walk(p, n) { return n < 1 ? p.x : walk(p, n - 1) * p.y + walk({ x: n, y: p.x }, n - 2) }
export const use = (a, b) => walk({ x: a, y: b }, 3)`,
			["walk:fields"],
		],
		[
			"across functions that call each other",
			`function even(p, n) { return n < 1 ? p.x : odd(p, n - 1) }
function odd(p, n) { return n < 1 ? p.y : even(p, n - 1) }
export const use = (a, b) => even({ x: a, y: b }, 3)`,
			["even:fields", "odd:fields"],
		],
		[
			"when a branch of the caller chooses the record",
			`function width(p) { return p.end - p.start }
export const use = (flag, a, b) => width(flag ? { start: a, end: b } : { start: b, end: a })`,
			["width:fields"],
		],
		[
			"when the declaration has defaults but the caller supplies the fields",
			`function size({ start, end = 9 } = {}) { return end - start }
export const use = (a, b) => size({ start: a, end: b })`,
			["size:fields"],
		],
		[
			"after asking in every way whether it is there",
			`function size(p) {
	if (!p || p === undefined || p == null || typeof p === "undefined") return 0
	return (p ?? { start: 1 }).start
}
export const use = (a) => size({ start: a })`,
			["size:fields"],
		],
	])("%s", (_, source, called) => {
		const [use, ...callees] = reached(source);
		expect(callees.map(nameOf).toSorted()).toEqual(called);
		for (const { ir } of [use!, ...callees]) expect(recordOperations(ir)).toBe(0);
	});

	test("once for all callers, whose other arguments stay as they are", () => {
		const source = `function scaled(p, by) { return p.at * by }
export const use = (a, list) => scaled({ at: a }, 2) + scaled({ at: 1 }, a) + scaled(list, 3)`;
		const [use, ...callees] = reached(source);
		expect(callees.map(nameOf).toSorted()).toEqual(["scaled", "scaled:fields"]);
		expect(recordOperations(use!.ir)).toBe(0);
	});
});

describe("a function that gets fields alone still calls what it did", () => {
	const imported = {
		"other.js": `export function clean(text) { return text.trim() }
export function turned(text) { return text.at(-1) + text }`,
	};
	test.each<Case>([
		[
			"when a branch skips the loop with the call",
			`import { clean, turned } from "./other.js"
function berths(ships, how) {
	let named = ships.named || {}
	if (how.clean) {
		named = { ...named }
		for (const key in named) named[key] = turned(clean(named[key]))
	}
	return named
}
export const use = (ships, a) => berths(ships, { clean: a })`,
		],
		[
			"when it gets the elements of an array",
			`import { clean, turned } from "./other.js"
function joined([first, second], ships) {
	let text = (second || "none") + first
	for (const key in ships) text += clean(ships[key]) + turned(text)
	return text
}
export const use = (ships, a) => joined([a, "bow"], ships)`,
		],
		[
			"when it reads only the last element of an array",
			`import { clean, turned } from "./other.js"
function joined([, second], ships) {
	let text = second || "none"
	for (const key in ships) text += clean(ships[key]) + turned(text)
	return text
}
export const use = (ships, a) => joined([a, "bow"], ships)`,
		],
	])("%s", (_, source) => {
		const [use, entry, ...callees] = reached(source, imported);
		expect(use!.ir.op).not.toContain(Op.Array);
		expect(nameOf(entry!)).toMatch(/:fields$/u);
		expect(callees.map(nameOf).toSorted()).toEqual(["clean", "turned"]);
	});
});

describe("a call passes the object when the function", () => {
	test.each<Case>([
		["stores it", "function f(p) { kept = p; return p.x }"],
		["stores it in another object", "function f(p, list) { list[0] = p; return p.x }"],
		["leaves it to a closure", "function f(p) { kept = () => p; return p.x }"],
		["writes to it", "function f(p) { p.x = 2; return p.x }"],
		["returns it", "function f(p) { if (p.x) return p; return 1 }"],
		["compares it with an object", "function f(p, list) { return p === list ? 1 : p.x }"],
		["reads its arguments", "function f(p) { return p.x + arguments.length }"],
		["asks how it was called", "function f(p) { return new.target ? 1 : p.x }"],
		["takes the others together", "function f(...all) { return all[0].x }"],
		["reads a field by a computed name", "function f(p, list) { return p[list] + p.x }"],
		["asks for its names", "function f(p) { return 'x' in p ? p.x : 0 }"],
		["calls a method of it", "function f(p) { return p.x() }"],
		["converts it", "function f(p) { return p.x + `${p}` }"],
		["compares it with a string", "function f(p) { return p == 'x' ? 1 : p.x }"],
		[
			"passes it to code that it can't see",
			"function f(p, list) { return list(p) + p.x }",
		],
		["passes it to a builtin", "function f(p) { return Object.keys(p).length + p.x }"],
		[
			"passes it to one that stores it",
			"function g(p) { kept = p }\nfunction f(p) { g(p); return p.x }",
		],
		[
			"passes it to one that stores this argument and reads another",
			"function g(p, q) { kept = q; return p.x }\nfunction f(p) { return g(p, p) }",
		],
		["reads a field that the object lacks", "function f(p) { return p.x + p.other }"],
		[
			"passes it to one that puts it in a record of its own",
			"function g(p, q) { return { x: 1, of: p.x ? p : q } }\nfunction f(p) { return g(p, p).x + p.x }",
		],
	])("%s", (_, callee) => {
		const source = `let kept\n${callee}
export const use = (a, list) => f({ x: a }, list) * 2
export const others = (a, list) => [f(a, list), f(list, a), kept]`;
		const [use, ...callees] = reached(source);
		expect(objects(use!.ir)).toBe(1);
		expect(callees.map(nameOf)).toContain("f");
	});

	test.each<Case>([
		["its literal has a getter", "f({ get x() { return a } })"],
		["its literal has another prototype", "f({ __proto__: list, x: a })"],
		["it isn't always a record", "f(a ? { x: a } : list)"],
		["the caller hands it on as well", "[f(it = { x: a }), list(it)]"],
	])("could take the fields, but %s", (_, call) => {
		const [use, ...callees] = reached(`function f(p) { return p.x * 2 }
export const use = (a, list) => { let it; return ${call} }
export const other = (a) => f({ x: a })`);
		expect(objects(use!.ir)).toBe(1);
		expect(callees.map(nameOf)).toContain("f");
	});
});

describe("a field that every caller has as a Number travels as one", () => {
	/** Per entry for fields that `use` reaches: the arguments it takes as Numbers, and its result. */
	const conventions = (source: string) =>
		Object.fromEntries(
			reached(source).flatMap((plan) => {
				if (!nameOf(plan).endsWith(":fields")) return [];
				checkEntries(plan);
				const { parameters, returns } = plan.ir.signature!;
				const numbers = [...parameters.keys()].filter(
					(at) => parameters[at] === Type.number,
				);
				const result = returns === Type.number ? "number" : "any";
				return [[nameOf(plan).split(":")[0]!, `${numbers.join("+")} -> ${result}`]];
			}),
		);
	const width = "function width(p) { return p.end - p.start }\n";
	const both = "function both(p) { return [p.first * 2, p.second * 3] }\n";

	test.each<readonly [name: string, source: string, taken: Record<string, string>]>([
		[
			"from inputs of run time",
			`${width}export const use = (a, b) => width({ start: a | 0, end: +b })`,
			{ width: "0+1 -> number" },
		],
		[
			"after a branch that updates it",
			`${width}export const use = (a, b, flag) => { const p = { start: a | 0, end: b | 0 }; if (flag) p.end = p.start * 2; return width(p) }`,
			{ width: "0+1 -> number" },
		],
		[
			"whichever record a branch chooses",
			`${width}export const use = (a, b, flag) => width(flag ? { start: +a, end: 1 } : { end: +b, start: 2 })`,
			{ width: "0+1 -> number" },
		],
		[
			"through a function that computes nothing with it",
			`${width}function twice(p, list) { return [width(p), list, width(p)] }
export const use = (a, b) => twice({ start: a | 0, end: b | 0 }, a)`,
			{ twice: "0+1 -> any", width: "0+1 -> number" },
		],
		[
			"in every round of a recursion",
			`function sum(p, k) { if (k < 1) return p.x * p.y; return sum(p, k - 1) + p.x * k }
export const use = (a, b) => sum({ x: a | 0, y: +b }, 3)`,
			{ sum: "0+1+2 -> number" },
		],
		[
			"in a recursion that passes another record each time",
			`function sum(p, k) { if (k < 1) return p.x; return sum({ x: (p.x * k) | 0 }, k - 1) + p.x }
export const use = (a) => sum({ x: a | 0 }, 3)`,
			{ sum: "0+1 -> number" },
		],
		[
			"in a recursion that returns what it gets from itself",
			`let steps = 0
function more() { return ++steps % 3 > 0 }
function last(p) { if (more()) return last(p); return p.x }
export const use = (a) => last({ x: a | 0 })`,
			{ last: "0 -> number" },
		],
		[
			"beside one that only some callers have as a Number",
			`${both}export const use = (a, b) => both({ first: a | 0, second: b }) + both({ first: 1, second: 2 })`,
			{ both: "0 -> any" },
		],
		[
			"beside one that nothing computes with",
			`function scaled(p) { return [p.at, p.by * 2] }
export const use = (a, b) => scaled({ at: a | 0, by: b | 0 })`,
			{ scaled: "1 -> any" },
		],
		[
			"but not when a store in the caller may have put something else there",
			`${both}export const use = (a, b, flag) => { const p = { first: a | 0, second: b | 0 }; if (flag) p.second = b; return both(p) }`,
			{ both: "0 -> any" },
		],
		[
			"but not when one of the records that a branch chooses has something else there",
			`${both}export const use = (a, b, flag) => both(flag ? { first: +a, second: b } : { first: 1, second: 2 })`,
			{ both: "0 -> any" },
		],
		[
			"but not when a store ahead of the branch put something else there",
			`${both}export const use = (a, b, flag) => { const p = { first: 1, second: 2 }; p.second = b; return both(flag ? p : { first: +a, second: 3 }) }`,
			{ both: "0 -> any" },
		],
		[
			"but not when a function that the caller hands the record to may put something else there",
			`${both}function put(p, value) { p.second = value }
export const use = (a, b) => { const p = { first: a | 0, second: 1 }; put(p, b); return [both(p), both({ first: 1, second: 2 })] }`,
			{ both: "0 -> any" },
		],
		[
			"but no result that comes from a call of the function itself for an object",
			`function last(p) { if (p.x < 0) { try { return last(p.next.next) } catch {} } return p.x }
export const use = (x, next) => last({ x: x | 0, next })`,
			{ last: "1 -> any" },
		],
		[
			"but no result of a call of the function itself that gets an object beside it",
			`function step(p, q) { if (q.end < 1) return p.x; return step(p, q.next) + p.x }
export const use = (x, next) => step({ x: +x }, { end: 1, next })`,
			{ step: "1 -> any" },
		],
		[
			"but no result that a call of the function itself gives, with an object it can't see",
			`function walk(p) { if (p.x < 0) return 1 + walk(p.next); return p.x }
export const use = (x, next) => walk({ x: x | 0, next })`,
			{ walk: "1 -> any" },
		],
		[
			"when a function made them of Numbers",
			`${width}function range(start, end) { return { start, end } }
export const use = (a, b) => width(range(a | 0, +b))`,
			{ range: "0+1 -> number", width: "0+1 -> number" },
		],
		[
			"but not when that function got something else from one of its callers",
			`${width}function range(start, end) { return { start, end } }
export const use = (a, b) => [width(range(a | 0, b)), width(range(1, 2))]`,
			{ range: "0 -> any", width: " -> any" },
		],
		[
			"in more places than there are registers",
			`function sum(p, q) { return p.x * q.x + p.y * q.y + p.z * q.z }
export const use = (a, b) => sum({ x: a | 0, y: +b, z: 1 }, { x: 1, y: a | 0, z: +b })`,
			{ sum: "0+1+2+3+4+5 -> number" },
		],
	])("%s", (_, source, taken) => {
		expect(conventions(source)).toEqual(taken);
	});

	test("and goes on to a function that takes plain Numbers", () => {
		const names =
			reached(`function area(x, y) { let t = 0; for (let i = 0; i < 9; i++) t += (x - y) * i - x * (y + i); return t > 9 ? t * x : y * 3 }
function sides(p) { return [p.x * 2, area(p.x, p.y), area(p.y, p.x), area(p.x, 1), area(2, p.y)] }
export const use = (a, b) => sides({ x: a | 0, y: +b })`).map(nameOf);
		expect(names.toSorted()).toEqual(["area:numbers", "sides:fields", "use"]);
	});

	test("so a function and its caller do what they do for plain Numbers, on each target", () => {
		const program = (parameters: string, x: string, y: string, passed: string) =>
			`function area(${parameters}, k) { let t = 0; for (let i = 0; i < k; i++) t += (${x} - ${y}) * (i & 3) - ${x}${" * i + t".repeat(LIMITS.standard.copy / 2)}; return t > 9 ? t : ${y} }
export const use = (a, b) => area(${passed}, 9) - 1
export const again = (a, b) => area(${passed}, 8) - 2
export const more = (a, b) => area(${passed}, 7) - 3`;
		const fields = program("p", "p.x", "p.y", "{ x: a | 0, y: +b }");
		const plain = program("x, y", "x", "y", "a | 0, +b");
		for (const family of ["area:", "use"]) {
			const record = codeOf(fields, family);
			const scalar = codeOf(plain, family);
			expect(record.operations.filter((op) => RECORD_OPERATIONS.includes(op))).toEqual(
				[],
			);
			expect(record.emitted).toEqual(scalar.emitted);
		}
	});

	test.each<Case>([
		[
			"that a call gives which gets an object",
			`function moved(p) { return { x: p.x + p.y, y: 2 } }
export const use = (a, b) => moved(moved(b)).x + moved(moved({ x: a | 0, y: 1 })).x`,
		],
		[
			"that a call gives which leads to a handler",
			`function halves(p) { return { x: p.x * 0.5, y: p.y * 0.5 } }
function shrunk(p) { let x = 0; try { const q = halves(p); x = q.x * q.y } catch {} return { x: p.x - x, y: p.y - p.x } }
export const use = (a, b) => { const p = halves(shrunk({ x: +a, y: +b })); return p.x * p.y }`,
		],
	])("and no entry relies on one %s", (_, source) => {
		expect(() => builtPlans(source).forEach(checkEntries)).not.toThrow();
	});
});

describe("a record that one function makes and others read is never an object", () => {
	const range = "function range(start, end) { return { start, end } }\n";
	const width = "function width(p) { return p.end - p.start }\n";

	test.each<readonly [name: string, source: string, called: ReadonlyArray<string>]>([
		[
			"when it goes from call to call",
			`${range}${width}export const use = (a, b) => width(range(a, b))`,
			["range:fields", "width:fields"],
		],
		[
			"when the caller reads it as well",
			`${range}${width}export const use = (a, b) => { const p = range(a, b); return width(p) * p.start }`,
			["range:fields", "width:fields"],
		],
		[
			"when a function takes one record and returns another",
			`${range}${width}function shifted(p, by) { return { end: p.end + by, start: p.start + by } }
export const use = (a, b) => width(shifted(shifted(range(a, b), 1), a))`,
			["range:fields", "shifted:fields", "width:fields"],
		],
		[
			"when a function returns what another one made",
			`${range}${width}function shifted(p, by) { return range(p.start + by, p.end + by) }
export const use = (a, b) => width(shifted(range(a, b), 1))`,
			["range:fields", "shifted:fields", "width:fields"],
		],
		[
			"when either of two calls made it",
			`${range}${width}function until(end) { return { start: 0, end } }
export const use = (a, b) => width(a ? range(a, b) : until(b))`,
			["range:fields", "until:fields", "width:fields"],
		],
		[
			"in a recursion that makes one from another",
			`${width}function deeper(n) { if (n < 1) return { start: 1, end: 2 }; const p = deeper(n - 1); return { start: p.end, end: width(p) } }
export const use = (a) => width(deeper(a))`,
			["deeper:fields", "width:fields"],
		],
		[
			"when they are constants of a module that runs code before it",
			`const found = globalThis.found()
const range = (start, end) => ({ start, end }), width = (p) => p.end - p.start
export const use = (a, b) => width(range(a, b))`,
			["range:fields", "width:fields"],
		],
	])("%s", (_, source, called) => {
		const [use, ...callees] = reached(source);
		expect(callees.map(nameOf).toSorted()).toEqual(called);
		for (const { ir } of [use!, ...callees]) expect(recordOperations(ir)).toBe(0);
	});

	test("where a rare path keeps it, which makes the object there", () => {
		const [use, ...callees] = reached(`const kept = []
${range}${width}export const use = (a, b) => { let t = 0; for (let i = 0; i < b; i++) { const p = range(a, i); t += width(p) * (i & 3) - p.start; if (i === 99) kept.push(p) } return t > 9 ? t : b }`);
		expect(callees.map(nameOf).toSorted()).toEqual(["range:fields", "width:fields"]);
		expect(objects(use!.ir)).toBe(1);
	});

	test("though its last reader has nothing to give back", () => {
		const [use, ...callees] = reached(`let seen = 0
function moved(p) { seen += p.x; return { x: p.x + 1, y: p.y } }
export const use = (a, b) => { const p = moved({ x: a, y: b }); moved(p); return p.x }`);
		expect(callees.map(nameOf)).toEqual(["moved:fields"]);
		expect(objects(use!.ir)).toBe(0);
	});

	test.each<Case>([
		["has a getter", "return { get start() { return a }, end: b }"],
		["is sometimes one that others have", "return a ? shared : { start: a, end: b }"],
		["was stored", "const p = { start: a, end: b }; shared = p; return p"],
		["has another prototype", "return { __proto__: shared, start: a, end: b }"],
	])("unless it %s", (_, body) => {
		const callees = reached(`let shared = { start: 1, end: 2 }
function range(a, b) { ${body} }
${width}export const use = (a, b) => width(range(a, b))`)
			.slice(1)
			.map(nameOf);
		expect(callees).toContain("range");
		expect(callees).toContain("width");
	});

	test.each<Case>([
		["compared with another", "p === q ? 1 : width(p) + width(q)"],
		["written to", "(p.end = a, width(p) + width(q))"],
		["passed to code that it can't see", "a(p) + width(p) + width(q)"],
	])("unless it is %s", (_, result) => {
		const callees = reached(`${range}${width}export const use = (a, b) => {
	const p = range(a, b), q = range(b, a)
	return ${result}
}`);
		expect(callees.map(nameOf)).toContain("range");
	});

	test("unless the function that makes it can be another one at run time", () => {
		const callees = reached(`${width}let range = (start, end) => ({ start, end })
export const change = (other) => { range = other }
export const use = (a, b) => width(range(a, b))`)
			.slice(1)
			.map(nameOf);
		expect(callees).toEqual(["width"]);
	});
});

test("a call gets the object of each record when one of them is needed elsewhere", () => {
	const [use, ...callees] = reached(`let kept
function keep(p) { kept = p; return p.w }
function area(p, q) { return (p.w - q.h) * p.h }
export const use = (a, b) => { const q = { w: a, h: b }; return keep(q) + area({ w: b, h: a }, q) }
export const both = (a, b) => area({ w: a, h: b }, { w: b, h: a })`);
	expect(objects(use!.ir)).toBe(2);
	expect(callees.map(nameOf).toSorted()).toEqual(["area", "keep"]);
});

test("a call that leads to a handler passes its object when it returns several fields", () => {
	const calls = "pair({ x: a }).low + pair({ x: 1 }).high";
	const [use, ...callees] =
		reached(`function pair(p) { return { low: p.x - 1, high: p.x + 1 } }
export const use = (a) => { try { return ${calls} } catch { return a } }
export const other = (a) => ${calls}`);
	expect(objects(use!.ir)).toBe(2);
	expect(callees.map(nameOf)).toEqual(["pair"]);
});

test("a result counts as a Number only where the call passes the fields that make it one", () => {
	const generic = (change: string) =>
		codeOf(
			`function put(p, value) { p[value.key] = value }
function read(p) { return p.x }
export const use = (a) => { const p = { x: 1 }; ${change}; try { return read(p) + 1 } catch { return a } }`,
			"use",
		).emitted.map((code) => code.generic);
	expect(generic("p.x = +a")).toEqual([false, false]);
	expect(generic("put(p, a)")).toEqual([true, true]);
});

test("a returned field that a test proves a Number leaves its argument to what the calls pass", () => {
	const source = `function measure(text, width) {
	if (typeof width === "number") return { width: width + 1, label: text }
	return { width: 0, label: "none" }
}
function layout(text, width) { const box = measure(text, width); return box.width + 1 }
export const use = (a, b) => [layout(a, 1), layout(a, b), measure(a, 3).label]`;
	for (const plan of reached(source)) expect(() => checkEntries(plan)).not.toThrow();
});

test("a record that a call in a handler needs whole goes to the other calls as it is", () => {
	const [use, ...callees] =
		reached(`function pair(p) { return { low: p.x - 1, high: p.x + 1 } }
export const use = (a) => {
	const p = { x: a }, { low, high } = pair(p)
	try { const other = pair(p); return other.low * other.high } catch { return low - high }
}
export const other = (a) => pair({ x: a }).low + pair({ x: 1 }).high`);
	expect(objects(use!.ir)).toBe(1);
	expect(callees.map(nameOf)).toEqual(["pair"]);
});

test("the calls that a function has no looks left for pass their objects", () => {
	const calls = Array.from(
		{ length: 40 },
		(_, at) => `f(flag ? { x: ${at} } : { x: a, y: 1 })`,
	);
	const [use, ...callees] = reached(`function f(p) { return p.x * 2 }
export const use = (flag, a) => [${calls.join(", ")}]`);
	expect(callees.map(nameOf).toSorted()).toEqual(["f", "f:fields"]);
	const { op, a } = use!.ir;
	const passing = [...op.keys()].filter(
		(at) => op[at] === Op.Call && calledSymbol(use!, a[at]!).endsWith("$f"),
	);
	expect(passing.length).toBeLessThan(40);
	expect(objects(use!.ir)).toBe(2 * passing.length);
});

test("an entry that ignores its last record emits without an object allocation", () => {
	const { operations } = codeOf(
		`function first(p, by, q) { return { x: p.x * by } }
export const use = (a, b) => first({ x: a }, b, { x: b }).x + first({ x: b }, a, { x: a }).x`,
		"first:",
	);
	expect(operations).not.toContain(Op.Object);
});

describe("the summary of a function tells what it does with each argument", () => {
	const usesOf = (source: string) =>
		analyzeProgram(new Map([["main.js", source]]), "main.js")
			.get("main.js")!
			.outline.families.find(({ name }) => name === "f")!.calls?.arguments?.parameters;

	test("so one that writes to an object doesn't count as one that keeps it", () => {
		expect(usesOf("let kept; function f(p, q) { p.n = p.m + q.n; kept = q }")).toEqual([
			{ reads: ["m"], writes: ["n"] },
			null,
		]);
	});

	test("apart for reads, writes, results, comparisons and calls", () => {
		const uses = usesOf(`function g(p) {}
function f(a, b, c, d) { g(d); b.y = 1; if (c === b) return a; return a.x }`);
		expect(uses).toEqual([
			{ reads: ["x"], returns: true },
			{ reads: [], writes: ["y"], compares: true },
			{ reads: [], compares: true },
			{ reads: [], calls: [[expect.any(String), 0]] },
		]);
	});
});

describe("fields travel by their place", () => {
	const source = `function width(p) { return p.end - p.start }
export const use = (a, b) => width({ start: a, end: b })`;

	/** The entry that the plan of `use` refuses when its inputs describe other `names`. */
	function refused(names: ReadonlyArray<string>): string | undefined {
		const module = analyzeProgram(new Map([["main.js", source]]), "main.js").get(
			"main.js",
		)!;
		const { inputs } = planUse({ "main.js": source });
		const changed = mapTargets(inputs, (target) => ({
			...target,
			entry: { ...target.entry!, takes: [{ parameter: 0, names }] },
		}));
		try {
			planFamily(module, "use", changed);
		} catch (error) {
			if (error instanceof EntryContradiction) return error.symbol;
			throw error;
		}
		return undefined;
	}

	test("so a caller that has them in another order or number refuses the entry", () => {
		expect(refused(["end", "start"])).toBeUndefined();
		for (const names of [["start", "end"], ["end"], ["end", "start", "x"], []])
			expect(refused(names)).toMatch(/width/u);
	});
});

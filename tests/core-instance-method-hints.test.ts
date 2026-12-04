import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../src/build-config.ts";
import { CORE_GUARDED_INLINE_FALLBACK_ATTRIBUTE } from "../src/compiler/core/core-internal-attributes.ts";
import { projectCoreSpecializationRecipes } from "../src/compiler/core/core-specialization-recipes.ts";
import type { BuildModuleGraphOptions } from "../src/compiler/frontend/module-graph.ts";
import { optimizeSemanticProgramToCore } from "../src/compiler/pipeline/compile-core-common.ts";
import { analyzeEntrypoint } from "../src/compiler/pipeline/compile-program-common.ts";

const directory = mkdtempSync(join(tmpdir(), "mal-method-hints-"));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

const BOX = `
class Box {
	#keys = [];
	add(key) {
		this.#keys.push(key);
	}
	has(key) {
		return this.#keys.includes(key);
	}
}`;

// A Map loop whose method name matches Box#has; only the receiver decides the callee.
const MAP_LOOP = `
function probe(values) {
	let count = 0;
	for (let index = 0; index < 64; index++) if (values.has(index)) count++;
	return count;
}
const values = new Map();
for (let index = 0; index < 64; index += 2) values.set(index, index);
console.log(probe(values));`;

const BOX_LOOP = `
function boxed(box) {
	let count = 0;
	for (let index = 0; index < 64; index++) if (box.has(index)) count++;
	return count;
}`;

function compile(
	name: string,
	entry: string,
	options: {
		virtualModules?: BuildModuleGraphOptions["virtualModules"];
		modules?: Readonly<Record<string, string>>;
		extension?: "mjs" | "cjs";
	} = {},
) {
	const file = join(directory, `${name}.${options.extension ?? "mjs"}`);
	writeFileSync(file, entry);
	for (const [moduleName, source] of Object.entries(options.modules ?? {}))
		writeFileSync(join(directory, moduleName), source);
	const analysis = analyzeEntrypoint(
		file,
		{
			buildConfig: resolveBuildConfig({}),
			stripTypes: (text) => text,
			virtualModules: options.virtualModules,
		},
		(_phase, run) => run(),
	);
	const core = optimizeSemanticProgramToCore(
		analysis.semantic,
		{ facts: analysis.facts },
		(_phase, run) => run(),
	);
	const named = (functionName: string) =>
		[...core.program.functionIds()].find(
			(id) =>
				String.fromCharCode(
					...(core.program.stringConstants[
						core.program.function(id).metadata.nameStringIndex
					] ?? []),
				) === functionName,
		)!;
	// A name hint shows as a guarded inline or a guarded direct call at the method call.
	const guessed = (functionName: string) => {
		const id = named(functionName);
		const fn = core.program.function(id);
		return (
			[...fn.instructionIds()].some(
				(instruction) =>
					fn.instructionKind(instruction) === "operation" &&
					fn.instructionAttributes(instruction)[
						CORE_GUARDED_INLINE_FALLBACK_ATTRIBUTE
					] === true,
			) ||
			projectCoreSpecializationRecipes(core.plan.recipes).some(
				(selection) =>
					selection.function === id &&
					selection.kind === "guarded-direct-call" &&
					selection.representation === "finite-function-set",
			)
		);
	};
	// The functions a call guesses show as the indices its callee checks compare against.
	const checked = (functionName: string) => {
		const fn = core.program.function(named(functionName));
		return new Set(
			[...fn.instructionIds()].flatMap((instruction) =>
				fn.instructionKind(instruction) === "operation" &&
				(fn.instructionOpcodeName(instruction) === "guardFunctionIndex" ||
					fn.instructionOpcodeName(instruction) === "guardClosureEnvironment")
					? [fn.instructionAttributes(instruction).functionIndex]
					: [],
			),
		);
	};
	// The functions a planned guarded call in the function compares its callee against.
	const guardedTargets = (functionName: string) =>
		new Set(
			projectCoreSpecializationRecipes(core.plan.recipes).flatMap((selection) =>
				selection.function === named(functionName) &&
				selection.kind === "guarded-direct-call"
					? (selection.targetFunctions ?? [])
					: [],
			),
		);
	return { core, named, guessed, checked, guardedTargets };
}

describe("instance method hints", () => {
	it("keeps application calls from guessing toolchain methods", () => {
		const toolchainModule = "maligator:hint-toolchain";
		const toolchainSource = `${BOX}${BOX_LOOP}
const box = new Box();
for (let index = 0; index < 64; index += 3) box.add(index);
globalThis.__hintedBoxCount = boxed(box);`;
		const { core, named, guessed } = compile(
			"toolchain",
			`import "${toolchainModule}";${MAP_LOOP}`,
			{ virtualModules: new Map([[toolchainModule, { source: toolchainSource }]]) },
		);
		expect(core.program.function(named("has")).metadata.toolchain).toBe(true);
		expect(guessed("probe")).toBe(false);
		// Toolchain code still takes its own methods as hints.
		expect(guessed("boxed")).toBe(true);
	});

	it("lets a builtin collection plan keep a call that a method name only guesses at", () => {
		const { core, named } = compile(
			"collection",
			`
class Scan {
	#keys = [];
	add(key) {
		this.#keys.push(key);
	}
	has(key) {
		for (let index = 0; index < this.#keys.length; index++)
			if (this.#keys[index] === key) return true;
		return false;
	}
}
const scan = new Scan();
for (let index = 0; index < 64; index += 3) scan.add(index);
console.log(scan.has(3));${MAP_LOOP}`,
		);
		const plans = projectCoreSpecializationRecipes(core.plan.recipes).filter(
			(selection) => selection.function === named("probe"),
		);
		expect(plans.map((selection) => selection.kind)).toContain(
			"builtin-collection-call-chain",
		);
		expect(plans.some((selection) => selection.kind === "guarded-direct-call")).toBe(
			false,
		);
	});

	it("guards the static method of a captured class at a collection-named call", () => {
		const { named, checked, guardedTargets } = compile(
			"static-method",
			`function make() {
				class Brand {
					static #key;
					static has(target) { return #key in target; }
				}
				return function probe(target, count) {
					let hits = 0;
					for (let i = 0; i < count; i++) if (Brand.has(target)) hits++;
					return hits;
				};
			}
			console.log(make()({}, 32));`,
		);
		expect(new Set([...checked("probe"), ...guardedTargets("probe")])).toContain(
			named("has"),
		);
	});

	it("keeps script method dispatch when constructor inlining joins two receiver paths", () => {
		const { core, named, checked, guardedTargets } = compile(
			"constructor-join",
			`class Bag {
				has(value) { return value === 1; }
				get(value) { return this.has(value); }
			}
			function probe(value, count) {
				let hits = 0;
				for (let i = 0; i < count; i++) if (new Bag().get(value)) hits++;
				return hits;
			}
			console.log(probe(1, 32));`,
		);
		const fn = core.program.function(named("probe"));
		expect(new Set([...checked("probe"), ...guardedTargets("probe")])).toContain(
			named("get"),
		);
		for (const site of fn.instructionIds()) {
			if (
				fn.instructionKind(site) !== "operation" ||
				fn.instructionOpcodeName(site) !== "call"
			)
				continue;
			const hint = fn.instructionAttributes(site).knownBuiltinCall;
			if (typeof hint === "object" && hint !== null && "operation" in hint)
				expect(hint.operation).not.toMatch(/^(?:Weak)?(?:Map|Set)\.prototype\./);
		}
	});

	it.each([
		["a module binding", "", ""],
		["a closure binding", "function make() {", "return run; }\nconst run = make();"],
	])("guesses the method of the one object literal %s holds", (_name, open, close) => {
		const { guessed } = compile(
			"literal",
			`${open}
const api = { add(a, b) { return a + b; }, mul(a, b) { return a * b; } };
function run(n) {
	let acc = 0;
	for (let i = 0; i < n; i++) acc = api.add(acc, api.mul(i & 15, 3)) | 0;
	return acc;
}
${close}
console.log(run(64));`,
		);
		expect(guessed("run")).toBe(true);
	});

	it("guesses a function declaration an object literal holds by name", () => {
		const { guessed } = compile(
			"named",
			`
function add(a, b) { return a + b; }
function scale(a, b) { return a * b; }
const api = { add, mul: scale };
function run(n) {
	let acc = 0;
	for (let i = 0; i < n; i++) acc = api.add(acc, api.mul(i & 15, 3)) | 0;
	return acc;
}
console.log(run(64));`,
		);
		expect(guessed("run")).toBe(true);
	});

	it("checks every class method and literal function a dispatching name shares", () => {
		const { named, checked } = compile(
			"shared-name",
			`
class Counter {
	constructor() { this.step = 1; }
	next(value) { return value + this.step; }
}
function twice(value) { return value * 2; }
const doubler = { next: twice };
function run(n, source) {
	let acc = 0;
	for (let i = 0; i < n; i++) acc = source.next(acc) | 0;
	return acc;
}
console.log(run(64, new Counter()), run(8, doubler));`,
		);
		expect(checked("run")).toEqual(new Set([named("next"), named("twice")]));
	});

	it.each([
		["properties of its exports", "exports.add = function (a, b) { return a + b; };"],
		["its module.exports literal", "module.exports = { add(a, b) { return a + b; } };"],
	])("guesses a required CommonJS module's method from %s", (_name, exports) => {
		const { guessed } = compile(
			"required",
			`const util = require("./required-util.cjs");
function run(n) {
	let acc = 0;
	for (let i = 0; i < n; i++) acc = util.add(acc, i) | 0;
	return acc;
}
console.log(run(64));`,
			{ modules: { "required-util.cjs": exports }, extension: "cjs" },
		);
		expect(guessed("run")).toBe(true);
	});

	it("guesses the method of its own object that a method calls on `this`, over a collection", () => {
		const { named, guardedTargets } = compile(
			"sibling",
			`
const response = {};
response.set = function assign(field, value) { this.headers[field] = value; return this; };
response.get = function lookup(field) { return this.headers[field]; };
response.send = function send(body) {
	if (this.get("type") === undefined) this.set("type", "text");
	return body.length;
};
const instance = Object.create(response);
instance.headers = {};
console.log(instance.send("ok"));`,
		);
		expect(guardedTargets("send")).toEqual(new Set([named("lookup"), named("assign")]));
	});

	it("guesses an object literal's function for a name the method's own object lacks", () => {
		const { named, guardedTargets } = compile(
			"lacking",
			`
const response = {};
response.send = function send(body) {
	this.record(body);
	return body.length;
};
function makeResponse(chunks) {
	return Object.setPrototypeOf({ record(chunk) { chunks.push(chunk); } }, response);
}
const chunks = [];
console.log(makeResponse(chunks).send("ok"), chunks.join());`,
		);
		expect(guardedTargets("send")).toEqual(new Set([named("record")]));
	});

	it.each([
		["destructures it", "const { parse } = require('./parse.cjs');"],
		["reads it from the module", "const parse = require('./parse.cjs').parse;"],
	])("guesses a required module's function a binding %s", (_name, binding) => {
		const { named, guardedTargets } = compile(
			"required-function",
			`${binding}
function run(text) { return parse(text) * 2; }
exports.run = run;
console.log(run("abc"));`,
			{
				modules: {
					"parse.cjs": "exports.parse = function parse(text) { return text.length; };",
				},
				extension: "cjs",
			},
		);
		expect(guardedTargets("run")).toEqual(new Set([named("parse")]));
	});

	it.each([
		["a static name", "Point.prototype.shift = function (by) {"],
		["a constant computed key", 'Point.prototype["shift"] = function (by) {'],
	])(
		"guesses a method assigned to a constructor's prototype under %s",
		(_name, method) => {
			const { guessed } = compile(
				"prototype-method",
				`
function Point(x) { this.x = x; }
${method} return this.x + by; };
function run(point, n) {
	let acc = 0;
	for (let i = 0; i < n; i++) acc = (acc + point.shift(i)) | 0;
	return acc;
}
console.log(run(new Point(3), 64));`,
			);
			expect(guessed("run")).toBe(true);
		},
	);

	it.each([
		["reads only its parameters", "function (by) { return this.x + by; }", true],
		["reads arguments", "function () { return this.x + arguments[0]; }", false],
		["takes rest parameters", "function (...by) { return this.x + by[0]; }", false],
	])(
		"guesses a prototype method outside a loop only when it %s",
		(_name, method, expected) => {
			const { guessed } = compile(
				"prototype-call",
				`
function Point(x) { this.x = x; }
Point.prototype.shift = ${method};
function run(point, values) {
	let sum = 0;
	for (let i = 0; i < values.length; i++) sum += values[i];
	return point.shift(sum);
}
console.log(run(new Point(3), [1, 2, 3]));`,
			);
			expect(guessed("run")).toBe(expected);
		},
	);

	it("does not guess a class method outside a loop", () => {
		const { guessed } = compile(
			"class-call",
			`
class Point {
	constructor(x) { this.x = x; }
	shift(by) { return this.x + by; }
}
function run(point, values) {
	let sum = 0;
	for (let i = 0; i < values.length; i++) sum += values[i];
	return point.shift(sum);
}
console.log(run(new Point(3), [1, 2, 3]));`,
		);
		expect(guessed("run")).toBe(false);
	});

	it.each([
		[
			"an owner a call returns",
			"function make() { return function (x) { this.x = x; }; }\nconst Point = make();\nPoint.prototype.shift = function (by) { return this.x + by; };",
		],
		[
			"a method a call returns",
			"function Point(x) { this.x = x; }\nfunction method() { return function (by) { return this.x + by; }; }\nPoint.prototype.shift = method();",
		],
	])("does not guess a prototype method from %s", (_name, source) => {
		const { guessed } = compile(
			"prototype-indirect",
			`${source}
function run(point, n) {
	let acc = 0;
	for (let i = 0; i < n; i++) acc = (acc + point.shift(i)) | 0;
	return acc;
}
console.log(run(new Point(3), 64));`,
		);
		expect(guessed("run")).toBe(false);
	});

	it("does not guess from a binding assigned another value", () => {
		const { guessed } = compile(
			"reassigned",
			`
let api = { add(a, b) { return a + b; } };
function run(n) {
	let acc = 0;
	for (let i = 0; i < n; i++) acc = api.add(acc, i) | 0;
	return acc;
}
console.log(run(64));
api = { add: Math.max };
console.log(run(64));`,
		);
		expect(guessed("run")).toBe(false);
	});

	it("lets application methods guess application callees", () => {
		const { guessed } = compile(
			"application",
			`${BOX}${BOX_LOOP}${MAP_LOOP}
const box = new Box();
for (let index = 0; index < 64; index += 3) box.add(index);
console.log(boxed(box));`,
		);
		expect(guessed("probe")).toBe(true);
	});
});

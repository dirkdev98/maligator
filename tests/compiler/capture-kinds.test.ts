import { readFileSync } from "node:fs";
import * as path from "node:path";
import { expect, test } from "vitest";
import { checkAnswers, FamilyAnalysis } from "../../src/compiler/analysis.ts";
import { analyzeModule } from "../../src/compiler/analyzed-module.ts";
import type { AnalyzeOptions } from "../../src/compiler/analyzed-module.ts";
import { checkCaptureKinds } from "../../src/compiler/capture-vectors.ts";
import { familyInputs } from "../../src/compiler/facts.ts";
import { MODULE_BODY } from "../../src/compiler/graph.ts";
import {
	captureKindMask,
	compact,
	familyIr,
	isGuardedCall,
	Op,
	READ_CONTEXT,
	toGraph,
} from "../../src/compiler/ir.ts";
import type { FamilyIr, Graph } from "../../src/compiler/ir.ts";
import { planFamily } from "../../src/compiler/plan.ts";
import { runtime } from "../../src/compiler/runtime-operations.ts";
import type { RuntimeName } from "../../src/compiler/runtime-operations.ts";
import { kindsByOperation } from "../../src/compiler/types.ts";
import { ANY, Type } from "../../src/compiler/value-types.ts";
import { repositoryRoot, sha256 } from "./program.ts";

function analyze(source: string, options: AnalyzeOptions = {}) {
	return analyzeModule("main.js", "dependency", source, { digest: sha256, ...options });
}

function readKinds(
	ir: FamilyIr,
	accepts: (op: number, at: number) => boolean,
): Array<number> {
	return [...ir.op].flatMap((op, at) =>
		accepts(op, at) ? [kindsByOperation(ir, at)!] : [],
	);
}

function copies(ir: FamilyIr): Array<number> {
	return readKinds(ir, (op) => op === Op.CaptureRead);
}

function cells(ir: FamilyIr): Array<number> {
	return readKinds(ir, (op, at) => op === Op.Runtime && ir.a[at] === READ_CONTEXT);
}

function plannedCalls(module: ReturnType<typeof analyze>, name: string) {
	const summary = module.outline.families.find(
		({ name: family }) => module.family(family).functionName === name,
	)!;
	const { inputs } = familyInputs(module.outline, summary, true)!;
	const { ir } = planFamily(module, summary.name, inputs, { keepCalls: true });
	const analysis = FamilyAnalysis.begin(ir, "calls");
	try {
		const kinds = analysis.types;
		return [...ir.op].flatMap((op, site) =>
			isGuardedCall(op) || op === Op.CallMethod || op === Op.CallValue
				? [{ op, kinds: kinds[site] }]
				: [],
		);
	} finally {
		analysis.finish();
	}
}

test("a captured copy and its family's result keep the maker's Number", () => {
	const module = analyze(`export function make(input) {
		const value = input | 0;
		return function read() { return value; };
	}`);
	expect(copies(module.family("make/read"))).toEqual([Type.number]);
	expect(
		module.outline.families.find(({ name }) => name === "make/read")?.calls?.result
			?.kinds,
	).toBe(Type.number);
});

test("a class method passes a captured template through two makers", () => {
	const module = analyze(`export function make(input) {
		const label = \`meter:\${input}\`;
		return class Meter {
			read() { return function later() { return function last() { return label; }; }; }
		};
	}`);
	const child = module.outline.families.find(({ name }) => name.endsWith("/last"))!;
	expect(copies(module.family(child.name))).toEqual([Type.string]);
});

test("a copied call result waits for the program's solve", () => {
	const module = analyze(`export function make(read) {
		const value = read();
		return function later() { return value; };
	}`);
	expect(copies(module.family("make/later"))).toEqual([ANY]);
});

test("the maker can narrow a copied parameter at the store", () => {
	const module = analyze(`export function make(value) {
		if (typeof value !== "string") return;
		return function read() { return value; };
	}`);
	expect(copies(module.family("make/read"))).toEqual([Type.string]);
});

test("a cell whose closure increments it stays Number", () => {
	const module = analyze(`export function make() {
		let value = 0;
		return function next() { return value++; };
	}`);
	expect(cells(module.family("make/next"))).toEqual([Type.number]);
});

// One direct `eval` or mapped `arguments` object anywhere in the file would leave every cell
// of it unknown, and the native test would compare programs that never use a cell's kinds.
test("the fixture of the native test has cells whose kinds are known", () => {
	const fixture = path.join(repositoryRoot, "tests/local/capture-kinds.cjs");
	const module = analyze(readFileSync(fixture, "utf8"), { commonJS: [] });
	const known = module.outline.families
		.flatMap(({ name }) => cells(module.family(name)))
		.filter((kinds) => kinds !== ANY);
	expect(known.length).toBeGreaterThan(0);
});

test("a loop's copied context includes both its initial and subsequent values", () => {
	const module = analyze(`export function make(take) {
		for (let value = 0; take(); value = "next")
			take(function read() { return value; }, function write() { value = "sibling"; });
	}`);
	expect(cells(module.family("make/read"))).toEqual([Type.number | Type.string]);
});

test("a write after yield widens the cell read by a previously made closure", () => {
	const module = analyze(`export function* make() {
		let value = 5;
		yield function read() { return value; };
		value = "later";
	}`);
	expect(cells(module.family("make/read"))).toEqual([Type.number | Type.string]);
});

test.each([
	[
		"mapped arguments",
		`exports.make = function make(value) {
			value = 1;
			const args = arguments;
			unknown(args);
			return function read() { return value; };
		};`,
		{ commonJS: [] },
	],
	[
		"direct eval",
		`export function make(text) {
			let value = 1;
			eval(text);
			return function read() { return value; };
		}`,
		{ evalPolicy: true },
	],
	[
		"direct eval in another closure",
		`export function make(text) {
			let value = 1;
			return [function run() { return eval(text); }, function read() { return value; }];
		}`,
		{ evalPolicy: true },
	],
] satisfies Array<[string, string, AnalyzeOptions]>)(
	"a cell exposed through %s has unrestricted kinds",
	(_case, source, options) => {
		const module = analyze(source, options);
		const child = module.outline.families.find(({ name }) => name.endsWith("/read"))!;
		expect(cells(module.family(child.name))).toEqual([ANY]);
	},
);

test("a new sibling assignment changes the reader's body but preserves the independent reader", () => {
	const source = (edit: string) => `export function make(a, b) {
		let value = a | 0;
		const other = b | 0;
		return [function read() { return value; }, function independent() { return other; }, function set() { ${edit} }];
	}`;
	const before = analyze(source("0"));
	const after = analyze(source('value = "new";'), { previous: before.outline.families });
	const body = (module: typeof before, name: string) =>
		module.outline.families.find((summary) => summary.name === name)!.body;
	expect(copies(before.family("make/read"))).toEqual([Type.number]);
	expect(cells(after.family("make/read"))).toEqual([Type.number | Type.string]);
	expect(body(after, "make/read")).not.toBe(body(before, "make/read"));
	expect(body(after, "make/independent")).toBe(body(before, "make/independent"));
});

test("editing a captured callee changes its proven result while keeping the dispatch guard", () => {
	const source = (result: string) => `export function use(input) {
		function target() { return ${result}; }
		return function reader() { return target() + input; };
	}`;
	const before = analyze(source("1"), { limits: "apart" });
	const after = analyze(source('"replacement"'), {
		limits: "apart",
		previous: before.outline.families,
	});
	expect(plannedCalls(before, "reader")).toEqual([
		{ op: Op.GuardedCallValue, kinds: Type.number },
	]);
	expect(plannedCalls(after, "reader")).toEqual([
		{ op: Op.GuardedCallValue, kinds: Type.string },
	]);
});

test("a call of a closure where it is made keeps a guarded Number result", () => {
	const source = `export function read(input) {
		const copied = input | 0;
		return (function increment() { return copied + 1; })() + input;
	}`;
	const module = analyze(source, { limits: "apart" });
	expect(plannedCalls(module, "read")).toEqual([
		{ op: Op.GuardedCallValue, kinds: Type.number },
	]);
});

test("calls of private methods and getters keep their results with the guard", () => {
	const source = `export class Meter {
		#length() { return 4; }
		get #label() { return "meter"; }
		measure(input) { return [this.#length() + input, this.#label + input]; }
	}`;
	const module = analyze(source, { limits: "apart" });
	expect(plannedCalls(module, "measure")).toEqual([
		{ op: Op.GuardedCallMethod, kinds: Type.number },
		{ op: Op.GuardedCallMethod, kinds: Type.string },
	]);
});

test("the return from a public method lookup stays unrestricted", () => {
	const module = analyze(`export class Meter {
		length() { return 4; }
		measure(input) { return this.length() + input; }
	}`);
	expect(plannedCalls(module, "measure").map(({ kinds }) => kinds)).toEqual([ANY]);
});

test("choosing between captured functions leaves target identity open", () => {
	const module = analyze(`export function make(flag) {
		const target = flag ? () => 1 : () => "other";
		return function read() { return target(); };
	}`);
	const requests = module.outline.families.find(({ name }) => name === "make/read")!.calls
		?.requests;
	expect(requests).toHaveLength(1);
	expect(requests![0]!.callee).toHaveLength(2);
	expect(requests![0]!.certain).toBeUndefined();
});

test("direct eval that can replace a captured callee leaves its identity open", () => {
	const module = analyze(
		`export function make(text) {
			let target = function target() { return 1; };
			eval(text);
			return function read() { return target(); };
		}`,
		{ evalPolicy: true },
	);
	const requests = module.outline.families.find(({ name }) => name === "make/read")!.calls
		?.requests;
	expect(requests).toHaveLength(1);
	expect(requests![0]!.certain).toBeUndefined();
});

test("constructing a captured class records certainty on the request", () => {
	const module = analyze(`export function make() {
		class Target {}
		return function read() { return new Target(); };
	}`);
	const requests = module.outline.families.find(({ name }) => name === "make/read")!.calls
		?.requests;
	expect(requests).toEqual([
		expect.objectContaining({ constructs: true, certain: true }),
	]);
});

test.each(["copy", "cell"] as const)(
	"checked compilation rejects an incorrect %s promise",
	(place) => {
		const module = analyze(`export function make(value) {
		let cell = 0;
		const captured = value | 0;
		return [function read() { return [cell, captured]; }, function set() { cell++; }];
	}`);
		const maker = module.family("make");
		const child = module.family("make/read");
		const families = new Map(
			module.outline.families.map(({ name }) => [name, module.family(name)]),
		);
		const c = child.c.slice();
		const contextKinds = new Map(child.contextKinds);
		if (place === "copy") {
			const index = child.op.findIndex(
				(op, at) => op === Op.CaptureRead && kindsByOperation(child, at) === Type.number,
			);
			expect(index).toBeGreaterThanOrEqual(0);
			c[index] = captureKindMask(Type.string);
		} else {
			const index = child.op.findIndex(
				(op, at) => op === Op.Runtime && child.a[at] === READ_CONTEXT,
			);
			expect(index).toBeGreaterThanOrEqual(0);
			contextKinds.set(index, Type.string);
		}
		families.set(
			child.name,
			familyIr({ ...child, contextKinds }, { ...child, c }, child),
		);
		expect(() =>
			checkCaptureKinds(
				families,
				[...families.keys()].filter((name) => name.startsWith("make")),
				(name) => (name === maker.name ? null : maker.name),
			),
		).toThrow("exceeds published capture kinds");
	},
);

test("checked compilation rejects publication before the captured slot is filled", () => {
	const module = analyze(`export function make(input, publish) {
		const value = input | 0;
		const read = function read() { return value; };
		publish(read);
		return read;
	}`);
	const child = module.family("make/read");
	const graph = toGraph(module.family("make"));
	const store = graph.op.indexOf(Op.CaptureStore);
	const publish = graph.op.indexOf(Op.CallValue);
	const block = graph.blocks.find((block) => block.includes(publish))!;
	block.splice(block.indexOf(store), 1);
	block.splice(block.indexOf(publish) + 1, 0, store);
	const maker = compact(graph);
	FamilyAnalysis.verify(maker);
	const families = new Map([
		[maker.name, maker],
		[child.name, child],
	]);
	expect(() =>
		checkCaptureKinds(families, [...families.keys()], (name) =>
			name === maker.name ? null : maker.name,
		),
	).toThrow("before its capture store");
});

test("checked compilation accepts a class that is linked to its parent before its private method is stored", () => {
	checkAnswers(true);
	try {
		expect(() =>
			analyze(`class Base {}
export class Derived extends Base {
	#size() { return 1; }
	constructor() { super(); this.size = this.#size(); }
}`),
		).not.toThrow();
	} finally {
		checkAnswers(false);
	}
});

// The key of the static field runs while the class has no value yet, so the name of the
// class lives in a context, and the class is written there before its method is stored.
const NAMED_EARLY = `class Early {
	#m() { return 7; }
	f = this.#m();
	static size = limit;
	static [(() => { try { return Early.name; } catch { return "early"; } })()] = 1;
}`;
// A binding that is assigned is read from its cell, which throws while it has no value.
const LIMIT = "let limit = 3; export function grow() { limit++; }";
const UNPROTECTED = `${LIMIT} export ${NAMED_EARLY}`;
const PROTECTED = `${LIMIT}
export function make() { try { ${NAMED_EARLY} return Early; } catch (error) { return error; } }`;

function checked(source: string) {
	checkAnswers(true);
	try {
		return analyze(source);
	} finally {
		checkAnswers(false);
	}
}

test("checked compilation accepts a class that the context of its name holds before its private method is stored", () => {
	expect(() => checked(UNPROTECTED)).not.toThrow();
});

test("checked compilation accepts such a class where only a failed allocation could reach a handler before the store", () => {
	expect(() => checked(PROTECTED)).not.toThrow();
});

test("checked compilation accepts a class with a private method where a handler is in reach", () => {
	expect(() =>
		checked(`export function make() {
	try { class C { #m() { return 7; } f = this.#m(); } return C; } catch (error) { return error; }
}`),
	).not.toThrow();
});

/** Checks the family `maker` of `source` after `change` reordered what it does. */
function checkReordered(source: string, maker: string, change: (graph: Graph) => void) {
	const module = analyze(source, { limits: "apart" });
	const names = module.outline.families.map(({ name }) => name);
	const graph = toGraph(module.family(maker));
	change(graph);
	const reordered = compact(graph);
	FamilyAnalysis.verify(reordered);
	const families = new Map(
		names.map((name) => [name, name === maker ? reordered : module.family(name)]),
	);
	const parents = new Map(
		module.outline.families.map(({ name, owner }) => [name, owner]),
	);
	checkCaptureKinds(families, names, (name) => parents.get(name) ?? null);
}

function firstRuntime(graph: Graph, name: RuntimeName): number {
	return graph.op.findIndex(
		(op, site) => op === Op.Runtime && graph.a[site] === runtime(name),
	);
}

function blockOf(graph: Graph, site: number): Array<number> {
	return graph.blocks.find((block) => block.includes(site))!;
}

/** The store of the private method, which follows the write of the class to its context. */
function methodStore(graph: Graph): number {
	const held = firstRuntime(graph, "initializeContext");
	return graph.op.findIndex((op, site) => op === Op.CaptureStore && site > held);
}

test("checked compilation rejects a call that gets the prototype of a closure before its captured slot is filled", () => {
	expect(() =>
		checkReordered(
			`export function make(input, publish) {
				const value = input | 0;
				const Read = function () { return value; };
				publish([1], Read.prototype);
				return Read;
			}`,
			"make",
			(graph) => {
				const store = graph.op.indexOf(Op.CaptureStore);
				const call = graph.op.indexOf(Op.CallValue);
				const block = blockOf(graph, call);
				block.splice(block.indexOf(store), 1);
				block.splice(block.indexOf(call) + 1, 0, store);
			},
		),
	).toThrow("before its capture store");
});

test("checked compilation rejects a call that can read a class from its context before its private method is stored", () => {
	expect(() =>
		checkReordered(UNPROTECTED, MODULE_BODY, (graph) => {
			const call = graph.op.indexOf(Op.CallValue);
			const key = firstRuntime(graph, "key");
			const held = firstRuntime(graph, "initializeContext");
			const block = blockOf(graph, held);
			for (const moved of [call, key]) block.splice(block.indexOf(moved), 1);
			block.splice(block.indexOf(held) + 1, 0, call, key);
		}),
	).toThrow("before its capture store");
});

test("checked compilation rejects a read that can throw out of the maker before the private method of a class in its context is stored", () => {
	expect(() =>
		checkReordered(UNPROTECTED, MODULE_BODY, (graph) => {
			const store = methodStore(graph);
			const read = graph.op.indexOf(Op.ModuleRead);
			const block = blockOf(graph, read);
			block.splice(block.indexOf(store), 1);
			block.splice(block.indexOf(read) + 1, 0, store);
		}),
	).toThrow("before its capture store");
});

test("checked compilation rejects a read that can throw into a handler before the private method of a class in its context is stored", () => {
	expect(() =>
		checkReordered(PROTECTED, "make", (graph) => {
			const store = methodStore(graph);
			const from = blockOf(graph, store);
			from.splice(from.indexOf(store), 1);
			const check = blockOf(graph, graph.op.indexOf(Op.ModuleRead)).at(-1)!;
			graph.blocks[graph.b[check]!]!.unshift(store);
		}),
	).toThrow("before its capture store");
});

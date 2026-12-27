import { expect, test } from "vitest";
import { analyzeModule } from "../../src/compiler/analyzed-module.ts";
import type { AnalyzeOptions } from "../../src/compiler/analyzed-module.ts";
import { CompileError } from "../../src/compiler/diagnostics.ts";
import { lowerCandidateModule as lowerModuleDeclarations } from "../../src/compiler/frontend/module.ts";
import { COMMONJS_WRAPPER } from "../../src/compiler/graph.ts";
import { GlobalRead, GlobalWrite, Op, cellSlot } from "../../src/compiler/ir.ts";
import { runtime } from "../../src/compiler/runtime-operations.ts";

function lowered(source: string, options: AnalyzeOptions = {}) {
	const module = lowerModuleDeclarations("main.js", "dependency", source, options);
	return {
		target: module.moduleTarget,
		createdRequireSites: module.createdRequireSites,
		family(name = "f") {
			for (const { families } of module.declarations) {
				for (const { ir } of families.values()) {
					if (ir.name === name || ir.functionName === name) return ir;
				}
			}
			throw new Error(`No function named ${name}`);
		},
	};
}

test("a write to a shadowing spelling promotes a module function to a cell", () => {
	const reading = "function c(){ return a() }";
	const module = (body: string) =>
		lowered(`function a(){} function b(){ ${body} } ${reading}`);

	const shadowWrite = module("let a; a = 1");
	expect(shadowWrite.target("a")).toMatchObject({
		kind: "moduleCell",
		readFlags: { hoisted: true },
		mutable: true,
	});
	expect([...shadowWrite.family("c").op]).toEqual([
		Op.ModuleRead,
		Op.CallValue,
		Op.Return,
	]);

	for (const body of ["let z; z = 1", "o.a = 1"]) {
		const direct = module(body);
		expect(direct.target("a")).toEqual({
			kind: "family",
			family: "a",
			early: true,
			immutable: false,
		});
		expect([...direct.family("c").op]).toEqual([Op.Call, Op.Return]);
	}
});

test("a possible early call reads a function-valued const cell before a direct call", () => {
	const source = "const x=()=>1; function f(){return x(sample())}";
	const early = lowered(source);
	expect(early.target("x")).toMatchObject({
		kind: "family",
		early: true,
		immutable: true,
	});
	expect(early.family().op).not.toContain(Op.ModuleRead);

	const late = lowered(`f(); ${source}`);
	expect(late.target("x")).toMatchObject({
		kind: "moduleCell",
		readFlags: { hoisted: false },
		mutable: false,
		family: "x",
	});
	const { op } = late.family();
	const read = op.indexOf(Op.ModuleRead);
	const argument = op.indexOf(Op.CallValue);
	expect(read).toBeGreaterThanOrEqual(0);
	expect(argument).toBeGreaterThan(read);
	expect(op.indexOf(Op.Call)).toBeGreaterThan(argument);
});

test("a static primitive is read by name from the module constant table", () => {
	const module = lowered("const x=1; function f(){return x}");
	expect(module.target("x")).toEqual({ kind: "constant", early: true });
	expect(module.family().constantRefs).toEqual([{ specifier: null, name: "x" }]);
});

test("a module lexical gets a cell when another family starts reading it", () => {
	const source = "let x=sample(); function f(){return x}";
	const shared = lowered(source);
	expect(shared.target("x")).toMatchObject({
		kind: "moduleCell",
		readFlags: { hoisted: false },
	});
	expect(lowered(source.replace("return x", "return 1")).target("x")).toEqual({
		kind: "moduleLexical",
	});
});

test.each([
	[
		'import {value as x} from "./data.js";',
		{ specifier: "./data.js", name: "value", local: "x" },
	],
	['import x from "./data.js";', { specifier: "./data.js", name: "default", local: "x" }],
	[
		'import source x from "./kernel";',
		{ specifier: "./kernel", name: "default", local: "x" },
	],
	[
		'import * as x from "./data.js";',
		{ specifier: "./data.js", name: "", namespace: true },
	],
	[
		'import defer * as x from "./data.js";',
		{ specifier: "./data.js", name: "", namespace: true, deferred: true },
	],
])("keeps the linked constant reference for %s", (declaration, ref) => {
	const module = lowered(`${declaration} function f(){return x}`);
	const target = module.target("x");
	expect(target).toEqual({ kind: "linked", ref });
	expect(module.target("x")).toBe(target);
	expect(module.family().constantRefs).toEqual([ref]);
});

test("a preceding request shifts a loaded import's namespace cell", () => {
	const source = 'import {value as x} from "./data.js"; function f(){return x}';
	for (const [prefix, slot] of [
		["", 0],
		['import "./other.js"; ', 1],
	] as const) {
		const module = lowered(prefix + source, { loaded: true });
		expect(module.target("x")).toEqual({
			kind: "loaded",
			namespaceSlot: slot,
			imported: "value",
		});
		const ir = module.family();
		const read = ir.op.indexOf(Op.ModuleRead);
		expect(read).toBeGreaterThanOrEqual(0);
		expect(cellSlot(ir.c[read]!)).toBe(slot);
		expect([...ir.op]).toEqual([Op.ModuleRead, Op.GetNamed, Op.Return]);
	}
});

test("deferred and eager loaded namespaces of the same request use separate cells", () => {
	const module = lowered(
		'import * as eager from "./data.js"; import defer * as x from "./data.js"; function f(){return x}',
		{ loaded: true },
	);
	expect(module.target("eager")).toEqual({ kind: "loaded", namespaceSlot: 0 });
	expect(module.target("x")).toEqual({ kind: "loaded", namespaceSlot: 1 });
	expect([...module.family().op]).toEqual([Op.ModuleRead, Op.Return]);
});

test("loading at runtime replaces a host slot with a namespace lookup", () => {
	const source = 'import {readFile as x} from "node:fs"; function f(){return x}';
	const linked = lowered(source);
	const host = linked.target("x");
	if (host.kind !== "host") throw new Error("Expected a host slot");
	const ir = linked.family();
	const read = ir.op.indexOf(Op.Runtime);
	expect(ir.a[read]).toBe(runtime("hostRead"));
	expect(ir.constants).toContain(host.slot);

	const loaded = lowered(source, { loaded: true });
	expect(loaded.target("x")).toEqual({
		kind: "loaded",
		namespaceSlot: 0,
		imported: "readFile",
	});
	expect([...loaded.family().op]).toEqual([Op.ModuleRead, Op.GetNamed, Op.Return]);
});

test("typeof changes the absent global read mode", () => {
	const module = lowered("function f(){ return typeof x }");
	expect(module.target("x")).toEqual({ kind: "global" });
	const ir = module.family();
	expect(ir.b[ir.op.indexOf(Op.Global)]).toBe(GlobalRead.typeof);
});

test("an unsupported external read reports its identifier's UTF-16 column", () => {
	const source = "function f() {\r\n\t/*🌱*/ return missing;\r\n}\r\nf();";
	const compile = () =>
		analyzeModule("main.js", "entry", source, {
			script: "strict",
			evalCode: {
				strict: true,
				context: "module",
				environments: [
					{
						bindings: [
							{ name: "missing", kind: "immutable", location: { kind: "unsupported" } },
						],
					},
				],
			},
		});
	expect(compile).toThrow(
		new CompileError([
			{
				file: "main.js",
				line: 2,
				column: 16,
				message: "unsupported direct eval binding `missing`",
			},
		]),
	);
});

test("an imported spelling replaces an immutable global literal", () => {
	const source = "function f(){return undefined}";
	const absent = lowered(source, { mutablePrimordials: true });
	expect(absent.target("undefined")).toEqual({ kind: "global" });
	expect([...absent.family().op]).toEqual([Op.Undefined, Op.Return]);

	const declared = lowered(`import {value as undefined} from "./data.js"; ${source}`);
	expect(declared.family().constantRefs).toEqual([
		{ specifier: "./data.js", name: "value", local: "undefined" },
	]);
});

test.each([
	["Number", [Op.ToNumber]],
	["Boolean", [Op.Not, Op.Not]],
	["String", [Op.BuiltinCall]],
] as const)(
	"a plain %s call uses its override only with locked primordials",
	(name, ops) => {
		const source = `function f(x){return ${name}(x)}`;
		const locked = lowered(source).family();
		expect([...locked.op].slice(1)).toEqual([...ops, Op.Return]);
		const mutable = lowered(source, { mutablePrimordials: true }).family();
		expect(mutable.op).toContain(Op.Global);
		expect(mutable.op).toContain(Op.CallValue);
	},
);

test("a child vector keeps first-use order across its transitive and immediate captures", () => {
	const ir = lowered(
		"function f(x){return function g(y){return function h(){return [x,y,x]}}}",
	).family("g");
	expect(ir.vectors[ir.a[ir.op.indexOf(Op.Captures)]!]).toEqual(["\0f\0x", "y"]);
});

test("tied siblings fill each other's capture slots after both closures exist", () => {
	const { op, a, b, bindings, closures } = lowered(
		"function f(){return a; function a(){return b} function b(){return a}}",
	).family();
	const lastClosure = op.lastIndexOf(Op.Closure);
	const stores = [...op.keys()].filter((row) => op[row] === Op.CaptureStore);
	expect(stores.map((row) => [bindings[a[row]!], closures[a[b[row]!]!]])).toEqual([
		["a", "f/a"],
		["b", "f/b"],
	]);
	expect(stores[0]).toBeGreaterThan(lastClosure);
});

test("attaches a known createRequire base to the factory call in a nested call", () => {
	const base = "/a/entry.js";
	const source = `import { createRequire } from "node:module";
		function f(){return createRequire("${base}")("node:fs")}`;
	const module = lowered(source);
	const inner = source.indexOf("createRequire(");
	const outer = source.indexOf('("node:fs")');
	expect(module.createdRequireSites.get(inner)).toBe(base);
	expect(module.createdRequireSites.get(outer)).toBeUndefined();

	const { op, a, b, operands, names } = module.family();
	const call = op.indexOf(Op.CallValue);
	const attach = op.findIndex(
		(code, row) => code === Op.Runtime && a[row] === runtime("attachCreatedRequire"),
	);
	expect(call).toBeGreaterThanOrEqual(0);
	expect(attach).toBeGreaterThan(call);
	expect(op.lastIndexOf(Op.CallValue)).toBeGreaterThan(attach);
	const args = b[attach]!;
	expect(operands[args]).toBe(call);
	const spelling = operands[args + 1]!;
	expect(op[spelling]).toBe(Op.String);
	expect(names[a[spelling]!]).toBe(base);
});

test("an immutable module cell checks initialization on the write path", () => {
	const module = lowered("const x=sample(); function f(value){ x = value }");
	const ir = module.family();
	const read = ir.op.indexOf(Op.ModuleRead);
	const assign = ir.op.findIndex(
		(op, row) => op === Op.Runtime && ir.a[row] === runtime("assignConstant"),
	);
	expect(read).toBeGreaterThanOrEqual(0);
	expect(assign).toBeGreaterThan(read);
});

test("compound assignment uses the strict global read and write halves", () => {
	const ir = lowered("function f(value){ x += value }").family();
	const read = ir.op.indexOf(Op.Global);
	const write = ir.op.indexOf(Op.SetGlobal);
	expect(read).toBeGreaterThanOrEqual(0);
	expect(write).toBeGreaterThan(read);
	expect(ir.b[read]).toBe(GlobalRead.strict);
	expect(ir.b[write]).toBe(GlobalWrite.strict);
});

test.each([
	["Script", "function f(){return delete x}", { script: "sloppy" }, "f", "deleteGlobal"],
	[
		"CommonJS",
		"exports.answer = delete x",
		{ commonJS: [] },
		COMMONJS_WRAPPER,
		"deleteProperty",
	],
] as const)(
	"uses the %s global reference for sloppy unresolved deletion",
	(_goal, source, options, name, operation) => {
		const ir = lowered(source, options).family(name);
		const runtimeIds = [...ir.op].flatMap((op, row) =>
			op === Op.Runtime ? [ir.a[row]] : [],
		);
		expect(runtimeIds).toContain(runtime(operation));
		expect(ir.op).not.toContain(Op.Global);
	},
);

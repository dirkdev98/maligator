import { describe, expect, test } from "vitest";
import { definitionSymbol, FrameRecord } from "../../src/compiler/abi.ts";
import { decodeLocalBranch, FP, stur, ZR } from "../../src/compiler/arm64.ts";
import {
	emitFamily,
	familyInputs,
	solveProgram,
	verifySymbolClosure,
} from "../../src/compiler/compile.ts";
import type {
	AnalyzedModule,
	EmittedFamily,
	ProgramFacts,
} from "../../src/compiler/compile.ts";
import { resolveSpecifier } from "../../src/compiler/graph.ts";
import { Op } from "../../src/compiler/ir.ts";
import { readMachO } from "../../src/compiler/macho.ts";
import { exactRootCandidates } from "../../src/compiler/root-map.ts";
import { verifyObject, verifySsa } from "../../src/compiler/verify.ts";
import { analyzeProgram } from "./program.ts";

const TARGET = { arch: "arm64", minimumOs: "15.0", sdk: "15.0" } as const;

function compile(files: Record<string, string>): {
	modules: Map<string, AnalyzedModule>;
	program: ProgramFacts;
	emit(moduleId: string, family: string): EmittedFamily;
} {
	const modules = analyzeProgram(new Map(Object.entries(files)), "main.js");
	const program = solveProgram(
		"main.js",
		new Map([...modules].map(([id, module]) => [id, module.outline])),
		resolveSpecifier,
	);
	expect(program.diagnostics).toEqual([]);
	return {
		modules,
		program,
		emit(moduleId, family) {
			const module = modules.get(moduleId)!;
			const summary = module.outline.families.find((entry) => entry.name === family)!;
			return emitFamily(
				module,
				family,
				familyInputs(program, module.outline, summary),
				TARGET,
			);
		},
	};
}

function undefinedSymbols(object: Uint8Array): Array<string> {
	return readMachO(object)
		.symbols.filter((symbol) => (symbol.type & 0x0e) === 0)
		.map((symbol) => symbol.name);
}

const pair = (body: string) => ({
	"main.js": `import { pair } from "./pair.js"\nconst [f, g] = pair(2, 7)\nexport const total = f() + g()\n`,
	"pair.js": `export function pair(a, c) {\n  const f = () => ${body}\n  const g = () => c * 10\n  return [f, g]\n}\n`,
});

const debugProgram = (debug: boolean) => ({
	"main.js": `import { step } from "./lib.js"\nconsole.log(step(1))\n`,
	"lib.js": `import { DEBUG } from "./config.js"\nexport function step(n) {\n  if (DEBUG) { console.log(n) }\n  return n + 1\n}\n`,
	"config.js": `export const DEBUG = ${debug}\n`,
});

/** A family whose protected block compares, then calls with the result. */
function protectedCall() {
	return compile({
		"main.js":
			"function f(g, n) { try { return g(n === 1) } catch (e) { return e } }\nconsole.log(f((x) => x, 1))\n",
	})
		.modules.get("main.js")!
		.family("f");
}

describe("optimization", () => {
	test("an owner lays out a capture slot only for bindings its surviving closures read", () => {
		const layoutOf = (body: string) =>
			compile(pair(body))
				.modules.get("pair.js")!
				.outline.families.find((family) => family.name === "pair")!.layout;
		expect(layoutOf("a + c")).toEqual(["a", "c"]);
		expect(layoutOf("(false ? a : 0) + c")).toEqual(["c"]);
	});

	test("an imported constant that guards a branch removes the branch's code", () => {
		const helpersOf = (debug: boolean) =>
			undefinedSymbols(compile(debugProgram(debug)).emit("lib.js", "step").object);
		expect(helpersOf(true)).toContain("_mal_poc_call_method");
		expect(helpersOf(false)).not.toContain("_mal_poc_call_method");
	});
});

describe("verification", () => {
	test("a safepoint rejects a root row missing a live value", () => {
		const ir = compile({
			"main.js": `function preserve(fruit, inspect) { inspect(); return fruit; }
console.log(preserve({ name: "plum" }, () => {}))`,
		})
			.modules.get("main.js")!
			.family("preserve");
		const reach = ir.op.indexOf(Op.CallValue);
		const tagged = Uint8Array.from(ir.op, (op) => Number(op === Op.Param));
		expect(() =>
			exactRootCandidates(ir, tagged, new Map([[2 * reach, [ir.a[reach]!]]])),
		).toThrow(/root map.*without allocated homes/);
	});

	test("an operation reading its own result is rejected", () => {
		const ir = compile({
			"main.js": "function f(n) { return n + 1 }\nconsole.log(f(2))\n",
		})
			.modules.get("main.js")!
			.family("f");
		const add = ir.op.indexOf(Op.Add);
		const a = Int32Array.from(ir.a);
		a[add] = add;
		expect(() => verifySsa({ ...ir, a })).toThrow(
			`v${add}: operand v${add} does not dominate its use`,
		);
	});

	test("a join reading a value that only one of its branches defines is rejected", () => {
		const ir = compile({
			"main.js":
				"function f(n) { let r = 0; if (n > 1) r = n * 3; return r + n }\nconsole.log(f(2))\n",
		})
			.modules.get("main.js")!
			.family("f");
		const product = ir.op.indexOf(Op.Mul);
		const sum = ir.op.indexOf(Op.Add);
		const a = Int32Array.from(ir.a);
		a[sum] = product;
		expect(() => verifySsa({ ...ir, a })).toThrow(
			`v${sum}: operand v${product} does not dominate its use`,
		);
	});

	test("a protected block that may throw before its last operation is rejected", () => {
		const ir = protectedCall();
		// The call's argument comparison becomes one that may run user code and throw.
		const op = Uint8Array.from(ir.op);
		op[ir.op.indexOf(Op.StrictEq)] = Op.Lt;
		expect(() => verifySsa({ ...ir, op })).toThrow(/may throw before its last operation/);
	});

	test("an exception taken where no operation may have thrown is rejected", () => {
		const ir = protectedCall();
		const check = ir.op.indexOf(Op.Check);
		const op = Uint8Array.from(ir.op);
		const a = Int32Array.from(ir.a);
		op[check] = Op.Branch;
		a[check] = ir.op.indexOf(Op.StrictEq);
		expect(() => verifySsa({ ...ir, op, a })).toThrow(
			/exception taken where none may be pending/,
		);
	});

	test("an object whose prologue frame differs from its recorded frame size is rejected", () => {
		const family = compile(pair("a + c")).emit("pair.js", "pair");
		const expectation = {
			symbol: family.symbol,
			definition: definitionSymbol(family.symbol),
			references: new Set(family.references),
		};
		expect(() =>
			verifyObject(family.object, { ...expectation, frameSize: family.frameSize }),
		).not.toThrow();
		expect(() =>
			verifyObject(family.object, { ...expectation, frameSize: family.frameSize + 16 }),
		).toThrow(/prologue reserves \d+ bytes, expected \d+/);
	});

	test("an object that references a symbol outside its inputs is rejected", () => {
		const compiled = compile(pair("a + c"));
		const family = compiled.emit("main.js", "<module>");
		const callee = compiled.modules
			.get("pair.js")!
			.outline.families.find((entry) => entry.name === "pair")!.symbol;
		expect(family.references).toContain(callee);
		expect(() =>
			verifyObject(family.object, {
				symbol: family.symbol,
				definition: definitionSymbol(family.symbol),
				references: new Set(),
				frameSize: family.frameSize,
			}),
		).toThrow(`unresolvable reference to ${callee}`);
	});

	test("a relocation aimed past the last instruction is rejected", () => {
		const family = compile(pair("a + c")).emit("main.js", "<module>");
		const object = family.object.slice();
		const text = readMachO(object).sections[0]!;
		expect(text.relocationCount).toBeGreaterThan(0);
		new DataView(object.buffer, object.byteOffset, object.byteLength).setInt32(
			text.relocationOffset,
			text.size,
			true,
		);
		expect(() =>
			verifyObject(object, {
				symbol: family.symbol,
				definition: definitionSymbol(family.symbol),
				references: new Set(family.references),
				frameSize: family.frameSize,
			}),
		).toThrow(`relocation at ${text.size} is outside the code`);
	});

	test("a local branch aimed past the last instruction is rejected", () => {
		const family = compile({
			"main.js": "function f(n) { return n ? 2 : 3 }\nconsole.log(f(2))\n",
		}).emit("main.js", "f");
		const object = family.object.slice();
		const text = readMachO(object).sections[0]!;
		const view = new DataView(object.buffer, object.byteOffset, object.byteLength);
		let offset = 0;
		for (; offset < text.size; offset += 4) {
			if (
				decodeLocalBranch(view.getUint32(text.offset + offset, true), offset) !==
				undefined
			)
				break;
		}
		expect(offset).toBeLessThan(text.size);
		const branch = 0x14000000 | ((text.size - offset) / 4);
		view.setUint32(text.offset + offset, branch, true);
		expect(() =>
			verifyObject(object, {
				symbol: family.symbol,
				definition: definitionSymbol(family.symbol),
				references: new Set(family.references),
				frameSize: family.frameSize,
			}),
		).toThrow(`branch at ${offset} leaves the function`);
	});

	test("a return that leaves its frame record for a later stack walk is rejected", () => {
		const family = compile(pair("a + c")).emit("pair.js", "pair");
		const object = family.object.slice();
		const text = readMachO(object).sections[0]!;
		const view = new DataView(object.buffer, object.byteOffset, object.byteLength);
		const clear = stur(ZR, FP, FrameRecord.descriptor);
		let offset = 0;
		while (offset < text.size && view.getUint32(text.offset + offset, true) !== clear)
			offset += 4;
		expect(offset).toBeLessThan(text.size);
		const NOP = 0xd503201f;
		view.setUint32(text.offset + offset, NOP, true);
		expect(() =>
			verifyObject(object, {
				symbol: family.symbol,
				definition: definitionSymbol(family.symbol),
				references: new Set(family.references),
				frameSize: family.frameSize,
			}),
		).toThrow(/return at \d+ leaves its frame record/);
	});

	test("a product links only when every reference resolves to one definition", () => {
		const families = [
			{ name: "main.js#<main>", defines: ["_main"], references: ["_lib_step"] },
			{ name: "lib.js#step", defines: ["_lib_step"], references: [] },
		];
		expect(() => verifySymbolClosure(families)).not.toThrow();
		expect(() => verifySymbolClosure(families.slice(0, 1))).toThrow(
			"unresolved symbol _lib_step",
		);
		expect(() => verifySymbolClosure(families.slice(0, 1), ["_lib_step"])).not.toThrow();
		expect(() => verifySymbolClosure([...families, families[1]!])).toThrow(
			"_lib_step is also defined by lib.js#step",
		);
	});
});

import { describe, expect, test } from "vitest";
import { definitionSymbol, FrameRecord, NAME_SIZE } from "../../src/compiler/abi.ts";
import type { AnalyzedModule } from "../../src/compiler/analyzed-module.ts";
import {
	decodeBranch26,
	decodeLocalBranch,
	FP,
	ldpPost,
	LR,
	RET,
	SP,
	stpPre,
	stur,
	ZR,
} from "../../src/compiler/arm64/assembler.ts";
import { emitFamily } from "../../src/compiler/compile.ts";
import type { EmittedFamily } from "../../src/compiler/compile.ts";
import { familyInputs, programScope, solveProgram } from "../../src/compiler/facts.ts";
import type { ProgramFacts } from "../../src/compiler/facts.ts";
import { resolveSpecifier } from "../../src/compiler/graph.ts";
import { isGuardedCall, Op } from "../../src/compiler/ir.ts";
import {
	readMachO,
	relocationsOf,
	RelocationType,
	writeObject,
} from "../../src/compiler/macho.ts";
import { planFamily } from "../../src/compiler/plan.ts";
import { exactRootCandidates } from "../../src/compiler/root-map.ts";
import { RUNTIME, runtime } from "../../src/compiler/runtime-operations.ts";
import { verifySsa } from "../../src/compiler/verify-ssa.ts";
import { verifyObject, verifySymbolClosure } from "../../src/compiler/verify.ts";
import { helperOf } from "./exit-walk.ts";
import { analyzeProgram } from "./program.ts";

const TARGET = { arch: "arm64", minimumOs: "15.0", sdk: "15.0" } as const;
/** Pushes the frame pointer and the return address, as a shared body does before it calls. */
const SAVE = stpPre(FP, LR, SP, -16);

function compile(files: Record<string, string>): {
	modules: Map<string, AnalyzedModule>;
	program: ProgramFacts;
	emit(
		moduleId: string,
		family: string,
		options?: { preciseRoots?: true },
	): EmittedFamily;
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
		emit(moduleId, family, options) {
			const module = modules.get(moduleId)!;
			const summary = module.outline.families.find((entry) => entry.name === family)!;
			return emitFamily(
				module,
				family,
				familyInputs(module.outline, summary, false, programScope(program))!.inputs,
				{
					...TARGET,
					...options,
				},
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
		const layoutsOf = (body: string) =>
			compile(pair(body)).modules.get("pair.js")!.family("pair").vectors;
		expect(layoutsOf("a + c").map((names) => names.toSorted())).toContainEqual([
			"a",
			"c",
		]);
		expect(layoutsOf("(false ? a : 0) + c")).toContainEqual(["c"]);
	});

	test("an imported constant that guards a branch removes the branch's code", () => {
		const calls = (debug: boolean) => {
			const { modules, program } = compile(debugProgram(debug));
			const module = modules.get("lib.js")!;
			const step = module.outline.families.find(({ name }) => name === "step")!;
			const { inputs } = familyInputs(
				module.outline,
				step,
				false,
				programScope(program),
			)!;
			const { ir } = planFamily(module, step.name, inputs);
			return ir.op.filter(
				(op) =>
					op === Op.Call ||
					op === Op.CallMethod ||
					op === Op.CallValue ||
					isGuardedCall(op),
			).length;
		};
		expect(calls(true)).toBe(1);
		expect(calls(false)).toBe(0);
	});
});

describe("the entry of a loop over pairs needs no array", () => {
	const leavesEntries = (source: string) =>
		undefinedSymbols(
			compile({ "main.js": `${source}\nconsole.log(f)\n` }).emit("main.js", "f").object,
		).includes("_mal_poc_iterator_step_entry");

	test.each<readonly [name: string, source: string]>([
		["a declaration", "function f(m, g) { for (const [k, v] of m) g(k, v) }"],
		["an assignment", "function f(m, g) { let k, v; for ([k, v] of m) g(k, v) }"],
		[
			"names a closure keeps",
			"function f(m, g) { for (const [k, v] of m) g(() => k + v) }",
		],
		[
			"a default that runs code",
			"function f(m, g) { for (const [k, v = g(k)] of m) g(v) }",
		],
		[
			"a pattern in the pattern",
			"function f(m, g) { for (const [k, [v]] of m) g(k, v) }",
		],
		["a rest element", "function f(m, g) { for (const [k, ...v] of m) g(k, v) }"],
		["a pattern without names", "function f(m, g) { for (const [] of m) g() }"],
		[
			"more names than a pattern reads by itself",
			"function f(m, g) { for (const [a, b, c, d, e, h, i, j, k, l] of m) g(a, b, l) }",
		],
	])("for %s", (_, source) => {
		expect(leavesEntries(source)).toBe(true);
	});

	test.each<readonly [name: string, source: string]>([
		[
			"the loop names it",
			"function f(m, g) { for (const e of m) { const [k, v] = e; g(k, v, e) } }",
		],
		[
			"the steps are awaited",
			"async function f(m, g) { for await (const [k, v] of m) g(k, v) }",
		],
	])("unless %s", (_, source) => {
		expect(leavesEntries(source)).toBe(false);
	});
});

describe("misses that share a body", () => {
	/** How many places of `f` call a helper. */
	const callsTo = (
		helper: string,
		body: string,
		options: { preciseRoots?: true } = {},
	) => {
		const { object } = compile({
			"main.js": `function f(o, g) { ${body} }\nconsole.log(f({}, () => {}))\n`,
		}).emit("main.js", "f", options);
		const image = readMachO(object);
		return relocationsOf(image, image.sections[0]!).filter(
			({ symbol }) => helperOf(symbol) === helper,
		).length;
	};
	const reads = "return [o.a, o.b, o.c, o.d, o.e]";
	const strings = 'return [g("a"), g("b"), g("c"), g("d"), g("e")]';

	test("named reads and strings each call their helper from one place", () => {
		expect(callsTo("_mal_poc_get", reads)).toBe(1);
		expect(
			callsTo("_mal_poc_get", "let s = 0; for (;;) s += o.a + o.b + o.c + o.d"),
		).toBe(1);
		expect(callsTo("_mal_poc_string", strings)).toBe(1);
	});

	test("a read inside a handler keeps the call that leaves for it", () => {
		expect(callsTo("_mal_poc_get", `try { g(o.x); g(o.y) } catch { g() } ${reads}`)).toBe(
			3,
		);
	});

	test("exact roots differ per read, so each keeps its own call", () => {
		expect(callsTo("_mal_poc_get", reads, { preciseRoots: true })).toBe(5);
	});

	test("a string can't throw, so it shares its call inside a handler too", () => {
		expect(callsTo("_mal_poc_string", `try { ${strings} } catch { g() }`)).toBe(1);
	});

	test("empty bindings throw from one place, and to a handler from their own", () => {
		const throwing = (body: string) => {
			const { object } = compile({
				"main.js": `const around = (g) => { const f = function f() { ${body} }; g(f); let a = g, b = g, c = g, d = g; g(() => { a = b; b = c; c = d; d = a }) }\naround((it) => { try { it() } catch {} })\n`,
			}).emit("main.js", "around/f");
			const image = readMachO(object);
			return relocationsOf(image, image.sections[0]!).filter(
				({ symbol }) => symbol === "_mal_poc_throw_uninitialized",
			).length;
		};
		const bindings = "return [a, b, c, d]";
		expect(throwing(bindings)).toBe(1);
		expect(throwing(`try { ${bindings} } catch { return 0 }`)).toBe(4);
	});

	test("a few reads are shorter without a shared body", () => {
		expect(callsTo("_mal_poc_get", "return [o.a, o.b]")).toBe(2);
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

	describe("runtime operand groups", () => {
		const ir = compile({
			"main.js": "function f(o) { return delete o.k }\nconsole.log(f({ k: 1 }))\n",
		})
			.modules.get("main.js")!
			.family("f");

		test("the original runtime operation accepts its operands", () => {
			expect(() => verifySsa(ir)).not.toThrow();
		});

		test.each(
			RUNTIME.filter(({ operands }) => operands.group > 1).map(({ name }) => name),
		)("%s with part of a group of operands is rejected", (name) => {
			const a = Int32Array.from(ir.a);
			a[ir.op.indexOf(Op.Runtime)] = runtime(name);
			expect(() => verifySsa({ ...ir, a })).toThrow(`${name} with 3 operands`);
		});
	});

	test("a protected block that may throw before its last operation is rejected", () => {
		const ir = protectedCall();
		// The call's argument comparison becomes one that may run user code and throw.
		const op = Uint8Array.from(ir.op);
		op[ir.op.indexOf(Op.StrictEq)] = Op.Lt;
		expect(() => verifySsa({ ...ir, op })).toThrow(/may throw before its last operation/);
	});

	test("a handler reading the value of the operation that threw is rejected", () => {
		const ir = compile({
			"main.js":
				"function f(g, n) { try { return g() } catch { return -n } }\nconsole.log(f(Date, 1))\n",
		})
			.modules.get("main.js")!
			.family("f");
		const call = ir.op.indexOf(Op.CallValue);
		const negation = ir.op.indexOf(Op.Neg);
		const a = Int32Array.from(ir.a);
		a[negation] = call;
		expect(() => verifySsa({ ...ir, a })).toThrow(
			`v${negation}: operand v${call} does not dominate its use`,
		);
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

	test("a call of another function's definition row is rejected", () => {
		const family = compile(pair("a + c")).emit("main.js", "<module>");
		const expectation = {
			symbol: family.symbol,
			definition: definitionSymbol(family.symbol),
			references: new Set(family.references),
			frameSize: family.frameSize,
		};
		expect(() => verifyObject(family.object, expectation)).not.toThrow();
		expect(() =>
			verifyObject(family.object, {
				...expectation,
				referencedRows: new Set(family.references),
			}),
		).toThrow("branch into data");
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

	test("a section takes its relocations by increasing offset only", () => {
		const object = (...offsets: ReadonlyArray<number>) =>
			writeObject({
				text: {
					segment: "__TEXT",
					name: "__text",
					bytes: new Uint8Array(12),
					relocations: offsets.map((offset) => ({
						offset,
						symbol: `_at${offset}`,
						kind: "branch26",
					})),
				},
				symbols: [],
				minimumOs: "15.0",
				sdk: "15.0",
			}).bytes;
		const image = readMachO(object(0, 4, 8));
		expect(relocationsOf(image, image.sections[0]!).map(({ symbol }) => symbol)).toEqual([
			"_at8",
			"_at4",
			"_at0",
		]);
		expect(() => object(0, 8, 4)).toThrow("out of order");
	});

	test("half an address computation without the other half is rejected", () => {
		const family = compile(pair("a + c")).emit("pair.js", "pair");
		const object = family.object.slice();
		const image = readMachO(object);
		const text = image.sections[0]!;
		const relocations = relocationsOf(image, text);
		const page = relocations.find(({ type }) => type === RelocationType.page21)!;
		const pageOffset = relocations.findIndex(
			({ type, address, symbol }) =>
				type === RelocationType.pageoff12 &&
				address === page.address + 4 &&
				symbol === page.symbol,
		);
		expect(pageOffset).toBeGreaterThanOrEqual(0);
		const view = new DataView(object.buffer, object.byteOffset, object.byteLength);
		const entry = text.relocationOffset + pageOffset * 8 + 4;
		view.setUint32(entry, view.getUint32(entry, true) ^ 1, true);
		expect(() =>
			verifyObject(object, {
				symbol: family.symbol,
				definition: definitionSymbol(family.symbol),
				references: new Set(image.symbols.map(({ name }) => name)),
				frameSize: family.frameSize,
			}),
		).toThrow("has no matching PAGEOFF12");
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

	test.each([
		[
			"a call into the middle of other code",
			(words: Uint32Array, call: number) => {
				words[call] = words[call]! + 1;
			},
			/call at \d+ enters code at \d+ that other code runs into/,
		],
		[
			"a shared body that runs code while its return address is saved",
			(words: Uint32Array, call: number) => {
				const NOP = 0xd503201f;
				const body = decodeBranch26(words[call]!, call * 4)! / 4;
				const end = words.indexOf(RET, body);
				const save = words.indexOf(SAVE, body);
				expect(save).toBeGreaterThanOrEqual(body);
				const restore = save + 2;
				expect(restore).toBeLessThan(end);
				expect(words[restore]).toBe(ldpPost(FP, LR, SP, 16));
				words[restore] = NOP;
			},
			/return address saved at \d+ for more than a call/,
		],
	])("%s is rejected", (_, damage, message) => {
		const family = compile({
			"main.js":
				"function f(o) { return [o.a, o.b, o.c, o.d, o.e] }\nconsole.log(f({}))\n",
		}).emit("main.js", "f");
		const object = family.object.slice();
		const text = readMachO(object).sections[0]!;
		const words = new Uint32Array(
			object.buffer,
			object.byteOffset + text.offset,
			text.size / 4,
		);
		// The call of the shared body that saves its return address to call the runtime.
		const call = words.findIndex((word, index) => {
			if (word >>> 26 !== 0x25 || (word & 0x03ffffff) === 0) return false;
			const body = decodeBranch26(word, index * 4)! / 4;
			return words.subarray(body, words.indexOf(RET, body)).includes(SAVE);
		});
		expect(call).toBeGreaterThan(0);
		const check = () =>
			verifyObject(object, {
				symbol: family.symbol,
				definition: definitionSymbol(family.symbol),
				sites: 5 * NAME_SIZE + 8,
				references: new Set(family.references),
				frameSize: family.frameSize,
			});
		expect(check).not.toThrow();
		damage(words, call);
		expect(check).toThrow(message);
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

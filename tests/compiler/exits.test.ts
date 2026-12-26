import { readFileSync } from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
	FrameRecord,
	HELPERS,
	VM_COMPLETION_KIND_OFFSET,
	VM_ROOT_FRAME_HEAD_OFFSET,
} from "../../src/compiler/abi.ts";
import {
	decodeLocalBranch,
	FP,
	isAddImm,
	isBl,
	ldrb,
	RET,
	str,
	sturW,
	tstByte,
} from "../../src/compiler/arm64/assembler.ts";
import { GUARDED_READ_BYTES, MEAN_BYTES } from "../../src/compiler/code-size.ts";
import { emitFamily } from "../../src/compiler/compile.ts";
import type * as effects from "../../src/compiler/effects.ts";
import { exitOf, exitRead } from "../../src/compiler/exits.ts";
import type { Taker } from "../../src/compiler/exits.ts";
import { familyInputs, programScope, solveProgram } from "../../src/compiler/facts.ts";
import { resolveSpecifier } from "../../src/compiler/graph.ts";
import { Op } from "../../src/compiler/ir.ts";
import type { Signature } from "../../src/compiler/ir.ts";
import { LIMITS } from "../../src/compiler/limits.ts";
import { readMachO, relocationsOf } from "../../src/compiler/macho.ts";
import {
	Effect,
	pathsOf,
	RUNTIME,
	runtime,
	UNKNOWN,
} from "../../src/compiler/runtime-operations.ts";
import type {
	OperationPath,
	RuntimeName,
} from "../../src/compiler/runtime-operations.ts";
import { Type } from "../../src/compiler/value-types.ts";
import {
	EVERY_SITE_MISSES,
	MISSED_READS,
	MIXED_RATES,
	MIXED_READS,
} from "./exit-programs.ts";
import {
	invertedTests,
	isDispatchedCall,
	testsCompletion,
	walkExits,
} from "./exit-walk.ts";
import type { WalkedCall } from "./exit-walk.ts";
import { analyzeProgram, repositoryRoot } from "./program.ts";
import { disassemble, objdump } from "./x64-disassembler.ts";

/**
 * Owner: H, one description of a collecting exit for both backends. What a call asks of
 * its site is read back from the machine code of each: roots, a position, and where an
 * exception goes.
 */

const TARGETS = {
	arm64: { arch: "arm64", minimumOs: "15.0", sdk: "15.0" },
	"x86-64": { arch: "x86-64" },
} as const;
type Arch = keyof typeof TARGETS;

interface Exit {
	readonly helper: string;
	/** Whether the call runs with a root frame of its function that the collector sees. */
	readonly rooted: boolean;
	readonly positioned: boolean;
	/** The entry of the function's position table that the frame names, if the code is arm64. */
	readonly position?: number;
	/**
	 * Where the code after the call goes for a pending exception, if it tests for one or
	 * the call answers with a flag.
	 */
	readonly handler: number | undefined;
	/** Where that code goes without any test, if it does. */
	readonly leaves: number | undefined;
	/** Whether it lies behind the first return, where only code for a miss is. */
	readonly outOfLine: boolean;
	/** Whether the code after it jumps back before another call, if the code is arm64. */
	readonly goesBack?: boolean;
}

/** The registers that code of either backend keeps the VM in and copies roots through. */
const ARM64 = { vm: 19, scratch: 16 };

function arm64Exits(object: Uint8Array): Array<Exit> {
	const image = readMachO(object);
	const text = image.sections[0]!;
	const words = new Uint32Array(
		object.slice(text.offset, text.offset + text.size).buffer,
	);
	const symbols = new Map(
		relocationsOf(image, text).map(({ address, symbol }) => [address / 4, symbol]),
	);
	const setHead = str(ARM64.scratch, ARM64.vm, VM_ROOT_FRAME_HEAD_OFFSET);
	const readCompletion = ldrb(ARM64.scratch, ARM64.vm, VM_COMPLETION_KIND_OFFSET);
	const isPosition = (word: number) =>
		(word & 0xffffffe0) >>> 0 === sturW(0, FP, FrameRecord.position);
	const isJump = (word: number) => word >>> 26 === 0b000101;
	const firstReturn = words.indexOf(RET);
	const calls = [...words.keys()].filter(
		(at) => (isBl(words[at]!) && symbols.has(at)) || isDispatchedCall(words[at]!),
	);
	return calls.map((at, index) => {
		const before = words.subarray((calls[index - 1] ?? -1) + 1, at);
		const after = words.subarray(at + 1, calls[index + 1]);
		const helper = symbols.get(at) ?? HELPERS.callMethod;
		// A test reads the completion or compares a flag, and then branches.
		const test = after.findIndex(
			(word) =>
				word === readCompletion || (helper === HELPERS.enter && word === tstByte(0)),
		);
		const named = before.findIndex(isPosition);
		const branch = after.findIndex((word) => decodeLocalBranch(word, 0) !== undefined);
		return {
			helper,
			// Leaving restores the previous frame from memory, entering takes an address.
			rooted: before.some(
				(word, next) => word === setHead && isAddImm(before[next - 1]!),
			),
			positioned: named >= 0,
			// MOVZ w16, #entry
			position: (before[named - 1]! >>> 5) & 0xffff,
			handler:
				test < 0
					? undefined
					: decodeLocalBranch(after[test + 1]!, (at + 1 + test + 1) * 4),
			leaves: isJump(after[branch] ?? 0)
				? decodeLocalBranch(after[branch]!, (at + 1 + branch) * 4)
				: undefined,
			outOfLine: at > firstReturn,
			goesBack: after.some(
				(word, next) =>
					isJump(word) && decodeLocalBranch(word, (at + 1 + next) * 4)! < at * 4,
			),
		};
	});
}

function x64Exits(object: Uint8Array): Array<Exit> {
	const { instructions, relocations } = disassemble(object);
	const head = `qword ptr [rbx + 0x${VM_ROOT_FRAME_HEAD_OFFSET.toString(16)}]`;
	const position = `dword ptr [rbp - 0x${(-FrameRecord.position).toString(16)}]`;
	// The prologue names the position of the function itself.
	const entry = instructions.find(({ operands }) => operands[0] === position);
	const firstReturn = instructions.findIndex(({ mnemonic }) => mnemonic === "ret");
	const symbols = new Map(
		relocations.get(".text")!.map(({ offset, symbol }) => [offset, `_${symbol}`]),
	);
	const calls = [...instructions.keys()].filter(
		(at) =>
			instructions[at]!.mnemonic === "call" &&
			(instructions[at]!.operands[0] === "rax" ||
				symbols.has(instructions[at + 1]!.offset - 4)),
	);
	return calls.map((at, index) => {
		const before = instructions.slice((calls[index - 1] ?? -1) + 1, at);
		const after = instructions.slice(at + 1, calls[index + 1]);
		const helper = symbols.get(instructions[at + 1]!.offset - 4) ?? HELPERS.callMethod;
		const test = after.findIndex(
			({ mnemonic, operands }, next) =>
				testsCompletion(after, next) ||
				(helper === HELPERS.enter && mnemonic === "test" && operands[0] === "al"),
		);
		const branch = after.find(({ target }) => target !== undefined);
		return {
			helper,
			rooted: before.some(
				({ operands }, next) =>
					operands[0] === head && before[next - 1]!.mnemonic === "lea",
			),
			positioned: before.some(
				(instruction) => instruction !== entry && instruction.operands[0] === position,
			),
			handler: test < 0 ? undefined : after[test + 1]!.target,
			leaves: branch?.mnemonic === "jmp" ? branch.target : undefined,
			outOfLine: at > firstReturn,
		};
	});
}

interface Compiled {
	readonly object: Uint8Array;
	readonly symbol: string;
	/** What a caller passes and gets unboxed, when this is an entry for that. */
	readonly signature: Signature | undefined;
	/** The source text from the operation on that an entry of the position table names. */
	readonly sourceAt: (position: number) => string;
}

/** The compiled functions of a program's first module, by name. */
function compiledFunctions(
	arch: Arch,
	files: Readonly<Record<string, string>>,
	preciseRoots: boolean,
	families?: ReadonlyArray<string>,
	/** The looks that the optional passes of a function share, when not by its size. */
	revisits?: number,
): Map<string, Compiled> {
	const modules = analyzeProgram(new Map(Object.entries(files)), "main.js");
	const program = solveProgram(
		"main.js",
		new Map([...modules].map(([id, { outline }]) => [id, outline])),
		resolveSpecifier,
	);
	expect(program.diagnostics).toEqual([]);
	const module = modules.get("main.js")!;
	return new Map(
		module.outline.families
			.filter(({ name }) => families?.includes(name) ?? true)
			.map((summary) => {
				const inputs = familyInputs(
					module.outline,
					summary,
					false,
					programScope(program),
				)!.inputs;
				const paying =
					revisits === undefined ? module : { ...module, revisits: () => revisits };
				const { object } = emitFamily(paying, summary.name, inputs, {
					...TARGETS[arch],
					...(preciseRoots && { preciseRoots }),
				});
				const { offsets } = module.positions(summary.name);
				const compiled = {
					object,
					symbol: summary.symbol,
					signature: summary.entry?.signature,
					sourceAt: (position: number) =>
						files["main.js"]!.slice(offsets[position - 1] ?? Infinity),
				};
				return [summary.name, compiled];
			}),
	);
}

/** The machine code of one function of a program. */
function objectOf(
	arch: Arch,
	files: Readonly<Record<string, string>>,
	preciseRoots = true,
	family = "f",
): Uint8Array {
	return compiledFunctions(arch, files, preciseRoots, [family]).get(family)!.object;
}

/** The exits of `f` in the machine code of a program, in the order of the code. */
function exitsOf(
	arch: Arch,
	files: Readonly<Record<string, string>>,
	preciseRoots?: boolean,
): Array<Exit> {
	const object = objectOf(arch, files, preciseRoots);
	return arch === "arm64" ? arm64Exits(object) : x64Exits(object);
}

const STATE = "export let count = 1, limit = 2; count = limit = Number(process.argv[2])";

describe.each(["arm64", "x86-64"] as const)("exits on %s", (arch) => {
	const readsCode = test.skipIf(arch === "x86-64" && !objdump);
	const exits = (body: string, declaration = STATE) =>
		exitsOf(arch, {
			"main.js": `${declaration}\nfunction f(o, g) { ${body} }\nconsole.log(f({}, () => {}))\n`,
			"state.js": STATE,
		});
	/** The exits that call `helper`, of which there has to be at least one. */
	const callsOf = (helper: string, body: string) => {
		const found = exits(body).filter((exit) => exit.helper === helper);
		expect(found, body).not.toEqual([]);
		return found;
	};

	readsCode("a read of an initialized binding takes no exit", () => {
		const taken = (body: string, declaration?: string) =>
			exits(body, declaration).filter(({ outOfLine }) => !outOfLine);
		expect(taken("return count")).toEqual([]);
		expect(taken("return count", 'import { count } from "./state.js"')).toEqual([]);
		expect(taken("return count === limit ? count : limit")).toEqual([]);
		expect(taken("return g(count)")).not.toEqual([]);
	});

	readsCode(
		"a strict comparison asks nothing of its site and a loose one everything",
		() => {
			for (const body of [
				"return o === g",
				"if (g() !== o) g()",
				"switch (o) { case g: return 1; case g(): return 2 }",
				"try { return g() === o } catch { return g }",
			])
				for (const exit of callsOf(HELPERS.strictEquals, body))
					expect(exit).toMatchObject({
						rooted: false,
						positioned: false,
						handler: undefined,
					});
			for (const body of ["return o == g", "if (g() != o) g()"])
				for (const exit of callsOf(HELPERS.binary, body)) {
					expect(exit).toMatchObject({ rooted: true, positioned: true });
					expect(exit.handler).toBeDefined();
				}
		},
	);

	readsCode("a call that collects but cannot throw asks for roots alone", () => {
		for (const [helper, body] of [
			[HELPERS.string, 'g("text"); return o'],
			[HELPERS.string, 'try { return g("text", o) } catch { return o }'],
			[HELPERS.typeof, "g(typeof o); return o"],
			[HELPERS.functionValue, "g(f); return o"],
		] as const)
			for (const exit of callsOf(helper, body))
				expect(exit).toMatchObject({
					rooted: true,
					positioned: false,
					handler: undefined,
				});
		for (const [helper, body] of [
			[HELPERS.getNamed, "g(o.text); return o"],
			[HELPERS.getElement, "g(o[g]); return o"],
			[HELPERS.unary, "g(~o); return o"],
		] as const)
			for (const exit of callsOf(helper, body)) {
				expect(exit).toMatchObject({ rooted: true, positioned: true });
				expect(exit.handler).toBeDefined();
			}
	});

	readsCode(
		"a function polls as it returns if it calls code of the program itself",
		() => {
			const polls = (body: string) =>
				exits(body).some(({ helper }) => helper === HELPERS.leave);
			for (const body of [
				"return g(o)",
				"return o.text(g)",
				"return o.charCodeAt(g)",
				"return new g(o)",
				"for (const each of o) count++",
			])
				expect(polls(body), body).toBe(true);
			for (const body of [
				"return o === g",
				"return [o, count]",
				"return o.text",
				"return o[g]",
				"o.text = g",
				"return o + g",
				"return -o",
				"return Math.max(o, g)",
				"return Array.isArray(o)",
				"const [first] = o; return first",
				"return missing",
			])
				expect(polls(body), body).toBe(false);
		},
	);

	readsCode("a call that always throws leaves for the handler without a test", () => {
		const names = ["a", "b", "c", "d", "e"];
		const reading = (count: number, preciseRoots: boolean) => {
			const read = names.slice(0, count);
			const object = objectOf(
				arch,
				{
					"main.js": `function outer(o, g) {
	const f = function f() { g(o.first); return [${read.join(", ")}] }
	g(f)
	let ${read.map((name) => `${name} = g("${name}")`).join(", ")}
	return f
}
console.log(outer({}, () => {})())`,
				},
				preciseRoots,
				"outer/f",
			);
			const taken = arch === "arm64" ? arm64Exits(object) : x64Exits(object);
			const { handler } = taken.find(({ helper }) => helper === HELPERS.getNamed)!;
			const throwing = taken.filter(
				({ helper }) => helper === HELPERS.throwUninitialized,
			);
			for (const exit of throwing)
				expect(exit).toMatchObject({
					rooted: preciseRoots,
					positioned: true,
					handler: undefined,
					leaves: handler,
				});
			return throwing.length;
		};
		expect(reading(1, false)).toBe(1);
		expect(reading(5, true)).toBe(5);
		// Without roots of their own, enough sites of one function throw from one body.
		expect(reading(5, false)).toBe(1);
		for (const exit of callsOf(HELPERS.moduleRead, "g(o.a); return count")) {
			expect(exit).toMatchObject({ rooted: true, positioned: true, handler: undefined });
			expect(exit.leaves).toBeDefined();
		}
	});

	readsCode(
		"reads that leave the function miss into one call, others into their own",
		() => {
			for (const [source, name, reads, handled] of [
				[EVERY_SITE_MISSES, "every", MISSED_READS, 0],
				[MIXED_RATES, "read", MIXED_READS.read, 0],
				// The last two are in the handler, where the others leave for.
				[MIXED_RATES, "guarded", MIXED_READS.guarded, MIXED_READS.guarded.length - 2],
			] as const)
				for (const preciseRoots of [true, false]) {
					const files = { "main.js": source };
					const { object, sourceAt } = compiledFunctions(arch, files, preciseRoots, [
						name,
					]).get(name)!;
					const sites = walkExits(arch, object, preciseRoots).filter(
						({ symbol }) => symbol === HELPERS.getNamed,
					);
					expect(
						sites.map(({ position }) => /\w+/.exec(sourceAt(position!))![0]).toSorted(),
						name,
					).toEqual([...reads].toSorted());
					expect(
						sites.filter((site) => site.handledAt().length > 0),
						name,
					).toHaveLength(handled);
					const calls = (arch === "arm64" ? arm64Exits(object) : x64Exits(object)).filter(
						({ helper }) => helper === HELPERS.getNamed,
					);
					expect(calls, name).toHaveLength(preciseRoots ? reads.length : handled + 1);
				}
		},
	);

	readsCode("empty bindings throw from one body, each with its own position", () => {
		const names = ["one", "two", "three", "four", "five", "kept"];
		const source = `function outer(g) {
	const f = function f() {
		g(one); g(two); g(three); g(four); g(five)
		try { return g(kept) } catch { return g() }
	}
	g(f)
	let ${names.map((name) => `${name} = g("${name}")`).join(", ")}
	return f
}
console.log(outer(() => {})())
`;
		for (const preciseRoots of [true, false]) {
			const { object, sourceAt } = compiledFunctions(
				arch,
				{ "main.js": source },
				preciseRoots,
				["outer/f"],
			).get("outer/f")!;
			const throwing = walkExits(arch, object, preciseRoots).filter(
				({ symbol }) => symbol === HELPERS.throwUninitialized,
			);
			const nameOf = ({ position }: WalkedCall) => /\w+/.exec(sourceAt(position!))![0];
			expect(throwing.map(nameOf).toSorted()).toEqual(names.toSorted());
			expect(throwing.filter((call) => call.handledAt().length > 0).map(nameOf)).toEqual([
				"kept",
			]);
		}
	});

	readsCode("a call that ends the function gives its result or the exception", () => {
		for (const preciseRoots of [true, false]) {
			const { object } = compiledFunctions(
				arch,
				{ "main.js": "function f(g) { return g() }\nconsole.log(f(() => 1))\n" },
				preciseRoots,
				["f"],
			).get("f")!;
			const walk = (code: Uint8Array) => () => walkExits(arch, code, preciseRoots);
			expect(walk(object)).not.toThrow();
			const inverted = invertedTests(arch, object);
			expect(inverted).not.toHaveLength(0);
			for (const broken of inverted) expect(walk(broken)).toThrow("next to an exception");
		}
	});

	readsCode("what ends the program passes every handler of the function", () => {
		const body =
			"g(o.first); try { while (g()) g(o.inside) } catch { return g(o.caught) } return o";
		const [out, inside, caught] = callsOf(HELPERS.getNamed, body);
		expect(inside!.handler).not.toBe(out!.handler);
		expect(caught!.handler).toBe(out!.handler);
		for (const helper of [HELPERS.enter, HELPERS.catch])
			for (const exit of callsOf(helper, body)) expect(exit.handler).toBe(out!.handler);
	});

	readsCode("equal reads leave for the handler of their own block", () => {
		const handlers = (body: string) =>
			new Set(callsOf(HELPERS.getNamed, body).map(({ handler }) => handler)).size;
		expect(handlers("g(o.a); try { g(o.a) } catch { return o }")).toBe(2);
		expect(handlers("try { g(o.a) } catch { g(o.a) }")).toBe(2);
		expect(
			handlers("try { try { g(o.a) } catch { g(1) } g(o.a) } catch { g(2) } g(o.a)"),
		).toBe(3);
		// Without the handler the same reads leave for the same place.
		expect(handlers("g(o.a); { g(o.a) } return o")).toBe(1);
	});

	/**
	 * Where each read of `o` in `f` leaves for, by its name: `o.outer$start` is in the block
	 * of the handler that starts with a read of `o.<its own block>$outer`.
	 */
	const destinations = (source: string, preciseRoots: boolean) => {
		const { object, sourceAt } = compiledFunctions(
			arch,
			{ "main.js": source },
			preciseRoots,
			["f"],
		).get("f")!;
		const nameAt = (position: number) =>
			/^[^$;\n]*?(\w+)\$(\w+)/.exec(sourceAt(position));
		const handlers = (call: WalkedCall) =>
			[...new Set(call.handledAt().map((position) => nameAt(position)?.[2]))].join();
		const calls = walkExits(arch, object, preciseRoots);
		return {
			reads: calls
				.filter(
					({ symbol }) => symbol === HELPERS.getNamed || symbol === HELPERS.callMethod,
				)
				.map((call) => {
					const [, block, name] = nameAt(call.position!)!;
					return { read: `${block}$${name}`, block, handler: handlers(call) || "out" };
				}),
			rejected: calls
				.filter(({ symbol }) => symbol === HELPERS.throw)
				.map((call) => handlers(call) || "out"),
		};
	};

	readsCode.each([
		["exact", true],
		["conservative", false],
	])(
		"every read leaves for the handler of its own block with %s roots",
		(_, preciseRoots) => {
			const source = `function f(o, g) {
	g(o.out$before)
	try {
		g(o.outer$start)
		try { g(o.inner$body); while (g(o.inner$loop)) g(o.inner$again) } catch { g(o.outer$inner) }
		try { if (g(o.guarded$test)) return g(o.guarded$result) } finally { g(o.outer$guarded) }
		g(o.outer$end)
	} catch {
		g(o.out$outer)
		try { g(o.nested$body) } catch { g(o.out$nested) }
	}
	g(o.out$after)
	return o.out$result
}
console.log(f({}, () => {}))
`;
			const { reads } = destinations(source, preciseRoots);
			for (const { read, block, handler } of reads) expect(handler, read).toBe(block);
			expect(new Set(reads.map(({ read }) => read))).toEqual(
				new Set([...source.matchAll(/o\.(\w+\$\w+)/g)].map(([, read]) => read)),
			);
		},
	);

	readsCode("a rejection goes to the handler around its await", () => {
		const { rejected } = destinations(
			`async function f(o) {
	await 1
	try {
		await 2
		try { await 3 } finally { await o.outer$inner }
	} catch { await o.out$outer }
}
console.log(await f({}))
`,
			true,
		);
		expect(rejected.toSorted()).toEqual(["inner", "out", "out", "outer", "outer"]);
	});

	readsCode(
		"conservative roots publish nothing and change no other part of an exit",
		() => {
			const files = {
				"main.js":
					'function f(o, g) { g(typeof o, "a", o === g); try { return o.a } catch { return o.b } }\nconsole.log(f({}, () => {}))\n',
			};
			const conservative = exitsOf(arch, files, false);
			const precise = exitsOf(arch, files, true);
			const summary = (exits: typeof conservative) =>
				exits.map(({ helper, positioned, handler }) => ({
					helper,
					positioned,
					tested: handler !== undefined,
				}));
			expect(conservative.some(({ rooted }) => rooted)).toBe(false);
			expect(summary(conservative)).toEqual(summary(precise));
		},
	);
});

/** One program with every kind of exit, another entry of a function and code without a caller. */
const PROGRAMS = {
	"collections in every kind of exit": readFileSync(
		path.join(repositoryRoot, "tests/local/collecting-exits.js"),
		"utf8",
	),
	"entries with other registers, a copy, a class and a frame beyond the guard page": `
const add = (sum, item) => sum + item
const order = (left, right) => left - right
const pair = (left, right) => ({ left, right: right() })
const half = (value) => { let at = value * 0.5; while (at > 1) at /= 2; return at }
class Counter {
	#count = 0
	#log = []
	step(by) { this.#count += by; this.#log.push(half(by), this.#count); return this.#log }
}
function settled(size, run) { let at = size * 0.5; try { at -= run(at) } catch { at = 1 } return at * 1.5 }
export function totals(list, run) {
	const { left, right } = pair(run(list), run)
	let last = half(list.length)
	try { for (const item of list) last += half(item) } catch (error) { return [left, String(error)] }
	return [list.reduce(add, 0), list.toSorted(order), left, right, last, new Counter().step(last), settled(+list.length, run), settled(list.length * 2, run), settled(list.length - 1, run)]
}
export function wide(run) { return run(${"run,".repeat(9000)} later) }
export async function* mixed(run) { try { yield* run(); await run } finally { later = typeof run } }
let later = 1
`,
};

describe.each(["arm64", "x86-64"] as const)(
	"every path through the code on %s",
	(arch) => {
		const readsCode = test.skipIf(arch === "x86-64" && !objdump);

		readsCode.each([
			["exact", true],
			["conservative", false],
		])("leaves each exit as it found it with %s roots", (_, preciseRoots) => {
			const answers = new Set<string>();
			const called = new Set<string>();
			const numeric = new Map<string, ReadonlyArray<string>>();
			for (const source of Object.values(PROGRAMS)) {
				const functions = compiledFunctions(arch, { "main.js": source }, preciseRoots);
				for (const [name, { object, symbol, signature }] of functions) {
					let calls: ReadonlyArray<string> = [];
					const walk = () => {
						calls = walkExits(arch, object, preciseRoots).map((call) => call.symbol);
					};
					expect(walk, name).not.toThrow();
					for (const callee of calls) {
						called.add(callee);
						answers.add(exitOf(callee).answer);
					}
					if (signature?.parameters.includes(Type.number)) numeric.set(symbol, calls);
				}
			}
			// One of them takes its Numbers unboxed, is called for that and catches.
			expect(
				[...numeric].filter(
					([symbol, calls]) => called.has(symbol) && calls.includes(HELPERS.catch),
				),
			).not.toEqual([]);
			// Between them the programs answer an exception in every way there is.
			for (const helper of Object.values(HELPERS))
				expect(answers, helper).toContain(exitOf(helper).answer);
		});
	},
);

test("an exit that does more than the passes were told stops the build", () => {
	const context = [
		runtime("rawContext"),
		runtime("readContext"),
		runtime("assignContext"),
		runtime("newContext"),
	];
	const op = Uint8Array.of(
		Op.CaptureRead,
		Op.String,
		Op.GetNamed,
		...context.map(() => Op.Runtime),
	);
	const ir = {
		name: "f",
		op,
		a: Int32Array.of(0, 0, 0, ...context),
		blockStart: Int32Array.of(0, op.length),
	};
	const take =
		(taker: Taker, helper: string, leavePolls = true) =>
		() =>
			exitRead(
				ir,
				taker,
				helper,
				exitOf(helper, typeof taker === "number" ? { ir, index: taker } : undefined),
				leavePolls,
			);
	expect(take(0, HELPERS.string)).toThrow("may collect");
	expect(take(1, HELPERS.getNamed)).toThrow("may run other code");
	expect(take(2, HELPERS.callMethod, false)).toThrow("nothing polls after it");
	expect(take(2, "a helper nobody described", false)).toThrow("nothing polls after it");
	expect(take(3, HELPERS.throwUninitialized)).toThrow("may collect");
	expect(take(6, HELPERS.copyContext)).toThrow("which has no such path");
	for (const slotAccess of [4, 5, 6])
		expect(take(slotAccess, HELPERS.getNamed)).toThrow("may run other code");
	expect(take({ poll: 0 }, HELPERS.getNamed)).toThrow("may do more");
	expect(take("entry", HELPERS.captures)).toThrow("may do more");
	for (const allowed of [
		take(0, HELPERS.strictEquals),
		take(1, HELPERS.string),
		take(2, HELPERS.getNamed, false),
		take(2, HELPERS.callMethod),
		take(3, HELPERS.runtime, false),
		take(4, HELPERS.throwUninitialized, false),
		take(5, HELPERS.runtime, false),
		take(6, HELPERS.newContext, false),
		take({ poll: 0 }, HELPERS.enter),
		take("entry", HELPERS.enter),
		take("end", HELPERS.generatorComplete),
	])
		expect(allowed).not.toThrow();
});

test("every helper does what the operations that call it say", () => {
	for (const [index, operation] of RUNTIME.entries())
		for (const { by } of pathsOf(operation, "native")) {
			if (by === "inline") continue;
			const helper = HELPERS[by as keyof typeof HELPERS];
			const ir = {
				name: operation.name,
				op: Uint8Array.of(Op.Runtime),
				a: Int32Array.of(index),
				blockStart: Int32Array.of(0, 1),
			};
			const exit = exitOf(helper, { ir, index: 0 });
			expect(() => exitRead(ir, 0, helper, exit, true), by).not.toThrow();
		}
});

describe("a call that does more than its operation may", () => {
	afterEach(() => {
		vi.doUnmock("../../src/compiler/effects.ts");
		vi.doUnmock("../../src/compiler/runtime-operations.ts");
		vi.resetModules();
	});

	type Effects = typeof effects;
	/** Emits `f` with a compiler that is told something else about what operations do. */
	const emitting = (
		arch: Arch,
		body: string,
		told: (effects: Effects) => Partial<Effects>,
	) => {
		vi.resetModules();
		vi.doMock(import("../../src/compiler/effects.ts"), async (original) => {
			const effects = await original();
			return { ...effects, ...told(effects) };
		});
		return emittingAsMocked(arch, body);
	};

	/** The same with another description of one path of a runtime operation. */
	const emittingWithPath = (
		arch: Arch,
		body: string,
		name: RuntimeName,
		by: OperationPath["by"],
		change: Partial<OperationPath>,
	) => {
		vi.resetModules();
		vi.doMock(import("../../src/compiler/runtime-operations.ts"), async (original) => {
			const operations = await original();
			const { paths } = operations.RUNTIME[operations.runtime(name)]!;
			expect(paths.map((path) => path.by)).toContain(by);
			return {
				...operations,
				RUNTIME: operations.RUNTIME.map((operation) =>
					operation.name === name
						? {
								...operation,
								paths: paths.map((path) =>
									path.by === by ? { ...path, ...change } : path,
								),
							}
						: operation,
				),
			};
		});
		return emittingAsMocked(arch, body);
	};

	const emittingAsMocked = async (arch: Arch, body: string) => {
		const { analyzeProgram } = await import("./program.ts");
		const compiler = await import("../../src/compiler/compile.ts");
		const source = `function f(g) { ${body} }\nconsole.log(f(() => {}))\n`;
		const module = analyzeProgram(new Map([["main.js", source]]), "main.js").get(
			"main.js",
		)!;
		const program = solveProgram(
			"main.js",
			new Map([["main.js", module.outline]]),
			() => undefined,
		);
		const summary = module.outline.families.find(({ name }) => name === "f")!;
		const inputs = familyInputs(
			module.outline,
			summary,
			false,
			programScope(program),
		)!.inputs;
		return () => compiler.emitFamily(module, "f", inputs, TARGETS[arch]);
	};

	const stringsNeverCollect = (effects: Effects) => ({
		mayCollect: ((ir, index) =>
			ir.op[index] !== Op.String &&
			effects.mayCollect(ir, index)) satisfies Effects["mayCollect"],
	});
	test.each(["arm64", "x86-64"] as const)(
		"compiles numeric calls on %s when strings cannot collect",
		async (arch) => {
			expect(await emitting(arch, "g(1); g(2)", stringsNeverCollect)).not.toThrow();
		},
	);

	test.each([
		["arm64", "of its own", "g('a')"],
		["arm64", "that sites share", "g('a'); g('b'); g('c'); g('d'); g('e')"],
		["x86-64", "of its own", "g('a')"],
		["x86-64", "that sites share", "g('a'); g('b'); g('c'); g('d'); g('e')"],
	] as const)(
		"stops the build on %s, also with conservative roots: a call %s",
		async (arch, _, body) => {
			expect(await emitting(arch, body, stringsNeverCollect)).toThrow("may collect");
		},
	);

	test.each(["arm64", "x86-64"] as const)(
		"stops the build on %s when it calls other code and nothing polls after it",
		async (arch) => {
			const neverPolls = () => ({ pollsOnReturn: () => false });
			expect(await emitting(arch, "return g(1)", neverPolls)).toThrow(
				"nothing polls after it",
			);
			expect(await emitting(arch, "return g.text", neverPolls)).not.toThrow();
		},
	);

	const runsNoCode = { effects: UNKNOWN & ~Effect.reenters };
	const CHAR_CODE = ["return g.charCodeAt(0)", "stringCharCodeAtCall"] as const;
	const PART = ["return `${g}!`", "templatePart"] as const;
	const CAPTURED = ["for (let i = 0; i < 3; g(() => i)) i++", "readContext"] as const;

	describe.each(["arm64", "x86-64"] as const)("runtime operation paths on %s", (arch) => {
		test.each([CHAR_CODE, PART, CAPTURED])(
			"compiles %s under its declared effects",
			async (body) => {
				expect(await emittingAsMocked(arch, body)).not.toThrow();
			},
		);
		test.each<
			[
				string,
				readonly [string, RuntimeName],
				OperationPath["by"],
				Partial<OperationPath>,
				string,
			]
		>([
			[
				"gives only Numbers",
				CHAR_CODE,
				"stringCharCodeAtCall",
				{ returns: Type.number },
				"disagree about its result",
			],
			[
				"runs no other code",
				CHAR_CODE,
				"stringCharCodeAtCall",
				runsNoCode,
				"may run other code",
			],
			[
				"runs no other code, which another path of it does",
				PART,
				"toString",
				runsNoCode,
				"disagree about running other code",
			],
			["never polls", PART, "toString", { polls: false }, "disagree about polling"],
			[
				"goes on after an uninitialized binding",
				CAPTURED,
				"throwUninitialized",
				{ exception: "possible" },
				"disagree about exceptions",
			],
			[
				"calls the helper of another operation",
				CHAR_CODE,
				"stringCharCodeAtCall",
				{ by: "countedCall" },
				"it performs countedCall",
			],
		])(
			"stops the build when the row of a runtime operation says that a path %s",
			async (_, [body, name], by, change, refusal) => {
				expect(await emittingWithPath(arch, body, name, by, change)).toThrow(refusal);
			},
		);
	});
});

describe("guards in front of a private read", () => {
	/** How many guards fit in what a small function may grow, without a loop and with one. */
	const [fitting, fittingInLoop] = [
		LIMITS.standard.growth.least,
		LIMITS.standard.growth.looping,
	].map((operations) => Math.floor((operations * MEAN_BYTES) / GUARDED_READ_BYTES));
	const several = fitting! + 2;
	const severalInLoop = 2 * Math.ceil(0.75 * fittingInLoop!);

	const method = (reads: number, body = "") => {
		const names = Array.from({ length: reads }, (_, at) => `#f${at}`);
		return objectOf(
			"arm64",
			{
				"main.js": `const sum = (record) => record.left + record.right
class Box {
	${names.map((name) => `${name} = [];`).join(" ")}
	read(g, a, b) { ${body} return [${names.map((name) => `this.${name}`).join(", ")}] }
}
console.log(new Box().read(() => {}, sum({}), sum([])))
`,
			},
			false,
			"<module>/<read>",
		);
	};
	/** How many private reads of the method call the runtime without looking themselves. */
	const unguardedCalls = (object: ReturnType<typeof method>) =>
		arm64Exits(object).filter(
			({ helper, outOfLine }) => helper === HELPERS.loadPrivate && !outOfLine,
		).length;

	const unguarded = (reads: number, body?: string) => unguardedCalls(method(reads, body));

	test("add no more code than the share of the function they are in", () => {
		expect(unguarded(4)).toBe(0);
		expect(unguarded(several)).toBeGreaterThan(0);
		expect(unguarded(several, "g(a[b], b[a]);".repeat(fitting! * 3))).toBe(0);
	});

	test("share what a function may grow with the bodies copied into it", () => {
		const calls = "g(sum(a), sum(b));";
		expect(unguarded(several, calls)).toBeGreaterThan(
			unguarded(several, calls.replaceAll("sum", "g")),
		);
	});

	test("follow the size that the function was lowered to", () => {
		const number = "const n = +a;";
		const removed = "n * 3 + n;".repeat(fitting! * 15);
		expect(unguarded(several, number + removed)).toBeLessThan(unguarded(several, number));
	});

	/**
	 * The private reads of a method that call the runtime without looking themselves, in
	 * every version of its code, by their place in the source.
	 */
	const unguardedReads = (
		reads: number,
		body: (values: (from: number, to: number) => string) => string,
		revisits?: number,
	) => {
		const names = Array.from({ length: reads }, (_, at) => `#f${at}`);
		const values = (from: number, to: number) =>
			names
				.slice(from, to)
				.map((name) => `this.${name}`)
				.join(", ");
		const source = `class Box {
	${names.map((name) => `${name} = 1;`).join(" ")}
	read(g) { let i = 0; ${body(values)} }
}
new Box().read(() => {})
`;
		const { object, sourceAt } = compiledFunctions(
			"arm64",
			{ "main.js": source },
			false,
			["<module>/<read>"],
			revisits,
		).get("<module>/<read>")!;
		return arm64Exits(object)
			.filter(({ helper, goesBack }) => helper === HELPERS.loadPrivate && !goesBack)
			.map(({ position }) => names.indexOf(/#f\d+/.exec(sourceAt(position!))![0]))
			.sort((a, b) => a - b);
	};
	/** The update of a loop comes before its body in the source and after it in the code. */
	const unguardedInLoop = (reads: number, counts = "", revisits?: number) =>
		unguardedReads(
			reads,
			(values) =>
				`for (; g(); g(${values(0, reads / 2)})) { ${counts} g(${values(reads / 2, reads)}) }`,
			revisits,
		);

	test.each([
		[
			"the first reads in the source, in whatever order their blocks are",
			severalInLoop,
			"",
		],
		[
			"the first reads in the source of a second version, once the first one has its own",
			severalInLoop / 2,
			`i = i + 1; g(i); ${"g(g[i], i[g]);".repeat(7)}`,
		],
	])("go to %s", (_, reads, counts) => {
		const unguarded = unguardedInLoop(reads, counts);
		expect(unguarded.length).toBeGreaterThan(0);
		expect(unguarded.length).toBeLessThan(reads);
		expect(unguarded).toEqual(
			Array.from({ length: unguarded.length }, (_, at) => reads - unguarded.length + at),
		);
	});

	test("go to the reads that a second version has, not to those before its loop", () => {
		const reads = (counts: string) =>
			unguardedReads(
				10,
				(values) =>
					`g(${values(0, 8)}); ${"g(g[0]);".repeat(30)} while (g()) { ${counts} g(i, ${values(8, 10)}) }`,
			);
		expect(reads("")).toEqual([]);
		expect(reads("i = i + 1;")).toEqual([]);
	});

	test("never have to choose between a read and one of a copied body", () => {
		const { families } = analyzeProgram(
			new Map([
				[
					"main.js",
					`class Box {
	#hidden = 1
	shown = 1
	static hidden(box) { return box.#hidden }
	static shown(box) { return box.shown }
}
console.log(Box.hidden(new Box()), Box.shown(new Box()))
`,
				],
			]),
			"main.js",
		).get("main.js")!.outline;
		const isCopyable = (name: string) =>
			families.find((family) => family.name.includes(name))!.calls?.copy !== undefined;
		expect(isCopyable("shown")).toBe(true);
		expect(isCopyable("hidden")).toBe(false);
	});

	test("are chosen with looks that the function has left, or not at all", () => {
		const all = Array.from({ length: severalInLoop }, (_, at) => at);
		expect(unguardedInLoop(severalInLoop, "", 0)).toEqual(all);
		const some = unguardedInLoop(severalInLoop, "", 4);
		expect(some.length).toBeGreaterThan(
			unguardedInLoop(severalInLoop, "", severalInLoop).length,
		);
		expect(some).toEqual(all.slice(-some.length));
	});

	test("take no more code than the limit counts for one", () => {
		const unguardedRead = several + 4;
		const objects = new Map(
			[1, 2, 3, 4, unguardedRead - 1, unguardedRead].map((reads) => [
				reads,
				method(reads),
			]),
		);
		const size = (reads: number) => readMachO(objects.get(reads)!).sections[0]!.size;
		const added = (reads: number) => size(reads) - size(reads - 1);
		expect(
			unguardedCalls(objects.get(unguardedRead)!) -
				unguardedCalls(objects.get(unguardedRead - 1)!),
		).toBe(1);
		for (const reads of [2, 3, 4])
			expect(added(reads) - added(unguardedRead)).toBeLessThanOrEqual(GUARDED_READ_BYTES);
	});
});

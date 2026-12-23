import { readFileSync } from "node:fs";
import * as path from "node:path";
import { describe, expect, test } from "vitest";
import {
	COMPLETION_THROW,
	FrameRecord,
	HELPERS,
	VM_COMPLETION_KIND_OFFSET,
	VM_ROOT_FRAME_HEAD_OFFSET,
} from "../../src/compiler/abi.ts";
import {
	cmpWImm,
	decodeLocalBranch,
	FP,
	isAddImm,
	isBl,
	ldrb,
	RET,
	str,
	sturW,
	tstByte,
} from "../../src/compiler/arm64.ts";
import { GUARDED_READ_BYTES } from "../../src/compiler/codegen.ts";
import { emitFamily, familyInputs, solveProgram } from "../../src/compiler/compile.ts";
import { exitOf } from "../../src/compiler/exits.ts";
import { resolveSpecifier } from "../../src/compiler/graph.ts";
import { readMachO, relocationsOf } from "../../src/compiler/macho.ts";
import { EVERY_SITE_MISSES, MIXED_RATES } from "./exit-programs.ts";
import { walkExits } from "./exit-walk.ts";
import { analyzeProgram, repositoryRoot } from "./program.ts";
import { disassemble, objdump } from "./x64-disassembler.ts";

/**
 * Owner: H, one description of a collecting exit for both backends. What a call asks of
 * its site is read back from the machine code of each: roots, a position, and where an
 * exception goes.
 */

const TARGETS = {
	arm64: { arch: "arm64", minimumOs: "15.0", sdk: "15.0" },
	"x86-64": { arch: "x86-64", sse41: false },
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
	const calls = [...words.keys()].filter((at) => isBl(words[at]!) && symbols.has(at));
	return calls.map((at, index) => {
		const before = words.subarray((calls[index - 1] ?? -1) + 1, at);
		const after = words.subarray(at + 1, calls[index + 1]);
		const helper = symbols.get(at)!;
		// The second word of a test sets the flags, whatever it looks at.
		const test = after.findIndex(
			(word, next) =>
				(word === cmpWImm(ARM64.scratch, COMPLETION_THROW) &&
					after[next - 1] === readCompletion) ||
				(helper === HELPERS.enter && word === tstByte(0)),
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
	const calls = [...instructions.keys()].filter(
		(at) => instructions[at]!.mnemonic === "call",
	);
	return calls.map((at, index) => {
		const before = instructions.slice((calls[index - 1] ?? -1) + 1, at);
		const after = instructions.slice(at + 1, calls[index + 1]);
		const field = instructions[at + 1]!.offset - 4;
		const { symbol } = relocations.get(".text")!.find(({ offset }) => offset === field)!;
		const test = after.findIndex(
			({ mnemonic, operands }) =>
				(mnemonic === "cmp" && operands[0] === "byte ptr [rbx]") ||
				(`_${symbol}` === HELPERS.enter && mnemonic === "test" && operands[0] === "al"),
		);
		const branch = after.find(({ target }) => target !== undefined);
		return {
			helper: `_${symbol}`,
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

/** The machine code of the functions of a program's first module, by name. */
function objectsOf(
	arch: Arch,
	files: Readonly<Record<string, string>>,
	preciseRoots: boolean,
	families?: ReadonlyArray<string>,
): Map<string, Uint8Array> {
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
				const inputs = familyInputs(program, module.outline, summary);
				const { object } = emitFamily(module, summary.name, inputs, {
					...TARGETS[arch],
					...(preciseRoots && { preciseRoots }),
				});
				return [summary.name, object];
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
	return objectsOf(arch, files, preciseRoots, [family]).get(family)!;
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
		expect(taken("return [count]")).not.toEqual([]);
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
		expect(reading(5, false)).toBe(arch === "arm64" ? 1 : 5);
		for (const exit of callsOf(HELPERS.moduleRead, "g(o.a); return count")) {
			expect(exit).toMatchObject({ rooted: true, positioned: true, handler: undefined });
			expect(exit.leaves).toBeDefined();
		}
	});

	readsCode(
		"reads that leave the function miss into one call, others into their own",
		() => {
			const calls = (source: string, name: string, preciseRoots: boolean) => {
				const object = objectOf(arch, { "main.js": source }, preciseRoots, name);
				const taken = arch === "arm64" ? arm64Exits(object) : x64Exits(object);
				return taken.filter(({ helper }) => helper === HELPERS.getNamed).length;
			};
			// The reads inside the `try` of `guarded` leave for its handler.
			for (const [source, name, handled] of [
				[EVERY_SITE_MISSES, "every", 0],
				[MIXED_RATES, "read", 0],
				[MIXED_RATES, "guarded", 8],
			] as const) {
				const sites = calls(source, name, true);
				expect(sites, name).toBeGreaterThan(handled + 1);
				expect(calls(source, name, false), name).toBe(
					arch === "arm64" ? handled + 1 : sites,
				);
			}
		},
	);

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

	readsCode(
		"conservative roots publish nothing and change no other part of an exit",
		() => {
			const files = {
				"main.js":
					'function f(o, g) { g(typeof o, "a", o === g); try { return o.a } catch { return o.b } }\nconsole.log(f({}, () => {}))\n',
			};
			const summary = (precise: boolean) =>
				exitsOf(arch, files, precise).map(({ helper, positioned, handler }) => ({
					helper,
					positioned,
					tested: handler !== undefined,
				}));
			expect(exitsOf(arch, files, false).some(({ rooted }) => rooted)).toBe(false);
			expect(summary(false)).toEqual(summary(true));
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
export function totals(list, run) {
	const { left, right } = pair(run(list), run)
	let last = half(list.length)
	try { for (const item of list) last += half(item) } catch (error) { return [left, String(error)] }
	return [list.reduce(add, 0), list.toSorted(order), left, right, last, new Counter().step(last)]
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
			for (const source of Object.values(PROGRAMS))
				for (const [name, object] of objectsOf(
					arch,
					{ "main.js": source },
					preciseRoots,
				)) {
					const walk = () => {
						for (const helper of walkExits(arch, object, preciseRoots))
							answers.add(exitOf(helper).answer);
					};
					expect(walk, name).not.toThrow();
				}
			// Between them the programs answer an exception in every way there is.
			for (const helper of Object.values(HELPERS))
				expect(answers, helper).toContain(exitOf(helper).answer);
		});
	},
);

describe("guards in front of a private read", () => {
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
	const unguarded = (reads: number, body?: string) =>
		arm64Exits(method(reads, body)).filter(
			({ helper, outOfLine }) => helper === HELPERS.runtime && !outOfLine,
		).length;

	test("add no more code than the share of the function they are in", () => {
		expect(unguarded(4)).toBe(0);
		expect(unguarded(16)).toBeGreaterThan(0);
		expect(unguarded(16, "g(a[b], b[a]);".repeat(40))).toBe(0);
	});

	test("share what a function may grow with the bodies copied into it", () => {
		const calls = "g(sum(a), sum(b));";
		expect(unguarded(16, calls)).toBeGreaterThan(
			unguarded(16, calls.replaceAll("sum", "g")),
		);
	});

	test("go to the first reads in the source, in whatever order their blocks are", () => {
		// The update of a loop comes before its body in the source and after it in the code.
		const names = Array.from({ length: 16 }, (_, at) => `#f${at}`);
		const read = (from: number, to: number) =>
			names
				.slice(from, to)
				.map((name) => `this.${name}`)
				.join(", ");
		const source = `class Box {
	${names.map((name) => `${name} = 1;`).join(" ")}
	read(g) { for (; g(); g(${read(0, 8)})) g(${read(8, 16)}) }
}
new Box().read(() => {})
`;
		const files = { "main.js": source };
		const { offsets } = analyzeProgram(new Map(Object.entries(files)), "main.js")
			.get("main.js")!
			.positions("<module>/<read>");
		const unguarded = arm64Exits(objectOf("arm64", files, false, "<module>/<read>"))
			.filter(({ helper, outOfLine }) => helper === HELPERS.runtime && !outOfLine)
			.map(({ position }) =>
				names.indexOf(/#f\d+/.exec(source.slice(offsets[position! - 1]))![0]),
			);
		expect(unguarded).not.toEqual([]);
		const guarded = 16 - unguarded.length;
		expect(unguarded.sort((a, b) => a - b)).toEqual(
			Array.from({ length: unguarded.length }, (_, at) => guarded + at),
		);
	});

	test("take no more code than the limit counts for one", () => {
		const size = (reads: number) => readMachO(method(reads)).sections[0]!.size;
		const added = (reads: number) => size(reads) - size(reads - 1);
		expect(unguarded(20) - unguarded(19)).toBe(1);
		for (const reads of [2, 3, 4])
			expect(added(reads) - added(20)).toBeLessThanOrEqual(GUARDED_READ_BYTES);
	});
});

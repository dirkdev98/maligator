import { readFileSync } from "node:fs";
import * as path from "node:path";
import { beforeAll, describe, expect, test } from "vitest";
import {
	DEFINITION_HEADER_SIZE,
	DefinitionField,
	ELF_DEFINITION_SECTION,
	FrameRecord,
	POSITION_ROW_SIZE,
	FRAMES_SYMBOL,
	HELPERS,
	SITE_SYMBOL,
} from "../../src/compiler/abi.ts";
import { emitFamily } from "../../src/compiler/compile.ts";
import type { EmittedFamily } from "../../src/compiler/compile.ts";
import { familyInputs, programScope, solveProgram } from "../../src/compiler/facts.ts";
import { resolveSpecifier } from "../../src/compiler/graph.ts";
import {
	Assembler,
	Cc,
	RAX,
	RBP,
	RBX,
	RCX,
	RDI,
	RSP,
	R12,
	R13,
} from "../../src/compiler/x64/assembler.ts";
import { readElf, RelocationType, writeElfObject } from "../../src/compiler/x64/elf.ts";
import { verifyX64Object } from "../../src/compiler/x64/verify.ts";
import { analyzeProgram, repositoryRoot } from "./program.ts";
import { disassemble, objdump } from "./x64-disassembler.ts";
import type { Disassembly, Instruction } from "./x64-disassembler.ts";

/** ELF names C symbols without Mach-O's leading underscore. */
const elfName = (machO: string) => machO.replace(/^_/, "");
const HELPER_NAMES = new Set(Object.values(HELPERS).map(elfName));
const SITES = elfName(SITE_SYMBOL);
const FRAMES = elfName(FRAMES_SYMBOL);
const DEFINITION_SECTION = "mal_poc_defs";

function fixture(directory: string): Record<string, string> {
	const root = path.join(repositoryRoot, "bench/poc/fixtures", directory);
	return Object.fromEntries(
		["main.js", "left.js", "right.js"].map((name) => [
			name,
			readFileSync(path.join(root, name), "utf8"),
		]),
	);
}

const PROGRAMS: Record<string, Record<string, string>> = {
	"two functions": fixture("two-function"),
	"loops and imported constants": {
		"main.js": `import { LIMIT, scale } from "./config.js"
import { classify, collatz } from "./math.js"
const n = Number(process.argv[2])
let total = 0
for (let i = 0; i < LIMIT; i = i + 1) {
  if (i % 4 === 3) continue
  if (i > n) break
  total = total + i * scale
}
let k = n
do { k = k - 3 } while (k > 0)
console.log(total, k, -n, n % 5, -n % 5, classify(n), collatz(n))
`,
		"config.js":
			"const BASE = 2\nexport const scale = BASE * 3 - 1\nexport const LIMIT = scale > 4 ? 20 : 10\n",
		"math.js": `export function classify(x) {
  if (x < 0) return -1
  else if (x === 0) return 0
  return x >= 10 ? 2 : 1
}
export function collatz(x) {
  let steps = 0
  let v = x
  while (v > 1 && steps < 100) {
    if (v % 2 === 0) v = v / 2
    else v = 3 * v + 1
    steps = steps + 1
  }
  return steps
}
`,
	},
	"live module cells reached through a reexport": {
		"main.js": `import { current, replace } from "./public.js"
replace()
console.log(current)
`,
		"public.js": `export * from "./state.js"`,
		"state.js": `export let current = 6
export function replace() { current += 2 }
`,
	},
	"derived classes with new.target and private fields": {
		"main.js": `class Base {
  #size = 2
  constructor() { this.kind = new.target.name }
  measure() { return this.#size }
}
class Child extends Base {
  measure() { return super.measure() + 1 }
}
const child = new Child()
console.log(child.kind, child.measure(), child instanceof Base)
`,
	},
	"a method called on its class's instance": {
		"main.js": `class Box { measure(by) { return String(this.size * by) } }
const box = new Box()
box.size = Number(process.argv[2])
function report(by) { return box.measure(by) }
console.log(report(2))
`,
	},
	"a method called on either of two classes": {
		"main.js": `class Box { measure(by) { return this.size * by } }
class Bag { measure(by) { return by } }
const box = process.argv[2] ? new Box() : new Bag()
function report(by) { return box.measure(by) }
console.log(report(2))
`,
	},
	"a function whose callers read three fields of its result": {
		"main.js": `function measure(text, by) {
  let digits = 0
  for (const unit of text) if (unit >= "0" && unit <= "9") digits += by
  return { text, digits, size: text.length, keys: Object.keys(process.env).length }
}
function report(text) {
  const { digits, size, keys } = measure(text, 2)
  return digits + size + (keys > 0 ? 1 : 0)
}
console.log(report(process.argv[2]), report("a1"))
`,
	},
	"arguments in registers, for functions that take them and that need a vector": {
		"main.js": `class Cursor { move(by, width) { return by * width } }
const cursor = new Cursor()
function shift(at, by = 2) { return at + by }
function rest(first, ...others) { return first + others.length }
function many(a, b, c, d) { return a + b + c + d }
function place(at, width) { return { line: at - width, column: at + width } }
function report(value) {
  const { line, column } = place(+value, 4)
  return cursor.move(+value, 3) + shift(+value, 1) + shift(value) + rest(value, 2) + many(value, 1, 2) + line * column
}
console.log(report(process.argv[2]), report("a1"))
`,
	},
	"nested closures with live iteration slots": {
		"main.js": `function builders() {
  const fs = []
  let total = 0
  for (let i = 0; i < 3; i++)
    fs.push(() => () => { total += i; return total })
  return fs
}
const fs = builders()
console.log(fs[2]()(), fs[1]()(), fs[0]()())
`,
	},
	"runtime literals and case bindings": {
		"main.js": `function select(value) {
  switch (value) {
    case 0:
      const big = 0xffn
      return { [String(big)]: value, 2: big }
    default:
      return {}
  }
}
console.log(select(0)[2])
`,
	},
	"objects, accessors and arrays": {
		"main.js": `const n = Number(process.argv[2])
const base = {
  get double() { return this.value * 2 },
  set double(v) { this.value = v / 2 },
  describe() { return this.value + this.double },
}
const item = { __proto__: base, value: n }
item.double = n + 10
const values = [n, n + 1, n + 2, n + 3]
values[1] += 10
values[0]++
values.length = 3
const [first, , third = 5] = values
console.log(item.value, item.double, item.describe(), values, values[n], first, third, !n, n == undefined)
`,
	},
	"Math calls": {
		"main.js": `const n = Number(process.argv[2])
console.log(Math.max(), Math.min(n, 3), Math.floor(Math.sqrt(Math.abs(n) * 10)), Math.round(n * Math.PI), Math.ceil(n / 3), Math.trunc(-n / 3), Math.max(n, -0), Math.min(n, 0))
`,
	},
	"throw, catch and finally": {
		"main.js": `const n = Number(process.argv[2])
function walk(limit) {
  let log = 0
  for (let i = 0; i < 6; i = i + 1) {
    try {
      if (i === 1) continue
      if (i > limit) break
      if (i === 4) return log
      log = log * 10 + i
    } finally {
      log = log + 1
    }
  }
  return -log
}
function raise(x) { try { if (x > 2) throw x } finally { console.log(x) } return 0 }
console.log(walk(n))
try { console.log(raise(n)) } catch (e) { console.log(e) }
`,
	},
	closures: {
		"main.js": `import { pair } from "./pair.js"
const offset = 10
const tested = []
for (let i = 0; i < 3 && tested.push(() => i + offset); i++) {}
const [f, g] = pair(2, Number(process.argv[2]))
console.log(f(), g(), tested[1](), [1, 2, 3].map((x) => x * offset))
`,
		"pair.js":
			"export function pair(a, c) {\n  const f = () => a + c\n  const g = () => c * 10\n  return [f, g]\n}\n",
	},
	"strings, construction, iteration and patterns": {
		"main.js": `const n = Number(process.argv[2])
function Point(x, y) { this.x = x; this.y = y }
function sum(first, ...rest) {
  let total = first
  for (const value of rest) total += value
  return total
}
function describe({ x, y = 0, ...others }, [head, ...tail] = []) {
  switch (typeof head) {
    case "number": return \`\${x},\${y},\${head}\`
    default: return x ?? others.z ?? tail.length
  }
}
const point = new Point(n, null)
const values = [1, 2, n]
console.log(describe(point, values), sum(...values), sum.name, point?.x, point.missing?.y, new Point(...values).y)
`,
	},
	"bitwise operators, exponents and free globals": {
		"main.js": `const n = Number(process.argv[2])
function mix(x, y) { return [x | y, x & y, x ^ y, ~x, x << y, x >> y, x >>> y, x ** y] }
let hash = 0
for (let i = 0; i < 50; i++) hash = (hash * 31 + i) | 0
let flags = n | 0
flags |= 3
flags >>>= 1
globalThis.count = n
count = count + 1
count++
console.log(mix(n, 3), mix(n / 3, -1), hash, flags, count, typeof missing, typeof n)
`,
	},
	"reads that share the code of a miss": {
		"main.js": `function sum(o) { return o.a + o.b + o.c + o.d + o.e + o.f }
console.log(sum({ a: 1, b: 2, c: 3, d: 4, e: 5, f: Number(process.argv[2]) }))
`,
	},
	"a frame past the unchecked stack margin": {
		"main.js": `function table(k) { const values = [${Array.from({ length: 12_000 }, (_, index) => index).join(",")}]; return values[k % 7] }
function deep(x) { return deep(x + 1) + table(x) }
try { deep(0) } catch (e) { console.log(e.constructor.name) }
`,
	},
};

interface Compiled {
	readonly program: string;
	readonly family: EmittedFamily;
	readonly read: Disassembly;
}

function compileProgram(files: Record<string, string>) {
	const modules = analyzeProgram(new Map(Object.entries(files)), "main.js");
	const program = solveProgram(
		"main.js",
		new Map([...modules].map(([id, module]) => [id, module.outline])),
		resolveSpecifier,
	);
	expect(program.diagnostics).toEqual([]);
	return [...modules.values()].flatMap((module) =>
		module.outline.families.map((summary) =>
			emitFamily(
				module,
				summary.name,
				familyInputs(module.outline, summary, false, programScope(program))!.inputs,
				{ arch: "x86-64" },
			),
		),
	);
}

/** Where a family's code ends and its position table starts, and the table's rows. */
function positionTable(object: Uint8Array): { start: number; rows: number } {
	const elf = readElf(object);
	const row = elf.content(
		elf.sections.find((section) => section.name === DEFINITION_SECTION)!,
	);
	const view = new DataView(row.buffer, row.byteOffset, row.byteLength);
	return {
		start: view.getInt32(DefinitionField.positions, true),
		rows: view.getInt32(DefinitionField.positionCount, true),
	};
}

/** The object's instructions, without the padding and position table after its code. */
function disassembleCode(object: Uint8Array): Disassembly {
	const read = disassemble(object);
	const { start } = positionTable(object);
	return {
		...read,
		instructions: read.instructions.filter(
			(instruction) => instruction.offset < start && instruction.mnemonic !== "int3",
		),
	};
}

const relocationsOf = (entry: Compiled, section: string) =>
	entry.read.relocations.get(section) ?? [];

/** The instruction whose encoding holds byte `offset`. */
function instructionAt(read: Disassembly, offset: number): Instruction | undefined {
	const { instructions } = read;
	for (let index = 0; index < instructions.length; index++) {
		const end = instructions[index + 1]?.offset ?? read.sections.get(".text")!.size;
		if (instructions[index]!.offset <= offset && offset < end) return instructions[index];
	}
	return undefined;
}

const nextOffset = (read: Disassembly, instruction: Instruction) => {
	const index = read.instructions.indexOf(instruction);
	return read.instructions[index + 1]?.offset ?? read.sections.get(".text")!.size;
};

const CALLEE_SAVED = ["rbx", "rbp", "r12", "r13", "r14", "r15"];
const CONDITION_CODES = [
	"o",
	"no",
	"b",
	"ae",
	"e",
	"ne",
	"be",
	"a",
	"s",
	"ns",
	"p",
	"np",
	"l",
	"ge",
	"le",
	"g",
];
const READS_ONLY = new Set(["cmp", "test", "ucomisd", "bt"]);
const WRITES_FIRST = new Set([
	"mov",
	"movabs",
	"movzx",
	"movsx",
	"lea",
	"add",
	"sub",
	"and",
	"or",
	"xor",
	"imul",
	"neg",
	"not",
	"shl",
	"shr",
	"sar",
	"movsd",
	"movapd",
	"sqrtsd",
	"andpd",
	"orpd",
	"xorpd",
	"addsd",
	"mulsd",
	"subsd",
	"minsd",
	"divsd",
	"maxsd",
	"movq",
	"cvtsi2sd",
	"cvttsd2si",
	"cvtss2sd",
	"cvtsd2ss",
	"movss",
	"pcmpeqd",
	"psllq",
	"psrlq",
	...CONDITION_CODES.flatMap((code) => [`set${code}`, `cmov${code}`]),
]);
const IMPLICIT_WRITES: Record<string, ReadonlyArray<string>> = {
	cdq: ["rdx"],
	cqo: ["rdx"],
	idiv: ["rax", "rdx"],
};

/** Every general register name, at every width, to the 64-bit register it is part of. */
const REGISTER = new Map<string, string>();
["a", "c", "d", "b"].forEach((letter) => {
	for (const name of [`r${letter}x`, `e${letter}x`, `${letter}x`, `${letter}l`])
		REGISTER.set(name, `r${letter}x`);
});
["sp", "bp", "si", "di"].forEach((pair) => {
	for (const name of [`r${pair}`, `e${pair}`, pair, `${pair}l`])
		REGISTER.set(name, `r${pair}`);
});
for (let number = 8; number < 16; number++)
	for (const suffix of ["", "d", "w", "b"])
		REGISTER.set(`r${number}${suffix}`, `r${number}`);

const stackSlot = (operand: string) => {
	const match = /\[rsp(?: ([+-]) 0x([0-9a-f]+))?\]$/.exec(operand);
	if (!match) return undefined;
	const magnitude = match[2] ? Number.parseInt(match[2], 16) : 0;
	return match[1] === "-" ? -magnitude : magnitude;
};

/**
 * What every path through a function does to the stack and the callee-saved
 * registers, from objdump's instructions alone. RSP is tracked as an offset from
 * its value at entry, where it points at the return address, so a call made with
 * RSP 16-byte aligned sees an offset of 8 modulo 16. Callee-saved registers hold
 * symbolic values, through pushes, frame stores and reloads; any other write makes
 * them unknown. An instruction this model does not classify fails the analysis.
 */
interface AbstractState {
	rsp: number;
	registers: Map<string, string>;
	/** Frame slots holding a callee-saved register's entry value, by RSP offset. */
	stack: Map<number, string>;
}

function walkPaths(read: Disassembly) {
	const instructions = read.instructions;
	const symbolCalls = new Set(
		read.relocations.get(".text")?.map(({ offset }) => offset - 1),
	);
	const indexOf = new Map(
		instructions.map((instruction, index) => [instruction.offset, index]),
	);
	const states = new Map<number, AbstractState>();
	const calls: Array<{ offset: number; rsp: number }> = [];
	const returns: Array<{ offset: number; state: AbstractState }> = [];
	/** The stack depth and saved registers that a body the function calls itself starts with. */
	const bodies: Array<AbstractState> = [];
	const pending: Array<number> = [];
	const clone = (state: AbstractState): AbstractState => ({
		rsp: state.rsp,
		registers: new Map(state.registers),
		stack: new Map(state.stack),
	});
	const flow = (offset: number, state: AbstractState) => {
		const known = states.get(offset);
		if (!known) {
			states.set(offset, clone(state));
			pending.push(offset);
			return;
		}
		if (known.rsp !== state.rsp)
			throw new Error(
				`stack depth ${known.rsp} and ${state.rsp} meet at ${offset.toString(16)}`,
			);
		let changed = false;
		for (const [register, value] of known.registers)
			if (state.registers.get(register) !== value && value !== "?") {
				known.registers.set(register, "?");
				changed = true;
			}
		for (const [slot, value] of known.stack)
			if (state.stack.get(slot) !== value) {
				known.stack.delete(slot);
				changed = true;
			}
		if (changed) pending.push(offset);
	};
	const initial: AbstractState = {
		rsp: 0,
		registers: new Map(CALLEE_SAVED.map((register) => [register, `entry ${register}`])),
		stack: new Map(),
	};
	flow(0, initial);
	while (pending.length > 0) {
		const offset = pending.pop()!;
		const index = indexOf.get(offset);
		if (index === undefined)
			throw new Error(`branch into an instruction at ${offset.toString(16)}`);
		const instruction = instructions[index]!;
		const state = clone(states.get(offset)!);
		const next = instructions[index + 1]?.offset;
		const { mnemonic, operands } = instruction;
		const [first, second] = operands;
		const value = (operand: string | undefined) =>
			state.registers.get(REGISTER.get(operand ?? "") ?? "") ?? "?";
		const write = (register: string) => {
			if (register === "rsp")
				throw new Error(`unmodeled RSP write at ${offset.toString(16)}`);
			if (state.registers.has(register)) state.registers.set(register, "?");
		};
		const successors: Array<number> = [];
		if (mnemonic === "ret") {
			const body = bodies.find(({ rsp }) => rsp === state.rsp);
			if (body === undefined) returns.push({ offset, state });
			else expect(state.registers).toEqual(body.registers);
			continue;
		}
		if (mnemonic === "jmp") successors.push(instruction.target!);
		else if (mnemonic.startsWith("j") && CONDITION_CODES.includes(mnemonic.slice(1)))
			successors.push(instruction.target!, next!);
		else {
			successors.push(next!);
			if (mnemonic === "call" && !symbolCalls.has(offset)) {
				// The site goes on in its own state, which the body's return has to match.
				const body = { ...clone(state), rsp: state.rsp - 8 };
				bodies.push(body);
				flow(instruction.target!, body);
			} else if (mnemonic === "call") calls.push({ offset, rsp: state.rsp });
			else if (mnemonic === "push") {
				state.rsp -= 8;
				const saved = value(first);
				if (saved === "?") state.stack.delete(state.rsp);
				else state.stack.set(state.rsp, saved);
			} else if (mnemonic === "pop") {
				const register = REGISTER.get(first!)!;
				if (register === "rsp") throw new Error("pop rsp");
				if (state.registers.has(register))
					state.registers.set(register, state.stack.get(state.rsp) ?? "?");
				state.rsp += 8;
			} else if (mnemonic === "leave") {
				const frame = /^frame (-?\d+)$/.exec(state.registers.get("rbp")!);
				if (!frame)
					throw new Error(`leave without a frame pointer at ${offset.toString(16)}`);
				state.rsp = Number(frame[1]);
				state.registers.set("rbp", state.stack.get(state.rsp) ?? "?");
				state.rsp += 8;
			} else if (mnemonic === "mov" && first === "rbp" && second === "rsp")
				state.registers.set("rbp", `frame ${state.rsp}`);
			else if ((mnemonic === "sub" || mnemonic === "add") && first === "rsp") {
				const match = /^(-?)0x([0-9a-f]+)$/.exec(second ?? "");
				if (!match) throw new Error(`RSP adjusted by ${second}`);
				const amount = (match[1] ? -1 : 1) * Number.parseInt(match[2]!, 16);
				state.rsp += mnemonic === "sub" ? -amount : amount;
			} else if (
				mnemonic === "mov" &&
				first !== undefined &&
				stackSlot(first) !== undefined
			) {
				const slot = state.rsp + stackSlot(first)!;
				const stored = value(second);
				if (stored === "?") state.stack.delete(slot);
				else state.stack.set(slot, stored);
			} else if (
				mnemonic === "mov" &&
				state.registers.has(REGISTER.get(first!) ?? "") &&
				second !== undefined &&
				stackSlot(second) !== undefined
			)
				state.registers.set(
					REGISTER.get(first!)!,
					state.stack.get(state.rsp + stackSlot(second)!) ?? "?",
				);
			else if (READS_ONLY.has(mnemonic)) {
				// nothing written
			} else if (mnemonic in IMPLICIT_WRITES) IMPLICIT_WRITES[mnemonic]!.forEach(write);
			else if (WRITES_FIRST.has(mnemonic)) {
				const register = REGISTER.get(first!);
				if (register) write(register);
				else if (first !== undefined && stackSlot(first) !== undefined)
					state.stack.delete(state.rsp + stackSlot(first)!);
				else if (first?.includes("[rsp")) state.stack.clear();
			} else
				throw new Error(`unclassified instruction ${mnemonic} at ${offset.toString(16)}`);
		}
		for (const successor of successors) flow(successor, state);
	}
	return { calls, returns, bodies };
}

describe.skipIf(!objdump)("x86-64 ELF objects", () => {
	const compiled: Array<Compiled> = [];

	beforeAll(() => {
		for (const [program, files] of Object.entries(PROGRAMS))
			for (const family of compileProgram(files))
				compiled.push({ program, family, read: disassembleCode(family.object) });
	}, 120_000);

	const familySymbols = (program: string) =>
		new Set(
			compiled
				.filter((entry) => entry.program === program)
				.map((entry) => entry.family.symbol),
		);

	test("a call to a helper or another family is a PLT32 relocation on the call's displacement", () => {
		const problems: Array<string> = [];
		for (const entry of compiled) {
			const targets = familySymbols(entry.program);
			const relocations = relocationsOf(entry, ".text");
			const starts = new Set(entry.read.instructions.map(({ offset }) => offset));
			let symbolCalls = 0;
			for (const call of entry.read.instructions) {
				if (call.mnemonic !== "call") continue;
				const field = nextOffset(entry.read, call) - 4;
				const relocation = relocations.find((candidate) => candidate.offset === field);
				// What several places of a function share, it calls itself.
				if (relocation === undefined && starts.has(call.target!)) continue;
				symbolCalls++;
				if (
					relocation?.type !== "R_X86_64_PLT32" ||
					relocation.addend !== -4 ||
					!(HELPER_NAMES.has(relocation.symbol) || targets.has(relocation.symbol))
				)
					problems.push(
						`${entry.family.symbol}+${call.offset.toString(16)}: ${JSON.stringify(relocation)}`,
					);
			}
			const plt = relocations.filter(
				(relocation) => relocation.type === "R_X86_64_PLT32",
			);
			if (plt.length !== symbolCalls)
				problems.push(
					`${entry.family.symbol}: ${plt.length} PLT32 relocations for ${symbolCalls} calls`,
				);
		}
		expect(problems).toEqual([]);
		const callsFamily = (entry: Compiled) =>
			relocationsOf(entry, ".text").some((relocation) =>
				familySymbols(entry.program).has(relocation.symbol),
			);
		expect(compiled.some(callsFamily)).toBe(true);
	});

	test("a method with one candidate is called directly after a comparison with its definition row", () => {
		/** What `caller` of the program refers to, in the order of its code. */
		const references = (program: string, caller: string) => {
			const entry = compiled.find(
				({ program: name, family }) => name === program && family.symbol.includes(caller),
			)!;
			return relocationsOf(entry, ".text")
				.toSorted((left, right) => left.offset - right.offset)
				.map(({ type, symbol }) => [type, symbol]);
		};
		const [measure] = [
			...familySymbols("a method called on its class's instance"),
		].filter((symbol) => symbol.includes("measure"));
		const found = references("a method called on its class's instance", "report");
		const guard = found.findIndex(([, symbol]) => symbol === `${measure}$def`);
		expect(found.slice(guard, guard + 2)).toEqual([
			["R_X86_64_PC32", `${measure}$def`],
			["R_X86_64_PLT32", measure],
		]);
		expect(found.slice(guard + 2)).toContainEqual([
			"R_X86_64_PLT32",
			elfName(HELPERS.callLoaded),
		]);
		// A second class makes the receiver's method unknown.
		const either = references("a method called on either of two classes", "report");
		expect(either).toContainEqual(["R_X86_64_PLT32", elfName(HELPERS.callMethod)]);
		expect(either.filter(([, symbol]) => symbol!.includes("measure"))).toEqual([]);
	});

	test("a site table, definition row or frame descriptor address is a PC32 relocation on a RIP-relative LEA", () => {
		const problems: Array<string> = [];
		for (const entry of compiled) {
			const definitions = new Set(
				[...familySymbols(entry.program)].map((symbol) => `${symbol}$def`),
			);
			const relocations = relocationsOf(entry, ".text");
			for (const relocation of relocations.filter(
				(candidate) => candidate.type === "R_X86_64_PC32",
			)) {
				const instruction = instructionAt(entry.read, relocation.offset);
				if (
					instruction?.mnemonic !== "lea" ||
					instruction.operands[1] !== "[rip]" ||
					nextOffset(entry.read, instruction) - 4 !== relocation.offset ||
					!(
						relocation.symbol === SITES ||
						relocation.symbol === FRAMES ||
						definitions.has(relocation.symbol)
					)
				)
					problems.push(
						`${entry.family.symbol}: ${JSON.stringify(relocation)} on ${JSON.stringify(instruction)}`,
					);
			}
			for (const instruction of entry.read.instructions)
				if (
					instruction.operands.some((operand) => operand.includes("[rip")) &&
					!relocations.some(
						(relocation) =>
							relocation.type === "R_X86_64_PC32" &&
							relocation.offset === nextOffset(entry.read, instruction) - 4,
					)
				)
					problems.push(
						`${entry.family.symbol}+${instruction.offset.toString(16)}: unrelocated RIP operand`,
					);
		}
		expect(problems).toEqual([]);
		expect(
			compiled.some((entry) =>
				relocationsOf(entry, ".text").some((relocation) => relocation.symbol === SITES),
			),
		).toBe(true);
		expect(
			compiled.some((entry) =>
				relocationsOf(entry, ".text").some((relocation) =>
					relocation.symbol.endsWith("$def"),
				),
			),
		).toBe(true);
	});

	test("a family's definition row is a global object in mal_poc_defs holding an R_X86_64_64 to its family, then one per copied position to its function's row", () => {
		let copied = 0;
		for (const entry of compiled) {
			const { symbol } = entry.family;
			expect(entry.read.symbols).toContainEqual(
				expect.objectContaining({
					name: `${symbol}$def`,
					binding: "global",
					kind: "O",
					section: DEFINITION_SECTION,
					value: 0,
				}),
			);
			const [own, ...others] = relocationsOf(entry, DEFINITION_SECTION);
			expect(own).toEqual({ offset: 0, type: "R_X86_64_64", symbol, addend: 0 });
			for (const pointer of others) {
				copied++;
				expect(pointer).toMatchObject({ type: "R_X86_64_64", addend: 0 });
				expect(pointer.symbol).toMatch(/\$def$/);
			}
		}
		expect(copied).toBeGreaterThan(0);
	});

	test("an object defines its family as a global function over its code, keeps its site table local and marks the stack non-executable", () => {
		for (const entry of compiled) {
			const { symbol } = entry.family;
			const { sections, symbols } = entry.read;
			expect(sections.has(".note.GNU-stack")).toBe(true);
			expect(symbols).toContainEqual({
				name: symbol,
				binding: "global",
				kind: "F",
				section: ".text",
				value: 0,
				size: positionTable(entry.family.object).start,
			});
			const defined = symbols.filter((row) => row.section !== "*UND*" && row.name !== "");
			for (const row of defined)
				if (row.name === SITES)
					expect(row).toMatchObject({ binding: "local", section: ".data", value: 0 });
				else expect([symbol, `${symbol}$def`]).toContain(row.name);
			for (const row of symbols.filter((candidate) => candidate.section === "*UND*"))
				expect(row.name.startsWith("_")).toBe(false);
		}
	});

	test("every call runs with RSP 16-byte aligned on every path", () => {
		const misaligned = compiled.flatMap((entry) =>
			walkPaths(entry.read)
				.calls.filter((call) => ((call.rsp % 16) + 16) % 16 !== 8)
				.map(
					(call) =>
						`${entry.family.symbol}+${call.offset.toString(16)}: RSP entry${call.rsp}`,
				),
		);
		expect(misaligned).toEqual([]);
	});

	test("every return pops the frame and restores rbx, rbp and r12-r15 on every path", () => {
		const problems: Array<string> = [];
		for (const entry of compiled) {
			const { returns } = walkPaths(entry.read);
			expect(returns.length).toBeGreaterThan(0);
			for (const { offset, state } of returns) {
				if (state.rsp !== 0)
					problems.push(
						`${entry.family.symbol}+${offset.toString(16)}: RSP entry${state.rsp}`,
					);
				for (const register of CALLEE_SAVED)
					if (state.registers.get(register) !== `entry ${register}`)
						problems.push(
							`${entry.family.symbol}+${offset.toString(16)}: ${register} is ${state.registers.get(register)}`,
						);
			}
		}
		expect(problems).toEqual([]);
	});

	test("the position table starts at a multiple of eight bytes, behind code that has every length", () => {
		const padding = new Set<number>();
		for (const { family, read } of compiled) {
			const { start } = positionTable(family.object);
			expect(start % 8).toBe(0);
			const last = read.instructions.at(-1)!;
			// Code ends with a return, which is one byte.
			expect(last.mnemonic).toBe("ret");
			padding.add(start - last.offset - 1);
		}
		expect(padding.size).toBeGreaterThan(1);
	});

	test("places of one function share the code of a miss, which it calls itself", () => {
		const sharing = compiled.filter(
			({ program }) => program === "reads that share the code of a miss",
		);
		expect(sharing.flatMap(({ read }) => walkPaths(read).bodies)).not.toEqual([]);
	});
});

type Step = (
	asm: Assembler,
	/** The label of each step. */
	to: (step: string) => number,
) => void;

/**
 * A function that saves two registers, calls a symbol and a body of its own, reads an
 * argument from the stack and returns.
 */
const FUNCTION = {
	entry: (asm) => asm.push(RBP),
	setFrame: (asm) => asm.mov(64, RBP, RSP),
	frame: (asm) => asm.aluImm("sub", 64, RSP, 64),
	saveVm: (asm) => asm.storeAt(64, RSP, 16, RBX),
	saveValue: (asm) => asm.storeAt(64, RSP, 24, R12),
	vm: (asm) => asm.mov(64, RBX, RDI),
	call: (asm) => asm.call("callee"),
	address: (asm) => asm.leaSymbol(RCX, SITES, 0),
	callShared: (asm, to) => asm.callLocal(to("shared")),
	branch: (asm, to) => asm.jmp(to("incoming")),
	incoming: (asm) => asm.loadAt(64, RAX, RBP, 24),
	value: (asm) => asm.mov(64, R12, RAX),
	read: (asm) => asm.loadAt(64, RAX, RSP, 32),
	write: (asm) => asm.storeAt(64, RSP, 32, RAX),
	register: (asm) => asm.mov(64, RAX, RCX),
	clear: (asm) => asm.storeImmAt(64, RBP, FrameRecord.descriptor, 0),
	restoreVm: (asm) => asm.loadAt(64, RBX, RSP, 16),
	restoreValue: (asm) => asm.loadAt(64, R12, RSP, 24),
	leave: (asm) => asm.leave(),
	ret: (asm) => asm.ret(),
	shared: (asm) => asm.loadAt(64, RAX, RSP, 40),
	argument: (asm) => asm.storeAt(64, RSP, -24, RAX),
	lower: (asm) => asm.aluImm("sub", 64, RSP, 24),
	callFromShared: (asm) => asm.call("callee"),
	raise: (asm) => asm.aluImm("add", 64, RSP, 24),
	test: (asm) => asm.aluImm("cmp", 32, RAX, 1),
	keep: (asm, to) => asm.jcc(Cc.ne, to("sharedReturn")),
	drop: (asm) => asm.aluImm("add", 64, RSP, 8),
	out: (asm, to) => asm.jmp(to("clear")),
	sharedReturn: (asm) => asm.ret(),
} satisfies Record<string, Step>;
type FunctionStep = keyof typeof FUNCTION;

/** The object of `FUNCTION` with other code in place of some of its steps. */
function verifierFixture(
	other: Partial<Record<FunctionStep, Step>> = {},
	frameSize = 64,
) {
	const asm = new Assembler();
	const labels = new Map<string, number>(
		Object.keys(FUNCTION).map((step) => [step, asm.label()]),
	);
	const at = {} as Record<FunctionStep, number>;
	for (const step of Object.keys(FUNCTION) as Array<FunctionStep>) {
		at[step] = asm.offset;
		asm.bind(labels.get(step)!);
		(other[step] ?? FUNCTION[step])(asm, (name) => labels.get(name)!);
	}
	const { code, relocations } = asm.finish();
	const codeSize = Math.ceil(code.length / 8) * 8;
	const text = new Uint8Array(codeSize + POSITION_ROW_SIZE);
	text.set(code);
	text.fill(0xcc, code.length, codeSize);
	new DataView(text.buffer).setInt32(codeSize + 4, 1, true);
	const row = new Uint8Array(DEFINITION_HEADER_SIZE);
	const fields = new DataView(row.buffer);
	fields.setInt32(DefinitionField.positions, codeSize, true);
	fields.setInt32(DefinitionField.positionCount, 1, true);
	fields.setInt32(DefinitionField.line, 1, true);
	const expected = {
		symbol: "family",
		definition: { symbol: "definition", section: ELF_DEFINITION_SECTION },
		sites: 8,
		references: new Set(["callee"]),
		frameSize,
	};
	const { bytes, textOffset, dataOffset } = writeElfObject({
		text: { bytes: text, relocations },
		data: {
			name: expected.definition.section,
			bytes: row,
			relocations: [{ kind: "abs64", offset: 0, symbol: expected.symbol, addend: 0 }],
		},
		sites: { bytes: new Uint8Array(expected.sites), relocations: [] },
		symbols: [
			{ name: expected.symbol, section: "text", offset: 0, size: codeSize },
			{ name: expected.definition.symbol, section: "data", offset: 0, size: row.length },
			{ name: SITES, section: "sites", offset: 0, size: expected.sites, local: true },
		],
	});
	const view = new DataView(bytes.buffer);
	const image = readElf(bytes);
	const sectionHeader = (name: string) =>
		Number(view.getBigUint64(40, true)) +
		image.sections.find((section) => section.name === name)!.index * 64;
	const sectionOffset = (name: string) =>
		image.sections.find((section) => section.name === name)!.offset;
	const symbolIndex = (name: string) =>
		image.symbols.findIndex((symbol) => symbol.name === name);
	const symbolRow = (name: string) => sectionOffset(".symtab") + symbolIndex(name) * 24;
	const writeCode = (offset: number, ...replacement: Array<number>) =>
		bytes.set(replacement, textOffset + offset);
	return {
		bytes,
		expected,
		view,
		textOffset,
		dataOffset: dataOffset!,
		codeSize,
		at,
		sectionHeader,
		sectionOffset,
		symbolIndex,
		symbolRow,
		writeCode,
	};
}

type VerifierFixture = ReturnType<typeof verifierFixture>;

test("the x64 verifier accepts a complete family with frame, symbols and relocations", () => {
	const { bytes, expected } = verifierFixture();
	expect(() => verifyX64Object(bytes, expected)).not.toThrow();
});

test.each<[string, (fixture: VerifierFixture) => void, string]>([
	[
		"rejects another ELF machine",
		({ view }) => view.setUint16(18, 183, true),
		"not an x86-64 relocatable object",
	],
	[
		"requires text first",
		({ view, sectionHeader }) => view.setUint32(sectionHeader(".text") + 4, 0, true),
		"first section is not .text",
	],
	[
		"requires the definition section",
		({ view, sectionHeader }) =>
			view.setUint32(sectionHeader(ELF_DEFINITION_SECTION), 0, true),
		"missing the definition section",
	],
	[
		"requires the definition header",
		({ view, sectionHeader }) =>
			view.setUint32(sectionHeader(ELF_DEFINITION_SECTION) + 32, 32, true),
		"definition row is truncated",
	],
	[
		"checks shared definition fields",
		({ view, dataOffset }) =>
			view.setInt32(dataOffset + DefinitionField.function, 2, true),
		"definition row carries a function index",
	],
	[
		"requires a positive code size",
		({ view, dataOffset }) =>
			view.setInt32(dataOffset + DefinitionField.positions, 0, true),
		"code size 0 with 1 positions",
	],
	[
		"checks the text size including positions",
		({ view, dataOffset, codeSize }) =>
			view.setInt32(dataOffset + DefinitionField.positions, codeSize - 8, true),
		"bytes for",
	],
	[
		"requires the position table to be aligned",
		({ view, dataOffset, codeSize }) =>
			view.setInt32(dataOffset + DefinitionField.positions, codeSize - 1, true),
		"misaligns its positions",
	],
	[
		"checks the site section presence",
		({ view, sectionHeader }) => view.setUint32(sectionHeader(".data"), 0, true),
		"site section presence",
	],
	[
		"checks the site section size",
		({ view, sectionHeader }) => view.setUint32(sectionHeader(".data") + 32, 7, true),
		"site section of 7 bytes",
	],
	[
		"rejects relocations in sites",
		({ view, sectionHeader }) =>
			view.setUint32(sectionHeader(".rela.text") + 44, 3, true),
		"relocations in the site section",
	],
	[
		"requires a non-executable stack",
		({ view, sectionHeader }) =>
			view.setUint32(sectionHeader(".note.GNU-stack") + 8, 4, true),
		"no non-executable stack note",
	],
	[
		"checks symbol binding order",
		({ view, sectionHeader }) => view.setUint32(sectionHeader(".symtab") + 44, 1, true),
		"out of order",
	],
	[
		"rejects an undefined local",
		({ view, symbolRow }) => view.setUint16(symbolRow(SITES) + 6, 0, true),
		"undefined local",
	],
	[
		"rejects an undeclared reference",
		({ view, symbolRow }) =>
			view.setUint32(
				symbolRow("callee"),
				view.getUint32(symbolRow("family"), true),
				true,
			),
		"unresolvable reference to family",
	],
	[
		"checks the family symbol covers the code",
		({ view, symbolRow }) => view.setUint32(symbolRow("family") + 16, 1, true),
		"family symbol does not cover its code",
	],
	[
		"checks the definition symbol points at its row",
		({ view, symbolRow }) => view.setUint32(symbolRow("definition") + 8, 1, true),
		"definition symbol is not at its row",
	],
	[
		"checks that the local site symbol points at its section",
		({ view, symbolRow }) => view.setUint32(symbolRow(SITES) + 8, 1, true),
		"site symbol is not a local symbol at its section",
	],
	[
		"rejects another defined symbol",
		({ view, symbolRow }) => view.setUint16(symbolRow("callee") + 6, 1, true),
		"unexpected defined symbol callee",
	],
	[
		"requires the family symbol",
		({ view, symbolRow, expected }) => {
			expected.references.add("family");
			view.setUint16(symbolRow("family") + 6, 0, true);
		},
		"family symbol is not defined",
	],
	[
		"requires the site symbol",
		({ view, symbolRow, sectionHeader, expected }) => {
			expected.references.add(SITES);
			view.setUint32(sectionHeader(".symtab") + 44, 1, true);
			view.setUint8(symbolRow(SITES) + 4, 0x10);
			view.setUint16(symbolRow(SITES) + 6, 0, true);
		},
		"site symbol is not defined",
	],
	[
		"requires the definition symbol",
		({ view, symbolRow, expected }) => {
			expected.references.add("definition");
			view.setUint16(symbolRow("definition") + 6, 0, true);
		},
		"definition symbol is not defined",
	],
	[
		"checks the definition relocation",
		({ view, sectionOffset }) =>
			view.setUint32(
				sectionOffset(`.rela${ELF_DEFINITION_SECTION}`) + 8,
				RelocationType.pc32,
				true,
			),
		"definition row does not point at the family and the rows it names",
	],
	[
		"checks source positions",
		({ view, textOffset, codeSize }) => view.setInt32(textOffset + codeSize + 4, 0, true),
		"position row 0 is 0:0",
	],
	[
		"checks the padding bytes",
		({ writeCode, codeSize }) => writeCode(codeSize - 1, 0xc3),
		"is not a run of int3",
	],
	[
		"rejects undecodable bytes",
		({ writeCode, at }) => writeCode(at.register, 0x06),
		"unknown opcode 6",
	],
	[
		"rejects a truncated instruction",
		({ writeCode, at }) => writeCode(at.sharedReturn, 0xe9),
		"truncated instruction",
	],
	[
		"rejects an unknown opcode extension",
		({ writeCode, at }) => writeCode(at.frame + 2, 0xd4),
		"unknown /digit",
	],
	[
		"rejects a base-less SIB operand",
		({ writeCode, at }) => writeCode(at.read + 2, 0x04, 0x25),
		"base-less SIB",
	],
	[
		"checks relocation symbol indices",
		({ view, sectionOffset }) =>
			view.setUint32(sectionOffset(".rela.text") + 12, 0xffff_ffff, true),
		"relocation symbol index",
	],
	[
		"checks relocation bounds",
		({ view, sectionOffset, codeSize }) =>
			view.setUint32(sectionOffset(".rela.text"), codeSize, true),
		"is outside the code",
	],
	[
		"checks a call relocation's addend",
		({ view, sectionOffset }) =>
			view.setBigInt64(sectionOffset(".rela.text") + 16, 0n, true),
		"has addend 0",
	],
	[
		"rejects a call into data",
		({ view, sectionOffset, symbolIndex }) =>
			view.setUint32(sectionOffset(".rela.text") + 12, symbolIndex(SITES), true),
		"call into data",
	],
	[
		"checks a site relocation's addend",
		({ view, sectionOffset }) =>
			view.setBigInt64(sectionOffset(".rela.text") + 40, 8n, true),
		"points outside",
	],
	[
		"rejects other relocation types in code",
		({ view, sectionOffset }) =>
			view.setUint32(sectionOffset(".rela.text") + 8, RelocationType.abs64, true),
		"relocation type 1 in code",
	],
	[
		"requires a relocated RIP-relative LEA",
		({ writeCode, at }) => writeCode(at.address + 1, 0x8b),
		"is not a relocated LEA",
	],
	[
		"rejects a relocation on a local branch",
		({ writeCode, at }) => writeCode(at.call, 0xe9),
		"relocation inside a branch",
	],
	[
		"requires branches to land at an instruction start",
		({ writeCode, at }) => writeCode(at.branch + 1, 1),
		"leaves the function or splits an instruction",
	],
	[
		"rejects a branch before the function",
		({ view, textOffset, at }) =>
			view.setInt32(textOffset + at.branch + 1, -(at.branch + 5) - 1, true),
		"leaves the function or splits an instruction",
	],
	[
		"requires relocations to match a displacement",
		({ writeCode, at }) => writeCode(at.call, 0xb8),
		"a relocation is not on an instruction's displacement",
	],
])("the x64 verifier %s", (_rule, corrupt, error) => {
	const fixture = verifierFixture();
	corrupt(fixture);
	expect(() => verifyX64Object(fixture.bytes, fixture.expected)).toThrow(error);
});

const nothing: Step = () => {};
/** `step`, then `more`. */
const and =
	(step: FunctionStep, more: Step): Step =>
	(asm, to) => {
		FUNCTION[step](asm, to);
		more(asm, to);
	};
const writeValue: Step = (asm) => asm.mov(64, R12, RAX);

test.each<
	[string, Partial<Record<FunctionStep, Step>>, error: string, frameSize?: number]
>([
	[
		"another first instruction",
		{ entry: (asm) => asm.push(RAX) },
		"does not set up the frame pointer",
	],
	[
		"a frame pointer that is not the stack pointer",
		{ setFrame: (asm) => asm.mov(64, RBP, RDI) },
		"does not set up the frame pointer",
	],
	[
		"a frame of another size",
		{ frame: (asm) => asm.aluImm("sub", 64, RSP, 16) },
		"prologue reserves 16 bytes, expected 64",
	],
	["no frame", { frame: nothing }, "frame access at"],
	[
		"a frame that misaligns the stack",
		{ frame: (asm) => asm.aluImm("sub", 64, RSP, 40) },
		"frame size 40 breaks 16-byte stack alignment",
		40,
	],
	[
		"a frame that skips a page",
		{ frame: (asm) => asm.aluImm("sub", 64, RSP, 8192) },
		"skips a page of the stack",
		8192,
	],
	[
		"a page of the frame that nothing touches",
		{
			frame: (asm) => {
				asm.aluImm("sub", 64, RSP, 4096);
				asm.aluImm("sub", 64, RSP, 4096);
			},
		},
		"skips a page of the stack",
		8192,
	],
	["a VM register that is not saved", { saveVm: nothing }, "rbx is not saved"],
	[
		"a VM register without the VM",
		{ vm: (asm) => asm.mov(64, RAX, RDI) },
		"rbx does not take the VM",
	],
	[
		"a VM register that takes what the prologue put in RDI",
		{ saveValue: and("saveValue", (asm) => asm.mov(64, RDI, RAX)) },
		"rbx does not take the VM",
	],
	[
		"a register saved in the frame record",
		{ saveValue: (asm) => asm.storeAt(64, RSP, 40, R12) },
		"callee-saved register 12 written",
	],
	[
		"a register saved among the arguments of a call",
		{ saveValue: (asm) => asm.storeAt(64, RSP, 8, R12) },
		"callee-saved register 12 written",
	],
	[
		"a register written before it is saved",
		{ saveValue: and("saveValue", nothing), saveVm: writeValue },
		"callee-saved register 12 written",
	],
	[
		"a register written that is not saved",
		{ value: (asm) => asm.mov(64, R13, RAX) },
		"callee-saved register 13 written",
	],
	[
		"a register saved after a call",
		{ saveValue: nothing, address: FUNCTION.saveValue },
		"callee-saved register 12 written",
	],
	[
		"a store over a saved register",
		{ write: (asm) => asm.storeAt(32, RSP, 28, RAX) },
		"over saved register 12",
	],
	["a register that is not restored", { restoreValue: nothing }, "restore register 12"],
	["a VM register that is not restored", { restoreVm: nothing }, "restore register 3"],
	[
		"a register restored from another place",
		{ restoreValue: (asm) => asm.loadAt(64, R12, RSP, 32) },
		"more than restore registers",
	],
	[
		"a call in an epilogue",
		{ clear: and("clear", (asm) => asm.call("callee")) },
		"more than restore registers",
	],
	["a frame record that stays", { clear: nothing }, "rbx written"],
	[
		"a frame record that stays, without registers to restore",
		{ clear: nothing, restoreVm: nothing, restoreValue: nothing },
		"leaves its frame record",
	],
	[
		"a frame record that is written instead of cleared",
		{ clear: (asm) => asm.storeImmAt(64, RBP, FrameRecord.descriptor, 1) },
		"rbx written",
	],
	["a frame left without a return", { ret: nothing }, "does not return"],
	[
		"a return without the epilogue",
		{ register: (asm) => asm.ret() },
		"without the epilogue",
	],
	["a push", { register: (asm) => asm.push(RAX) }, "RSP written"],
	[
		"a moved stack pointer",
		{ register: (asm) => asm.aluImm("sub", 64, RSP, 16) },
		"RSP written",
	],
	[
		"a stack pointer from a register",
		{ register: (asm) => asm.mov(64, RSP, RCX) },
		"RSP written",
	],
	[
		"another value in the VM register",
		{ register: (asm) => asm.mov(64, RBX, RCX) },
		"rbx written",
	],
	[
		"another value in the frame pointer",
		{ register: (asm) => asm.mov(64, RBP, RCX) },
		"rbp written",
	],
	[
		"an access to the return address",
		{ incoming: (asm) => asm.loadAt(64, RAX, RBP, 8) },
		"outside the frame record",
	],
	[
		"an access past the arguments on the stack",
		{ incoming: (asm) => asm.loadAt(64, RAX, RBP, 32) },
		"outside the frame record",
	],
	[
		"half an argument on the stack",
		{ incoming: (asm) => asm.loadAt(32, RAX, RBP, 24) },
		"outside the frame record",
	],
	[
		"an access across two arguments on the stack",
		{ incoming: (asm) => asm.loadAt(64, RAX, RBP, 20) },
		"outside the frame record",
	],
	[
		"an address from the frame pointer",
		{ incoming: (asm) => asm.leaAt(RAX, RBP, 16) },
		"outside the frame record",
	],
	[
		"an access past the frame",
		{ read: (asm) => asm.loadAt(64, RAX, RSP, 64) },
		"reaches 72 of a 64-byte frame",
	],
	[
		"an access below the frame",
		{ write: (asm) => asm.storeAt(64, RSP, -8, RAX) },
		"reaches 0 of a 64-byte frame",
	],
	[
		"a branch into an epilogue",
		{ branch: (asm, to) => asm.jmp(to("restoreValue")) },
		"enters a sequence",
	],
	[
		"a branch into the prologue",
		{ branch: (asm, to) => asm.jmp(to("saveValue")) },
		"enters a sequence",
	],
	[
		"a branch to the reservation of the frame",
		{ branch: (asm, to) => asm.jmp(to("frame")) },
		"to another part of the function",
	],
	[
		"a branch into a shared body",
		{ branch: (asm, to) => asm.jmp(to("argument")) },
		"to another part of the function",
	],
	[
		"a branch out of a shared body that keeps its return address",
		{ keep: (asm, to) => asm.jcc(Cc.ne, to("clear")) },
		"to another part of the function",
	],
	[
		"a call of code in front of it",
		{ register: (asm, to) => asm.callLocal(to("value")) },
		"does not enter a body behind it",
	],
	[
		"a call of code that other code runs into",
		{ callShared: (asm, to) => asm.callLocal(to("register")) },
		"code runs into the shared body",
	],
	[
		"a shared body without a return",
		{ keep: nothing, sharedReturn: nothing },
		"does not return",
	],
	[
		"a shared body that calls with a misaligned stack",
		{ lower: nothing, raise: nothing },
		"RSP misaligned",
	],
	[
		"a shared body that moves the stack by an even number of words",
		{ lower: (asm) => asm.aluImm("sub", 64, RSP, 32) },
		"moves RSP by 32",
	],
	[
		"a shared body that leaves its arguments below the stack",
		{ lower: (asm) => asm.aluImm("sub", 64, RSP, 8) },
		"moves RSP by 8",
	],
	[
		"a shared body that does more on a moved stack than a call",
		{ callFromShared: and("read", FUNCTION.callFromShared) },
		"for something else than a call",
	],
	[
		"a shared body that puts back another size",
		{ raise: (asm) => asm.aluImm("add", 64, RSP, 8) },
		"RSP is not put back",
	],
	[
		"a shared body that drops its return address and stays",
		{ out: nothing },
		"drops its return address",
	],
	[
		"a shared body that drops more than its return address",
		{ drop: (asm) => asm.aluImm("add", 64, RSP, 16) },
		"moves RSP by 16",
	],
	[
		"a shared body that changes a saved register",
		{ test: writeValue },
		"callee-saved register 12 written",
	],
	["an epilogue in a shared body", { test: FUNCTION.clear }, "inside a shared body"],
	[
		"code that runs into its position table",
		{ sharedReturn: and("sharedReturn", FUNCTION.register) },
		"runs into the position table",
	],
])("the x64 verifier rejects %s", (_, other, error, frameSize) => {
	const { bytes, expected } = verifierFixture(other, frameSize);
	expect(() => verifyX64Object(bytes, expected)).toThrow(error);
});

test("ELF symbol values and signed relocation addends retain their high words", () => {
	const name = "définition";
	const value = 0x1_0000_0001;
	const addends = [-value, -4, value];
	const { bytes } = writeElfObject({
		text: {
			bytes: new Uint8Array(8 * addends.length),
			relocations: addends.map((addend, index) => ({
				kind: "abs64",
				symbol: name,
				offset: 8 * index,
				addend,
			})),
		},
		symbols: [{ name, section: "text", offset: value, size: 0 }],
	});
	const image = readElf(bytes);
	const [symbol] = image.symbols.slice(1);
	expect(symbol?.name).toBe(name);
	expect(symbol?.value).toBe(value);
	const view = new DataView(bytes.buffer);
	const symtab = image.sections.find((section) => section.name === ".symtab")!;
	expect(view.getBigUint64(symtab.offset + 24 + 8, true)).toBe(BigInt(value));
	const relocations = image.sections.find((section) => section.name === ".rela.text")!;
	expect(
		addends.map((_, index) =>
			view.getBigInt64(relocations.offset + 24 * index + 16, true),
		),
	).toEqual(addends.map(BigInt));
	expect(image.relocations(1).map((relocation) => relocation.addend)).toEqual(addends);
});

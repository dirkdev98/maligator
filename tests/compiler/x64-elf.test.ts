import { readFileSync } from "node:fs";
import * as path from "node:path";
import { beforeAll, describe, expect, test } from "vitest";
import {
	DefinitionField,
	FRAMES_SYMBOL,
	HELPERS,
	SITE_SYMBOL,
} from "../../src/compiler/abi.ts";
import { familyInputs, solveProgram } from "../../src/compiler/compile.ts";
import type { EmittedFamily } from "../../src/compiler/compile.ts";
import { exitTraces } from "../../src/compiler/exits.ts";
import { resolveSpecifier } from "../../src/compiler/graph.ts";
import type { X64Features } from "../../src/compiler/x64/codegen.ts";
import { emitFamilyX64 } from "../../src/compiler/x64/compile.ts";
import { readElf } from "../../src/compiler/x64/elf.ts";
import { analyzeProgram, repositoryRoot } from "./program.ts";
import { disassemble, objdump } from "./x64-disassembler.ts";
import type { Disassembly, Instruction } from "./x64-disassembler.ts";

/** ELF names C symbols without Mach-O's leading underscore. */
const elfName = (machO: string) => machO.replace(/^_/, "");
const HELPER_NAMES = new Set(Object.values(HELPERS).map(elfName));
const SITES = elfName(SITE_SYMBOL);
const FRAMES = elfName(FRAMES_SYMBOL);
const TRACELESS_HELPERS = new Set(
	Object.values(HELPERS)
		.filter((helper) => !exitTraces(helper))
		.map(elfName),
);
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

function compileProgram(files: Record<string, string>, features: X64Features) {
	const modules = analyzeProgram(new Map(Object.entries(files)), "main.js");
	const program = solveProgram(
		"main.js",
		new Map([...modules].map(([id, module]) => [id, module.outline])),
		resolveSpecifier,
	);
	expect(program.diagnostics).toEqual([]);
	return [...modules.values()].flatMap((module) =>
		module.outline.families.map((summary) =>
			emitFamilyX64(
				module,
				summary.name,
				familyInputs(program, module.outline, summary),
				features,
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
const READS_ONLY = new Set(["cmp", "test", "ucomisd", "bt", "ud2", "nop"]);
const WRITES_FIRST = new Set([
	"mov",
	"movabs",
	"movzx",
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
	"bts",
	"btr",
	"btc",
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
	"roundsd",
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
	const indexOf = new Map(
		instructions.map((instruction, index) => [instruction.offset, index]),
	);
	const states = new Map<number, AbstractState>();
	const calls: Array<{ offset: number; rsp: number }> = [];
	const returns: Array<{ offset: number; state: AbstractState }> = [];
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
			returns.push({ offset, state });
			continue;
		}
		if (mnemonic === "jmp") successors.push(instruction.target!);
		else if (mnemonic.startsWith("j") && CONDITION_CODES.includes(mnemonic.slice(1)))
			successors.push(instruction.target!, next!);
		else if (mnemonic === "ud2") {
			// no successor
		} else {
			successors.push(next!);
			if (mnemonic === "call") calls.push({ offset, rsp: state.rsp });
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
	return { calls, returns };
}

describe.skipIf(!objdump)("x86-64 ELF objects", () => {
	const compiled: Array<Compiled> = [];
	const roundingBuilds = new Map<boolean, ReadonlyArray<Compiled>>();

	beforeAll(() => {
		for (const [program, files] of Object.entries(PROGRAMS))
			for (const family of compileProgram(files, { sse41: false }))
				compiled.push({ program, family, read: disassembleCode(family.object) });
		for (const sse41 of [false, true])
			roundingBuilds.set(
				sse41,
				compileProgram(PROGRAMS["Math calls"]!, { sse41 }).map((family) => ({
					program: "Math calls",
					family,
					read: disassembleCode(family.object),
				})),
			);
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
			const calls = entry.read.instructions.filter(
				(instruction) => instruction.mnemonic === "call",
			);
			for (const call of calls) {
				const field = nextOffset(entry.read, call) - 4;
				const relocation = relocations.find((candidate) => candidate.offset === field);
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
			if (plt.length !== calls.length)
				problems.push(
					`${entry.family.symbol}: ${plt.length} PLT32 relocations for ${calls.length} calls`,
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

	test("a call that may capture a stack trace first names its row of the position table in the frame record", () => {
		const problems: Array<string> = [];
		let named = 0;
		for (const entry of compiled) {
			const { rows } = positionTable(entry.family.object);
			const relocations = relocationsOf(entry, ".text");
			// Calls run in emission order from the store that names their position. A guarded
			// call names it before it branches to an out-of-line call for a miss.
			let position: number | undefined;
			const branched = new Map<number, number>();
			for (const instruction of entry.read.instructions) {
				position = branched.get(instruction.offset) ?? position;
				if (instruction.mnemonic.startsWith("j") && position !== undefined)
					branched.set(instruction.target!, position);
				if (
					instruction.mnemonic === "mov" &&
					instruction.operands[0] === "dword ptr [rbp - 0x4]"
				) {
					position = Number(instruction.operands[1]);
					continue;
				}
				if (instruction.mnemonic !== "call") continue;
				const field = nextOffset(entry.read, instruction) - 4;
				const symbol = relocations.find(
					(relocation) => relocation.offset === field,
				)?.symbol;
				if (symbol !== undefined && !TRACELESS_HELPERS.has(symbol)) {
					if (position === undefined || !(position >= 0 && position <= rows))
						problems.push(
							`${entry.family.symbol}+${instruction.offset.toString(16)}: ${position}`,
						);
					else if (position > 0) named++;
				}
				position = undefined;
			}
		}
		expect(problems).toEqual([]);
		expect(named).toBeGreaterThan(0);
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

	test("Math rounding uses SSE4.1 roundsd only when the target has it", () => {
		const uses = (sse41: boolean) =>
			roundingBuilds
				.get(sse41)!
				.some((entry) =>
					entry.read.instructions.some(
						(instruction) => instruction.mnemonic === "roundsd",
					),
				);
		expect(uses(false)).toBe(false);
		expect(uses(true)).toBe(true);
	});
});

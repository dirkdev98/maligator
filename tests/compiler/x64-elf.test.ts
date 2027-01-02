import { readFileSync } from "node:fs";
import * as path from "node:path";
import { beforeAll, describe, expect, test } from "vitest";
import {
	DEFINITION_HEADER_SIZE,
	DefinitionField,
	ELF_DEFINITION_SECTION,
	HELPERS,
	KEEP_DOUBLE,
	KEEP_GENERAL,
	keptEntry,
	SHARED_CODE,
	SITE_SYMBOL,
	TYPED_ARRAY_INLINE_KIND_OFFSET,
	TYPED_ARRAY_LENGTH_OFFSET,
} from "../../src/compiler/abi.ts";
import { emitFamily } from "../../src/compiler/compile.ts";
import type { EmittedFamily } from "../../src/compiler/compile.ts";
import { X64_DIRECT_ENTRY } from "../../src/compiler/direct-entry.ts";
import {
	ELF_PATH_SECTION,
	ELF_PATH_SYMBOL,
	readElf,
	RelocationType,
	SectionFlag,
	writeElfObject,
} from "../../src/compiler/elf.ts";
import { familyInputs, programScope, solveProgram } from "../../src/compiler/facts.ts";
import { resolveSpecifier } from "../../src/compiler/graph.ts";
import { encodePositions } from "../../src/compiler/positions.ts";
import { HELPER_SYMBOLS } from "../../src/compiler/runtime-operations.ts";
import {
	Assembler,
	Cc,
	decode,
	INT3,
	RAX,
	RBP,
	RBX,
	RCX,
	RDI,
	RSP,
	R11,
	R12,
	R13,
	R14,
} from "../../src/compiler/x64/assembler.ts";
import { verifyX64Object } from "../../src/compiler/x64/verify.ts";
import { positionsOf } from "./exit-walk.ts";
import { analyzeProgram, repositoryRoot } from "./program.ts";
import { disassemble, objdump } from "./x64-disassembler.ts";
import type { Disassembly, Instruction } from "./x64-disassembler.ts";
import { CALLEE_SAVED, emptyComparisons, walkPaths } from "./x64-walk.ts";

/** ELF names C symbols without Mach-O's leading underscore. */
const elfName = (machO: string) => machO.replace(/^_/, "");
const HELPER_NAMES = new Set([...HELPER_SYMBOLS].map(elfName));
const SITES = elfName(SITE_SYMBOL);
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
	"accesses that follow one another on an object": {
		"main.js": `const find = (list) => {
  for (let i = 2147483645; ; i++) { const item = list[i - 2147483645]; if (item.stop) return item.y }
}
const cut = (o) => [o.x, o.concat("c"), o.y, o.at(0), o.length].join()
const count = (list, other) => {
  let out = 0
  for (const o of list) {
    const a = o.x, b = o.y, c = o.z, d = o.w, e = o.w1, f = o.w2, g = o.w3, h = o.w4, i = o.w5, m = other(o)
    if (a === m.x && m.y) out += m.y
    if (b === m.x || m.z === c) out++
    if (d !== m.x && m.y === e) out += 3
    if (h == m.x && m.z) out += 7
    if (i < m.x || m.w1) out += 9
    if (typeof m.x === "string" && m.y) out += m.y.length
    other(o)
    out += [a, b, c, d, e, f, g, h, i].filter((value) => value === undefined).length
  }
  return out
}
class Point { constructor(x, y) { this.x = x; this.y = y; this.sum = this.x + this.y; this.x = [this.sum] } }
const points = [new Point(1, 2), new Point("a", "b"), { y: 1, x: 2, stop: 1 }]
console.log(find(points), cut("ab"), cut([3]), count(points, (o) => o), points[0].x)`,
	},
	"methods of collections, called at once and after other code": {
		"main.js": `let between = (value) => value
function ask(on, key, other) {
  if (!on.has(key)) on.set(key, on.size)
  const found = on.get(between(other))
  on.set(between(key), other)
  return [found, on.get(key), on.has(between(other)), on.delete(key), on.delete(between(other))]
}
function* gather(on, key) { on.add(key); on.add(between(key)); return on.has(yield on) }
const set = new Set()
const gathering = gather(set, 1)
gathering.next()
console.log(ask(new Map(), "a", "b"), gathering.next(1).value, set.size)`,
	},
	"a unit of either of two strings": {
		"main.js": `const unitsOfEither = (first, second) => {
  let units = ""
  for (let i = 0; i < first.length; i++) {
    const unit = (i & 1 ? first : second)[i]
    if (unit !== "x") units += unit
  }
  return units
}
console.log(unitsOfEither("axbx", "xaxb"))`,
	},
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
		"main.js": `class Box { measure(by) { try { return parseInt(this.size * by) } catch { return 0 } } }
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
	"arguments read by a computed index": {
		"main.js": `function sum() {
	let total = 0
	for (let i = 0; i < arguments.length; i++) total += arguments[i]
	return total
}
console.log(sum(1, 2, Number(process.argv[2])))
`,
	},
	"reads that share the code of a miss": {
		"main.js": `function sum(o) { return o.a + o.b + o.c + o.d + o.e + o.f }
console.log(sum({ a: 1, b: 2, c: 3, d: 4, e: 5, f: Number(process.argv[2]) }))
`,
	},
	"doubles that live across a helper call in a loop": {
		"main.js": `function f(n) {
	let a = 0.5, b = 1.5, c = 2.5, d = 3.5, e = 4.5
	for (let i = 0; i < n; i++) {
		const p = 2 ** (i & 3)
		a += 1; b += 1; c += 1; d += 1; e += p
	}
	return a + b * 2 + c * 4 + d * 8 + e * 16
}
console.log(f(Number(process.argv[2])))
`,
	},
	"a frame past the unchecked stack margin": {
		"main.js": `function table(k) { const values = [${Array.from({ length: 12_000 }, (_, index) => index).join(",")}]; return values[k % 7] }
function deep(x) { return deep(x + 1) + table(x) }
try { deep(0) } catch (e) { console.log(e.constructor.name) }
`,
	},
};

const ALLOCATIONS = ["linear-scan", "spill-only"] as const;

interface Compiled {
	readonly program: string;
	readonly allocation: (typeof ALLOCATIONS)[number];
	readonly family: EmittedFamily;
	readonly read: Disassembly;
}

function compileProgram(
	files: Record<string, string>,
	allocation: Compiled["allocation"],
) {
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
				{ arch: "x86-64", allocation },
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

/** What every path does, with those on which a callee throws. */
const pathsOf = ({ read, family }: Compiled) =>
	walkPaths(
		read,
		new Map(
			[...positionsOf(family.object)].flatMap(([offset, { handler }]) =>
				handler === undefined ? [] : [[offset, handler]],
			),
		),
	);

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

/**
 * What the loops of `read` ask of a typed array on every round: its length, and the kind
 * of its elements. Leaves out the code behind a failed proof, whose word is negative.
 */
function repeatedViewChecks(read: Disassembly): Array<string> {
	const { instructions } = read;
	const indexOf = new Map(instructions.map(({ offset }, index) => [offset, index]));
	const successors = instructions.map(({ mnemonic, target }, index) => {
		if (mnemonic === "ret") return [];
		if (mnemonic === "jmp") return [indexOf.get(target!)!];
		const isTaken = mnemonic.startsWith("j") && mnemonic !== "js";
		return isTaken ? [index + 1, indexOf.get(target!)!] : [index + 1];
	});
	const isRepeated = (start: number) => {
		const seen = new Set<number>();
		const pending = [...successors[start]!];
		while (pending.length > 0) {
			const index = pending.pop()!;
			if (index === start) return true;
			if (seen.has(index) || index >= instructions.length) continue;
			seen.add(index);
			pending.push(...successors[index]!);
		}
		return false;
	};
	const field = (width: string, offset: number) =>
		new RegExp(`^${width} ptr \\[r(?!sp|bp)\\w+ \\+ 0x${offset.toString(16)}\\]$`);
	const checks = [
		["length", field("dword", TYPED_ARRAY_LENGTH_OFFSET)],
		["kind", field("byte", TYPED_ARRAY_INLINE_KIND_OFFSET)],
	] as const;
	return checks.flatMap(([name, pattern]) =>
		instructions.some(
			({ operands }, index) =>
				operands.some((operand) => pattern.test(operand)) && isRepeated(index),
		)
			? [name]
			: [],
	);
}

const nextOffset = (read: Disassembly, instruction: Instruction) => {
	const index = read.instructions.indexOf(instruction);
	return read.instructions[index + 1]?.offset ?? read.sections.get(".text")!.size;
};

describe.skipIf(!objdump)("x86-64 ELF objects", () => {
	const compiled: Array<Compiled> = [];

	beforeAll(() => {
		for (const [program, files] of Object.entries(PROGRAMS))
			for (const allocation of ALLOCATIONS)
				for (const family of compileProgram(files, allocation))
					compiled.push({
						program,
						allocation,
						family,
						read: disassembleCode(family.object),
					});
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
				if (call.mnemonic !== "call" || call.target === undefined) continue;
				const field = nextOffset(entry.read, call) - 4;
				const relocation = relocations.find((candidate) => candidate.offset === field);
				// What several places of a function share, it calls itself.
				if (relocation === undefined && starts.has(call.target)) continue;
				symbolCalls++;
				const direct =
					relocation?.addend === X64_DIRECT_ENTRY - 4
						? compiled.find(
								({ program, allocation, family }) =>
									program === entry.program &&
									allocation === entry.allocation &&
									family.symbol === relocation.symbol,
							)
						: undefined;
				const prologue = direct?.read.instructions.find(
					({ offset }) => offset === X64_DIRECT_ENTRY,
				);
				if (
					relocation?.type !== "R_X86_64_PLT32" ||
					(relocation.addend !== -4 &&
						!(prologue?.mnemonic === "push" && prologue.operands[0] === "rbp")) ||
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

	test("a method with one candidate is called directly, once a comparison finds its entry", () => {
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
		const dispatched = ["R_X86_64_PC32", elfName(SHARED_CODE.dispatch)];
		// The call comes first, for a site that remembers the outcome of the comparison.
		const [first, ...others] = found.filter(([, symbol]) => symbol === measure);
		expect(first).toEqual(["R_X86_64_PLT32", measure]);
		expect(new Set(others.map(([type]) => type))).toEqual(new Set(["R_X86_64_PC32"]));
		expect(found).toContainEqual(dispatched);
		// With a second class the call compares both before another function gets its turn.
		const either = references("a method called on either of two classes", "report");
		expect(either).toContainEqual(dispatched);
		const compared = either.filter(
			([type, symbol]) => type === "R_X86_64_PC32" && symbol!.includes("measure"),
		);
		expect(new Set(compared.map(([, symbol]) => symbol)).size).toBe(2);
	});

	test("each RIP-relative operand has a PC32 relocation of the appropriate kind", () => {
		const problems: Array<string> = [];
		for (const entry of compiled) {
			const addressed = new Set(
				[...familySymbols(entry.program)].flatMap((symbol) => [symbol, `${symbol}$def`]),
			);
			const relocations = relocationsOf(entry, ".text");
			for (const relocation of relocations.filter(
				(candidate) => candidate.type === "R_X86_64_PC32",
			)) {
				const instruction = instructionAt(entry.read, relocation.offset);
				const stateRead =
					relocation.symbol.endsWith("$def") &&
					(relocation.addend === DefinitionField.state - 4 ||
						relocation.addend === DefinitionField.cells - 4);
				if (
					instruction?.mnemonic !== (stateRead ? "movsxd" : "lea") ||
					!instruction.operands[1]?.endsWith("[rip]") ||
					nextOffset(entry.read, instruction) - 4 !== relocation.offset ||
					!(
						relocation.symbol === SITES ||
						relocation.symbol === "mal_poc_vacant_object" ||
						relocation.symbol === elfName(SHARED_CODE.dispatch) ||
						addressed.has(relocation.symbol)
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

	test("the ELF definition row carries relative references to copied positions' functions", () => {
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
			const [own, , ...others] = relocationsOf(entry, DEFINITION_SECTION);
			expect(own).toEqual({ offset: 0, type: "R_X86_64_64", symbol, addend: 0 });
			for (const pointer of others) {
				const numbers = pointer.offset === DefinitionField.numbers;
				if (!numbers) copied++;
				expect(pointer).toMatchObject({
					type: numbers ? "R_X86_64_64" : "R_X86_64_PC64",
					addend: 0,
				});
				expect(pointer.symbol).toMatch(/\$def$/);
			}
		}
		expect(copied).toBeGreaterThan(0);
	});

	test("a definition row reaches a mergeable source path through a relative relocation", () => {
		const image = readElf(compiled[0]!.family.object);
		const strings = image.sections.find(({ name }) => name === ELF_PATH_SECTION)!;
		const row = image.sections.find(({ name }) => name === DEFINITION_SECTION)!;
		expect(strings.flags).toBe(
			SectionFlag.alloc | SectionFlag.merge | SectionFlag.strings,
		);
		const path = image
			.relocations(row.index)
			.find(({ offset }) => offset === DefinitionField.file);
		expect(path).toMatchObject({
			type: RelocationType.pc32,
			addend: 0,
			symbol: { section: strings.index, value: 0 },
		});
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
				else if (row.name !== ELF_PATH_SYMBOL)
					expect([symbol, `${symbol}$def`]).toContain(row.name);
			for (const row of symbols.filter((candidate) => candidate.section === "*UND*"))
				expect(row.name.startsWith("_")).toBe(false);
		}
	});

	test.each([
		["general", /\b(?:rbx|r1[245])\b/],
		["double", /\bxmm(?:[5-9]|1[01])\b/],
	])(
		"linear scan gives values %s registers, which a spill-only build never names",
		(_, name) => {
			const using = (allocation: Compiled["allocation"]) =>
				compiled.filter(
					(entry) =>
						entry.allocation === allocation &&
						entry.read.instructions.some(({ operands }) => name.test(operands.join())),
				).length;
			expect(using("linear-scan")).toBeGreaterThan(0);
			expect(using("spill-only")).toBe(0);
		},
	);

	test("every call runs with RSP 16-byte aligned on every path", () => {
		const misaligned = compiled.flatMap((entry) =>
			pathsOf(entry)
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
			const { returns } = pathsOf(entry);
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

	test("no path reads a register a call may have changed, the caller's callee-saved registers or a frame word it did not store", () => {
		expect(
			compiled.flatMap((entry) =>
				pathsOf(entry).undefinedReads.map(
					(problem) =>
						`${entry.program} (${entry.allocation}) ${entry.family.symbol}+${problem}`,
				),
			),
		).toEqual([]);
	});

	test.each([
		["neither below a proven limit", "i < n; i++", []],
		["its length where no comparison bounds the index", "i !== n; i++", ["length"]],
		[
			"both where the view changes in the loop",
			"i < n; i++, view = other",
			["length", "kind"],
		],
	])("a loop over a typed array checks %s", (_, rest, checks) => {
		const files = {
			// The call keeps the loop from getting a version for an Array, whose code
			// without guesses reads an element as any other. Nothing is known of what a list
			// holds, so the typed array of the other caller is only likely.
			"main.js": `export function sum(view, other, n, seen) {
  let total = 0
  for (let i = 0; ${rest}) { total += view[i]; seen(i) }
  return total
}
for (const list of [[1]]) console.log(sum(list, list, 1, () => {}))
console.log(sum(new Float64Array(8), new Float64Array(8), 8, () => {}))
`,
		};
		for (const allocation of ALLOCATIONS) {
			const family = compileProgram(files, allocation).find(({ symbol }) =>
				symbol.endsWith("$sum"),
			)!;
			const read = disassembleCode(family.object);
			// Code that leaves every element to the runtime has no checks either.
			const loadsDouble = ({ mnemonic, operands: [to, from] }: Instruction) =>
				mnemonic === "movsd" && to!.startsWith("xmm") && from!.includes("8*r");
			expect(read.instructions.some(loadsDouble), allocation).toBe(true);
			expect(repeatedViewChecks(read), allocation).toEqual(checks);
		}
	});

	test("the pack's bodies keep apart what they compare", () => {
		expect(emptyComparisons()).toEqual([]);
	});

	test("the position table starts at a multiple of eight bytes after trap padding", () => {
		for (const { family, read } of compiled) {
			const { start } = positionTable(family.object);
			const last = read.instructions.at(-1)!;
			const end = last.offset + decode(family.text, last.offset).length;
			expect(start).toBe(Math.ceil(end / 8) * 8);
			expect([...family.text.subarray(end, start)]).toEqual(
				Array<number>(start - end).fill(INT3),
			);
		}
	});

	test("places of one function share the code of a miss, which it calls itself", () => {
		const sharing = compiled.filter(
			({ program, family }) =>
				program === "reads that share the code of a miss" && family.name === "sum",
		);
		expect(sharing.map(({ allocation }) => allocation)).toEqual([...ALLOCATIONS]);
		for (const entry of sharing) {
			const { read } = entry;
			const helpers = [0, KEEP_GENERAL, KEEP_DOUBLE].map((mask) =>
				elfName(keptEntry(HELPERS.getNamed, mask)!),
			);
			const namedReads = relocationsOf(entry, ".text").filter(
				({ symbol, type }) => helpers.includes(symbol) && type === "R_X86_64_PLT32",
			);
			const shared = pathsOf(entry).bodies.find((start) => {
				const end = read.instructions.find(
					({ mnemonic, offset }) => offset >= start && mnemonic === "ret",
				)?.offset;
				return (
					end !== undefined &&
					namedReads.some(({ offset }) => start <= offset && offset < end)
				);
			});
			expect(shared).toBeDefined();
			expect(
				read.instructions.filter(
					({ mnemonic, target }) => mnemonic === "call" && target === shared,
				).length,
			).toBeGreaterThanOrEqual(2);
		}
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
	preFrame: () => {},
	frame: (asm) => asm.aluImm("sub", 64, RSP, 64),
	saveReceiver: (asm) => asm.storeAt(64, RSP, 16, RBX),
	saveValue: (asm) => asm.storeAt(64, RSP, 24, R12),
	receiver: (asm) => asm.mov(64, RBX, RDI),
	call: (asm) => asm.call("callee"),
	address: (asm) => asm.leaSymbol(RCX, SITES, 0),
	callShared: (asm, to) => asm.callLocal(to("shared")),
	branch: (asm, to) => asm.jmp(to("incoming")),
	incoming: (asm) => asm.loadAt(64, RAX, RBP, 16),
	value: (asm) => asm.mov(64, R12, RAX),
	read: (asm) => asm.loadAt(64, RAX, RSP, 32),
	write: (asm) => asm.storeAt(64, RSP, 32, RAX),
	register: (asm) => asm.mov(64, RAX, RCX),
	restoreReceiver: (asm) => asm.loadAt(64, RBX, RSP, 16),
	restoreValue: (asm) => asm.loadAt(64, R12, RSP, 24),
	leave: (asm) => asm.leave(),
	ret: (asm) => asm.ret(),
	shared: (asm) => asm.loadAt(64, RAX, RSP, 40),
	link: (asm) => asm.push(RBP),
	setSharedFrame: (asm) => asm.mov(64, RBP, RSP),
	callFromShared: (asm) => asm.call("callee"),
	unlink: (asm) => asm.leave(),
	test: (asm) => asm.aluImm("cmp", 32, RAX, 1),
	keep: (asm, to) => asm.jcc(Cc.ne, to("sharedReturn")),
	drop: (asm) => asm.aluImm("add", 64, RSP, 8),
	out: (asm, to) => asm.jmp(to("restoreReceiver")),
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
	for (const step of Object.keys(FUNCTION) as Array<FunctionStep>) {
		asm.bind(labels.get(step)!);
		(other[step] ?? FUNCTION[step])(asm, (name) => labels.get(name)!);
	}
	const { code, relocations } = asm.finish();
	const at = Object.fromEntries(
		[...labels].map(([step, label]) => [step, asm.labelOffset(label)]),
	) as Record<FunctionStep, number>;
	const codeSize = Math.ceil(code.length / 8) * 8;
	const positionsFor = (entry: number) =>
		encodePositions(
			{ rows: Int32Array.of(0, 40), names: [] },
			{
				returns: [{ offset: at.address, entry, constructs: false, handler: at.value }],
				unit: 1,
			},
		);
	const positions = positionsFor(1);
	const text = new Uint8Array(codeSize + positions.length);
	text.set(code);
	text.fill(0xcc, code.length, codeSize);
	text.set(positions, codeSize);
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
	const file = new TextEncoder().encode("weather.js\0");
	const { bytes, textOffset, dataOffset } = writeElfObject({
		text: { bytes: text, relocations },
		data: {
			name: expected.definition.section,
			bytes: row,
			relocations: [
				{ kind: "abs64", offset: 0, symbol: expected.symbol, addend: 0 },
				{
					kind: "pc32",
					offset: DefinitionField.file,
					symbol: ELF_PATH_SYMBOL,
					addend: 0,
				},
			],
		},
		sites: { bytes: new Uint8Array(expected.sites), relocations: [] },
		strings: { bytes: file, relocations: [] },
		symbols: [
			{ name: expected.symbol, section: "text", offset: 0, size: codeSize },
			{ name: expected.definition.symbol, section: "data", offset: 0, size: row.length },
			{ name: SITES, section: "sites", offset: 0, size: expected.sites, local: true },
			{
				name: ELF_PATH_SYMBOL,
				section: "strings",
				offset: 0,
				size: file.length,
				local: true,
			},
		],
	});
	const view = new DataView(bytes.buffer);
	const image = readElf(bytes);
	const sectionIndex = (name: string) =>
		image.sections.find((section) => section.name === name)!.index;
	const sectionHeader = (name: string) =>
		Number(view.getBigUint64(40, true)) + sectionIndex(name) * 64;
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
		sectionIndex,
		sectionOffset,
		symbolIndex,
		symbolRow,
		writeCode,
		writePositionEntry: (entry: number) =>
			bytes.set(positionsFor(entry), textOffset + codeSize),
	};
}

type VerifierFixture = ReturnType<typeof verifierFixture>;

test("a jump in a loop, with its comparison, ends before the 32-byte block that it starts in", () => {
	for (let before = 0; before < 32; before++) {
		const asm = new Assembler();
		const [loop, body, out] = [asm.label(), asm.label(), asm.label()];
		for (let at = 0; at < before; at++) asm.cdq();
		asm.keepsJumpsWhole = true;
		asm.bind(loop);
		asm.alu("cmp", 64, RCX, RAX);
		asm.jcc(Cc.b, body);
		asm.jmp(out);
		asm.bind(body);
		asm.call("callee");
		asm.aluImm("add", 32, RCX, 1);
		asm.jcc(Cc.o, out);
		asm.alu("cmp", 32, RAX, RCX);
		asm.jcc(Cc.ne, loop);
		asm.keepsJumpsWhole = false;
		asm.bind(out);
		asm.ret();

		const { code, relocations } = asm.finish();
		const starts = [loop, body, out].map((label) => asm.labelOffset(label));
		const targets: Array<number> = [];
		const displacements: Array<number> = [];
		let compared = -1;
		for (let at = 0; at < code.length;) {
			const { length, target, displacementAt, opcode } = decode(code, at);
			const isJump = target >= 0 && opcode !== 0xe8;
			if (isJump) {
				targets.push(target);
				const from = compared >= 0 ? compared : at;
				expect(Math.floor((at + length) / 32)).toBe(Math.floor(from / 32));
			} else if (displacementAt >= 0) displacements.push(displacementAt);
			compared = opcode === 0x39 ? at : -1;
			at += length;
		}
		expect(targets).toEqual([starts[1], starts[2], starts[2], starts[0]]);
		expect(relocations.map(({ offset }) => offset)).toEqual(displacements);
	}
});

test("the x64 verifier accepts a complete family with frame, symbols and relocations", () => {
	const { bytes, expected } = verifierFixture();
	expect(() => verifyX64Object(bytes, expected)).not.toThrow();
});

test("the state relocation names a signed 32-bit read from the definition row", () => {
	const fixture = verifierFixture({
		address: (asm) => asm.loadSymbolSigned32(R11, "definition", DefinitionField.state),
	});
	const { bytes, expected, writeCode, at } = fixture;
	expect(() => verifyX64Object(bytes, expected)).not.toThrow();
	writeCode(at.address, 0x44);
	expect(() => verifyX64Object(bytes, expected)).toThrow(/not a signed 32-bit load/);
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
			view.setInt32(dataOffset + DefinitionField.positions, codeSize + 16, true),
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
		({ view, sectionHeader, sectionIndex }) =>
			view.setUint32(sectionHeader(".rela.text") + 44, sectionIndex(".data"), true),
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
		({ view, symbolIndex, symbolRow, sectionHeader, expected }) => {
			expected.references.add(SITES);
			view.setUint32(sectionHeader(".symtab") + 44, symbolIndex(SITES), true);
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
		({ view, textOffset, codeSize }) => view.setUint8(textOffset + codeSize + 5, 0),
		"position row 0 is 0:0",
	],
	[
		"requires a call before each place that a trace can meet",
		({ view, textOffset, codeSize, at }) =>
			view.setUint8(textOffset + codeSize + 3, at.callShared),
		"no call returns to",
	],
	[
		"requires an instruction where a callee returns to with an exception",
		({ view, textOffset, codeSize, at }) =>
			view.setUint8(textOffset + codeSize + 1, 0x40 | ((2 * (at.value + 1)) & 0x3f)),
		"splits an instruction",
	],
	[
		"rejects a position that the table doesn't have",
		({ writePositionEntry }) => writePositionEntry(2),
		"has entry 2 of 1",
	],
	[
		"rejects bytes after the source positions",
		({ view, textOffset, codeSize }) => view.setUint8(textOffset + codeSize + 9, 1),
		"a position table of 12 bytes ends at 9",
	],
	[
		"rejects padding before the last instructions",
		({ writeCode, at }) => writeCode(at.out, 0xcc),
		"is not a run of int3",
	],
	[
		"rejects undecodable bytes",
		({ writeCode, at }) => writeCode(at.register, 0x06),
		"unknown opcode 6",
	],
	[
		"rejects a truncated short jump",
		({ writeCode, at, codeSize }) => {
			for (let offset = at.sharedReturn; offset < codeSize - 1; offset++)
				writeCode(offset, 0xc3);
			writeCode(codeSize - 1, 0xeb);
		},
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
		"rejects a short branch before the function",
		({ writeCode, at }) => writeCode(at.branch + 1, -(at.branch + 2) - 1),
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

test("the x64 verifier rejects a call of another function's definition row", () => {
	const { bytes, expected } = verifierFixture();
	const referencedRows = new Set(["callee"]);
	expect(() => verifyX64Object(bytes, { ...expected, referencedRows })).toThrow(
		"call into data",
	);
});

test("the x64 verifier rejects a path that calls before entering the frame", () => {
	const { bytes, expected } = verifierFixture({
		preFrame: (asm, to) => {
			asm.jcc(Cc.ae, to("frame"));
			asm.call("callee");
		},
	});
	expect(() => verifyX64Object(bytes, expected)).toThrow("loses incoming arguments");
});

test("the x64 verifier accepts the returning overflow path before a large frame", () => {
	const page = 4096;
	const pages = 17;
	const { bytes, expected } = verifierFixture(
		{
			preFrame: (asm, to) => {
				asm.leaAt(RAX, RSP, -page * pages);
				asm.cmpLoadAt(64, RAX, RDI, 0);
				asm.jcc(Cc.ae, to("frame"));
				asm.call(elfName(HELPERS.stackOverflow));
				asm.leave();
				asm.ret();
			},
			frame: (asm) => {
				for (let index = 0; index < pages; index++) {
					asm.aluImm("sub", 64, RSP, page);
					asm.storeImmAt(64, RSP, 0, 0);
				}
			},
		},
		page * pages,
	);
	expect(() => verifyX64Object(bytes, expected)).not.toThrow();
});

test("the x64 verifier rejects a path that changes an argument before entering the frame", () => {
	const { bytes, expected } = verifierFixture({
		preFrame: (asm, to) => {
			asm.jcc(Cc.ae, to("frame"));
			asm.mov(64, RCX, RAX);
		},
	});
	expect(() => verifyX64Object(bytes, expected)).toThrow("loses incoming arguments");
});

test("the x64 verifier rejects a shared body that passes an argument on the stack", () => {
	const { bytes, expected } = verifierFixture({
		shared: (asm) => {
			asm.loadAt(64, RAX, RSP, 40);
			asm.storeAt(64, RSP, -24, RAX);
		},
	});
	expect(() => verifyX64Object(bytes, expected)).toThrow("RSP-relative access");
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
	[
		"a register saved among the arguments of a call",
		{ saveValue: (asm) => asm.storeAt(64, RSP, 0, R12) },
		"callee-saved register 12 written",
	],
	[
		"a register written before it is saved",
		{ saveValue: and("saveValue", nothing), saveReceiver: writeValue },
		"callee-saved register 12 written",
	],
	[
		"a register written that is not saved",
		{ value: (asm) => asm.mov(64, R14, RAX) },
		"callee-saved register 14 written",
	],
	[
		"a register combined with a word of memory that is not saved",
		{ value: (asm) => asm.aluLoadAt("and", 64, R14, R13, 80) },
		"callee-saved register 14 written",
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
	[
		"a register restored from another place",
		{ restoreValue: (asm) => asm.loadAt(64, R12, RSP, 32) },
		"more than restore registers",
	],
	[
		"a call in an epilogue",
		{ restoreReceiver: and("restoreReceiver", (asm) => asm.call("callee")) },
		"more than restore registers",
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
		{ register: (asm) => asm.mov(64, R13, RCX) },
		"r13 written",
	],
	[
		"another value in the frame pointer",
		{ register: (asm) => asm.mov(64, RBP, RCX) },
		"rbp written",
	],
	[
		"an access to the return address",
		{ incoming: (asm) => asm.loadAt(64, RAX, RBP, 8) },
		"outside the arguments",
	],
	[
		"an access past the arguments on the stack",
		{ incoming: (asm) => asm.loadAt(64, RAX, RBP, 24) },
		"outside the arguments",
	],
	[
		"half an argument on the stack",
		{ incoming: (asm) => asm.loadAt(32, RAX, RBP, 24) },
		"outside the arguments",
	],
	[
		"an access across two arguments on the stack",
		{ incoming: (asm) => asm.loadAt(64, RAX, RBP, 20) },
		"outside the arguments",
	],
	[
		"an address from the frame pointer",
		{ incoming: (asm) => asm.leaAt(RAX, RBP, 16) },
		"outside the arguments",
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
		"a branch that skips a register restore",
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
		{ branch: (asm, to) => asm.jmp(to("shared")) },
		"to another part of the function",
	],
	[
		"a branch out of a shared body that keeps its return address",
		{ test: (asm, to) => asm.jcc(Cc.ne, to("restoreReceiver")) },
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
		{ sharedReturn: (asm, to) => asm.jmp(to("shared")) },
		"does not return",
	],
	[
		"a shared body that calls with a misaligned stack",
		{ link: nothing, setSharedFrame: nothing, unlink: nothing },
		"RSP misaligned",
	],
	[
		"a shared body that moves the stack for something else",
		{ test: (asm) => asm.aluImm("sub", 64, RSP, 24) },
		"moves RSP by 24",
	],
	[
		"a shared body that saves the frame pointer without a frame of its own",
		{ setSharedFrame: nothing },
		"does not link its frame",
	],
	[
		"a shared body that does more in its own frame than a call",
		{ callFromShared: and("read", FUNCTION.callFromShared) },
		"for something else than a call",
	],
	[
		"a shared body that stays in its own frame",
		{ unlink: nothing },
		"frame stays linked",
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
	["an epilogue in a shared body", { test: FUNCTION.leave }, "inside a shared body"],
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

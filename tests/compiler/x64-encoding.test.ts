import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { ElfTables, writeElfObject } from "../../src/compiler/elf.ts";
import {
	ALU,
	Assembler,
	Cc,
	decode,
	R9,
	R12,
	R13,
	R14,
	R15,
	RAX,
	RBP,
	RBX,
	RCX,
	RDI,
	RDX,
	RIP,
	RSI,
	RSP,
	SHIFT,
	SSE,
	UNARY,
} from "../../src/compiler/x64/assembler.ts";
import type {
	AluOp,
	Condition,
	Memory,
	ShiftOp,
	SseOp,
	UnaryOp,
} from "../../src/compiler/x64/assembler.ts";
import { X64Machine, roles } from "../../src/compiler/x64/machine.ts";
import { disassemble, objdump } from "./x64-disassembler.ts";

const R64 = ["rax", "rcx", "rdx", "rbx", "rsp", "rbp", "rsi", "rdi"];
const R32 = ["eax", "ecx", "edx", "ebx", "esp", "ebp", "esi", "edi"];
const R8 = ["al", "cl", "dl", "bl", "spl", "bpl", "sil", "dil"];
const name = (register: number, width: 8 | 32 | 64) =>
	register < 8
		? { 8: R8, 32: R32, 64: R64 }[width][register]!
		: `r${register}${{ 8: "b", 32: "d", 64: "" }[width]}`;
const xmm = (register: number) => `xmm${register}`;
const REGISTERS = Array.from({ length: 16 }, (_, register) => register);
const CONDITIONS = Object.entries(Cc) as Array<[string, Condition]>;

/**
 * An immediate as LLVM prints it, which depends on the encoded field: an imm8 and
 * any immediate of a 64-bit operation print signed, a 32-bit operation's imm32
 * prints unsigned.
 */
function immediate(
	value: number | bigint,
	width: 8 | 32 | 64,
	field: 8 | 32 | 64 = width,
): string {
	const number =
		field === 8
			? BigInt.asIntN(8, BigInt(value))
			: width === 32
				? BigInt.asUintN(32, BigInt(value))
				: BigInt.asIntN(64, BigInt(value));
	return number < 0n ? `-0x${(-number).toString(16)}` : `0x${number.toString(16)}`;
}

/** The field `aluImm` encodes a 32- or 64-bit immediate in: imm8 when it fits. */
const aluField = (value: number) => (value >= -0x80 && value <= 0x7f ? 8 : 32);

const SIZE = { 8: "byte", 16: "word", 32: "dword", 64: "qword", 128: "xmmword" } as const;

function address(operand: Memory, size?: keyof typeof SIZE): string {
	let text = R64[operand.base] ?? `r${operand.base}`;
	if (operand.index !== undefined) {
		const index = name(operand.index, 64);
		text += ` + ${(operand.scale ?? 1) === 1 ? "" : `${operand.scale}*`}${index}`;
	}
	if (operand.disp !== 0)
		text +=
			operand.disp < 0
				? ` - 0x${(-operand.disp).toString(16)}`
				: ` + 0x${operand.disp.toString(16)}`;
	return `${size ? `${SIZE[size]} ptr ` : ""}[${text}]`;
}

const memory = (base: number, disp = 0, index?: number, scale?: 1 | 2 | 4 | 8): Memory =>
	index === undefined ? { base, disp } : { base, disp, index, scale };

/** Bases and displacements that take each special ModRM and SIB path. */
const BASES: ReadonlyArray<Memory> = [
	memory(RAX),
	memory(RAX, 8),
	memory(RBX, -8),
	memory(RSP),
	memory(RSP, 0x50),
	memory(RBP),
	memory(RBP, -0x10),
	memory(R12),
	memory(R12, 0x1000),
	memory(R13),
	memory(R13, 0x7f),
	memory(R15, -0x80),
	memory(R15, -0x81),
	memory(RDI, 0x1234_5678),
];
const MEMORY: ReadonlyArray<Memory> = [
	...BASES,
	memory(RBX, 16, RCX, 8),
	memory(R13, 0, R14, 2),
	memory(RSP, -4, RBP, 4),
	memory(RAX, 0, R12, 1),
];

interface Case {
	readonly emit: (asm: Assembler) => void;
	/** Intel syntax, with branches using the instruction's byte range. */
	readonly text: string | ((start: number, end: number) => string);
}

function cases(): Array<Case> {
	const out: Array<Case> = [];
	const add = (text: Case["text"], emit: Case["emit"]) => out.push({ text, emit });
	const pairs = REGISTERS.flatMap((left) => [
		[left, (left * 5 + 3) % 16],
		[(left * 7 + 1) % 16, left],
	]);

	for (const op of Object.keys(ALU) as Array<AluOp>) {
		for (const width of [32, 64] as const)
			for (const [dst, src] of pairs)
				add(`${op} ${name(dst!, width)}, ${name(src!, width)}`, (asm) =>
					asm.alu(op, width, dst!, src!),
				);
		for (const value of [1, -1, 0x7f, -0x80, 0x80, 0x1000, -(2 ** 31), 2 ** 31 - 1])
			for (const width of [32, 64] as const)
				for (const operand of [RAX, RSP, R12, memory(RBX, 8)])
					add(
						`${op} ${typeof operand === "number" ? name(operand, width) : address(operand, width)}, ${immediate(value, width, aluField(value))}`,
						(asm) =>
							typeof operand === "number"
								? asm.aluImm(op, width, operand, value)
								: asm.aluImmAt(op, width, operand.base, operand.disp, value),
					);
		for (const operand of [RAX, RSI, R9, memory(RBX)])
			add(
				`${op} ${typeof operand === "number" ? name(operand, 8) : address(operand, 8)}, 0x1`,
				(asm) =>
					typeof operand === "number"
						? asm.aluImm(op, 8, operand, 1)
						: asm.aluImmAt(op, 8, operand.base, operand.disp, 1),
			);
	}

	for (const width of [8, 32, 64] as const)
		for (const operand of MEMORY)
			add(`mov ${address(operand, width)}, ${name(RDI, width)}`, (asm) =>
				asm.storeAt(width, operand.base, operand.disp, RDI, operand.index, operand.scale),
			);
	for (const width of [32, 64] as const) {
		for (const [dst, src] of pairs)
			add(`mov ${name(dst!, width)}, ${name(src!, width)}`, (asm) =>
				asm.mov(width, dst!, src!),
			);
		for (const operand of BASES) {
			add(`mov ${address(operand, width)}, ${immediate(-2, width)}`, (asm) =>
				asm.storeImmAt(width, operand.base, operand.disp, -2),
			);
			for (const op of Object.keys(ALU) as Array<AluOp>)
				add(`${op} ${name(R13, width)}, ${address(operand, width)}`, (asm) =>
					asm.aluLoadAt(op, width, R13, operand.base, operand.disp),
				);
		}
	}
	for (const width of [32, 64] as const)
		for (const operand of MEMORY)
			add(`mov ${name(R14, width)}, ${address(operand, width)}`, (asm) =>
				asm.loadAt(width, R14, operand.base, operand.disp, operand.index, operand.scale),
			);

	const constants: Array<[bigint, (register: number) => string]> = [
		[0n, (register) => `mov ${name(register, 32)}, 0x0`],
		[0xffff_ffffn, (register) => `mov ${name(register, 32)}, 0xffffffff`],
		[-1n, (register) => `mov ${name(register, 64)}, -0x1`],
		[-(2n ** 31n), (register) => `mov ${name(register, 64)}, -0x80000000`],
		[0x1_0000_0000n, (register) => `movabs ${name(register, 64)}, 0x100000000`],
		[
			0x7ff8_0000_0000_0000n,
			(register) => `movabs ${name(register, 64)}, 0x7ff8000000000000`,
		],
		[
			0xfff9_0000_0000_0003n,
			(register) => `movabs ${name(register, 64)}, -0x6fffffffffffd`,
		],
	];
	for (const register of REGISTERS) {
		for (const [value, text] of constants)
			add(text(register), (asm) => asm.movImm(register, value));
		add(`push ${name(register, 64)}`, (asm) => asm.push(register));
		for (const [condition, code] of CONDITIONS) {
			add(`set${condition} ${name(register, 8)}`, (asm) => asm.setcc(code, register));
			add(`cmov${condition} ${name(register, 64)}, ${name(15 - register, 64)}`, (asm) =>
				asm.cmov(code, 64, register, 15 - register),
			);
		}
	}
	for (const operand of MEMORY) {
		add(`lea r10, ${address(operand)}`, (asm) =>
			asm.leaAt(10, operand.base, operand.disp, operand.index, operand.scale),
		);
	}

	for (const [dst, src] of pairs)
		for (const width of [8, 32, 64] as const)
			add(`test ${name(dst!, width)}, ${name(src!, width)}`, (asm) =>
				asm.test(width, dst!, src!),
			);
	for (const register of REGISTERS) {
		add(`test ${name(register, 32)}, 0x10000`, (asm) => asm.testImm(register, 0x10000));
		add(`imul ${name(register, 32)}, ${name(15 - register, 32)}`, (asm) =>
			asm.imul(32, register, 15 - register),
		);
		add(`tzcnt ${name(register, 64)}, ${name(15 - register, 64)}`, (asm) =>
			asm.tzcnt(64, register, 15 - register),
		);
		add(`bsr ${name(register, 64)}, ${name(15 - register, 64)}`, (asm) =>
			asm.bsr(64, register, 15 - register),
		);
		for (const width of [32, 64] as const)
			for (const value of [-3, 0x7fff_fff1]) {
				const operands = `${name(register, width)}, ${name(15 - register, width)}`;
				add(`imul ${operands}, ${immediate(value, width, aluField(value))}`, (asm) =>
					asm.imulImm(width, register, 15 - register, value),
				);
			}
		for (const op of Object.keys(UNARY) as Array<UnaryOp>)
			for (const width of [32, 64] as const)
				add(`${op} ${name(register, width)}`, (asm) => asm.unary(op, width, register));
		for (const width of [32, 64] as const)
			add(`bswap ${name(register, width)}`, (asm) => asm.bswap(width, register));
		for (const op of Object.keys(SHIFT) as Array<ShiftOp>) {
			add(`${op} ${name(register, 64)}, 0x30`, (asm) => asm.shift(op, 64, register, 48));
			add(`${op} ${name(register, 32)}, cl`, (asm) => asm.shiftCl(op, 32, register));
		}
		add(`shrd ${name(register, 32)}, ${name(15 - register, 32)}, 0x1f`, (asm) =>
			asm.shrd(register, 15 - register, 31),
		);
		add(`bt ${name(register, 64)}, 0x3f`, (asm) => asm.bt(register, 63));
	}
	for (const op of Object.keys(SSE) as Array<SseOp>) {
		const packed =
			op === "movapd" ||
			op === "andpd" ||
			op === "orpd" ||
			op === "xorpd" ||
			op === "xorps" ||
			op === "pcmpeqd";
		const memoryWidth = packed ? 128 : op === "cvtss2sd" ? 32 : 64;
		for (const register of REGISTERS)
			add(`${op} ${xmm(register)}, ${xmm((register * 5 + 3) % 16)}`, (asm) =>
				asm.sse(op, register, (register * 5 + 3) % 16),
			);
		for (const operand of MEMORY)
			add(`${op} xmm9, ${address(operand, memoryWidth)}`, (asm) =>
				asm.sseAt(op, 9, operand.base, operand.disp, operand.index, operand.scale),
			);
	}
	for (const register of REGISTERS) {
		const other = (register * 7 + 1) % 16;
		add(`movsxd ${name(register, 64)}, ${name(other, 32)}`, (asm) =>
			asm.movsxd(register, other),
		);
		add(`mov ${name(register, 32)}, 0xffffffff`, (asm) => asm.movImm32(register, -1));
		add(`psllq ${xmm(register)}, 0x3f`, (asm) => asm.packedShift64("left", register, 63));
		add(`psrlq ${xmm(register)}, 0x1`, (asm) => asm.packedShift64("right", register, 1));
		add(`movq ${xmm(register)}, ${name(other, 64)}`, (asm) =>
			asm.movqToXmm(register, other),
		);
		add(`movq ${name(other, 64)}, ${xmm(register)}`, (asm) =>
			asm.movqFromXmm(other, register),
		);
		add(`cvtsi2sd ${xmm(register)}, ${name(other, 32)}`, (asm) =>
			asm.cvtsi2sd(register, 32, other),
		);
		add(`cvtsi2sd ${xmm(register)}, ${name(other, 64)}`, (asm) =>
			asm.cvtsi2sd(register, 64, other),
		);
		add(`cvttsd2si ${name(other, 32)}, ${xmm(register)}`, (asm) =>
			asm.cvttsd2si(32, other, register),
		);
		add(`cvttsd2si ${name(other, 64)}, ${xmm(register)}`, (asm) =>
			asm.cvttsd2si(64, other, register),
		);
	}
	for (const operand of BASES)
		add(`movsd ${address(operand, 64)}, xmm12`, (asm) =>
			asm.storeFloatAt(8, operand.base, operand.disp, 12),
		);

	for (const bytes of [1, 2] as const) {
		const operand = memory(R13, -17, R12, bytes);
		for (const signed of [false, true])
			add(
				`mov${signed ? "sx" : "zx"} r9d, ${address(operand, bytes === 1 ? 8 : 16)}`,
				(asm) => asm.loadNarrowAt(bytes, signed, R9, R13, -17, R12),
			);
	}
	add("mov word ptr [rbp + 2*r12 - 0x10], r14w", (asm) =>
		asm.storeAt(16, RBP, -16, R14, R12, 2),
	);
	add("movss dword ptr [r13 + 4*r12], xmm12", (asm) =>
		asm.storeFloatAt(4, R13, 0, 12, R12),
	);
	add("cvtss2sd xmm12, dword ptr [r13 + 4*r12]", (asm) =>
		asm.sseAt("cvtss2sd", 12, R13, 0, R12, 4),
	);
	for (const [mnemonic, emit] of [
		["cdq", (asm: Assembler) => asm.cdq()],
		["cqo", (asm: Assembler) => asm.cqo()],
		["leave", (asm: Assembler) => asm.leave()],
		["ret", (asm: Assembler) => asm.ret()],
	] as const)
		add(mnemonic, emit);

	// Branches: backward to the first instruction, and forward past themselves.
	for (const [condition, code] of CONDITIONS) {
		add(`j${condition} 0x0`, (asm) => asm.jcc(code, 0));
		add(
			(_, end) => `j${condition} 0x${end.toString(16)}`,
			(asm) => {
				const next = asm.label();
				asm.jcc(code, next);
				asm.bind(next);
			},
		);
	}
	add("jmp 0x0", (asm) => asm.jmp(0));
	add("call 0x0", (asm) => asm.callLocal(0));
	add(
		(offset) => `call 0x${(offset + 5).toString(16)}`,
		(asm) => asm.call("helper"),
	);
	add("lea rdx, [rip]", (asm) => asm.leaSymbol(2, "table", 16));
	return out;
}

function assembled() {
	const asm = new Assembler();
	asm.bind(asm.label());
	const all = cases();
	const labels = all.map((entry) => {
		const label = asm.label();
		asm.bind(label);
		entry.emit(asm);
		return label;
	});
	const { code, relocations } = asm.finish();
	const starts = labels.map((label) => asm.labelOffset(label));
	const texts = all.map((entry, index) =>
		typeof entry.text === "string"
			? entry.text
			: entry.text(starts[index]!, starts[index + 1] ?? code.length),
	);
	return { code, relocations, starts, texts };
}

test("the verifier's decoder splits code at the instructions the assembler emitted", () => {
	const { code, starts } = assembled();
	const decoded: Array<number> = [];
	for (let at = 0; at < code.length; at += decode(code, at).length) decoded.push(at);
	expect(decoded).toEqual(starts);
});

test("jmp and jcc match Clang's x86 assembler at the signed-byte boundaries", () => {
	const asm = new Assembler();
	const source = [".text"];
	const branches: Array<{ start: number; target: number; length: number }> = [];
	for (const mnemonic of ["jmp", "jne"] as const) {
		for (const distance of [-129, -128, 127, 128]) {
			const start = asm.label();
			const target = asm.label();
			const name = `.L${mnemonic}_${distance + 129}`;
			const fill = distance < 0 ? -distance - 2 : distance;
			const emitFill = () => {
				source.push(`.fill ${fill}, 1, 0xc3`);
				for (let i = 0; i < fill; i++) asm.ret();
			};
			const bindTarget = () => {
				source.push(`${name}:`);
				asm.bind(target);
			};
			if (distance < 0) {
				bindTarget();
				emitFill();
			}
			asm.bind(start);
			source.push(`${mnemonic} ${name}`);
			if (mnemonic === "jmp") asm.jmp(target);
			else asm.jcc(Cc.ne, target);
			if (distance >= 0) {
				emitFill();
				bindTarget();
			}
			const length =
				distance === -128 || distance === 127 ? 2 : mnemonic === "jmp" ? 5 : 6;
			branches.push({ start, target, length });
		}
	}
	asm.ret();
	source.push("ret");
	const { code } = asm.finish();

	const directory = mkdtempSync(join(tmpdir(), "mal-x64-encoding-"));
	try {
		const output = join(directory, "branches.o");
		execFileSync(
			"clang",
			["--target=x86_64-unknown-linux-gnu", "-c", "-x", "assembler", "-", "-o", output],
			{
				input: `${source.join("\n")}\n`,
			},
		);
		const image = new ElfTables(readFileSync(output));
		const section = image.sections.find(({ name }) => name === ".text")!;
		expect(code).toEqual(new Uint8Array(image.content(section)));
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
	for (const { start, target, length } of branches) {
		expect(decode(code, asm.labelOffset(start))).toMatchObject({
			length,
			target: asm.labelOffset(target),
		});
	}
});

test("shortening one jump brings an earlier jump into signed-byte range", () => {
	const asm = new Assembler();
	const target = asm.label();
	asm.jmp(target);
	asm.jcc(Cc.ne, target);
	for (let i = 0; i < 125; i++) asm.ret();
	asm.bind(target);
	asm.ret();
	const { code } = asm.finish();
	expect(decode(code, 0)).toMatchObject({ length: 2, target: 129 });
	expect(decode(code, 2)).toMatchObject({ length: 2, target: 129 });
});

test.each<[string, (asm: Assembler) => void, string]>([
	["a register outside the register file", (asm) => asm.mov(64, RAX, 16), "register 16"],
	["an unencodable memory base", (asm) => asm.loadAt(64, RAX, 17), "register 17"],
	["rsp as a SIB index", (asm) => asm.storeAt(64, RBP, 0, RAX, RSP), "RSP as an index"],
	[
		"a RIP-relative operand with an index",
		(asm) => asm.loadAt(64, RAX, RIP, 0, RCX),
		"RIP-relative operand with an index",
	],
	[
		"a displacement beyond signed imm32",
		(asm) => asm.loadAt(64, RAX, RBP, 2 ** 31),
		"displacement",
	],
	[
		"an ALU immediate beyond signed imm32",
		(asm) => asm.aluImmAt("add", 64, RBP, 0, 2 ** 31),
		"immediate",
	],
	["a byte immediate beyond imm8", (asm) => asm.aluImm("or", 8, RAX, 256), "imm8"],
])("the assembler rejects %s", (_operand, emit, error) => {
	expect(() => emit(new Assembler())).toThrow(error);
});

/** Normalize LLVM's spacing and radix while preserving register and operand widths. */
function normalized(text: string): string {
	return text
		.toLowerCase()
		.replace(/\b(?:0x[0-9a-f]+|[0-9]+)\b/g, (value) => BigInt(value).toString())
		.replace(/\s+/g, " ")
		.replace(/\s*([+,*-]|\[|\])\s*/g, "$1");
}

test.skipIf(!objdump)(
	"every assembler form disassembles to the instruction it encodes",
	() => {
		const { code, relocations, starts, texts } = assembled();
		const { bytes } = writeElfObject({
			text: { bytes: code, relocations },
			symbols: [{ name: "forms", section: "text", offset: 0, size: code.length }],
		});
		const read = disassemble(bytes).instructions;
		const actual = new Map(
			read.map((instruction) => [
				instruction.offset,
				`${instruction.mnemonic} ${instruction.operands.join(", ")}`.trim(),
			]),
		);
		const mismatches = texts.flatMap((text, index) => {
			const got = actual.get(starts[index]!);
			return got !== undefined && normalized(got) === normalized(text)
				? []
				: [`${starts[index]!.toString(16)}: want ${text}, got ${got}`];
		});
		expect(mismatches).toEqual([]);
		expect(read.map((instruction) => instruction.offset)).toEqual(starts);
	},
);

test("an allocated RDI result is valid where the RDI scratch is unreserved", () => {
	const machine = new X64Machine();
	machine.reserveWordScratch(false);
	machine.constant64(RDI, 1n);
	expect(() => machine.finish()).not.toThrow();
});

test("refuses the word scratch where RDI can hold a live value", () => {
	const machine = new X64Machine();
	machine.reserveWordScratch(false);
	expect(() => machine.constant64(roles.WORD, 1n)).toThrow("may be the home of a value");
});

describe("a word of the frame that a register gave it", () => {
	const SLOT = 64;
	/** The register that a read of the slot takes the word from after `between`, if any. */
	const heldAfter = (between: (asm: Assembler) => void, from: number = R12) => {
		const asm = new Assembler();
		asm.storeAt(64, RSP, SLOT, from);
		between(asm);
		const at = asm.offset;
		asm.loadAt(64, R13, RSP, SLOT);
		const { memory, reg } = decode(asm.finish().code, at);
		return memory === undefined ? reg : undefined;
	};

	test.each<[string, (asm: Assembler) => void]>([
		["nothing", () => {}],
		["a store to the slot behind it", (asm) => asm.storeAt(64, RSP, SLOT + 8, RAX)],
		["a store to the frame record", (asm) => asm.storeAt(32, RBP, -8, RAX)],
		["a change of another register", (asm) => asm.aluImm("add", 64, RAX, 1)],
		["a comparison of the register", (asm) => asm.alu("cmp", 64, R12, RAX)],
	])("is read from R12 after %s", (_, between) => {
		expect(heldAfter(between)).toBe(R12);
	});

	test("is read from the register that was stored there last", () => {
		expect(heldAfter((asm) => asm.storeAt(64, RSP, SLOT, RAX))).toBe(RAX);
	});

	test.each<[string, (asm: Assembler) => void]>([
		["mov r, r", (asm) => asm.mov(64, R12, RAX)],
		["mov r, imm32", (asm) => asm.movImm(R12, 1n)],
		["mov r, imm64", (asm) => asm.movImm(R12, 1n << 40n)],
		["mov r, signed imm32", (asm) => asm.movImm(R12, 0xffff_ffff_ffff_fff0n)],
		["mov r, m", (asm) => asm.loadAt(64, R12, RAX, 0)],
		["mov r32, slot", (asm) => asm.loadAt(32, R12, RSP, SLOT)],
		["movzx r, m8", (asm) => asm.loadNarrowAt(1, false, R12, RAX, 0)],
		["movzx r, m16", (asm) => asm.loadNarrowAt(2, false, R12, RAX, 0)],
		["movsx r, m8", (asm) => asm.loadNarrowAt(1, true, R12, RAX, 0)],
		["movsx r, m16", (asm) => asm.loadNarrowAt(2, true, R12, RAX, 0)],
		["movsxd r, r", (asm) => asm.movsxd(R12, RAX)],
		["lea r, m", (asm) => asm.leaAt(R12, RAX, 8)],
		["lea r, symbol", (asm) => asm.leaSymbol(R12, "_data", 0)],
		["add r, r", (asm) => asm.alu("add", 64, R12, RAX)],
		["and r, m", (asm) => asm.aluLoadAt("and", 64, R12, RAX, 0)],
		["add r, imm8", (asm) => asm.aluImm("add", 64, R12, 1)],
		["add r, imm32", (asm) => asm.aluImm("add", 64, R12, 1000)],
		["add r8, imm8", (asm) => asm.aluImm("add", 8, R12, 1)],
		["neg r", (asm) => asm.unary("neg", 64, R12)],
		["shl r, imm", (asm) => asm.shift("shl", 64, R12, 3)],
		["shl r, cl", (asm) => asm.shiftCl("shl", 64, R12)],
		["bswap r", (asm) => asm.bswap(64, R12)],
		["tzcnt r, r", (asm) => asm.tzcnt(64, R12, RAX)],
		["bsr r, r", (asm) => asm.bsr(64, R12, RAX)],
		["imul r, r", (asm) => asm.imul(64, R12, RAX)],
		["imul r, r, imm8", (asm) => asm.imulImm(64, R12, RAX, 3)],
		["imul r, r, imm32", (asm) => asm.imulImm(64, R12, RAX, 1000)],
		["setcc r", (asm) => asm.setcc(Cc.e, R12)],
		["cmov r, r", (asm) => asm.cmov(Cc.e, 64, R12, RAX)],
		["movq r, xmm", (asm) => asm.movqFromXmm(R12, 0)],
		["cvttsd2si r, xmm", (asm) => asm.cvttsd2si(64, R12, 0)],
	])("is read from the frame after `%s` into the register", (_, between) => {
		expect(heldAfter(between)).toBeUndefined();
	});

	test.each<[string, (asm: Assembler) => void]>([
		["a wide multiplication", (asm) => asm.unary("imul", 64, RAX)],
		["cdq", (asm) => asm.cdq()],
		["cqo", (asm) => asm.cqo()],
	])("is read from the frame after %s, which changes RDX unnamed", (_, between) => {
		expect(heldAfter(between, RDX)).toBeUndefined();
	});

	test.each<[string, (asm: Assembler) => void]>([
		["a store to half of the slot", (asm) => asm.storeAt(32, RSP, SLOT + 4, RAX)],
		["a constant stored in the slot", (asm) => asm.storeImmAt(64, RSP, SLOT, 1)],
		["arithmetic in the slot", (asm) => asm.aluImmAt("add", 64, RSP, SLOT, 1)],
		["a double stored in the slot", (asm) => asm.storeFloatAt(8, RSP, SLOT, 0)],
		["a store through an address", (asm) => asm.storeAt(8, RAX, 0, RCX)],
		["a call", (asm) => asm.call("_callee")],
		["a call of an address", (asm) => asm.callRegister(RAX)],
		["a label, which other code goes to", (asm) => asm.bind(asm.label())],
		["a push", (asm) => asm.push(RAX)],
		["a moved stack pointer", (asm) => asm.aluImm("sub", 64, RSP, 16)],
		["another stack pointer", (asm) => asm.mov(64, RSP, RAX)],
		["a stack pointer from an address", (asm) => asm.leaAt(RSP, RBP, -8)],
		["the end of the frame", (asm) => asm.leave()],
	])("is read from the frame after %s", (_, between) => {
		expect(heldAfter(between)).toBeUndefined();
	});
});

describe("the upper half of a register", () => {
	/** Whether R12 is known to have none after `before`. */
	const isNarrow = (before: (asm: Assembler) => void) => {
		const asm = new Assembler();
		before(asm);
		return asm.isNarrow(R12);
	};
	const zeroed = (asm: Assembler) => asm.mov(32, R12, RAX);

	test.each<[string, (asm: Assembler) => void]>([
		["mov r32, r32", zeroed],
		["mov r, imm32", (asm) => asm.movImm(R12, 1n)],
		["mov r32, m32", (asm) => asm.loadAt(32, R12, RAX, 0)],
		["mov r32, slot", (asm) => asm.loadAt(32, R12, RSP, 64)],
		["movzx r32, m8", (asm) => asm.loadNarrowAt(1, false, R12, RAX, 0)],
		["add r32, r32", (asm) => asm.alu("add", 32, R12, RAX)],
		["and r32, m32", (asm) => asm.aluLoadAt("and", 32, R12, RAX, 0)],
		["sub r32, imm", (asm) => asm.aluImm("sub", 32, R12, 1)],
		["neg r32", (asm) => asm.unary("neg", 32, R12)],
		["shr r32, imm", (asm) => asm.shift("shr", 32, R12, 3)],
		["shrd r32, r32, imm", (asm) => asm.shrd(R12, RAX, 3)],
		["imul r32, r32", (asm) => asm.imul(32, R12, RAX)],
	])("is zero after `%s`", (_, before) => {
		expect(isNarrow(before)).toBe(true);
	});

	test.each<[string, (asm: Assembler) => void]>([
		["a comparison", (asm) => asm.alu("cmp", 64, R12, RAX)],
		["a store", (asm) => asm.storeAt(64, RAX, 0, R12)],
		["a change of another register", (asm) => asm.alu("add", 64, RAX, R12)],
		["a jump away", (asm) => asm.jcc(Cc.e, asm.label())],
	])("stays zero after %s", (_, between) => {
		expect(
			isNarrow((asm) => {
				zeroed(asm);
				between(asm);
			}),
		).toBe(true);
	});

	test("is unknown at the start", () => {
		expect(isNarrow(() => {})).toBe(false);
	});

	test("goes along with a whole move", () => {
		expect(
			isNarrow((asm) => {
				asm.mov(32, R13, RAX);
				asm.mov(64, R12, R13);
			}),
		).toBe(true);
	});

	test.each<[string, (asm: Assembler) => void]>([
		["a whole move", (asm) => asm.mov(64, R12, RAX)],
		["a whole load", (asm) => asm.loadAt(64, R12, RAX, 0)],
		["movsxd", (asm) => asm.movsxd(R12, RAX)],
		["lea", (asm) => asm.leaAt(R12, RAX, 8)],
		["whole arithmetic", (asm) => asm.alu("add", 64, R12, R12)],
		["whole arithmetic with a constant", (asm) => asm.aluImm("sub", 64, R12, 1)],
		["a whole shift", (asm) => asm.shift("shl", 64, R12, 3)],
		["a negative constant", (asm) => asm.movImm(R12, 0xffff_ffff_ffff_ffffn)],
		["a call", (asm) => asm.call("_callee")],
		["a label, which other code goes to", (asm) => asm.bind(asm.label())],
	])("is unknown after %s", (_, between) => {
		expect(
			isNarrow((asm) => {
				zeroed(asm);
				between(asm);
			}),
		).toBe(false);
	});

	// These write part of the register, or nothing at all for some operands.
	test.each<[string, (asm: Assembler) => void]>([
		["setcc r8", (asm) => asm.setcc(Cc.e, R12)],
		["add r8, imm8", (asm) => asm.aluImm("add", 8, R12, 1)],
		["shl r32, cl", (asm) => asm.shiftCl("shl", 32, R12)],
		["tzcnt r32, r32", (asm) => asm.tzcnt(32, R12, RAX)],
		["bsr r32, r32", (asm) => asm.bsr(32, R12, RAX)],
	])("is what it was after `%s`", (_, operation) => {
		expect(isNarrow(operation)).toBe(false);
		expect(
			isNarrow((asm) => {
				zeroed(asm);
				operation(asm);
			}),
		).toBe(true);
	});

	test.each([
		[32, R12],
		[64, roles.TAG],
	] as const)(
		"decides after a move of %i bits which index an access takes",
		(width, index) => {
			const machine = new X64Machine();
			if (width === 32) machine.move32(R12, RAX);
			else machine.move64(R12, RAX);
			machine.loadIndexed64(RAX, RCX, R12);
			const { code } = machine.finish();
			// Behind the first move, the wide one has another that clears the half.
			const second = decode(code, 3);
			const access = width === 32 ? second : decode(code, 6);
			expect(access.memory?.index).toBe(index);
		},
	);
});

import { expect, test } from "vitest";
import {
	ALU,
	Assembler,
	BIT,
	Cc,
	decode,
	memory,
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
	RIP,
	RSI,
	RSP,
	Rounding,
	SHIFT,
	SSE,
	UNARY,
} from "../../src/compiler/x64/assembler.ts";
import type {
	AluOp,
	BitOp,
	Condition,
	Memory,
	ShiftOp,
	SseOp,
	UnaryOp,
} from "../../src/compiler/x64/assembler.ts";
import { writeElfObject } from "../../src/compiler/x64/elf.ts";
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

/** Bases and displacements that take each special ModRM and SIB path. */
const MEMORY: ReadonlyArray<Memory> = [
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
	memory(RBX, 16, RCX, 8),
	memory(R13, 0, R14, 2),
	memory(RSP, -4, RBP, 4),
	memory(RAX, 0, R12, 1),
];

interface Case {
	readonly emit: (asm: Assembler) => void;
	/** Intel syntax as LLVM prints it; a function of the instruction's offset for branches. */
	readonly text: string | ((offset: number) => string);
}

function cases(): Array<Case> {
	const out: Array<Case> = [];
	const add = (text: Case["text"], emit: Case["emit"]) => out.push({ text, emit });
	const pairs = REGISTERS.flatMap((left) => [
		[left, (left * 5 + 3) % 16],
		[(left * 7 + 1) % 16, left],
	]);

	for (const op of Object.keys(ALU) as Array<AluOp>) {
		for (const width of [8, 32, 64] as const) {
			for (const [dst, src] of pairs)
				add(`${op} ${name(dst!, width)}, ${name(src!, width)}`, (asm) =>
					asm.alu(op, width, dst!, src!),
				);
			for (const operand of MEMORY)
				add(`${op} ${address(operand, width)}, ${name(RCX, width)}`, (asm) =>
					asm.alu(op, width, operand, RCX),
				);
		}
		for (const width of [32, 64] as const)
			for (const operand of MEMORY)
				add(`${op} ${name(R13, width)}, ${address(operand, width)}`, (asm) =>
					asm.aluLoadAt(
						op,
						width,
						R13,
						operand.base,
						operand.disp,
						operand.index,
						operand.scale,
					),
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
				(asm) => asm.aluImm(op, 8, operand, 1),
			);
	}

	for (const width of [8, 32, 64] as const) {
		for (const [dst, src] of pairs)
			add(`mov ${name(dst!, width)}, ${name(src!, width)}`, (asm) =>
				asm.mov(width, dst!, src!),
			);
		for (const operand of MEMORY)
			add(`mov ${address(operand, width)}, ${name(RDI, width)}`, (asm) =>
				asm.storeAt(width, operand.base, operand.disp, RDI, operand.index, operand.scale),
			);
		for (const operand of MEMORY)
			add(
				`mov ${address(operand, width)}, ${immediate(width === 8 ? 0xff : -2, width)}`,
				(asm) =>
					asm.storeImmAt(
						width,
						operand.base,
						operand.disp,
						width === 8 ? 0xff : -2,
						operand.index,
						operand.scale,
					),
			);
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
		add(`movabs ${name(register, 64)}, 0x1`, (asm) => asm.movabs(register, 1n));
		add(`push ${name(register, 64)}`, (asm) => asm.push(register));
		add(`pop ${name(register, 64)}`, (asm) => asm.pop(register));
		add(`movzx ${name(register, 32)}, ${name(15 - register, 8)}`, (asm) =>
			asm.movzxByte(register, 15 - register),
		);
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
		add(`movzx eax, ${address(operand, 8)}`, (asm) => asm.movzxByte(RAX, operand));
		add(`cmovl ecx, ${address(operand, 32)}`, (asm) => asm.cmov(Cc.l, 32, RCX, operand));
		add(`imul r11, ${address(operand, 64)}`, (asm) => asm.imul(64, 11, operand));
		add(`test ${address(operand, 8)}, 0x1`, (asm) =>
			asm.testImmAt(8, operand.base, operand.disp, 1, operand.index, operand.scale),
		);
		add(`test ${address(operand, 64)}, r8`, (asm) => asm.test(64, operand, 8));
	}

	for (const [dst, src] of pairs)
		for (const width of [8, 32, 64] as const)
			add(`test ${name(dst!, width)}, ${name(src!, width)}`, (asm) =>
				asm.test(width, dst!, src!),
			);
	for (const register of REGISTERS) {
		add(`test ${name(register, 8)}, ${immediate(0x80, 8)}`, (asm) =>
			asm.testImm(8, register, 0x80),
		);
		add(`test ${name(register, 32)}, 0x10000`, (asm) =>
			asm.testImm(32, register, 0x10000),
		);
		add(`test ${name(register, 64)}, -0x1`, (asm) => asm.testImm(64, register, -1));
		add(`imul ${name(register, 32)}, ${name(15 - register, 32)}`, (asm) =>
			asm.imul(32, register, 15 - register),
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
		for (const op of Object.keys(SHIFT) as Array<ShiftOp>) {
			add(`${op} ${name(register, 64)}, 0x30`, (asm) => asm.shift(op, 64, register, 48));
			add(`${op} ${name(register, 32)}, cl`, (asm) => asm.shiftCl(op, 32, register));
		}
		for (const op of Object.keys(BIT) as Array<BitOp>)
			add(`${op} ${name(register, 64)}, 0x3f`, (asm) => asm.bit(op, register, 63));
	}
	for (const op of Object.keys(UNARY) as Array<UnaryOp>)
		add(`${op} ${address(memory(RSP, 8), 64)}`, (asm) =>
			asm.unary(op, 64, memory(RSP, 8)),
		);
	for (const op of Object.keys(SHIFT) as Array<ShiftOp>)
		add(`${op} ${address(memory(R13), 32)}, 0x1`, (asm) =>
			asm.shift(op, 32, memory(R13), 1),
		);
	for (const op of Object.keys(BIT) as Array<BitOp>)
		add(`${op} ${address(memory(R12, 8), 64)}, 0x3`, (asm) =>
			asm.bit(op, memory(R12, 8), 3),
		);

	for (const op of Object.keys(SSE) as Array<SseOp>) {
		const packed =
			op === "movapd" ||
			op === "andpd" ||
			op === "orpd" ||
			op === "xorpd" ||
			op === "pcmpeqd";
		const memoryWidth = packed ? 128 : op === "cvtss2sd" ? 32 : 64;
		for (const register of REGISTERS)
			add(`${op} ${xmm(register)}, ${xmm((register * 5 + 3) % 16)}`, (asm) =>
				asm.sse(op, register, (register * 5 + 3) % 16),
			);
		for (const operand of MEMORY)
			add(`${op} xmm9, ${address(operand, memoryWidth)}`, (asm) =>
				asm.sse(op, 9, operand),
			);
	}
	for (const register of REGISTERS) {
		const other = (register * 7 + 1) % 16;
		add(`movsxd ${name(register, 64)}, ${name(other, 32)}`, (asm) =>
			asm.movsxd(register, other),
		);
		add(`xchg ${name(other, 32)}, ${name(register, 32)}`, (asm) =>
			asm.xchg32(register, other),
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
		for (const mode of Object.values(Rounding))
			add(`roundsd ${xmm(register)}, ${xmm(other)}, ${immediate(mode, 8)}`, (asm) =>
				asm.roundsd(register, other, mode),
			);
	}
	for (const operand of MEMORY) {
		add(`movsd ${address(operand, 64)}, xmm12`, (asm) => asm.movsdStore(operand, 12));
		add(`cvtsi2sd xmm2, ${address(operand, 32)}`, (asm) => asm.cvtsi2sd(2, 32, operand));
	}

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
		["ud2", (asm: Assembler) => asm.ud2()],
	] as const)
		add(mnemonic, emit);

	// Branches: backward to the first instruction, and forward past themselves.
	for (const [condition, code] of CONDITIONS) {
		add(`j${condition} 0x0`, (asm) => asm.jcc(code, 0));
		add(
			(offset) => `j${condition} 0x${(offset + 6).toString(16)}`,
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
	const starts: Array<number> = [];
	const all = cases();
	for (const entry of all) {
		starts.push(asm.offset);
		entry.emit(asm);
	}
	const { code, relocations } = asm.finish();
	const texts = all.map((entry, index) =>
		typeof entry.text === "string" ? entry.text : entry.text(starts[index]!),
	);
	return { code, relocations, starts, texts };
}

test("the verifier's decoder splits code at the instructions the assembler emitted", () => {
	const { code, starts } = assembled();
	const decoded: Array<number> = [];
	for (let at = 0; at < code.length; at += decode(code, at).length) decoded.push(at);
	expect(decoded).toEqual(starts);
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
	["a byte store immediate beyond imm8", (asm) => asm.storeImmAt(8, RBP, 0, 256), "imm8"],
])("the assembler rejects %s", (_operand, emit, error) => {
	expect(() => emit(new Assembler())).toThrow(error);
});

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
			return got === text
				? []
				: [`${starts[index]!.toString(16)}: want ${text}, got ${got}`];
		});
		expect(mismatches).toEqual([]);
		expect(read.map((instruction) => instruction.offset)).toEqual(starts);
	},
);

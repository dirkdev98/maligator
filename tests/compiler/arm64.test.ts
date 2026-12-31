import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import * as A from "../../src/compiler/arm64/assembler.ts";
import { writeObject } from "../../src/compiler/macho.ts";

const canDisassemble = process.platform === "darwin";
const directory = mkdtempSync(path.join(tmpdir(), "mal-compiler-arm64-"));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

/** Each encoder with the text Apple's disassembler prints for its word. */
const ENCODINGS: ReadonlyArray<readonly [number, string]> = [
	[A.stpPre(A.FP, A.LR, A.SP, -16), "stp x29, x30, [sp, #-0x10]!"],
	[A.movSp(A.FP, A.SP), "mov x29, sp"],
	[A.subImm(A.SP, A.SP, 48), "sub sp, sp, #0x30"],
	[A.subImmHigh(A.SP, A.SP, 2), "sub sp, sp, #0x2, lsl #12"],
	[A.addImm(1, A.SP, 4095), "add x1, sp, #0xfff"],
	[A.addImmHigh(17, A.SP, 1), "add x17, sp, #0x1, lsl #12"],
	[A.str(0, A.SP, 32760), "str x0, [sp, #0x7ff8]"],
	[A.ldr(2, 17, 8), "ldr x2, [x17, #0x8]"],
	[A.addsWImm(3, 4, 7), "adds w3, w4, #0x7"],
	[A.subsWImm(3, 4, 7), "subs w3, w4, #0x7"],
	[A.addsW(5, 6, 7), "adds w5, w6, w7"],
	[A.subsW(5, 6, 7), "subs w5, w6, w7"],
	[A.negsW(8, 9), "negs w8, w9"],
	[A.smull(10, 11, 12), "smull x10, w11, w12"],
	[A.cmpSxtw(10, 10), "cmp x10, w10, sxtw"],
	[A.cmp(1, 2), "cmp x1, x2"],
	[A.cmpW(1, 2), "cmp w1, w2"],
	[A.cmpWImm(3, 5), "cmp w3, #0x5"],
	[A.cmnImm(4, 9), "cmn x4, #0x9"],
	[A.arithmeticExtended("add", 1, 2, 3, true), "add x1, x2, w3, sxtw"],
	[A.arithmeticExtended("sub", 1, 2, 3, false), "sub x1, x2, w3, uxtw"],
	[A.asr(5, 6, 48), "asr x5, x6, #48"],
	[A.lsr(5, 6, 63), "lsr x5, x6, #63"],
	[A.rbit(5, 6), "rbit x5, x6"],
	[A.clz(5, 6), "clz x5, x6"],
	[A.clzW(5, 6), "clz w5, w6"],
	[A.and(1, 2, 3), "and x1, x2, x3"],
	[A.mov(7, 8), "mov x7, x8"],
	[A.movW(7, 8), "mov w7, w8"],
	[A.orrW(1, 2, 3), "orr w1, w2, w3"],
	[A.andW(1, 2, 3), "and w1, w2, w3"],
	[A.eorW(1, 2, 3), "eor w1, w2, w3"],
	[A.mvnW(4, 5), "mvn w4, w5"],
	[A.lslvW(1, 2, 3), "lsl w1, w2, w3"],
	[A.lsrvW(1, 2, 3), "lsr w1, w2, w3"],
	[A.asrvW(1, 2, 3), "asr w1, w2, w3"],
	[A.lslW(1, 2, 1), "lsl w1, w2, #1"],
	[A.lslW(1, 2, 31), "lsl w1, w2, #31"],
	[A.lsrW(1, 2, 13), "lsr w1, w2, #13"],
	[A.asrW(1, 2, 31), "asr w1, w2, #31"],
	[A.extrW(1, 2, 2, 13), "ror w1, w2, #0xd"],
	[A.extrW(1, 2, 3, 13), "extr w1, w2, w3, #0xd"],
	[A.logicalShiftedW("and", 1, 2, 3, "left", 5), "and w1, w2, w3, lsl #5"],
	[A.logicalShiftedW("or", 1, 2, 3, "right", 31), "orr w1, w2, w3, asr #31"],
	[A.logicalShiftedW("xor", 1, 2, 3, "rightUnsigned", 1), "eor w1, w2, w3, lsr #1"],
	[A.ubfxW(1, 2, 3, 8), "ubfx w1, w2, #3, #8"],
	[A.sxthW(1, 2), "sxth w1, w2"],
	[A.rev16W(1, 2), "rev16 w1, w2"],
	[A.revW(1, 2), "rev w1, w2"],
	[A.rev(1, 2), "rev x1, x2"],
	[A.fmovSFromW(1, 2), "fmov s1, w2"],
	[A.fmovWFromS(1, 2), "fmov w1, s2"],
	[A.ucvtfW(1, 2), "ucvtf d1, w2"],
	[A.fjcvtzs(3, 4), "fjcvtzs w3, d4"],
	[A.tstByte(0), "tst w0, #0xff"],
	[A.movz(9, 0xfff9, 3), "mov x9, #-0x7000000000000"],
	[A.movk(9, 0x1234, 1), "movk x9, #0x1234, lsl #16"],
	[A.movnW(4, 0), "mov w4, #-0x1"],
	[A.movzW(4, 0x7fff), "mov w4, #0x7fff"],
	[A.movkWHigh(4, 0x8000), "movk w4, #0x8000, lsl #16"],
	[A.sub(1, 2, 3), "sub x1, x2, x3"],
	[A.sdivW(1, 2, 3), "sdiv w1, w2, w3"],
	[A.msubW(4, 1, 3, 2), "msub w4, w1, w3, w2"],
	[A.mul(1, 2, 3), "mul x1, x2, x3"],
	[A.cset(0, A.Cond.LT), "cset w0, lt"],
	[A.ldpPost(A.FP, A.LR, A.SP, 16), "ldp x29, x30, [sp], #0x10"],
	[A.RET, "ret"],
];

function disassemble(code: Uint8Array, relocations: ReadonlyArray<A.Relocation>) {
	const file = path.join(directory, `probe-${code.length}.o`);
	writeFileSync(
		file,
		writeObject({
			text: { segment: "__TEXT", name: "__text", bytes: code, relocations },
			symbols: [{ name: "_probe", section: "text", offset: 0 }],
			minimumOs: "15.0",
			sdk: "15.0",
		}).bytes,
	);
	const otool = (flag: string) =>
		spawnSync("/usr/bin/xcrun", ["otool", flag, file], { encoding: "utf8" }).stdout;
	return {
		instructions: otool("-tvV")
			.split("\n")
			.filter((line) => /^[0-9a-f]{16}\t/.test(line))
			.map((line) => line.split("\t").slice(1).join(" ")),
		relocations: otool("-rv")
			.split("\n")
			.filter((line) => /^[0-9a-f]{8} /.test(line))
			.map((line) => line.split(/\s+/))
			.map((fields) => `${fields[0]} ${fields[4]} ${fields.at(-1)}`),
	};
}

describe.skipIf(!canDisassemble)("arm64 encoders", () => {
	test("every encoder produces the instruction the system disassembler reads back", () => {
		const assembler = new A.Assembler();
		for (const [word] of ENCODINGS) assembler.emit(word);
		const { code, relocations } = assembler.finish();
		expect(disassemble(code, relocations).instructions).toEqual(
			ENCODINGS.map(([, text]) => text),
		);
	});

	test("label branches land on their bound labels in both directions", () => {
		const assembler = new A.Assembler();
		const top = assembler.label();
		const end = assembler.label();
		assembler.bind(top);
		assembler.emit(A.RET);
		assembler.b(end);
		assembler.bcond(A.Cond.NE, top);
		assembler.cbzW(3, end);
		assembler.cbnzW(3, top);
		assembler.tbz(4, 3, end);
		assembler.tbnz(4, 31, top);
		assembler.bind(end);
		assembler.emit(A.RET);
		const { code, relocations } = assembler.finish();
		expect(disassemble(code, relocations).instructions).toEqual([
			"ret",
			"b 0x1c",
			"b.ne _probe",
			"cbz w3, 0x1c",
			"cbnz w3, _probe",
			"tbz w4, #0x3, 0x1c",
			"tbnz w4, #0x1f, _probe",
			"ret",
		]);
	});

	test("calls and symbol addresses carry the relocations the linker resolves", () => {
		const assembler = new A.Assembler();
		assembler.bl("_mal_poc_binary");
		assembler.address(0, "_other");
		const { code, relocations } = assembler.finish();
		expect(disassemble(code, relocations).relocations.sort()).toEqual([
			"00000000 BR26 _mal_poc_binary",
			"00000004 PAGE21 _other",
			"00000008 PAGOF12 _other",
		]);
	});
});

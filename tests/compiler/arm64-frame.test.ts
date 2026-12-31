import { expect, test } from "vitest";
import {
	Assembler,
	FP,
	ldpPost,
	ldrPost,
	LR,
	movSp,
	RET,
	SP,
	stpPre,
	strPre,
} from "../../src/compiler/arm64/assembler.ts";
import { verifyArm64Text } from "../../src/compiler/verify.ts";

function frame(save: number, restore: number, skipsRestore = false, body?: number) {
	const code = new Assembler();
	const exit = code.label();
	code.emit(stpPre(FP, LR, SP, -16));
	code.emit(movSp(FP, SP));
	code.emit(save);
	if (body !== undefined) code.emit(body);
	if (skipsRestore) code.b(exit);
	code.emit(restore);
	code.bind(exit);
	code.emit(ldpPost(FP, LR, SP, 16));
	code.emit(RET);
	const { code: bytes } = code.finish();
	return () =>
		verifyArm64Text(
			new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength),
			0,
			bytes.length,
			bytes.length,
			0,
			144,
			(message) => {
				throw new Error(message);
			},
		);
}

test("a writeback epilogue restores the same single register the frame saved", () => {
	const save = strPre(19, SP, -144);
	expect(frame(save, ldrPost(19, SP, 144))).not.toThrow();
	expect(frame(save, ldrPost(20, SP, 144))).toThrow(/frame access/);
});

test("a writeback epilogue unwinds as many bytes as its paired save reserved", () => {
	const save = stpPre(19, 20, SP, -144);
	expect(frame(save, ldpPost(19, 20, SP, 144))).not.toThrow();
	expect(frame(save, ldpPost(19, 20, SP, 128))).toThrow(/stack pointer writeback/);
});

test("a branch cannot bypass the restore that unwinds a writeback frame", () => {
	expect(frame(stpPre(19, 20, SP, -144), ldpPost(19, 20, SP, 144), true)).toThrow(
		/changes the frame state/,
	);
});

test("a writeback frame cannot discard its stack space before restoring registers", () => {
	const save = stpPre(19, 20, SP, -144);
	const restore = ldpPost(19, 20, SP, 144);
	expect(frame(save, restore, false, movSp(SP, FP))).toThrow(/SP written/);
});

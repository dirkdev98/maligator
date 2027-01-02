import {
	PlainVm,
	RealmVm,
	STRING_FLAGS_OFFSET,
	STRING_INDIRECT_STORAGE,
	STRING_INLINE_LATIN1,
	STRING_INLINE_STORAGE,
	STRING_KIND_BITS,
	STRING_LATIN1_BIT,
	STRING_LENGTH_OFFSET,
	STRING_PARENT_OFFSET,
	STRING_ROPE_STORAGE,
	STRING_SLICE_START_OFFSET,
	STRING_UNITS_OFFSET,
	Value,
} from "./abi.ts";
import type { General, Label, Machine } from "./machine.ts";
import type { SharedCodeTarget } from "./shared-code.ts";

/**
 * RET = the string of one unit at `key` of the string in `text`, and then it returns. Goes to
 * `unknown` with the operands where they were when either is something else, when the string
 * ends before `key`, and for units that the VM has no string for: those of two bytes, and one
 * that nobody asked for before. Leaves T0, T1 and T2 alone.
 */
export function emitUnitOfText(
	asm: Machine,
	{ roles: { CELL, LOADED, RET, ROW, TAG, VM }, realms }: SharedCodeTarget,
	{ text, key }: Readonly<Record<"text" | "key", General>>,
	unknown: Label,
): void {
	const elsewhere = asm.label();
	const slice = asm.label();
	const found = asm.label();
	asm.takeStringAt(CELL, text, key, unknown);
	asm.loadPair32(LOADED, ROW, CELL, STRING_LENGTH_OFFSET);
	asm.lowBits32(TAG, ROW, STRING_KIND_BITS);
	asm.branch32UnlessBelowAnd(key, LOADED, TAG, STRING_INLINE_LATIN1, asm.near(elsewhere));
	asm.addOffset64(ROW, CELL, STRING_UNITS_OFFSET);
	asm.bind(found);
	asm.loadInteger("u8", LOADED, ROW, key);
	const strings = (realms ? RealmVm : PlainVm).codeUnitStrings;
	asm.constant32(TAG, strings / 8);
	asm.add32(LOADED, LOADED, TAG);
	asm.loadIndexed64(LOADED, VM, LOADED);
	asm.branchZero64(LOADED, true, unknown);
	asm.boxPointer(RET, LOADED, Value.heapLow);
	asm.returnFromShared();

	asm.bind(elsewhere);
	asm.branch32("hs", key, LOADED, unknown);
	asm.branchBit(ROW, STRING_LATIN1_BIT, false, unknown);
	asm.branchTest32(ROW, STRING_INDIRECT_STORAGE, true, asm.near(slice));
	asm.load64(ROW, CELL, STRING_UNITS_OFFSET);
	asm.jump(asm.near(found));

	asm.bind(slice);
	asm.branchTest32(ROW, STRING_ROPE_STORAGE, true, unknown);
	asm.load32(LOADED, CELL, STRING_SLICE_START_OFFSET);
	asm.load64(CELL, CELL, STRING_PARENT_OFFSET);
	asm.load32(ROW, CELL, STRING_FLAGS_OFFSET);
	asm.branchBit(ROW, STRING_LATIN1_BIT, false, unknown);
	asm.lowBits32(ROW, ROW, 3);
	asm.embeddedOrPointer(ROW, CELL, STRING_UNITS_OFFSET, ROW, STRING_INLINE_STORAGE, TAG);
	asm.add64(ROW, ROW, LOADED);
	asm.jump(asm.near(found));
}

/**
 * LOADED = the unit at the index in ARG2 of the string at ARG3, whose flags are in ROW, or -1 for
 * a rope. The string is longer than that. Clobbers both arguments, CELL, ROW, T1 and TAG.
 */
export function textUnit(
	asm: Machine,
	{ roles: { ARGS, CELL, LOADED, ROW, T1 } }: SharedCodeTarget,
): void {
	const [, , index, text] = ARGS;
	const flat = asm.label();
	const wide = asm.label();
	const rope = asm.label();
	const done = asm.label();
	asm.branchTest32(ROW, STRING_INDIRECT_STORAGE, false, asm.near(flat));
	asm.branchTest32(ROW, STRING_ROPE_STORAGE, true, asm.near(rope));
	asm.load32(LOADED, text, STRING_SLICE_START_OFFSET);
	asm.add32(index, index, LOADED);
	asm.load64(text, text, STRING_PARENT_OFFSET);
	asm.load32(ROW, text, STRING_FLAGS_OFFSET);
	asm.bind(flat);
	asm.lowBits32(LOADED, ROW, 3);
	asm.embeddedOrPointer(
		T1,
		text,
		STRING_UNITS_OFFSET,
		LOADED,
		STRING_INLINE_STORAGE,
		CELL,
	);
	asm.branchBit(ROW, STRING_LATIN1_BIT, false, asm.near(wide));
	asm.loadInteger("u8", LOADED, T1, index);
	asm.jump(asm.near(done));
	asm.bind(wide);
	asm.loadInteger("u16", LOADED, T1, index);
	asm.jump(asm.near(done));
	asm.bind(rope);
	asm.constant32(LOADED, -1);
	asm.bind(done);
}

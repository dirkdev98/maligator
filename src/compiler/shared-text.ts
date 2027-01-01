import {
	PlainVm,
	RealmVm,
	STRING_CLASS,
	STRING_FLAGS_OFFSET,
	STRING_INDIRECT_STORAGE,
	STRING_INLINE_STORAGE,
	STRING_LATIN1_BIT,
	STRING_LENGTH_OFFSET,
	STRING_PARENT_OFFSET,
	STRING_ROPE_STORAGE,
	STRING_SLICE_START_OFFSET,
	STRING_STORAGE_SHIFT,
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
	const slice = asm.label();
	const flat = asm.label();
	const loadStorage = () => {
		asm.load64(TAG, CELL, STRING_FLAGS_OFFSET);
		asm.branchBit(TAG, STRING_LATIN1_BIT, false, unknown);
		asm.bits64(ROW, TAG, STRING_STORAGE_SHIFT, 3);
	};
	asm.takeClass(CELL, text, STRING_CLASS, unknown);
	asm.branchInt32(key, false, unknown);
	asm.move32(LOADED, key);
	asm.load32(TAG, CELL, STRING_LENGTH_OFFSET);
	asm.branch32("hs", LOADED, TAG, unknown);
	loadStorage();
	asm.branchTest32(ROW, STRING_INDIRECT_STORAGE, true, asm.near(slice));
	asm.bind(flat);
	asm.embeddedOrPointer(ROW, CELL, STRING_UNITS_OFFSET, ROW, STRING_INLINE_STORAGE, TAG);
	asm.loadInteger("u8", LOADED, ROW, LOADED);
	const strings = (realms ? RealmVm : PlainVm).codeUnitStrings;
	asm.constant32(TAG, strings / 8);
	asm.add32(LOADED, LOADED, TAG);
	asm.loadIndexed64(LOADED, VM, LOADED);
	asm.branchZero64(LOADED, true, unknown);
	asm.boxPointer(RET, LOADED, Value.heapLow);
	asm.returnFromShared();

	asm.bind(slice);
	asm.branchTest32(ROW, STRING_ROPE_STORAGE, true, unknown);
	asm.load32(TAG, CELL, STRING_SLICE_START_OFFSET);
	asm.add32(LOADED, LOADED, TAG);
	asm.load64(CELL, CELL, STRING_PARENT_OFFSET);
	loadStorage();
	asm.jump(flat);
}

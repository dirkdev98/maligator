import {
	ARRAY_CAPACITY_OFFSET,
	ARRAY_DENSE_COUNT_OFFSET,
	ARRAY_ELEMENTS_OFFSET,
	ARRAY_FLAGS_OFFSET,
	ARRAY_LENGTH_OFFSET,
	ARRAY_POINTER_FREE_BIT,
	HEAP_MARK_OFFSET,
	HEAP_OLD,
	Value,
} from "./abi.ts";
import type { General, Machine } from "./machine.ts";
import type { SharedCodeTarget } from "./shared-code.ts";

const POINTER_FREE_BIT =
	8 * (ARRAY_FLAGS_OFFSET - ARRAY_DENSE_COUNT_OFFSET) + ARRAY_POINTER_FREE_BIT;

/**
 * Adds `value` behind the elements of the array in `array`, which only the code that fills it
 * has, and then it returns undefined. Goes on behind this with the operands where they were
 * when the array has no room left, or when the collector has to hear of the store.
 */
export function emitArrayAppend(
	asm: Machine,
	{ leavesReads, roles: { CELL, LOADED, RET, ROW, TAG } }: SharedCodeTarget,
	{ array, value }: Readonly<Record<"array" | "value", General>>,
): void {
	if (leavesReads === true) return;
	const other = asm.label();
	const miss = asm.near(other);
	const plain = asm.label();
	asm.payload(CELL, array);
	asm.load64(LOADED, CELL, ARRAY_DENSE_COUNT_OFFSET);
	// An array that keeps its elements in its table has no room, nor one with a hole at its end.
	asm.load32(TAG, CELL, ARRAY_LENGTH_OFFSET);
	asm.branch32("ne", TAG, LOADED, miss);
	asm.load32(ROW, CELL, ARRAY_CAPACITY_OFFSET);
	asm.branch32("hs", TAG, ROW, miss);
	asm.branch64Constant("lo", value, Value.heapLow, ROW, asm.near(plain));
	asm.and64Constant(LOADED, LOADED, (1n << BigInt(POINTER_FREE_BIT)) - 1n);
	asm.load8(ROW, CELL, HEAP_MARK_OFFSET);
	asm.branchTest32(ROW, HEAP_OLD, true, miss);
	asm.bind(plain);
	asm.load64(ROW, CELL, ARRAY_ELEMENTS_OFFSET);
	asm.storeIndexed64(value, ROW, TAG);
	asm.add64Immediate(LOADED, LOADED, 1);
	// Publish the count with its flags so a collector cannot skip the newly visible reference.
	asm.store64(LOADED, CELL, ARRAY_DENSE_COUNT_OFFSET);
	asm.store32(LOADED, CELL, ARRAY_LENGTH_OFFSET);
	asm.constant64(RET, Value.undefined);
	asm.returnFromShared();
	asm.bind(other);
}

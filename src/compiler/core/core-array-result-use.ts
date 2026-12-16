import { coreInstructionId } from "./core-ir.ts";
import type { CoreInstructionId, CoreValueId } from "./core-ir.ts";
import type { CoreFunctionStore, CoreProgram } from "./core-store.ts";

/**
 * The producer can project a private array's length once its caller has
 * accounted for any private initialization store.
 */
export function coreArrayResultLengthRead(
	program: CoreProgram,
	fn: CoreFunctionStore,
	result: CoreValueId,
	initialization?: CoreInstructionId,
): CoreInstructionId | undefined {
	return privateResultPropertyRead(program, fn, result, "length", initialization);
}

function privateResultPropertyRead(
	program: CoreProgram,
	fn: CoreFunctionStore,
	result: CoreValueId,
	property: "length" | "size" | "byteLength",
	initialization?: CoreInstructionId,
): CoreInstructionId | undefined {
	if (
		fn.valueUseCount(result) !== (initialization === undefined ? 1 : 2) ||
		fn.kernel.valueHandlerUseCount(result) !== 0
	)
		return undefined;
	let read: CoreInstructionId | undefined;
	for (
		let use = fn.kernel.valueFirstUse(result);
		use >= 0;
		use = fn.kernel.useNext(use)
	) {
		if (fn.kernel.useLive(use) === 0) continue;
		const instruction = coreInstructionId(fn.kernel.useInstruction(use));
		if (instruction !== initialization) read = instruction;
	}
	if (
		read === undefined ||
		fn.instructionKind(read) !== "operation" ||
		fn.instructionOpcodeName(read) !== "loadPropertyStatic" ||
		fn.kernel.operandAt(fn.kernel.instructionOperandStart(read)) !== result
	)
		return undefined;
	const key = fn.instructionAttributes(read).stringIndex;
	return typeof key === "number" && program.stringConstantText(key) === property
		? read
		: undefined;
}

export function adjacentCoreArrayResultLengthRead(
	program: CoreProgram,
	fn: CoreFunctionStore,
	producer: CoreInstructionId,
	result: CoreValueId,
): CoreInstructionId | undefined {
	const read = coreArrayResultLengthRead(program, fn, result);
	return read === fn.instructionNext(producer) ? read : undefined;
}

export function adjacentCoreCollectionResultSizeRead(
	program: CoreProgram,
	fn: CoreFunctionStore,
	producer: CoreInstructionId,
	result: CoreValueId,
): CoreInstructionId | undefined {
	const read = privateResultPropertyRead(program, fn, result, "size");
	return read === fn.instructionNext(producer) ? read : undefined;
}

export function adjacentCoreTypedArrayResultExtentRead(
	program: CoreProgram,
	fn: CoreFunctionStore,
	producer: CoreInstructionId,
	result: CoreValueId,
	property: "byteLength" | "length",
): CoreInstructionId | undefined {
	const read = privateResultPropertyRead(program, fn, result, property);
	return read === fn.instructionNext(producer) ? read : undefined;
}

import type { CoreInstructionId, CoreValueId } from "./core-ir.ts";
import type { CoreFunctionStore, CoreProgram } from "./core-store.ts";

/**
 * A producer can return a count on its fresh-array path when the result is
 * private and the original length read can be moved into its fallback.
 */
export function coreArrayResultLengthRead(
	program: CoreProgram,
	fn: CoreFunctionStore,
	producer: CoreInstructionId,
	result: CoreValueId,
): CoreInstructionId | undefined {
	if (fn.valueUseCount(result) !== 1 || fn.kernel.valueHandlerUseCount(result) !== 0)
		return undefined;
	const read = fn.instructionNext(producer);
	if (
		read === undefined ||
		fn.instructionKind(read) !== "operation" ||
		fn.instructionOpcodeName(read) !== "loadPropertyStatic" ||
		fn.kernel.operandAt(fn.kernel.instructionOperandStart(read)) !== result
	)
		return undefined;
	const key = fn.instructionAttributes(read).stringIndex;
	return typeof key === "number" && program.stringConstantText(key) === "length"
		? read
		: undefined;
}

import type { CoreCompilation } from "../core/core-compilation.ts";
import { coreCallSiteCount, coreCallSiteTarget } from "../core/core-feedback.ts";
import { CORE_GUARDED_INLINE_FALLBACK_ATTRIBUTE } from "../core/core-internal-attributes.ts";
import type { CoreFunctionId, CoreInstructionId } from "../core/core-ir.ts";
import type { CoreTargetFunctionMap } from "./core-target-ir.ts";

/**
 * Calls whose development run called one source function, mapped to that function's
 * execution index, for target lowering to give a function-index guard and a direct
 * call. Only a call that ran while recording pays for the guard's code. A hit enters
 * the target's register body entry where it has one and its ordinary entry
 * otherwise; either skips the generic dispatch. The guard compares the live callee,
 * so a reassigned method, another closure of the same function (the call passes the
 * callee's own environment) or a polymorphic site keeps the generic call for every
 * other function.
 */
export function planRecordedCallTargets(
	compilation: CoreCompilation,
	functionMap: CoreTargetFunctionMap,
	takesGuard: (id: CoreFunctionId) => boolean,
): ReadonlyMap<CoreFunctionId, ReadonlyMap<CoreInstructionId, number>> {
	const calls = new Map<CoreFunctionId, Map<CoreInstructionId, number>>();
	const feedback = compilation.context.feedback;
	if (feedback === undefined || feedback.targets.size === 0) return calls;
	const program = compilation.program;
	const admitted = new Map<CoreFunctionId, boolean>();
	for (const core of functionMap.executionToCore) {
		const fn = program.function(core);
		let functionCalls: Map<CoreInstructionId, number> | undefined;
		for (const instruction of fn.instructionIds()) {
			if (
				fn.instructionKind(instruction) !== "operation" ||
				fn.instructionOpcodeName(instruction) !== "call" ||
				// A guarded inline dispatch's fallback sees only callees its guards missed.
				fn.instructionAttributes(instruction)[CORE_GUARDED_INLINE_FALLBACK_ATTRIBUTE] ===
					true ||
				!((coreCallSiteCount(feedback, program, fn, instruction) ?? 0) > 0)
			)
				continue;
			const target = coreCallSiteTarget(feedback, program, fn, instruction);
			if (target === undefined) continue;
			const execution = functionMap.coreToExecution[target] ?? -1;
			let admits = admitted.get(target);
			if (admits === undefined) admitted.set(target, (admits = takesGuard(target)));
			if (execution < 0 || !admits) continue;
			if (functionCalls === undefined)
				calls.set(core, (functionCalls = new Map<CoreInstructionId, number>()));
			functionCalls.set(instruction, execution);
		}
	}
	return calls;
}

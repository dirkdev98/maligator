import type { CoreCompilation } from "../core/core-compilation.ts";
import { verificationEnabled } from "../shared/debug-env.ts";
import type { ExecutionProgram } from "./execution-ir.ts";
import type { LowerCoreToExecutionOptions } from "./lower-execution.ts";
import { lowerCoreCompilationToExecutionProgram } from "./lower-execution.ts";
import { mappedFunctionArrayCallHints } from "./mapped-function-array-hints.ts";
import { verifyNativeExecutionProgram } from "./verify-native-execution.ts";

/** Lower the generic execution contract and verify its native image obligations. */
export function lowerCoreCompilationToExecution(
	compilation: CoreCompilation,
	options: LowerCoreToExecutionOptions = {},
): ExecutionProgram {
	const program = lowerCoreCompilationToExecutionProgram(compilation, {
		...(options.preparation === undefined ? { mappedFunctionArrayCallHints } : {}),
		...options,
	});
	if (verificationEnabled()) verifyNativeExecutionProgram(program);
	return program;
}

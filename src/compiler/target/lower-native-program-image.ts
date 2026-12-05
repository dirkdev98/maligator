import { verificationEnabled } from "../shared/debug-env.ts";
import { analyzeClosureCaptureValues } from "./analyze-closure-capture-values.ts";
import { analyzeClosureCaptures } from "./analyze-closure-captures.ts";
import { compactCaptureStorage } from "./compact-capture-storage.ts";
import type { ExecutionProgram } from "./execution-ir.ts";
import { lowerNativeStorage } from "./lower-native-storage.ts";
import type { NativeProgram } from "./native-ir.ts";
import type { ProgramImage } from "./program-image.ts";
import { lowerVerifiedExecutionToProgramImage } from "./program-image.ts";
import type { RuntimeImageSource } from "./runtime-image.ts";
import { verifyNativeExecutionProgram } from "./verify-native-execution.ts";

/** Lower a structurally mutable execution target to the complete native product contract. */
export function lowerExecutionToProgramImage(
	program: ExecutionProgram,
	nativeProgram: NativeProgram,
	profile = false,
): ProgramImage {
	if (nativeProgram.kind !== "native" || nativeProgram.core !== program.core)
		throw new Error(
			"Native image requires independent lowering of the same Core program",
		);
	if (verificationEnabled()) {
		verifyNativeExecutionProgram(program);
		verifyNativeExecutionProgram(nativeProgram);
	}
	const image = lowerVerifiedExecutionToProgramImage(
		program,
		nativeProgram,
		profile ? program.core : undefined,
	);
	return lowerNativeStorage(
		analyzeClosureCaptures(
			compactCaptureStorage(analyzeClosureCaptureValues(image, program), program.context),
			program.context,
		),
		// The native runtime scans its C stacks; Wasm emission relowers with precise roots.
		"conservative",
	);
}

/** Materialize verified overlay targets with the lexical storage available after wire decoding. */
export function lowerPortableOverlayToProgramImage(
	program: RuntimeImageSource,
	native: RuntimeImageSource,
): ProgramImage {
	// Copied captures come from bytecode loads, which already keep those physical slots live.
	const image = compactCaptureStorage(
		lowerVerifiedExecutionToProgramImage(program, native),
		program.context,
	);
	const interfaces = program.context.data.moduleLinks?.interfaces;
	return interfaces === undefined ? image : { ...image, moduleInterfaces: interfaces };
}

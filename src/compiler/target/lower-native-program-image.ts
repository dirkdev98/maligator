import type { CoreCompilationContext } from "../core/core-compilation.ts";
import type { SealedCoreProgram } from "../core/core-ir.ts";
import { verificationEnabled } from "../shared/debug-env.ts";
import type { ClosureCaptureValuePlan } from "./analyze-closure-capture-values.ts";
import {
	applyClosureCaptureValues,
	planClosureCaptureValues,
} from "./analyze-closure-capture-values.ts";
import { analyzeClosureCaptures } from "./analyze-closure-captures.ts";
import { compactCaptureStorage } from "./compact-capture-storage.ts";
import type { CoreTargetFamilySchedule } from "./core-target-family-job.ts";
import type { ExecutionProgram } from "./execution-ir.ts";
import { lowerNativeStorage } from "./lower-native-storage.ts";
import type { NativeProgram } from "./native-ir.ts";
import type { ProgramImage } from "./program-image.ts";
import { lowerVerifiedExecutionToProgramImage } from "./program-image.ts";
import type { RuntimeImageSource } from "./runtime-image.ts";
import { verifyNativeExecutionProgram } from "./verify-native-execution.ts";

/** Verified targets with every Core-derived input image lowering needs, and no Core program. */
export interface ProgramImageTargets {
	readonly execution: RuntimeImageSource;
	readonly native: RuntimeImageSource;
	readonly closureCaptureValues: ClosureCaptureValuePlan;
	/** Profiled images resolve source origins on Core; only they keep it alive. */
	readonly profileCore?: SealedCoreProgram;
}

/** Lower a structurally mutable execution target to the complete native product contract. */
export function lowerExecutionToProgramImage(
	program: ExecutionProgram,
	nativeProgram: NativeProgram,
	profile = false,
): ProgramImage {
	return lowerProgramImageTargets(() =>
		prepareProgramImageTargets(program, nativeProgram, profile),
	);
}

/**
 * Finish every Core analysis image lowering needs, then detach both targets from
 * Core. Callers that drop the Core program afterwards keep it out of image
 * lowering and emission, the compiler's largest live heap.
 */
export function prepareProgramImageTargets(
	program: ExecutionProgram,
	nativeProgram: NativeProgram,
	profile = false,
): ProgramImageTargets {
	if (nativeProgram.kind !== "native" || nativeProgram.core !== program.core)
		throw new Error(
			"Native image requires independent lowering of the same Core program",
		);
	if (verificationEnabled()) {
		verifyNativeExecutionProgram(program);
		verifyNativeExecutionProgram(nativeProgram);
	}
	return {
		...detachCoreTargets(program, nativeProgram),
		closureCaptureValues: planClosureCaptureValues(program),
		...(profile ? { profileCore: program.core } : {}),
	};
}

/**
 * Replace both targets' Core program with the tables image lowering reads. Target
 * verification consumes the unreachable-copy certificates; their entry plans are
 * keys of proofs that otherwise keep the entire Core program alive.
 */
export function detachCoreTargets(
	execution: ExecutionProgram,
	native: NativeProgram,
): { execution: RuntimeImageSource; native: RuntimeImageSource } {
	const {
		stringConstants,
		bigintConstants,
		literalTemplateData,
		sourcePositions,
		globalCount,
	} = execution.core;
	const core = {
		stringConstants,
		bigintConstants,
		literalTemplateData,
		sourcePositions,
		globalCount,
	};
	const functions = native.functions.map((fn) =>
		fn.directEntries.some((entry) => entry.unreachableCopies !== undefined)
			? {
					...fn,
					directEntries: fn.directEntries.map(
						({ unreachableCopies: _proof, ...entry }) => entry,
					),
				}
			: fn,
	);
	return {
		execution: { ...execution, core },
		native: { ...native, core, functions },
	};
}

/**
 * Lower prepared targets to the complete native product contract. Verified
 * lowering is their last reader, so a caller that hands them over through
 * `takeTargets` and keeps no reference spares native storage planning their heap.
 * Storage plans read the compacted capture slots and closure owners, so both
 * whole-program passes finish before the first storage job.
 */
export function lowerProgramImageTargets(
	takeTargets: () => ProgramImageTargets,
	familySchedule?: CoreTargetFamilySchedule,
): ProgramImage {
	const { image, context } = lowerVerifiedTargets(takeTargets, familySchedule);
	return withModuleInterfaces(
		lowerNativeStorage(
			analyzeClosureCaptures(compactCaptureStorage(image, context), context),
			// The native runtime scans its C stacks; Wasm emission relowers with precise roots.
			"conservative",
			familySchedule,
		),
		context,
	);
}

function lowerVerifiedTargets(
	takeTargets: () => ProgramImageTargets,
	familySchedule: CoreTargetFamilySchedule | undefined,
): {
	image: ProgramImage;
	context: CoreCompilationContext;
} {
	const { execution, native, closureCaptureValues, profileCore } = takeTargets();
	const image = lowerVerifiedExecutionToProgramImage(
		execution,
		native,
		profileCore,
		familySchedule,
	);
	return {
		image: applyClosureCaptureValues(image, closureCaptureValues),
		context: execution.context,
	};
}

/** Materialize verified overlay targets with the lexical storage available after wire decoding. */
export function lowerPortableOverlayToProgramImage(
	program: RuntimeImageSource,
	native: RuntimeImageSource,
): ProgramImage {
	// Copied captures come from bytecode loads, which already keep those physical slots live.
	return withModuleInterfaces(
		compactCaptureStorage(
			lowerVerifiedExecutionToProgramImage(program, native),
			program.context,
		),
		program.context,
	);
}

function withModuleInterfaces(
	image: ProgramImage,
	context: CoreCompilationContext,
): ProgramImage {
	const interfaces = context.data.moduleLinks?.interfaces;
	return interfaces === undefined ? image : { ...image, moduleInterfaces: interfaces };
}

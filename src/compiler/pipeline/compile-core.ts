import type {
	ConstructedCoreCompilation,
	CoreCompilation,
} from "../core/core-compilation.ts";
import { lowerPrivateRestIteration } from "../core/core-rest-iteration.ts";
import type { SemanticProgram } from "../frontend/semantic-analysis.ts";
import type { CoreTargetFamilySchedule } from "../target/core-target-family-job.ts";
import type { ExecutionProgram } from "../target/execution-ir.ts";
import type { CoreTargetPreparation } from "../target/lower-core-target.ts";
import { prepareCoreCompilationToTargets } from "../target/lower-core-target.ts";
import { lowerCoreCompilationToExecution } from "../target/lower-native-execution.ts";
import type { ProgramImageTargets } from "../target/lower-native-program-image.ts";
import {
	detachCoreTargets,
	lowerProgramImageTargets,
	prepareProgramImageTargets,
} from "../target/lower-native-program-image.ts";
import { lowerCoreCompilationToNativeProgram } from "../target/lower-native.ts";
import { mappedFunctionArrayCallHints } from "../target/mapped-function-array-hints.ts";
import type { NativeFunctionKeyRequest } from "../target/native-function-key.ts";
import type { NativeProgram } from "../target/native-ir.ts";
import type { ProgramImage } from "../target/program-image.ts";
import type { RuntimeImageSource } from "../target/runtime-image.ts";
import type { CompileCoreOptions, CompileCorePhase } from "./compile-core-common.ts";
import {
	optimizeConstructedCore,
	optimizeSemanticProgramToCore,
} from "./compile-core-common.ts";

export type { CompileCoreOptions, CompileCorePhase } from "./compile-core-common.ts";

/** Core compile options with the requests only native program images answer. */
export interface CompileProgramImageOptions extends CompileCoreOptions {
	/** Keys each native function before lowering, for reuse across builds. */
	readonly nativeFunctionKeys?: NativeFunctionKeyRequest;
	/** Runs per-family preparation and lowering; the default runs them in function order. */
	readonly targetFamilySchedule?: CoreTargetFamilySchedule;
}

/** Pure semantic-program pipeline for native products and compiler artifacts. */
export function compileSemanticProgramToProgramImage(
	semantic: SemanticProgram,
	options: CompileProgramImageOptions = {},
): ProgramImage {
	const runPhase =
		options.runPhase ?? (<T>(_phase: CompileCorePhase, run: () => T): T => run());
	return compileCoreToProgramImage(
		() =>
			optimizeSemanticProgramToCore(
				semantic,
				options,
				runPhase,
				options.privateRestIteration ?? lowerPrivateRestIteration,
			),
		options,
		runPhase,
	);
}

/**
 * Compile the Core that `constructCore` returns. The pipeline calls it so that
 * only its own frames hold the Core program, which dies before image lowering.
 */
export function compileConstructedCoreToProgramImage(
	constructCore: () => ConstructedCoreCompilation,
	options: CompileProgramImageOptions = {},
	runPhase: <T>(phase: CompileCorePhase, run: () => T) => T = options.runPhase ??
		(<T>(_phase: CompileCorePhase, run: () => T): T => run()),
): ProgramImage {
	return compileCoreToProgramImage(
		() =>
			optimizeConstructedCore(
				constructCore(),
				options,
				runPhase,
				options.privateRestIteration ?? lowerPrivateRestIteration,
			),
		options,
		runPhase,
	);
}

/** Verify both targets and carry only the Core tables their wire overlay uses. */
export function compileConstructedCoreToOverlayTargets(
	constructCore: () => ConstructedCoreCompilation,
	options: CompileCoreOptions,
	runPhase: <T>(phase: CompileCorePhase, run: () => T) => T,
): { execution: RuntimeImageSource; native: RuntimeImageSource } {
	return lowerCoreToTargets(
		() =>
			optimizeConstructedCore(
				constructCore(),
				options,
				runPhase,
				options.privateRestIteration ?? lowerPrivateRestIteration,
			),
		options,
		runPhase,
		detachCoreTargets,
	);
}

function compileCoreToProgramImage(
	optimize: () => CoreCompilation,
	options: CompileProgramImageOptions,
	runPhase: <T>(phase: CompileCorePhase, run: () => T) => T,
): ProgramImage {
	let targets: ProgramImageTargets | undefined = lowerCoreToTargets(
		optimize,
		options,
		runPhase,
		(execution, native) =>
			prepareProgramImageTargets(execution, native, options.profile === true),
	);
	return runPhase("execution to image", () =>
		lowerProgramImageTargets(() => {
			const prepared = targets!;
			// Verified lowering is their last reader; native storage planning must not carry them.
			targets = undefined;
			return prepared;
		}),
	);
}

/**
 * Lower the Core that `optimize` returns to targets that `detach` separates from
 * it. Only this frame holds the Core program, so it dies when the targets return.
 */
function lowerCoreToTargets<Targets>(
	optimize: () => CoreCompilation,
	options: CompileProgramImageOptions,
	runPhase: <T>(phase: CompileCorePhase, run: () => T) => T,
	detach: (execution: ExecutionProgram, native: NativeProgram) => Targets,
): Targets {
	const optimized = optimize();
	const excludeGuardedDirectCalls =
		options.coreOptimizationBenchmarkAblation?.family === "guarded-direct-call";
	let preparation: CoreTargetPreparation | undefined;
	const execution = runPhase("core to execution", () => {
		preparation = prepareCoreCompilationToTargets(optimized, {
			excludeGuardedDirectCalls,
			excludeClassAccessorSites:
				options.coreOptimizationBenchmarkAblation?.family === "class-read-accessors",
			mappedFunctionArrayCallHints,
			familySchedule: options.targetFamilySchedule,
		});
		return lowerCoreCompilationToExecution(optimized, {
			preparation,
			reuseRegisters: options.optimization !== "development",
			excludeGuardedDirectCalls,
			familySchedule: options.targetFamilySchedule,
		});
	});
	return runPhase("core to native", () =>
		detach(
			execution,
			lowerCoreCompilationToNativeProgram(optimized, {
				preparation,
				excludeGuardedDirectCalls,
				functionKeys: options.nativeFunctionKeys,
				familySchedule: options.targetFamilySchedule,
			}),
		),
	);
}

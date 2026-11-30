import type { ConstructedCoreCompilation } from "../core/core-compilation.ts";
import { lowerPrivateRestIteration } from "../core/core-rest-iteration.ts";
import type { SemanticProgram } from "../frontend/semantic-analysis.ts";
import type { CoreTargetPreparation } from "../target/lower-core-target.ts";
import { prepareCoreCompilationToTargets } from "../target/lower-core-target.ts";
import { lowerCoreCompilationToExecution } from "../target/lower-native-execution.ts";
import { lowerExecutionToProgramImage } from "../target/lower-native-program-image.ts";
import { lowerCoreCompilationToNativeProgram } from "../target/lower-native.ts";
import { mappedFunctionArrayCallHints } from "../target/mapped-function-array-hints.ts";
import type { ProgramImage } from "../target/program-image.ts";
import type { RuntimeImageSource } from "../target/runtime-image.ts";
import type { CompileCoreOptions, CompileCorePhase } from "./compile-core-common.ts";
import {
	optimizeConstructedCore,
	optimizeSemanticProgramToCore,
} from "./compile-core-common.ts";

export type { CompileCoreOptions, CompileCorePhase } from "./compile-core-common.ts";

/** Pure semantic-program pipeline for native products and compiler artifacts. */
export function compileSemanticProgramToProgramImage(
	semantic: SemanticProgram,
	options: CompileCoreOptions = {},
): ProgramImage {
	const runPhase =
		options.runPhase ?? (<T>(_phase: CompileCorePhase, run: () => T): T => run());
	const optimized = optimizeSemanticProgramToCore(
		semantic,
		options,
		runPhase,
		options.privateRestIteration ?? lowerPrivateRestIteration,
	);
	return lowerOptimizedCoreToProgramImage(optimized, options, runPhase);
}

export function compileConstructedCoreToProgramImage(
	core: ConstructedCoreCompilation,
	options: CompileCoreOptions = {},
	runPhase: <T>(phase: CompileCorePhase, run: () => T) => T = options.runPhase ??
		(<T>(_phase: CompileCorePhase, run: () => T): T => run()),
): ProgramImage {
	const optimized = optimizeConstructedCore(
		core,
		options,
		runPhase,
		options.privateRestIteration ?? lowerPrivateRestIteration,
	);
	return lowerOptimizedCoreToProgramImage(optimized, options, runPhase);
}

/** Verify both targets and carry only the Core tables their wire overlay uses. */
export function compileConstructedCoreToOverlayTargets(
	core: ConstructedCoreCompilation,
	options: CompileCoreOptions,
	runPhase: <T>(phase: CompileCorePhase, run: () => T) => T,
): { execution: RuntimeImageSource; native: RuntimeImageSource } {
	const optimized = optimizeConstructedCore(
		core,
		options,
		runPhase,
		options.privateRestIteration ?? lowerPrivateRestIteration,
	);
	const { execution, native } = lowerOptimizedCoreToTargets(optimized, options, runPhase);
	const {
		stringConstants,
		bigintConstants,
		literalTemplateData,
		sourcePositions,
		globalCount,
	} = optimized.program;
	const tables = {
		stringConstants,
		bigintConstants,
		literalTemplateData,
		sourcePositions,
		globalCount,
	};
	// These certificates are consumed by target verification. Their entry plans
	// are keys of proofs that otherwise keep the entire Core program alive.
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
		execution: { ...execution, core: tables },
		native: { ...native, core: tables, functions },
	};
}

function lowerOptimizedCoreToProgramImage(
	optimized: ReturnType<typeof optimizeConstructedCore>,
	options: CompileCoreOptions,
	runPhase: <T>(phase: CompileCorePhase, run: () => T) => T,
): ProgramImage {
	const { execution, native } = lowerOptimizedCoreToTargets(optimized, options, runPhase);
	const image = runPhase("execution to image", () =>
		lowerExecutionToProgramImage(execution, native, options.profile === true),
	);
	const interfaces = optimized.context.data.moduleLinks?.interfaces;
	return interfaces === undefined ? image : { ...image, moduleInterfaces: interfaces };
}

function lowerOptimizedCoreToTargets(
	optimized: ReturnType<typeof optimizeConstructedCore>,
	options: CompileCoreOptions,
	runPhase: <T>(phase: CompileCorePhase, run: () => T) => T,
) {
	const excludeGuardedDirectCalls =
		options.coreOptimizationBenchmarkAblation?.family === "guarded-direct-call";
	let preparation: CoreTargetPreparation | undefined;
	const execution = runPhase("core to execution", () => {
		preparation = prepareCoreCompilationToTargets(optimized, {
			excludeGuardedDirectCalls,
			excludeClassAccessorSites:
				options.coreOptimizationBenchmarkAblation?.family === "class-read-accessors",
			mappedFunctionArrayCallHints,
		});
		return lowerCoreCompilationToExecution(optimized, {
			preparation,
			reuseRegisters: options.optimization !== "development",
			excludeGuardedDirectCalls,
		});
	});
	const native = runPhase("core to native", () =>
		lowerCoreCompilationToNativeProgram(optimized, {
			preparation,
			excludeGuardedDirectCalls,
		}),
	);
	return { execution, native };
}

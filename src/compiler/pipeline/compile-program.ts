import type { ConstructedCoreCompilation } from "../core/core-compilation.ts";
import { lowerSemanticProgramToCore } from "../core/core-frontend.ts";
import { lowerPortableOverlayToProgramImage } from "../target/lower-native-program-image.ts";
import type { NativeFunctionKeyRequest } from "../target/native-function-key.ts";
import type { ProgramImage } from "../target/program-image.ts";
import { coreSourceOrigins } from "./compile-core-common.ts";
import type { CompileCoreOptions, CompileCorePhase } from "./compile-core.ts";
import {
	compileConstructedCoreToOverlayTargets,
	compileConstructedCoreToProgramImage,
} from "./compile-core.ts";
import type {
	CompileEntrypointOptions,
	CompileEntrypointPhase,
} from "./compile-program-common.ts";
import { analyzeEntrypoint } from "./compile-program-common.ts";

export type {
	CompileEntrypointOptions,
	CompileEntrypointPhase,
	CompileEntrypointToBufferOptions,
	CompileEntrypointToBufferPhase,
} from "./compile-program-common.ts";
export { compileEntrypointToBuffer } from "./compile-runtime-program.ts";

/** Entrypoint options with the requests only native program images answer. */
export interface CompileEntrypointImageOptions extends CompileEntrypointOptions {
	/** Keys each native function before lowering, for reuse across builds. */
	readonly nativeFunctionKeys?: NativeFunctionKeyRequest;
}

/** Compile an on-disk entrypoint and its module graph to a full Program Image. */
export function compileEntrypoint(
	entrypointPath: string,
	options: CompileEntrypointImageOptions = {},
): ProgramImage {
	const runPhase =
		options.runPhase ?? (<T>(_phase: CompileEntrypointPhase, run: () => T): T => run());
	return compileEntrypointCore(
		entrypointPath,
		options,
		runPhase,
		compileConstructedCoreToProgramImage,
	);
}

/** Compile the wire overlay image, leaving native storage planning to the bake. */
export function compileEntrypointForNativeOverlay(
	entrypointPath: string,
	options: CompileEntrypointOptions = {},
): ProgramImage {
	const runPhase =
		options.runPhase ?? (<T>(_phase: CompileEntrypointPhase, run: () => T): T => run());
	const { execution, native } = compileEntrypointCore(
		entrypointPath,
		options,
		runPhase,
		compileConstructedCoreToOverlayTargets,
	);
	return runPhase("execution to image", () =>
		lowerPortableOverlayToProgramImage(execution, native),
	);
}

function compileEntrypointCore<Product>(
	entrypointPath: string,
	options: CompileEntrypointImageOptions,
	runPhase: <T>(phase: CompileEntrypointPhase, run: () => T) => T,
	compile: (
		constructCore: () => ConstructedCoreCompilation,
		options: CompileCoreOptions,
		runPhase: <T>(phase: CompileCorePhase, run: () => T) => T,
	) => Product,
): Product {
	return compile(
		// The module graph and AST die with this frame, before the Core optimizer's peak.
		() => {
			const { semantic, facts } = analyzeEntrypoint(entrypointPath, options, runPhase);
			return lowerSemanticProgramToCore(semantic, {
				intrinsicGlobalReads: options.intrinsicGlobalReads,
				entryResultExport: options.entryResultExport,
				facts,
				sourceOrigins: coreSourceOrigins(options),
				runPhase,
			});
		},
		{
			nativeFunctionKeys: options.nativeFunctionKeys,
			optimization: options.optimization,
			coreVerification: options.coreVerification,
			coreInstrumentation: options.coreInstrumentation,
			coreOptimizationBenchmarkAblation: options.coreOptimizationBenchmarkAblation,
			corePrimaryTrace: options.corePrimaryTrace,
			corePrimaryExecution: options.corePrimaryExecution,
			afterCoreOptimization: options.afterCoreOptimization,
			runPhase,
		},
		runPhase,
	);
}

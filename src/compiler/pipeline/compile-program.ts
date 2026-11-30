import type { ConstructedCoreCompilation } from "../core/core-compilation.ts";
import { lowerSemanticProgramToCore } from "../core/core-frontend.ts";
import { lowerPortableOverlayToProgramImage } from "../target/lower-native-program-image.ts";
import type { ProgramImage } from "../target/program-image.ts";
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

/** Compile an on-disk entrypoint and its module graph to a full Program Image. */
export function compileEntrypoint(
	entrypointPath: string,
	options: CompileEntrypointOptions = {},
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
	options: CompileEntrypointOptions,
	runPhase: <T>(phase: CompileEntrypointPhase, run: () => T) => T,
	compile: (
		core: ConstructedCoreCompilation,
		options: CompileCoreOptions,
		runPhase: <T>(phase: CompileCorePhase, run: () => T) => T,
	) => Product,
): Product {
	let analysis: ReturnType<typeof analyzeEntrypoint> | undefined = analyzeEntrypoint(
		entrypointPath,
		options,
		runPhase,
	);
	const facts = analysis.facts;
	const core = lowerSemanticProgramToCore(analysis.semantic, {
		intrinsicGlobalReads: options.intrinsicGlobalReads,
		entryResultExport: options.entryResultExport,
		facts,
		runPhase,
	});
	// The module graph and AST must not share the Core optimizer's peak lifetime.
	analysis = undefined;
	return compile(
		core,
		{
			facts,
			optimization: options.optimization,
			coreVerification: options.coreVerification,
			coreInstrumentation: options.coreInstrumentation,
			coreOptimizationBenchmarkAblation: options.coreOptimizationBenchmarkAblation,
			afterCoreOptimization: options.afterCoreOptimization,
			runPhase,
		},
		runPhase,
	);
}

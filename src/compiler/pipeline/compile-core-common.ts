import { attachCoreCompilerSiteFacts } from "../core/compiler-site-facts.ts";
import type {
	ConstructedCoreCompilation,
	CoreCompilation,
	CoreCompilationContext,
} from "../core/core-compilation.ts";
import { lowerSemanticProgramToCore } from "../core/core-frontend.ts";
import type { CoreOptimizationPlan } from "../core/core-ir-regions.ts";
import type { CoreVerificationProfile } from "../core/core-ir-verifier.ts";
import type { SealedCoreProgram } from "../core/core-ir.ts";
import type { CoreOptimizationBenchmarkAblation } from "../core/core-optimization-families.ts";
import type {
	CoreInstrumentationMode,
	CoreOptimizationReport,
} from "../core/core-optimization-report.ts";
import type { CoreFunctionPass } from "../core/core-pass.ts";
import type { CorePrimaryExecutionOptions } from "../core/core-primary-execution.ts";
import type { CorePrimaryTrace } from "../core/core-primary-trace.ts";
import { optimizeCore } from "../core/optimize.ts";
import type { DirectEvalContext } from "../frontend/direct-eval-context.ts";
import type { SemanticProgram } from "../frontend/semantic-analysis.ts";
import type { SourceFunctionOriginOptions } from "../frontend/source-function-origins.ts";
import { conservativeCompilerProgramFacts } from "../shared/compiler-facts.ts";
import type { CompilerProgramFacts } from "../shared/compiler-facts.ts";
import type { PackageRootLowering } from "../shared/module-path-values.ts";
import type { NativeFunctionKeyRequest } from "../target/native-function-key.ts";

export type CompileCorePhase =
	| "construct core ir"
	| "optimize core ir"
	| "core to execution"
	| "core to native"
	| "execution to image";

export interface CompileCoreOptions {
	privateRestIteration?: CoreFunctionPass;
	facts?: CompilerProgramFacts;
	optimization?: "development" | "full";
	/** Derive source-site identities and compiler remarks for a profiled image. */
	profile?: boolean;
	profileModuleKeys?: ReadonlyMap<string, string>;
	/**
	 * Keys each native function before lowering, for reuse across builds. Core
	 * construction then records the stable references the keys name functions and
	 * globals by; a build without keys records none.
	 */
	readonly nativeFunctionKeys?: NativeFunctionKeyRequest;
	/**
	 * Core verification depth. Boundary verification is unconditional; `per-pass`
	 * additionally attributes an invalid graph to the pass that produced it.
	 */
	coreVerification?: CoreVerificationProfile;
	coreInstrumentation?: CoreInstrumentationMode;
	coreOptimizationBenchmarkAblation?: CoreOptimizationBenchmarkAblation;
	/** Records the primary optimization loop into this trace. */
	corePrimaryTrace?: CorePrimaryTrace;
	corePrimaryExecution?: CorePrimaryExecutionOptions;
	semanticLowering?: {
		intrinsicGlobalReads?: boolean;
		entryResultExport?: string;
		evalCompletion?: boolean;
		evalDirect?: boolean;
		evalScript?: boolean;
		directEvalContext?: DirectEvalContext;
		moduleExports?: "all" | ReadonlySet<string>;
		nodeImportMeta?: boolean;
		packageRoot?: PackageRootLowering;
	};
	afterCoreOptimization?: (
		program: SealedCoreProgram,
		context: CoreCompilationContext,
		report: CoreOptimizationReport,
		plan: CoreOptimizationPlan,
	) => void;
	runPhase?: <T>(phase: CompileCorePhase, run: () => T) => T;
}

/**
 * What Core construction records about source origins: a profile's site identities,
 * and the record references native function keys name functions and globals by.
 */
export function coreSourceOrigins(
	options: Pick<
		CompileCoreOptions,
		"profile" | "profileModuleKeys" | "nativeFunctionKeys"
	>,
): SourceFunctionOriginOptions | undefined {
	const references = options.nativeFunctionKeys?.references;
	return options.profile === true || references !== undefined
		? {
				moduleKeys: options.profileModuleKeys,
				profile: options.profile === true,
				recordReferences: references,
			}
		: undefined;
}

/** Construct Core; callers that drop the semantic program afterwards spare the optimizer's peak. */
export function constructSemanticProgramCore(
	semantic: SemanticProgram,
	options: CompileCoreOptions,
	runPhase: <T>(phase: CompileCorePhase, run: () => T) => T,
): ConstructedCoreCompilation {
	return lowerSemanticProgramToCore(semantic, {
		...options.semanticLowering,
		sourceOrigins: coreSourceOrigins(options),
		facts: {
			...(options.facts ?? conservativeCompilerProgramFacts()),
			compilationMode: options.optimization ?? "full",
		},
		runPhase,
	});
}

export function optimizeSemanticProgramToCore(
	semantic: SemanticProgram,
	options: CompileCoreOptions,
	runPhase: <T>(phase: CompileCorePhase, run: () => T) => T,
	privateRestIteration = options.privateRestIteration,
): CoreCompilation {
	return optimizeConstructedCore(
		constructSemanticProgramCore(semantic, options, runPhase),
		options,
		runPhase,
		privateRestIteration,
	);
}

export function optimizeConstructedCore(
	core: ConstructedCoreCompilation,
	options: CompileCoreOptions,
	runPhase: <T>(phase: CompileCorePhase, run: () => T) => T,
	privateRestIteration = options.privateRestIteration,
): CoreCompilation {
	const optimizedResult = runPhase("optimize core ir", () => {
		return optimizeCore(core, {
			privateRestIteration,
			verification: options.coreVerification,
			mode: options.optimization ?? "full",
			instrumentation: options.coreInstrumentation ?? "off",
			benchmarkAblation: options.coreOptimizationBenchmarkAblation,
			primaryTrace: options.corePrimaryTrace,
			primaryExecution: options.corePrimaryExecution,
		});
	});
	const optimized =
		options.profile === true
			? attachCoreCompilerSiteFacts(optimizedResult.compilation)
			: optimizedResult.compilation;
	options.afterCoreOptimization?.(
		optimized.program,
		optimized.context,
		optimizedResult.report,
		optimized.plan,
	);
	return optimized;
}

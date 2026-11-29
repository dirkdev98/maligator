import { attachCoreCompilerSiteFacts } from "../core/compiler-site-facts.ts";
import type {
	ConstructedCoreCompilation,
	CoreCompilation,
	CoreCompilationContext,
} from "../core/core-compilation.ts";
import { attachedCoreFeedbackSites, coreFeedbackReport } from "../core/core-feedback.ts";
import type { CoreFeedbackSource } from "../core/core-feedback.ts";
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
import { optimizeCore } from "../core/optimize.ts";
import type { DirectEvalContext } from "../frontend/direct-eval-context.ts";
import type { SemanticProgram } from "../frontend/semantic-analysis.ts";
import { conservativeCompilerProgramFacts } from "../shared/compiler-facts.ts";
import type { CompilerProgramFacts } from "../shared/compiler-facts.ts";
import type { PackageRootLowering } from "../shared/module-path-values.ts";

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
	/** Development-run feedback for Core passes; see `CoreCompilationContext.feedback`. */
	feedback?: CoreFeedbackSource;
	/**
	 * Core verification depth. Boundary verification is unconditional; `per-pass`
	 * additionally attributes an invalid graph to the pass that produced it.
	 */
	coreVerification?: CoreVerificationProfile;
	coreInstrumentation?: CoreInstrumentationMode;
	coreOptimizationBenchmarkAblation?: CoreOptimizationBenchmarkAblation;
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

/** Construct Core; callers that drop the semantic program afterwards spare the optimizer's peak. */
export function constructSemanticProgramCore(
	semantic: SemanticProgram,
	options: CompileCoreOptions,
	runPhase: <T>(phase: CompileCorePhase, run: () => T) => T,
): ConstructedCoreCompilation {
	return lowerSemanticProgramToCore(semantic, {
		...options.semanticLowering,
		sourceOrigins:
			options.profile === true ? { moduleKeys: options.profileModuleKeys } : undefined,
		feedback: options.feedback,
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
	const instrumentation = options.coreInstrumentation ?? "off";
	// The tally walks every instruction before and after optimization, so a
	// feedback build pays for it only when the report collects counters.
	const feedback =
		instrumentation === "counters" || instrumentation === "full"
			? core.context.feedback
			: undefined;
	const constructedFeedbackSites =
		feedback === undefined
			? 0
			: attachedCoreFeedbackSites(feedback, core.program).sites.size;
	const optimizedResult = runPhase("optimize core ir", () => {
		return optimizeCore(core, {
			privateRestIteration,
			verification: options.coreVerification,
			mode: options.optimization ?? "full",
			instrumentation,
			benchmarkAblation: options.coreOptimizationBenchmarkAblation,
		});
	});
	const optimized =
		options.profile === true
			? attachCoreCompilerSiteFacts(optimizedResult.compilation)
			: optimizedResult.compilation;
	const report =
		feedback === undefined
			? optimizedResult.report
			: Object.freeze({
					...optimizedResult.report,
					feedback: coreFeedbackReport(
						feedback,
						constructedFeedbackSites,
						attachedCoreFeedbackSites(feedback, optimized.program),
						optimizedResult.report.transforms.siteCountApplications,
					),
				});
	options.afterCoreOptimization?.(
		optimized.program,
		optimized.context,
		report,
		optimized.plan,
	);
	return optimized;
}

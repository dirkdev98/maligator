import { verificationEnabled } from "../shared/debug-env.ts";
import { CoreAccessorCallExposure } from "./core-accessor-calls.ts";
import { CoreAnalysisManager } from "./core-analysis-manager.ts";
import { refineCoreBuiltinCallbackEffects } from "./core-builtin-effects.ts";
import {
	forwardCoreCapturedLoads,
	pruneCoreCaptureLiveness,
} from "./core-capture-liveness.ts";
import { installCoreCapturedCellBrands } from "./core-captured-cell-brand-facts.ts";
import { analyzeCoreCapturedCellBrands } from "./core-captured-cell-brands.ts";
import { deferCapturedAllocations } from "./core-captured-materialization.ts";
import type { ConstructedCoreCompilation, CoreCompilation } from "./core-compilation.ts";
import { CORE_LOOP_VERSIONING_PASSES } from "./core-control-flow-passes.ts";
import {
	emptyCoreCrossCallTransformResult,
	runCoreCrossCallTransforms,
} from "./core-cross-call-transforms.ts";
import { CoreEditor } from "./core-editor.ts";
import { specializeCoreForeignCalls } from "./core-foreign-calls.ts";
import {
	CoreFunctionOptimizationResources,
	CoreFunctionOptimizationSession,
} from "./core-function-optimization-session.ts";
import type { CoreFunctionOptimizationPhaseRunner } from "./core-function-optimization-session.ts";
import { analyzeCoreGlobalSlotBrands } from "./core-global-slot-analysis.ts";
import { installCoreGlobalSlotBrands } from "./core-global-slot-facts.ts";
import { specializeCoreHostResults } from "./core-host-results.ts";
import { buildCoreOptimizationPlan } from "./core-ir-region-selection.ts";
import { verifyCoreOptimizationPlan } from "./core-ir-region-validity.ts";
import { verifyCoreProgram } from "./core-ir-verifier.ts";
import type { CoreVerificationProfile } from "./core-ir-verifier.ts";
import type { CoreFunctionId } from "./core-ir.ts";
import { liftLocalCaptureArguments } from "./core-local-capture-arguments.ts";
import {
	CORE_CONSTRUCTION_ANNOTATION_PASSES,
	CORE_CONSTRUCTION_NORMALIZATION_PASSES,
} from "./core-local-passes.ts";
import { pruneUnreadModuleBindings } from "./core-module-globals.ts";
import { lowerFreshObjectCopies } from "./core-object-copy.ts";
import type { CoreOptimizationBenchmarkAblation } from "./core-optimization-families.ts";
import { CORE_OPTIMIZATION_OWNER } from "./core-optimization-owners.ts";
import type { CoreOptimizationOwnerId } from "./core-optimization-owners.ts";
import { CoreOptimizationReportBuilder } from "./core-optimization-report.ts";
import type {
	CoreInstrumentationMode,
	CoreOptimizationPhase,
	CoreOptimizationReport,
} from "./core-optimization-report.ts";
import { forwardCoreOwnSlotCallLoads } from "./core-own-slot-call-loads.ts";
import { CoreFunctionPassScheduler } from "./core-pass-manager.ts";
import type { CoreFunctionPass } from "./core-pass.ts";
import {
	specializeCorePlatformConstants,
	pruneUnusedPlatformAliases,
} from "./core-platform-constants.ts";
import { pruneUnusedPlatformModuleInitializers } from "./core-platform-modules.ts";
import { CorePrimaryStaleProbe } from "./core-primary-probe.ts";
import { CORE_PRIMARY_PHASES } from "./core-primary-trace.ts";
import type { CorePrimaryTrace } from "./core-primary-trace.ts";
import { analyzeCorePrivateFields } from "./core-private-field-analysis.ts";
import { installCorePrivateFieldFacts } from "./core-private-field-facts.ts";
import { CORE_PROGRAM_FLOW_ANALYSIS } from "./core-program-flow-analysis.ts";
import {
	coreProgramTransformBudgets,
	coreSpecializationExpansionsPerFunction,
	CoreTransformCandidateService,
} from "./core-transform-candidates.ts";
import type { CoreTransformBudgetLimits } from "./core-transform-candidates.ts";

export type { CoreOptimizationPlan } from "./core-ir-regions.ts";

export interface OptimizeCoreOptions {
	readonly privateRestIteration?: CoreFunctionPass;
	readonly verification?: CoreVerificationProfile;
	readonly mode?: "development" | "full";
	readonly instrumentation?: CoreInstrumentationMode;
	readonly benchmarkAblation?: CoreOptimizationBenchmarkAblation;
	/** Records the primary loop; see `CorePrimaryTrace`. */
	readonly primaryTrace?: CorePrimaryTrace;
}

interface CoreOptimizerWorkProfile {
	readonly optionalMaxRunsPerWorkItem: number;
	readonly o3Budgets?: CoreTransformBudgetLimits;
}

const DEVELOPMENT_TRANSFORM_BUDGETS: CoreTransformBudgetLimits = Object.freeze({
	perSiteExpansions: 0,
	perCallerExpansions: 0,
	perCallerGeneratedCode: 32,
	perCallerCompilerWork: 128,
	programGeneratedCode: 256,
	programCompilerWork: 2_048,
});

const CORE_OPTIMIZER_WORK_PROFILES: Readonly<
	Record<"development" | "full", CoreOptimizerWorkProfile>
> = Object.freeze({
	development: Object.freeze({
		optionalMaxRunsPerWorkItem: 1,
		o3Budgets: DEVELOPMENT_TRANSFORM_BUDGETS,
	}),
	full: Object.freeze({ optionalMaxRunsPerWorkItem: Number.MAX_SAFE_INTEGER }),
});

export interface OptimizedCoreResult {
	readonly compilation: CoreCompilation;
	readonly report: CoreOptimizationReport;
}

export function optimizeCore(
	compilation: ConstructedCoreCompilation,
	options: OptimizeCoreOptions = {},
): OptimizedCoreResult {
	const trace = options.primaryTrace;
	trace?.optimizerStarted();
	specializeCorePlatformConstants(compilation);
	specializeCoreForeignCalls(compilation);
	specializeCoreHostResults(compilation);
	const instrumentation = options.instrumentation ?? "off";
	// An explicit profile asks for verification; otherwise only test and debug runs pay for it.
	const verifyBoundaries = options.verification !== undefined || verificationEnabled();
	const ablatedFamily = options.benchmarkAblation?.family;
	const ablatedPassFamily =
		ablatedFamily === "guarded-direct-call" ||
		ablatedFamily === "priority-scheduling" ||
		ablatedFamily === "class-read-accessors"
			? undefined
			: ablatedFamily;
	const profile =
		CORE_OPTIMIZER_WORK_PROFILES[
			options.mode ?? compilation.context.facts.compilationMode
		];
	const reportBuilder = new CoreOptimizationReportBuilder(
		compilation.program,
		instrumentation,
	);
	const measurePhase = <Result>(
		phase: CoreOptimizationPhase,
		run: () => Result,
		owner?: CoreOptimizationOwnerId,
	): Result => {
		const runOwned =
			owner === undefined ? run : () => reportBuilder.measureOwner(owner, run);
		if (!reportBuilder.collectsPhases) return runOwned();
		const startedAt = Date.now();
		try {
			return runOwned();
		} finally {
			reportBuilder.recordPhase(phase, Date.now() - startedAt);
		}
	};
	reportBuilder.recordCheckpoint("after-core-construction", compilation.program);
	if (verifyBoundaries) {
		measurePhase(
			"pre-optimization-verification",
			() =>
				verifyCoreProgram(
					compilation.program,
					{ stage: "pre-optimization" },
					compilation.context,
				),
			CORE_OPTIMIZATION_OWNER.coreVerification,
		);
		reportBuilder.recordOwnerWork(
			CORE_OPTIMIZATION_OWNER.coreVerification,
			compilation.program.functionCapacity,
		);
	}
	if (reportBuilder.collectsCounters) {
		for (const functionId of compilation.program.functionIds()) {
			compilation.program.function(functionId).configureUseTraversalStatistics(true);
		}
	}
	measurePhase("construction-cleanup", () => undefined);
	reportBuilder.measureOwner(
		CORE_OPTIMIZATION_OWNER.constructionStructuralCleanup,
		() => {
			const resources = new CoreFunctionOptimizationResources(compilation.program);
			const ablateLocalOptimization = ablatedFamily === "o1-scalar-structural";
			const phaseTimes = new Map<CoreOptimizationPhase, number>();
			const runFunctionPhase: CoreFunctionOptimizationPhaseRunner = (phase, run) => {
				if (!reportBuilder.collectsPhases) return run();
				const startedAt = Date.now();
				try {
					return run();
				} finally {
					phaseTimes.set(phase, (phaseTimes.get(phase) ?? 0) + Date.now() - startedAt);
				}
			};
			for (const functionId of compilation.program.functionIds()) {
				const analyses = new CoreAnalysisManager(
					compilation.program,
					compilation.context,
					reportBuilder,
					resources.scratch,
				);
				const annotationPasses = new CoreFunctionPassScheduler(
					compilation.program,
					compilation.context,
					analyses,
					reportBuilder,
					functionId,
					{
						verification: options.verification,
						optionalMaxRunsPerWorkItem: profile.optionalMaxRunsPerWorkItem,
						featureIndex: resources.featureIndex,
					},
				);
				runFunctionPhase("initial-local-optimization", () =>
					annotationPasses.runComponent(
						"canonicalize",
						CORE_CONSTRUCTION_ANNOTATION_PASSES,
					),
				);
				const normalizationPasses = new CoreFunctionPassScheduler(
					compilation.program,
					compilation.context,
					analyses,
					reportBuilder,
					functionId,
					{
						verification: options.verification,
						optionalMaxRunsPerWorkItem: profile.optionalMaxRunsPerWorkItem,
						localOptimization: true,
						localOptimizationReportName: ablateLocalOptimization
							? "mandatory-local-cleanup"
							: undefined,
						featureIndex: ablateLocalOptimization
							? resources.mandatoryFeatureIndex
							: resources.featureIndex,
						localRules: ablateLocalOptimization
							? resources.mandatoryLocalRules
							: resources.localRules,
					},
				);
				runFunctionPhase("structural-cfg-optimization", () =>
					normalizationPasses.runComponent(
						"canonicalize",
						CORE_CONSTRUCTION_NORMALIZATION_PASSES,
					),
				);
			}
			for (const phase of [
				"initial-local-optimization",
				"structural-cfg-optimization",
			] as const) {
				reportBuilder.recordPhase(phase, phaseTimes.get(phase) ?? 0);
			}
		},
	);
	reportBuilder.recordOwnerWork(
		CORE_OPTIMIZATION_OWNER.constructionStructuralCleanup,
		compilation.program.functionCapacity,
	);
	reportBuilder.recordCheckpoint(
		"after-initial-local-structural-optimization",
		compilation.program,
	);
	pruneUnusedPlatformAliases(compilation);
	pruneUnusedPlatformModuleInitializers(compilation);
	pruneUnreadModuleBindings(compilation);
	if (ablatedFamily !== "inlining-cross-call") liftLocalCaptureArguments(compilation);
	if (ablatedFamily !== "provenance-escape-scalar-replacement")
		deferCapturedAllocations(compilation);
	// Rest deferral recognizes a captured rest array by its owner's binding reads.
	if (ablatedFamily !== "memory-ssa-load-store")
		forwardCoreCapturedLoads(compilation.program, compilation.context);
	if (ablatedFamily !== "proof-value-kind-representation") {
		const fields = analyzeCorePrivateFields(compilation.program, compilation.context);
		if (fields !== undefined) installCorePrivateFieldFacts(compilation.program, fields);
		installCoreGlobalSlotBrands(
			compilation.program,
			analyzeCoreGlobalSlotBrands(compilation.program, compilation.context),
		);
		installCoreCapturedCellBrands(
			compilation.program,
			analyzeCoreCapturedCellBrands(compilation.program, compilation.context),
		);
	}
	measurePhase(
		"dense-generation-barrier",
		() => compilation.program.finalizeConstructionGeneration(),
		CORE_OPTIMIZATION_OWNER.denseGenerationBarrier,
	);
	reportBuilder.recordOwnerWork(
		CORE_OPTIMIZATION_OWNER.denseGenerationBarrier,
		compilation.program.functionCapacity,
	);
	reportBuilder.recordCheckpoint(
		"after-construction-generation-finalization",
		compilation.program,
	);
	if (reportBuilder.collectsCounters) {
		for (const functionId of compilation.program.functionIds()) {
			compilation.program.function(functionId).configureUseTraversalStatistics(true);
		}
	}
	const functionResources = new CoreFunctionOptimizationResources(
		compilation.program,
		options.privateRestIteration,
	);
	const functionPhaseTimes = new Map<CoreOptimizationPhase, number>();
	const runFunctionPhase: CoreFunctionOptimizationPhaseRunner = (phase, run) => {
		if (!reportBuilder.collectsPhases) return run();
		const startedAt = Date.now();
		try {
			return run();
		} finally {
			functionPhaseTimes.set(
				phase,
				(functionPhaseTimes.get(phase) ?? 0) + Date.now() - startedAt,
			);
		}
	};
	const optimizePrimary = (
		functionId: CoreFunctionId,
		runPhase: CoreFunctionOptimizationPhaseRunner,
	): void =>
		new CoreFunctionOptimizationSession(
			compilation.program,
			compilation.context,
			reportBuilder,
			functionResources,
			functionId,
			{
				verification: options.verification,
				optionalMaxRunsPerWorkItem: profile.optionalMaxRunsPerWorkItem,
				benchmarkAblation: ablatedPassFamily,
			},
		).optimizePrimary(runPhase);
	if (trace === undefined) {
		for (const functionId of compilation.program.functionIds())
			optimizePrimary(functionId, runFunctionPhase);
	} else {
		// Fix the order first: the trace numbers sessions and their reads by it.
		trace.beginLoop(
			compilation.program,
			[...compilation.program.functionIds()],
			trace.probesStaleAnswers
				? new CorePrimaryStaleProbe(compilation.program, compilation.context)
				: undefined,
		);
		try {
			const runTracedPhase: CoreFunctionOptimizationPhaseRunner = (phase, run) =>
				trace.phase(phase, () => runFunctionPhase(phase, run));
			for (const functionId of compilation.program.functionIds()) {
				trace.beginSession(functionId);
				optimizePrimary(functionId, runTracedPhase);
				trace.endSession();
			}
		} finally {
			trace.endLoop();
		}
	}
	for (const phase of CORE_PRIMARY_PHASES)
		reportBuilder.recordPhase(phase, functionPhaseTimes.get(phase) ?? 0);
	const accessorExposure =
		ablatedFamily !== "class-read-accessors" && ablatedFamily !== "inlining-cross-call"
			? new CoreAccessorCallExposure(compilation.program)
			: undefined;
	accessorExposure?.expose(compilation.program.functionIds());
	reportBuilder.recordCheckpoint("before-memory-and-provenance", compilation.program);
	const analyses = new CoreAnalysisManager(
		compilation.program,
		compilation.context,
		reportBuilder,
		functionResources.scratch,
	);
	reportBuilder.recordCheckpoint("before-program-flow", compilation.program);
	const initialFlow = measurePhase("program-flow", () =>
		analyses.get(CORE_PROGRAM_FLOW_ANALYSIS, { scope: "program" }),
	);
	const liveInstructions = initialFlow.reachability.liveFunctions.reduce(
		(total, functionId) =>
			total + compilation.program.function(functionId).liveStorageCounts().instructions,
		0,
	);
	const baseO3Budgets =
		profile.o3Budgets ?? coreProgramTransformBudgets("specialization", liveInstructions);
	const o3Candidates = new CoreTransformCandidateService(
		baseO3Budgets,
		ablatedFamily !== "priority-scheduling",
		{ program: compilation.program, analyses, liveInstructions },
	);
	const crossCallBudgets =
		profile.o3Budgets ?? coreProgramTransformBudgets("cross-call", liveInstructions);
	const crossCall = measurePhase(
		"cross-call-transforms",
		() =>
			ablatedFamily === "inlining-cross-call"
				? emptyCoreCrossCallTransformResult(initialFlow)
				: runCoreCrossCallTransforms(
						compilation.program,
						analyses,
						(session, functionId, editor) =>
							new CoreFunctionOptimizationSession(
								compilation.program,
								compilation.context,
								reportBuilder,
								functionResources,
								functionId,
								{
									verification: options.verification,
									optionalMaxRunsPerWorkItem: profile.optionalMaxRunsPerWorkItem,
									crossCallSession: session,
									benchmarkAblation: ablatedPassFamily,
								},
							).prepareCrossCall(editor),
						crossCallBudgets,
						initialFlow,
						o3Candidates,
						ablatedFamily !== "class-read-accessors",
						instrumentation === "counters" || instrumentation === "full",
						liveInstructions,
						accessorExposure,
					),
		CORE_OPTIMIZATION_OWNER.crossCallTransforms,
	);
	reportBuilder.recordTransformWork(crossCall.statistics);
	reportBuilder.recordOwnerWork(
		CORE_OPTIMIZATION_OWNER.crossCallTransforms,
		crossCall.statistics.considered,
	);
	reportBuilder.recordCheckpoint("after-cross-call-transforms", compilation.program);
	const captureCallers =
		ablatedFamily === "program-flow"
			? []
			: pruneCoreCaptureLiveness(
					compilation.program,
					compilation.context,
					analyses.get(CORE_PROGRAM_FLOW_ANALYSIS, { scope: "program" }),
				);
	const captureFunctions = captureCallers.map(
		(change) =>
			new CoreFunctionOptimizationSession(
				compilation.program,
				compilation.context,
				reportBuilder,
				functionResources,
				change.function,
				{
					verification: options.verification,
					optionalMaxRunsPerWorkItem: profile.optionalMaxRunsPerWorkItem,
					benchmarkAblation: ablatedPassFamily,
					crossCallSession: "capture-liveness",
				},
			).prepareCrossCall(CoreEditor.open(compilation.program, change.function), [
				change,
			])().function,
	);
	const { callbackFunctions, memoryCallers, finalCallbackChanges } = measurePhase(
		"cross-call-memory-forwarding",
		() => {
			const callbackChanges =
				ablatedFamily === "program-flow"
					? []
					: refineCoreBuiltinCallbackEffects(
							compilation.program,
							analyses.get(CORE_PROGRAM_FLOW_ANALYSIS, { scope: "program" }).summaries,
						);
			const callbackFunctions = callbackChanges.map(
				(change) =>
					new CoreFunctionOptimizationSession(
						compilation.program,
						compilation.context,
						reportBuilder,
						functionResources,
						change.function,
						{
							verification: options.verification,
							optionalMaxRunsPerWorkItem: profile.optionalMaxRunsPerWorkItem,
							benchmarkAblation: ablatedPassFamily,
							crossCallSession: "builtin-callback-effects",
						},
					).prepareCrossCall(CoreEditor.open(compilation.program, change.function), [
						change,
					])().function,
			);
			const memoryCallers =
				ablatedFamily === "memory-ssa-load-store" ||
				ablatedFamily === "provenance-escape-scalar-replacement" ||
				ablatedFamily === "program-flow"
					? []
					: forwardCoreOwnSlotCallLoads(compilation.program, analyses);
			const finalCallbackChanges =
				ablatedFamily === "program-flow"
					? []
					: refineCoreBuiltinCallbackEffects(
							compilation.program,
							analyses.get(CORE_PROGRAM_FLOW_ANALYSIS, { scope: "program" }).summaries,
						);
			return { callbackFunctions, memoryCallers, finalCallbackChanges };
		},
		CORE_OPTIMIZATION_OWNER.memoryVersions,
	);
	// Finish closure and receiver rewrites before copying their generic paths.
	if (ablatedFamily !== "cfg-loop-licm-pre") {
		const callers = new Set([
			...crossCall.optimizedFunctions,
			...captureFunctions,
			...callbackFunctions,
			...memoryCallers,
			...finalCallbackChanges.map((change) => change.function),
		]);
		for (const functionId of callers) {
			const scheduler = new CoreFunctionPassScheduler(
				compilation.program,
				compilation.context,
				analyses,
				reportBuilder,
				functionId,
				{
					verification: options.verification,
					featureIndex: functionResources.featureIndex,
				},
			);
			const changes = scheduler.runComponent("control-flow", CORE_LOOP_VERSIONING_PASSES);
			if (changes.length === 0) continue;
			new CoreFunctionOptimizationSession(
				compilation.program,
				compilation.context,
				reportBuilder,
				functionResources,
				functionId,
				{
					verification: options.verification,
					benchmarkAblation: ablatedPassFamily,
					crossCallSession: "guarded-loop-versioning",
				},
			).prepareCrossCall(CoreEditor.open(compilation.program, functionId), changes)();
		}
	}
	if (ablatedFamily !== "provenance-escape-scalar-replacement") {
		for (const functionId of compilation.program.functionIds()) {
			const scheduler = new CoreFunctionPassScheduler(
				compilation.program,
				compilation.context,
				analyses,
				reportBuilder,
				functionId,
				{
					verification: options.verification,
					featureIndex: functionResources.featureIndex,
				},
			);
			scheduler.runComponent("finalize", [lowerFreshObjectCopies]);
		}
	}
	const finalFlow = analyses.get(CORE_PROGRAM_FLOW_ANALYSIS, {
		scope: "program",
	});
	const summaries = finalFlow.summaries,
		reachability = finalFlow.reachability;
	reportBuilder.recordProgramWork(
		summaries.targets.statistics,
		summaries.statistics,
		reachability.statistics,
	);
	const plan = buildCoreOptimizationPlan(
		compilation.program,
		analyses,
		summaries,
		ablatedFamily === "program-flow"
			? [...compilation.program.functionIds()]
			: reachability.liveFunctions,
		{
			context: compilation.context,
			candidateService: o3Candidates,
			perFunctionExpansions: coreSpecializationExpansionsPerFunction(liveInstructions),
			discoverCandidates: ablatedFamily !== "late-specialization-direct-entry",
			...(reportBuilder.collectsPhases
				? {
						onPhase(phase: "discovery" | "selection", elapsedMs: number) {
							reportBuilder.recordOwnerElapsed(
								phase === "discovery"
									? CORE_OPTIMIZATION_OWNER.specializationDiscovery
									: CORE_OPTIMIZATION_OWNER.specializationSelection,
								elapsedMs,
							);
							reportBuilder.recordPhase(
								phase === "discovery"
									? "specialization-discovery"
									: "specialization-selection",
								phase === "discovery"
									? elapsedMs + (functionPhaseTimes.get("specialization-discovery") ?? 0)
									: elapsedMs,
							);
						},
					}
				: {}),
			onLocalCandidates(_functionId, candidates) {
				reportBuilder.increment("specializationFunctionsScanned");
				reportBuilder.recordCandidateDiscovery(candidates);
			},
			onMaterialize() {
				reportBuilder.increment("specializationPayloadsMaterialized");
			},
		},
	);
	// The sealed plan carries the proofs needed by verification and lowering.
	analyses.releaseCachedResults();
	reportBuilder.recordCheckpoint("before-sealing", compilation.program);
	const program = measurePhase("sealing", () => compilation.program.seal());
	reportBuilder.recordCheckpoint("after-sealing", program);
	const verifiedPlan = measurePhase(
		"plan-verification",
		() => verifyCoreOptimizationPlan(program, plan, compilation.context),
		CORE_OPTIMIZATION_OWNER.coreVerification,
	);
	reportBuilder.recordPlanWork(verifiedPlan.statistics);
	reportBuilder.recordOwnerWork(
		CORE_OPTIMIZATION_OWNER.specializationDiscovery,
		verifiedPlan.statistics.considered,
	);
	reportBuilder.recordOwnerWork(
		CORE_OPTIMIZATION_OWNER.specializationSelection,
		verifiedPlan.statistics.applied + verifiedPlan.statistics.declined,
	);
	if (verifyBoundaries) {
		measurePhase(
			"final-core-verification",
			() => verifyCoreProgram(program, { stage: "pre-target" }, compilation.context),
			CORE_OPTIMIZATION_OWNER.coreVerification,
		);
		reportBuilder.recordOwnerWork(
			CORE_OPTIMIZATION_OWNER.coreVerification,
			program.functionCapacity,
		);
	}
	const optimized = Object.freeze({
		program,
		context: compilation.context,
		plan: verifiedPlan,
	});
	const report = reportBuilder.finish(program, verifiedPlan);
	trace?.optimizerFinished(program);
	if (reportBuilder.collectsCounters) {
		for (const functionId of compilation.program.functionIds()) {
			compilation.program.function(functionId).configureUseTraversalStatistics(false);
		}
	}
	return Object.freeze({
		compilation: optimized,
		report,
	});
}

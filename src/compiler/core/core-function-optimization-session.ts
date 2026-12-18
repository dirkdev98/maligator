import { CoreAnalysisManager } from "./core-analysis-manager.ts";
import { CoreAnalysisScratchPool } from "./core-analysis-scratch.ts";
import type { CoreCompilationContext } from "./core-compilation.ts";
import {
	CORE_CONTROL_FLOW_PASSES,
	CORE_LATE_CONTROL_FLOW_PASSES,
} from "./core-control-flow-passes.ts";
import type { CoreEditor } from "./core-editor.ts";
import { CoreFunctionFeatureIndex } from "./core-function-features.ts";
import type { CoreVerificationProfile } from "./core-ir-verifier.ts";
import { verifyCoreChangeSet } from "./core-ir-verifier.ts";
import type { CoreFunctionId } from "./core-ir.ts";
import { CoreLocalOptimizer, CoreLocalRuleRegistry } from "./core-local-optimizer.ts";
import {
	CORE_LATE_CANONICALIZATION_PASSES,
	CORE_LOCAL_CANONICALIZATION_PASSES,
	CORE_MANDATORY_CANONICALIZATION_PASSES,
} from "./core-local-passes.ts";
import {
	CORE_MEMORY_SSA_PASSES,
	CORE_PROVENANCE_PASSES,
	coreMemoryPasses,
} from "./core-memory-passes.ts";
import type { CoreOptimizationFamily } from "./core-optimization-families.ts";
import { CORE_OPTIMIZATION_OWNER } from "./core-optimization-owners.ts";
import type {
	CoreOptimizationPhase,
	CoreOptimizationReportBuilder,
} from "./core-optimization-report.ts";
import { CoreFunctionPassScheduler } from "./core-pass-manager.ts";
import type { CoreFunctionPass } from "./core-pass.ts";
import { CORE_PROOF_PASSES, CORE_LATE_PROOF_PASSES } from "./core-proof-passes.ts";
import type { CoreChangeSet, CoreProgram } from "./core-store.ts";

export type CoreFunctionOptimizationPhaseRunner = <Result>(
	phase: CoreOptimizationPhase,
	run: () => Result,
) => Result;

export type CoreCrossCallSession =
	| number
	| "normal-result-facts"
	| "capture-liveness"
	| "guarded-loop-versioning"
	| "builtin-callback-effects";

export interface CoreFunctionOptimizationSessionOptions {
	readonly verification?: CoreVerificationProfile;
	readonly optionalMaxRunsPerWorkItem?: number;
	readonly crossCallSession?: CoreCrossCallSession;
	readonly privatePrimaryStore?: boolean;
	readonly benchmarkAblation?: CoreOptimizationFamily;
}

export interface CoreCrossCallFunctionOptimizationResult {
	readonly function: CoreFunctionId;
	readonly changes: CoreChangeSet | undefined;
}

export class CoreFunctionOptimizationResources {
	readonly memoryPasses: ReadonlyArray<CoreFunctionPass>;
	readonly privateRestIteration: CoreFunctionPass | undefined;
	readonly localRules: CoreLocalRuleRegistry;
	readonly mandatoryLocalRules: CoreLocalRuleRegistry;
	readonly featureIndex: CoreFunctionFeatureIndex;
	readonly mandatoryFeatureIndex: CoreFunctionFeatureIndex;
	readonly scratch: CoreAnalysisScratchPool;
	readonly #primaryFunctions = new Set<CoreFunctionId>();
	readonly #crossCallFunctions = new Map<CoreCrossCallSession, Set<CoreFunctionId>>();

	constructor(program: CoreProgram, privateRestIteration?: CoreFunctionPass) {
		this.privateRestIteration = privateRestIteration;
		this.memoryPasses = coreMemoryPasses(privateRestIteration);
		this.localRules = new CoreLocalRuleRegistry(program);
		this.mandatoryLocalRules = new CoreLocalRuleRegistry(
			program,
			[],
			"mandatory-cleanup",
		);
		this.featureIndex = new CoreFunctionFeatureIndex(program, this.localRules.dispatch);
		this.mandatoryFeatureIndex = new CoreFunctionFeatureIndex(
			program,
			this.mandatoryLocalRules.dispatch,
		);
		this.scratch = new CoreAnalysisScratchPool();
	}

	claimPrimary(functionId: CoreFunctionId): void {
		if (this.#primaryFunctions.has(functionId)) {
			throw new Error(`Core function ${functionId} already has a primary session`);
		}
		this.#primaryFunctions.add(functionId);
	}

	claimCrossCall(session: CoreCrossCallSession, functionId: CoreFunctionId): void {
		const functions = this.#crossCallFunctions.get(session) ?? new Set();
		if (functions.has(functionId)) {
			const phase = typeof session === "number" ? `wave ${session}` : session;
			throw new Error(
				`Core function ${functionId} already has a cross-call session in ${phase}`,
			);
		}
		functions.add(functionId);
		this.#crossCallFunctions.set(session, functions);
	}
}

export class CoreFunctionOptimizationSession {
	readonly functionId: CoreFunctionId;
	readonly #program: CoreProgram;
	readonly #passes: CoreFunctionPassScheduler;
	readonly #localRules: CoreLocalRuleRegistry;
	readonly #report: CoreOptimizationReportBuilder;
	readonly #verification: CoreVerificationProfile;
	readonly #crossCall: boolean;
	readonly #benchmarkAblation: CoreOptimizationFamily | undefined;
	readonly #memoryPasses: ReadonlyArray<CoreFunctionPass>;
	readonly #privateRestIteration: CoreFunctionPass | undefined;
	#optimized = false;

	constructor(
		program: CoreProgram,
		context: CoreCompilationContext,
		report: CoreOptimizationReportBuilder,
		resources: CoreFunctionOptimizationResources,
		functionId: CoreFunctionId,
		options: CoreFunctionOptimizationSessionOptions = {},
	) {
		program.function(functionId);
		if (options.crossCallSession === undefined) resources.claimPrimary(functionId);
		else resources.claimCrossCall(options.crossCallSession, functionId);
		this.functionId = functionId;
		this.#program = program;
		const analyses = new CoreAnalysisManager(program, context, report, resources.scratch);
		this.#memoryPasses = resources.memoryPasses;
		this.#privateRestIteration = resources.privateRestIteration;
		this.#benchmarkAblation = options.benchmarkAblation;
		const ablateLocalOptimization = this.#ablates("o1-scalar-structural");
		this.#localRules = ablateLocalOptimization
			? resources.mandatoryLocalRules
			: resources.localRules;
		this.#report = report;
		this.#verification = options.verification ?? "boundary";
		this.#crossCall = options.crossCallSession !== undefined;
		this.#passes = new CoreFunctionPassScheduler(
			program,
			context,
			analyses,
			report,
			functionId,
			{
				verification: options.verification,
				optionalMaxRunsPerWorkItem: options.optionalMaxRunsPerWorkItem,
				localOptimization: true,
				localOptimizationReportName: ablateLocalOptimization
					? "mandatory-local-cleanup"
					: undefined,
				featureIndex: options.privatePrimaryStore
					? new CoreFunctionFeatureIndex(program, this.#localRules.dispatch)
					: ablateLocalOptimization
						? resources.mandatoryFeatureIndex
						: resources.featureIndex,
				localRules: this.#localRules,
			},
		);
	}

	optimizePrimary(runPhase: CoreFunctionOptimizationPhaseRunner): void {
		if (this.#crossCall) {
			throw new Error(`Core function ${this.functionId} is a cross-call session`);
		}
		if (this.#optimized) {
			throw new Error(`Core function ${this.functionId} session already optimized`);
		}
		this.#optimized = true;
		runPhase("post-barrier-local-optimization", () =>
			this.#ablates("o1-scalar-structural")
				? this.#passes.runComponent(
						"canonicalize",
						CORE_MANDATORY_CANONICALIZATION_PASSES,
					)
				: this.#passes.runComponent("canonicalize", CORE_LOCAL_CANONICALIZATION_PASSES),
		);
		runPhase("advanced-cfg-optimization", () =>
			this.#ablates("cfg-loop-licm-pre")
				? []
				: this.#passes.runComponent("control-flow", CORE_CONTROL_FLOW_PASSES),
		);
		const lateCanonicalizationChanges: Array<CoreChangeSet> = [];
		lateCanonicalizationChanges.push(
			...runPhase("proof-and-representation-optimization", () =>
				this.#ablates("proof-value-kind-representation")
					? []
					: this.#passes.runComponent("proofs", CORE_PROOF_PASSES),
			),
		);
		const memoryPasses = this.#memoryPasses.filter(
			(pass) =>
				(!this.#ablates("provenance-escape-scalar-replacement") ||
					(!CORE_PROVENANCE_PASSES.includes(pass) &&
						pass !== this.#privateRestIteration)) &&
				(!this.#ablates("memory-ssa-load-store") ||
					!CORE_MEMORY_SSA_PASSES.includes(pass)),
		);
		const memoryChanges = runPhase("memory-and-provenance-optimization", () =>
			memoryPasses.length === 0 ? [] : this.#passes.runComponent("memory", memoryPasses),
		);
		lateCanonicalizationChanges.push(...memoryChanges);
		runPhase("late-local-cleanup", () => {
			if (lateCanonicalizationChanges.length === 0) return;
			if (!this.#ablates("cfg-loop-licm-pre")) {
				lateCanonicalizationChanges.push(
					...this.#passes.runComponent(
						"control-flow",
						CORE_LATE_CONTROL_FLOW_PASSES,
						lateCanonicalizationChanges,
						{ seedLocalFromInitialChanges: false },
					),
				);
			}
			if (memoryChanges.length > 0 && !this.#ablates("proof-value-kind-representation")) {
				lateCanonicalizationChanges.push(
					...this.#passes.runComponent("proofs", CORE_LATE_PROOF_PASSES, memoryChanges, {
						seedLocalFromInitialChanges: false,
					}),
				);
			}
			this.#passes.runComponent(
				"canonicalize",
				CORE_LATE_CANONICALIZATION_PASSES,
				lateCanonicalizationChanges,
				{ seedLocalFromInitialChanges: false },
			);
		});
	}

	prepareCrossCall(
		editor: CoreEditor,
		initialChanges: ReadonlyArray<CoreChangeSet> = [],
	): () => CoreCrossCallFunctionOptimizationResult {
		if (!this.#crossCall) {
			throw new Error(`Core function ${this.functionId} is a primary session`);
		}
		if (this.#optimized) {
			throw new Error(`Core function ${this.functionId} session already optimized`);
		}
		if (editor.program !== this.#program || editor.function.id !== this.functionId) {
			throw new Error("Cross-call editor belongs to another Core function");
		}
		this.#optimized = true;
		const result = this.#report.measureOwner(
			CORE_OPTIMIZATION_OWNER.fusedLocalOptimization,
			() =>
				new CoreLocalOptimizer(this.#program, this.functionId, {
					ruleRegistry: this.#localRules,
					editor,
				}).run(),
		);
		this.#report.recordOwnerWork(
			CORE_OPTIMIZATION_OWNER.fusedLocalOptimization,
			result.statistics.rulesConsidered,
		);
		this.#report.recordLocalOptimizerWork(
			"cross-call-local-optimizer",
			result.statistics,
		);
		if (result.changes !== undefined && this.#verification === "per-pass") {
			verifyCoreChangeSet(this.#program, result.changes, {
				stage: "interprocedural",
				pass: "cross-call-local-optimizer",
				functionIndex: this.functionId,
			});
		}
		return () => {
			if (
				initialChanges.length > 0 ||
				(result.changes !== undefined && result.changes.edits > 0)
			) {
				const initial = [
					...initialChanges,
					...(result.changes === undefined ? [] : [result.changes]),
				];
				this.#passes.runComponent("control-flow", CORE_CONTROL_FLOW_PASSES, initial, {
					seedLocalFromInitialChanges: false,
				});
				this.#passes.runComponent("proofs", CORE_PROOF_PASSES, initial, {
					seedLocalFromInitialChanges: false,
				});
				const memoryChanges = this.#passes.runComponent(
					"memory",
					this.#memoryPasses,
					initial,
					{ seedLocalFromInitialChanges: false },
				);
				const representationChanges = this.#passes.runComponent(
					"control-flow",
					CORE_LATE_CONTROL_FLOW_PASSES,
					memoryChanges,
					{ seedLocalFromInitialChanges: false },
				);
				const proofChanges =
					memoryChanges.length === 0
						? []
						: this.#passes.runComponent("proofs", CORE_LATE_PROOF_PASSES, memoryChanges, {
								seedLocalFromInitialChanges: false,
							});
				this.#passes.runComponent(
					"canonicalize",
					CORE_LATE_CANONICALIZATION_PASSES,
					[...initial, ...memoryChanges, ...representationChanges, ...proofChanges],
					{ seedLocalFromInitialChanges: false },
				);
			}
			return Object.freeze({
				function: this.functionId,
				changes: result.changes,
			});
		};
	}

	#ablates(family: CoreOptimizationFamily): boolean {
		return this.#benchmarkAblation === family;
	}
}

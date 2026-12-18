import type { ConstructedCoreCompilation } from "./core-compilation.ts";
import {
	CoreFunctionOptimizationResources,
	CoreFunctionOptimizationSession,
} from "./core-function-optimization-session.ts";
import type {
	CoreFunctionOptimizationPhaseRunner,
	CoreFunctionOptimizationSessionOptions,
} from "./core-function-optimization-session.ts";
import type { CoreFunctionRecord } from "./core-function-record.ts";
import { verifyCoreFunction } from "./core-ir-verifier.ts";
import type { CoreFunctionId } from "./core-ir.ts";
import type {
	CoreOptimizationPhase,
	CoreOptimizationReportBuilder,
} from "./core-optimization-report.ts";
import type {
	CorePrimaryExecutionOptions,
	CorePrimaryFallbackStage,
} from "./core-primary-execution.ts";
import { CorePrimaryStaleProbe } from "./core-primary-probe.ts";
import { CorePrimaryOwnerOnly, CorePrimaryReads } from "./core-primary-reads.ts";
import type { CorePrimaryFallback } from "./core-primary-reads.ts";
import { CORE_PRIMARY_PHASES, CorePrimaryTrace } from "./core-primary-trace.ts";
import type { CoreProgram } from "./core-store.ts";

interface CorePrimaryLoopOptions extends Omit<
	CoreFunctionOptimizationSessionOptions,
	"crossCallSession"
> {
	readonly trace?: CorePrimaryTrace;
	readonly execution?: CorePrimaryExecutionOptions;
}

export function runCorePrimaryLoop(
	{ program, context }: ConstructedCoreCompilation,
	report: CoreOptimizationReportBuilder,
	resources: CoreFunctionOptimizationResources,
	options: CorePrimaryLoopOptions,
): void {
	const { trace, execution } = options;
	const generation = program.generation;
	const lookahead = execution?.lookahead ?? 0;
	const discardEvery = execution?.discardEvery;
	if (
		execution?.mode === "ahead"
			? !Number.isSafeInteger(lookahead) || lookahead <= 0
			: execution?.lookahead !== undefined
	)
		throw new Error("Core primary lookahead requires ahead mode and a positive integer");
	const isolate = execution !== undefined && execution.mode !== "serial";
	const canProject = isolate && trace === undefined && !report.collectsCounters;
	if (
		discardEvery !== undefined &&
		(!canProject || !Number.isSafeInteger(discardEvery) || discardEvery <= 0)
	)
		throw new Error(
			"Core primary discard requires isolated execution with phase-only or no reporting",
		);
	const now = execution?.now ?? (() => Date.now() * 1_000_000);
	const ownerTrace =
		trace ??
		(execution?.onSession === undefined
			? undefined
			: new CorePrimaryTrace({
					host: "node",
					clock: "primary execution",
					now,
					ownerOperationsOnly: true,
				}));
	const startedAt = execution?.onLoop === undefined ? 0 : now();
	const functionIds = [...program.functionIds()];
	const phaseTimes = new Map<CoreOptimizationPhase, number>();
	const measurePhase =
		(times: Map<CoreOptimizationPhase, number>): CoreFunctionOptimizationPhaseRunner =>
		(phase, run) => {
			if (!report.collectsPhases) return run();
			const startedAt = Date.now();
			try {
				return run();
			} finally {
				times.set(phase, (times.get(phase) ?? 0) + Date.now() - startedAt);
			}
		};
	const ownerPhase = measurePhase(phaseTimes);
	const runPhase: CoreFunctionOptimizationPhaseRunner =
		trace === undefined
			? ownerPhase
			: (phase, run) => trace.phase(phase, () => ownerPhase(phase, run));
	const privateOptions = { ...options, privatePrimaryStore: true };
	const privateResources = canProject
		? new CoreFunctionOptimizationResources(program, resources.privateRestIteration)
		: undefined;
	const runSession = (
		functionId: CoreFunctionId,
		phase: CoreFunctionOptimizationPhaseRunner,
		sessionResources = resources,
		sessionOptions = options,
	): void =>
		new CoreFunctionOptimizationSession(
			program,
			context,
			report,
			sessionResources,
			functionId,
			sessionOptions,
		).optimizePrimary(phase);
	ownerTrace?.beginLoop(
		program,
		functionIds,
		trace?.probesStaleAnswers ? new CorePrimaryStaleProbe(program, context) : undefined,
	);
	try {
		if (execution === undefined) {
			for (const id of functionIds) {
				trace?.beginSession(id);
				runSession(id, runPhase);
				if (program.generation !== generation)
					throw new Error("Core primary loop crossed a generation barrier");
				trace?.endSession();
			}
		} else {
			const pending = new Map<number, CorePrimaryAttempt>();
			const dispatch = (ordinal: number, after: number) => {
				const id = functionIds[ordinal]!;
				const times = new Map<CoreOptimizationPhase, number>();
				pending.set(
					ordinal,
					dispatchCorePrimaryAttempt(
						program,
						id,
						after,
						execution,
						ownerTrace,
						now,
						times,
						() => runSession(id, measurePhase(times), privateResources, privateOptions),
					),
				);
			};
			if (canProject)
				for (let next = 0; next < Math.min(lookahead, functionIds.length); next++)
					dispatch(next, -1);
			for (const [ordinal, id] of functionIds.entries()) {
				trace?.beginSession(id);
				if (canProject && lookahead === 0) dispatch(ordinal, ordinal - 1);
				const attempt = pending.get(ordinal);
				pending.delete(ordinal);
				const discarded =
					discardEvery !== undefined &&
					(ordinal + 1) % discardEvery === 0 &&
					attempt?.result !== undefined;
				const commitStartedAt = now();
				const settlement = settleCorePrimaryAttempt(
					program,
					attempt,
					isolate,
					discarded,
					now,
					() =>
						verifyCoreFunction(
							program,
							id,
							{ stage: "pre-optimization" },
							context.facts.world,
						),
				);
				let ownerRunNs = 0;
				let ownerOperations = attempt?.ownerOperations;
				let retryOwnerOperations: ReadonlyMap<string, number> | undefined;
				if (settlement.applied) {
					for (const [phase, elapsed] of attempt!.times)
						phaseTimes.set(phase, (phaseTimes.get(phase) ?? 0) + elapsed);
				} else {
					ownerTrace?.beginOwnerOperations(id);
					const retryStartedAt = now();
					runSession(id, runPhase);
					ownerRunNs = now() - retryStartedAt;
					const committedOperations = ownerTrace?.endOwnerOperations();
					if (isolate) retryOwnerOperations = committedOperations;
					else ownerOperations = committedOperations;
				}
				execution.onSession?.({
					ordinal,
					function: id,
					dispatchedAfter: attempt?.after ?? ordinal - 1,
					outcome: !isolate
						? "serial"
						: settlement.applied
							? "committed"
							: discarded
								? "discarded"
								: "retried",
					dispatchNs: attempt?.dispatchNs ?? 0,
					recordsNs: attempt?.recordsNs ?? 0,
					rebuildNs: attempt?.rebuildNs ?? 0,
					stageNs: attempt?.turn?.writes.stageNs ?? 0,
					relocateNs: settlement.relocateNs,
					runNs: attempt?.runNs ?? ownerRunNs,
					projectionNs: attempt?.reads.projectionNs ?? 0,
					validationNs: settlement.validationNs,
					commitNs: settlement.commitNs,
					retryNs: isolate ? ownerRunNs : 0,
					totalNs: (attempt?.totalNs ?? 0) + now() - commitStartedAt,
					fallbackStage: settlement.fallbackStage,
					fallbackReasons: settlement.fallbackReasons,
					fallbackDetail: settlement.fallbackDetail,
					projectedReads: attempt?.reads.counts() ?? {},
					ownerOperations: Object.fromEntries(ownerOperations ?? []),
					retryOwnerOperations: Object.fromEntries(retryOwnerOperations ?? []),
					stagedOperations: Object.fromEntries(attempt?.turn?.writes.counts ?? []),
				});
				trace?.endSession();
				const next = ordinal + lookahead;
				if (canProject && lookahead > 0 && next < functionIds.length)
					dispatch(next, ordinal);
			}
		}
		if (program.generation !== generation)
			throw new Error("Core primary loop crossed a generation barrier");
	} finally {
		ownerTrace?.endLoop();
	}
	execution?.onLoop?.(now() - startedAt);
	for (const phase of CORE_PRIMARY_PHASES)
		report.recordPhase(phase, phaseTimes.get(phase) ?? 0);
}

interface CorePrimarySettlement {
	readonly applied: boolean;
	readonly validationNs: number;
	readonly commitNs: number;
	readonly relocateNs: number;
	readonly fallbackStage?: CorePrimaryFallbackStage;
	readonly fallbackReasons: ReadonlyArray<CorePrimaryFallback>;
	readonly fallbackDetail?: string;
}

function settleCorePrimaryAttempt(
	program: CoreProgram,
	attempt: CorePrimaryAttempt | undefined,
	isolate: boolean,
	discarded: boolean,
	now: () => number,
	verify: () => void,
): CorePrimarySettlement {
	if (attempt?.result === undefined || attempt.turn === undefined)
		return {
			applied: false,
			validationNs: 0,
			commitNs: 0,
			relocateNs: 0,
			fallbackStage: isolate ? "dispatch" : undefined,
			fallbackReasons: isolate ? [attempt?.abort ?? "instrumentation"] : [],
		};
	if (discarded)
		return {
			applied: false,
			validationNs: 0,
			commitNs: 0,
			relocateNs: 0,
			fallbackStage: "validation",
			fallbackReasons: ["forced-discard"],
		};
	const startedAt = now();
	let validatedAt = startedAt;
	let failures: ReadonlyArray<CorePrimaryFallback> = [];
	let relocationFailure: CorePrimaryFallback | undefined;
	let relocateNs = 0;
	try {
		const publish = program._preparePrimaryFunctionCommit(
			attempt.turn,
			attempt.result,
			verify,
			(rejected) => {
				failures = rejected;
				validatedAt = now();
			},
			(conflict) => {
				relocateNs = now() - validatedAt;
				relocationFailure = conflict;
			},
		);
		const validationNs = validatedAt - startedAt;
		if (failures.length > 0)
			return {
				applied: false,
				validationNs,
				commitNs: 0,
				relocateNs: 0,
				fallbackStage: "validation",
				fallbackReasons: failures,
			};
		const applied = publish?.() === true;
		return {
			applied,
			validationNs,
			commitNs: now() - validatedAt,
			relocateNs,
			fallbackStage: applied ? undefined : "publication",
			fallbackReasons: applied ? [] : [relocationFailure ?? "function-input"],
		};
	} catch (error) {
		if (!(error instanceof Error)) throw error;
		return {
			applied: false,
			validationNs: validatedAt - startedAt,
			commitNs: now() - validatedAt,
			fallbackStage: "publication",
			relocateNs,
			fallbackReasons: ["invalid-record"],
			fallbackDetail: error.message,
		};
	}
}

interface CorePrimaryAttempt {
	readonly after: number;
	readonly reads: CorePrimaryReads;
	readonly times: ReadonlyMap<CoreOptimizationPhase, number>;
	readonly turn: ReturnType<CoreProgram["_withPrimaryFunction"]> | undefined;
	readonly result: CoreFunctionRecord | undefined;
	readonly abort: CorePrimaryFallback | undefined;
	readonly dispatchNs: number;
	readonly recordsNs: number;
	readonly rebuildNs: number;
	readonly runNs: number;
	readonly totalNs: number;
	readonly ownerOperations: ReadonlyMap<string, number> | undefined;
}

function dispatchCorePrimaryAttempt(
	program: CoreProgram,
	id: CoreFunctionId,
	after: number,
	options: CorePrimaryExecutionOptions,
	trace: CorePrimaryTrace | undefined,
	now: () => number,
	times: ReadonlyMap<CoreOptimizationPhase, number>,
	run: () => void,
): CorePrimaryAttempt {
	const startedAt = now();
	trace?.beginOwnerOperations(id);
	const committed = program.function(id);
	const input = committed.functionRecord();
	const recordedAt = now();
	const working = program.rebuildFunctionRecord(input, committed, true);
	const rebuiltAt = now();
	options.verifyRoundTrip?.(input, working.functionRecord());
	const measuredNow = options.onSession === undefined ? undefined : now;
	const reads = new CorePrimaryReads(measuredNow);
	const runStartedAt = now();
	let turn: CorePrimaryAttempt["turn"];
	let abort: CorePrimaryAttempt["abort"];
	try {
		turn = program._withPrimaryFunction(
			committed,
			working,
			input,
			run,
			measuredNow,
			reads,
		);
	} catch (error) {
		if (!(error instanceof CorePrimaryOwnerOnly)) throw error;
		abort = error.reason;
	}
	const ranAt = now();
	const result = turn === undefined ? undefined : working.functionRecord();
	const endedAt = now();
	return {
		after,
		reads,
		times,
		turn,
		result,
		abort,
		dispatchNs: runStartedAt - startedAt,
		recordsNs: recordedAt - startedAt + endedAt - ranAt,
		rebuildNs: rebuiltAt - recordedAt,
		runNs: ranAt - runStartedAt,
		totalNs: endedAt - startedAt,
		ownerOperations: trace?.endOwnerOperations(),
	};
}

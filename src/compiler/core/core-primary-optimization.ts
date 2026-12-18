import type { ConstructedCoreCompilation } from "./core-compilation.ts";
import {
	CoreFunctionOptimizationResources,
	CoreFunctionOptimizationSession,
} from "./core-function-optimization-session.ts";
import type {
	CoreFunctionOptimizationPhaseRunner,
	CoreFunctionOptimizationSessionOptions,
} from "./core-function-optimization-session.ts";
import { verifyCoreFunction } from "./core-ir-verifier.ts";
import type { CoreFunctionId } from "./core-ir.ts";
import type {
	CoreOptimizationPhase,
	CoreOptimizationReportBuilder,
} from "./core-optimization-report.ts";
import type { CorePrimaryExecutionOptions } from "./core-primary-execution.ts";
import { CorePrimaryStaleProbe } from "./core-primary-probe.ts";
import { CORE_PRIMARY_PHASES, CorePrimaryTrace } from "./core-primary-trace.ts";
import type { CoreProgram } from "./core-store.ts";

interface CorePrimarySessionPlan {
	readonly session: "primary";
	readonly root: CoreProgram;
	readonly generation: number;
	readonly function: CoreFunctionId;
	readonly ordinal: number;
	readonly attempt: number;
}

interface CorePrimaryLoopOptions extends Omit<
	CoreFunctionOptimizationSessionOptions,
	"crossCallSession"
> {
	readonly trace?: CorePrimaryTrace;
	readonly execution?: CorePrimaryExecutionOptions;
}

function prepareCorePrimarySession(
	root: CoreProgram,
	functionId: CoreFunctionId,
	ordinal: number,
): CorePrimarySessionPlan {
	return {
		session: "primary",
		root,
		generation: root.generation,
		function: functionId,
		ordinal,
		attempt: 0,
	};
}

export function runCorePrimaryLoop(
	{ program, context }: ConstructedCoreCompilation,
	report: CoreOptimizationReportBuilder,
	resources: CoreFunctionOptimizationResources,
	options: CorePrimaryLoopOptions,
): void {
	const trace = options.trace;
	const execution = options.execution;
	const discardEvery = execution?.discardEvery;
	if (
		discardEvery !== undefined &&
		(execution?.mode !== "inline" ||
			!Number.isSafeInteger(discardEvery) ||
			discardEvery <= 0 ||
			trace !== undefined ||
			report.instrumentation !== "off")
	)
		throw new Error(
			"Core primary discard requires inline execution without a trace or optimizer reporting",
		);
	const now = execution?.now ?? (() => Date.now() * 1_000_000);
	const ownerTrace =
		trace ??
		(execution?.onSession === undefined && discardEvery === undefined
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
	const measurePhase: CoreFunctionOptimizationPhaseRunner = (phase, run) => {
		if (!report.collectsPhases) return run();
		const startedAt = Date.now();
		try {
			return run();
		} finally {
			phaseTimes.set(phase, (phaseTimes.get(phase) ?? 0) + Date.now() - startedAt);
		}
	};
	const runPhase: CoreFunctionOptimizationPhaseRunner =
		trace === undefined
			? measurePhase
			: (phase, run) => trace.phase(phase, () => measurePhase(phase, run));
	const privateStoreOptions =
		execution?.mode === "inline" ? { ...options, privatePrimaryStore: true } : undefined;
	const runSession = (
		plan: CorePrimarySessionPlan,
		sessionResources: CoreFunctionOptimizationResources,
		phase: CoreFunctionOptimizationPhaseRunner,
		privateStore = false,
	): void =>
		new CoreFunctionOptimizationSession(
			plan.root,
			context,
			report,
			sessionResources,
			plan.function,
			privateStore ? privateStoreOptions : options,
		).optimizePrimary(phase);
	const inlineResources =
		execution?.mode === "inline"
			? new CoreFunctionOptimizationResources(program, resources.privateRestIteration)
			: undefined;
	ownerTrace?.beginLoop(
		program,
		functionIds,
		trace?.probesStaleAnswers ? new CorePrimaryStaleProbe(program, context) : undefined,
	);
	try {
		for (let ordinal = 0; ordinal < functionIds.length; ordinal++) {
			const plan = prepareCorePrimarySession(program, functionIds[ordinal]!, ordinal);
			trace?.beginSession(plan.function);
			let commit: (() => void) | undefined;
			if (execution === undefined) {
				runSession(plan, resources, runPhase);
			} else {
				commit = runCorePrimaryAttempt(
					plan,
					execution,
					inlineResources,
					resources,
					ownerTrace,
					now,
					runPhase,
					runSession,
				);
			}
			commitCorePrimarySession(plan, trace, commit);
		}
	} finally {
		ownerTrace?.endLoop();
	}
	execution?.onLoop?.(now() - startedAt);
	for (const phase of CORE_PRIMARY_PHASES)
		report.recordPhase(phase, phaseTimes.get(phase) ?? 0);
}

function commitCorePrimarySession(
	plan: CorePrimarySessionPlan,
	trace: CorePrimaryTrace | undefined,
	commit: (() => void) | undefined,
): void {
	if (plan.root.generation !== plan.generation)
		throw new Error(`Core primary session ${plan.ordinal} crossed a generation barrier`);
	// In-place passes publish their version changes before the next phase.
	commit?.();
	trace?.endSession();
}

function runCorePrimaryAttempt(
	plan: CorePrimarySessionPlan,
	options: CorePrimaryExecutionOptions,
	inlineResources: CoreFunctionOptimizationResources | undefined,
	ownerResources: CoreFunctionOptimizationResources,
	trace: CorePrimaryTrace | undefined,
	now: () => number,
	runPhase: CoreFunctionOptimizationPhaseRunner,
	runSession: (
		plan: CorePrimarySessionPlan,
		resources: CoreFunctionOptimizationResources,
		runPhase: CoreFunctionOptimizationPhaseRunner,
		privateStore?: boolean,
	) => void,
): (() => void) | undefined {
	const startedAt = now();
	trace?.beginOwnerOperations(plan.function);
	if (inlineResources === undefined) {
		runSession(plan, ownerResources, runPhase);
		const runNs = now() - startedAt;
		const operations = trace?.endOwnerOperations();
		options.onSession?.({
			ordinal: plan.ordinal,
			function: plan.function,
			outcome: "serial",
			recordsNs: 0,
			rebuildNs: 0,
			stageNs: 0,
			relocateNs: 0,
			runNs,
			commitNs: 0,
			retryNs: 0,
			totalNs: now() - startedAt,
			ownerOperations: Object.fromEntries(operations ?? []),
			stagedOperations: {},
		});
		return undefined;
	}

	const program = plan.root;
	const committed = program.function(plan.function);
	const input = committed.functionRecord();
	const recordedAt = now();
	const working = program.rebuildFunctionRecord(input, committed);
	const rebuiltAt = now();
	options.verifyRoundTrip?.(input, working.functionRecord());
	const runStartedAt = now();
	const turn = program._withPrimaryFunction(
		committed,
		working,
		input,
		() => runSession(plan, inlineResources, runPhase, true),
		options.onSession === undefined ? undefined : now,
	);
	const ranAt = now();
	const operations = trace?.endOwnerOperations();
	const discard =
		options.discardEvery !== undefined &&
		(plan.ordinal + 1) % options.discardEvery === 0 &&
		operations?.size === 0;
	const resultStartedAt = now();
	const result = working.functionRecord();
	const recordsNs = recordedAt - startedAt + now() - resultStartedAt;
	return () => {
		const commitStartedAt = now();
		const publish = discard
			? undefined
			: program._preparePrimaryFunctionCommit(turn, result, () =>
					verifyCoreFunction(program, plan.function),
				);
		const preparedAt = now();
		const applied = publish?.() === true;
		if (!applied) {
			// A stale result cannot be replayed after charging shared proofs or changing
			// witnesses. These attempts run synchronously at their serial turn.
			if (!discard && (operations === undefined || operations.size > 0))
				throw new Error(`Core primary session ${plan.ordinal} lost its owner turn`);
			runSession({ ...plan, attempt: plan.attempt + 1 }, ownerResources, runPhase);
		}
		const commitElapsed = now() - commitStartedAt;
		options.onSession?.({
			ordinal: plan.ordinal,
			function: plan.function,
			outcome: discard ? "discarded" : applied ? "committed" : "retried",
			recordsNs,
			rebuildNs: rebuiltAt - recordedAt,
			stageNs: turn.writes.stageNs,
			relocateNs: discard ? 0 : preparedAt - commitStartedAt,
			runNs: ranAt - runStartedAt,
			commitNs: applied ? commitElapsed : 0,
			retryNs: applied ? 0 : now() - preparedAt,
			totalNs: now() - startedAt,
			ownerOperations: Object.fromEntries(operations ?? []),
			stagedOperations: Object.fromEntries(turn.writes.counts),
		});
	};
}

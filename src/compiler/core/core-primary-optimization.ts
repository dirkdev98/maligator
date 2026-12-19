import type { StaticDescription, StaticDescriptionId } from "../shared/static-values.ts";
import type {
	ConstructedCoreCompilation,
	CoreCompilationContext,
} from "./core-compilation.ts";
import {
	CoreFunctionOptimizationResources,
	CoreFunctionOptimizationSession,
} from "./core-function-optimization-session.ts";
import type {
	CoreFunctionOptimizationPhaseRunner,
	CoreFunctionOptimizationSessionOptions,
} from "./core-function-optimization-session.ts";
import { CoreFunctionRecordCodecError } from "./core-function-record-codec.ts";
import type { CoreFunctionRecord } from "./core-function-record.ts";
import { verifyCoreFunction } from "./core-ir-verifier.ts";
import type { CoreFunctionId } from "./core-ir.ts";
import type {
	CoreOptimizationPhase,
	CoreOptimizationReportBuilder,
} from "./core-optimization-report.ts";
import {
	captureCorePrimaryAttempt,
	corePrimaryReadChecker,
	decodeCorePrimaryAttempt,
	encodeCorePrimaryAttempt,
	restoreCorePrimaryAttempt,
} from "./core-primary-attempt-record.ts";
import type {
	CorePrimaryAttemptRecordMeasurement,
	CorePrimaryBlocker,
	CorePrimaryExecutionOptions,
	CorePrimaryFallbackStage,
	CorePrimaryHelperExecutor,
	CorePrimaryHelperMeasurement,
} from "./core-primary-execution.ts";
import type { CorePrimaryHelperSetup } from "./core-primary-helper.ts";
import { CorePrimaryStaleProbe } from "./core-primary-probe.ts";
import { CorePrimaryOwnerOnly, CorePrimaryReads } from "./core-primary-reads.ts";
import type { CorePrimaryFallback } from "./core-primary-reads.ts";
import { CORE_PRIMARY_PHASES, CorePrimaryTrace } from "./core-primary-trace.ts";
import type {
	CoreFunctionStore,
	CoreProgram,
	CoreProgramDataTables,
} from "./core-store.ts";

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
	const diagnose = execution?.diagnose === true;
	if (diagnose && (!canProject || discardEvery !== undefined))
		throw new Error(
			"Core primary blocker diagnosis requires isolated execution without forced discards",
		);
	const helper = execution?.helper;
	if (
		helper !== undefined &&
		(execution?.mode !== "ahead" || !canProject || diagnose || discardEvery !== undefined)
	)
		throw new Error(
			"The Core primary helper requires run-ahead isolation without a trace, diagnosis or discards",
		);
	const roundTrip = execution?.roundTripAttempts === true;
	if (roundTrip && (!canProject || diagnose || helper !== undefined))
		throw new Error(
			"Core primary attempt round trips require isolated execution without a trace, diagnosis or helper",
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
			const remote = new Map<number, CorePrimaryHelperDispatch>();
			const route =
				helper === undefined
					? undefined
					: new CorePrimaryHelperRoute(
							program,
							context,
							report.instrumentation,
							options,
							helper,
							now,
						);
			const verifyFor = (id: CoreFunctionId) => () =>
				verifyCoreFunction(
					program,
					id,
					{ stage: "pre-optimization" },
					context.facts.world,
				);
			const dispatchHere = (ordinal: number, after: number) => {
				const id = functionIds[ordinal]!;
				const times = new Map<CoreOptimizationPhase, number>();
				return dispatchCorePrimaryAttempt(
					program,
					id,
					after,
					after < ordinal - 1,
					execution,
					ownerTrace,
					now,
					times,
					() => runSession(id, measurePhase(times), privateResources, privateOptions),
					verifyFor(id),
				);
			};
			const dispatch = (ordinal: number, after: number) => {
				const sent = route?.dispatch(ordinal, after, functionIds[ordinal]!, now);
				if (sent !== undefined) remote.set(ordinal, sent);
				else pending.set(ordinal, dispatchHere(ordinal, after));
			};
			if (canProject)
				for (let next = 0; next < Math.min(lookahead, functionIds.length); next++)
					dispatch(next, -1);
			for (const [ordinal, id] of functionIds.entries()) {
				trace?.beginSession(id);
				if (canProject && lookahead === 0) dispatch(ordinal, ordinal - 1);
				let attempt = pending.get(ordinal);
				pending.delete(ordinal);
				const sent = remote.get(ordinal);
				remote.delete(ordinal);
				let helperMeasurement: CorePrimaryHelperMeasurement | undefined;
				if (sent !== undefined) {
					const joined = route!.join(
						ordinal,
						sent,
						now,
						execution.onSession !== undefined,
						verifyFor(id),
					);
					helperMeasurement = joined.measurement;
					// A refused attempt runs on the owner now, at its serial turn.
					attempt = joined.attempt ?? dispatchHere(ordinal, ordinal - 1);
				}
				const discarded =
					discardEvery !== undefined &&
					(ordinal + 1) % discardEvery === 0 &&
					attempt?.result !== undefined;
				const commitStartedAt = now();
				const trip =
					roundTrip &&
					!discarded &&
					attempt?.result !== undefined &&
					attempt.turn !== undefined
						? roundTripCorePrimaryAttempt(
								program,
								context,
								attempt,
								now,
								execution.onSession === undefined ? undefined : now,
							)
						: undefined;
				const settlement =
					trip?.inputChanged === true
						? INPUT_CHANGED
						: settleCorePrimaryAttempt(
								program,
								trip?.attempt ?? attempt,
								isolate,
								discarded,
								now,
								trip?.attempt === undefined ? undefined : verifyFor(id),
							);
				let ownerRunNs = 0;
				let ownerOperations = attempt?.ownerOperations;
				let retryOwnerOperations: ReadonlyMap<string, number> | undefined;
				if (settlement.applied) {
					for (const [phase, elapsed] of attempt!.times)
						phaseTimes.set(phase, (phaseTimes.get(phase) ?? 0) + elapsed);
					// The committed counts are serial's: the join recounted work it redid.
					const corrections = attempt!.reads.operationCorrections;
					if (ownerOperations !== undefined && corrections.size > 0) {
						const corrected = new Map(ownerOperations);
						for (const [kind, delta] of corrections)
							corrected.set(kind, (corrected.get(kind) ?? 0) + delta);
						ownerOperations = corrected;
					}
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
					recheckNs: attempt?.reads.recheckNs ?? 0,
					rechecks: attempt?.reads.rechecks ?? 0,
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
					...(diagnose
						? {
								blockers: settlement.blockers ?? [],
								blockersComplete: settlement.blockersComplete ?? true,
							}
						: {}),
					...(helperMeasurement === undefined ? {} : { helper: helperMeasurement }),
					...(trip === undefined
						? {}
						: {
								attemptRecord:
									trip.measurement.outcome === "uncacheable"
										? trip.measurement
										: {
												...trip.measurement,
												outcome: settlement.applied ? "restored" : "rejected",
											},
							}),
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
	readonly blockers?: ReadonlyArray<CorePrimaryBlocker>;
	readonly blockersComplete?: boolean;
}

function blockersAt(
	stage: CorePrimaryFallbackStage,
	reasons: ReadonlyArray<CorePrimaryFallback>,
): Array<CorePrimaryBlocker> {
	return reasons.map((reason) => ({ stage, reason }));
}

const INPUT_CHANGED: CorePrimarySettlement = {
	applied: false,
	validationNs: 0,
	commitNs: 0,
	relocateNs: 0,
	fallbackStage: "validation",
	fallbackReasons: ["function-input"],
};

/** `verify` checks a result the commit rebuilds, such as a decoded attempt's. */
function settleCorePrimaryAttempt(
	program: CoreProgram,
	attempt: CorePrimaryAttempt | undefined,
	isolate: boolean,
	discarded: boolean,
	now: () => number,
	verify?: () => void,
): CorePrimarySettlement {
	// A diagnostic attempt that stepped past blockers still meets validation and the
	// table-ID check, so the report sees what each later stage would add. It never
	// publishes.
	const stepped = attempt?.reads.blockers ?? [];
	if (attempt?.result === undefined || attempt.turn === undefined) {
		const abort = attempt?.abort ?? "instrumentation";
		return {
			applied: false,
			validationNs: 0,
			commitNs: 0,
			relocateNs: 0,
			fallbackStage: isolate ? "dispatch" : undefined,
			fallbackReasons: isolate ? [abort] : [],
			fallbackDetail: attempt?.abortDetail,
			blockers: blockersAt("dispatch", [
				...stepped,
				...(stepped.includes(abort) ? [] : [abort]),
			]),
			blockersComplete: false,
		};
	}
	if (discarded)
		return {
			applied: false,
			validationNs: 0,
			commitNs: 0,
			relocateNs: 0,
			fallbackStage: "validation",
			fallbackReasons: ["forced-discard"],
		};
	const { turn } = attempt;
	const writeConflict = (): Array<CorePrimaryBlocker> => {
		try {
			const conflict = program._primaryWriteConflict(turn);
			return conflict === undefined ? [] : [{ stage: "publication", reason: conflict }];
		} catch (error) {
			if (!(error instanceof Error)) throw error;
			return [{ stage: "publication", reason: "invalid-record" }];
		}
	};
	const startedAt = now();
	let validatedAt = startedAt;
	let failures: ReadonlyArray<CorePrimaryFallback> = [];
	let relocationFailure: CorePrimaryFallback | undefined;
	let relocateNs = 0;
	try {
		const publish = program._preparePrimaryFunctionCommit(
			turn,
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
		if (stepped.length > 0 || failures.length > 0) {
			const dispatchBlocked = stepped.length > 0;
			return {
				applied: false,
				validationNs,
				commitNs: 0,
				relocateNs: 0,
				fallbackStage: dispatchBlocked ? "dispatch" : "validation",
				fallbackReasons: dispatchBlocked ? stepped : failures,
				blockers: [
					...blockersAt("dispatch", stepped),
					...blockersAt("validation", failures),
					...(failures.length > 0
						? writeConflict()
						: blockersAt(
								"publication",
								relocationFailure === undefined ? [] : [relocationFailure],
							)),
				],
			};
		}
		const applied = publish?.() === true;
		const reasons: ReadonlyArray<CorePrimaryFallback> = applied
			? []
			: [relocationFailure ?? "function-input"];
		return {
			applied,
			validationNs,
			commitNs: now() - validatedAt,
			relocateNs,
			fallbackStage: applied ? undefined : "publication",
			fallbackReasons: reasons,
			blockers: blockersAt("publication", reasons),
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
			blockers: [
				...blockersAt("dispatch", stepped),
				...blockersAt("validation", failures),
				{ stage: "publication", reason: "invalid-record" },
			],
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
	readonly abortDetail?: string;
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
	pending: boolean,
	options: CorePrimaryExecutionOptions,
	trace: CorePrimaryTrace | undefined,
	now: () => number,
	times: ReadonlyMap<CoreOptimizationPhase, number>,
	run: () => void,
	verify: () => void,
): CorePrimaryAttempt {
	const startedAt = now();
	trace?.beginOwnerOperations(id);
	const committed = program.function(id);
	const input = committed.functionRecord();
	const recordedAt = now();
	const working = program.rebuildFunctionRecord(
		options.roundTripRecord?.(input) ?? input,
		committed,
		true,
	);
	const rebuiltAt = now();
	options.verifyRoundTrip?.(input, working.functionRecord());
	const measuredNow = options.onSession === undefined ? undefined : now;
	const reads = new CorePrimaryReads({
		now: measuredNow,
		pending,
		diagnose: options.diagnose,
		journal: options.roundTripAttempts,
	});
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
	let result: CoreFunctionRecord | undefined;
	let abortDetail: string | undefined;
	if (turn !== undefined) {
		try {
			result = program._recordVerifiedPrimaryFunctionResult(turn, verify);
		} catch (error) {
			if (!(error instanceof Error)) throw error;
			abort = "invalid-record";
			abortDetail = error.message;
		}
	}
	const endedAt = now();
	return {
		after,
		reads,
		times,
		turn,
		result,
		abort,
		abortDetail,
		dispatchNs: runStartedAt - startedAt + reads.ownerNs,
		recordsNs: recordedAt - startedAt,
		rebuildNs: rebuiltAt - recordedAt,
		runNs: endedAt - runStartedAt - reads.ownerNs,
		totalNs: endedAt - startedAt,
		ownerOperations: trace?.endOwnerOperations(),
	};
}

interface CorePrimaryAttemptTrip {
	/** The decoded attempt the join settles instead, when it has a data form. */
	readonly attempt?: CorePrimaryAttempt;
	/** The function changed since the attempt's input, so the session reruns. */
	readonly inputChanged?: boolean;
	readonly measurement: CorePrimaryAttemptRecordMeasurement;
}

/**
 * Encodes a finished attempt's data form and decodes it into the attempt the join settles
 * instead. The decoded reads must never accept what the attempt's closures reject: that
 * would make the data form a superset that commits stale answers.
 */
function roundTripCorePrimaryAttempt(
	program: CoreProgram,
	context: CoreCompilationContext,
	attempt: CorePrimaryAttempt,
	now: () => number,
	measuredNow: (() => number) | undefined,
): CorePrimaryAttemptTrip {
	const unmeasured = {
		bytes: 0,
		reads: 0,
		operations: 0,
		encodeNs: 0,
		decodeNs: 0,
		restoreNs: 0,
		crossCheckNs: 0,
	};
	const capture = captureCorePrimaryAttempt(attempt.turn!, attempt.result!, context);
	if (capture.kind === "uncacheable")
		return {
			measurement: {
				outcome: "uncacheable",
				reason: capture.reason,
				key: capture.key,
				...unmeasured,
			},
		};
	const startedAt = now();
	let bytes: Uint8Array;
	try {
		bytes = encodeCorePrimaryAttempt(capture.data);
	} catch (error) {
		if (!(error instanceof CoreFunctionRecordCodecError)) throw error;
		return {
			measurement: {
				outcome: "uncacheable",
				reason: "unencodable",
				key: error.message,
				...unmeasured,
			},
		};
	}
	const encodedAt = now();
	const data = decodeCorePrimaryAttempt(bytes);
	const decodedAt = now();
	const isCurrent = corePrimaryReadChecker(program, context);
	const dataStale = data.reads.some((read) => !isCurrent(read.data));
	const closureStale = attempt.reads.staleReadKinds();
	if (!dataStale && closureStale.length > 0)
		throw new Error(
			`Core primary attempt data accepted stale ${closureStale.join(", ")} reads of function ${data.function}`,
		);
	const checkedAt = now();
	const turn = restoreCorePrimaryAttempt(program, context, data, measuredNow);
	const restoredAt = now();
	return {
		...(turn === undefined
			? { inputChanged: true }
			: {
					attempt: {
						...attempt,
						turn,
						result: data.result,
						reads: turn.reads!,
					},
				}),
		measurement: {
			outcome: "restored",
			bytes: bytes.length,
			reads: data.reads.length,
			operations: data.writes.operations.length,
			encodeNs: encodedAt - startedAt,
			decodeNs: decodedAt - encodedAt,
			restoreNs: restoredAt - checkedAt,
			crossCheckNs: checkedAt - decodedAt,
			...(dataStale && closureStale.length === 0 ? { stricter: true } : {}),
		},
	};
}

interface CorePrimaryHelperDispatch {
	readonly after: number;
	readonly committed: CoreFunctionStore;
	readonly input: CoreFunctionRecord;
	readonly reads: CorePrimaryReads;
	readonly packNs: number;
	readonly postNs: number;
}

/**
 * The owner's side of the experimental one-helper route. It keeps the helper's tables and
 * descriptions at the owner's dispatch prefix and turns the helper's answers into ordinary
 * attempts: the store is rebuilt from the returned record, the staged writes are its
 * journal entries and version bumps, and the reads are the ones recorded at dispatch.
 */
class CorePrimaryHelperRoute {
	readonly #program: CoreProgram;
	readonly #executor: CorePrimaryHelperExecutor;
	#descriptions = 0;
	#tables: string;
	/** Owner time spent posting the setup. */
	readonly setupNs: number;

	constructor(
		program: CoreProgram,
		context: CoreCompilationContext,
		instrumentation: CorePrimaryHelperSetup["instrumentation"],
		options: CorePrimaryHelperSetup["options"],
		executor: CorePrimaryHelperExecutor,
		now: () => number,
	) {
		this.#program = program;
		this.#executor = executor;
		const startedAt = now();
		const { instructionSites: _lowering, ...facts } = context.facts;
		this.#tables = this.#tableShape();
		executor.post({
			kind: "setup",
			tables: this.#snapshot(),
			context: { facts, data: context.data },
			instrumentation,
			options: {
				verification: options.verification,
				optionalMaxRunsPerWorkItem: options.optionalMaxRunsPerWorkItem,
				benchmarkAblation: options.benchmarkAblation,
			},
		});
		this.setupNs = now() - startedAt;
	}

	#tableShape(): string {
		const program = this.#program;
		return [
			program.dataEpoch,
			program.stringConstants.length,
			program.bigintConstants.length,
			program.literalTemplateData.length,
			program.sourcePositionCount,
			program.globalCount,
		].join(":");
	}

	#snapshot(): CoreProgramDataTables {
		const program = this.#program;
		return {
			stringConstants: program.stringConstants,
			bigintConstants: program.bigintConstants,
			literalTemplateData: program.literalTemplateData,
			sourcePositions: program.sourcePositions,
			globalCount: program.globalCount,
		};
	}

	/** Sends the attempt of `id` to the helper, unless it needs owner state it can't see. */
	dispatch(
		ordinal: number,
		after: number,
		id: CoreFunctionId,
		now: () => number,
	): CorePrimaryHelperDispatch | undefined {
		const program = this.#program;
		const committed = program._primaryCommittedFunction(id)!;
		// The witness has no transferable form yet; the helper's copy would start without it.
		if (committed._staticValueWitness() !== undefined) return undefined;
		const startedAt = now();
		const input = committed.functionRecord();
		const reads = new CorePrimaryReads({ pending: after < ordinal - 1 });
		program._recordPrimaryHelperDispatch(committed, reads);
		const descriptions: Array<StaticDescription> = [];
		const count = program.staticDescriptionCount;
		if (count > this.#descriptions) {
			const interner = program.staticDescriptions;
			for (let next = this.#descriptions; next < count; next++)
				descriptions.push(interner.description(next as StaticDescriptionId));
			this.#descriptions = count;
		}
		const shape = this.#tableShape();
		const tables = shape === this.#tables ? undefined : this.#snapshot();
		this.#tables = shape;
		const packedAt = now();
		this.#executor.post({
			kind: "attempt",
			ordinal,
			input,
			descriptions,
			...(tables === undefined ? {} : { tables }),
		});
		return {
			after,
			committed,
			input,
			reads,
			packNs: packedAt - startedAt,
			postNs: now() - packedAt,
		};
	}

	/** Receives the helper's answer for `ordinal`; a refusal leaves `attempt` undefined. */
	join(
		ordinal: number,
		sent: CorePrimaryHelperDispatch,
		now: () => number,
		measured: boolean,
		verify: () => void,
	): { attempt?: CorePrimaryAttempt; measurement: CorePrimaryHelperMeasurement } {
		const receiveStartedAt = now();
		const { result: answer, waitNs } = this.#executor.receive(now);
		const receivedAt = now();
		if (answer.ordinal !== ordinal)
			throw new Error(`Core primary helper answered ${answer.ordinal} before ${ordinal}`);
		const base = {
			helperNs: answer.runNs,
			...(answer.setupNs === undefined
				? {}
				: { setup: { ownerNs: this.setupNs, helperNs: answer.setupNs } }),
			packNs: sent.packNs,
			postNs: sent.postNs,
			waitNs,
			receiveNs: receivedAt - receiveStartedAt - waitNs,
		};
		if (answer.kind === "refused")
			return {
				measurement: {
					result: "refused",
					reason: answer.reason,
					detail: answer.detail,
					edited: false,
					...base,
					rebuildNs: 0,
					verifyNs: 0,
				},
			};
		const program = this.#program;
		let turn: CorePrimaryAttempt["turn"];
		let result: CoreFunctionRecord | undefined;
		let abort: CorePrimaryFallback | undefined;
		let abortDetail: string | undefined;
		try {
			turn = program._primaryHelperTurn(
				sent.committed,
				sent.input,
				answer.record,
				answer.changes,
				sent.reads,
				measured ? now : undefined,
			);
		} catch (error) {
			if (!(error instanceof Error)) throw error;
			abort = "invalid-record";
			abortDetail = error.message;
		}
		const rebuiltAt = now();
		if (turn !== undefined) {
			try {
				result = program._recordVerifiedPrimaryFunctionResult(turn, verify);
			} catch (error) {
				if (!(error instanceof Error)) throw error;
				abort = "invalid-record";
				abortDetail = error.message;
			}
		}
		const verifiedAt = now();
		return {
			attempt: {
				after: sent.after,
				reads: sent.reads,
				times: new Map(answer.phases),
				turn,
				result,
				abort,
				abortDetail,
				dispatchNs: sent.packNs + sent.postNs,
				recordsNs: 0,
				rebuildNs: rebuiltAt - receivedAt,
				runNs: answer.runNs,
				totalNs: sent.packNs + sent.postNs + verifiedAt - receiveStartedAt,
				ownerOperations: undefined,
			},
			measurement: {
				result: "result",
				edited: answer.changes.length > 0,
				...base,
				rebuildNs: rebuiltAt - receivedAt,
				verifyNs: verifiedAt - rebuiltAt,
			},
		};
	}
}

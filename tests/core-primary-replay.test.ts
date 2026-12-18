import { expect, it } from "vitest";
import {
	DEFAULT_PARAMETERS,
	REPLAY_SCHEDULES,
	checkSerialReproduction,
	lowerBound,
	parsePrimaryTrace,
	readPrimaryAheadCosts,
	readReplayTransferCosts,
	replayPrimaryAhead,
	replayPrimaryTrace,
} from "../scripts/core-primary-replay.ts";
import type {
	ReplayModel,
	ReplayParameters,
	ReplaySchedule,
	SerialReference,
} from "../scripts/core-primary-replay.ts";

const PHASES = [
	"post-barrier-local-optimization",
	"advanced-cfg-optimization",
	"proof-and-representation-optimization",
	"memory-and-provenance-optimization",
	"late-local-cleanup",
];

interface SyntheticSession {
	readonly ns: number;
	readonly serial?: string;
	readonly localRejections?: number;
	readonly cellQueryWriter?: number;
	/** Probe record: closed cells whose answer this session changed. */
	readonly changedCells?: ReadonlyArray<string>;
	/** Probe record: earlier ordinals the pre-session body names. */
	readonly declared?: ReadonlyArray<number>;
}

/** Builds a schema 1 trace whose function ids differ from the ordinals. */
function traceText(
	sessions: ReadonlyArray<SyntheticSession>,
	gapNs = 0,
	probed = false,
): string {
	const primaryNs = sessions.reduce((sum, session) => sum + session.ns, 0) + gapNs;
	const lines: Array<object> = [
		{
			kind: "header",
			schema: 1,
			host: "node",
			functions: sessions.length,
			phases: PHASES,
			clock: "test",
		},
		{ kind: "loop", beforeNs: 0, primaryNs, afterNs: 0 },
	];
	sessions.forEach((session, ordinal) => {
		if (session.cellQueryWriter !== undefined)
			lines.push({
				kind: "query",
				session: ordinal,
				op: "cell",
				key: `global:${ordinal}`,
				requested: null,
				answer: "absent",
				writerOrdinals: [session.cellQueryWriter],
				analyzed: [],
			});
		const event =
			session.serial === undefined ? null : { phase: PHASES[0], pass: null, atNs: 0 };
		lines.push({
			kind: "session",
			ordinal,
			function: ordinal + 100,
			name: null,
			size: { before: { instructions: 10 }, after: { instructions: 10 } },
			phaseNs: [session.ns, 0, 0, 0, 0],
			totalNs: session.ns,
			reads: [],
			sharedWriteCounts: {},
			published: { mask: 1, versions: [] },
			queries: { local: session.localRejections ?? 0, memoHit: 0, shared: 0, denied: 0 },
			sharedNs: 0,
			firstSerial: event === null ? null : { reason: session.serial, ...event },
			serial: event === null ? {} : { [session.serial!]: event },
			...(probed
				? {
						probe: {
							changedCells: session.changedCells ?? [],
							changedCapturedKinds: [],
							consultsCapturedKinds: false,
							loadedCapturedCells: [],
							changedLexicalSlots: [],
							consultsValueKinds: false,
							lexicalSlots: [],
							declaredOrdinals: session.declared ?? [],
						},
					}
				: {}),
		});
	});
	lines.push({
		kind: "summary",
		budgets: {
			proof: { visits: 0, limit: 65536 },
			precheck: { visits: 0, limit: 65536 },
		},
	});
	return lines.map((line) => JSON.stringify(line)).join("\n");
}

function referenceFor(text: string): SerialReference {
	const trace = parsePrimaryTrace(text);
	const primaryNs = trace.sessions.reduce((sum, session) => sum + session.totalNs, 0);
	return { label: "test", wallNs: primaryNs * 10, phaseNs: undefined, primaryNs };
}

it("replays the serial loop in original order and time with one participant", () => {
	const text = traceText(
		[
			{ ns: 3e6 },
			{ ns: 1e6, serial: "shared-static-cell-query", cellQueryWriter: 0 },
			{ ns: 2e6 },
		],
		3_000,
	);
	const trace = parsePrimaryTrace(text);
	expect(checkSerialReproduction(trace, DEFAULT_PARAMETERS).replayNs).toBe(
		trace.loop.primaryNs,
	);
});

it("refuses a trace whose loop spends more than the tolerance outside sessions", () => {
	const trace = parsePrimaryTrace(traceText([{ ns: 1e6 }, { ns: 1e6 }], 1e6));
	expect(() => checkSerialReproduction(trace, DEFAULT_PARAMETERS)).toThrow(
		/outside sessions/,
	);
});

it("keeps a session with a shared query on the owner in model A but not one with only local rejections", () => {
	const text = traceText([
		{ ns: 1e6 },
		{ ns: 1e6, serial: "shared-static-cell-query", cellQueryWriter: 0 },
		{ ns: 1e6, localRejections: 3 },
	]);
	const report = replayPrimaryTrace(
		parsePrimaryTrace(text),
		referenceFor(text),
		DEFAULT_PARAMETERS,
		{
			sensitivity: false,
		},
	);
	expect(report.modelA.eligibleSessions).toBe(2);
});

it.each([
	{
		name: "work per participant",
		work: [3, 3, 3, 3, 3, 3, 3, 3],
		edges: undefined,
		expected: {
			perParticipantNs: 12,
			ownerNs: 0,
			chainNs: 3,
			largestNs: 3,
			boundNs: 12,
			binding: "work",
		},
	},
	{
		name: "dependency chain",
		work: [3, 3, 3, 1],
		edges: [[], [0], [1], []],
		expected: {
			perParticipantNs: 5,
			ownerNs: 0,
			chainNs: 9,
			largestNs: 3,
			boundNs: 9,
			binding: "chain",
		},
	},
])(
	"bounds the loop by the largest of its four terms when $name binds",
	({ work, edges, expected }) => {
		const bound = lowerBound(
			work,
			0,
			work.map(() => false),
			edges,
			2,
		);
		expect(bound).toMatchObject(expected);
	},
);

const IDEAL_TOLERANCE = 0.05;
const CONTROL_SESSIONS = 1024;
const CONTROL_SESSION_NS = 1e6;
const CONTROL_LOOKAHEAD = 32;

const ZERO_COSTS: ReplayParameters = {
	...DEFAULT_PARAMETERS,
	dispatchNs: 0,
	batchNs: 0,
	transferNsPerInstruction: 0,
	factNs: 0,
	validationNsPerFact: 0,
	commitNs: 0,
	appendMergeNs: 0,
	ownerSetupNs: 0,
	workerSetupNs: 0,
	gcCoresPerParticipant: 0,
	bandwidthSlowdownPerParticipant: 0,
	lookahead: CONTROL_LOOKAHEAD,
};

/** Every model and schedule at four participants, without costs or contention. */
function controlRuns(sessions: ReadonlyArray<SyntheticSession>) {
	const text = traceText(sessions, 0, true);
	return replayPrimaryTrace(parsePrimaryTrace(text), referenceFor(text), ZERO_COSTS, {
		sensitivity: false,
	}).runs.filter((run) => run.participants === 4);
}

function equalSessions(): Array<SyntheticSession> {
	return Array.from({ length: CONTROL_SESSIONS }, () => ({ ns: CONTROL_SESSION_NS }));
}

it("reaches the ideal four-way time on equal independent sessions with every schedule", () => {
	const ideal = (CONTROL_SESSIONS * CONTROL_SESSION_NS) / 4;
	const runs = controlRuns(equalSessions());
	expect(new Set(runs.map((run) => run.schedule))).toEqual(new Set(REPLAY_SCHEDULES));
	for (const run of runs)
		expect(run.loopNs, `${run.model} ${run.schedule}`).toBeLessThanOrEqual(
			ideal * (1 + IDEAL_TOLERANCE),
		);
});

it("balances by weight the costs that interleaving piles onto one participant", () => {
	const sessions = Array.from({ length: CONTROL_SESSIONS }, (_, ordinal) => ({
		ns: ordinal % 4 === 0 ? 7 * CONTROL_SESSION_NS : CONTROL_SESSION_NS,
	}));
	const ideal = sessions.reduce((sum, session) => sum + session.ns, 0) / 4;
	const runs = controlRuns(sessions);
	const loop = (schedule: ReplaySchedule) =>
		runs.find((run) => run.model === "A" && run.schedule === schedule)!.loopNs;
	const tolerance = 0.1;
	expect(loop("weighted-groups")).toBeLessThanOrEqual(ideal * (1 + tolerance));
	expect(loop("interleaved-groups")).toBeGreaterThan(ideal * (1 + tolerance));
});

it("holds the loop for a dominant session plus the work outside its window", () => {
	const sessions = equalSessions();
	const dominantNs = (CONTROL_SESSIONS * CONTROL_SESSION_NS) / 2;
	sessions[CONTROL_SESSIONS / 2] = { ns: dominantNs };
	// Only the sessions inside the window on either side can run beside the dominant one.
	const outside = CONTROL_SESSIONS - 1 - 2 * (CONTROL_LOOKAHEAD - 1);
	const windowBound = dominantNs + (outside * CONTROL_SESSION_NS) / 4;
	for (const run of controlRuns(sessions)) {
		expect(run.loopNs, `${run.model} ${run.schedule}`).toBeGreaterThanOrEqual(
			windowBound,
		);
		expect(run.loopNs, `${run.model} ${run.schedule}`).toBeLessThanOrEqual(
			windowBound * (1 + IDEAL_TOLERANCE),
		);
	}
});

/** Each session reads a cell its predecessor changes, so none can run ahead. */
function chainSessions(): Array<SyntheticSession> {
	return Array.from({ length: CONTROL_SESSIONS }, (_, ordinal) => ({
		ns: CONTROL_SESSION_NS,
		...(ordinal === 0
			? {}
			: { serial: "shared-static-cell-query", cellQueryWriter: ordinal - 1 }),
		changedCells: [`global:${ordinal + 1}`],
	}));
}

// B-no-retry assumes every validation passes and B-estimated that an answer whose recorded
// class never changes stays valid, so both see no chain.
const STALE_BLIND_MODELS: ReadonlyArray<ReplayModel> = ["B-no-retry", "B-estimated"];

it("saves nothing on a chain of dependent sessions with any schedule", () => {
	const serialNs = CONTROL_SESSIONS * CONTROL_SESSION_NS;
	for (const run of controlRuns(chainSessions()))
		if (!STALE_BLIND_MODELS.includes(run.model))
			expect(run.loopNs, `${run.model} ${run.schedule}`).toBeGreaterThanOrEqual(serialNs);
});

it("waits for a chain under dependency-aware dispatch instead of rerunning it", () => {
	const runs = controlRuns(chainSessions()).filter((run) => run.model === "B-retry");
	const retries = (schedule: ReplaySchedule) =>
		runs.find((run) => run.schedule === schedule)!.result.retries;
	expect(retries("largest-ready-first")).toBeGreaterThan(0);
	expect(retries("dependency-aware")).toBe(0);
});

/**
 * A long first session, then a writer and three readers of cells it may change. Workers
 * start while the first session runs, so the readers are dispatched before the writer
 * commits.
 */
function writerAndReaders(
	writer: Partial<SyntheticSession>,
	reader: Partial<SyntheticSession> = {},
): string {
	return traceText(
		[
			{ ns: 400e6 },
			{ ns: 10e6, ...writer },
			...[2, 3, 4].map((): SyntheticSession => ({
				ns: 10e6,
				cellQueryWriter: 1,
				...reader,
			})),
		],
		0,
		true,
	);
}

function retriesAtFour(text: string, model: string): number {
	const report = replayPrimaryTrace(
		parsePrimaryTrace(text),
		referenceFor(text),
		DEFAULT_PARAMETERS,
		{
			sensitivity: false,
		},
	);
	return report.runs.find(
		(run) =>
			run.model === model &&
			run.schedule === "largest-ready-first" &&
			run.participants === 4,
	)!.result.retries;
}

it("reruns only the sessions whose queried cell a session in their window changed", () => {
	const text = writerAndReaders({ changedCells: ["global:3"] });
	expect(retriesAtFour(text, "B-retry-bound")).toBe(3);
	expect(retriesAtFour(text, "B-retry")).toBe(1);
});

it("lets B-declared wait for a declared writer instead of rerunning its readers", () => {
	const text = writerAndReaders(
		{ changedCells: ["global:2", "global:3", "global:4"] },
		{ declared: [1] },
	);
	expect(retriesAtFour(text, "B-retry")).toBe(3);
	expect(retriesAtFour(text, "B-declared")).toBe(0);
});

/** Three run-ahead attempts; the middle one consumed a stale read and fell back. */
function staleAttemptReplay(transfer?: Parameters<typeof replayPrimaryAhead>[4]) {
	const text = traceText([{ ns: 3e6 }, { ns: 3e6 }, { ns: 3e6 }]);
	const measurements = readPrimaryAheadCosts(
		JSON.stringify({
			primary: { host: "node", isolation: "ahead:4" },
			primaryCosts: {
				sessions: [0, 1, 2].map((ordinal) => ({
					ordinal,
					function: ordinal + 100,
					dispatchedAfter: -1,
					outcome: ordinal === 1 ? "retried" : "committed",
					fallbackStage: ordinal === 1 ? "validation" : undefined,
					fallbackReasons: ordinal === 1 ? ["static-cell-budget"] : [],
					dispatchNs: 10,
					projectionNs: 5,
					runNs: 100,
					validationNs: 30,
					commitNs: ordinal === 1 ? 0 : 20,
					projectedReads: { "static-cell": 1 },
				})),
			},
		}),
	);
	const report = replayPrimaryAhead(
		parsePrimaryTrace(text),
		referenceFor(text),
		measurements,
		{
			...DEFAULT_PARAMETERS,
			bandwidthSlowdownPerParticipant: 0,
			batchNs: 0,
			factNs: 0,
			transferNsPerInstruction: 0,
			ownerSetupNs: 0,
			workerSetupNs: 0,
		},
		transfer,
	);
	return report;
}

it("prices and retries a run-ahead attempt that consumed a stale read", () => {
	const report = staleAttemptReplay();
	const run = report.runs.find(
		(run) => run.participants === 4 && run.schedule === "dynamic-batches",
	)!;
	expect(report.eligibleNs).toBe(6e6);
	expect(report.fallbacks).toEqual({ "static-cell-budget": 1 });
	expect(run.result).toMatchObject({
		retries: 1,
		wastedNs: 95,
		owner: { rerunNs: 3e6, commitNs: 80, prepNs: 30 },
	});
});

it("charges measured transfer costs in place of the per-instruction price", () => {
	const transfer = readReplayTransferCosts(
		JSON.stringify({
			sessions: [0, 1, 2].map((ordinal) => ({
				ordinal,
				ownerInNs: 1_000,
				workerInNs: 0,
				workerOutNs: 0,
				ownerOutNs: 10_000,
			})),
		}),
	);
	const dynamic = (report: ReturnType<typeof staleAttemptReplay>) =>
		report.runs.find(
			(run) => run.participants === 4 && run.schedule === "dynamic-batches",
		)!.result;
	const before = dynamic(staleAttemptReplay());
	const after = dynamic(staleAttemptReplay(transfer));
	expect(after.workerSessions).toBeGreaterThan(0);
	expect(after.owner.prepNs - before.owner.prepNs).toBe(1_000 * after.workerSessions);
	expect(after.owner.commitNs - before.owner.commitNs).toBe(
		10_000 * after.workerSessions,
	);
});

it("rejects transfer costs with a negative or missing side", () => {
	expect(() =>
		readReplayTransferCosts(
			JSON.stringify({
				sessions: [{ ordinal: 0, ownerInNs: -1, workerInNs: 0, workerOutNs: 0 }],
			}),
		),
	).toThrow("mismatched transfer cost at ordinal 0");
});

it("runs a fallen-back attempt on the owner at its turn under dependency-aware dispatch", () => {
	const run = staleAttemptReplay().runs.find(
		(run) => run.participants === 4 && run.schedule === "dependency-aware",
	)!;
	expect(run.result).toMatchObject({
		retries: 0,
		wastedNs: 0,
		headSessions: 2,
		workerSessions: 1,
	});
});

it("rejects cost samples that name a different function from the serial trace", () => {
	const text = traceText([{ ns: 100 }]);
	const measurements = readPrimaryAheadCosts(
		JSON.stringify({
			primary: { host: "node", isolation: "ahead:4" },
			primaryCosts: { sessions: [{ ordinal: 0, function: 999 }] },
		}),
	);
	expect(() =>
		replayPrimaryAhead(parsePrimaryTrace(text), referenceFor(text), measurements),
	).toThrow("mismatched run-ahead record at ordinal 0");
});

it.each(["interleaved-groups", "weighted-groups"] as const)(
	"keeps %s inside the measured dispatch window",
	(schedule) => {
		const text = traceText(Array.from({ length: 32 }, () => ({ ns: 1e6 })));
		const lookahead = 4;
		const measurements = readPrimaryAheadCosts(
			JSON.stringify({
				primary: { host: "node", isolation: `ahead:${lookahead}` },
				primaryCosts: {
					sessions: Array.from({ length: 32 }, (_, ordinal) => ({
						ordinal,
						function: ordinal + 100,
						dispatchedAfter: Math.max(-1, ordinal - lookahead),
						outcome: "committed",
						fallbackReasons: [],
						dispatchNs: 10,
						projectionNs: 5,
						runNs: 1e6,
						validationNs: 30,
						commitNs: 20,
						projectedReads: {},
					})),
				},
			}),
		);
		const report = replayPrimaryAhead(
			parsePrimaryTrace(text),
			referenceFor(text),
			measurements,
			{ ...DEFAULT_PARAMETERS, workerSetupNs: 0, ownerSetupNs: 0 },
		);
		const fixed = report.runs.find(
			(run) => run.participants === 4 && run.schedule === schedule,
		)!;
		expect(fixed.result.workerSessions).toBeGreaterThan(0);
		expect(fixed.result.maxStaged).toBeLessThanOrEqual(lookahead);
	},
);

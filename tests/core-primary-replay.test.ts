import { expect, it } from "vitest";
import {
	DEFAULT_PARAMETERS,
	checkSerialReproduction,
	lowerBound,
	parsePrimaryTrace,
	readPrimaryAheadCosts,
	replayPrimaryAhead,
	replayPrimaryTrace,
} from "../scripts/core-primary-replay.ts";
import type { SerialReference } from "../scripts/core-primary-replay.ts";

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

it("prices and retries a run-ahead attempt that consumed a stale read", () => {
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
	);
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

it("keeps fixed replay groups inside the measured dispatch window", () => {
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
		(run) => run.participants === 4 && run.schedule === "fixed-groups",
	)!;
	expect(fixed.result.workerSessions).toBeGreaterThan(0);
	expect(fixed.result.maxStaged).toBeLessThanOrEqual(lookahead);
});

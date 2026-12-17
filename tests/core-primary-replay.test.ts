import { expect, it } from "vitest";
import {
	DEFAULT_PARAMETERS,
	checkSerialReproduction,
	lowerBound,
	parsePrimaryTrace,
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
}

/** Builds a schema 1 trace whose function ids differ from the ordinals. */
function traceText(sessions: ReadonlyArray<SyntheticSession>, gapNs = 0): string {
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

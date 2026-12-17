import { expect, it } from "vitest";
import {
	diffPrimaryTraces,
	readPrimaryDiffTrace,
} from "../scripts/core-primary-trace-diff.ts";

function session(ordinal: number, id: number, name: string) {
	return {
		kind: "session",
		ordinal,
		function: id,
		name,
		size: { before: { instructions: 10 }, after: { instructions: 10 } },
		phaseNs: [100, 100, 100, 100, 100],
		totalNs: 500,
		sharedNs: 0,
		changeSets: 0,
		edits: 0,
		queries: { local: 0, memoHit: 0, shared: 0, denied: 0 },
		published: { revisions: 0, mask: 0, versions: [] },
	};
}

function trace(sessions: Array<object>, events: Array<object> = []) {
	const budget = { visits: 0, limit: 65536, firstBind: null, firstDenial: null };
	return readPrimaryDiffTrace(
		[
			{
				kind: "header",
				schema: 1,
				host: "node",
				functions: sessions.length,
				phases: [
					"post-barrier-local-optimization",
					"advanced-cfg-optimization",
					"proof-and-representation-optimization",
					"memory-and-provenance-optimization",
					"late-local-cleanup",
				],
			},
			{ kind: "loop", beforeNs: 0, primaryNs: sessions.length * 500, afterNs: 0 },
			...events,
			...sessions,
			{
				kind: "summary",
				sessions: sessions.length,
				budgets: { proof: budget, precheck: budget },
			},
		].map((record) => JSON.stringify(record)),
	);
}

function query(ordinal: number, owner: number, answer: "proved" | "absent") {
	return {
		kind: "query",
		session: ordinal,
		seq: 0,
		phase: "memory-and-provenance-optimization",
		pass: "resolve-known-operations",
		op: "cell",
		key: `captured:${owner}:0`,
		requested: null,
		answer,
		result: "memo-hit",
		writers: [owner],
		readers: 1,
		analyzed: [],
		visits: { proof: [0, 0], precheck: [0, 0] },
		ns: 20,
	};
}

it("matches sessions and their cell references when an insertion shifts ordinals and IDs", async () => {
	const before = await trace([session(0, 10, "run")], [query(0, 10, "proved")]);
	const after = await trace(
		[session(0, 10, "newHelper"), session(1, 21, "run")],
		[query(1, 21, "proved")],
	);
	const diff = diffPrimaryTraces(before, after);

	expect(diff.addedSessions.map(({ name }) => name)).toEqual(["newHelper"]);
	expect(diff.removedSessions).toEqual([]);
	expect(diff.queryChanges).toEqual([]);
});

it("reports the before and after answers for a matched static-cell query", async () => {
	const before = await trace([session(0, 10, "run")], [query(0, 10, "proved")]);
	const after = await trace([session(0, 10, "run")], [query(0, 10, "absent")]);

	expect(diffPrimaryTraces(before, after).queryChanges).toMatchObject([
		{
			before: { key: "captured:10:0", answer: "proved" },
			after: { key: "captured:10:0", answer: "absent" },
		},
	]);
});

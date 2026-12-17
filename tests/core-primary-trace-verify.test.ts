import { expect, it } from "vitest";
import { verifyPrimaryTrace } from "../scripts/core-primary-trace-verify.ts";
import { CORE_PRIMARY_PHASES } from "../src/compiler/core/core-primary-trace.ts";

const first = {
	kind: "session",
	ordinal: 0,
	function: 0,
	phaseNs: [1000, 1000, 1000, 1000, 1000],
	totalNs: 6000,
};

function verify(
	events: ReadonlyArray<object>,
	mode: "serial" | "dispatcher" = "serial",
	functions = 1,
	phaseVisits = Array<number>(functions).fill(CORE_PRIMARY_PHASES.length),
) {
	const primary = { host: "node", functions, phaseVisits, mode, reuse: "forced-miss" };
	const trace = [
		{ kind: "header", schema: 1, host: "node", functions, phases: CORE_PRIMARY_PHASES },
		{ kind: "loop", beforeNs: 50, primaryNs: 20_000, afterNs: 100 },
		...events,
		{ kind: "summary", sessions: functions, primaryNs: 20_000 },
	];
	return verifyPrimaryTrace(
		trace.map((event) => JSON.stringify(event)).join("\n"),
		JSON.stringify({ primary }),
	);
}

it("rejects a primary session that skipped one phase", () => {
	expect(() =>
		verify([{ ...first, phaseNs: [1000, 1000, 0, 1000, 1000] }], "serial", 1, [4]),
	).toThrow(/missing one of its five primary phases/);
});

it("accepts a measured zero when the driver observed all phases", () => {
	expect(verify([{ ...first, phaseNs: [1000, 1000, 0, 1000, 1000] }])).toMatchObject({
		sessions: 1,
	});
});

it("rejects a second record for an already completed session", () => {
	expect(() => verify([first, first], "serial", 2)).toThrow(
		/expected session for function 1 in primary order/,
	);
});

it("rejects a trace that omits an entire function from the run", () => {
	expect(() => verify([first], "serial", 2)).toThrow(
		/accounts for 1 of 2 primary sessions/,
	);
});

it("rejects an idle worker reported as useful", () => {
	expect(() =>
		verify(
			[
				{ ...first, worker: "active", reuse: "miss" },
				{ kind: "worker", id: "active", usefulSessions: 1, usefulNs: 6000 },
				{ kind: "worker", id: "idle", usefulSessions: 1, usefulNs: 6000 },
			],
			"dispatcher",
		),
	).toThrow(/worker idle claims useful work/);
});

it("rejects a reuse hit while reuse is forced to miss", () => {
	expect(() =>
		verify(
			[
				{ ...first, worker: "active", reuse: "hit" },
				{ kind: "worker", id: "active", usefulSessions: 0, usefulNs: 0 },
			],
			"dispatcher",
		),
	).toThrow(/reuse hit while reuse was forced to miss/);
});

it("accepts an idle worker with no attributed useful work", () => {
	expect(
		verify(
			[
				{ ...first, worker: "active", reuse: "miss" },
				{ kind: "worker", id: "active", usefulSessions: 1, usefulNs: 6000 },
				{ kind: "worker", id: "idle", usefulSessions: 0, usefulNs: 0 },
			],
			"dispatcher",
		),
	).toMatchObject({ sessions: 1, workers: 2 });
});

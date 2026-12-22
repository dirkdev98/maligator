import { setTimeout } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { runTest262Queue, shuffleTest262Order } from "../src/test262/queue.ts";
import type { Test262CaseOutcome, Test262Participant } from "../src/test262/queue.ts";

type Behavior =
	| "pass"
	| "fail"
	| "hang"
	| "lost"
	| "lost-once"
	| "external-kill"
	| "compiler-exception";

/** Fake participants driven by each case's name; `started` counts fresh workers. */
function fleet(behaviors: Record<string, Behavior>) {
	const attempts = new Map<string, number>();
	const state = { started: 0, terminated: 0, concurrent: 0, maxConcurrent: 0 };
	const start = (): Test262Participant<string, { worker: number }> => {
		const worker = ++state.started;
		let alive = true;
		const { promise: terminated, resolve: release } = Promise.withResolvers<void>();
		return {
			async run(item, compiled): Promise<Test262CaseOutcome<{ worker: number }>> {
				const attempt = (attempts.get(item) ?? 0) + 1;
				attempts.set(item, attempt);
				state.concurrent++;
				state.maxConcurrent = Math.max(state.maxConcurrent, state.concurrent);
				try {
					await setTimeout(1);
					const behavior = behaviors[item] ?? "pass";
					// Like a worker thread, a hung case ends only when the runner terminates it.
					if (behavior === "hang") {
						await terminated;
						return { kind: "infrastructure", cause: "worker-lost", detail: "terminated" };
					}
					if (
						behavior === "lost" ||
						(behavior === "lost-once" && attempt === 1) ||
						behavior === "external-kill"
					)
						return {
							kind: "infrastructure",
							cause: behavior === "external-kill" ? "external-kill" : "worker-lost",
							detail: `${item} attempt ${attempt}`,
						};
					compiled();
					if (behavior === "compiler-exception")
						return {
							kind: "observed",
							observation: { verdict: "COMPILER_CRASHED", layer: "emit" },
							recycle: true,
						};
					return {
						kind: "observed",
						observation:
							behavior === "fail"
								? { verdict: "FAILED", layer: "runtime" }
								: { verdict: "PASSED", actual: { phase: "completion" } },
						measurements: { worker },
					};
				} finally {
					state.concurrent--;
				}
			},
			terminate() {
				if (alive) state.terminated++;
				alive = false;
				release();
				return Promise.resolve();
			},
		};
	};
	return { start, state, attempts };
}

const verdicts = (
	results: ReadonlyArray<{ item: string; observation: { verdict: string } }>,
) =>
	Object.fromEntries(
		[...results]
			.sort((left, right) => left.item.localeCompare(right.item))
			.map(({ item, observation }) => [item, observation.verdict]),
	);

describe("Test262 case queue", () => {
	it("turns a compile deadline into a timeout verdict and keeps running", async () => {
		const { start, state } = fleet({ b: "hang" });
		const { results, notRun } = await runTest262Queue({
			items: ["a", "b", "c", "d"],
			participants: 2,
			compileDeadlineMs: 50,
			start,
		});
		expect(verdicts(results)).toEqual({
			a: "PASSED",
			b: "TIMEOUT",
			c: "PASSED",
			d: "PASSED",
		});
		expect(results.find(({ item }) => item === "b")!.observation).toMatchObject({
			layer: "timeout",
			actual: { phase: "compile" },
		});
		expect(notRun).toEqual([]);
		expect(state.terminated).toBe(state.started);
	});

	it("replaces a worker after a compiler exception without rerunning the case", async () => {
		const { start, state, attempts } = fleet({ b: "compiler-exception" });
		const { results } = await runTest262Queue({
			items: ["a", "b", "c"],
			participants: 1,
			compileDeadlineMs: 1000,
			start,
		});
		expect(verdicts(results)).toEqual({
			a: "PASSED",
			b: "COMPILER_CRASHED",
			c: "PASSED",
		});
		expect(attempts.get("b")).toBe(1);
		expect(state.started).toBe(2);
	});

	it("reruns an infrastructure fault once, alone, and records both attempts", async () => {
		const { start, attempts } = fleet({ b: "lost-once", c: "external-kill", d: "fail" });
		const { results } = await runTest262Queue({
			items: ["a", "b", "c", "d"],
			participants: 3,
			compileDeadlineMs: 1000,
			start,
		});
		expect(verdicts(results)).toEqual({
			a: "PASSED",
			b: "PASSED",
			c: "UNKNOWN",
			d: "FAILED",
		});
		expect(results.find(({ item }) => item === "b")!.attempts).toEqual([
			{ cause: "worker-lost", detail: "b attempt 1" },
		]);
		expect(results.find(({ item }) => item === "c")!.attempts).toEqual([
			{ cause: "external-kill", detail: "c attempt 1" },
			{ cause: "external-kill", detail: "c attempt 2" },
		]);
		expect(attempts.get("d")).toBe(1);
	});

	it("never reruns a test's own failure", async () => {
		const { start, attempts } = fleet({ a: "fail" });
		await runTest262Queue({
			items: ["a"],
			participants: 1,
			compileDeadlineMs: 1000,
			start,
		});
		expect(attempts.get("a")).toBe(1);
	});

	it("stops starting cases after a fail-fast result and returns the rest as not run", async () => {
		const { start } = fleet({ b: "fail" });
		const { results, notRun } = await runTest262Queue({
			items: ["a", "b", "c", "d", "e"],
			participants: 1,
			compileDeadlineMs: 1000,
			start,
			stopAfter: ({ observation }) => observation.verdict !== "PASSED",
		});
		expect(verdicts(results)).toEqual({ a: "PASSED", b: "FAILED" });
		expect(notRun).toEqual(["c", "d", "e"]);
	});

	it("reaches the same verdicts for every worker count and seeded order", async () => {
		const behaviors: Record<string, Behavior> = {
			c: "fail",
			f: "compiler-exception",
			h: "hang",
			k: "lost-once",
		};
		const items = "abcdefghijkl".split("");
		const runs = [];
		for (const [participants, shuffleSeed] of [
			[1, undefined],
			[2, 1],
			[4, 2],
			[8, 3],
		] as const) {
			const { start, state } = fleet(behaviors);
			const { results } = await runTest262Queue({
				items,
				participants,
				compileDeadlineMs: 50,
				start,
				...(shuffleSeed === undefined ? {} : { shuffleSeed }),
			});
			expect(state.maxConcurrent).toBeLessThanOrEqual(participants);
			runs.push(verdicts(results));
		}
		for (const run of runs.slice(1)) expect(run).toEqual(runs[0]);
	});

	it("shuffles reproducibly from its seed", () => {
		const items = Array.from({ length: 50 }, (_, index) => index);
		expect(shuffleTest262Order(items, 7)).toEqual(shuffleTest262Order(items, 7));
		expect(shuffleTest262Order(items, 7)).not.toEqual(items);
		expect(shuffleTest262Order(items, 7).toSorted((a, b) => a - b)).toEqual(items);
	});
});

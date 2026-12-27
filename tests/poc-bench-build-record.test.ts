import { describe, expect, test } from "vitest";
import { buildRecord } from "../bench/poc/build-record.ts";
import type { TraceDocument } from "../bench/poc/scaling/harness.ts";
import type { JobSpan } from "../src/driver/trace.ts";

function report(trace: Partial<TraceDocument>) {
	return buildRecord(
		{
			ok: true,
			timings: {},
			cpu: {},
			coordinatorCpu: {},
			resources: { userCPUTime: 0, systemCPUTime: 0, maxRSS: 0 },
			stages: [],
			counters: {},
			launches: [],
			workerThreads: [],
			jobs: [],
			families: [],
			details: {},
			...trace,
		},
		{},
	);
}

function job(
	id: number,
	span: { ready: number; start: number; finish: number; parent?: number },
): JobSpan {
	return {
		job: id,
		type: "compile",
		module: `m${id}.js`,
		generation: 0,
		parent: span.parent,
		costUs: 0,
		readyMs: span.ready,
		participant: 0,
		threadId: 0,
		dispatchedMs: span.start,
		startedMs: span.start,
		finishedMs: span.finish,
		receivedMs: span.finish,
		cpuUs: (span.finish - span.start) * 1000,
		analyzeMs: undefined,
		emitMs: undefined,
		requestBytes: undefined,
		replyBytes: undefined,
		codecMs: undefined,
		postMs: undefined,
	};
}

describe("critical path", () => {
	test("follows the reply that released a job rather than only its declared parent", () => {
		const record = report({
			jobs: [
				job(1, { ready: 0, start: 0, finish: 5 }),
				job(2, { ready: 0, start: 0, finish: 30 }),
				// Declares job 1 as its parent but became ready only when job 2 replied.
				job(3, { ready: 30.2, start: 31, finish: 33, parent: 1 }),
			],
		});
		expect(record.criticalPath.jobIds).toEqual([2, 3]);
		expect(record.criticalPath.busyMs).toBe(32);
	});

	test("keeps a longer declared parent over an earlier releasing reply", () => {
		const record = report({
			jobs: [
				job(1, { ready: 0, start: 0, finish: 40 }),
				job(2, { ready: 0, start: 41, finish: 42 }),
				job(3, { ready: 42.1, start: 43, finish: 44, parent: 1 }),
			],
		});
		expect(record.criticalPath.jobIds).toEqual([1, 3]);
	});
});

test("reports stage time, CPU and peak RSS from trace samples", () => {
	const record = report({
		stages: [
			{
				name: "publish",
				startMs: 6,
				endMs: 9,
				cpuUs: 1500,
				maxRssBytes: 4096,
				heapUsedBytes: 1024,
			},
		],
	});
	expect(record.stages).toEqual([
		{
			name: "publish",
			startMs: 6,
			wallMs: 3,
			cpuMs: 1.5,
			maxRssBytes: 4096,
			heapUsedBytes: 1024,
		},
	]);
});

test("records the published executable's digest and byte size", () => {
	const record = report({ product: { path: "app", digest: "a1b2c3", size: 12_288 } });
	expect(record.output.product).toEqual({ digest: "a1b2c3", bytes: 12_288 });
});

test("names the changed input in the cache summary", () => {
	const record = report({ mode: "built", details: { changedInputs: ["library.js"] } });
	expect(record.cache.changedInputs).toEqual(["library.js"]);
});

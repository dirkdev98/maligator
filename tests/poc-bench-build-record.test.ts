import { readFileSync, statSync } from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { criticalPath, recordedBuild } from "../bench/poc/build-record.ts";
import { editLeaf, leafConstants } from "../bench/poc/scaling/graph.ts";
import { oracle } from "../bench/poc/scaling/harness.ts";
import { productDigest } from "../src/driver/image/image.ts";
import type { JobSpan } from "../src/driver/trace.ts";
import { sha256 } from "../src/store/store.ts";
import {
	buildsNative,
	linksMachO,
	preparedPack,
	project,
	removeProjects,
} from "./poc/support.ts";

afterAll(removeProjects);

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
		const path = criticalPath([
			job(1, { ready: 0, start: 0, finish: 5 }),
			job(2, { ready: 0, start: 0, finish: 30 }),
			// Declares job 1 as its parent but became ready only when job 2 replied.
			job(3, { ready: 30.2, start: 31, finish: 33, parent: 1 }),
		]);
		expect(path.jobIds).toEqual([2, 3]);
		expect(path.busyMs).toBe(32);
	});

	test("keeps a longer declared parent over an earlier releasing reply", () => {
		const path = criticalPath([
			job(1, { ready: 0, start: 0, finish: 40 }),
			job(2, { ready: 0, start: 41, finish: 42 }),
			job(3, { ready: 42.1, start: 43, finish: 44, parent: 1 }),
		]);
		expect(path.jobIds).toEqual([1, 3]);
	});
});

describe.skipIf(!buildsNative)("build record of a real build", () => {
	let pack = "";
	beforeAll(() => {
		pack = preparedPack();
	}, 30 * 60_000);

	test("every stage carries CPU and memory, and the product names the published executable", () => {
		const target = project();
		const { record } = recordedBuild({
			label: "cold",
			entry: target.graph.entry,
			output: target.output,
			store: target.store,
			pack,
			traceFile: path.join(target.root, "trace.json"),
			args: ["--workers", "1", "--coordinator-compiles"],
			expected: oracle(target.graph.entry, [["7"]]),
		});
		expect(record.stages.length).toBeGreaterThan(0);
		for (const stage of record.stages) {
			expect(stage.cpuMs).toBeGreaterThanOrEqual(0);
			expect(stage.maxRssBytes).toBeGreaterThan(0);
			expect(stage.heapUsedBytes).toBeGreaterThan(0);
		}
		expect(record.output.product).toEqual({
			digest: linksMachO
				? productDigest(target.output)
				: sha256(readFileSync(target.output)),
			bytes: statSync(target.output).size,
		});
		const ids = new Set(record.jobs.map((entry) => entry.id));
		expect(record.criticalPath.jobIds.length).toBeGreaterThan(0);
		expect(record.criticalPath.jobIds.every((id) => ids.has(id))).toBe(true);
	});

	test("a rebuild after an edit names the changed input as its cache reason", () => {
		const target = project();
		const build = (label: string) =>
			recordedBuild({
				label,
				entry: target.graph.entry,
				output: target.output,
				store: target.store,
				pack,
				traceFile: path.join(target.root, "trace.json"),
				args: ["--workers", "0"],
			}).record;
		build("cold");
		const leaf = target.graph.leaves[0]!;
		const values = leafConstants(target.options, leaf);
		values[0]! += 8;
		editLeaf(target.graph, leaf, values);
		const edit = build("edit");
		expect(edit.mode).toBe("built");
		expect(edit.cache.changedInputs).toEqual([path.join(target.graph.root, leaf.file)]);
	});
});

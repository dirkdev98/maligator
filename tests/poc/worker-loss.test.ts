import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { canonicalRecords } from "../../bench/poc/scaling/determinism.ts";
import { editLeaf, leafConstants } from "../../bench/poc/scaling/graph.ts";
import { matchesOracle, oracle, WatchProcess } from "../../bench/poc/scaling/harness.ts";
import {
	build,
	buildsNative,
	DRIVER_HOSTS,
	driverFor,
	executableDigest,
	livePinJournals,
	matchesNode,
	preparedPack,
	project,
	removeProjects,
} from "./support.ts";
import type { Project } from "./support.ts";

afterAll(removeProjects);

/** The same sources and output path in a new store, so records and executables compare. */
function inNewStore(target: Project, name: string): Project {
	return { ...target, store: path.join(target.root, `store-${name}`) };
}

function editFirstLeaf(target: Project, file: string): void {
	const leaf = target.graph.leaves.find((entry) => entry.file === file)!;
	const values = leafConstants(target.options, leaf);
	values[0] = values[0]! + 1;
	editLeaf(target.graph, leaf, values);
}

describe.skipIf(!buildsNative).each(DRIVER_HOSTS)(
	"R08 worker loss on the %s host",
	(host) => {
		let pack = "";
		let driver: string | undefined;
		beforeAll(() => {
			pack = preparedPack();
			driver = driverFor(host, pack);
		}, 30 * 60_000);

		test("jobs lost with a killed helper are retried on another and give a clean build's records and executable", () => {
			const target = project();
			const reference = build(target, pack, ["--workers", "0"], driver);
			expect(reference.status, reference.stderr).toBe(0);
			const expected = {
				records: canonicalRecords(target.store),
				executable: executableDigest(target),
			};

			const copy = inNewStore(target, "killed");
			const result = build(
				copy,
				pack,
				["--workers", "2", "--fault", "kill-worker"],
				driver,
			);
			expect(result.status, result.stderr).toBe(0);
			expect(result.trace!.counters.workersLost).toBe(1);
			expect(result.trace!.counters.jobsRetried).toBeGreaterThan(0);
			expect({
				records: canonicalRecords(copy.store),
				executable: executableDigest(copy),
			}).toEqual(expected);
			expect(matchesNode(copy)).toBe(true);
		});

		test("a lost job that no participant may retry fails the build and keeps the previous executable", () => {
			const target = project();
			expect(build(target, pack, [], driver).status).toBe(0);
			const before = executableDigest(target);
			const previous = oracle(target.graph.entry, [["7"], ["-3"]]);
			editFirstLeaf(target, "lib/m03.js");

			const result = build(
				target,
				pack,
				["--workers", "1", "--fault", "kill-worker"],
				driver,
			);
			expect(result.status).not.toBe(0);
			expect(result.trace!.error).toMatch(/lost/);
			expect(executableDigest(target)).toBe(before);
			expect(matchesOracle(target.output, previous).ok).toBe(true);
			expect(livePinJournals(target.store)).toEqual([]);

			const healthy = build(target, pack, ["--workers", "1"], driver);
			expect(healthy.status, healthy.stderr).toBe(0);
			expect(matchesNode(target)).toBe(true);
		});

		test("a watch session that lost its only helper builds the next generation on a replacement", async () => {
			const target = project();
			const watcher = new WatchProcess({
				entry: target.graph.entry,
				output: target.output,
				store: target.store,
				pack,
				args: ["--workers", "1", "--fault", "kill-worker"],
				...(driver === undefined ? {} : { driver }),
			});
			try {
				const lost = await watcher.build(0, 60_000);
				expect(lost.ok).toBe(false);
				expect(String(lost.error)).toMatch(/lost/);
				const after = watcher.messages.length;
				await watcher.command("rebuild");
				const replaced = await watcher.build(after, 60_000);
				expect(replaced.ok).toBe(true);
				expect(replaced.counters!.workerLaunches).toBe(1);
				expect(matchesNode(target)).toBe(true);
			} finally {
				await watcher.quit();
			}
		});
	},
);

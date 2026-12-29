import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { canonicalRecords } from "../../bench/poc/scaling/determinism.ts";
import { editLeaf, leafConstants } from "../../bench/poc/scaling/graph.ts";
import { matchesOracle, oracle, WatchProcess } from "../../bench/poc/scaling/harness.ts";
import type { FamilyBatchSpan } from "../../src/driver/trace.ts";
import {
	build,
	buildsNative,
	DRIVER_HOSTS,
	driverFor,
	executableDigest,
	matchesNode,
	preparedPack,
	project,
	removeProjects,
	sourceProject,
} from "./support.ts";
import type { Project } from "./support.ts";

afterAll(removeProjects);

/** The same sources and output path in a new store, so records and executables compare. */
function inNewStore(target: Project, name: string): Project {
	return { ...target, store: path.join(target.root, `store-${name}`) };
}

/**
 * A helper saves the parsed bodies of its modules for a later build when it has no job, so
 * the ones that it had not come to are lost with it.
 */
const recordsOf = ({ store }: Project) =>
	canonicalRecords(store, { without: ["bodies"] });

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

		test.each([
			["exits", "kill-worker"],
			["refuses a job", "refuse-job"],
		])(
			"jobs lost with a helper that %s are retried on another and give a clean build's records and executable",
			(_, fault) => {
				const target = project();
				const reference = build(target, pack, ["--workers", "0"], driver);
				expect(reference.status, reference.stderr).toBe(0);
				const expected = {
					records: recordsOf(target),
					executable: executableDigest(target),
				};

				const copy = inNewStore(target, fault);
				const result = build(copy, pack, ["--workers", "2", "--fault", fault], driver);
				expect(result.status, result.stderr).toBe(0);
				expect(result.trace!.counters.workersLost).toBe(1);
				expect(result.trace!.counters.jobsRetried).toBeGreaterThan(0);
				expect({
					records: recordsOf(copy),
					executable: executableDigest(copy),
				}).toEqual(expected);
				expect(matchesNode(copy)).toBe(true);
			},
		);

		test.skipIf(host === "node").each(["kill-worker", "duplicate-late-reply"])(
			"preserves records and executable through a family batch fault (%s)",
			(fault) => {
				const children = Array.from({ length: 48 }, (_, family) => {
					const arms = Array.from(
						{ length: 38 },
						(_, step) => `if (x & ${step + 1}) x ^= ${family + step}; else x += salt;`,
					).join("\n");
					return `function (x) { ${arms} return x; }`;
				}).join(",\n");
				const target = sourceProject({
					"main.js": `function orchard(seed) {
						const salt = seed & 15;
						const trees = [${children}];
						return trees[seed % trees.length](seed);
					}
					console.log(orchard(5));`,
				});
				const alone = build(target, pack, ["--workers", "0"], driver);
				expect(alone.status, alone.stderr).toBe(0);
				const records = recordsOf(target);
				const executable = executableDigest(target);
				const copy = inNewStore(target, fault);
				const result = build(copy, pack, ["--workers", "3", "--fault", fault], driver);
				expect(result.status, result.stderr).toBe(0);
				const scheduling = result.trace!.details.familyScheduling as {
					readonly batches: ReadonlyArray<FamilyBatchSpan>;
				};
				expect(
					scheduling.batches.some(
						(batch) =>
							batch.declarations.includes("orchard") && (batch.families ?? 0) > 0,
					),
				).toBe(true);
				if (fault === "kill-worker") {
					expect(result.trace!.counters.workersLost).toBe(1);
					expect(result.trace!.counters.familyBatchesTakenBack).toBeGreaterThan(0);
					expect(
						scheduling.batches.some(
							(batch) =>
								batch.declarations.includes("orchard") && batch.outcome === "lost",
						),
					).toBe(true);
				} else {
					expect(result.trace!.details.rejectedReplies).toEqual(
						expect.arrayContaining([
							expect.objectContaining({ reason: "no assigned family batch" }),
						]),
					);
				}
				expect(recordsOf(copy)).toEqual(records);
				expect(executableDigest(copy)).toBe(executable);
				expect(matchesNode(copy)).toBe(true);
			},
			120_000,
		);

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

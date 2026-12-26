import { spawnSync } from "node:child_process";
import { availableParallelism } from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { canonicalRecords } from "../../bench/poc/scaling/determinism.ts";
import { editLeaf, leafConstants } from "../../bench/poc/scaling/graph.ts";
import { matchesOracle, oracle } from "../../bench/poc/scaling/harness.ts";
import type { TraceDocument } from "../../bench/poc/scaling/harness.ts";
import {
	build,
	buildsNative,
	DRIVER_HOSTS,
	driverFor,
	executableDigest,
	exited,
	livePinJournals,
	matchesNode,
	preparedPack,
	project,
	removeProjects,
	sourceProject,
	startBuild,
	stopped,
} from "./support.ts";
import type { Project } from "./support.ts";

afterAll(removeProjects);

/** The same sources and output path in a new store, so records and executables compare. */
function inNewStore(target: Project, name: string): Project {
	return { ...target, store: path.join(target.root, `store-${name}`) };
}

/**
 * A CommonJS program of `count` modules that each export one function, so every
 * module gets an emit job of its own once the program's facts are solved.
 */
function commonJsModules(count: number): Record<string, string> {
	const names = Array.from({ length: count }, (_, index) => `m${index + 1}`);
	const files: Record<string, string> = { "package.json": '{ "type": "commonjs" }\n' };
	for (const [index, name] of names.entries())
		files[`${name}.js`] =
			`module.exports = function ${name}(values) {\n\tlet total = ${index + 1};\n\tfor (const value of values) total = (total * 31 + value * ${index + 1}) % 1000003;\n\treturn total;\n};\n`;
	files["main.js"] =
		`const values = process.argv.slice(2).map(Number);\nconsole.log([${names.map((name) => `require("./${name}.js")(values)`).join(", ")}].join(" "));\n`;
	return files;
}

/** Jobs per helper participant, the coordinator (participant 0) left out. */
function helperJobs(
	trace: TraceDocument,
): Map<number, Array<{ start: number; end: number }>> {
	const byHelper = new Map<number, Array<{ start: number; end: number }>>();
	for (const job of trace.jobs) {
		if (job.participant === undefined || job.participant === 0) continue;
		const spans = byHelper.get(job.participant) ?? [];
		spans.push({ start: job.startedMs!, end: job.finishedMs! });
		byHelper.set(job.participant, spans);
	}
	return byHelper;
}

describe.skipIf(!buildsNative).each(DRIVER_HOSTS)(
	"compiler helpers on the %s host",
	(host) => {
		let pack = "";
		let driver: string | undefined;
		beforeAll(() => {
			pack = preparedPack();
			driver = driverFor(host, pack);
		}, 30 * 60_000);

		test("the only helper compiles and emits every module when the coordinator does not compile", () => {
			const target = project();
			const reference = build(target, pack, ["--workers", "0"], driver);
			expect(reference.status, reference.stderr).toBe(0);
			const expected = {
				records: canonicalRecords(target.store),
				executable: executableDigest(target),
			};

			const copy = inNewStore(target, "helper");
			const result = build(copy, pack, ["--workers", "1"], driver);
			expect(result.status, result.stderr).toBe(0);
			const trace = result.trace!;
			const [helper] = trace.workerThreads;
			expect(trace.workerThreads).toHaveLength(1);
			expect(new Set(trace.jobs.map((job) => job.participant))).toEqual(
				new Set([helper!.index]),
			);
			expect(new Set(trace.families.map((family) => family.worker))).toEqual(
				new Set([helper!.threadId]),
			);
			expect({
				records: canonicalRecords(copy.store),
				executable: executableDigest(copy),
			}).toEqual(expected);
			expect(matchesNode(copy)).toBe(true);
		});

		test("two helpers work at the same time on a wide graph and link the coordinator-only executable", () => {
			const target = project({ leaves: 512, modules: 48 });
			const reference = build(target, pack, ["--workers", "0"], driver);
			expect(reference.status, reference.stderr).toBe(0);
			const expected = executableDigest(target);

			const copy = inNewStore(target, "helpers");
			const result = build(copy, pack, ["--workers", "2"], driver);
			expect(result.status, result.stderr).toBe(0);
			const byHelper = helperJobs(result.trace!);
			expect(byHelper.size).toBe(2);
			const [first, second] = byHelper.values();
			const overlapping = first!.some((a) =>
				second!.some((b) => a.start < b.end && b.start < a.end),
			);
			expect(overlapping).toBe(true);
			expect(executableDigest(copy)).toBe(expected);
			expect(matchesNode(copy)).toBe(true);
		});

		test("a build cancelled while helpers hold work keeps the previous executable, and the next build succeeds", async () => {
			const target = project();
			expect(build(target, pack, ["--workers", "2"], driver).status).toBe(0);
			const before = executableDigest(target);
			const previous = oracle(target.graph.entry, [["7"], ["-3"]]);
			const leaf = target.graph.leaves.find((entry) => entry.file === "lib/m03.js")!;
			const values = leafConstants(target.options, leaf);
			values[0] = values[0]! + 1;
			editLeaf(target.graph, leaf, values);

			const cancelled = startBuild(
				target,
				pack,
				["--workers", "2", "--fault", "stop-in-dispatch"],
				driver,
			);
			await stopped(cancelled.child, 60_000);
			cancelled.child.kill("SIGTERM");
			cancelled.child.kill("SIGCONT");
			expect((await exited(cancelled.child)).signal).toBe("SIGTERM");
			expect(executableDigest(target)).toBe(before);
			expect(matchesOracle(target.output, previous).ok).toBe(true);
			expect(livePinJournals(target.store)).toEqual([]);

			const next = build(target, pack, ["--workers", "2"], driver);
			expect(next.status, next.stderr).toBe(0);
			expect(matchesNode(target)).toBe(true);
		});

		test("a coordinator that compiles takes the entry module before idle helpers only where helpers warm up", () => {
			const target = project();
			const result = build(
				target,
				pack,
				["--workers", "2", "--coordinator-compiles"],
				driver,
			);
			expect(result.status, result.stderr).toBe(0);
			const entry = result.trace!.jobs.find(
				(job) => job.type === "compile" && job.module === "main.js",
			);
			expect(entry?.participant).toBeDefined();
			expect(entry!.participant === 0).toBe(host === "node");
			expect(matchesNode(target)).toBe(true);
		});

		test("a helper is posted every job pinned to it once the job is ready, beyond the queue depth that bounds unowned work", () => {
			const files = commonJsModules(24);
			const target = sourceProject(files);
			const result = build(target, pack, ["--workers", "1"], driver);
			expect(result.status, result.stderr).toBe(0);
			const trace = result.trace!;
			expect(trace.workerThreads).toHaveLength(1);
			const emits = trace.jobs.filter((job) => job.type === "emit");
			const modules = Object.keys(files).filter((file) => file.endsWith(".js"));
			expect(emits.map(({ module }) => module)).toEqual(expect.arrayContaining(modules));
			const unownedQueueDepth = 6;
			for (const job of emits) {
				expect(job.participant).toBe(trace.workerThreads[0]!.index);
				expect(Number.isFinite(job.readyMs)).toBe(true);
				expect(Number.isFinite(job.dispatchedMs)).toBe(true);
				expect(Number.isFinite(job.receivedMs)).toBe(true);
			}
			const firstReply = Math.min(...emits.map((job) => job.receivedMs!));
			expect(
				emits.filter((job) => job.dispatchedMs! < firstReply).length,
			).toBeGreaterThan(unownedQueueDepth);
			const waitedForReply = emits.filter((job) =>
				emits.some(
					(other) =>
						other.receivedMs! > job.readyMs && other.receivedMs! < job.dispatchedMs!,
				),
			);
			expect(waitedForReply).toEqual([]);
			expect(matchesNode(target)).toBe(true);
		});

		test.skipIf(availableParallelism() < 2)(
			"--workers auto starts every helper it may once a wide graph's queued work outweighs their startup and warm-up",
			() => {
				const target = project({ leaves: 2048, modules: 64, terms: 8 });
				const result = build(target, pack, ["--workers", "auto"], driver);
				expect(result.status, result.stderr).toBe(0);
				const { schedule } = result.trace!.details as {
					schedule: { helpers: number; spawn: string };
				};
				expect(schedule.spawn).toBe("on-demand");
				expect(schedule.helpers).toBeGreaterThan(0);
				expect(result.trace!.counters.workerLaunches).toBe(schedule.helpers);
				expect(matchesNode(target)).toBe(true);
			},
		);

		test("--workers auto starts no helper for a two-module program", () => {
			const target = sourceProject({
				"lib.js":
					"export function total(values) {\n\treturn values.reduce((sum, value) => sum + value, 0);\n}\n",
				"main.js":
					'import { total } from "./lib.js";\nconsole.log(total(process.argv.slice(2).map(Number)));\n',
			});
			const result = build(target, pack, ["--workers", "auto"], driver);
			expect(result.status, result.stderr).toBe(0);
			expect(result.trace!.counters.workerLaunches).toBe(0);
			expect(matchesNode(target)).toBe(true);
		});

		test("the trace names the helper memory limits the host enforces and those it does not", () => {
			const target = project();
			const result = build(target, pack, ["--workers", "1"], driver);
			expect(result.status, result.stderr).toBe(0);
			const { helperHeapLimitMb, helperMemory } = result.trace!.details as {
				helperHeapLimitMb?: number;
				helperMemory: {
					host: string;
					enforced: Record<string, number>;
					unenforced: Array<string>;
				};
			};
			expect(helperMemory.host).toBe(host);
			if (host === "node") {
				expect(helperMemory.enforced).toEqual({
					maxOldGenerationSizeMb: helperHeapLimitMb,
				});
			} else {
				expect(helperHeapLimitMb).toBeGreaterThan(0);
				expect(helperMemory.enforced.maxHeapBytes).toBe(helperHeapLimitMb! * 2 ** 20);
				expect(Object.keys(helperMemory.enforced).sort()).toEqual([
					"maxHeapBytes",
					"maxMessageBytes",
					"maxQueuedBytes",
					"maxQueuedMessages",
				]);
				expect(helperMemory.unenforced.join("\n")).toMatch(/shared backing stores/);
			}
		});
	},
);

describe.skipIf(!buildsNative)("compiler helpers on the native host", () => {
	let pack = "";
	let driver = "";
	beforeAll(() => {
		pack = preparedPack();
		driver = driverFor("native", pack)!;
	}, 30 * 60_000);

	test("refuses Node transport tracing on the native host", () => {
		const target = project();
		const result = spawnSync(
			driver,
			[
				"build",
				target.graph.entry,
				"-o",
				target.output,
				"--pack",
				pack,
				"--store",
				target.store,
				"--workers",
				"1",
				"--trace-transport",
			],
			{ encoding: "utf8" },
		);
		expect(result.status).toBe(2);
		expect(result.stderr).toMatch(
			/--trace-transport .* native host's worker transport does not use/,
		);
		expect(executableDigest(target)).toBeUndefined();
	});
});

import { existsSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { moduleFile } from "../../bench/poc/scaling/graph.ts";
import { decodeRecord, Store } from "../../src/store/store.ts";
import { expectCleanControlBytes } from "./control-testing.ts";
import { editBody, expectClean, succeed, wide } from "./graph-record-testing.ts";
import {
	build,
	buildsNative,
	executableDigest,
	exited,
	flipByte,
	graphFile,
	preparedPack,
	recordFiles,
	save,
	startBuild,
	stopped,
	withRebuilds,
	removeProjects,
} from "./support.ts";
import type { Project } from "./support.ts";

afterAll(removeProjects);

describe.skipIf(!buildsNative)("the stored module graph", () => {
	let pack = "";
	beforeAll(() => {
		pack = preparedPack();
	}, 30 * 60_000);

	const DAMAGE: Record<string, (target: Project) => void> = {
		"a missing graph": ({ store }) => rmSync(graphFile(store)),
		"a graph that is cut short": ({ store }) => truncateSync(graphFile(store), 1000),
		"a graph with a flipped byte": ({ store }) => flipByte(graphFile(store)),
		"a product record with a flipped byte": ({ store }) =>
			flipByte(recordFiles(store, "product")[0]!.file),
	};

	describe.each(Object.entries(DAMAGE))("after %s", (_name, damage) => {
		/** A program whose head has changes besides its graph. */
		const edited = () => {
			const target = wide(16);
			succeed(target, pack);
			editBody(target, 5);
			succeed(target, pack);
			damage(target);
			return target;
		};

		test("an unchanged program is discovered again, and the build after it does nothing", async () => {
			const target = edited();
			const { counters } = succeed(target, pack);
			expect(counters.moduleVisits).toBeGreaterThan(0);
			expect(counters.emissions).toBe(0);
			await expectClean(target, pack);
			expect(succeed(target, pack).mode).toBe("unchanged");
		});

		test("an edited program is discovered again, and the edit after it is small", async () => {
			const target = edited();
			editBody(target, 9);
			expect(succeed(target, pack).counters.moduleVisits).toBeGreaterThan(0);
			await expectClean(target, pack);
			editBody(target, 2);
			expect(succeed(target, pack).counters).toMatchObject({
				moduleVisits: 0,
				graphBytesWritten: 0,
			});
			await expectClean(target, pack);
		});

		test("a running session builds the next edit right, and so does a new process after it", async () => {
			const target = wide(16);
			await withRebuilds("watch", target, pack, async (rebuild) => {
				await rebuild(() => editBody(target, 5));
				damage(target);
				expect((await rebuild(() => editBody(target, 9))).counters.moduleVisits).toBe(0);
				await expectCleanControlBytes(target, pack);
			});
			editBody(target, 2);
			succeed(target, pack);
			await expectClean(target, pack);
		});
	});

	test.each(["a missing graph", "a graph that is cut short"])(
		"a running session stores the graph again after %s, so a new process starts from it",
		async (damage) => {
			const target = wide(16);
			await withRebuilds("watch", target, pack, async (rebuild) => {
				await rebuild(() => editBody(target, 5));
				DAMAGE[damage]!(target);
				const { counters } = await rebuild(() => editBody(target, 9));
				expect(counters.graphBytesWritten).toBeGreaterThan(0);
			});
			await expectClean(target, pack);
			expect(succeed(target, pack).mode).toBe("unchanged");
		},
	);

	interface Changes {
		modules: Array<[number, unknown]>;
		readers: Record<string, Array<[Array<number>, Array<string>]>>;
		constantReaders: Record<string, Array<string>>;
		observations: Array<[number, unknown]>;
	}
	test.each<[string, (changes: Changes) => void]>([
		[
			"a module at a position the graph doesn't have",
			({ modules }) => (modules[0]![0] = 1000),
		],
		["another module's position", ({ modules }) => (modules[0]![0] -= 1)],
		[
			"a reader the graph doesn't have",
			({ readers }) => (readers["a.js"] = [[[1000], ["xa"]]]),
		],
		["the last reader of a module without any", ({ readers }) => (readers["a.js"] = [])],
		[
			"the last constant to read one that none read",
			({ constantReaders }) => (constantReaders["a.js#A"] = []),
		],
		[
			"an input the graph doesn't have",
			({ observations }) => (observations[0]![0] = 1000),
		],
		[
			"the first input into another",
			({ observations }) => observations.push([0, observations[0]![1]]),
		],
	])("a head that changes %s is discovered again", async (_name, change) => {
		const target = wide(16);
		succeed(target, pack);
		editBody(target, 5);
		succeed(target, pack);
		const { key, value } = decodeRecord<{ changes: Changes }>(
			readFileSync(recordFiles(target.store, "product")[0]!.file),
		)!;
		change(value.changes);
		new Store(target.store).putRecord("product", key, value);
		editBody(target, 0);
		expect(succeed(target, pack).counters.moduleVisits).toBeGreaterThan(0);
		await expectClean(target, pack);
	});

	test.each(["product record", "graph"])(
		"a %s of another schema is discovered again",
		async (which) => {
			const target = wide(16);
			succeed(target, pack);
			const store = new Store(target.store);
			const { key, value } = decodeRecord<{ schema: number; graph: string }>(
				readFileSync(recordFiles(target.store, "product")[0]!.file),
			)!;
			if (which === "graph") {
				const graph = JSON.parse(readFileSync(graphFile(target.store), "utf8")) as {
					schema: number;
				};
				const older = { ...graph, schema: graph.schema - 1 };
				value.graph = store.putBlob(
					new TextEncoder().encode(JSON.stringify(older)),
				).digest;
			} else value.schema -= 1;
			store.putRecord("product", key, value);
			editBody(target, 9);
			expect(succeed(target, pack).counters.moduleVisits).toBeGreaterThan(0);
			await expectClean(target, pack);
		},
	);

	describe.each([
		["stores the graph", true],
		["changes the stored graph", false],
	])("a build that %s and", (_name, stores) => {
		/**
		 * A program back at its first sources after an edit. Every module record of those is
		 * there, so the build's first blob is the graph and its first record the product's.
		 */
		const reverted = () => {
			const target = wide(16);
			const file = moduleFile(5);
			const source = path.join(target.graph.root, file);
			const first = readFileSync(source, "utf8");
			succeed(target, pack);
			const graph = graphFile(target.store);
			editBody(target, 5);
			// Another import makes the next build discover the graph, whatever it was before.
			if (stores)
				writeFileSync(source, `import "./m02.js"\n${readFileSync(source, "utf8")}`);
			succeed(target, pack);
			if (stores) rmSync(graph);
			save(target, { [file]: first });
			return { target, graph, before: executableDigest(target) };
		};

		const recovers = async (target: Project) => {
			succeed(target, pack);
			await expectClean(target, pack);
			expect(succeed(target, pack).mode).toBe("unchanged");
			editBody(target, 9);
			expect(succeed(target, pack).counters.moduleVisits).toBe(0);
			await expectClean(target, pack);
		};

		test.each([...(stores ? ["fail-blob-write"] : []), "fail-record-write"])(
			"finds the disk full keeps the executable and recovers (%s)",
			async (fault) => {
				const { target, graph, before } = reverted();
				const record = recordFiles(target.store, "product");
				const failed = build(target, pack, ["--fault", fault]);
				expect(failed.status).toBe(1);
				expect(failed.stderr).toContain("is full");
				expect(executableDigest(target)).toBe(before);
				expect(recordFiles(target.store, "product")).toEqual(record);
				if (stores) expect(existsSync(graph)).toBe(fault !== "fail-blob-write");
				await recovers(target);
			},
		);

		test("is killed before the product's record is in place keeps the executable and recovers", async () => {
			const { target, graph, before } = reverted();
			const record = recordFiles(target.store, "product");
			const { child } = startBuild(target, pack, ["--fault", "stop-in-record-write"]);
			try {
				await stopped(child, 20_000);
				expect(existsSync(graph)).toBe(true);
			} finally {
				child.kill("SIGKILL");
				await exited(child);
			}
			expect(executableDigest(target)).toBe(before);
			expect(recordFiles(target.store, "product")).toEqual(record);
			await recovers(target);
		});

		test("is killed before the executable is in place keeps the last one and recovers", async () => {
			const { target, before } = reverted();
			const record = recordFiles(target.store, "product");
			expect(build(target, pack, ["--fault", "kill-before-publish"]).status).toBeNull();
			expect(executableDigest(target)).toBe(before);
			expect(recordFiles(target.store, "product")).not.toEqual(record);
			await recovers(target);
		});
	});
});

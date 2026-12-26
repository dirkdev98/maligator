import { existsSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { editLeaf, leafConstants, moduleFile } from "../../bench/poc/scaling/graph.ts";
import { storedHead } from "../../bench/poc/scaling/harness.ts";
import type { TraceDocument } from "../../bench/poc/scaling/harness.ts";
import { decodeRecord, Store } from "../../src/store/store.ts";
import {
	build,
	buildsNative,
	cleanCopy,
	executableDigest,
	exited,
	expectControlBytes,
	flipByte,
	graphFile,
	matchesNode,
	preparedPack,
	project,
	recordFiles,
	removeProjects,
	save,
	sourceProject,
	startBuild,
	stopped,
	withRebuilds,
} from "./support.ts";
import type { Project } from "./support.ts";

afterAll(removeProjects);

const MODES = ["restart", "watch"] as const;

/** Makes the private function of module `index` return something else, by its `revision`. */
function editBody(target: Project, index: number, revision = 1): string {
	const file = moduleFile(index);
	const leaf = target.graph.leaves.find((entry) => entry.file === file)!;
	const [first, ...rest] = leafConstants(target.options, leaf);
	editLeaf(target.graph, leaf, [first! + revision, ...rest]);
	return path.join(target.graph.root, file);
}

/** One private function in each of `modules` modules, which the entry imports. */
const wide = (modules: number) => project({ leaves: modules, modules });

function succeed(target: Project, pack: string): TraceDocument {
	const { status, stderr, trace } = build(target, pack);
	expect(status, stderr).toBe(0);
	return trace!;
}

/** The product is the control's, and the stored head the one a build without a history stores. */
function expectClean(target: Project, pack: string, step?: string): void {
	expectControlBytes(target, pack, step);
	const clean = cleanCopy(target);
	succeed(clean, pack);
	expect(storedHead(target.store).head, step).toEqual(storedHead(clean.store).head);
}

/** Constants that `reader.js` and `other.js` read, among modules that neither concern. */
function constantReaders(): Project {
	const padding = Array.from({ length: 12 }, (_, index) => `padding${index}`);
	return sourceProject({
		"main.js": `import { read } from "./reader.js"
import { other } from "./other.js"
${padding.map((name) => `import { ${name} } from "./${name}.js"\n`).join("")}
const n = Number(process.argv[2])
console.log(read(n), other(n), ${padding.map((name) => `${name}(n)`).join(", ")})
`,
		"values.js": "export const VALUE = 4\n",
		"reader.js": reader("VALUE"),
		"other.js":
			'import { VALUE } from "./values.js"\nexport function other(x) {\n\treturn x - VALUE\n}\n',
		...Object.fromEntries(
			padding.map((name, index) => [
				`${name}.js`,
				`export function ${name}(x) {\n\treturn x.valueOf() * ${index + 2}\n}\n`,
			]),
		),
	});
}

/** With a value of its own it still loads `values.js`, but reads nothing of it. */
function reader(value: string): string {
	const names = value === "VALUE" ? "{ VALUE } from " : "";
	return `import ${names}"./values.js"\nexport function read(x) {\n\treturn x * ${value}\n}\n`;
}

describe.skipIf(!buildsNative)("the stored module graph", () => {
	let pack = "";
	beforeAll(() => {
		pack = preparedPack();
	}, 30 * 60_000);

	test.each(MODES)(
		"an edit writes as much of the graph for a large program as for a small one (%s)",
		async (mode) => {
			const written: Array<number> = [];
			for (const modules of [8, 32, 128]) {
				const target = wide(modules);
				await withRebuilds(mode, target, pack, async (rebuild) => {
					const { graph: before } = storedHead(target.store);
					const { counters } = await rebuild(() => editBody(target, 3));
					const { graph: after } = storedHead(target.store);
					const changed = after.changes;
					expect(after.digest).toBe(before.digest);
					expect(changed?.modules.map(([, { id }]) => id)).toEqual([moduleFile(3)]);
					expect(changed?.observations.map(([, { path: file }]) => file)).toEqual([
						path.join(target.graph.root, moduleFile(3)),
					]);
					expect(changed?.readers).toEqual({});
					expect(changed?.constantReaders).toEqual({});
					expect(counters).toMatchObject({ moduleVisits: 0, graphBytesWritten: 0 });
					written.push(counters.headBytesWritten! + counters.graphBytesWritten!);
				});
				expectClean(target, pack);
			}
			expect(Math.min(...written)).toBeGreaterThan(0);
			expect(Math.max(...written)).toBeLessThan(Math.min(...written) * 1.1);
		},
	);

	test.each(MODES)(
		"an edit of one module among 128 visits no other, a CommonJS module and a worker included (%s)",
		async (mode) => {
			const names = Array.from({ length: 128 }, (_, index) => `leaf${index}`);
			const leaf = (name: string, factor: number) => ({
				[`${name}.js`]: `function step(x) {\n\treturn x.valueOf() * ${factor}\n}\nexport function ${name}(x) {\n\treturn step(x) + 1\n}\n`,
			});
			const target = sourceProject({
				"main.js": `import { Worker } from "node:worker_threads"
import { old } from "./old.cjs"
${names.map((name) => `import { ${name} } from "./${name}.js"\n`).join("")}
const n = Number(process.argv[2])
console.log(old(n), ${names.map((name) => `${name}(n)`).join(" + ")})
new Worker(new URL("./child.js", import.meta.url))
`,
				"child.js":
					'import { leaf0 } from "./leaf0.js"\nconsole.log("child", leaf0(2))\n',
				"old.cjs": "exports.old = (x) => x - 1\n",
				...Object.fromEntries(names.flatMap((name) => Object.entries(leaf(name, 2)))),
			});
			await withRebuilds(mode, target, pack, async (rebuild) => {
				for (const name of ["leaf64", "leaf0"]) {
					const { counters } = await rebuild(() => save(target, leaf(name, 3)));
					expect(counters, name).toMatchObject({
						moduleVisits: 0,
						nodesCreated: 1,
						importEdgesCopied: 0,
						linkOrderSteps: 0,
						reachabilitySteps: 0,
						indexRebuilds: 0,
						graphBytesWritten: 0,
					});
				}
			});
			expect(matchesNode(target)).toBe(true);
			expectClean(target, pack);
		},
	);

	test.each(MODES)(
		"edits of several modules add up to the head of a clean build (%s)",
		async (mode) => {
			const target = wide(32);
			await withRebuilds(mode, target, pack, async (rebuild) => {
				for (const [index, revision] of [
					[3, 1],
					[9, 1],
					[3, 2],
					[20, 1],
				] as const) {
					const { counters } = await rebuild(() => editBody(target, index, revision));
					expect(counters.graphBytesWritten).toBe(0);
				}
			});
			expectClean(target, pack);
			const unchanged = succeed(target, pack);
			expect(unchanged.mode).toBe("unchanged");
			expect(unchanged.counters).toMatchObject({ moduleVisits: 0, bodyOpens: 0 });

			editBody(target, 9, 2);
			expect(succeed(target, pack).counters).toMatchObject({
				bodyOpens: 1,
				moduleVisits: 0,
			});
			expect(matchesNode(target)).toBe(true);
			expectClean(target, pack);
		},
	);

	test.each(MODES)(
		"a module that stops reading a constant and one that reads it again reach the stored graph (%s)",
		async (mode) => {
			const target = constantReaders();
			const emitted = ({ families }: TraceDocument) =>
				families
					.filter(({ action }) => action === "emitted")
					.map(({ id }) => id)
					.sort();
			await withRebuilds(mode, target, pack, async (rebuild) => {
				const change = async (file: string, text: string) => {
					const trace = await rebuild(() => save(target, { [file]: text }));
					expect(trace.counters.graphBytesWritten).toBe(0);
					expectClean(target, pack, `${file}: ${text}`);
					return emitted(trace);
				};
				await change("reader.js", reader("3"));
				expect(await change("values.js", "export const VALUE = 5\n")).toEqual([
					"other.js#other",
				]);
				await change("reader.js", reader("VALUE"));
				expect(await change("values.js", "export const VALUE = 6\n")).toEqual([
					"other.js#other",
					"reader.js#read",
				]);
			});
		},
	);

	test("an input that an edit no longer needs leaves the stored graph", () => {
		const target = sourceProject({
			"main.js": 'import "./gone.js"\nconsole.log("kept")\n',
			"gone.js": 'console.log("gone")\n',
		});
		succeed(target, pack);
		const observed = () =>
			storedHead(target.store).head.observations.map((entry) =>
				path.basename(entry.path),
			);
		expect(observed()).toContain("gone.js");
		// The call stays on its line, or its family would keep an object from the line before.
		save(target, { "main.js": '\nconsole.log("kept")\n' });
		succeed(target, pack);
		expect(observed()).not.toContain("gone.js");
		expectClean(target, pack);
	});

	test.each(MODES)(
		"what only a removed query read is no input anymore, and what another module still asks is (%s)",
		async (mode) => {
			const ask = (...packages: Array<string>) =>
				packages
					.map(
						(name) =>
							`try { console.log(import.meta.resolve("${name}")) } catch (error) { console.log(error.code) }\n`,
					)
					.join("");
			const manifest = (name: string, version: number) => ({
				[`node_modules/${name}/package.json`]: `{ "name": "${name}", "version": "${version}.0.0", "exports": "./index.js" }\n`,
			});
			const target = sourceProject({
				"main.js": `import "./other.js"\n${ask("alone", "shared")}`,
				"other.js": ask("shared"),
				...manifest("alone", 1),
				...manifest("shared", 1),
				"node_modules/alone/index.js": "",
				"node_modules/shared/index.js": "",
			});
			await withRebuilds(mode, target, pack, async (rebuild) => {
				await rebuild(() => save(target, { "main.js": `import "./other.js"\n` }));
				expectClean(target, pack, "without queries");
				save(target, manifest("alone", 2));
				const main = `import "./other.js"\nconsole.log("edited")\n`;
				const edited = await rebuild(() => save(target, { "main.js": main }));
				expect(edited.counters).toMatchObject({ changedFiles: 1, moduleVisits: 0 });
				const shared = await rebuild(() => save(target, manifest("shared", 2)));
				expect(shared.details.rediscoverBecause).toEqual([
					path.join(target.graph.root, "node_modules/shared/package.json"),
				]);
			});
			expectClean(target, pack);
			save(target, manifest("alone", 3));
			expect(succeed(target, pack).mode).toBe("unchanged");
		},
	);

	test.each(MODES)(
		"edits that change much of the graph store it again, and the next edit is small (%s)",
		async (mode) => {
			const target = wide(16);
			await withRebuilds(mode, target, pack, async (rebuild) => {
				const edits: Array<Record<string, number>> = [];
				for (let index = 0; index < 16; index++) {
					edits.push((await rebuild(() => editBody(target, index))).counters);
					if (edits.at(-1)!.graphBytesWritten! > 0) break;
				}
				expect(edits.length).toBeGreaterThan(2);
				const { graphBytesWritten, headBytesWritten } = edits.at(-1)!;
				expect(graphBytesWritten).toBeGreaterThan(0);
				expect(headBytesWritten).toBeLessThan(edits[0]!.headBytesWritten!);
				expect(edits.at(-2)!.headBytesWritten).toBeLessThan(graphBytesWritten! / 3);
				expectClean(target, pack, "stored again");

				const next = (await rebuild(() => editBody(target, 15))).counters;
				expect(next.graphBytesWritten).toBe(0);
				expect(next.headBytesWritten).toBeLessThan(edits[1]!.headBytesWritten!);
			});
			expectClean(target, pack);
		},
	);

	test.each(MODES)(
		"a graph that is discovered again stores what changed in it, or itself when its modules did (%s)",
		async (mode) => {
			const target = constantReaders();
			await withRebuilds(mode, target, pack, async (rebuild) => {
				let version = 0;
				const discover = async (step: string, edits: Record<string, string>) => {
					const manifest = `{ "type": "module", "version": "${++version}.0.0" }\n`;
					const { counters, details } = await rebuild(() => {
						save(target, { "package.json": manifest });
						return save(target, edits);
					});
					expect(details.rediscoverBecause, step).toBeDefined();
					expectClean(target, pack, step);
					return counters.graphBytesWritten;
				};
				expect(await discover("a reader less", { "reader.js": reader("5") })).toBe(0);
				const edited = await rebuild(() => save(target, { "reader.js": reader("6") }));
				expect(edited.counters).toMatchObject({ moduleVisits: 0, graphBytesWritten: 0 });
				expectClean(target, pack, "an edit after it");
				const again = { "reader.js": reader("VALUE") };
				expect(await discover("the reader again", again)).toBe(0);
				const main = readFileSync(target.graph.entry, "utf8").replace(
					/import \{ padding0 \}.*\n/,
					"const padding0 = Number\n",
				);
				expect(await discover("a module less", { "main.js": main })).toBeGreaterThan(0);
			});
			expectClean(target, pack);
		},
	);

	test("an edit that asks for another package stores the graph again, and the next edit is small", () => {
		const target = wide(16);
		succeed(target, pack);
		const file = path.join(target.graph.root, moduleFile(3));
		writeFileSync(
			file,
			`${readFileSync(file, "utf8")}try {
	console.log(import.meta.resolve("fixture-pkg"));
} catch (error) {
	console.log(error.code);
}
`,
		);
		const asked = succeed(target, pack).counters;
		expect(asked.moduleVisits).toBe(0);
		expect(asked.graphBytesWritten).toBeGreaterThan(0);
		expectClean(target, pack);

		editBody(target, 9);
		expect(succeed(target, pack).counters.graphBytesWritten).toBe(0);
		expectClean(target, pack);
	});

	test("two products of one program share a stored graph, and an edit of one leaves the other's alone", () => {
		const target = wide(16);
		const second = { ...target, output: path.join(target.root, "out", "second", "app") };
		expect(succeed(target, pack).counters.graphBytesWritten).toBeGreaterThan(0);
		const graph = readFileSync(graphFile(target.store));
		const file = graphFile(target.store);
		expect(succeed(second, pack).counters.graphBytesWritten).toBe(0);

		editBody(target, 3);
		expect(succeed(target, pack).counters.graphBytesWritten).toBe(0);
		expect(readFileSync(file).equals(graph)).toBe(true);
		expect(succeed(second, pack).counters).toMatchObject({
			changedFiles: 1,
			graphBytesWritten: 0,
			moduleVisits: 0,
		});
		expectControlBytes(target, pack);
		expectControlBytes(second, pack);
	});

	test("measuring the records of a build counts the graph that it would store", () => {
		const target = wide(16);
		const { counters, details } = succeed(target, pack);
		const { recordBytesWritten } = details.storeCounters as Record<string, number>;
		const measured = build(cleanCopy(target), pack, ["--persist", "keys"]).trace!;
		const written = recordBytesWritten! + counters.graphBytesWritten!;
		// Each written record adds an envelope and a digest to what it holds.
		expect(measured.details.encodedRecordBytes).toBeLessThan(written);
		expect(measured.details.encodedRecordBytes).toBeGreaterThan(
			written - counters.graphBytesWritten!,
		);
	});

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

		test("an unchanged program is discovered again, and the build after it does nothing", () => {
			const target = edited();
			const { counters } = succeed(target, pack);
			expect(counters.moduleVisits).toBeGreaterThan(0);
			expect(counters.emissions).toBe(0);
			expectClean(target, pack);
			expect(succeed(target, pack).mode).toBe("unchanged");
		});

		test("an edited program is discovered again, and the edit after it is small", () => {
			const target = edited();
			editBody(target, 9);
			expect(succeed(target, pack).counters.moduleVisits).toBeGreaterThan(0);
			expectClean(target, pack);
			editBody(target, 2);
			expect(succeed(target, pack).counters).toMatchObject({
				moduleVisits: 0,
				graphBytesWritten: 0,
			});
			expectClean(target, pack);
		});

		test("a running session builds the next edit right, and so does a new process after it", async () => {
			const target = wide(16);
			await withRebuilds("watch", target, pack, async (rebuild) => {
				await rebuild(() => editBody(target, 5));
				damage(target);
				expect((await rebuild(() => editBody(target, 9))).counters.moduleVisits).toBe(0);
				expectControlBytes(target, pack);
			});
			editBody(target, 2);
			succeed(target, pack);
			expectClean(target, pack);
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
			expectClean(target, pack);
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
	])("a head that changes %s is discovered again", (_name, change) => {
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
		expectClean(target, pack);
	});

	test.each(["product record", "graph"])(
		"a %s of another schema is discovered again",
		(which) => {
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
			expectClean(target, pack);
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

		const recovers = (target: Project) => {
			succeed(target, pack);
			expectClean(target, pack);
			expect(succeed(target, pack).mode).toBe("unchanged");
			editBody(target, 9);
			expect(succeed(target, pack).counters.moduleVisits).toBe(0);
			expectClean(target, pack);
		};

		test.each([...(stores ? ["fail-blob-write"] : []), "fail-record-write"])(
			"finds the disk full keeps the executable and recovers (%s)",
			(fault) => {
				const { target, graph, before } = reverted();
				const record = recordFiles(target.store, "product");
				const failed = build(target, pack, ["--fault", fault]);
				expect(failed.status).toBe(1);
				expect(failed.stderr).toContain("is full");
				expect(executableDigest(target)).toBe(before);
				expect(recordFiles(target.store, "product")).toEqual(record);
				if (stores) expect(existsSync(graph)).toBe(fault !== "fail-blob-write");
				recovers(target);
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
			recovers(target);
		});

		test("is killed before the executable is in place keeps the last one and recovers", () => {
			const { target, before } = reverted();
			const record = recordFiles(target.store, "product");
			expect(build(target, pack, ["--fault", "kill-before-publish"]).status).toBeNull();
			expect(executableDigest(target)).toBe(before);
			expect(recordFiles(target.store, "product")).not.toEqual(record);
			recovers(target);
		});
	});
});

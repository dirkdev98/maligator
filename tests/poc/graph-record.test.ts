import { readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { moduleFile } from "../../bench/poc/scaling/graph.ts";
import { storedHead } from "../../bench/poc/scaling/harness.ts";
import type { TraceDocument } from "../../bench/poc/scaling/harness.ts";
import { buildCleanControl } from "./control-testing.ts";
import { editBody, expectClean, succeed, wide } from "./graph-record-testing.ts";
import {
	build,
	buildsNative,
	cleanCopy,
	graphFile,
	matchesNode,
	preparedPack,
	save,
	sourceProject,
	withRebuilds,
	removeProjects,
} from "./support.ts";
import type { Project } from "./support.ts";

afterAll(removeProjects);

const MODES = ["restart", "watch"] as const;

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
				await expectClean(target, pack);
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
			await expectClean(target, pack);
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
			await expectClean(target, pack);
			const unchanged = succeed(target, pack);
			expect(unchanged.mode).toBe("unchanged");
			expect(unchanged.counters).toMatchObject({ moduleVisits: 0, bodyOpens: 0 });

			editBody(target, 9, 2);
			expect(succeed(target, pack).counters).toMatchObject({
				bodyOpens: 1,
				moduleVisits: 0,
			});
			expect(matchesNode(target)).toBe(true);
			await expectClean(target, pack);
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
					await expectClean(target, pack, `${file}: ${text}`);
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

	test("an input that an edit no longer needs leaves the stored graph", async () => {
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
		await expectClean(target, pack);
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
				await expectClean(target, pack, "without queries");
				save(target, manifest("alone", 2));
				const main = `import "./other.js"\nconsole.log("edited")\n`;
				const edited = await rebuild(() => save(target, { "main.js": main }));
				expect(edited.counters).toMatchObject({ changedFiles: 1, moduleVisits: 0 });
				const shared = await rebuild(() => save(target, manifest("shared", 2)));
				expect(shared.details.rediscoverBecause).toEqual([
					path.join(target.graph.root, "node_modules/shared/package.json"),
				]);
			});
			await expectClean(target, pack);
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
				await expectClean(target, pack, "stored again");

				const next = (await rebuild(() => editBody(target, 15))).counters;
				expect(next.graphBytesWritten).toBe(0);
				expect(next.headBytesWritten).toBeLessThan(edits[1]!.headBytesWritten!);
			});
			await expectClean(target, pack);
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
					await expectClean(target, pack, step);
					return counters.graphBytesWritten;
				};
				expect(await discover("a reader less", { "reader.js": reader("5") })).toBe(0);
				const edited = await rebuild(() => save(target, { "reader.js": reader("6") }));
				expect(edited.counters).toMatchObject({ moduleVisits: 0, graphBytesWritten: 0 });
				await expectClean(target, pack, "an edit after it");
				const again = { "reader.js": reader("VALUE") };
				expect(await discover("the reader again", again)).toBe(0);
				const main = readFileSync(target.graph.entry, "utf8").replace(
					/import \{ padding0 \}.*\n/,
					"const padding0 = Number\n",
				);
				expect(await discover("a module less", { "main.js": main })).toBeGreaterThan(0);
			});
		},
	);

	test("an edit that asks for another package stores the graph again, and the next edit is small", async () => {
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
		await expectClean(target, pack);

		editBody(target, 9);
		expect(succeed(target, pack).counters.graphBytesWritten).toBe(0);
		await expectClean(target, pack);
	});

	test("two products of one program share a stored graph, and an edit of one leaves the other's alone", async () => {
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
		const { executable } = await buildCleanControl(target, pack);
		expect(readFileSync(target.output).equals(executable)).toBe(true);
		expect(readFileSync(second.output).equals(executable)).toBe(true);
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
});

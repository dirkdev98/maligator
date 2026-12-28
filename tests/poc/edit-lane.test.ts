import { existsSync, rmSync } from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { EDIT_CLASSES, editClass } from "../../bench/poc/edit-fuzz/classes.ts";
import { runLane } from "../../bench/poc/edit-fuzz/lane.ts";
import type { LaneReport } from "../../bench/poc/edit-fuzz/lane.ts";
import { expectCleanControlBytes } from "./control-testing.ts";
import {
	buildsNative,
	flipByte,
	preparedPack,
	recordFiles,
	recordValue,
	removeProjects,
	save,
	scratchRoot,
	sourceProject,
	withRebuilds,
} from "./support.ts";

afterAll(removeProjects);

function firstDivergence(report: LaneReport): string {
	return JSON.stringify(report.summary?.firstDivergence ?? null, null, 2);
}

describe.skipIf(!buildsNative)("edit lane", () => {
	let pack = "";
	beforeAll(() => {
		pack = preparedPack();
	}, 30 * 60_000);

	test("after every edit class the watch session, a restart and a clean build behave like Node and the restart equals the clean build", async () => {
		const report = await runLane({
			seed: 42,
			steps: 0,
			untilCovered: true,
			classes: EDIT_CLASSES,
			pack,
			directory: scratchRoot(),
			log: () => {},
		});
		expect(report.summary?.verdict, firstDivergence(report)).toBe("ok");
		expect(report.summary?.uncovered).toEqual([]);
	}, 120_000);

	test("a restart that keeps its previous executable stops the lane at that step with a reproducer", async () => {
		const report = await runLane({
			seed: 42,
			steps: 3,
			classes: [editClass("export-constant")],
			pack,
			directory: scratchRoot(),
			staleControl: 2,
			log: () => {},
		});
		const failed = report.summary?.firstDivergence;
		expect(failed?.step, firstDivergence(report)).toBe(2);
		expect(failed?.divergences.map((divergence) => divergence.arm)).toContain("restart");
		expect(existsSync(path.join(failed!.reproducer!, "before", "main.js"))).toBe(true);
		expect(existsSync(path.join(failed!.reproducer!, "after", "main.js"))).toBe(true);
	}, 60_000);
});

const alpha = 'export function alpha() { return "alpha"; }\nconsole.log(alpha());\n';
const beta = 'export function beta() { return "beta"; }\nconsole.log(beta());\n';
const alphaImportsBeta = `import { beta } from "./beta.js";
${alpha.replace("console.log(alpha())", "console.log(alpha(), beta())")}`;
const betaImportsAlpha = `import { alpha } from "./alpha.js";
${beta.replace("console.log(beta())", "console.log(beta(), alpha())")}`;
const main = `import "./alpha.js";
import "./beta.js";
import * as exposed from "./hub.js";
console.log(Object.keys(exposed).sort().join(","));
`;
const mainWithTree = `import "./tree.js";\n${main}`;
const mainCallingAlpha = `import { alpha } from "./alpha.js";\n${mainWithTree}console.log(alpha());\n`;
const names = 'export const original = "original";\n';
const namesWithExtra = `${names}export const extra = "extra";\n`;
const reordered = main.replace(
	'import "./alpha.js";\nimport "./beta.js";',
	'import "./beta.js";\nimport "./alpha.js";',
);

function graphProject(initial: Readonly<Record<string, string>> = {}) {
	return sourceProject({
		"main.js": main,
		"alpha.js": alpha,
		"beta.js": beta,
		"hub.js": 'export * from "./barrel.js";\nexport * as detail from "./names.js";\n',
		"barrel.js":
			'export * from "./names.js";\nexport { original as renamed } from "./names.js";\n',
		"names.js": names,
		"tree.js": 'import "./leaf.js";\nconsole.log("tree");\n',
		"leaf.js": 'console.log("leaf");\n',
		...initial,
	});
}

describe.skipIf(!buildsNative)("graph edits", () => {
	let pack = "";
	beforeAll(() => {
		pack = preparedPack();
	}, 30 * 60_000);

	describe.each(["restart", "watch"] as const)("%s", (mode) => {
		test.each([
			["an import of an already reachable module", {}, { "alpha.js": alphaImportsBeta }],
			["an import that brings two modules into reach", {}, { "main.js": mainWithTree }],
			[
				"removing an import that leaves two modules unreachable",
				{ "main.js": mainWithTree },
				{ "main.js": main },
			],
			[
				"an export added through a chain of reexports",
				{},
				{ "names.js": namesWithExtra },
			],
			[
				"an export removed through a chain of reexports",
				{ "names.js": namesWithExtra },
				{ "names.js": names },
			],
			[
				"an import that closes a cycle",
				{ "alpha.js": alphaImportsBeta },
				{ "beta.js": betaImportsAlpha },
			],
			["a reordering that changes evaluation order", {}, { "main.js": reordered }],
		] satisfies ReadonlyArray<
			readonly [
				string,
				Readonly<Record<string, string>>,
				Readonly<Record<string, string>>,
			]
		>)("publishes the clean executable after %s", async (_name, before, edit) => {
			const target = graphProject(before);
			await withRebuilds(mode, target, pack, async (rebuild) => {
				await rebuild(() => save(target, edit));
				await expectCleanControlBytes(target, pack);
			});
		});

		test.each([
			["damaged", flipByte],
			["evicted", rmSync],
		] as const)(
			"publishes the clean executable with a %s module record, also once an edit needs it",
			async (_name, damage) => {
				const target = graphProject();
				await withRebuilds(mode, target, pack, async (rebuild) => {
					const record = recordFiles(target.store, "module").find(
						({ file }) =>
							recordValue<{ outline: { id: string } }>(file).outline.id === "alpha.js",
					)!;
					const trace = await rebuild(() => {
						damage(record.file);
						return save(target, { "main.js": mainWithTree });
					});
					await expectCleanControlBytes(target, pack);
					if (mode === "watch")
						expect(trace.counters.moduleRecordMemoryHits).toBeGreaterThan(0);
					await rebuild(() => save(target, { "main.js": mainCallingAlpha }));
					await expectCleanControlBytes(target, pack);
				});
			},
		);
	});

	test("one watch session publishes the clean executable through graph edits and reversals", async () => {
		const target = graphProject();
		const edits: ReadonlyArray<Readonly<Record<string, string>>> = [
			{ "main.js": reordered },
			{ "alpha.js": alphaImportsBeta },
			{ "beta.js": betaImportsAlpha },
			{ "names.js": namesWithExtra },
			{ "main.js": mainWithTree },
			{ "main.js": reordered },
			{ "names.js": names },
			{ "beta.js": beta },
			{ "alpha.js": alpha },
			{ "main.js": main },
		];
		await withRebuilds("watch", target, pack, async (rebuild) => {
			for (const edit of edits) {
				await rebuild(() => save(target, edit));
				await expectCleanControlBytes(target, pack);
			}
		});
	}, 60_000);
});

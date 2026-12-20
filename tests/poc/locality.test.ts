import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { editLeaf, leafConstants, moduleFile } from "../../bench/poc/scaling/graph.ts";
import type { TraceDocument } from "../../bench/poc/scaling/harness.ts";
import {
	build,
	canLink,
	cleanCopy,
	executableDigest,
	preparedPack,
	project,
	removeProjects,
	scratchRoot,
} from "./support.ts";
import type { Project } from "./support.ts";

afterAll(removeProjects);

const MODULES = 32;
const EDITED = moduleFile(5);
const INPUT = "7";

/** Writes `files` (path to text) into a fresh ESM package whose entry is `main.js`. */
function program(files: Readonly<Record<string, string>>): Project {
	const root = scratchRoot();
	const source = path.join(root, "graph");
	mkdirSync(path.join(root, "out"));
	const all = { "package.json": '{ "type": "module" }\n', ...files };
	for (const [file, text] of Object.entries(all)) {
		mkdirSync(path.dirname(path.join(source, file)), { recursive: true });
		writeFileSync(path.join(source, file), text);
	}
	return {
		root,
		graph: {
			root: source,
			entry: path.join(source, "main.js"),
			files: Object.keys(all),
			leaves: [],
			sourceBytes: 0,
		},
		options: { leaves: 0, modules: Object.keys(files).length, variant: "wide", terms: 0 },
		store: path.join(root, "store"),
		output: path.join(root, "out", "app"),
	};
}

/**
 * 32 modules of independent private leaves; each module exports the sum of its
 * leaves and the entry prints the sum of all 32. Leaf `j` returns `x + (j + 1)`, so
 * rewriting `leaf0` of one module to `x + 9` raises the checksum by exactly 8.
 */
function wideProgram(leavesPerModule: number): Project {
	const files: Record<string, string> = {};
	const leaves = Array.from({ length: leavesPerModule }, (_, index) => `leaf${index}`);
	const bodies = leaves.map(
		(name, index) => `function ${name}(x) {\n\treturn x + ${index + 1};\n}\n`,
	);
	const calls = leaves.map((name) => `${name}(x)`).join(" + ");
	for (let module = 0; module < MODULES; module++)
		files[moduleFile(module)] =
			`${bodies.join("\n")}\nexport function sum(x) {\n\treturn ${calls};\n}\n`;
	const imports = Array.from(
		{ length: MODULES },
		(_, module) => `import { sum as s${module} } from "./${moduleFile(module)}";`,
	);
	const sums = Array.from({ length: MODULES }, (_, module) => `s${module}(n)`);
	files["main.js"] =
		`${imports.join("\n")}\n\nconst n = Number(process.argv[2]);\nconsole.log(${sums.join(" + ")});\n`;
	return program(files);
}

function rewrite(target: Project, file: string, edit: (text: string) => string): void {
	const absolute = path.join(target.graph.root, file);
	const before = readFileSync(absolute, "utf8");
	const after = edit(before);
	if (after === before) throw new Error(`the edit left ${file} unchanged`);
	writeFileSync(absolute, after);
}

function traced(
	target: Project,
	pack: string,
	args: ReadonlyArray<string> = [],
): TraceDocument {
	const result = build(target, pack, args);
	if (result.status !== 0 || !result.trace?.ok)
		throw new Error(`build failed (${result.status}):\n${result.stderr}`);
	return result.trace;
}

function checksum(executable: string): number {
	const result = spawnSync(executable, [INPUT], { encoding: "utf8" });
	if (result.status !== 0) throw new Error(`${executable} exited ${result.status}`);
	return Number(result.stdout);
}

function nodeChecksum(target: Project): number {
	const result = spawnSync(process.execPath, [target.graph.entry, INPUT], {
		encoding: "utf8",
	});
	return Number(result.stdout);
}

/** Families whose object digest differs from `before`'s, or that `before` did not have. */
function changedObjects(before: TraceDocument, after: TraceDocument): Array<string> {
	const objects = new Map(before.families.map((family) => [family.id, family.object]));
	return after.families
		.filter((family) => objects.get(family.id) !== family.object)
		.map((family) => family.id);
}

describe.skipIf(!canLink)("R10 edit locality on 32 modules", () => {
	let pack = "";
	beforeAll(() => {
		pack = preparedPack();
	}, 30 * 60_000);

	test.each([8, 32, 128])(
		"with %i private leaves per module, a leaf edit lowers and emits only that leaf and equals a clean build",
		(perModule) => {
			const target = wideProgram(perModule);
			const cold = traced(target, pack);
			const before = checksum(target.output);
			expect(before).toBe(nodeChecksum(target));

			const restart = traced(target, pack);
			expect({
				mode: restart.mode,
				bodyOpens: restart.counters.bodyOpens,
				bodyLoads: restart.counters.bodyLoads,
				lowerings: restart.counters.lowerings,
				emissions: restart.counters.emissions,
				workerLaunches: restart.counters.workerLaunches,
				linkJobs: restart.counters.linkJobs,
			}).toEqual({
				mode: "unchanged",
				bodyOpens: 0,
				bodyLoads: 0,
				lowerings: 0,
				emissions: 0,
				workerLaunches: 0,
				linkJobs: 0,
			});

			rewrite(target, EDITED, (text) =>
				text.replace(
					"function leaf0(x) {\n\treturn x + 1;",
					"function leaf0(x) {\n\treturn x + 9;",
				),
			);
			const edit = traced(target, pack);
			expect(checksum(target.output)).toBe(before + 8);
			expect(checksum(target.output)).toBe(nodeChecksum(target));
			const changed = changedObjects(cold, edit);
			expect({
				changed,
				objectsChanged: edit.counters.objectsChanged,
				bodyLoads: edit.counters.bodyLoads,
				lowerings: edit.counters.lowerings,
				emissions: edit.counters.emissions,
				moduleVisits: edit.counters.moduleVisits,
				rediscoverBecause: edit.details.rediscoverBecause ?? null,
			}).toEqual({
				changed: [`${EDITED}#leaf0`],
				objectsChanged: 1,
				bodyLoads: 1,
				lowerings: 1,
				emissions: 1,
				moduleVisits: 0,
				rediscoverBecause: null,
			});
			// Keys are computed for the edited module's families only, never the program's.
			expect(edit.counters.familyVisits).toBeLessThanOrEqual(perModule + 1);

			const clean = cleanCopy(target);
			expect(build(clean, pack).status).toBe(0);
			expect(executableDigest(clean)).toBe(executableDigest(target));
		},
	);

	test("a declaration inserted before unrelated functions emits only itself and reuses every other record", () => {
		const target = wideProgram(8);
		const cold = traced(target, pack);
		const before = checksum(target.output);
		rewrite(
			target,
			EDITED,
			(text) => `function inserted(x) {\n\treturn x * 3;\n}\n\n${text}`,
		);
		const edit = traced(target, pack);
		expect(checksum(target.output)).toBe(before);
		expect({
			changed: changedObjects(cold, edit),
			bodyLoads: edit.counters.bodyLoads,
			lowerings: edit.counters.lowerings,
			emissions: edit.counters.emissions,
		}).toEqual({
			changed: [`${EDITED}#inserted`],
			bodyLoads: 1,
			lowerings: 1,
			emissions: 1,
		});
		const reused = edit.families.filter((family) => family.action !== "emitted").length;
		expect(reused / edit.families.length).toBeGreaterThanOrEqual(0.99);

		const clean = cleanCopy(target);
		expect(build(clean, pack).status).toBe(0);
		expect(executableDigest(clean)).toBe(executableDigest(target));
	});

	test("declaring a name an unedited function resolved as a global re-lowers and re-emits that function", () => {
		const target = program({
			"main.js":
				'import { next } from "./lib.js";\n\nconsole.log(next(Number(process.argv[2])));\n',
			"lib.js": "export function next(x) {\n\treturn Number(x) + 1;\n}\n",
		});
		traced(target, pack);
		expect(checksum(target.output)).toBe(8);
		rewrite(
			target,
			"lib.js",
			(text) => `function Number(x) {\n\treturn 41;\n}\n\n${text}`,
		);
		const edit = traced(target, pack);
		expect(checksum(target.output)).toBe(nodeChecksum(target));
		expect(
			edit.families
				.filter((family) => family.action === "emitted")
				.map((family) => family.id),
		).toEqual(["lib.js#Number", "lib.js#next"]);
	});
});

describe.skipIf(!canLink)("R10 edit work as the module graph grows", () => {
	let pack = "";
	beforeAll(() => {
		pack = preparedPack();
	}, 30 * 60_000);

	test("a private leaf edit reads, orders and emits as much at 8, 32 and 128 modules and equals a clean build", () => {
		// The normal command lists no families; the trace only reports its counters.
		const brief = ["--trace-brief"];
		const runs = [8, 32, 128].map((modules) => {
			const target = project({ modules, leaves: 4 * modules });
			const cold = traced(target, pack, brief);
			const leaf = target.graph.leaves.find((entry) => entry.file === EDITED)!;
			const values = leafConstants(target.options, leaf);
			values[0] = values[0]! + 1;
			editLeaf(target.graph, leaf, values);
			const edit = traced(target, pack, brief);

			const clean = cleanCopy(target);
			expect(build(clean, pack).status).toBe(0);
			expect(executableDigest(target)).toBe(executableDigest(clean));
			return {
				coldOrderSteps: cold.counters.linkOrderSteps!,
				edit: {
					moduleRecordReads: edit.counters.moduleRecordReads,
					linkOrderSteps: edit.counters.linkOrderSteps,
					emissions: edit.counters.emissions,
				},
			};
		});
		expect(runs.map((run) => run.edit)).toEqual(runs.map(() => runs[0]!.edit));
		expect(runs[0]!.edit.emissions).toBe(1);
		// The same counter grows with a cold build's graph, so the edit's stays put by not walking it.
		const coldSteps = runs.map((run) => run.coldOrderSteps);
		expect(coldSteps).toEqual([...coldSteps].sort((left, right) => left - right));
		expect(new Set(coldSteps).size).toBe(coldSteps.length);
	}, 180_000);
});

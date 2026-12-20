import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { prepareRunner, runnerForImage } from "../../bench/poc/runner/prepare.ts";
import { requireBuild } from "../../bench/poc/scaling/harness.ts";
import type { TraceDocument } from "../../bench/poc/scaling/harness.ts";
import type { ModuleOutline } from "../../src/compiler/compile.ts";
import {
	build,
	buildsNative,
	preparedPack,
	recordFiles,
	recordValue,
	removeProjects,
	sourceProject,
} from "./support.ts";
import type { Project } from "./support.ts";

afterAll(removeProjects);

function edit(project: Project, file: string, source: string): void {
	writeFileSync(path.join(project.graph.root, file), source);
}

function output(command: string, args: ReadonlyArray<string>): string {
	const run = spawnSync(command, args, { encoding: "utf8", timeout: 10_000 });
	expect(run.status, run.stderr || run.error?.message).toBe(0);
	return run.stdout;
}

function family(trace: TraceDocument, id: string) {
	const found = trace.families.find((entry) => entry.id === id);
	if (found === undefined) throw new Error(`missing family ${id} in trace`);
	return found;
}

function newCaptureLayout(project: Project, priorRecords: ReadonlySet<string>) {
	const outline = recordFiles(project.store, "module")
		.filter(({ file }) => !priorRecords.has(file))
		.map(({ file }) => recordValue<{ outline: ModuleOutline }>(file).outline)
		.find((outline) => outline.id === "pair.js");
	const owner = outline?.families.find(({ name }) => name === "pair");
	const sibling = outline?.families.find(({ name }) => name === "pair/g");
	if (owner === undefined || sibling === undefined)
		throw new Error("missing pair layout");
	return { layout: owner.layout, captures: sibling.captures };
}

describe.skipIf(!buildsNative)("incremental correctness across CLI restarts", () => {
	let pack = "";
	beforeAll(() => {
		pack = preparedPack();
	}, 30 * 60_000);

	function rebuild(project: Project, step: string, args: ReadonlyArray<string> = []) {
		return requireBuild(step, build(project, pack, args));
	}

	test.each(["initializer", "export alias"])(
		"an equal answer replaces persisted reverse dependencies after editing the %s",
		(change) => {
			const alias = change === "export alias";
			const values = (a: number, b: number, selected: "A" | "B") =>
				`const A = ${a}\nconst B = ${b}\nexport { A, B, ${selected} as selected }\n`;
			const reader = (input: string) =>
				`import { A, B, selected } from "./values.js"\nexport const value = ${input} + 1\n`;
			const project = sourceProject({
				"values.js": values(4, 4, "A"),
				"reader.js": reader(alias ? "selected" : "A"),
				"consumer.js":
					'import { value } from "./reader.js"\nexport function consume(x) { return x * value }\n',
				"main.js":
					'import { consume } from "./consumer.js"\nconsole.log(consume(Number(process.argv[2])))\n',
			});
			const checkOutput = (expected: string) => {
				const node = output(process.execPath, [project.graph.entry, "3"]);
				expect(node).toBe(expected);
				expect(output(project.output, ["3"])).toBe(node);
			};
			const consumer = "consumer.js#consume";
			rebuild(project, `${change}: seed`);
			checkOutput("15\n");

			if (alias) edit(project, "values.js", values(4, 4, "B"));
			else edit(project, "reader.js", reader("B"));
			const switched = rebuild(project, `${change}: switch to B`);
			expect(switched.counters.solverVisits).toBe(1);
			expect(family(switched, consumer).action).toBe("reused-product");
			checkOutput("15\n");

			const selected = alias ? "B" : "A";
			edit(project, "values.js", values(12, 4, selected));
			const oldInput = rebuild(project, `${change}: edit A`);
			expect(oldInput.counters.solverVisits).toBe(1);
			expect(oldInput.counters.nodesCreated).toBe(1);
			expect(family(oldInput, consumer).action).toBe("reused-product");
			checkOutput("15\n");

			edit(project, "values.js", values(12, 8, selected));
			const newInput = rebuild(project, `${change}: edit B`);
			expect(newInput.counters.solverVisits).toBe(2);
			expect(family(newInput, consumer).action).toBe("emitted");
			checkOutput("27\n");
		},
	);

	test.each(["native", "portable"])(
		"a %s build updates an unchanged closure when a sibling edit moves its capture slot",
		(product) => {
			const pair = (body: string, revision: number) => `export function pair(a, c) {
	const f = () => ${body}
	const g = () => c * 10
	return [f, g]
}
export function marker() { return ${revision} }
`;
			const project = sourceProject({
				"pair.js": pair("a + c", 1),
				"main.js": `import { pair, marker } from "./pair.js"
const [f, g] = pair(2, 7)
console.log(f(), g(), marker())
`,
			});
			const runners = product === "portable" ? prepareRunner(pack) : undefined;
			const productArgs = product === "portable" ? [project.output] : [];
			const args =
				product === "portable"
					? ["--product", "portable", "--fault", "refuse-native-output"]
					: [];
			const checkOutput = (expected: string) => {
				const node = output(process.execPath, [project.graph.entry]);
				expect(node).toBe(expected);
				const runner =
					runners === undefined
						? project.output
						: runnerForImage(runners, readFileSync(project.output));
				expect(output(runner, productArgs)).toBe(node);
			};
			const g = "pair.js#pair/g";
			const seed = rebuild(project, `${product}: seed`, args);
			checkOutput("9 70 1\n");
			const before = newCaptureLayout(project, new Set());
			expect(before.captures).toHaveLength(1);
			const capturedC = before.captures[0]!;
			expect(before.layout.indexOf(capturedC)).toBe(1);
			const records = new Set(
				recordFiles(project.store, "module").map(({ file }) => file),
			);

			const noA = "(false ? a : 0) + c";
			edit(project, "pair.js", pair(noA, 1));
			const shrunk = rebuild(project, `${product}: remove capture`, args);
			const after = newCaptureLayout(project, records);
			expect(after.captures).toEqual([capturedC]);
			expect(after.layout).toEqual([capturedC]);
			expect(family(shrunk, g).symbol).toBe(family(seed, g).symbol);
			checkOutput("7 70 1\n");

			edit(project, "pair.js", pair(noA, 2));
			rebuild(project, `${product}: edit marker`, args);
			checkOutput("7 70 2\n");
			const shrunkRecords = new Set(
				recordFiles(project.store, "module").map(({ file }) => file),
			);
			edit(project, "pair.js", pair("a + c", 2));
			const restored = rebuild(project, `${product}: restore capture`, args);
			expect(family(restored, g).symbol).toBe(family(seed, g).symbol);
			expect(newCaptureLayout(project, shrunkRecords)).toEqual(before);
			checkOutput("9 70 2\n");
		},
	);
});

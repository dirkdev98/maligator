import { spawnSync } from "node:child_process";
import { readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { requireBuild } from "../../bench/poc/scaling/harness.ts";
import type { TraceDocument } from "../../bench/poc/scaling/harness.ts";
import { LIMITS } from "../../src/compiler/limits.ts";
import { prepareRunner, runnerForImage } from "../../src/runtime-pack/runner.ts";
import { decodeRecord, Store } from "../../src/store/store.ts";
import {
	build,
	buildsNative,
	cleanCopy,
	controlBuild,
	expectControlBytes,
	graphFile,
	LEAF_INPUTS,
	LEAF_MAIN,
	leafModule,
	preparedPack,
	recordFiles,
	removeProjects,
	save,
	sourceProject,
	withRebuilds,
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

function emittedFamilies({ families }: TraceDocument): Array<string> {
	return families
		.filter(({ action }) => action === "emitted")
		.map(({ id }) => id)
		.toSorted();
}

function objects({ families }: TraceDocument) {
	return families.map(({ id, object }) => ({ id, object }));
}

describe.skipIf(!buildsNative)("incremental correctness across CLI restarts", () => {
	let pack = "";
	beforeAll(() => {
		pack = preparedPack();
	}, 30 * 60_000);

	function rebuild(project: Project, step: string, args: ReadonlyArray<string> = []) {
		return requireBuild(step, build(project, pack, args));
	}

	test("the warnings of a build are about the source it compiled", () => {
		const project = sourceProject({
			"lib.js": "export const read = () => 1;\n",
			"main.js": 'import { read } from "./lib.js";\nconsole.log(read());\n',
		});
		const warnings = (step: string, lib?: string) => {
			if (lib !== undefined) edit(project, "lib.js", lib);
			const { lockedWrites, unlinkedLocales } = rebuild(project, step).details;
			return { lockedWrites, unlinkedLocales };
		};
		const both = `export const read = () => {
	Math.random = () => 4;
	return new Intl.NumberFormat("nl").format(1.5);
};
`;
		const write = { file: "lib.js", column: 2, target: "Math.random" };
		const none = { lockedWrites: undefined, unlinkedLocales: undefined };

		expect(warnings("nothing to say")).toEqual(none);
		const added = { lockedWrites: [{ ...write, line: 2 }], unlinkedLocales: ["nl"] };
		expect(warnings("both added", both)).toEqual(added);
		expect(warnings("no edit").lockedWrites).toEqual(added.lockedWrites);
		expect(warnings("both moved", `\n\n${both}`)).toEqual({
			lockedWrites: [{ ...write, line: 4 }],
			unlinkedLocales: ["nl"],
		});
		expect(
			warnings("both gone", both.replace("nl", "en").replace("Math", "({})")),
		).toEqual(none);
	});

	/** A call keeps a function from being copied into its callers. */
	const kept = "function mark() {}\n";

	type Switched = "initializer" | "export alias";
	interface SwitchEdit {
		readonly step: string;
		readonly files: Readonly<Record<string, string>>;
		readonly printed: string;
		/** Whether the function behind the reader compiles again. */
		readonly reaches: boolean;
		readonly solverVisits: number;
	}

	/** `consume(3)` is `3 * (source + 1)`, where the source moves from A to B, which equals it. */
	function importSwitch(switched: Switched): {
		readonly files: Readonly<Record<string, string>> & { readonly "main.js": string };
		readonly edits: ReadonlyArray<SwitchEdit>;
	} {
		const alias = switched === "export alias";
		const values = (a: number, b: number, selected: "A" | "B") =>
			`const A = ${a}\nconst B = ${b}\nexport { A, B, ${selected} as selected }\n`;
		const reader = (input: string) =>
			`import { A, B, selected } from "./values.js"\nexport const value = ${input} + 1\n`;
		const selected = alias ? "B" : "A";
		return {
			files: {
				"values.js": values(4, 4, "A"),
				"reader.js": reader(alias ? "selected" : "A"),
				"consumer.js":
					'import { value } from "./reader.js"\nexport function consume(x) { return x * value }\n',
				"main.js":
					'import { consume } from "./consumer.js"\nconsole.log(consume(Number(process.argv[2])))\n',
			},
			edits: [
				{
					step: "switch to B",
					files: alias
						? { "values.js": values(4, 4, "B") }
						: { "reader.js": reader("B") },
					printed: "15\n",
					reaches: false,
					solverVisits: 1,
				},
				{
					step: "edit A",
					files: { "values.js": values(12, 4, selected) },
					printed: "15\n",
					reaches: false,
					solverVisits: 1,
				},
				{
					step: "edit B",
					files: { "values.js": values(12, 8, selected) },
					printed: "27\n",
					reaches: true,
					solverVisits: 2,
				},
			],
		};
	}

	const CONSUMER = "consumer.js#consume";

	function expectPrinted(project: Project, args: ReadonlyArray<string>, printed: string) {
		expect(output(process.execPath, [project.graph.entry, ...args])).toBe(printed);
		expect(output(project.output, args)).toBe(printed);
	}

	const SCHEDULES = {
		"across restarts": { mode: "restart", args: [] },
		"on shuffled workers": {
			mode: "restart",
			args: ["--workers", "7", "--perturb", "3"],
		},
		// Placed for development, where a session may patch the executable instead of linking.
		"in a watch session": { mode: "watch", args: [] },
	} as const;

	test.each(
		(["initializer", "export alias"] as const).flatMap((switched) =>
			Object.keys(SCHEDULES).map(
				(schedule) => [switched, schedule as keyof typeof SCHEDULES] as const,
			),
		),
	)(
		"an equal answer replaces persisted reverse dependencies after editing the %s %s",
		async (switched, schedule) => {
			const { mode, args } = SCHEDULES[schedule];
			const { files, edits } = importSwitch(switched);
			const project = sourceProject(files);
			await withRebuilds(
				mode,
				project,
				pack,
				async (rebuild) => {
					expectPrinted(project, ["3"], "15\n");
					if (mode === "restart") expectControlBytes(project, pack, "seed");
					for (const { step, files: edited, printed, reaches, solverVisits } of edits) {
						const trace = await rebuild(() => save(project, edited));
						expectPrinted(project, ["3"], printed);
						if (mode === "restart") expectControlBytes(project, pack, step);
						expect(trace.counters.solverVisits, step).toBe(solverVisits);
						expect(family(trace, CONSUMER).action, step).toBe(
							reaches ? "emitted" : "reused-product",
						);
						if (step === "edit A") expect(trace.counters.nodesCreated).toBe(1);
					}
				},
				args,
			);
			if (mode === "watch") {
				rebuild(project, "production build");
				expectControlBytes(project, pack, "production build");
			}
		},
	);

	/** Modules that no edit of a program beside them touches or reaches. */
	const BESIDE = {
		"a CommonJS module": {
			files: { "unchanged.cjs": "exports.unchanged = 1\n" },
			main: 'import "./unchanged.cjs"\n',
		},
		"a worker": {
			files: { "child.mjs": "export {}\n" },
			main: `import { Worker } from "node:worker_threads"
new Worker(new URL("./child.mjs", import.meta.url))
`,
		},
	} as const;
	const beside = Object.keys(BESIDE) as Array<keyof typeof BESIDE>;

	/** What a build that kept the previous graph has in its trace. */
	const KEPT_GRAPH = { rediscoverBecause: null, moduleVisits: 0 };
	function graphWork({ counters, details }: TraceDocument) {
		return {
			rediscoverBecause: details.rediscoverBecause ?? null,
			moduleVisits: counters.moduleVisits,
		};
	}

	test.each(beside)(
		"beside %s, only the last edit of a switch reaches the consumer",
		(other) => {
			const { files, edits } = importSwitch("initializer");
			const { main, files: added } = BESIDE[other];
			const project = sourceProject({
				...files,
				...added,
				"main.js": main + files["main.js"],
			});
			rebuild(project, "seed");
			for (const { step, files: edited, printed, reaches } of edits) {
				save(project, edited);
				const trace = rebuild(project, step);
				expectPrinted(project, ["3"], printed);
				expectControlBytes(project, pack, step);
				expect(family(trace, CONSUMER).action === "emitted", step).toBe(reaches);
				expect(graphWork(trace), step).toEqual(KEPT_GRAPH);
			}
		},
	);

	test.each(beside)(
		"beside %s, an edit of a private leaf compiles only that leaf",
		(other) => {
			const { main, files: added } = BESIDE[other];
			const project = sourceProject({
				...added,
				"lib.js": leafModule(),
				"main.js": main + LEAF_MAIN,
			});
			rebuild(project, "seed");
			save(project, { "lib.js": leafModule(24) });
			const trace = rebuild(project, "leaf");
			const control = controlBuild(project, pack);
			expect(readFileSync(project.output).equals(control.executable)).toBe(true);
			for (const input of LEAF_INPUTS)
				expect(output(project.output, [input])).toBe(output(control.output, [input]));
			expect(emittedFamilies(trace)).toEqual(["lib.js#step"]);
			expect(trace.counters).toMatchObject({ bodyOpens: 1, bodyLoads: 1 });
			expect(graphWork(trace)).toEqual(KEPT_GRAPH);
		},
	);

	interface GraphEdit {
		readonly change: string;
		readonly file: string;
		readonly source: string;
		/** The build has to use the previous graph; any other edit may discover it again. */
		readonly keepsGraph?: true;
	}
	interface GraphProgram {
		readonly files: Readonly<Record<string, string>>;
		readonly edits: ReadonlyArray<GraphEdit>;
	}

	const LINES = {
		wrapped: "exports.wrapped = (n) => half(n) + 1\n",
		spare: "exports.spare = 1\n",
		added: "exports.added = 2\n",
	};
	const dependency = (divisor: number, ...lines: Array<keyof typeof LINES>) =>
		`${kept}function half(n) { mark(); return n / ${divisor} }\n${lines.map((line) => LINES[line]).join("")}`;
	const counted = (factor: number, start = "") =>
		`${kept}${start}function times(n) { mark(); return n * ${factor} }
export function counted(n) { mark(); return times(n) }
`;
	const wrapperMain = (names: string, printed: string) =>
		`import { ${names} } from "./wrapper.cjs"
import { counted } from "./counted.js"
import "./side.js"
console.log(${printed}, counted(3))
`;
	const scale = (factor: number, rest = "") =>
		`${kept}function times(n) { mark(); return n * ${factor} }
export function scale(n) { mark(); return times(n) }
${rest}`;
	const bare = (name: string) => `if (globalThis.missing) exports.${name} = 1\n`;
	const leafOfBoth = (factor: number, constant: number, passed = "message") =>
		`${kept}function times(n) { mark(); return n * ${factor} }
export function leaf(n) { mark(); return times(n) }
export const LIMIT = ${constant}
export function ${passed}(n) { mark(); return "from " + n }
`;
	const child = (
		label: string,
		used = "message",
	) => `import { parentPort } from "node:worker_threads"
import { leaf, LIMIT, ${used} } from "./leaf.js"
export const DOUBLE = LIMIT * 2
parentPort.postMessage([${used}("${label}"), leaf(2), DOUBLE, import.meta.url.split("/").at(-1)].join())
`;
	const threads = (...urls: ReadonlyArray<string>) => `import { once } from "node:events"
import { Worker } from "node:worker_threads"
export async function threads() {
	const workers = [${urls.map((url) => `new Worker(new URL("${url}", import.meta.url))`).join(", ")}]
	for (const [message] of await Promise.all(workers.map((worker) => once(worker, "message"))))
		console.log(message)
}
`;
	const threadMain = (
		first: string,
		second: string,
		argument = 5,
	) => `import "./${first}.js"
import "./${second}.js"
import { threads } from "./threads.js"
import { leaf } from "./leaf.js"
console.log(leaf(${argument}))
threads()
`;
	const URL_OF_CHILD = `export const url = () => new URL("./child.mjs?x=1", import.meta.url)\n`;
	// Its own output keeps the module evaluated without the import.
	const loads = (loaded: string) =>
		`console.log("load")\nexport const load = async () => ${loaded}\n`;
	const starts = `import { load } from "./load.js"
import { url } from "./url.js"
export function start() { return load().then(({ Worker }) => url() && Worker && new Worker(url())) }
`;
	const passesOn = (value: number) => `export { LIMIT } from "./limit.js"
console.log("child", ${value})
`;
	const use = (added: number) => `const { scale } = require("./scale.js")
function add(n) { mark(); return n + ${added} }
function mark() {}
exports.scaled = (n) => add(scale(n))
exports.kept = "kept"
if (globalThis.missing) module.exports = require("./bare.js")
`;
	const facade = (chosen: string) => `const one = require("./one.cjs")
const two = require("./two.cjs")
exports.both = [one, two]
module.exports = ${chosen === "one" ? 'require("./one.cjs")' : 'require("./two.cjs")'}
`;
	const application = (factor: number, ...lines: ReadonlyArray<string>) =>
		`if (globalThis.missing) require("./absent.js")
const { add } = require("./add.js")
const data = require("./data.json")
console.log(require("./nested/package.json").type)
require("./nested/format.js")
function times(n) { mark(); return add(n) * ${factor} }
function mark() {}
exports.step = times
${lines.join("\n")}
console.log(times(3), data.value)
`;
	const readsAll = (operator: string) => `import * as all from "./all.js"
export function read(n) { return all.scale(n) ${operator} all.LIMIT + Object.keys(all).length }
`;
	const LATER = 'if (globalThis.missing) require("./later.js")';
	const graphs: Record<string, GraphProgram> = {
		"a program of CommonJS modules": {
			files: {
				"package.json": '{ "type": "commonjs" }\n',
				"main.js": application(2),
				"add.js": "exports.add = (n) => n + 1\n",
				"value.js": 'exports.value = "value"\n',
				"data.json": '{ "value": 1 }\n',
				"nested/package.json": '{ "type": "commonjs" }\n',
				"nested/format.js": "console.log(typeof module)\n",
			},
			edits: [
				{
					change: "a private function of the entry",
					file: "main.js",
					source: application(3),
					keepsGraph: true,
				},
				{
					change: "the function that the entry requires",
					file: "add.js",
					source: "exports.add = (n) => n + 2\n",
					keepsGraph: true,
				},
				{
					change: "how that function is exported",
					file: "add.js",
					source: "function add(n) { return n + 3 }\nmodule.exports = { add }\n",
				},
				{
					change: "what the module runs and exports besides",
					file: "add.js",
					source: 'console.log("add")\nexports.other = 1\nexports.add = (n) => n + 3\n',
				},
				{
					change: "a required JSON file",
					file: "data.json",
					source: '{ "value": 2 }\n',
					keepsGraph: true,
				},
				{
					change: "a request for a module that isn't there",
					file: "main.js",
					source: application(3, LATER),
				},
				{
					change: "the private function above that request",
					file: "main.js",
					source: application(4, LATER),
					keepsGraph: true,
				},
				{
					change: "a request for a module the program doesn't hold yet",
					file: "main.js",
					source: application(4, LATER, 'console.log(require("./value.js").value)'),
				},
				{
					change: "a required manifest that decides a format",
					file: "nested/package.json",
					source: '{ "type": "module" }\n',
				},
			],
		},
		"an ES module entry over CommonJS modules": {
			files: {
				"main.js": wrapperMain("wrapped", "wrapped(4)"),
				"wrapper.cjs": 'module.exports = require("./dependency.cjs")\n',
				"dependency.cjs": dependency(2, "wrapped", "spare"),
				"counted.js": counted(2),
				"side.js": 'console.log("side")\n',
			},
			edits: [
				{
					change: "a private function of an ES module",
					file: "counted.js",
					source: counted(3),
					keepsGraph: true,
				},
				{
					change: "an ES module that gets a body to evaluate",
					file: "counted.js",
					source: counted(3, 'console.log("counted")\n'),
					keepsGraph: true,
				},
				{
					change: "the entry's own body",
					file: "main.js",
					source: wrapperMain("wrapped", "wrapped(6)"),
					keepsGraph: true,
				},
				{
					change: "a private function of the CommonJS module",
					file: "dependency.cjs",
					source: dependency(4, "wrapped", "spare"),
					keepsGraph: true,
				},
				{
					change: "an export added behind the unchanged wrapper",
					file: "dependency.cjs",
					source: dependency(4, "wrapped", "spare", "added"),
				},
				{
					change: "an import of that export",
					file: "main.js",
					source: wrapperMain("wrapped, added", "wrapped(6), added"),
					keepsGraph: true,
				},
				{
					change: "an export removed behind the unchanged wrapper",
					file: "dependency.cjs",
					source: dependency(4, "wrapped", "added"),
				},
				{
					change: "the private function of the ES module again",
					file: "counted.js",
					source: counted(5, 'console.log("counted")\n'),
					keepsGraph: true,
				},
			],
		},
		"a CommonJS module whose own names come from another": {
			files: {
				"main.js": `import { first } from "./facade.cjs"\nconsole.log(first)\n`,
				"facade.cjs": facade("one"),
				"one.cjs": "exports.first = 1\n",
				"two.cjs": "exports.first = 2\nexports.second = 2\n",
			},
			edits: [
				{
					change: "which of the modules it requires it reexports",
					file: "facade.cjs",
					source: facade("two"),
				},
				{
					change: "an import of a name that only this one has",
					file: "main.js",
					source: `import { second } from "./facade.cjs"\nconsole.log(second)\n`,
				},
				{
					change: "that name renamed behind it",
					file: "two.cjs",
					source: "exports.first = 2\nexports.third = 3\nexports.second = 4\n",
				},
			],
		},
		"a CommonJS module that requires ES modules": {
			files: {
				"main.js": `import { kept, scaled } from "./use.cjs"
import { scale } from "./scale.js"
import "./bare.js"
console.log(scaled(4), scale(5), kept)
`,
				"use.cjs": use(1),
				"scale.js": scale(2),
				"bare.js": bare("zero"),
			},
			edits: [
				{
					change: "a private function of the required module",
					file: "scale.js",
					source: scale(3),
					keepsGraph: true,
				},
				{
					change: "a private function of the module that requires it",
					file: "use.cjs",
					source: use(2),
					keepsGraph: true,
				},
				{
					change: "an export added to the required module",
					file: "scale.js",
					source: scale(3, "export const added = 1\n"),
				},
				{
					change: "that export removed",
					file: "scale.js",
					source: scale(3),
				},
				{
					change: "a name that the wrapper takes from an ES module without exports",
					file: "bare.js",
					source: bare("another"),
				},
			],
		},
		"workers that share a module with the program": {
			files: {
				"main.js": threadMain("one", "two"),
				"one.js": 'console.log("one")\n',
				"two.js": 'console.log("two")\n',
				"threads.js": threads("./child.mjs"),
				"child.mjs": child("child"),
				"other.mjs": child("other"),
				"leaf.js": leafOfBoth(2, 4),
			},
			edits: [
				{
					change: "a private function both use",
					file: "leaf.js",
					source: leafOfBoth(3, 4),
					keepsGraph: true,
				},
				{
					change: "a constant that the worker's exports hold",
					file: "leaf.js",
					source: leafOfBoth(3, 5),
				},
				{
					change: "the worker itself",
					file: "child.mjs",
					source: child("changed"),
					keepsGraph: true,
				},
				{
					change: "a second URL of the same entry",
					file: "threads.js",
					source: threads("./child.mjs", "./child.mjs?x=1"),
				},
				{
					change: "another query in that URL",
					file: "threads.js",
					source: threads("./child.mjs", "./child.mjs?y=2"),
				},
				{
					change: "one of the two requests removed",
					file: "threads.js",
					source: threads("./child.mjs?y=2"),
				},
				{
					change: "a second entry",
					file: "threads.js",
					source: threads("./child.mjs?y=2", "./other.mjs"),
				},
				{
					change: "the private function again",
					file: "leaf.js",
					source: leafOfBoth(5, 5),
					keepsGraph: true,
				},
				{
					change: "the program's own entry, after a build that kept the graph",
					file: "main.js",
					source: threadMain("one", "two", 6),
				},
				{
					change: "a module that gets a body to evaluate",
					file: "leaf.js",
					source: `console.log("leaf")\n${leafOfBoth(5, 5)}`,
				},
				{
					change: "the second entry removed",
					file: "threads.js",
					source: threads("./child.mjs"),
				},
				{
					change: "the order in which modules evaluate",
					file: "main.js",
					source: threadMain("two", "one"),
				},
			],
		},
		"a worker that imports nothing but a constant it passes on": {
			files: {
				"main.js": 'import { start } from "./start.js"\nconsole.log("main")\nstart()\n',
				"start.js": starts,
				"url.js": URL_OF_CHILD,
				"load.js": loads('import("node:worker_threads")'),
				"child.mjs": passesOn(1),
				"limit.js": "export const LIMIT = 1\n",
			},
			edits: [
				{
					change: "the worker itself",
					file: "child.mjs",
					source: passesOn(2),
					keepsGraph: true,
				},
				{
					change: "the constant it passes on",
					file: "limit.js",
					source: "export const LIMIT = 2\n",
				},
				{
					change: "the only URL of the worker removed",
					file: "url.js",
					source: "export const url = () => undefined\n",
				},
				{
					change: "that URL added again",
					file: "url.js",
					source: URL_OF_CHILD,
				},
				{
					change: "the only import of the module that makes such a URL a worker's",
					file: "load.js",
					source: loads("({})"),
				},
				{
					change: "that import added again",
					file: "load.js",
					source: loads('import("node:worker_threads")'),
				},
			],
		},
		"a module that another reads as a namespace": {
			files: {
				"main.js": 'import { read } from "./read.js"\nconsole.log(read(3))\n',
				"read.js": readsAll("+"),
				"all.js": scale(2, "export const LIMIT = 3\n"),
			},
			edits: [
				{
					change: "the module that reads the namespace",
					file: "read.js",
					source: readsAll("-"),
					keepsGraph: true,
				},
				{
					change: "a private function behind the namespace",
					file: "all.js",
					source: scale(4, "export const LIMIT = 3\n"),
					keepsGraph: true,
				},
				{
					change: "a constant that the namespace holds",
					file: "all.js",
					source: scale(4, "export const LIMIT = 5\n"),
				},
				{
					change: "an export that the namespace gains",
					file: "all.js",
					source: scale(4, "export const LIMIT = 5\nexport const MORE = 1\n"),
				},
			],
		},
		"a dependency that is also a worker's entry": {
			files: {
				"main.js": `import { both } from "./both.mjs"
import { threads } from "./threads.js"
console.log(both(1))
threads()
`,
				"threads.js": threads(),
				"both.mjs": `import { isMainThread, parentPort } from "node:worker_threads"
${kept}export function both(n) { mark(); return "both " + n }
if (!isMainThread) parentPort.postMessage(both(2))
`,
			},
			edits: [
				{
					change: "a request for the dependency",
					file: "threads.js",
					source: threads("./both.mjs"),
				},
				{
					change: "that request removed",
					file: "threads.js",
					source: threads(),
				},
			],
		},
	};

	test.each(
		Object.keys(graphs).flatMap((name) =>
			(["restart", "watch"] as const).map((mode) => [name, mode] as const),
		),
	)("each edit of %s equals the control (%s)", async (name, mode) => {
		const { files, edits } = graphs[name]!;
		const project = sourceProject(files);
		await withRebuilds(mode, project, pack, async (rebuildAfter) => {
			for (const { change, file, source, keepsGraph } of edits) {
				const trace = await rebuildAfter(() => save(project, { [file]: source }));
				expect(output(project.output, []), change).toBe(
					output(process.execPath, [project.graph.entry]),
				);
				expectControlBytes(project, pack, change);
				if (keepsGraph) expect(graphWork(trace), change).toEqual(KEPT_GRAPH);
			}
		});
	});

	const LAST_MAIN = `import { LAST } from "./last.js"
${kept}function last(n) { mark(); return n * LAST }
console.log(last(3))
`;
	/** Modules that each add 1 to the constant of the module before. */
	const moduleChain = (length: number): Record<string, string> => ({
		"m1.js": "export const C1 = 1\n",
		...Object.fromEntries(
			Array.from({ length: length - 1 }, (_, index) => [
				`m${index + 2}.js`,
				`import { C${index + 1} } from "./m${index + 1}.js"
export const C${index + 2} = C${index + 1} + 1
`,
			]),
		),
		"last.js": `export { C${length} as LAST } from "./m${length}.js"\n`,
		"main.js": LAST_MAIN,
	});
	/**
	 * `one.js` and `two.js` import each other, and `two.js` evaluates first. Each prints, since
	 * an edit that changes whether a module has anything to evaluate discovers the graph again.
	 */
	const inCycle = (name: "ONE" | "TWO", initializer: string) => {
		const other = name === "ONE" ? "TWO" : "ONE";
		return {
			[`${name.toLowerCase()}.js`]: `import { ${other} } from "./${other.toLowerCase()}.js"
export const ${name} = ${initializer}
console.log("${name}")
`,
		};
	};

	interface ConstantEdit {
		readonly change: string;
		readonly files: Readonly<Record<string, string>>;
		/** Constants solved, and constants of the modules opened for it; absent when the build fails. */
		readonly work?: { readonly solverVisits: number; readonly constantsIndexed: number };
	}
	const constantPrograms: Record<
		string,
		{
			readonly files: Readonly<Record<string, string>>;
			readonly edits: ReadonlyArray<ConstantEdit>;
		}
	> = {
		...Object.fromEntries(
			[8, 32, 128].map((length) => [
				`a chain of ${length} modules`,
				{
					files: moduleChain(length),
					edits: [
						{
							change: "the first",
							files: { "m1.js": "export const C1 = 2\n" },
							work: { solverVisits: length, constantsIndexed: length },
						},
					],
				},
			]),
		),
		"a chain within one module": {
			files: {
				"last.js":
					"const A = 1\nconst B = A + 1\nconst C = B + 1\nexport const LAST = C + 1\n",
				"main.js": LAST_MAIN,
			},
			edits: [
				{
					change: "the first",
					files: {
						"last.js":
							"const A = 2\nconst B = A + 1\nconst C = B + 1\nexport const LAST = C + 1\n",
					},
					work: { solverVisits: 4, constantsIndexed: 4 },
				},
			],
		},
		"a diamond with arms of different lengths": {
			files: {
				"top.js": "export const TOP = 1\n",
				"short.js": 'import { TOP } from "./top.js"\nexport const SHORT = TOP * 10\n',
				"far.js": 'import { TOP } from "./top.js"\nexport const FAR = TOP + 1\n',
				"near.js": 'import { FAR } from "./far.js"\nexport const NEAR = FAR + 1\n',
				"last.js": `import { SHORT } from "./short.js"
import { NEAR } from "./near.js"
export const LAST = SHORT + NEAR
`,
				"main.js": LAST_MAIN,
			},
			edits: [
				{
					change: "the top",
					files: { "top.js": "export const TOP = 2\n" },
					work: { solverVisits: 5, constantsIndexed: 5 },
				},
			],
		},
		"a chain with an answer that can stay equal": {
			files: {
				"first.js": "export const FIRST = 4\n",
				"large.js":
					'import { FIRST } from "./first.js"\nexport const LARGE = FIRST > 2 ? 1 : 0\n',
				"next.js": 'import { LARGE } from "./large.js"\nexport const NEXT = LARGE + 1\n',
				"last.js": 'import { NEXT } from "./next.js"\nexport const LAST = NEXT + 1\n',
				"main.js": LAST_MAIN,
			},
			edits: [
				{
					change: "one that leaves it equal",
					files: { "first.js": "export const FIRST = 5\n" },
					work: { solverVisits: 2, constantsIndexed: 2 },
				},
				{
					change: "one that changes it",
					files: { "first.js": "export const FIRST = 1\n" },
					work: { solverVisits: 4, constantsIndexed: 4 },
				},
			],
		},
		"an alias passed on by another module": {
			files: {
				"values.js": "const A = 4\nconst B = 4\nexport { A as selected }\n",
				"passed.js":
					'import { selected } from "./values.js"\nexport const PASSED = selected\n',
				"last.js":
					'import { PASSED } from "./passed.js"\nexport const LAST = PASSED + 1\n',
				"main.js": LAST_MAIN,
			},
			edits: [
				{
					change: "a switch to an equal constant",
					files: {
						"values.js": "const A = 4\nconst B = 4\nexport { B as selected }\n",
					},
					work: { solverVisits: 2, constantsIndexed: 4 },
				},
				{
					change: "the constant switched to",
					files: {
						"values.js": "const A = 4\nconst B = 7\nexport { B as selected }\n",
					},
					work: { solverVisits: 3, constantsIndexed: 4 },
				},
			],
		},
		"a binding that is not always a constant": {
			files: {
				"any.js":
					'import "./other.js"\nexport const ANY = Math.abs(5)\nconsole.log(ANY)\n',
				"other.js": "export const OTHER = 1\n",
				"last.js":
					'import { ANY } from "./any.js"\nexport const LAST = ANY + 1\nconsole.log(LAST)\n',
				"main.js": LAST_MAIN,
			},
			edits: [
				{
					change: "a constant initializer",
					files: {
						"any.js": 'import "./other.js"\nexport const ANY = 6\nconsole.log(ANY)\n',
					},
					work: { solverVisits: 2, constantsIndexed: 2 },
				},
				{
					change: "one that runs code again",
					files: {
						"any.js":
							'import "./other.js"\nexport const ANY = Math.abs(7)\nconsole.log(ANY)\n',
					},
					work: { solverVisits: 1, constantsIndexed: 1 },
				},
			],
		},
		"a cycle of constants": {
			files: {
				...inCycle("ONE", "TWO + 1"),
				...inCycle("TWO", "1"),
				"last.js": `import { ONE } from "./one.js"
import { TWO } from "./two.js"
export const LAST = ONE * 10 + TWO
console.log("LAST")
`,
				"main.js": LAST_MAIN,
			},
			edits: [
				{
					change: "a read that closes it but never happens",
					files: inCycle("TWO", "1 > 2 ? ONE : 3"),
					work: { solverVisits: 3, constantsIndexed: 3 },
				},
				{
					change: "a read before initialization",
					files: inCycle("TWO", "ONE + 1"),
					work: { solverVisits: 4, constantsIndexed: 3 },
				},
				{
					change: "a split that leaves that read",
					files: inCycle("ONE", "5"),
					work: { solverVisits: 3, constantsIndexed: 3 },
				},
				{
					change: "a repair of that read",
					files: inCycle("TWO", "6"),
					work: { solverVisits: 2, constantsIndexed: 2 },
				},
				{
					change: "a cycle without the export the other reads",
					files: {
						...inCycle("ONE", "TWO + 2"),
						"two.js": 'import { ONE } from "./one.js"\nexport const OTHER = ONE\n',
					},
				},
				{
					change: "both ends again",
					files: { ...inCycle("ONE", "TWO + 2"), ...inCycle("TWO", "7") },
					work: { solverVisits: 3, constantsIndexed: 3 },
				},
			],
		},
	};

	test.each(Object.entries(constantPrograms))(
		"an edit of %s solves what it reaches as a clean build does",
		(_, { files, edits }) => {
			const run = (command: string, args: ReadonlyArray<string> = []) => {
				const { status, stdout } = spawnSync(command, args, { encoding: "utf8" });
				return { status, stdout };
			};
			const project = sourceProject(files);
			rebuild(project, "seed");
			for (const { change, files: edited, work } of edits) {
				save(project, edited);
				if (work === undefined) {
					const { status, stderr } = build(project, pack);
					const clean = build(cleanCopy(project), pack, [
						"--workers",
						"0",
						"--persist",
						"off",
					]);
					expect({ status, stderr }, change).toEqual({ status: 1, stderr: clean.stderr });
					continue;
				}
				const trace = rebuild(project, change);
				expect(run(project.output), change).toEqual(
					run(process.execPath, [project.graph.entry]),
				);
				expectControlBytes(project, pack, change);
				expect(graphWork(trace), change).toEqual(KEPT_GRAPH);
				expect(trace.counters, change).toMatchObject(work);
			}
		},
	);

	test("an edit follows evaluation order where a worker's modules link in another", () => {
		// The worker imports `base.js` back through `total.js`, which therefore links first.
		const total = (value: number) => `import { BASE } from "./base.js"
export const TOTAL = BASE + ${value}
export function total() { return TOTAL }
`;
		const project = sourceProject({
			"main.js": `import { start } from "./base.js"
import { double } from "./double.js"
console.log(double())
start()
`,
			"base.js": `import { Worker } from "node:worker_threads"
export const BASE = 2
export function start() { new Worker(new URL("./child.mjs", import.meta.url)) }
`,
			"child.mjs":
				'import { total } from "./total.js"\nif (total() === 0) console.log("zero")\n',
			"total.js": total(1),
			"double.js": `import { TOTAL } from "./total.js"
export const DOUBLE = TOTAL * 2
export function double() { return DOUBLE }
`,
		});
		rebuild(project, "seed");
		save(project, { "total.js": total(5) });
		const trace = rebuild(project, "constant");
		expect(graphWork(trace)).toEqual(KEPT_GRAPH);
		expect(output(project.output, [])).toBe("14\n");
		expectControlBytes(project, pack);
	});

	/** Reads the value of `read.js`, once before that has run when `calls.js` is first. */
	const readEarly = (imports: ReadonlyArray<string>, read: Record<string, string>) => ({
		"main.js": 'import { value } from "./cycle.js"\nconsole.log(value())\n',
		"cycle.js": `${imports.map((file) => `import "${file}"\n`).join("")}
import { read } from "./read.js"
export function value() { return read() }
`,
		"calls.js": `import { value } from "./cycle.js"
try { console.log("early", value()) } catch (error) { console.log(error.name) }
`,
		...read,
	});

	test.each<[string, (value: number) => Record<string, string>]>([
		[
			"a constant of a module that imports nothing",
			(value) => ({
				"read.js": 'import { A } from "./a.js"\nexport function read() { return A }\n',
				"a.js": `export const A = ${value}\n`,
			}),
		],
		[
			"a constant that follows from another module's",
			(value) => ({
				"read.js": 'import { B } from "./b.js"\nexport function read() { return B }\n',
				"b.js": 'import { A } from "./a.js"\nexport const B = A + 1\n',
				"a.js": `export const A = ${value}\n`,
			}),
		],
		[
			"a constant of its own",
			(value) => ({
				"read.js": `const A = ${value}\nexport function read() { return A }\n`,
			}),
		],
		[
			"a constant object",
			(value) => ({
				"read.js": 'import { O } from "./o.js"\nexport function read() { return O.a }\n',
				"o.js": `export const O = { a: ${value} }\n`,
			}),
		],
	])("a cycle reads %s only once its module has run", (_, read) => {
		const project = sourceProject(readEarly(["./calls.js"], read(1)));
		const agrees = (step: string) => {
			const trace = rebuild(project, step);
			expect(output(project.output, []), step).toBe(
				output(process.execPath, [project.graph.entry]),
			);
			expectControlBytes(project, pack, step);
			return trace;
		};
		agrees("seed");
		save(project, read(2));
		expect(graphWork(agrees("another value"))).toEqual(KEPT_GRAPH);
		save(project, readEarly(["./read.js", "./calls.js"], read(2)));
		agrees("evaluated before the cycle");
		save(project, readEarly(["./calls.js", "./read.js"], read(2)));
		agrees("evaluated after its caller again");
		save(project, { "calls.js": 'console.log("no cycle")\n' });
		agrees("without the cycle");
	});

	test("an import of `createPool` added to an import that was there starts its workers", () => {
		const lib = (
			used: string,
			value: string,
		) => `import { ${used} } from "maligator:workers"
export function lib() { return typeof ${value} }
`;
		const project = sourceProject({
			"main.js": 'import { lib } from "./lib.js"\nconsole.log(lib())\n',
			"lib.js": lib("Worker", "Worker"),
		});
		rebuild(project, "seed");
		save(project, { "lib.js": lib("Worker, createPool", "createPool") });
		rebuild(project, "pool");
		expect(output(project.output, [])).toBe("function\n");
		expectControlBytes(project, pack);
	});

	test.each(["restart", "watch"] as const)(
		"an import that gains options, and loses them again, starts the program a clean build starts (%s)",
		async (mode) => {
			const lib = (options: string) =>
				`export function load() { return import("node:process"${options}) }\n`;
			const project = sourceProject({
				"main.js": `import { load } from "./lib.js"
load().then((loaded) => console.log(typeof loaded.cwd), (error) => console.log(error.message))
`,
				"lib.js": lib(""),
			});
			await withRebuilds(mode, project, pack, async (rebuild) => {
				for (const options of [", {}", ""]) {
					await rebuild(() => save(project, { "lib.js": lib(options) }));
					expectPrinted(project, [], "function\n");
					expectControlBytes(project, pack, `options: ${options}`);
				}
			});
		},
	);

	const lookup = (name: string) => `function load() {
	return typeof process.getBuiltinModule("${name}")
}
console.log(load())
`;
	const initializer = (result: string) => `import { x } from "./a.js"
export const y = x + 1
export function read() { return ${result} }
`;

	/** Edits that change what a module or a declaration the build doesn't compile again gives the program. */
	const BEYOND: Record<
		string,
		{
			readonly files: Readonly<Record<string, string>>;
			/** Where the symbolic links of the project lead, by their own path. */
			readonly links?: Readonly<Record<string, string>>;
			readonly edits: ReadonlyArray<{
				readonly files: Readonly<Record<string, string>>;
				readonly printed: string;
			}>;
		}
	> = {
		"a constant that an unedited module passes on": {
			files: {
				"main.js": 'import { B } from "./b.js"\nconsole.log(B + 0)\n',
				"b.js": 'import { A } from "./a.js"\nexport const B = A * 10\n',
				"a.js": "export const A = 1\n",
			},
			edits: [
				{ files: { "a.js": "export const A = 2\n" }, printed: "20\n" },
				{
					files: { "main.js": 'import { B } from "./b.js"\nconsole.log(B + 1)\n' },
					printed: "21\n",
				},
			],
		},
		"the name of an export that only a worker's namespace holds": {
			files: {
				"main.js": `import { Worker } from "node:worker_threads"
new Worker(new URL("./child.js", import.meta.url))
`,
				"child.js": 'console.log("child")\nexport function before() { return 1 }\n',
			},
			edits: [
				{
					files: {
						"child.js": 'console.log("child")\nexport function after() { return 1 }\n',
					},
					printed: "child\n",
				},
			],
		},
		"a module that breaks as its static import becomes dynamic": {
			files: {
				"main.js": 'import "./load.js"\n',
				"load.js": 'import * as broken from "./broken.js"\nconsole.log(broken.x)\n',
				"broken.js": "export const x = 1\n",
			},
			edits: [
				{
					files: {
						"load.js":
							'import("./broken.js").catch((error) => console.log(error.name))\n',
						"broken.js": "export const x =\n",
					},
					printed: "SyntaxError\n",
				},
			],
		},
		"a module that breaks as its last import goes": {
			files: {
				"main.js": 'import "./load.js"\nconsole.log("main")\n',
				"load.js": 'import { x } from "./broken.js"\nconsole.log(x)\n',
				"broken.js": "export const x = 1\n",
			},
			edits: [
				{
					files: {
						"load.js": 'console.log("alone")\n',
						"broken.js": "export const x =\n",
					},
					printed: "alone\nmain\n",
				},
			],
		},
		"the names of a namespace that one of two star exports gave": {
			files: {
				"main.js":
					'import * as all from "./all.js"\nconsole.log(Object.keys(all).join())\n',
				"all.js": 'export * from "./a.js"\nexport * from "./b.js"\n',
				"a.js": "export const a = 1\n",
				"b.js": "export const b = 2\n",
			},
			edits: [
				{
					files: { "all.js": 'import "./a.js"\nexport * from "./b.js"\n' },
					printed: "b\n",
				},
			],
		},
		"a package whose manifest is a link to a data module": {
			files: {
				"main.js": `import data from "./meta.json" with { type: "json" }
import { value } from "demo"
console.log(data.exports, value)
`,
				"meta.json": '{ "exports": "./a.mjs" }\n',
				"node_modules/demo/a.mjs": 'export const value = "a"\n',
				"node_modules/demo/b.mjs": 'export const value = "b"\n',
			},
			links: { "node_modules/demo/package.json": "../../meta.json" },
			edits: [
				{ files: { "meta.json": '{ "exports": "./b.mjs" }\n' }, printed: "./b.mjs b\n" },
			],
		},
		"the built-in modules that a module imports for their effect": {
			files: { "main.js": "console.log(1)\n" },
			edits: [
				{ files: { "main.js": 'import "node:fs"\nconsole.log(1)\n' }, printed: "1\n" },
				{ files: { "main.js": 'import "node:os"\nconsole.log(1)\n' }, printed: "1\n" },
			],
		},
		"the built-in module that a function looks up": {
			files: { "main.js": lookup("os") },
			edits: [{ files: { "main.js": lookup("fs") }, printed: "object\n" }],
		},
		"a module body that only a function needs": {
			files: {
				"main.js": 'import { read } from "./b.js"\nconsole.log(read())\n',
				"b.js": initializer("2"),
				"a.js": "export const x = 3\n",
			},
			edits: [
				{ files: { "b.js": initializer("y") }, printed: "4\n" },
				{ files: { "b.js": initializer("2") }, printed: "2\n" },
				{ files: { "a.js": "export const x = 6\n" }, printed: "2\n" },
			],
		},
	};

	test.each(
		Object.keys(BEYOND).flatMap((name) =>
			(["restart", "watch"] as const).map((mode) => [name, mode] as const),
		),
	)("an edit reaches %s (%s)", async (name, mode) => {
		const { files, links = {}, edits } = BEYOND[name]!;
		const project = sourceProject(files);
		for (const [link, target] of Object.entries(links))
			symlinkSync(target, path.join(project.graph.root, link));
		await withRebuilds(mode, project, pack, async (rebuild) => {
			for (const { files: edited, printed } of edits) {
				await rebuild(() => save(project, edited));
				expectPrinted(project, [], printed);
				expectControlBytes(project, pack);
			}
		});
	});

	test("an edit of an entry that imports a built-in compiled from source keeps its namespace", () => {
		const main = (printed: string) => `import { connect } from "node:http2"
console.log(typeof connect, ${printed})
`;
		const project = sourceProject({ "main.js": main("1") });
		rebuild(project, "seed");
		save(project, { "main.js": main("2") });
		rebuild(project, "entry");
		expectPrinted(project, [], "function 2\n");
		expectControlBytes(project, pack);
	});

	test.each([
		["a CommonJS module", "dependency.cjs", dependency(2, "spare")],
		["a worker's module", "leaf.js", "export const = 1\n"],
	])(
		"an edit of %s that breaks the build reports what a clean build does",
		(_, file, broken) => {
			const name =
				file === "leaf.js"
					? "workers that share a module with the program"
					: "an ES module entry over CommonJS modules";
			const project = sourceProject(graphs[name]!.files);
			rebuild(project, "seed");
			const intact = readFileSync(project.output);
			save(project, { [file]: broken });
			const failed = build(project, pack);
			const clean = build(cleanCopy(project), pack, [
				"--workers",
				"0",
				"--persist",
				"off",
			]);
			expect(failed.status).toBe(1);
			expect(failed.stderr).toBe(clean.stderr);
			expect(readFileSync(project.output).equals(intact)).toBe(true);
			save(project, { [file]: graphs[name]!.files[file]! });
			rebuild(project, "repaired");
			expectControlBytes(project, pack);
		},
	);

	test("code emitted while a module compiles equals code emitted from the coordinator's inputs", () => {
		const posting = `import { parentPort } from "node:worker_threads"
parentPort.postMessage(import.meta.url.split("/").at(-1))
`;
		const files = {
			// Its call to `half` gives it inputs, all of which its own module decides.
			"plain.js": `${kept}function half(n) { mark(); return n / 2 | 0 }
export function plain(n) { return half(n) + 1 }
export const twice = (n) => n * 2
`,
			"child.mjs": posting,
			"linked.mjs": posting,
			"main.js": `import { once } from "node:events"
import { isMainThread, parentPort, Worker } from "node:worker_threads"
import { plain, twice } from "./plain.js"
if (isMainThread) {
	const workers = [
		new Worker(new URL("./child.mjs?x=1", import.meta.url)),
		new Worker(new URL("./link.mjs", import.meta.url)),
		new Worker(new URL("./main.js", import.meta.url)),
	]
	for (const [message] of await Promise.all(workers.map((worker) => once(worker, "message"))))
		console.log(message)
} else parentPort.postMessage(plain(twice(4)))
`,
		};
		const project = sourceProject(files);
		symlinkSync("linked.mjs", path.join(project.graph.root, "link.mjs"));
		const workers = ["--workers", "2"];
		const early = rebuild(project, "early", workers);
		expectPrinted(project, [], "child.mjs\nlinked.mjs\n5\n");

		// A module with an earlier revision emits nothing before the coordinator compared
		// the two, and without the records of that revision it then has to emit everything.
		const late = cleanCopy(project);
		for (const [file, source] of Object.entries(files))
			edit(project, file, `${source}// earlier\n`);
		rebuild(late, "earlier revision", workers);
		rmSync(path.join(late.store, "records", "module"), { recursive: true });
		for (const [file, source] of Object.entries(files)) edit(project, file, source);
		const coordinated = rebuild(late, "late", workers);

		const emitJobs = ({ jobs }: TraceDocument) =>
			new Set(jobs.filter(({ type }) => type === "emit").map(({ module }) => module));
		expect(emitJobs(early)).not.toContain("plain.js");
		expect(emitJobs(coordinated)).toEqual(new Set(Object.keys(files)));
		expect(coordinated.families.every(({ action }) => action === "emitted")).toBe(true);
		expect(objects(coordinated)).toEqual(objects(early));
		const control = controlBuild(project, pack);
		expect(objects(early)).toEqual(objects(control.trace));
		expect(readFileSync(late.output).equals(control.executable)).toBe(true);
	});

	test("code that a job emitted from other inputs than the build finds is emitted again", () => {
		const project = sourceProject({
			"main.js": `import { plain } from "./plain.js"
console.log(plain(7))
`,
			"plain.js": `${kept}function half(n) { mark(); return n / 2 | 0 }
export function plain(n) { return half(n) + 1 }
`,
		});
		const { status, stderr, trace } = build(project, pack, ["--fault", "forget-callees"]);
		expect(status, stderr).toBe(0);
		expect(trace!.counters.rejectedOutputs).toBeGreaterThan(0);
		expectControlBytes(project, pack);
	});

	test.each(["restart", "watch"] as const)(
		"an edit of a file that is a dependency, a worker and data reaches all three (%s)",
		async (mode) => {
			const leaf = (comment: string, printed: string) =>
				`import { isMainThread } from "node:worker_threads" // ${comment}
export const value = 1
if (!isMainThread) console.log("${printed}")
`;
			const project = sourceProject({
				"leaf.js": leaf("first", "started"),
				"main.js": `import { Worker } from "node:worker_threads"
import { value } from "./leaf.js"
import text from "./leaf.js" with { type: "text" }
import bytes from "./leaf.js" with { type: "bytes" }
console.log(value, text.trim() === String.fromCharCode(...bytes).trim(), text.trim())
new Worker(new URL("./leaf.js", import.meta.url))
`,
			});
			await withRebuilds(mode, project, pack, async (rebuildAfter) => {
				for (const [comment, printed] of [
					["second", "started"],
					["second", "started again"],
				] as const) {
					const source = leaf(comment, printed);
					const trace = await rebuildAfter(() => save(project, { "leaf.js": source }));
					const step = `${comment}, ${printed}`;
					expect(output(project.output, []), step).toBe(
						`1 true ${source.trim()}\n${printed}\n`,
					);
					expectControlBytes(project, pack, step);
					expect(graphWork(trace), step).toEqual(KEPT_GRAPH);
				}
			});
			expect(rebuild(project, "restart").mode).toBe("unchanged");
		},
	);

	test("an edit that only moves a function's limits compiles it as a clean build does", () => {
		const fields = Array.from({ length: 16 }, (_, index) => `#f${index}`);
		const box = (unused: string) => `export class Box {
	${fields.map((field) => `${field} = 1`).join("; ")}
	read(a) { const n = +a; ${unused} return [${fields.map((field) => `this.${field}`).join(", ")}] }
}
`;
		const main = `import { Box } from "./box.js"
console.log(new Box().read(process.argv[2]).length)
`;
		// Optimization removes it, so what is left of the function stays the same. Blanks of
		// the same length keep every source position where it was.
		const unused = "n * n + n;".repeat(160);
		const blank = " ".repeat(unused.length);
		const project = sourceProject({ "box.js": box(blank), "main.js": main });
		rebuild(project, "seed");
		edit(project, "box.js", box(unused));
		const edited = rebuild(project, "edited");
		const { trace: clean } = controlBuild(project, pack);
		expect(objects(edited)).toEqual(objects(clean));
		expect(output(project.output, ["3"])).toBe("16\n");
	});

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

			const noA = "(false ? a : 0) + c";
			edit(project, "pair.js", pair(noA, 1));
			const shrunk = rebuild(project, `${product}: remove capture`, args);
			expect(family(shrunk, g).symbol).toBe(family(seed, g).symbol);
			expect(family(shrunk, g).object).not.toBe(family(seed, g).object);
			checkOutput("7 70 1\n");

			edit(project, "pair.js", pair(noA, 2));
			rebuild(project, `${product}: edit marker`, args);
			checkOutput("7 70 2\n");
			edit(project, "pair.js", pair("a + c", 2));
			const restored = rebuild(project, `${product}: restore capture`, args);
			expect(family(restored, g).object).toBe(family(seed, g).object);
			checkOutput("9 70 2\n");
		},
	);

	test("an edit that changes only the body a function offers reaches the callers that can copy it", () => {
		const scale = (blank: string) =>
			`export function scale(n) { ${blank}if (n < 0) throw n; return n * 2 }\n`;
		const project = sourceProject({
			"scale.js": scale(""),
			"main.js": `import { scale } from "./scale.js"
export function use(n) { return [scale(n)] }
console.log(use(process.argv.length))
`,
		});
		const portable = {
			...cleanCopy(project),
			output: path.join(project.root, "app.image"),
		};
		const image = ["--product", "portable"];
		rebuild(project, "native seed");
		rebuild(portable, "portable seed", image);
		save(project, { "scale.js": scale("  ") });
		const native = rebuild(project, "native");
		expect(emittedFamilies(native)).toEqual(["main.js#use", "scale.js#scale"]);
		expectControlBytes(project, pack);
		const kept = rebuild(portable, "portable", image);
		expect(emittedFamilies(kept)).toEqual(["scale.js#scale"]);
		expect(kept.counters.modulesReopened).toBe(0);
	});

	test("an edit that moves only code that cannot throw gives a clean build's portable image", () => {
		const project = sourceProject({
			"main.js": "globalThis.x = true; console.log(  x ? 1 : 2)\n",
		});
		const image = ["--product", "portable"];
		rebuild(project, "seed", image);
		save(project, { "main.js": "globalThis.x = true; console.log( (x) ? 1 : 2)\n" });
		rebuild(project, "edited", image);
		const { executable } = controlBuild(project, pack, image);
		expect(readFileSync(project.output).equals(executable)).toBe(true);
	});

	interface CallEdit {
		readonly change: string;
		readonly files: Readonly<Record<string, string>>;
		/** The families that compile again; every other one keeps its product. */
		readonly emitted: ReadonlyArray<string>;
	}
	interface CallProgram {
		readonly files: Readonly<Record<string, string>>;
		readonly edits: ReadonlyArray<CallEdit>;
	}

	const commonJsMain =
		"import { use, other } from './use.cjs'\nconsole.log(use(7), other(7))\n";
	const exporting = (a: string, b: string, read: "A" | "B", noise = 1) =>
		`function A(s) { return ${a} }
function B(s) { return ${b} }
exports.read = ${read}
exports.noise = function noise() { return ${noise} }
`;
	const numbers = (
		a: string,
		b: string,
	) => `${kept}export function A(s) { mark(); return ${a} }
export function B(s) { mark(); return ${b} }
`;
	const forwarding = (read: "A" | "B") => `import { A, B } from "./numbers.js"
export function read(s) { return ${read}(s) }
`;
	const store = (at: string, noise = 1) => `${kept}export class Store {
	constructor(base) { this.base = base }
	at(i) { mark(); return ${at} }
	noise() { return ${noise} }
}
`;
	const parsing = (rest = "") => `function A(s) { return Object(s) | 0 }
function B(s) { return \`b\${Object(s)}\` }
exports.read = A
exports.settle = function settle() { Object() }
${rest}`;
	const token = (body: string) => `${kept}export const kept = []
export function token(s) { mark(); ${body} }
`;
	const passingOn = (own: string) => `import { token } from "./token.js"
${kept}export function pass(s) { mark(); ${own}; return token(s) }
`;
	/** With `token` of `cycling`, a recursion over two modules that ends in `pass`. */
	const cyclingPass = `import { token } from "./token.js"
${kept}export function pass(s) { mark(); return s > 5 ? { start: 0, end: 1 } : token(s + 1) }
`;
	const cycling = (own: string, last = "pass(s + 1)") => `import { pass } from "./pass.js"
${kept}export function token(s) { mark(); ${own}; return ${last} }
`;
	const endReaders = `import { pass } from "./pass.js"
export function end(s) { return pass(s).end + 1 }
export function missing(s) { return pass(s).end === undefined }
export function other(s) { return s + 1 }
`;
	const member = (next: string) => `class Token { end = 1; ${next} }
export function token() { return new Token() }
`;
	const size = (
		value: string,
	) => `${kept}export function size(n) { mark(); return ${value} }
`;
	const observed = (update: string) => `import { size } from "./size.js"
export function use(n) { const p = { start: 1, end: 0 }; ${update}; return p.end + 1 }
export function other(n) { return n + 1 }
`;
	const place = (line: string, made = "new Place(at)") => `class Place {
	line = 0
	column = 0
	constructor(at) { this.line = ${line}; this.column = at | 0 }
}
class Mark {
	line = 1
	column = "none"
}
export function place(at) { return ${made} }
`;
	const placing = (
		literal: string,
		read = "place(i).line",
		noise = 1,
	) => `${kept}function place(i) {
	mark()
	return ${literal}
}
export function use(i) { return ${read} }
export function other(i) { const at = place(i); return at.line + 1 }
export function noise() { return ${noise} }
`;
	const measuring = (
		result: string,
		left = "{ start: i, end: 9, size: 4 }",
		noise = 1,
	) => `${kept}let last = { start: 0 }
function measure(p) { mark(); return ${result} }
export function use(i) { return measure(${left}) + 1 }
export function other(i) { return measure({ size: i, end: 5, start: 2 }) }
export function given(p) { return measure(p) }
export function noise() { return [last.start, ${noise}] }
`;
	const spanning = (
		body: string,
		noise = 1,
	) => `${kept}const shared = { end: 9, start: "1" }
function span(i, by) { mark(); ${body} }
function width(p, by) { mark(); return (p.end - p.start) * by }
export function use(i) { return width(span(i, 2), 3) + 1 }
export function other(i) { const p = span(i, 4); return width(p, 5) - p.end }
export function noise() { return [shared.end, ${noise}] }
`;
	const scaling = (
		result: string,
		passed = "+i",
		noise = 1,
	) => `${kept}export function scale(a, b) { mark(); return ${result} }
export function use(i) { return scale(${passed}, 2) + 1 }
export function label(i) { return [scale(i, 2)] }
export function noise() { return ${noise} }
`;
	const sorting = (order: string, passed = "ascending", noise = 1) => `
function ascending(a, b) { return ${order} }
function descending(a, b) { return b - a }
export function use(list) { return list.sort(${passed}).join() }
export function noise() { return ${noise} }
`;
	const copying = (result: string, noise = 1) => `export function scale(a, b) {
	return ${result}
}
export function use(i) { return [scale(i, 2)] }
export function noise() { return ${noise} }
export class Box { constructor(of) { this.of = of } get(key) { return this.of[key] } }
`;
	/** Too long for a copy unless a constant picks the field. */
	const picking = (last: string, noise = 1) => `export function pick(record, name) {
	${Array.from({ length: LIMITS.standard.copy / 4 }, (_, at) => `if (name === "f${at}") return record.f${at}`).join("\n\t")}
	if (name === "from") return record.from
	if (name === "to") return record.to
	if (name === "by") return record.by
	return ${last}
}
export function first(record) { return pick(record, "from") }
export function noise() { return ${noise} }
`;
	const pickingUse = (name: string) => `import { pick } from "./pick.js"
export function use(record) { return pick(record, "${name}") }
export function other(record) { return record.to - 1 }
`;
	/** One call that a constant shortens, among as many as an edit could reach in vain. */
	const passing = Array.from({ length: 64 }, (_, at) => `by${at}`);
	const passingUse = `import { pick } from "./pick.js"
export function to(record) { return pick(record, "to") }
${passing
	.map((name) => `export function ${name}(record, key) { return pick(record, key) }`)
	.join("\n")}
`;
	const zeroUse = (zero: string) => `import { inverse, same } from "./zero.js"
export function use() { return inverse(${zero}) }
export function back() { return same(${zero}) }
`;
	const wide = Array.from({ length: 12 }, (_, at) => `record.r${at}`).join(" + ");
	const programs: Record<string, CallProgram> = {
		"a body that a constant argument shortens": {
			files: {
				"main.js": `import { first, noise } from "./pick.js"
import { other, use } from "./use.js"
const record = { from: 3, to: 7, rest: { kind: 11 }, kind: 5 }
console.log(first(record), noise(), use(record), other(record))
`,
				"pick.js": picking("record.rest[name]"),
				"use.js": pickingUse("to"),
			},
			edits: [
				{
					change: "an unrelated function of the module",
					files: { "pick.js": picking("record.rest[name]", 2) },
					emitted: ["pick.js#noise"],
				},
				{
					change: "the constant argument",
					files: { "use.js": pickingUse("kind") },
					emitted: ["use.js#use"],
				},
				{
					change: "the body",
					files: { "pick.js": picking("record[name]", 2) },
					emitted: ["pick.js#first", "pick.js#pick", "use.js#use"],
				},
				{
					change: "the body, over the size that is copied",
					files: { "pick.js": picking(wide, 2) },
					emitted: ["pick.js#first", "pick.js#pick", "use.js#use"],
				},
				{
					change: "the body, back to one whose products are stored",
					files: { "pick.js": picking("record[name]", 2) },
					emitted: [],
				},
				{
					// For a caller this equals the body over the size: there is none to copy, and
					// the record of `use.js` still holds that product.
					change: "the body, which now calls itself",
					files: {
						"pick.js": picking('name === "kind" ? pick(record, "to") : record[name]', 2),
					},
					emitted: ["pick.js#first", "pick.js#pick"],
				},
			],
		},
		"a body that one of many calls copies": {
			files: {
				"main.js": `import * as calls from "./use.js"
import { pass } from "./pass.js"
const record = { from: 3, to: 7, alt: 9, rest: { kind: 11 }, kind: 5 }
console.log(calls.to(record), pass(record, "to"))
for (const name in calls) console.log(name, calls[name](record, "kind"))
`,
				"pass.js": `import { pick } from "./pick.js"
export function pass(record, key) { return pick(record, key) }
`,
				"pick.js": picking("record.rest[name]"),
				"use.js": passingUse,
			},
			edits: [
				{
					change: "the field that a constant argument picks",
					files: {
						"pick.js": picking("record.rest[name]").replace(
							"return record.to",
							"return record.alt",
						),
					},
					emitted: ["pick.js#first", "pick.js#pick", "use.js#to"],
				},
				{
					change: "the body into one that every call copies",
					files: {
						"pick.js": `export function pick(record, name) { return record[name] }
export function first(record) { return pick(record, "from") }
export function noise() { return 1 }
`,
					},
					emitted: [
						"pass.js#pass",
						"pick.js#first",
						"pick.js#pick",
						...["to", ...passing].map((name) => `use.js#${name}`).toSorted(),
					],
				},
				{
					change: "the body back to one that only a constant shortens",
					files: { "pick.js": picking("record.rest[name]") },
					emitted: [],
				},
			],
		},
		"a zero whose sign a copied body shows": {
			files: {
				"main.js": `import { back, use } from "./use.js"
console.log(use(), Object.is(back(), -0))
`,
				"zero.js": `export function inverse(value) { if (value) return value; return 1 / value }
export function same(value) { if (value) return 1; return value }
`,
				"use.js": zeroUse("0"),
			},
			edits: [
				{
					change: "zero to minus zero",
					files: { "use.js": zeroUse("-0") },
					emitted: ["use.js#back", "use.js#use"],
				},
				{
					change: "minus zero to the quotient that is one",
					files: { "use.js": zeroUse("0 / -3") },
					emitted: ["use.js#back", "use.js#use"],
				},
				{
					change: "minus zero back to zero",
					files: { "use.js": zeroUse("0") },
					emitted: [],
				},
			],
		},
		"a body that its callers copied": {
			files: {
				"main.js": `import { use } from "./scale.js"
import { area, other, read } from "./use.js"
console.log(use(7), area(7), other(7), read("a"))
`,
				"scale.js": copying("a * b"),
				"use.js": `import { Box, scale } from "./scale.js"
const box = new Box({ a: 1 })
export function area(i) { return scale(i, 3) - 1 }
export function other(i) { return i - 1 }
export function read(key) { return box.get(key) }
`,
			},
			edits: [
				{
					change: "another function",
					files: { "scale.js": copying("a * b", 2) },
					emitted: ["scale.js#noise"],
				},
				{
					change: "the body",
					files: { "scale.js": copying("a + b", 2) },
					emitted: ["scale.js#scale", "scale.js#use", "use.js#area"],
				},
				{
					change: "only where the body reports a throw",
					files: { "scale.js": copying("  a + b", 2) },
					emitted: ["scale.js#scale", "scale.js#use", "use.js#area"],
				},
				{
					change: "the body into one that is not copied",
					files: { "scale.js": copying("[a, b].reverse().join()", 2) },
					emitted: ["scale.js#scale", "scale.js#use", "use.js#area"],
				},
				{
					change: "a body that is not copied",
					files: { "scale.js": copying("[b, a].reverse().join()", 2) },
					emitted: ["scale.js#scale"],
				},
				{
					change: "a copied method",
					files: {
						"scale.js": copying("[b, a].reverse().join()", 2).replace(
							"this.of[key]",
							'this.of["a"]',
						),
					},
					emitted: ["scale.js#<module>/<get>", "use.js#read"],
				},
			],
		},
		"a CommonJS export": {
			files: {
				"main.js": commonJsMain,
				"parse.cjs": exporting("s | 0", "s | 0", "A"),
				"use.cjs": `const parse = require("./parse.cjs")
exports.use = function use(s) { return parse.read(s) + 1 }
exports.other = function other(s) { return s + 1 }
`,
			},
			edits: [
				{
					change: "another export of the module",
					files: { "parse.cjs": exporting("s | 0", "s | 0", "A", 2) },
					emitted: ["parse.cjs#<commonjs>/noise"],
				},
				{
					change: "the name onto an equal function",
					files: { "parse.cjs": exporting("s | 0", "s | 0", "B", 2) },
					emitted: [
						"parse.cjs#<commonjs>",
						"parse.cjs#<commonjs>/B",
						"use.cjs#<commonjs>/use",
					],
				},
				{
					change: "the function the name reaches",
					files: { "parse.cjs": exporting("s | 0", "`b${s}`", "B", 2) },
					emitted: ["parse.cjs#<commonjs>/B", "use.cjs#<commonjs>/use"],
				},
				{
					change: "the function the name left",
					files: { "parse.cjs": exporting("`a${s}`", "`b${s}`", "B", 2) },
					emitted: [],
				},
			],
		},
		"a result behind an unchanged function": {
			files: {
				"main.js": `import { use } from "./use.js"
console.log(use(7))
`,
				"numbers.js": numbers("s | 0", "s | 0"),
				"parse.js": forwarding("A"),
				"use.js": `import { read } from "./parse.js"
export function use(s) { return read(s) + 1 }
export function other(s) { return s + 1 }
`,
			},
			edits: [
				{
					change: "the call onto an equal function",
					files: { "parse.js": forwarding("B") },
					emitted: ["parse.js#read"],
				},
				{
					change: "the function the call reaches",
					files: { "numbers.js": numbers("s | 0", "`b${s}`") },
					emitted: ["numbers.js#B", "use.js#use"],
				},
				{
					change: "the function the call left",
					files: { "numbers.js": numbers("`a${s}`", "`b${s}`") },
					emitted: ["numbers.js#A"],
				},
			],
		},
		"a record of which callers read fields": {
			files: {
				"main.js": `import { use, other } from "./place.js"
console.log(use(7), other(7))
`,
				"place.js": placing("{ line: i | 0, column: i * 2 }"),
			},
			edits: [
				{
					change: "another function",
					files: { "place.js": placing("{ line: i | 0, column: i * 2 }", undefined, 2) },
					emitted: ["place.js#noise"],
				},
				{
					change: "the value of a field",
					files: { "place.js": placing("{ line: i | 1, column: i * 2 }", undefined, 2) },
					emitted: ["place.js#place", "place.js#place:fields"],
				},
				{
					change: "the kind of a field",
					files: {
						"place.js": placing("{ line: `l${i}`, column: i * 2 }", undefined, 2),
					},
					emitted: [
						"place.js#other",
						"place.js#place",
						"place.js#place:fields",
						"place.js#use",
					],
				},
				{
					change: "a caller that asks for another field",
					files: {
						"place.js": placing("{ line: `l${i}`, column: i * 2 }", "place(i).column", 2),
					},
					emitted: ["place.js#other", "place.js#place:fields", "place.js#use"],
				},
				{
					change: "a caller that keeps the object",
					files: {
						"place.js": placing("{ line: `l${i}`, column: i * 2 }", "place(i)", 2),
					},
					emitted: ["place.js#other", "place.js#place:fields", "place.js#use"],
				},
				{
					change: "a getter in the object",
					files: {
						"place.js": placing(
							"{ line: `l${i}`, get column() { return i } }",
							"place(i)",
							2,
						),
					},
					emitted: ["place.js#other", "place.js#place", "place.js#place/<get column>"],
				},
			],
		},
		"a record of which a function reads fields": {
			files: {
				"main.js": `import { given, noise, other, use } from "./measure.js"
console.log(use(7), other(7), given({ start: 1, end: "2", size: 3 }), noise())
`,
				"measure.js": measuring("p.end - p.start"),
			},
			edits: [
				{
					change: "another function",
					files: { "measure.js": measuring("p.end - p.start", undefined, 2) },
					emitted: ["measure.js#noise"],
				},
				{
					change: "what it computes from the same fields",
					files: { "measure.js": measuring("p.end * p.start", undefined, 2) },
					emitted: ["measure.js#measure", "measure.js#measure:fields"],
				},
				{
					change: "another field in the place of one",
					files: { "measure.js": measuring("p.size * p.start", undefined, 2) },
					emitted: [
						"measure.js#measure",
						"measure.js#measure:fields",
						"measure.js#other",
						"measure.js#use",
					],
				},
				{
					change: "a caller whose object lacks a field",
					files: { "measure.js": measuring("p.size * p.start", "{ start: i }", 2) },
					emitted: ["measure.js#use"],
				},
				{
					change: "an object that it saves",
					files: {
						"measure.js": measuring("(last = p).size * p.start", "{ start: i }", 2),
					},
					emitted: ["measure.js#measure", "measure.js#noise", "measure.js#other"],
				},
				{
					change: "an object that it writes to",
					files: {
						"measure.js": measuring("(p.other = 3, p.size * p.start)", "{ start: i }", 2),
					},
					emitted: ["measure.js#measure", "measure.js#noise"],
				},
				{
					change: "only reads again",
					files: { "measure.js": measuring("p.size * p.start", undefined, 2) },
					emitted: [],
				},
			],
		},
		"a record that one function makes and another reads": {
			files: {
				"main.js": `import { noise, other, use } from "./span.js"
console.log(use(7), other(7), noise())
`,
				"span.js": spanning("return { start: i | 0, end: by * 3 }"),
			},
			edits: [
				{
					change: "another function",
					files: { "span.js": spanning("return { start: i | 0, end: by * 3 }", 2) },
					emitted: ["span.js#noise"],
				},
				{
					change: "the value of a field",
					files: { "span.js": spanning("return { start: i | 8, end: by * 3 }", 2) },
					emitted: ["span.js#span", "span.js#span:fields"],
				},
				{
					change: "the kind of a field",
					files: { "span.js": spanning("return { start: `${i}`, end: by * 3 }", 2) },
					emitted: [
						"span.js#other",
						"span.js#span",
						"span.js#span:fields",
						"span.js#use",
						"span.js#width:fields",
					],
				},
				{
					change: "an object that others have",
					files: {
						"span.js": spanning("return i ? shared : { start: i | 0, end: by * 3 }", 2),
					},
					emitted: [
						// It read a constant of the object, which others can change now.
						"span.js#noise",
						"span.js#other",
						"span.js#span",
						"span.js#span:numbers",
						"span.js#use",
					],
				},
				{
					change: "a getter",
					files: {
						"span.js": spanning(
							"return { start: i | 0, get end() { return by * 3 } }",
							2,
						),
					},
					emitted: [
						"span.js#noise",
						"span.js#other",
						"span.js#span",
						"span.js#span/<get end>",
						"span.js#use",
					],
				},
				{
					change: "its own object again",
					files: { "span.js": spanning("return { start: i | 0, end: by * 3 }", 2) },
					emitted: [],
				},
			],
		},
		"a function that is passed Numbers": {
			files: {
				"main.js": `import { label, use } from "./scale.js"
import { area, other } from "./use.js"
for (const i of [7, 12]) console.log(use(i), label(i), area(i), other(i))
`,
				"scale.js": scaling("a * b - 1"),
				"use.js": `import { scale } from "./scale.js"
export function area(i) { return scale(+i, 3) + 1 }
export function other(i) { return scale(i, 3) }
`,
			},
			edits: [
				{
					change: "another function",
					files: { "scale.js": scaling("a * b - 1", undefined, 2) },
					emitted: ["scale.js#noise"],
				},
				{
					change: "the body with a result of the same kind",
					files: { "scale.js": scaling("a * b - 2", undefined, 2) },
					emitted: ["scale.js#scale", "scale.js#scale:numbers"],
				},
				{
					change: "the kind of its result",
					files: { "scale.js": scaling("a > 9 ? 'most' : a * b", undefined, 2) },
					emitted: [
						"scale.js#scale",
						"scale.js#scale:numbers",
						"scale.js#use",
						"use.js#area",
					],
				},
				{
					change: "the only caller in its module that passes Numbers",
					files: { "scale.js": scaling("a > 9 ? 'most' : a * b", "i", 2) },
					emitted: ["scale.js#use", "use.js#area"],
				},
				{
					change: "both back to a result that is always a Number",
					files: { "scale.js": scaling("a * b - 2", undefined, 2) },
					emitted: [],
				},
				{
					change: "the kind of its result again",
					files: { "scale.js": scaling("a > 9 ? 'most' : a * b", undefined, 2) },
					emitted: [],
				},
			],
		},
		"a callback that a builtin calls": {
			files: {
				"main.js": `import { use, noise } from "./order.js"
console.log(use([10, 9, 1, 30]), use(["b", "a"]), noise())
`,
				"order.js": sorting("a - b"),
			},
			edits: [
				{
					change: "another function",
					files: { "order.js": sorting("a - b", undefined, 2) },
					emitted: ["order.js#noise"],
				},
				{
					change: "its body with a result of the same kind",
					files: { "order.js": sorting("a < b ? 1 : a > b ? -1 : 0", undefined, 2) },
					emitted: ["order.js#ascending", "order.js#ascending:numbers"],
				},
				{
					change: "the kind of its result",
					files: { "order.js": sorting("a < b ? '1' : '-1'", undefined, 2) },
					emitted: ["order.js#ascending"],
				},
				{
					change: "its body back to a result that is always a Number",
					files: { "order.js": sorting("a < b ? 1 : a > b ? -1 : 0", undefined, 2) },
					emitted: [],
				},
				{
					change: "the kind of its result again",
					files: { "order.js": sorting("a < b ? '1' : '-1'", undefined, 2) },
					emitted: [],
				},
				{
					change: "another callback",
					files: { "order.js": sorting("a < b ? '1' : '-1'", "descending", 2) },
					emitted: ["order.js#descending", "order.js#descending:numbers", "order.js#use"],
				},
			],
		},
		"a method of an imported class": {
			files: {
				"main.js": `import { use } from "./use.js"
console.log(use(7))
`,
				"store.js": store("this.base + i | 0"),
				"use.js": `import { Store } from "./store.js"
const store = new Store(3)
export function use(i) { return store.at(i) + 1 }
export function other(s) { return s + 1 }
`,
			},
			edits: [
				{
					change: "another method",
					files: { "store.js": store("this.base + i | 0", 2) },
					emitted: ["store.js#<module>/<noise>"],
				},
				{
					change: "the body with the same result",
					files: { "store.js": store("this.base - i | 0", 2) },
					emitted: ["store.js#<module>/<at>"],
				},
				{
					change: "the kind of its result",
					files: { "store.js": store("`at ${i}`", 2) },
					emitted: ["store.js#<module>/<at>", "use.js#use"],
				},
				{
					change: "a second writer of the method",
					files: {
						"store.js": `${store("`at ${i}`", 2)}Store.prototype.at = Store.prototype.noise\n`,
					},
					emitted: ["store.js#<module>", "use.js#use"],
				},
			],
		},
		"an export that other code can replace": {
			files: {
				"main.js": `import "./patch.cjs"
import { use, other, settle } from "./use.cjs"
console.log(use(7), other(7))
settle()
console.log(use(7), other(7))
`,
				"patch.cjs": "",
				"parse.cjs": parsing(),
				"use.cjs": `const parse = require("./parse.cjs")
exports.use = function use(s) { return parse.read(s) + 1 }
exports.other = function other(s) { return s + 1 }
exports.settle = function settle() { parse.settle() }
`,
			},
			edits: [
				{
					change: "a writer that runs later",
					files: {
						"parse.cjs": parsing("exports.settle = () => { exports.read = B }\n"),
					},
					emitted: [
						"parse.cjs#<commonjs>",
						"parse.cjs#<commonjs>/<arrow 1>",
						"parse.cjs#<commonjs>/B",
						"use.cjs#<commonjs>/settle",
						"use.cjs#<commonjs>/use",
					],
				},
				{
					change: "one writer again",
					files: { "parse.cjs": parsing() },
					emitted: [],
				},
				{
					change: "another object as the exports",
					files: { "parse.cjs": parsing("module.exports = { read: B, settle: A }\n") },
					emitted: [
						"parse.cjs#<commonjs>",
						"parse.cjs#<commonjs>/B",
						"use.cjs#<commonjs>/settle",
						"use.cjs#<commonjs>/use",
					],
				},
				{
					change: "another function in that object",
					files: { "parse.cjs": parsing("module.exports = { read: A, settle: A }\n") },
					emitted: ["parse.cjs#<commonjs>"],
				},
				{
					change: "a cycle that reads the exports before they are complete",
					files: {
						"parse.cjs": parsing(
							'const { use } = require("./use.cjs")\nexports.settle = () => { console.log(typeof use) }\n',
						),
					},
					emitted: ["parse.cjs#<commonjs>", "parse.cjs#<commonjs>/<arrow 1>"],
				},
				{
					change: "a write through an alias in a third module",
					files: {
						"parse.cjs": parsing(),
						"patch.cjs":
							'const alias = require("./parse.cjs")\nalias["re" + "ad"] = (s) => `patched ${s}`\n',
					},
					emitted: ["patch.cjs#<commonjs>", "patch.cjs#<commonjs>/<arrow 1>"],
				},
				{
					change: "that alias writing another property",
					files: {
						"patch.cjs":
							'const alias = require("./parse.cjs")\nalias["re" + "st"] = (s) => `patched ${s}`\n',
					},
					emitted: ["patch.cjs#<commonjs>"],
				},
			],
		},
		"a field of a returned object": {
			files: {
				"main.js": `import { end, start, other } from "./readers.js"
import { kept } from "./token.js"
console.log(end(7), start(7), other(7), end(-1), start(-1), kept)
`,
				"token.js": token("return { start: s | 0, end: s + 1 | 0 }"),
				"readers.js": `import { token } from "./token.js"
export function end(s) { return token(s).end + 1 }
export function start(s) { return token(s).start + 1 }
export function other(s) { return s + 1 }
`,
			},
			edits: [
				{
					change: "a value of the same kind",
					files: { "token.js": token("return { start: s | 0, end: s + 2 | 0 }") },
					emitted: ["token.js#token"],
				},
				{
					change: "a string writer of one field",
					files: { "token.js": token("return { start: s | 0, end: `${s}` }") },
					emitted: ["readers.js#end", "token.js#token"],
				},
				{
					change: "a second constructor that disagrees on the other field",
					files: {
						"token.js": token(
							"return s < 0 ? { start: `${s}`, end: `${s}` } : { start: s | 0, end: `${s}` }",
						),
					},
					emitted: ["readers.js#start", "token.js#token"],
				},
				{
					change: "Numbers from both constructors",
					files: {
						"token.js": token(
							"return s < 0 ? { start: 0, end: 1 } : { start: s | 0, end: s | 0 }",
						),
					},
					emitted: ["token.js#token"],
				},
				{
					change: "an escape before the return",
					files: {
						"token.js": token(
							"const made = { start: s | 0, end: s | 0 }; kept.push(made); return made",
						),
					},
					emitted: ["readers.js#end", "readers.js#start", "token.js#token"],
				},
			],
		},
		"a field that its reader found missing": {
			files: {
				"main.js": `import { end, other } from "./readers.js"
console.log(end(7), other(7))
`,
				"token.js": token("return { start: s | 0 }"),
				"readers.js": `import { token } from "./token.js"
export function end(s) { return token(s).end + 1 }
export function other(s) { return s + 1 }
`,
			},
			edits: [
				{
					change: "the field, a Number",
					files: { "token.js": token("return { start: s | 0, end: s + 1 | 0 }") },
					emitted: ["readers.js#end", "token.js#token"],
				},
				{
					change: "a string in the field",
					files: { "token.js": token("return { start: s | 0, end: `${s}` }") },
					emitted: ["readers.js#end", "token.js#token"],
				},
			],
		},
		"a field behind a function that passes a result on": {
			// Every reader here asks for `end` alone. An edit reopens whole modules, so one that
			// reads `start` as well would hide an edit that is noticed only through `start`.
			files: {
				"main.js": `import { end, missing, other } from "./readers.js"
for (const s of [7, -1]) console.log(end(s), missing(s), other(s))
`,
				"token.js": token("return { start: s | 0, end: s + 1 | 0 }"),
				"pass.js": passingOn(""),
				"readers.js": endReaders,
			},
			edits: [
				{
					change: "an object of its own without the field",
					files: { "pass.js": passingOn("if (s < 0) return { start: 0 }") },
					emitted: ["pass.js#pass", "readers.js#end", "readers.js#missing"],
				},
				{
					change: "one with the field, of the same kind",
					files: { "pass.js": passingOn("if (s < 0) return { start: 0, end: 1 }") },
					emitted: ["pass.js#pass"],
				},
				{
					change: "only the call again",
					files: { "pass.js": passingOn("") },
					emitted: [],
				},
			],
		},
		"a field behind two functions that pass on each other's results": {
			files: {
				"main.js": `import { end, missing, other } from "./readers.js"
for (const s of [7, 0, -9]) console.log(end(s), missing(s), other(s))
`,
				"token.js": cycling("if (s < -5) return { start: 0 }"),
				"pass.js": cyclingPass,
				"readers.js": endReaders,
			},
			edits: [
				{
					change: "without the only return that lacks the field",
					files: { "token.js": cycling("") },
					emitted: ["readers.js#end", "readers.js#missing", "token.js#token"],
				},
				{
					change: "that return again",
					files: { "token.js": cycling("if (s < -5) return { start: 0 }") },
					emitted: [],
				},
				{
					change: "a string in its place",
					files: { "token.js": cycling('if (s < -5) return "none"') },
					emitted: ["token.js#token"],
				},
				{
					change: "one function that no longer calls the other",
					files: { "token.js": cycling("", "{ start: s | 0, end: s | 0 }") },
					emitted: ["token.js#token"],
				},
			],
		},
		"a field read after another member": {
			files: {
				"main.js": `import { end, first, last, other } from "./readers.js"
console.log(end(), first(), last(), other(7))
`,
				"token.js": member("next = 0"),
				"readers.js": `import { token } from "./token.js"
export function end() { const made = token(); made.next; return made.end + 1 }
export function first() {
	const plain = token(), one = plain.end + 1, read = token()
	read.next
	return [one, read.end + 1].join("|")
}
export function last() {
	const read = token()
	read.next
	const one = read.end + 1, plain = token()
	return [plain.end + 1, one].join("|")
}
export function other(s) { return s + 1 }
`,
			},
			edits: [
				{
					change: "another value of the member",
					files: { "token.js": member('next = "a"') },
					emitted: ["token.js#<module>/<class Token>", "token.js#token"],
				},
				{
					change: "a getter in place of the member",
					files: { "token.js": member("get next() { return 0 }") },
					emitted: [
						"readers.js#end",
						"readers.js#first",
						"readers.js#last",
						"token.js#<module>",
						"token.js#<module>/<class Token>",
						"token.js#<module>/<get next>",
						"token.js#token",
					],
				},
				{
					change: "a getter that changes the field",
					files: { "token.js": member('get next() { this.end = "next"; return 0 }') },
					emitted: ["token.js#<module>/<get next>"],
				},
				{
					change: "a getter that leaves the field alone again",
					files: { "token.js": member("get next() { return 0 }") },
					emitted: [],
				},
				{
					change: "the member as a value again",
					files: { "token.js": member("next = 0") },
					emitted: [],
				},
			],
		},
		"a record that only its own function observes": {
			files: {
				"main.js": `import { use, other } from "./use.js"
console.log(use(7), use(-1), other(7))
`,
				"size.js": size("n | 0"),
				"use.js": observed("p.end = size(n)"),
			},
			edits: [
				{
					change: "a string that reaches the field",
					files: { "size.js": size("`${n}`") },
					emitted: ["size.js#size", "use.js#use"],
				},
				{
					change: "an update on one path",
					files: { "use.js": observed("if (n > 0) p.end = size(n)") },
					emitted: ["use.js#use"],
				},
				{
					change: "a second name that is still used after a write",
					files: {
						"use.js": observed("let q = { end: 1 }; if (n > 0) q = p; q.end = size(n)"),
					},
					emitted: ["use.js#use"],
				},
				{
					change: "a callback that receives it",
					files: { "use.js": observed("[p].forEach((it) => { it.end = size(n) })") },
					emitted: ["use.js#use", "use.js#use/<arrow 1>"],
				},
				{
					change: "a private record with a Number again",
					files: {
						"size.js": size("n | 0"),
						"use.js": observed("p.end = size(n)"),
					},
					emitted: [],
				},
			],
		},
		"a field that a constructor writes": {
			files: {
				"main.js": `import { line, column, other } from "./readers.js"
console.log(line(7), column(7), other(7), line(-1), column(-1))
`,
				"place.js": place("at | 0"),
				"readers.js": `import { place } from "./place.js"
export function line(at) { return place(at).line + 1 }
export function column(at) { return place(at).column + 1 }
export function other(at) { return at + 1 }
`,
			},
			edits: [
				{
					change: "a value of the same kind",
					files: { "place.js": place("at - 1 | 0") },
					emitted: ["place.js#<module>/<class Place>", "place.js#place"],
				},
				{
					change: "a string writer",
					files: { "place.js": place("`${at}`") },
					emitted: [
						"place.js#<module>/<class Place>",
						"place.js#place",
						"readers.js#line",
					],
				},
				{
					change: "a second class that disagrees on the other field",
					files: { "place.js": place("`${at}`", "at < 0 ? new Mark() : new Place(at)") },
					emitted: ["place.js#<module>", "place.js#place", "readers.js#column"],
				},
			],
		},
	};

	test.each(Object.entries(programs))(
		"an edit behind %s compiles exactly the families that consumed it",
		(name, { files, edits }) => {
			const project = sourceProject(files);
			rebuild(project, `${name}: seed`);
			for (const { change, files: edited, emitted } of edits) {
				for (const [file, source] of Object.entries(edited)) edit(project, file, source);
				const trace = rebuild(project, `${name}: ${change}`);
				const node = output(process.execPath, [project.graph.entry]);
				expect(output(project.output, []), change).toBe(node);
				const { executable } = controlBuild(project, pack);
				expect(readFileSync(project.output).equals(executable), change).toBe(true);
				const shuffled = cleanCopy(project);
				rebuild(shuffled, `${name}: ${change}, shuffled`, [
					"--workers",
					"7",
					"--perturb",
					"3",
				]);
				expect(readFileSync(shuffled.output).equals(executable), change).toBe(true);
				expect(emittedFamilies(trace), change).toEqual(emitted);
			}
		},
	);

	test("a build that lost a reader from its records differs from the control", () => {
		const values = (value: number) => `export const value = ${value}\n`;
		const project = sourceProject({
			"main.js": `import { consume } from "./consumer.js"
console.log(consume(3))
`,
			"consumer.js": `import { value } from "./values.js"
${kept}export function consume(x) { mark(); return x * value }
`,
			"values.js": values(4),
		});
		rebuild(project, "seed");
		expectControlBytes(project, pack, "seed");

		const [record] = recordFiles(project.store, "product");
		const { key, value: head } = decodeRecord<{ graph: string }>(
			readFileSync(record!.file),
		)!;
		const graph = JSON.parse(readFileSync(graphFile(project.store), "utf8")) as {
			index: {
				positions: Record<string, number>;
				readers: Record<string, Array<[by: Array<number>, questions: Array<string>]>>;
			};
		};
		const { positions, readers } = graph.index;
		const position = positions["consumer.js"]!;
		const filed = Object.values(readers)
			.flat()
			.filter(([by]) => by.includes(position));
		expect(filed.length).toBeGreaterThan(0);
		for (const [by] of filed) by.splice(by.indexOf(position), 1);
		const store = new Store(project.store);
		const { digest } = store.putBlob(Buffer.from(JSON.stringify(graph)));
		store.putRecord("product", key, { ...head, graph: digest });

		edit(project, "values.js", values(8));
		const stale = rebuild(project, "without the reader");
		expect(emittedFamilies(stale)).toEqual([]);
		const control = controlBuild(project, pack);
		expect(output(control.output, [])).toBe("24\n");
		expect(output(project.output, [])).toBe("12\n");
		expect(readFileSync(project.output).equals(control.executable)).toBe(false);
	});
});

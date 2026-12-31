import { readFileSync, rmSync, symlinkSync } from "node:fs";
import * as path from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import type { TraceDocument } from "../../bench/poc/scaling/harness.ts";
import { prepareRunner, runnerForImage } from "../../src/runtime-pack/runner.ts";
import { buildCleanControl, expectCleanControlBytes } from "./control-testing.ts";
import {
	edit,
	emittedFamilies,
	expectPrinted,
	family,
	graphWork,
	kept,
	mark,
	KEPT_GRAPH,
	output,
	pack,
	rebuild,
	setupIncrementalTests,
} from "./incremental-testing.ts";
import {
	build,
	buildsNative,
	cleanCopy,
	save,
	removeProjects,
	sourceProject,
	withRebuilds,
} from "./support.ts";

afterAll(removeProjects);

function objects({ families }: Pick<TraceDocument, "families">) {
	return families.map(({ id, object }) => ({ id, object }));
}

describe.skipIf(!buildsNative)("incremental correctness across CLI restarts", () => {
	setupIncrementalTests();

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
		`${kept}function half(n) { ${mark} return n / ${divisor} }\n${lines.map((line) => LINES[line]).join("")}`;
	const counted = (factor: number, start = "") =>
		`${kept}${start}function times(n) { ${mark} return n * ${factor} }
export function counted(n) { ${mark} return times(n) }
`;
	const wrapperMain = (names: string, printed: string) =>
		`import { ${names} } from "./wrapper.cjs"
import { counted } from "./counted.js"
import "./side.js"
console.log(${printed}, counted(3))
`;
	const scale = (factor: number, rest = "") =>
		`${kept}function times(n) { ${mark} return n * ${factor} }
export function scale(n) { ${mark} return times(n) }
${rest}`;
	const bare = (name: string) => `if (globalThis.missing) exports.${name} = 1\n`;
	const leafOfBoth = (factor: number, constant: number, passed = "message") =>
		`${kept}function times(n) { ${mark} return n * ${factor} }
export function leaf(n) { ${mark} return times(n) }
export const LIMIT = ${constant}
export function ${passed}(n) { ${mark} return "from " + n }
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
function add(n) { ${mark} return n + ${added} }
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
function times(n) { ${mark} return add(n) * ${factor} }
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
${kept}export function both(n) { ${mark} return "both " + n }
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
				await expectCleanControlBytes(project, pack, change);
				if (keepsGraph) expect(graphWork(trace), change).toEqual(KEPT_GRAPH);
			}
		});
	});

	test("an incremental import resolves the newly added `createPool` export", async () => {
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
		await expectCleanControlBytes(project, pack);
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
					await expectCleanControlBytes(project, pack, `options: ${options}`);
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
				await expectCleanControlBytes(project, pack);
			}
		});
	});

	test("an edit of an entry that imports a built-in compiled from source keeps its namespace", async () => {
		const main = (printed: string) => `import { connect } from "node:http2"
console.log(typeof connect, ${printed})
`;
		const project = sourceProject({ "main.js": main("1") });
		rebuild(project, "seed");
		save(project, { "main.js": main("2") });
		rebuild(project, "entry");
		expectPrinted(project, [], "function 2\n");
		await expectCleanControlBytes(project, pack);
	});

	test.each([
		["a CommonJS module", "dependency.cjs", dependency(2, "spare")],
		["a worker's module", "leaf.js", "export const = 1\n"],
	])(
		"an edit of %s that breaks the build reports what a clean build does",
		async (_, file, broken) => {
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
			await expectCleanControlBytes(project, pack);
		},
	);

	test("code emitted while a module compiles equals code emitted from the coordinator's inputs", async () => {
		const posting = `import { parentPort } from "node:worker_threads"
parentPort.postMessage(import.meta.url.split("/").at(-1))
`;
		const files = {
			// Its call to `half` gives it inputs, all of which its own module decides.
			"plain.js": `${kept}function half(n) { ${mark} return n / 2 | 0 }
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
		const control = await buildCleanControl(project, pack);
		expect(objects(early)).toEqual(objects(control.trace));
		expect(readFileSync(late.output).equals(control.executable)).toBe(true);
	});

	test("code that a job emitted from other inputs than the build finds is emitted again", async () => {
		const project = sourceProject({
			"main.js": `import { plain } from "./plain.js"
console.log(plain(7))
`,
			"plain.js": `${kept}function half(n) { ${mark} return n / 2 | 0 }
export function plain(n) { return half(n) + 1 }
`,
		});
		const { status, stderr, trace } = build(project, pack, ["--fault", "forget-callees"]);
		expect(status, stderr).toBe(0);
		expect(trace!.counters.rejectedOutputs).toBeGreaterThan(0);
		await expectCleanControlBytes(project, pack);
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
					await expectCleanControlBytes(project, pack, step);
					expect(graphWork(trace), step).toEqual(KEPT_GRAPH);
				}
			});
			expect(rebuild(project, "restart").mode).toBe("unchanged");
		},
	);

	test("an edit that only moves a function's limits compiles it as a clean build does", async () => {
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
		const { trace: clean } = await buildCleanControl(project, pack);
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

	test("an edit that changes only the body a function offers reaches the callers that can copy it", async () => {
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
		await expectCleanControlBytes(project, pack);
		const kept = rebuild(portable, "portable", image);
		expect(emittedFamilies(kept)).toEqual(["scale.js#scale"]);
		expect(kept.counters.modulesReopened).toBe(0);
	});

	test("an edit that moves only code that cannot throw gives a clean build's portable image", async () => {
		const project = sourceProject({
			"main.js": "globalThis.x = true; console.log(  x ? 1 : 2)\n",
		});
		const image = ["--product", "portable"];
		rebuild(project, "seed", image);
		save(project, { "main.js": "globalThis.x = true; console.log( (x) ? 1 : 2)\n" });
		rebuild(project, "edited", image);
		const { executable } = await buildCleanControl(project, pack, "portable");
		expect(readFileSync(project.output).equals(executable)).toBe(true);
	});
});

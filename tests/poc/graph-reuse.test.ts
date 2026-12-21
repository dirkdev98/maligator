import { readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import type { TraceDocument } from "../../bench/poc/scaling/harness.ts";
import {
	build,
	buildsNative,
	cleanCopy,
	executableDigest,
	outputs,
	preparedPack,
	removeProjects,
	sourceProject,
} from "./support.ts";
import type { Project } from "./support.ts";

afterAll(removeProjects);

/** `main` prints `a(n)` and `b(n)`; `b` calls a private leaf. */
function pair(): Project {
	return sourceProject({
		"lib/a.js": "export function a(x) {\n\treturn x + 1\n}\n",
		"lib/b.js":
			"function leaf(x) {\n\treturn x * 3\n}\nexport function b(x) {\n\treturn leaf(x) + 2\n}\n",
		"main.js":
			'import { a } from "./lib/a.js"\nimport { b } from "./lib/b.js"\nconst n = Number(process.argv[2])\nconsole.log(a(n), b(n))\n',
	});
}

/** `pair` with an entry that awaits its input at top level. */
function awaitingPair(): Project {
	const target = pair();
	rewrite(
		target,
		"main.js",
		"const n = Number(process.argv[2])",
		"const n = await Promise.resolve(Number(process.argv[2]))",
	);
	return target;
}

/** `lib.js` exports `C0` to `C3`; importer `i` reads `C<i>`, and the entry calls every reader. */
function readers(): Project {
	const files: Record<string, string> = {
		"lib.js": [0, 1, 2, 3].map((index) => `export const C${index} = ${index}\n`).join(""),
	};
	const imports: Array<string> = [];
	const calls: Array<string> = [];
	for (const index of [0, 1, 2, 3]) {
		files[`use/i${index}.js`] =
			`import { C${index} } from "../lib.js"\nexport function read${index}(x) {\n\treturn x + C${index}\n}\n`;
		imports.push(`import { read${index} } from "./use/i${index}.js"`);
		calls.push(`read${index}(n)`);
	}
	files["main.js"] = [
		...imports,
		"const n = Number(process.argv[2])",
		`console.log(${calls.join(", ")})`,
		"",
	].join("\n");
	return sourceProject(files);
}

function rewrite(target: Project, file: string, from: string, to: string): void {
	const absolute = path.join(target.graph.root, file);
	const text = readFileSync(absolute, "utf8");
	if (!text.includes(from)) throw new Error(`${file} does not contain ${from}`);
	writeFileSync(absolute, text.replace(from, to));
}

function traced(target: Project, pack: string): TraceDocument {
	const result = build(target, pack);
	if (result.status !== 0 || !result.trace?.ok)
		throw new Error(`build failed (${result.status}):\n${result.stderr}`);
	return result.trace;
}

/** The graph a build reached and what it constructed of it instead of reusing the previous head's. */
function graph(trace: TraceDocument) {
	const { counters } = trace;
	return {
		mode: trace.mode,
		emitted: trace.families
			.filter((family) => family.action === "emitted")
			.map((family) => family.id),
		modulesReopened: counters.modulesReopened,
		nodesCreated: counters.nodesCreated,
		importEdgesCopied: counters.importEdgesCopied,
		linkOrderEntries: counters.linkOrderEntries,
		indexRebuilds: counters.indexRebuilds,
		indexUpdates: counters.indexUpdates,
		rediscoverBecause: trace.details.rediscoverBecause ?? null,
	};
}

/** The product prints what Node prints and equals a cold build of the same sources. */
function expectCorrect(target: Project, pack: string): void {
	for (const input of ["7", "-3"]) {
		const { product, node } = outputs(target, [input]);
		expect(product).toBe(node);
	}
	const clean = cleanCopy(target);
	expect(build(clean, pack).status).toBe(0);
	expect(executableDigest(target)).toBe(executableDigest(clean));
}

describe.skipIf(!buildsNative)("R10 graph reuse under import changes", () => {
	let pack = "";
	beforeAll(() => {
		pack = preparedPack();
	}, 30 * 60_000);

	test("an added import reorders and reindexes the graph, which the next private edit reuses", () => {
		const target = pair();
		traced(target, pack);
		rewrite(
			target,
			"lib/a.js",
			"export function a(x) {\n\treturn x + 1\n}\n",
			'import { b } from "./b.js"\nexport function a(x) {\n\treturn b(x) + 1\n}\n',
		);
		// The edited module's node comes first, before its imports are known to differ.
		expect(graph(traced(target, pack))).toEqual({
			mode: "built",
			emitted: ["lib/a.js#a"],
			modulesReopened: 0,
			nodesCreated: 1 + 3,
			importEdgesCopied: 0,
			linkOrderEntries: 3,
			indexRebuilds: 1,
			indexUpdates: 0,
			rediscoverBecause: "imports of lib/a.js changed",
		});
		expectCorrect(target, pack);

		rewrite(target, "lib/b.js", "return x * 3", "return x * 5");
		expect(graph(traced(target, pack))).toEqual({
			mode: "built",
			emitted: ["lib/b.js#leaf"],
			modulesReopened: 0,
			nodesCreated: 1,
			importEdgesCopied: 0,
			linkOrderEntries: 0,
			indexRebuilds: 0,
			indexUpdates: 0,
			rediscoverBecause: null,
		});
		expectCorrect(target, pack);
	});

	test("a removed import drops its module, whose later edits no longer change the product", () => {
		const target = pair();
		traced(target, pack);
		rewrite(target, "main.js", 'import { b } from "./lib/b.js"\n', "");
		rewrite(target, "main.js", "console.log(a(n), b(n))", "console.log(a(n))");
		expect(graph(traced(target, pack))).toMatchObject({
			mode: "built",
			nodesCreated: 1 + 2,
			linkOrderEntries: 2,
			indexRebuilds: 1,
			rediscoverBecause: "imports of main.js changed",
		});
		expectCorrect(target, pack);

		rewrite(target, "lib/b.js", "return x * 3", "return x * 5");
		expect(traced(target, pack).mode).toBe("unchanged");
	});

	test("a read moved to another constant is indexed, so only the new constant reopens its reader", () => {
		const target = readers();
		traced(target, pack);
		rewrite(target, "use/i1.js", "import { C1 }", "import { C1, C2 }");
		rewrite(target, "use/i1.js", "return x + C1", "return x + C2");
		// The readers of C1 and of C2 change; the graph, its order and the other lists stay.
		expect(graph(traced(target, pack))).toEqual({
			mode: "built",
			emitted: ["use/i1.js#read1"],
			modulesReopened: 0,
			nodesCreated: 1,
			importEdgesCopied: 0,
			linkOrderEntries: 0,
			indexRebuilds: 0,
			indexUpdates: 2,
			rediscoverBecause: null,
		});
		expectCorrect(target, pack);

		rewrite(target, "lib.js", "export const C2 = 2\n", "export const C2 = 20\n");
		expect(graph(traced(target, pack))).toMatchObject({
			emitted: ["use/i1.js#read1", "use/i2.js#read2"],
			modulesReopened: 2,
			nodesCreated: 3,
			indexRebuilds: 0,
		});
		expectCorrect(target, pack);

		rewrite(target, "lib.js", "export const C1 = 1\n", "export const C1 = 10\n");
		expect(graph(traced(target, pack))).toMatchObject({
			emitted: [],
			modulesReopened: 0,
			nodesCreated: 1,
		});
		expectCorrect(target, pack);
	});

	test("with an awaiting entry, a private edit keeps the graph, and the next entry edit rebuilds it", () => {
		const target = awaitingPair();
		traced(target, pack);
		rewrite(target, "lib/b.js", "return x * 3", "return x * 5");
		expect(graph(traced(target, pack))).toEqual({
			mode: "built",
			emitted: ["lib/b.js#leaf"],
			modulesReopened: 0,
			nodesCreated: 1,
			importEdgesCopied: 0,
			linkOrderEntries: 0,
			indexRebuilds: 0,
			indexUpdates: 0,
			rediscoverBecause: null,
		});
		expectCorrect(target, pack);

		// The launcher's module table comes from a solve over every module.
		rewrite(target, "main.js", "console.log(a(n), b(n))", "console.log(b(n), a(n))");
		expect(graph(traced(target, pack))).toMatchObject({
			nodesCreated: 3,
			rediscoverBecause: "main.js evaluates modules that await at top level",
		});
		expectCorrect(target, pack);
	});

	test("with an awaiting entry, a dependency that gains a body rebuilds the graph", () => {
		const target = awaitingPair();
		traced(target, pack);
		rewrite(
			target,
			"lib/a.js",
			"export function a",
			'console.log("a")\nexport function a',
		);
		expect(traced(target, pack).details.rediscoverBecause).toBe(
			"main.js evaluates modules that await at top level",
		);
		expectCorrect(target, pack);
	});

	test("a dependency that starts or stops awaiting at top level rebuilds the graph, which edits in between keep", () => {
		const target = pair();
		traced(target, pack);
		rewrite(
			target,
			"lib/a.js",
			"export function a",
			'console.log(await Promise.resolve("a"))\nexport function a',
		);
		expect(traced(target, pack).details.rediscoverBecause).toBe(
			"lib/a.js awaits at top level",
		);
		expectCorrect(target, pack);

		rewrite(target, "lib/b.js", "return x * 3", "return x * 5");
		expect(graph(traced(target, pack))).toMatchObject({
			emitted: ["lib/b.js#leaf"],
			nodesCreated: 1,
			rediscoverBecause: null,
		});
		expectCorrect(target, pack);

		// The program no longer evaluates through module records.
		rewrite(target, "lib/a.js", 'await Promise.resolve("a")', '"a"');
		expect(traced(target, pack).details.rediscoverBecause).toBe(
			"lib/a.js no longer awaits at top level",
		);
		expectCorrect(target, pack);
	});

	test("an untyped file that loses its last export is rebuilt as CommonJS", () => {
		const target = sourceProject({
			"package.json": "{}\n",
			"side.js": "export {}\nconsole.log(typeof require)\n",
			"main.js": 'import "./side.js"\nconsole.log(process.argv[2])\n',
		});
		traced(target, pack);
		rewrite(target, "side.js", "export {}\n", "");
		traced(target, pack);
		expectCorrect(target, pack);
	});
});

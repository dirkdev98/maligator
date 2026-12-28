import { readFileSync, symlinkSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import type { TraceDocument } from "../../bench/poc/scaling/harness.ts";
import {
	build,
	buildsNative,
	cleanCopy,
	executableDigest,
	outputs,
	prepareHostEvalPack,
	preparedPack,
	removeProjects,
	save,
	sourceProject,
} from "./support.ts";
import type { Project } from "./support.ts";

afterAll(removeProjects);

/**
 * `main` prints `a(n)` and `b(n)`; `b` calls a private leaf. A call in the leaf keeps `b`
 * from copying its body, so an edit of the leaf reaches no other function.
 */
function pair(): Project {
	return sourceProject({
		"lib/a.js": "export function a(x) {\n\treturn x + 1\n}\n",
		"lib/b.js":
			"function leaf(x) {\n\treturn x.valueOf() * 3\n}\nexport function b(x) {\n\treturn leaf(x) + 2\n}\n",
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

/** The graph a build reached and what it constructed of it instead of reusing the previous head's. */
function graph(trace: TraceDocument) {
	const { counters } = trace;
	return {
		mode: trace.mode,
		emitted: trace.families
			.filter((family) => family.action === "emitted")
			.map((family) => family.id)
			.sort(),
		modulesReopened: counters.modulesReopened,
		importEdgesCopied: counters.importEdgesCopied,
		linkOrderEntries: counters.linkOrderEntries,
		indexRebuilds: counters.indexRebuilds,
		indexUpdates: counters.indexUpdates,
		rediscoverBecause: trace.details.rediscoverBecause ?? null,
	};
}

/** The product prints what Node prints and equals a cold build of the same sources. */
function expectCorrect(
	target: Project,
	pack: string,
	args: ReadonlyArray<string> = [],
): string {
	const first = outputs(target, ["7"]);
	expect(first.product).toBe(first.node);
	const second = outputs(target, ["-3"]);
	expect(second.product).toBe(second.node);
	const clean = cleanCopy(target);
	expect(build(clean, pack, args).status).toBe(0);
	expect(executableDigest(target)).toBe(executableDigest(clean));
	return first.product;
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
		const added = graph(traced(target, pack));
		expect(added.rediscoverBecause).toBeTruthy();
		expect(added.linkOrderEntries).toBeGreaterThan(0);
		expect(added.indexRebuilds).toBeGreaterThan(0);
		expect(added.emitted).toEqual(["lib/a.js#a"]);
		expectCorrect(target, pack);

		rewrite(target, "lib/b.js", "return x.valueOf() * 3", "return x.valueOf() * 5");
		expect(graph(traced(target, pack))).toEqual({
			mode: "built",
			emitted: ["lib/b.js#leaf", "lib/b.js#leaf:numbers"],
			modulesReopened: 0,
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
		const removed = graph(traced(target, pack));
		expect(removed.mode).toBe("built");
		expect(removed.linkOrderEntries).toBeGreaterThan(0);
		expect(removed.indexRebuilds).toBeGreaterThan(0);
		expect(removed.rediscoverBecause).toBeTruthy();
		expectCorrect(target, pack);

		const digest = executableDigest(target);
		rewrite(target, "lib/b.js", "return x.valueOf() * 3", "return x.valueOf() * 5");
		expect(traced(target, pack).mode).toBe("unchanged");
		expect(executableDigest(target)).toBe(digest);
	});

	test("a read moved to another constant of a module is kept, so only the new constant reopens its reader", () => {
		const target = readers();
		traced(target, pack);
		rewrite(target, "use/i1.js", "import { C1 }", "import { C1, C2 }");
		rewrite(target, "use/i1.js", "return x + C1", "return x + C2");
		// It still reads the same module, so the graph and its order stay. It drops the fact
		// of one constant, and asks for the export and the fact of the other.
		expect(graph(traced(target, pack))).toEqual({
			mode: "built",
			emitted: ["use/i1.js#read1"],
			modulesReopened: 0,
			importEdgesCopied: 0,
			linkOrderEntries: 0,
			indexRebuilds: 0,
			indexUpdates: 1,
			rediscoverBecause: null,
		});
		expectCorrect(target, pack);

		rewrite(target, "lib.js", "export const C2 = 2\n", "export const C2 = 20\n");
		expect(graph(traced(target, pack))).toMatchObject({
			emitted: ["use/i1.js#read1", "use/i2.js#read2"],
			modulesReopened: 2,
			indexRebuilds: 0,
		});
		expectCorrect(target, pack);

		rewrite(target, "lib.js", "export const C1 = 1\n", "export const C1 = 10\n");
		expect(graph(traced(target, pack))).toMatchObject({
			emitted: [],
			modulesReopened: 0,
		});
		expectCorrect(target, pack);
	});

	test("with an awaiting entry, a private edit keeps the graph, and the next entry edit rebuilds it", () => {
		const target = awaitingPair();
		traced(target, pack);
		rewrite(target, "lib/b.js", "return x.valueOf() * 3", "return x.valueOf() * 5");
		expect(graph(traced(target, pack))).toEqual({
			mode: "built",
			emitted: ["lib/b.js#leaf", "lib/b.js#leaf:numbers"],
			modulesReopened: 0,
			importEdgesCopied: 0,
			linkOrderEntries: 0,
			indexRebuilds: 0,
			indexUpdates: 0,
			rediscoverBecause: null,
		});
		expectCorrect(target, pack);

		// The launcher's module table comes from a solve over every module.
		rewrite(target, "main.js", "console.log(a(n), b(n))", "console.log(b(n), a(n))");
		expect(graph(traced(target, pack)).rediscoverBecause).toBeTruthy();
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
		expect(traced(target, pack).details.rediscoverBecause).toBeTruthy();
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
		expect(traced(target, pack).details.rediscoverBecause).toBeTruthy();
		expectCorrect(target, pack);

		rewrite(target, "lib/b.js", "return x.valueOf() * 3", "return x.valueOf() * 5");
		expect(graph(traced(target, pack))).toMatchObject({
			emitted: ["lib/b.js#leaf", "lib/b.js#leaf:numbers"],
			rediscoverBecause: null,
		});
		expectCorrect(target, pack);

		// The program no longer evaluates through module records.
		rewrite(target, "lib/a.js", 'await Promise.resolve("a")', '"a"');
		expect(traced(target, pack).details.rediscoverBecause).toBeTruthy();
		expectCorrect(target, pack);
	});

	test("a manifest that the program imports as data through a link still decides its package's exports", () => {
		const target = sourceProject({
			"shared/library.json": JSON.stringify({
				name: "linked",
				exports: { "./manifest": "./package.json" },
			}),
			"node_modules/library/other.json": '{ "name": "other" }\n',
			"main.js":
				'import manifest from "library/manifest" with { type: "json" }\nconsole.log(manifest.name, process.argv[2])\n',
		});
		const { root } = target.graph;
		symlinkSync(
			"../../shared/library.json",
			path.join(root, "node_modules/library/package.json"),
		);
		traced(target, pack);
		rewrite(target, "shared/library.json", "./package.json", "./other.json");
		traced(target, pack);
		expect(expectCorrect(target, pack)).toBe("other 7\n");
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

/**
 * `main` reads `LIMIT` through the namespace of `lib/all.js`, which reexports the
 * folded constant of `lib/values.js`, and calls `b`, whose leaf is private.
 */
function namespaceReader(): Project {
	return sourceProject({
		"lib/values.js": "export const LIMIT = 4\n",
		"lib/all.js": 'export * from "./values.js"\n',
		"lib/b.js":
			"function leaf(x) {\n\treturn x.valueOf() * 3\n}\nexport function b(x) {\n\treturn leaf(x) + 2\n}\n",
		"main.js":
			'import * as all from "./lib/all.js"\nimport "./lib/values.js"\nimport { b } from "./lib/b.js"\nconst n = Number(process.argv[2])\nconsole.log(all.LIMIT, b(n))\n',
	});
}

describe.skipIf(!buildsNative)("placement by the closed graph", () => {
	let pack = "";
	beforeAll(() => {
		pack = preparedPack();
	}, 30 * 60_000);

	const attempt = (call: string) =>
		`try {\n\tconsole.log(${call});\n} catch (error) {\n\tconsole.log(error.name);\n}\n`;

	test("a constant of a cycle can't be read before its module runs", () => {
		const target = sourceProject({
			"main.js": 'import { quota } from "./ledger.js";\nconsole.log(quota());\n',
			"ledger.js":
				'import "./audit.js";\nconst LIMIT = 30;\nexport function quota() {\n\treturn LIMIT;\n}\n',
			"audit.js": `import { quota } from "./ledger.js";\n${attempt("quota()")}`,
		});
		traced(target, pack);
		expect(expectCorrect(target, pack)).toBe("ReferenceError\n30\n");
	});

	test("a constant can't be read before its module runs when a cycle imports that after its first member", () => {
		const target = sourceProject({
			"main.js": 'import { quota } from "./ledger.js";\nconsole.log(quota());\n',
			"ledger.js":
				'import "./audit.js";\nimport { limit } from "./limits.js";\nexport function quota() {\n\treturn limit();\n}\n',
			"audit.js": `import { quota } from "./ledger.js";\n${attempt("quota()")}`,
			"limits.js":
				'import "./units.js";\nconst LIMIT = 30;\nexport function limit() {\n\treturn LIMIT;\n}\n',
			"units.js": "globalThis.unit = 1;\n",
		});
		traced(target, pack);
		expect(expectCorrect(target, pack)).toBe("ReferenceError\n30\n");
	});

	test("a module outside every cycle runs its imports and gives its importer what it exports", () => {
		const target = sourceProject({
			"main.js":
				'import { add, limit } from "./sum.js";\nconsole.log(add(limit, Number(process.argv[2])));\n',
			"sum.js":
				'import "./side.js";\nexport const add = (a, b) => a + b;\nexport let limit = 10;\n',
			"side.js": 'console.log("side");\n',
		});
		traced(target, pack);
		expect(expectCorrect(target, pack)).toBe("side\n17\n");
	});

	test("a constant holds what its initializer imports, whether that folds or not", () => {
		const target = sourceProject({
			"main.js":
				'import { areaOf, doubled, started } from "./shapes.js";\nconsole.log(areaOf(3, 4), doubled, started);\n',
			"shapes.js":
				'import { area, clock, side } from "./units.js";\nexport const areaOf = area;\nexport const doubled = side * 2;\nexport const started = clock;\n',
			"units.js":
				"export const area = (width, height) => width * height;\nexport const side = 5;\nexport let clock = String(process.argv[2]);\n",
		});
		traced(target, pack);
		expect(expectCorrect(target, pack)).toBe("12 10 7\n");
	});

	/** `refund` is exported, and no code of the program mentions it. */
	const LEDGER = {
		"main.js":
			'import { total } from "./ledger.js";\nconsole.log(total(Number(process.argv[2])));\n',
		"ledger.js":
			"export function total(amount) {\n\treturn amount + 1;\n}\nexport function refund(amount) {\n\treturn -amount;\n}\n",
	};

	test("a program runs without a function that no code mentions", () => {
		const target = sourceProject(LEDGER);
		expect(traced(target, pack).counters.unreachedUnits).toBe(1);
		expect(expectCorrect(target, pack)).toBe("8\n");
	});

	test("an edit that calls a function that was left out gives the program of a clean build", () => {
		const target = sourceProject(LEDGER);
		traced(target, pack);
		save(target, {
			"main.js":
				'import { refund, total } from "./ledger.js";\nconsole.log(total(Number(process.argv[2])), refund(2));\n',
		});
		expect(traced(target, pack).counters.unreachedUnits).toBe(0);
		expect(expectCorrect(target, pack)).toBe("8 -2\n");
	});

	test("an edit that drops the only call of a function gives the program of a clean build", () => {
		const target = sourceProject({
			...LEDGER,
			"main.js":
				'import { refund, total } from "./ledger.js";\nconsole.log(total(Number(process.argv[2])), refund(2));\n',
		});
		traced(target, pack);
		save(target, { "main.js": LEDGER["main.js"] });
		expect(traced(target, pack).counters.unreachedUnits).toBe(1);
		expect(expectCorrect(target, pack)).toBe("8\n");
	});

	test("an edit that mentions nothing new keeps the graph and what it left out", () => {
		const target = sourceProject(LEDGER);
		traced(target, pack);
		save(target, {
			"ledger.js": LEDGER["ledger.js"].replace("amount + 1", "amount + 2"),
		});
		expect(traced(target, pack).details.rediscoverBecause).toBeUndefined();
		expect(expectCorrect(target, pack)).toBe("9\n");
	});

	test("an edit that declares a function above one that was left out leaves the same one out", () => {
		const target = sourceProject(LEDGER);
		traced(target, pack);
		save(target, {
			"ledger.js": `function fee() {\n\treturn 3;\n}\n${LEDGER["ledger.js"].replace("amount + 1", "amount + fee()")}`,
		});
		expect(traced(target, pack).counters.unreachedUnits).toBe(1);
		expect(expectCorrect(target, pack)).toBe("10\n");
	});
});

describe.skipIf(!buildsNative)("R10 graph reuse with module namespaces", () => {
	let pack = "";
	beforeAll(() => {
		pack = preparedPack();
	}, 30 * 60_000);

	test("private edits keep the graph without walking its imports, and a value that a namespace holds or an entry edit rebuilds it", () => {
		const target = namespaceReader();
		traced(target, pack);
		for (const [from, to] of [
			["return x.valueOf() * 3", "return x.valueOf() * 5"],
			["return x.valueOf() * 5", "return x.valueOf() * 7"],
		] as const) {
			rewrite(target, "lib/b.js", from, to);
			const edit = traced(target, pack);
			// Whether static imports reach the edited module comes from the head, so the
			// edit's work does not grow with the module's place in the graph.
			expect(edit.counters.reachabilitySteps).toBe(0);
			expect(graph(edit)).toMatchObject({
				emitted: ["lib/b.js#leaf", "lib/b.js#leaf:numbers"],
				rediscoverBecause: null,
			});
			expectCorrect(target, pack);
		}

		// The value reaches the namespace through `export *`, and no export is renamed.
		rewrite(target, "lib/values.js", "LIMIT = 4", "LIMIT = 9");
		expect(traced(target, pack).details.rediscoverBecause).toBeTruthy();
		expectCorrect(target, pack);

		rewrite(
			target,
			"main.js",
			"console.log(all.LIMIT, b(n))",
			"console.log(b(n), all.LIMIT)",
		);
		expect(traced(target, pack).details.rediscoverBecause).toBeTruthy();
		expectCorrect(target, pack);
	});

	test("a module that only a dynamic import loads is rebuilt by discovery, which turns its error into a rejection", () => {
		const target = sourceProject({
			"lib/late.js": "export const late = 1\n",
			"main.js":
				'import("./lib/late.js").then(({ late }) => console.log(late, process.argv[2]), (error) => console.log(error.name))\n',
		});
		traced(target, pack);
		for (const [from, to] of [
			["export const late = 1", "export const late = "],
			["export const late = ", "export const late = 2"],
		] as const) {
			rewrite(target, "lib/late.js", from, to);
			expect(traced(target, pack).details.rediscoverBecause).toBeTruthy();
			expectCorrect(target, pack);
		}
	});

	test.each([
		["file", {}],
		["export", { "lib/dependency.js": "export const early = 1\n" }],
	])(
		"a %s missing below a dynamic import rejects that import until it exists",
		(_missing, files: Record<string, string>) => {
			const target = sourceProject({
				...files,
				"lib/late.js": 'import { late } from "./dependency.js"\nconsole.log(late)\n',
				"main.js":
					'import("./lib/late.js").then(() => console.log("loaded"), (error) => console.log(error.name, error.code))\n',
			});
			traced(target, pack);
			expectCorrect(target, pack);
			writeFileSync(
				path.join(target.graph.root, "lib/dependency.js"),
				"export const late = 1\n",
			);
			traced(target, pack);
			expectCorrect(target, pack);
		},
	);

	test("an import edge change places modules again, so a module switched to stays incremental and one left to a dynamic import rebuilds", () => {
		const scale = "export function scale(x) {\n\treturn x.valueOf() * 3\n}\n";
		const target = sourceProject({
			"lib/a.js": scale,
			"lib/b.js": scale,
			"lib/late.js": "export const late = 1\n",
			"lib/use.js":
				'import { scale } from "./a.js"\nimport { late } from "./late.js"\nexport function use(x) {\n\treturn scale(x) + late\n}\n',
			"main.js":
				'import { use } from "./lib/use.js"\nconsole.log(use(Number(process.argv[2])))\nimport("./lib/late.js").then(({ late }) => console.log(late), (error) => console.log(error.name))\n',
		});
		traced(target, pack);
		rewrite(target, "lib/use.js", '"./a.js"', '"./b.js"');
		expect(traced(target, pack).details.rediscoverBecause).toBeTruthy();
		expectCorrect(target, pack);
		rewrite(target, "lib/b.js", "x.valueOf() * 3", "x.valueOf() * 5");
		const reused = traced(target, pack);
		expect(reused.details.rediscoverBecause ?? null).toBeNull();
		expect(reused.counters.moduleVisits).toBe(0);
		expect(
			reused.families.filter(({ action }) => action === "emitted").map(({ id }) => id),
		).toContain("lib/b.js#scale");
		expectCorrect(target, pack);

		rewrite(target, "lib/use.js", 'import { late } from "./late.js"\n', "");
		rewrite(target, "lib/use.js", "+ late", "+ 1");
		expect(traced(target, pack).details.rediscoverBecause).toBeTruthy();
		expectCorrect(target, pack);
		rewrite(target, "lib/late.js", "late = 1", "late = ");
		expect(traced(target, pack).details.rediscoverBecause).toBeTruthy();
		expectCorrect(target, pack);
	});
});

describe.skipIf(!buildsNative)(
	"R10 graph reuse with runtime-compiled code enabled",
	() => {
		let pack = "";
		beforeAll(() => {
			pack = prepareHostEvalPack();
		}, 30 * 60_000);

		test("a private edit keeps the graph of an entry that allows runtime imports, and an export change rebuilds it", () => {
			const target = pair();
			const config = path.join(target.root, "eval.config.mjs");
			writeFileSync(config, "export default { engine: { eval: true } };\n");
			const args = ["--config", config, "--realms"];
			traced(target, pack, args);
			rewrite(target, "lib/b.js", "return x.valueOf() * 3", "return x.valueOf() * 5");
			expect(graph(traced(target, pack, args))).toMatchObject({
				emitted: ["lib/b.js#leaf", "lib/b.js#leaf:numbers"],
				rediscoverBecause: null,
			});
			expectCorrect(target, pack, args);

			rewrite(
				target,
				"lib/b.js",
				"export function b",
				"export function c(x) {\n\treturn x\n}\nexport function b",
			);
			expect(traced(target, pack, args).details.rediscoverBecause).toBeTruthy();
			expectCorrect(target, pack, args);
		});
	},
);

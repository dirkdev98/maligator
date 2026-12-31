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

/** The function that a family belongs to: a specialized entry of it adds a suffix to its name. */
const functionOf = (family: string) => family.replace(/(#[^:]*):.*$/, "$1");

/**
 * The graph a build reached, what it constructed of it instead of reusing the previous
 * head's, and the functions it emitted code of.
 */
function graph(trace: TraceDocument) {
	const { counters } = trace;
	return {
		mode: trace.mode,
		emitted: [
			...new Set(
				trace.families
					.filter((family) => family.action === "emitted")
					.map((family) => functionOf(family.id)),
			),
		].sort(),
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

	test("an added import emits only the function that uses it, and the next private edit reuses the graph it left", () => {
		const target = pair();
		traced(target, pack);
		rewrite(
			target,
			"lib/a.js",
			"export function a(x) {\n\treturn x + 1\n}\n",
			'import { b } from "./b.js"\nexport function a(x) {\n\treturn b(x) + 1\n}\n',
		);
		expect(graph(traced(target, pack)).emitted).toEqual(["lib/a.js#a"]);
		expectCorrect(target, pack);

		rewrite(target, "lib/b.js", "return x.valueOf() * 3", "return x.valueOf() * 5");
		expect(graph(traced(target, pack))).toEqual({
			mode: "built",
			emitted: ["lib/b.js#leaf"],
			modulesReopened: 0,
			importEdgesCopied: 0,
			linkOrderEntries: 0,
			indexRebuilds: 0,
			indexUpdates: 0,
			rediscoverBecause: null,
		});
		expectCorrect(target, pack);
	});

	test("a removed import drops its module without a discovery, and later edits of that module change nothing", () => {
		const target = pair();
		traced(target, pack);
		rewrite(target, "main.js", 'import { b } from "./lib/b.js"\n', "");
		rewrite(target, "main.js", "console.log(a(n), b(n))", "console.log(a(n))");
		const { counters, details } = traced(target, pack);
		expect(details.rediscoverBecause).toBeUndefined();
		expect(counters).toMatchObject({ graphSeals: 1, moduleVisits: 0 });
		expectCorrect(target, pack);

		const digest = executableDigest(target);
		rewrite(target, "lib/b.js", "return x.valueOf() * 3", "return x.valueOf() * 5");
		expect(traced(target, pack).mode).toBe("unchanged");
		expect(executableDigest(target)).toBe(digest);
	});

	test("a read moved to another constant of the same module keeps the graph, and only the new constant reopens its reader", () => {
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

	test("an edit of an entry that awaits at top level keeps the graph", () => {
		const target = awaitingPair();
		traced(target, pack);
		rewrite(target, "main.js", "console.log(a(n), b(n))", "console.log(b(n), a(n))");
		expect(graph(traced(target, pack)).rediscoverBecause).toBeNull();
		expectCorrect(target, pack);
	});

	test("with an awaiting entry, a dependency that gains a body keeps the graph", () => {
		const target = awaitingPair();
		traced(target, pack);
		rewrite(
			target,
			"lib/a.js",
			"export function a",
			'console.log("a")\nexport function a',
		);
		expect(graph(traced(target, pack)).rediscoverBecause).toBeNull();
		expectCorrect(target, pack);
	});

	test("a dependency that starts or stops awaiting at top level seals the graph again without discovering it", () => {
		const target = pair();
		traced(target, pack);
		rewrite(
			target,
			"lib/a.js",
			"export function a",
			'console.log(await Promise.resolve("a"))\nexport function a',
		);
		const awaiting = traced(target, pack);
		expect(awaiting.details.rediscoverBecause).toBeUndefined();
		expect(awaiting.counters).toMatchObject({ graphSeals: 1, moduleVisits: 0 });
		expectCorrect(target, pack);

		// The program no longer evaluates through module records.
		rewrite(target, "lib/a.js", 'await Promise.resolve("a")', '"a"');
		expect(traced(target, pack).details.rediscoverBecause).toBeUndefined();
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

	test.each([
		["constant", "limit = 10", "limit = 11", "18"],
		["function", "a + b", "a - b", "3"],
	])(
		"an edit of a %s that a module outside every cycle exports reaches the code of its importer",
		(_export, from, to, printed) => {
			const target = sourceProject({
				"main.js":
					'import { add, limit } from "./sum.js";\nfunction raise(level) {\n\treturn add(limit, level);\n}\nconsole.log(raise(Number(process.argv[2])));\n',
				"sum.js":
					'import "./side.js";\nexport const add = (a, b) => a + b;\nexport let limit = 10;\n',
				"side.js": 'console.log("side");\n',
			});
			traced(target, pack);
			rewrite(target, "sum.js", from, to);
			expect(graph(traced(target, pack)).emitted).toContain("main.js#raise");
			expect(expectCorrect(target, pack)).toBe(`side\n${printed}\n`);
		},
	);

	test("edits that close and open a cycle move when a module that it imports late can be read", () => {
		const alone = "export const tide = 2;\n";
		const target = sourceProject({
			"main.js": 'import { slack } from "./harbour.js";\nconsole.log(slack());\n',
			"harbour.js":
				'import { tide } from "./tide.js";\nimport { rope } from "./rope.js";\nexport function slack() {\n\treturn rope - tide;\n}\n',
			"tide.js": alone,
			"rope.js": "export const rope = 7;\n",
		});
		traced(target, pack);
		save(target, {
			"tide.js": `import { slack } from "./harbour.js";\n${attempt("slack()")}${alone}`,
		});
		traced(target, pack);
		expect(expectCorrect(target, pack)).toBe("ReferenceError\n5\n");
		save(target, { "tide.js": alone });
		traced(target, pack);
		expect(expectCorrect(target, pack)).toBe("5\n");
	});

	test("a program whose build rejects dynamic code runs beside such code that nothing reaches", () => {
		const target = sourceProject({
			"main.js":
				'import { count } from "./bell.js";\nconsole.log(count(Number(process.argv[2])));\n',
			"bell.js":
				'export function count(tolls) {\n\treturn tolls + 1;\n}\nexport function ring() {\n\treturn Function("return 3")();\n}\n',
		});
		const config = path.join(target.root, "checked.config.mjs");
		writeFileSync(config, 'export default { engine: { eval: "compile-check" } };\n');
		const args = ["--config", config];
		traced(target, pack, args);
		expect(expectCorrect(target, pack, args)).toBe("8\n");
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

	/** `refund` is exported, and no code of `LEDGER` mentions it. */
	const LEDGER = {
		"main.js":
			'import { total } from "./ledger.js";\nconsole.log(total(Number(process.argv[2])));\n',
		"ledger.js":
			"export function total(amount) {\n\treturn amount + 1;\n}\nexport function refund(amount) {\n\treturn -amount;\n}\n",
	};
	const REFUNDING =
		'import { refund, total } from "./ledger.js";\nconsole.log(total(Number(process.argv[2])), refund(2));\n';

	test("a program runs without a function that no code mentions", () => {
		const target = sourceProject(LEDGER);
		expect(traced(target, pack).counters.unreachedUnits).toBe(1);
		expect(expectCorrect(target, pack)).toBe("8\n");
	});

	test("an edit that calls a function that was left out places its module again on the same graph", () => {
		const target = sourceProject(LEDGER);
		traced(target, pack);
		save(target, { "main.js": REFUNDING });
		const { counters, details } = traced(target, pack);
		expect(details.rediscoverBecause).toBeUndefined();
		expect(counters).toMatchObject({ recordsKeyedAgain: 1, unreachedUnits: 0 });
		expect(expectCorrect(target, pack)).toBe("8 -2\n");
	});

	test("an edit that drops the only call of a function leaves it out on the same graph", () => {
		const target = sourceProject({ ...LEDGER, "main.js": REFUNDING });
		traced(target, pack);
		save(target, { "main.js": LEDGER["main.js"] });
		const { counters, details } = traced(target, pack);
		expect(details.rediscoverBecause).toBeUndefined();
		expect(counters).toMatchObject({ recordsKeyedAgain: 1, unreachedUnits: 1 });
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

	test("a CommonJS module that was only required evaluates once an edit imports it", () => {
		const requiring =
			'import { ring } from "./bell.cjs";\nconsole.log(ring(Number(process.argv[2])));\n';
		const target = sourceProject({
			"main.js": requiring,
			"bell.cjs": 'exports.ring = (tolls) => tolls + require("./tone.cjs").pitch;\n',
			"tone.cjs": 'console.log("tuned");\nexports.pitch = Number("4");\n',
		});
		expect(traced(target, pack).counters.unreachedUnits).toBe(1);
		expect(expectCorrect(target, pack)).toBe("tuned\n11\n");
		save(target, {
			"main.js": `import { pitch } from "./tone.cjs";\nconsole.log(pitch);\n${requiring}`,
		});
		const { counters, details } = traced(target, pack);
		expect(details.rediscoverBecause).toBeUndefined();
		expect(counters.unreachedUnits).toBe(0);
		expect(expectCorrect(target, pack)).toBe("tuned\n4\n11\n");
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

	test("a value that a namespace holds through a star and an edit of the entry that reads it keep the graph", () => {
		const target = sourceProject({
			"values.js": "export const LIMIT = 4\n",
			"all.js": 'export * from "./values.js"\n',
			"main.js":
				'import * as all from "./all.js"\nconst n = Number(process.argv[2])\nconsole.log(all.LIMIT, n)\n',
		});
		traced(target, pack);
		rewrite(target, "values.js", "LIMIT = 4", "LIMIT = 9");
		expect(traced(target, pack).details.rediscoverBecause).toBeUndefined();
		expectCorrect(target, pack);

		rewrite(target, "main.js", "console.log(all.LIMIT, n)", "console.log(n, all.LIMIT)");
		expect(traced(target, pack).details.rediscoverBecause).toBeUndefined();
		expectCorrect(target, pack);
	});

	test("a module that only a dynamic import loads rejects that import while it doesn't parse", () => {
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
			traced(target, pack);
			expectCorrect(target, pack);
		}
	});

	test("a file missing below a dynamic import rejects that import until it exists", () => {
		const target = sourceProject({
			"lib/late.js": 'import { late } from "./dependency.js"\nconsole.log(late)\n',
			"main.js":
				'import("./lib/late.js").then(() => console.log("loaded"), (error) => console.log(error.name, error.code))\n',
		});
		traced(target, pack);
		expectCorrect(target, pack);
		save(target, { "lib/dependency.js": "export const late = 1\n" });
		traced(target, pack);
		expectCorrect(target, pack);
	});

	test("a module whose last static import goes keeps the graph, and then only rejects its dynamic import when it breaks", () => {
		const target = sourceProject({
			"lib/late.js": "export const late = 1\n",
			"lib/use.js":
				'import { late } from "./late.js"\nexport function use(x) {\n\treturn x + late\n}\n',
			"main.js":
				'import { use } from "./lib/use.js"\nconsole.log(use(Number(process.argv[2])))\nimport("./lib/late.js").then(({ late }) => console.log(late), (error) => console.log(error.name))\n',
		});
		traced(target, pack);
		rewrite(target, "lib/use.js", 'import { late } from "./late.js"\n', "");
		rewrite(target, "lib/use.js", "+ late", "+ 1");
		expect(traced(target, pack).details.rediscoverBecause).toBeUndefined();
		expectCorrect(target, pack);

		rewrite(target, "lib/late.js", "late = 1", "late = ");
		traced(target, pack);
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

		test("a private edit keeps the graph of an entry that allows runtime imports, and so does an export change", () => {
			const target = pair();
			const config = path.join(target.root, "eval.config.mjs");
			writeFileSync(config, "export default { engine: { eval: true } };\n");
			const args = ["--config", config, "--realms"];
			traced(target, pack, args);
			rewrite(target, "lib/b.js", "return x.valueOf() * 3", "return x.valueOf() * 5");
			expect(graph(traced(target, pack, args))).toMatchObject({
				emitted: ["lib/b.js#leaf"],
				rediscoverBecause: null,
			});
			expectCorrect(target, pack, args);

			rewrite(
				target,
				"lib/b.js",
				"export function b",
				"export function c(x) {\n\treturn x\n}\nexport function b",
			);
			expect(traced(target, pack, args).details.rediscoverBecause).toBeUndefined();
			expectCorrect(target, pack, args);
		});
	},
);

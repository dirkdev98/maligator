import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { cliBuild } from "../../bench/poc/scaling/harness.ts";
import type { CliBuild } from "../../bench/poc/scaling/harness.ts";
import { sha256 } from "../../src/store/store.ts";
import {
	buildsNative,
	preparedPack,
	recordFiles,
	removeProjects,
	scratchRoot,
} from "./support.ts";

afterAll(removeProjects);

/**
 * Constants that flow across modules: `b` reads `a`'s constant as well as `y`'s, and
 * the entry reads both. Which of `x` and `y` the coordinator discovers first depends
 * on which of `a` and `b` finishes compiling first.
 */
const CONSTANTS: Record<string, string> = {
	"package.json": '{ "type": "module" }\n',
	"main.js": [
		'import { A, fa } from "./a.js"',
		'import { B, fb } from "./b.js"',
		"const n = Number(process.argv[2])",
		"console.log(fa(n), fb(n), A + B)",
		"",
	].join("\n"),
	"a.js": [
		'import { X } from "./x.js"',
		"export const A = X * 2 + 1",
		"export function fa(n) {\n\treturn n + A\n}",
		"",
	].join("\n"),
	"b.js": [
		'import { Y } from "./y.js"',
		'import { A } from "./a.js"',
		"export const B = Y - A",
		"export function fb(n) {\n\treturn n * B\n}",
		"",
	].join("\n"),
	"x.js": "export const X = 3\nexport const XX = X + X\n",
	"y.js": "export const Y = 10\n",
};

/**
 * The same graph with a link error in each of two modules. A read before
 * initialization would not do: it throws only when the module runs.
 */
const FAILING: Record<string, string> = {
	...CONSTANTS,
	"x.js": 'import { P } from "./y.js"\nexport const X = 3\n',
	"y.js": 'import { Q } from "./x.js"\nexport const Y = Q\n',
};

/**
 * Modules whose evaluation order the graph decides in several ways: a cycle, siblings
 * that await at top level, and imports that reject. `broken` reaches a module that does
 * not parse through either of two others, and `unlinked` a missing export.
 */
const EVALUATION: Record<string, string> = {
	"package.json": '{ "type": "module" }\n',
	"main.js": [
		'import "./a.js"',
		'import "./b.js"',
		'console.log("main")',
		'for (const load of [() => import("./broken.js"), () => import("./unlinked.js"), () => import("./failing.js"), () => import("./failing.js")])',
		"\ttry { await load() } catch (error) { console.log(error.name) }",
		"",
	].join("\n"),
	"a.js": [
		'import { y } from "./y.js"',
		'import "./x.js"',
		"await y",
		'console.log("a")',
		"",
	].join("\n"),
	"b.js": [
		'import "./x.js"',
		"await null",
		'console.log("b")',
		"export const b = 1",
		"",
	].join("\n"),
	"x.js": 'import "./y.js"\nconsole.log("x")\nexport const x = 1\n',
	"y.js": 'import "./x.js"\nconsole.log("y")\nexport const y = 1\n',
	"broken.js": 'import "./left.js"\nimport "./right.js"\n',
	"left.js": `import "./parses-not.js"\n// ${"-".repeat(4000)}\n`,
	"right.js": 'import "./parses-neither.js"\n',
	"parses-not.js": "let left; let left\n",
	"parses-neither.js": "let right; let right\n",
	"unlinked.js": 'import { gone } from "./b.js"\nconsole.log("unlinked", gone)\n',
	"failing.js":
		'import "./b.js"\nconsole.log("failing")\nthrow new RangeError("failing")\n',
};

interface Run {
	readonly result: CliBuild;
	/** Which of `a` and `b` finished compiling first. */
	readonly first: string;
	readonly records: Record<string, string>;
	readonly product: string | undefined;
}

function writeSources(files: Record<string, string>): string {
	const source = path.join(scratchRoot(), "source");
	mkdirSync(source);
	for (const [file, text] of Object.entries(files))
		writeFileSync(path.join(source, file), text);
	return source;
}

/**
 * Builds on two helpers with seeded completion delays, each in a fresh store and
 * with the same output path, until both completion orders were seen at least twice.
 */
function perturbedBuilds(source: string, pack: string): Array<Run> {
	const runs: Array<Run> = [];
	const output = path.join(path.dirname(source), "out", "app");
	mkdirSync(path.dirname(output), { recursive: true });
	const seen = () => new Set(runs.map((run) => run.first)).size;
	for (let seed = 1; seed <= 32 && (seen() < 2 || runs.length < 4); seed++) {
		const root = path.join(path.dirname(source), `seed-${seed}`);
		const store = path.join(root, "store");
		const result = cliBuild({
			entry: path.join(source, "main.js"),
			output,
			store,
			pack,
			traceFile: path.join(root, "trace.json"),
			args: ["--workers", "2", "--perturb", String(seed)],
		});
		const first = result
			.trace!.jobs.filter((job) => job.type === "compile")
			.map((job) => job.module)
			.find((module) => module === "a.js" || module === "b.js")!;
		const records: Record<string, string> = {};
		for (const kind of ["module", "product"]) {
			for (const record of recordFiles(store, kind))
				records[`${kind}/${path.basename(record.file)}`] = record.text;
		}
		let product: string | undefined;
		if (result.status === 0) product = sha256(readFileSync(output));
		runs.push({ result, first, records, product });
	}
	expect(seen()).toBe(2);
	return runs;
}

describe.skipIf(!buildsNative)("R08 program facts under perturbed schedules", () => {
	let pack = "";
	beforeAll(() => {
		pack = preparedPack();
	}, 30 * 60_000);

	test("records, solver work and the product do not depend on which module finished first", () => {
		const runs = perturbedBuilds(writeSources(CONSTANTS), pack);
		for (const run of runs) expect(run.result.status, run.result.stderr).toBe(0);
		const [reference] = runs;
		for (const run of runs.slice(1)) {
			expect(run.records).toEqual(reference!.records);
			expect(run.product).toBe(reference!.product);
			expect(run.result.trace!.counters.solverVisits).toBe(
				reference!.result.trace!.counters.solverVisits,
			);
		}
	});

	test("diagnostics do not depend on which module finished first", () => {
		const runs = perturbedBuilds(writeSources(FAILING), pack);
		const [reference] = runs;
		expect(reference!.result.status).toBe(1);
		expect(reference!.result.trace!.diagnostics!.length).toBeGreaterThan(1);
		for (const run of runs.slice(1)) {
			expect(run.result.status).toBe(1);
			expect(run.result.trace!.diagnostics).toEqual(reference!.result.trace!.diagnostics);
			expect(run.result.stderr).toBe(reference!.result.stderr);
		}
	});

	test("the evaluation log does not depend on which module finished first or on restored records", () => {
		const source = writeSources(EVALUATION);
		const output = path.join(path.dirname(source), "out", "app");
		const node = spawnSync(process.execPath, [path.join(source, "main.js")], {
			encoding: "utf8",
		});
		expect(node.status).toBe(0);
		const runs = perturbedBuilds(source, pack);
		for (const run of runs) {
			expect(run.result.status, run.result.stderr).toBe(0);
			expect(run.product).toBe(runs[0]!.product);
		}
		expect(spawnSync(output, { encoding: "utf8" }).stdout).toBe(node.stdout);

		// Another destination has no head to start from, so discovery meets the modules
		// again and finds each in its record.
		const restored = path.join(path.dirname(source), "restored", "app");
		mkdirSync(path.dirname(restored));
		const result = cliBuild({
			entry: path.join(source, "main.js"),
			output: restored,
			store: path.join(path.dirname(source), "seed-1", "store"),
			pack,
			traceFile: path.join(path.dirname(source), "restored.json"),
			args: ["--workers", "2", "--perturb", "7"],
		});
		expect(result.status, result.stderr).toBe(0);
		expect(result.trace!.counters.moduleRecordReads).toBeGreaterThan(0);
		expect(result.trace!.families.filter(({ action }) => action === "emitted")).toEqual(
			[],
		);
		expect(spawnSync(restored, { encoding: "utf8" }).stdout).toBe(node.stdout);
		expect(sha256(readFileSync(restored))).toBe(runs[0]!.product);
	});
});

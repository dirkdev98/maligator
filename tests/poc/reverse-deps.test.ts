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

const IMPORTERS = 32;
const importer = (index: number) => `use/i${String(index).padStart(2, "0")}.js`;

/**
 * `lib.js` exports one constant per importer; importer `i` reads only `C<i>` in one
 * of its two functions, and the entry calls all of them.
 */
function fanOut(): Project {
	const files: Record<string, string> = {
		"lib.js": Array.from(
			{ length: IMPORTERS },
			(_, index) => `export const C${index} = ${index}\n`,
		).join(""),
	};
	const imports: Array<string> = [];
	const calls: Array<string> = [];
	for (let index = 0; index < IMPORTERS; index++) {
		files[importer(index)] = [
			`import { C${index} } from "../lib.js"`,
			`export function read${index}(x) {\n\treturn x + C${index}\n}`,
			`export function twice${index}(x) {\n\treturn x * 2\n}`,
			"",
		].join("\n");
		imports.push(`import { read${index}, twice${index} } from "./${importer(index)}"`);
		calls.push(`read${index}(n)`, `twice${index}(n)`);
	}
	files["main.js"] = [
		...imports,
		"const n = Number(process.argv[2])",
		`console.log(${calls.join(" + ")})`,
		"",
	].join("\n");
	return sourceProject(files);
}

/** `M` in `mid` derives from `K` in `base` and `top` reads `M`; `other` reads only `L`. */
function chain(): Project {
	return sourceProject({
		"base.js": "export const K = 2\nexport const L = 7\n",
		"mid.js":
			'import { K } from "./base.js"\nexport const M = K + 1\nexport function fm(x) {\n\treturn x + 1\n}\n',
		"top.js":
			'import { M } from "./mid.js"\nexport function ft(x) {\n\treturn x * M\n}\n',
		"other.js":
			'import { L } from "./base.js"\nexport function fo(x) {\n\treturn x - L\n}\n',
		"main.js":
			'import { fm } from "./mid.js"\nimport { ft } from "./top.js"\nimport { fo } from "./other.js"\nconst n = Number(process.argv[2])\nconsole.log(fm(n), ft(n), fo(n))\n',
	});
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

/**
 * What an edit reconsidered beyond the edited module, which families it emitted, and
 * the nodes it made for the modules it reached, whose consumers the previous head's
 * index names without a rebuild.
 */
function work(trace: TraceDocument) {
	const { counters } = trace;
	return {
		emitted: trace.families
			.filter((family) => family.action === "emitted")
			.map((family) => family.id),
		modulesReopened: counters.modulesReopened,
		moduleVisits: counters.moduleVisits,
		familyVisits: counters.familyVisits,
		solverVisits: counters.solverVisits,
		nodesCreated: counters.nodesCreated,
		indexRebuilds: counters.indexRebuilds,
		rediscoverBecause: trace.details.rediscoverBecause ?? null,
	};
}

function expectCorrect(target: Project, pack: string): void {
	const { product, node } = outputs(target, ["7"]);
	expect(product).toBe(node);
	const clean = cleanCopy(target);
	expect(build(clean, pack).status).toBe(0);
	expect(executableDigest(target)).toBe(executableDigest(clean));
}

describe.skipIf(!buildsNative)("R10 reverse dependencies", () => {
	let pack = "";
	beforeAll(() => {
		pack = preparedPack();
	}, 30 * 60_000);

	test("a constant one of 32 importers reads reopens only that importer", () => {
		const target = fanOut();
		traced(target, pack);
		rewrite(target, "lib.js", "export const C5 = 5\n", "export const C5 = 50\n");
		expect(work(traced(target, pack))).toEqual({
			emitted: ["use/i05.js#read5"],
			modulesReopened: 1,
			moduleVisits: 0,
			familyVisits: 2,
			solverVisits: 1,
			nodesCreated: 2,
			indexRebuilds: 0,
			rediscoverBecause: null,
		});
		expectCorrect(target, pack);
	});

	test("an export that no importer names reopens none of them", () => {
		const target = fanOut();
		traced(target, pack);
		rewrite(
			target,
			"lib.js",
			"export const C0 = 0\n",
			"export function extra(x) {\n\treturn x\n}\nexport const C0 = 0\n",
		);
		expect(work(traced(target, pack))).toEqual({
			emitted: ["lib.js#extra"],
			modulesReopened: 0,
			moduleVisits: 0,
			familyVisits: 1,
			solverVisits: 0,
			nodesCreated: 1,
			indexRebuilds: 0,
			rediscoverBecause: null,
		});
		expectCorrect(target, pack);
	});

	test("a changed constant re-solves and re-emits only what reads it, transitively", () => {
		const target = chain();
		traced(target, pack);
		rewrite(target, "base.js", "export const K = 2\n", "export const K = 3\n");
		expect(work(traced(target, pack))).toEqual({
			emitted: ["top.js#ft"],
			modulesReopened: 1,
			moduleVisits: 0,
			familyVisits: 1,
			solverVisits: 2,
			nodesCreated: 3,
			indexRebuilds: 0,
			rediscoverBecause: null,
		});
		expectCorrect(target, pack);
	});

	test("every constant of one module that reads a changed constant takes its new value", () => {
		const target = sourceProject({
			"base.js": "export const K = 1\n",
			"mid.js":
				'import { K } from "./base.js"\nexport const A = K + 1\nexport const B = K + 2\n',
			"top.js":
				'import { A, B } from "./mid.js"\nexport function fa(x) {\n\treturn x + A\n}\nexport function fb(x) {\n\treturn x + B\n}\n',
			"main.js":
				'import { fa, fb } from "./top.js"\nconst n = Number(process.argv[2])\nconsole.log(fa(n), fb(n))\n',
		});
		traced(target, pack);
		rewrite(target, "base.js", "export const K = 1\n", "export const K = 10\n");
		traced(target, pack);
		expectCorrect(target, pack);
	});

	test("a constant rewritten to the same value re-solves only itself", () => {
		const target = chain();
		traced(target, pack);
		rewrite(target, "base.js", "export const K = 2\n", "export const K = 1 + 1\n");
		expect(work(traced(target, pack))).toEqual({
			emitted: [],
			modulesReopened: 0,
			moduleVisits: 0,
			familyVisits: 0,
			solverVisits: 1,
			nodesCreated: 1,
			indexRebuilds: 0,
			rediscoverBecause: null,
		});
		expectCorrect(target, pack);
	});

	test.each([
		{
			edit: "a read constant becomes a function",
			file: "base.js",
			from: "export const K = 2\n",
			to: "export function K(x) {\n\treturn x\n}\n",
		},
		{
			edit: "a read constant is removed",
			file: "base.js",
			from: "export const K = 2\n",
			to: "",
		},
		{
			edit: "a read constant moves after its reader",
			file: "mid.js",
			from: "export const M = K + 1\n",
			to: "const J = 0\nexport const M = J + 1\nconst P = 1\n",
			then: { from: "const J = 0\n", to: "const P0 = 0\n", after: "const P = 1\n" },
		},
	])("an edit where $edit is diagnosed as a clean build diagnoses it", (edit) => {
		const target = chain();
		if (edit.then) {
			rewrite(target, edit.file, edit.from, edit.to);
			traced(target, pack);
			// `M` keeps its text and position while `J` moves from before it to after it.
			rewrite(target, edit.file, edit.then.from, edit.then.to);
			rewrite(target, edit.file, edit.then.after, `${edit.then.after}const J = 0\n`);
		} else {
			traced(target, pack);
			rewrite(target, edit.file, edit.from, edit.to);
		}
		const incremental = build(target, pack);
		const clean = build(cleanCopy(target), pack);
		expect(clean.status).toBe(1);
		expect(incremental.status).toBe(1);
		expect(incremental.trace!.diagnostics).toEqual(clean.trace!.diagnostics);
	});
});

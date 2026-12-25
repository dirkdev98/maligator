import { spawnSync } from "node:child_process";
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
			familyVisits: 1,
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

	/** Functions that `readers` of a module read `x` in, among others that read nothing. */
	function besideReaders(readers: number, others: number) {
		const names = Array.from({ length: readers }, (_, at) => `read${at}`);
		const target = sourceProject({
			"dep.js": "export const x = 10\n",
			"reader.js": [
				'import { x } from "./dep.js"',
				...names.map((name, at) => `export function ${name}() { return x + ${at} }`),
				...Array.from(
					{ length: others },
					(_, at) => `export function other${at}(a) { return a * ${at} }`,
				),
			].join("\n"),
			"main.js": `import { ${names.join(", ")} } from "./reader.js"\nconsole.log(${names.map((name) => `${name}()`).join(", ")})\n`,
		});
		return { target, names };
	}

	test.each([[1], [2]])(
		"an edit that %i functions of a module read looks at them alone, however many it has",
		(readers) => {
			const [few, many] = [16, 128].map((others) => {
				const { target, names } = besideReaders(readers, others);
				traced(target, pack);
				rewrite(target, "dep.js", "x = 10", "x = 11");
				const { counters, families } = traced(target, pack);
				expect(
					families.filter(({ action }) => action === "emitted").map(({ id }) => id),
				).toEqual(names.map((name) => `reader.js#${name}`));
				expectCorrect(target, pack);
				const { familyVisits, familyKeys, importChecks, readerChecks } = counters;
				return { familyVisits, familyKeys, importChecks, readerChecks };
			});
			expect(many).toEqual(few);
			expect(many).toMatchObject({ familyVisits: readers, familyKeys: readers });
		},
	);

	test("a constant that takes an equal value from another module follows that one from then on", () => {
		const target = sourceProject({
			"a.js": "export const A = 3\n",
			"b.js": "export const B = 3\n",
			"chosen.js":
				'import { A } from "./a.js"\nimport { B } from "./b.js"\nexport const chosen = A\nexport const both = [A, B].length\n',
			"reader.js":
				'import { chosen } from "./chosen.js"\nexport function read() { return chosen }\nexport function other(a) { return a }\n',
			"main.js":
				'import { read, other } from "./reader.js"\nimport { both } from "./chosen.js"\nconsole.log(read(), other(both))\n',
		});
		const edited = (file: string, from: string, to: string) => {
			rewrite(target, file, from, to);
			const { emitted, familyVisits, rediscoverBecause } = work(traced(target, pack));
			expect(rediscoverBecause).toBe(null);
			expectCorrect(target, pack);
			return { read: emitted.includes("reader.js#read"), familyVisits };
		};
		traced(target, pack);
		edited("chosen.js", "chosen = A", "chosen = B");
		const unread = edited("a.js", "A = 3", "A = 4");
		const read = edited("b.js", "B = 3", "B = 5");
		expect([unread.read, read.read]).toEqual([false, true]);
		expect(read.familyVisits).toBe(unread.familyVisits! + 1);
	});

	test("a field that a function starts to return reaches only who asked for it", () => {
		const target = sourceProject({
			"make.js": "export function make(a) { return { v: a } }\n",
			"reader.js": `import { make } from "./make.js"
let last
export function missing(a) { const made = make(a); last = made; return made.w }
export function present(a) { return make(a).v }
export function other(a) { return a + last.v }
`,
			"main.js":
				'import { missing, present, other } from "./reader.js"\nconst n = Number(process.argv[2])\nconsole.log(missing(n), present(n), other(n))\n',
		});
		traced(target, pack);
		rewrite(target, "make.js", "{ v: a }", "{ v: a, w: a | 0 }");
		const { emitted, familyVisits } = work(traced(target, pack));
		expect(emitted).not.toContain("reader.js#other");
		// Both callers and `make` itself, but not `other`.
		expect(familyVisits).toBe(3);
		expectCorrect(target, pack);
	});

	test("a module that another program resolved since is looked at as a whole", () => {
		const target = sourceProject({
			"dep.js": "export const x = 1\nexport const y = 1\n",
			"reader.js":
				'import { x, y } from "./dep.js"\nexport function first() { return x }\nexport function second() { return y }\n',
			"main.js":
				'import { first, second } from "./reader.js"\nconsole.log(first(), second())\n',
			"again.js":
				'import { first, second } from "./reader.js"\nconsole.log(second(), first())\n',
		});
		const other: Project = {
			...target,
			graph: {
				...target.graph,
				entry: path.join(target.graph.root, "again.js"),
			},
			output: `${target.output}-again`,
		};
		traced(target, pack);
		traced(other, pack);
		rewrite(target, "dep.js", "x = 1", "x = 2");
		traced(other, pack);
		// The record of the reader now has `first` as the other program does, with 2.
		rewrite(target, "dep.js", "x = 2\nexport const y = 1", "x = 1\nexport const y = 3");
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

	test("a constant edited behind reexports invalidates only its reader", () => {
		const target = sourceProject({
			"base.js": "const privateValue = 2\nexport { privateValue as base }\n",
			"named.js": 'export { base as value } from "./base.js"\n',
			"public.js": 'export * from "./named.js"\n',
			"main.js": 'import { value } from "./public.js"\nconsole.log(value)\n',
		});
		traced(target, pack);
		rewrite(target, "base.js", "privateValue = 2", "privateValue = 5");
		expect(work(traced(target, pack))).toMatchObject({
			emitted: ["main.js#<module>"],
			modulesReopened: 1,
			moduleVisits: 0,
			nodesCreated: 2,
			indexRebuilds: 0,
			rediscoverBecause: null,
		});
		expectCorrect(target, pack);
	});

	test("a constant changing to a function takes the same coercion path after a restart", () => {
		const target = chain();
		traced(target, pack);
		rewrite(
			target,
			"base.js",
			"export const K = 2\n",
			"export function K(x) {\n\treturn x\n}\n",
		);
		traced(target, pack);
		expectCorrect(target, pack);
	});

	test("removing a named export is diagnosed on a restart and on a clean build", () => {
		const target = chain();
		traced(target, pack);
		rewrite(target, "base.js", "export const K = 2\n", "");
		const incremental = build(target, pack);
		const clean = build(cleanCopy(target), pack);
		expect(clean.status).toBe(1);
		expect(clean.trace!.diagnostics).toContainEqual(
			expect.objectContaining({
				file: "mid.js",
				message: '"./base.js" has no export `K`',
			}),
		);
		expect(incremental.status).toBe(1);
		expect(incremental.trace!.diagnostics).toEqual(clean.trace!.diagnostics);
	});

	test("a constant moved after its reader throws at runtime after a restart and a clean build", () => {
		const target = chain();
		rewrite(
			target,
			"mid.js",
			"export const M = K + 1\n",
			"const J = 0\nexport const M = J + 1\nconst P = 1\n",
		);
		traced(target, pack);
		rewrite(target, "mid.js", "const J = 0\n", "const P0 = 0\n");
		rewrite(target, "mid.js", "const P = 1\n", "const P = 1\nconst J = 0\n");
		traced(target, pack);
		const clean = cleanCopy(target);
		traced(clean, pack);
		const outcome = (command: string, args: ReadonlyArray<string>) => {
			const run = spawnSync(command, args, { encoding: "utf8", timeout: 10_000 });
			return {
				output: run.stdout,
				status: run.status,
				error: /^(?:Uncaught )?(ReferenceError: .*?)\r?$/m.exec(run.stderr)?.[1],
			};
		};
		const node = outcome(process.execPath, [target.graph.entry, "7"]);
		expect(node.status).toBe(1);
		expect(node.error).toContain("Cannot access 'J' before initialization");
		for (const product of [target, clean])
			expect(outcome(product.output, ["7"])).toEqual(node);
	});
});

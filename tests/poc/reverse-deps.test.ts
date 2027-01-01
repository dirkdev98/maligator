import { spawnSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { storedHead } from "../../bench/poc/scaling/harness.ts";
import type { TraceDocument } from "../../bench/poc/scaling/harness.ts";
import {
	build,
	buildsNative,
	cleanCopy,
	executableDigest,
	expectControlBytes,
	outputs,
	preparedPack,
	recordFiles,
	removeProjects,
	save,
	sourceProject,
	withRebuilds,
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

/**
 * What an edit reconsidered beyond the edited module, which families it emitted, and
 * whether the previous head's graph and index named the modules it reached.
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
		indexRebuilds: counters.indexRebuilds,
		rediscoverBecause: trace.details.rediscoverBecause ?? null,
	};
}

function expectCorrect(target: Project, pack: string): Project {
	const { product, node } = outputs(target, ["7"]);
	expect(product).toBe(node);
	const clean = cleanCopy(target);
	expect(build(clean, pack).status).toBe(0);
	expect(executableDigest(target)).toBe(executableDigest(clean));
	return clean;
}

/** Fails unless the store holds the head that a build from scratch makes, its index included. */
function expectCleanHead(target: Project, pack: string, clean?: Project): void {
	if (clean === undefined) {
		clean = cleanCopy(target);
		traced(clean, pack);
	}
	expect(storedHead(target.store).head).toEqual(storedHead(clean.store).head);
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
			indexRebuilds: 0,
			rediscoverBecause: null,
		});
		expectCorrect(target, pack);
	});

	test("an unchanged caller passes a parameter the edited callee now reads", () => {
		const target = sourceProject({
			"main.js": [
				'import { read } from "./lib.js";',
				'const source = { first: "a", last: "z" };',
				'console.log(read(source, "middle", source));',
			].join("\n"),
			"lib.js": `export function read(first, middle, last) {
				const values = [first.first, last.last, first.first, last.last];
				values.push(first.first, last.last, first.first, last.last);
				return values.join(".");
			}`,
		});
		traced(target, pack);
		rewrite(target, "lib.js", "[first.first,", "[middle,");
		traced(target, pack);
		expectCorrect(target, pack);
	});

	test("an export that no importer names reopens none of them and emits nothing", () => {
		const target = fanOut();
		traced(target, pack);
		rewrite(
			target,
			"lib.js",
			"export const C0 = 0\n",
			"export function extra(x) {\n\treturn x\n}\nexport const C0 = 0\n",
		);
		expect(work(traced(target, pack))).toEqual({
			emitted: [],
			modulesReopened: 0,
			moduleVisits: 0,
			familyVisits: 0,
			indexRebuilds: 0,
			rediscoverBecause: null,
		});
		expectCorrect(target, pack);
	});

	test("a changed constant re-solves and re-emits only what reads it, transitively", () => {
		const target = chain();
		const cold = traced(target, pack);
		rewrite(target, "base.js", "export const K = 2\n", "export const K = 3\n");
		const edit = traced(target, pack);
		// `L` keeps its fact.
		expect(edit.counters.solverVisits).toBeLessThan(cold.counters.solverVisits!);
		expect(work(edit)).toEqual({
			emitted: ["top.js#ft"],
			modulesReopened: 1,
			moduleVisits: 0,
			familyVisits: 1,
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
		const rest = Array.from({ length: others }, (_, at) => `other${at}`);
		const target = sourceProject({
			"dep.js": "export const x = 10\n",
			"reader.js": [
				'import { x } from "./dep.js"',
				...names.map((name, at) => `export function ${name}() { return x + ${at} }`),
				...rest.map((name, at) => `export function ${name}(a) { return a * ${at} }`),
			].join("\n"),
			"main.js": `import { ${[...names, ...rest].join(", ")} } from "./reader.js"
const n = Number(process.argv[2])
console.log(${[...names.map((name) => `${name}()`), ...rest.map((name) => `${name}(n)`)].join(", ")})
`,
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
					families
						.filter(({ action }) => action === "emitted")
						.map(({ id }) => id)
						.sort(),
				).toEqual(names.map((name) => `reader.js#${name}`).sort());
				expectCorrect(target, pack);
				const { familyVisits, familyKeys, importChecks, readerChecks } = counters;
				return { familyVisits, familyKeys, importChecks, readerChecks };
			});
			expect(many).toEqual(few);
			expect(many).toMatchObject({ familyVisits: readers, familyKeys: readers });
		},
	);

	/** A module of `count` functions that each read a constant of their own from `dep.js`. */
	function siblings(count: number, imported: boolean) {
		const all = Array.from({ length: count }, (_, at) => at);
		const constants = (x: number) =>
			[`export const x = ${x}`, ...all.map((at) => `export const y${at} = ${at}`)].join(
				"\n",
			);
		const target = sourceProject({
			"dep.js": constants(10),
			"reader.js": [
				`import { ${["x", ...(imported ? all.map((at) => `y${at}`) : [])].join(", ")} } from "./dep.js"`,
				"export function read(v) { return v + x }",
				...all.map(
					(at) =>
						`export function other${at}(v) { return v + ${imported ? `y${at}` : at} }`,
				),
			].join("\n"),
			"main.js": `import { read, ${all.map((at) => `other${at}`).join(", ")} } from "./reader.js"
const n = Number(process.argv[2])
console.log(read(n), ${all.map((at) => `other${at}(n)`).join(", ")})
`,
		});
		return { target, edit: (x: number) => save(target, { "dep.js": constants(x) }) };
	}

	test.each(["restart", "watch"] as const)(
		"an edit of one constant costs as much whatever the siblings of its reader import (%s)",
		async (mode) => {
			const costs: Array<unknown> = [];
			for (const [count, imported] of [
				[16, false],
				[16, true],
				[128, true],
			] as const) {
				const { target, edit } = siblings(count, imported);
				await withRebuilds(mode, target, pack, async (rebuild) => {
					for (const x of [11, 12]) {
						const { counters, families } = await rebuild(() => edit(x));
						const emitted = families.filter(({ action }) => action === "emitted");
						expect(emitted.map(({ id }) => id)).toEqual(["reader.js#read"]);
						const { familyVisits, familyKeys, modulesReopened } = counters;
						const { answerChecks, readerChecks, indexUpdates, indexRebuilds } = counters;
						costs.push({
							familyVisits,
							familyKeys,
							modulesReopened,
							answerChecks,
							readerChecks,
							indexUpdates,
							indexRebuilds,
						});
					}
				});
				expectControlBytes(target, pack);
				expectCleanHead(target, pack);
			}
			// The module that asked for the constant, and the function in it.
			const cost = {
				familyVisits: 1,
				familyKeys: 1,
				modulesReopened: 1,
				answerChecks: 0,
				readerChecks: 2,
				indexUpdates: 0,
				indexRebuilds: 0,
			};
			expect(costs).toEqual(costs.map(() => cost));
		},
	);

	/** Two modules whose functions read `x` or `y` of `dep.js`, one of them by other names. */
	function throughNames(): Project {
		const functions = (names: ReadonlyArray<string>, value: string) =>
			names
				.map((name) => `export function ${name}(v) { return v + ${value} }\n`)
				.join("");
		return sourceProject({
			"dep.js": "export const x = 10\nexport const y = 20\nexport const z = 30\n",
			"named.js": 'export { x as renamed, y as x } from "./dep.js"\n',
			"near.js": `import { x, y } from "./dep.js"\n${functions(["a", "b"], "x")}${functions(["c"], "y")}`,
			"far.js": `import { renamed, x } from "./named.js"\n${functions(["d"], "renamed")}${functions(["e"], "x")}`,
			"main.js": `import { a, b, c } from "./near.js"
import { d, e } from "./far.js"
const n = Number(process.argv[2])
console.log(a(n), b(n), c(n), d(n), e(n))
`,
		});
	}

	test.each([
		["one participant", []],
		["shuffled workers", ["--workers", "3", "--perturb", "1"]],
		["workers in another order", ["--workers", "3", "--perturb", "2"]],
	])(
		"an edit of one constant reaches all who read it, in several modules and by another name (%s)",
		(_name, args) => {
			const target = throughNames();
			traced(target, pack, args);
			rewrite(target, "dep.js", "x = 10", "x = 11");
			const { emitted, familyVisits } = work(traced(target, pack, args));
			expect([...emitted].sort()).toEqual(["far.js#d", "near.js#a", "near.js#b"]);
			expect(familyVisits).toBe(3);
			expectControlBytes(target, pack);
			expectCleanHead(target, pack);
		},
	);

	test("an edit that takes a constant away fails like a clean build, and putting it back mends it", () => {
		const target = throughNames();
		traced(target, pack);
		rewrite(target, "dep.js", "export const x", "const x");
		const failed = build(target, pack);
		const clean = build(cleanCopy(target), pack, ["--workers", "0", "--persist", "off"]);
		expect(failed.status).not.toBe(0);
		expect([failed.status, failed.stderr]).toEqual([clean.status, clean.stderr]);
		rewrite(target, "dep.js", "const x = 10", "export const x = 12");
		traced(target, pack);
		expectControlBytes(target, pack);
		expectCleanHead(target, pack);
	});

	test("a function that starts to read another constant follows that one and no longer the first", () => {
		const { target } = siblings(4, true);
		traced(target, pack);
		rewrite(target, "reader.js", "return v + x", "return v + y3");
		traced(target, pack);
		expectCleanHead(target, pack);
		const emitted = (from: string, to: string) => {
			rewrite(target, "dep.js", from, to);
			const { emitted } = work(traced(target, pack));
			const clean = expectCorrect(target, pack);
			expectCleanHead(target, pack, clean);
			return emitted;
		};
		expect(emitted("x = 10", "x = 11")).toEqual([]);
		expect([...emitted("y3 = 3", "y3 = 4")].sort()).toEqual([
			"reader.js#other3",
			"reader.js#read",
		]);
		rewrite(target, "reader.js", "read(v) { return v + y3", "read(v) { return v + x");
		traced(target, pack);
		expectCleanHead(target, pack);
	});

	test("two constants edited at once reach the reader of each in one module", () => {
		const { target } = siblings(4, true);
		traced(target, pack);
		rewrite(target, "dep.js", "x = 10", "x = 11");
		rewrite(target, "dep.js", "y3 = 3", "y3 = 4");
		const { emitted } = work(traced(target, pack));
		expect([...emitted].sort()).toEqual(["reader.js#other3", "reader.js#read"]);
		expectCorrect(target, pack);
	});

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

	test("a method called by name follows the only function of the program that has the name", () => {
		const target = sourceProject({
			"reader.js":
				"export class Reader {\n\tread(s) {\n\t\treturn [s, 1, this.a, this.b, this.c, this.d, this.e]\n\t}\n}\n",
			"other.js":
				"export class Other {\n\tscan(s) {\n\t\treturn [s, 2, this.a, this.b, this.c, this.d, this.e]\n\t}\n}\n",
			"third.js": "globalThis.third = { read: (s) => [s, 4] }\n",
			"use.js":
				"export function use(x, s) {\n\treturn x.read?.(s) ?? x.read(s)\n}\nexport function apart(x) {\n\treturn x + 1\n}\n",
			"main.js":
				'import { Reader } from "./reader.js"\nimport { Other } from "./other.js"\nimport { use, apart } from "./use.js"\nfor (const x of [new Reader(), new Other()]) try { console.log(use(x, apart(1))) } catch (error) { console.log(error.name) }\n',
		});
		traced(target, pack);
		const reopens = (file: string, before: string, after: string) => {
			rewrite(target, file, before, after);
			const { modulesReopened, rediscoverBecause } = work(traced(target, pack));
			expect(rediscoverBecause).toBe(null);
			const clean = expectCorrect(target, pack);
			return { modulesReopened, clean };
		};
		const second = reopens("other.js", "scan(s)", "read(s)");
		expect(second.modulesReopened).toBe(1);
		expectCleanHead(target, pack, second.clean);
		expect(reopens("other.js", "read(s)", "scan(s)").modulesReopened).toBe(1);
		expect(reopens("other.js", "s, 2", "s, 3").modulesReopened).toBe(0);
		const importing = 'import "./third.js"\n';
		reopens("other.js", "export class", `${importing}export class`);
		reopens("other.js", importing, "");
	});

	test("code that reads an element follows what the program puts in the property with the array", () => {
		const target = sourceProject({
			"kinds.js": "export const kinds = {}\nkinds.Bytes = Uint8Array\n",
			"fill.js":
				'import { kinds } from "./kinds.js"\nexport function fill(holder, size) {\n\tholder.from = new kinds.Bytes(size).fill(size * 50)\n\treturn holder\n}\n',
			"other.js":
				"export function keep(holder) {\n\tholder.rest = new Uint32Array(4)\n\treturn holder\n}\n",
			"read.js":
				"export function read(holder, index) {\n\treturn holder.from?.[index] ?? index\n}\nexport function apart(x) {\n\treturn x + 1\n}\n",
			"main.js":
				'import { fill } from "./fill.js"\nimport { keep } from "./other.js"\nimport { read, apart } from "./read.js"\nconsole.log(read(fill({}, 7), apart(1)), read(keep({}), apart(2)))\n',
		});
		traced(target, pack);
		const readers = (file: string, before: string, after: string) => {
			rewrite(target, file, before, after);
			const { emitted, rediscoverBecause } = work(traced(target, pack));
			expect(rediscoverBecause).toBe(null);
			expectCleanHead(target, pack, expectCorrect(target, pack));
			return emitted.filter((id) => id.startsWith("read.js"));
		};
		expect(readers("kinds.js", "Uint8Array", "Uint16Array")).toEqual(["read.js#read"]);
		expect(readers("other.js", "rest", "from")).toEqual(["read.js#read"]);
		expect(readers("other.js", "4", "5")).toEqual([]);
		readers("other.js", "from", "rest");
	});

	/** Another program of a project, which shares its store. */
	function from(target: Project, entry: string): Project {
		return {
			...target,
			graph: { ...target.graph, entry: path.join(target.graph.root, entry) },
			output: `${target.output}-${entry}`,
		};
	}

	test("what a module asks since another program resolved it is new to the first one", () => {
		const reader = 'import { read } from "./reader.js"\nconsole.log(typeof read())\n';
		const target = sourceProject({
			"dep.js": "export const x = 1\n",
			"reader.js": 'import { x } from "./dep.js"\nexport function read() { return x }\n',
			"main.js": reader,
			"again.js": reader,
		});
		traced(target, pack);
		const [head] = recordFiles(target.store, "product");
		rewrite(target, "dep.js", "const x = 1", "function x() { return 1 }");
		traced(from(target, "again.js"), pack);
		traced(target, pack);
		const clean = expectCorrect(target, pack);
		for (const { file } of recordFiles(target.store, "product"))
			if (file !== head!.file) rmSync(file);
		expectCleanHead(target, pack, clean);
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
		const other = from(target, "again.js");
		traced(target, pack);
		const [head] = recordFiles(target.store, "product");
		traced(other, pack);
		rewrite(target, "dep.js", "x = 1", "x = 2");
		traced(other, pack);
		// The record of the reader now has `first` as the other program does, with 2.
		rewrite(target, "dep.js", "x = 2\nexport const y = 1", "x = 1\nexport const y = 3");
		traced(target, pack);
		const clean = expectCorrect(target, pack);
		for (const { file } of recordFiles(target.store, "product"))
			if (file !== head!.file) rmSync(file);
		expectCleanHead(target, pack, clean);
	});

	test("a constant rewritten to the same value re-solves only itself", () => {
		const target = chain();
		traced(target, pack);
		rewrite(target, "base.js", "export const K = 2\n", "export const K = 1 + 1\n");
		const same = traced(target, pack);
		expect(work(same)).toEqual({
			emitted: [],
			modulesReopened: 0,
			moduleVisits: 0,
			familyVisits: 0,
			indexRebuilds: 0,
			rediscoverBecause: null,
		});
		expectCorrect(target, pack);
		rewrite(target, "base.js", "export const K = 1 + 1\n", "export const K = 1 + 2\n");
		// Another value solves the constant that reads it as well.
		expect(same.counters.solverVisits).toBeLessThan(
			traced(target, pack).counters.solverVisits!,
		);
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

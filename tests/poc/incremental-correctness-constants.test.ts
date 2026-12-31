import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { afterAll, describe, expect, test } from "vitest";
import { decodeRecord, Store } from "../../src/store/store.ts";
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
	graphFile,
	LEAF_INPUTS,
	LEAF_MAIN,
	leafModule,
	recordFiles,
	save,
	removeProjects,
	sourceProject,
	withRebuilds,
} from "./support.ts";

afterAll(removeProjects);

describe.skipIf(!buildsNative)("incremental correctness across CLI restarts", () => {
	setupIncrementalTests();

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
					if (mode === "restart") await expectCleanControlBytes(project, pack, "seed");
					for (const { step, files: edited, printed, reaches, solverVisits } of edits) {
						const trace = await rebuild(() => save(project, edited));
						expectPrinted(project, ["3"], printed);
						if (mode === "restart") await expectCleanControlBytes(project, pack, step);
						expect(trace.counters.solverVisits ?? 0, step).toBeLessThanOrEqual(
							solverVisits,
						);
						expect(family(trace, CONSUMER).action, step).toBe(
							reaches ? "emitted" : "reused-product",
						);
					}
				},
				args,
			);
			if (mode === "watch") {
				rebuild(project, "production build");
				await expectCleanControlBytes(project, pack, "production build");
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

	test.each(beside)(
		"beside %s, only the last edit of a switch reaches the consumer",
		async (other) => {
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
				await expectCleanControlBytes(project, pack, step);
				expect(family(trace, CONSUMER).action === "emitted", step).toBe(reaches);
				expect(graphWork(trace), step).toEqual(KEPT_GRAPH);
			}
		},
	);

	test.each(beside)(
		"beside %s, an edit of a private leaf compiles only that leaf",
		async (other) => {
			const { main, files: added } = BESIDE[other];
			const project = sourceProject({
				...added,
				"lib.js": leafModule(),
				"main.js": main + LEAF_MAIN,
			});
			rebuild(project, "seed");
			save(project, { "lib.js": leafModule(24) });
			const trace = rebuild(project, "leaf");
			const control = await buildCleanControl(project, pack);
			expect(readFileSync(project.output).equals(control.executable)).toBe(true);
			for (const input of LEAF_INPUTS)
				expect(output(project.output, [input])).toBe(output(control.output, [input]));
			expect(emittedFamilies(trace)).toEqual(["lib.js#step"]);
			expect(trace.counters).toMatchObject({ bodyOpens: 1, bodyLoads: 1 });
			expect(graphWork(trace)).toEqual(KEPT_GRAPH);
		},
	);

	const LAST_MAIN = `import { LAST } from "./last.js"
${kept}function last(n) { ${mark} return n * LAST }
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
		async (_, { files, edits }) => {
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
				await expectCleanControlBytes(project, pack, change);
				expect(graphWork(trace), change).toEqual(KEPT_GRAPH);
				expect(trace.counters.solverVisits ?? 0, change).toBeLessThanOrEqual(
					work.solverVisits,
				);
				expect(trace.counters.constantsIndexed ?? 0, change).toBeLessThanOrEqual(
					work.constantsIndexed,
				);
			}
		},
	);

	test("an edit follows evaluation order where a worker's modules link in another", async () => {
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
		await expectCleanControlBytes(project, pack);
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
	])("a cycle reads %s only once its module has run", async (_, read) => {
		const project = sourceProject(readEarly(["./calls.js"], read(1)));
		const agrees = async (step: string) => {
			const trace = rebuild(project, step);
			expect(output(project.output, []), step).toBe(
				output(process.execPath, [project.graph.entry]),
			);
			await expectCleanControlBytes(project, pack, step);
			return trace;
		};
		await agrees("seed");
		save(project, read(2));
		expect(graphWork(await agrees("another value"))).toEqual(KEPT_GRAPH);
		save(project, readEarly(["./read.js", "./calls.js"], read(2)));
		await agrees("evaluated before the cycle");
		save(project, readEarly(["./calls.js", "./read.js"], read(2)));
		await agrees("evaluated after its caller again");
		save(project, { "calls.js": 'console.log("no cycle")\n' });
		await agrees("without the cycle");
	});

	test("a build that lost a reader from its records differs from the control", async () => {
		const values = (value: number) => `export const value = ${value}\n`;
		const project = sourceProject({
			"main.js": `import { consume } from "./consumer.js"
console.log(consume(3))
`,
			"consumer.js": `import { value } from "./values.js"
${kept}export function consume(x) { ${mark} return x * value }
`,
			"values.js": values(4),
		});
		rebuild(project, "seed");
		await expectCleanControlBytes(project, pack, "seed");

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
		rebuild(project, "without the reader");
		const control = await buildCleanControl(project, pack);
		const expected = output(control.output, []);
		expect(expected).toBe("24\n");
		expect(output(project.output, [])).not.toBe(expected);
		expect(readFileSync(project.output).equals(control.executable)).toBe(false);
	});
});

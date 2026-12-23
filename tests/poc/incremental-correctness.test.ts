import { spawnSync } from "node:child_process";
import { readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { requireBuild } from "../../bench/poc/scaling/harness.ts";
import type { TraceDocument } from "../../bench/poc/scaling/harness.ts";
import type { ModuleOutline } from "../../src/compiler/compile.ts";
import { prepareRunner, runnerForImage } from "../../src/runtime-pack/runner.ts";
import { decodeRecord, Store } from "../../src/store/store.ts";
import {
	build,
	buildsNative,
	cleanCopy,
	controlBuild,
	expectControlBytes,
	LEAF_INPUTS,
	LEAF_MAIN,
	leafModule,
	preparedPack,
	recordFiles,
	recordValue,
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

function newCaptureLayout(project: Project, priorRecords: ReadonlySet<string>) {
	const outline = recordFiles(project.store, "module")
		.filter(({ file }) => !priorRecords.has(file))
		.map(({ file }) => recordValue<{ outline: ModuleOutline }>(file).outline)
		.find((outline) => outline.id === "pair.js");
	const owner = outline?.families.find(({ name }) => name === "pair");
	const sibling = outline?.families.find(({ name }) => name === "pair/g");
	if (owner === undefined || sibling === undefined)
		throw new Error("missing pair layout");
	return { layout: owner.layout, captures: sibling.captures };
}

describe.skipIf(!buildsNative)("incremental correctness across CLI restarts", () => {
	let pack = "";
	beforeAll(() => {
		pack = preparedPack();
	}, 30 * 60_000);

	function rebuild(project: Project, step: string, args: ReadonlyArray<string> = []) {
		return requireBuild(step, build(project, pack, args));
	}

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

	/**
	 * Programs with one module that no edit below touches or reaches. Any edit still
	 * discovers their whole graph again: for the reason given, with a visit of every module.
	 */
	const REDISCOVERED = {
		"a CommonJS module": {
			files: { "unchanged.cjs": "exports.unchanged = 1\n" },
			main: 'import "./unchanged.cjs"\n',
			rediscoverBecause: "CommonJS inputs changed",
			moduleVisits: { importSwitch: 5, leaf: 3 },
		},
		"a worker": {
			files: { "child.mjs": "export {}\n" },
			main: `import { Worker } from "node:worker_threads"
new Worker(new URL("./child.mjs", import.meta.url))
`,
			rediscoverBecause: "module graph inputs changed",
			moduleVisits: { importSwitch: 5, leaf: 3 },
		},
	} as const;
	const mixed = Object.keys(REDISCOVERED) as Array<keyof typeof REDISCOVERED>;

	function expectRediscovered(
		trace: TraceDocument,
		beside: keyof typeof REDISCOVERED,
		program: "importSwitch" | "leaf",
	): void {
		const { rediscoverBecause, moduleVisits } = REDISCOVERED[beside];
		expect({
			rediscoverBecause: trace.details.rediscoverBecause,
			moduleVisits: trace.counters.moduleVisits,
		}).toEqual({ rediscoverBecause, moduleVisits: moduleVisits[program] });
	}

	test.each(mixed)(
		"beside %s, only the last edit of a switch reaches the consumer",
		(beside) => {
			const { files, edits } = importSwitch("initializer");
			const { main, files: added } = REDISCOVERED[beside];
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
				expectRediscovered(trace, beside, "importSwitch");
			}
		},
	);

	test.each(mixed)(
		"beside %s, an edit of a private leaf compiles only that leaf",
		(beside) => {
			const { main, files: added } = REDISCOVERED[beside];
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
			expectRediscovered(trace, beside, "leaf");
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

	test("an edit of a file that is imported as a module and as data reaches both", () => {
		const leaf = (comment: string) => `export const value = 1 // ${comment}\n`;
		const project = sourceProject({
			"leaf.js": leaf("first"),
			"main.js": `import { value } from "./leaf.js"
import text from "./leaf.js" with { type: "text" }
import bytes from "./leaf.js" with { type: "bytes" }
console.log(value, text.trim(), String.fromCharCode(...bytes).trim())
`,
		});
		const checkBuild = (step: string, comment: string) => {
			const trace = rebuild(project, step);
			const source = leaf(comment).trim();
			expect(output(project.output, []), step).toBe(`1 ${source} ${source}\n`);
			expectControlBytes(project, pack, step);
			return trace;
		};
		checkBuild("seed", "first");
		edit(project, "leaf.js", leaf("second"));
		checkBuild("an edit that leaves the module's code alone", "second");
		expect(checkBuild("restart", "second").mode).toBe("unchanged");
	});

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
			const before = newCaptureLayout(project, new Set());
			expect(before.captures).toHaveLength(1);
			const capturedC = before.captures[0]!;
			expect(before.layout.indexOf(capturedC)).toBe(1);
			const records = new Set(
				recordFiles(project.store, "module").map(({ file }) => file),
			);

			const noA = "(false ? a : 0) + c";
			edit(project, "pair.js", pair(noA, 1));
			const shrunk = rebuild(project, `${product}: remove capture`, args);
			const after = newCaptureLayout(project, records);
			expect(after.captures).toEqual([capturedC]);
			expect(after.layout).toEqual([capturedC]);
			expect(family(shrunk, g).symbol).toBe(family(seed, g).symbol);
			checkOutput("7 70 1\n");

			edit(project, "pair.js", pair(noA, 2));
			rebuild(project, `${product}: edit marker`, args);
			checkOutput("7 70 2\n");
			const shrunkRecords = new Set(
				recordFiles(project.store, "module").map(({ file }) => file),
			);
			edit(project, "pair.js", pair("a + c", 2));
			const restored = rebuild(project, `${product}: restore capture`, args);
			expect(family(restored, g).symbol).toBe(family(seed, g).symbol);
			expect(newCaptureLayout(project, shrunkRecords)).toEqual(before);
			checkOutput("9 70 2\n");
		},
	);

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
	const picking = (last: string, noise = 1) => `export function pick(record, name) {
	if (name === "from") return record.from
	if (name === "to") return record.to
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
					files: { "scale.js": copying("[a, b].join()", 2) },
					emitted: ["scale.js#scale", "scale.js#use", "use.js#area"],
				},
				{
					change: "a body that is not copied",
					files: { "scale.js": copying("[b, a].join()", 2) },
					emitted: ["scale.js#scale"],
				},
				{
					change: "a copied method",
					files: {
						"scale.js": copying("[b, a].join()", 2).replace(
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
					emitted: ["parse.cjs#<commonjs>", "use.cjs#<commonjs>/use"],
				},
				{
					change: "the function the name reaches",
					files: { "parse.cjs": exporting("s | 0", "`b${s}`", "B", 2) },
					emitted: ["parse.cjs#<commonjs>/B", "use.cjs#<commonjs>/use"],
				},
				{
					change: "the function the name left",
					files: { "parse.cjs": exporting("`a${s}`", "`b${s}`", "B", 2) },
					emitted: ["parse.cjs#<commonjs>/A"],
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
					emitted: ["token.js#<module>/<class Token>"],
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
					emitted: ["place.js#<module>/<class Place>"],
				},
				{
					change: "a string writer",
					files: { "place.js": place("`${at}`") },
					emitted: ["place.js#<module>/<class Place>", "readers.js#line"],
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
		const project = sourceProject({
			"main.js": `import { missing } from "./reader.js"
for (const s of [7, -1]) console.log(missing(s))
`,
			"pass.js": passingOn(""),
			"reader.js": `import { pass } from "./pass.js"
export function missing(s) { return pass(s).end === undefined }
`,
			"token.js": token("return { start: s | 0, end: s + 1 | 0 }"),
		});
		rebuild(project, "seed");
		expectControlBytes(project, pack, "seed");

		const [record] = recordFiles(project.store, "product");
		const { key, value: head } = decodeRecord<{
			index: {
				positions: Record<string, number>;
				readers: Record<string, Array<number>>;
			};
		}>(readFileSync(record!.file))!;
		const { positions, readers } = head.index;
		const position = positions["reader.js"]!;
		const filed = Object.entries(readers).filter(([, by]) => by.includes(position));
		expect(filed.length).toBeGreaterThan(0);
		for (const [binding, by] of filed)
			readers[binding] = by.filter((other) => other !== position);
		new Store(project.store).putRecord("product", key, head);

		edit(project, "pass.js", passingOn("if (s < 0) return { start: 0 }"));
		const stale = rebuild(project, "without the reader");
		expect(emittedFamilies(stale)).toEqual(["pass.js#pass"]);
		const control = controlBuild(project, pack);
		expect(output(control.output, [])).toBe("false\ntrue\n");
		expect(output(project.output, [])).toBe("false\nfalse\n");
		expect(readFileSync(project.output).equals(control.executable)).toBe(false);
	});
});

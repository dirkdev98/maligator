import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { SCRIPT_MODULE_PREFIX } from "../../src/compiler/graph.ts";
import { Trace } from "../../src/driver/trace.ts";
import { buildsEvalFixtures, STRESS_ENV } from "../../src/test-harness.ts";
import { buildEvalScript, evalScript, nodeScript } from "../helpers/eval-script.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";
import {
	buildEvalProject,
	evalProgram,
	prepareHostEvalPack,
	removeProjects,
	residentMemoryEnvironment,
	sourceProject,
} from "../poc/support.ts";
import type { Project } from "../poc/support.ts";

/** The report an isolate's runtime plan cache prints when it is torn down. */
interface CacheReport {
	capacity: number;
	byteLimit: number;
	warm: number;
	cold: number;
	evicted: number;
	disabled: number;
	compiles: number;
	failures: number;
	inserts: number;
	oversize: number;
	evictions: number;
	trims: number;
	entries: number;
	bytes: number;
	peakBytes: number;
	atoms: number;
}

/** Forces a collection in Maligator under MAL_HOST_GC and in Node under --expose-gc. */
const COLLECT = "const collect = globalThis.__mal_collect_garbage ?? globalThis.gc;\n";

const CASE_4 = `function make(v) {
  let x = v
  const inc = eval("() => ++x")
  return [inc, () => x]
}
const [a, read] = make(2)
const [b] = make(9)
console.log(a(), b(), a(), read())
`;

const CASE_4_SITES = `function make(v) {
  let x = v
  const inc = eval("() => ++x")
  return [inc, () => x]
}
function again(v) {
  let x = v
  const inc = eval("() => ++x")
  return [inc, () => x]
}
const made = [make(2), make(9), make(20), again(30)]
console.log(made.map(([inc]) => inc()).join(" "), made.map(([, read]) => read()).join(" "))
`;

const CASE_4_WIDER = `function make(v) {
  let x = v
  const inc = eval("() => ++x")
  return [inc, () => x]
}
function wider(v) {
  let x = v, y = 0
  const inc = eval("() => ++x")
  return [inc, () => x + y]
}
const [a] = make(2), [b] = wider(9)
console.log(a(), b())
`;

/** Case 4 at capacity 1, with code from evicted plans that outlives a collection. */
const CASE_4_EVICTED = `${COLLECT}function make(v) {
  let x = v
  const inc = eval("() => ++x")
  return [inc, () => x]
}
const [a, read] = make(2)
const [b] = make(9)
const steps = (0, eval)("(function* () { let i = 0; while (true) yield ++i })")()
const settle = (0, eval)("(async function () { await null; return 'settled' })")
const where = (0, eval)("(function where() { return new Error().stack.split('\\\\n')[1].trim().split(' ')[1] })")
steps.next()
const pending = settle()
;(0, eval)("'filler'")
collect()
console.log(a(), b(), a(), read(), steps.next().value, where(), make(5)[0]())
pending.then(console.log)
`;

const CASE_7 = `let n = 0
for (let i = 0; i < 3; i++) eval("n++")
try { eval("n++; let x; let x") } catch (e) { console.log(e.name, n) }
`;

const CASE_7_INDIRECT = `var n = 0
for (let i = 0; i < 3; i++) (0, eval)("n++")
console.log(n)
`;

const CASE_7_SPACE = `let n = 0
for (let i = 0; i < 3; i++) eval("n++")
eval("n++ ")
console.log(n)
`;

const READ_TWICE = `function read(v) { let x = v; return eval("x * 2") }
console.log(read(1), read(2))
`;

/** Code that evaluates itself until `depth` reaches 3, so each request repeats the running one. */
const NESTED = `globalThis.depth = 0
globalThis.text = "depth < 3 ? (depth++, (0, eval)(text)) : depth"
console.log((0, eval)(text))
`;

const FAILED_PRODUCERS = `const failures = []
for (let i = 0; i < 2; i++) try { (0, eval)("let q; let q") } catch (e) { failures.push(e.name) }
let exhausted
function deepest() { try { deepest() } catch { try { (0, eval)("6 * 7") } catch (e) { exhausted ??= e.name } } }
deepest()
console.log(failures.join(), exhausted, (0, eval)("6 * 7"))
`;

/** Evaluates `count` distinct sources of one shape; `assigned` stores into a caller binding by direct eval. */
const ATOMS = `const [row, count] = [process.argv[2], Number(process.argv[3])]
globalThis.holder = {}
globalThis.flag = true
function assign(source) { let target = ""; eval(source); return target }
const sources = {
	literal: (i) => \`'literal-\${i}'\`,
	typeof: (i) => \`typeof undeclared_\${i}\`,
	missing: (i) => \`holder.missing_\${i}\`,
	bracket: (i) => \`holder["bracket_\${i}"]\`,
	has: (i) => \`"has_\${i}" in holder\`,
	delete: (i) => \`delete holder["delete_\${i}"]\`,
	super: (i) => \`({ read() { return super["super_\${i}"] } }).read()\`,
	with: (i) => \`(function () { with (holder) return typeof with_\${i} })()\`,
	rest: (i) => \`(({ ["rest_\${i}"]: unused, ...rest }) => Object.keys(rest).length)(holder)\`,
	template: (i) => \`\\\`t-\${i}\\\${1}\\\`\`,
	private: (i) => \`(class { #p\${i} = 1; static has(x) { return #p\${i} in x } }).has({})\`,
	nested: (i) => \`(function () { let v\${i} = 1; return eval('v\${i} + 1') })()\`,
	conditional: (i) => \`flag ? 'yes-\${i}' : 'no-\${i}'\`,
	captured: (i) => \`(function () { let s = 'captured-\${i}'; return () => s })()()\`,
	charCode: (i) => \`'code-\${i}'.charCodeAt(0)\`,
	field: (i) => \`new (class { label = 'field-\${i}' })().label\`,
	assigned: (i) => \`target = 'assigned-\${i}'\`,
	creates: (i) => \`holder.created_\${i} = 1\`,
}
const evaluate = row === "assigned" ? assign : (source) => (0, eval)(source)
let last
for (let i = 0; i < count; i++) last = evaluate(sources[row](i))
console.log(row, String(last))
`;

/** The ATOMS rows that create no property keyed by a distinct string. */
const ATOM_FLAT_ROWS = [
	"literal",
	"typeof",
	"missing",
	"bracket",
	"has",
	"delete",
	"super",
	"with",
	"rest",
	"template",
	"private",
	"nested",
	"conditional",
	"captured",
	"charCode",
	"field",
	"assigned",
];

const SHARED_WORKERS = `import { once } from "node:events";
import { Worker } from "node:worker_threads";
const text = "(globalThis.count = (globalThis.count ?? 0) + 1)";
const results = [1, 2, 3].map(() => (0, eval)(text));
for (const _ of [1, 2]) {
	const worker = new Worker(new URL("./worker.js", import.meta.url), { workerData: text });
	results.push(...(await once(worker, "message"))[0]);
	await once(worker, "exit");
}
console.log(results.join(" "));
`;

const SHARED_WORKER = `import { parentPort, workerData } from "node:worker_threads";
parentPort.postMessage([1, 2, 3].map(() => (0, eval)(workerData)));
`;

/** Terminates the worker while it compiles, unless the first argument is `finish`. */
const TERMINATED = `import { once } from "node:events";
import { Worker } from "node:worker_threads";
const finish = process.argv[2] === "finish";
const worker = new Worker(new URL("./worker.js", import.meta.url));
worker.on("message", (message) => {
	if (message !== "compiling") console.log(message);
	else if (!finish) setTimeout(() => worker.terminate(), 30);
});
await once(worker, "exit");
console.log((0, eval)("6 * 7"));
`;

/** Compiles a source whose plan fits the cache for much longer than its parent waits. */
const TERMINATED_WORKER = `import { parentPort } from "node:worker_threads";
(0, eval)("1 + 1");
const sums = Array.from({ length: 40_000 }, (_, i) => "sum += " + i + ";");
const text = ["let sum = 0;", ...sums, "sum"].join("\\n");
parentPort.postMessage("compiling");
parentPort.postMessage((0, eval)(text));
`;

/** Keeps compiled functions live past a collection and compares the memory reported for them. */
const CODE_MEMORY = `${COLLECT}import v8 from "node:v8";
const make = () => (0, eval)("(function () { return 1 })");
make()();
collect();
const arrayBuffers = process.memoryUsage().arrayBuffers;
const bytecode = v8.getHeapCodeStatistics().bytecode_and_metadata_size;
const kept = [];
for (let i = 0; i < 200; i++) kept.push(make());
for (let i = 0; i < 20; i++) kept.push((0, eval)(\`(function () { return \${i} })\`));
let sum = 0;
for (const read of kept) sum += read();
collect();
console.log(
	process.memoryUsage().arrayBuffers - arrayBuffers,
	v8.getHeapCodeStatistics().bytecode_and_metadata_size > bytecode,
	sum,
);
`;

/** Fills a 16 MiB worker's cache, then retains as many 1 MiB buffers as the environment asks. */
const PRESSURE = `import { Worker, createWorkerUrl } from "maligator:workers";
const worker = new Worker(createWorkerUrl("./worker.mjs", import.meta.url), { maxHeapBytes: 16 * 2 ** 20 });
const reply = new Promise((resolve) => {
	worker.port.onmessage = ({ data }) => resolve(data);
});
await worker.ready;
worker.port.postMessage(Number(process.env.RETAIN));
const closed = await worker.closed;
if (closed.code === 0) console.log((await reply).join(" "));
else if (closed.error?.code === "ERR_WORKER_OUT_OF_MEMORY") console.log("heap limit");
else throw new Error("unexpected worker exit", { cause: closed.error });
`;

const PRESSURE_WORKER = `import { parentPort } from "maligator:workers";
parentPort.onmessage = ({ data }) => {
	let sum = 0;
	for (let i = 0; i < 64; i++) sum += (0, eval)(\`(\${i} + 1) * 2\`);
	const retained = [];
	for (let i = 0; i < data; i++) retained.push(new ArrayBuffer(2 ** 20));
	parentPort.postMessage([sum, retained.length, (0, eval)("6 * 7")]);
	parentPort.close();
};
`;

/**
 * Rounds of distinct sources whose closures stay live past eviction and a collection. A
 * stale word on the conservatively scanned stack can keep the closures of one round alive
 * while the next one runs, so memory settles after two rounds. The allocator returns pages
 * now and then and takes them again in the next round, so two rounds are compared with two.
 */
const LIVE_CLOSURES = `${COLLECT}function round() {
	const kept = [];
	for (let i = 0; i < 1000; i++) kept.push((0, eval)(\`() => \${i}\`));
	collect();
	let sum = 0;
	for (const read of kept) sum += read();
	return sum;
}
let sum = round();
const resident = [];
for (let i = 0; i < 4; i++) {
	collect();
	sum += round();
	collect();
	resident.push(process.memoryUsage().rss);
}
const growth = Math.min(resident[2], resident[3]) - Math.max(resident[0], resident[1]);
console.log(sum, growth < 16 * 2 ** 20, (0, eval)("6 * 7"));
`;

const REPEATED_HITS = `const text = "[1, 2, 3].length";
let sum = 0;
for (let i = 0; i < 10_000; i++) sum += (0, eval)(text);
const before = process.memoryUsage().rss;
for (let i = 0; i < 100_000; i++) sum += (0, eval)(text);
console.log(sum, process.memoryUsage().rss - before < 16 * 2 ** 20);
`;

/** Runs `target` and returns its output with the cache report of each isolate that compiled code. */
function run(
	target: Project,
	environment: NodeJS.ProcessEnv = {},
	args: ReadonlyArray<string> = [],
): {
	stdout: string;
	stderr: string;
	reports: Array<CacheReport>;
	status: number | null;
} {
	const result = spawnSync(target.output, args, {
		encoding: "utf8",
		env: { ...process.env, MAL_EVAL_PLAN_CACHE_STATS: "1", ...environment },
		timeout: 300_000,
	});
	const reports = result.stderr
		.split("\n")
		.filter((line) => line.startsWith('{"evalPlanCache":'))
		.map((line) => (JSON.parse(line) as { evalPlanCache: CacheReport }).evalPlanCache);
	return { stdout: result.stdout, stderr: result.stderr, reports, status: result.status };
}

/** Runs `target` successfully in its single compiling isolate and returns that isolate's report. */
function runOne(
	target: Project,
	environment: NodeJS.ProcessEnv = {},
	args: ReadonlyArray<string> = [],
): { stdout: string; report: CacheReport } {
	const { stdout, stderr, reports, status } = run(target, environment, args);
	expect(status, stderr).toBe(0);
	expect(reports).toHaveLength(1);
	return { stdout, report: reports[0]! };
}

afterAll(removeProjects);

describe.skipIf(!buildsEvalFixtures())("the runtime plan cache", () => {
	let pack: string;
	beforeAll(() => {
		pack = prepareHostEvalPack();
	}, 30 * 60_000);

	test.each([
		[
			"case 4 shares one plan between activations with distinct cells",
			CASE_4,
			{},
			"3 10 4 4\n",
			{ cold: 1, warm: 1, compiles: 1 },
		],
		[
			"case 4 shares the plan with a second site of a byte-equal layout",
			CASE_4_SITES,
			{},
			"3 10 21 31 3 10 21 31\n",
			{ cold: 1, warm: 3, compiles: 1 },
		],
		[
			"case 4 misses for a site with one more binding in scope",
			CASE_4_WIDER,
			{},
			"3 10\n",
			{ cold: 2, warm: 0, compiles: 2 },
		],
		[
			"case 4 runs code from evicted plans after a collection and compiles the key again",
			CASE_4_EVICTED,
			{ MAL_EVAL_PLAN_CACHE: "1", MAL_HOST_GC: "1" },
			"3 10 4 4 2 where 6\nsettled\n",
			{ cold: 5, warm: 1, evicted: 1, compiles: 6, evictions: 5, entries: 1 },
		],
		[
			"case 7 adds on every reused call and keeps no failed source",
			CASE_7,
			{},
			"SyntaxError 3\n",
			{ cold: 2, warm: 2, compiles: 2, failures: 1, inserts: 1, entries: 1 },
		],
		[
			"case 7 reuses indirect eval on a global",
			CASE_7_INDIRECT,
			{},
			"3\n",
			{ cold: 1, warm: 2, compiles: 1 },
		],
		[
			"case 7 misses for a source with a trailing space and still adds",
			CASE_7_SPACE,
			{},
			"4\n",
			{ cold: 2, warm: 2, compiles: 2 },
		],
	] as const)(
		"%s",
		async (_label, source, environment, expected, counters) => {
			const target = await evalScript(pack, source);
			const { stdout, report } = runOne(target, environment);
			expect(stdout).toBe(expected);
			expect(report).toMatchObject(counters);
			expect(nodeScript(target, ["--expose-gc"])).toBe(expected);
			expect(runOne(target, { ...environment, ...STRESS_ENV }).stdout).toBe(expected);
		},
		300_000,
	);

	test.each([
		[
			"const instead of let",
			`function read(v) { let x = v; return eval("x * 2") }
function fixed(v) { const x = v; return eval("x * 2") }
console.log(read(1), fixed(2))
`,
			{ cold: 2, warm: 0 },
		],
		[
			"the caller's strictness",
			`function read(v) { let x = v; return eval("x * 2") }
function strict(v) { "use strict"; let x = v; return eval("x * 2") }
console.log(read(1), strict(2))
`,
			{ cold: 2, warm: 0 },
		],
		[
			"a direct call instead of an indirect one",
			'globalThis.x = 21\nconsole.log((0, eval)("x * 2"), eval("x * 2"))\n',
			{ cold: 2, warm: 0 },
		],
		[
			"private names in scope",
			`class A { #p = 1; read() { return eval("1") } }
class B { #q = 1; read() { return eval("1") } }
console.log(new A().read(), new B().read())
`,
			{ cold: 2, warm: 0 },
		],
		[
			"only the arguments a repeated Function body receives",
			'console.log(Function("a", "return a * 2")(1), Function("a", "return a * 2")(2))\n',
			{ cold: 1, warm: 1 },
		],
		[
			"GeneratorFunction instead of Function",
			`const GeneratorFunction = (function* () {}).constructor
console.log(Function("a", "return a")(1), GeneratorFunction("a", "return a")(2).next().done)
`,
			{ cold: 2, warm: 0 },
		],
	] as const)(
		"changing %s alone gives the expected hit or miss",
		async (_label, source, counters) => {
			const target = await evalScript(pack, source);
			const { stdout, report } = runOne(target);
			expect(stdout).toBe(nodeScript(target));
			expect(report).toMatchObject(counters);
		},
		120_000,
	);

	test.each([
		[
			"a global Script instead of eval code",
			'import vm from "node:vm";\nconsole.log((0, eval)("6 * 7"), vm.runInThisContext("6 * 7"));\n',
			[],
			{ cold: 2, warm: 0 },
		],
		[
			"the realm",
			`const first = new ShadowRealm(), second = new ShadowRealm();
first.evaluate("globalThis.mark = 'first'");
console.log(first.evaluate("typeof mark"), second.evaluate("typeof mark"));
`,
			["--experimental-shadow-realm"],
			{ cold: 2, warm: 1 },
		],
	] as const)(
		"changing %s alone gives the expected hit or miss",
		(_label, source, nodeFlags, counters) => {
			const target = evalProgram(pack, "locked", source);
			const { stdout, report } = runOne(target);
			expect(stdout).toBe(nodeReferenceOutput([...nodeFlags, target.graph.entry]));
			expect(report).toMatchObject(counters);
		},
		120_000,
	);

	test("eval code of two modules shares a plan and imports from its own module", () => {
		const load =
			'import "./value.js";\nexport const load = () => eval("import(\'./value.js\')").then((m) => m.value);\n';
		const target = buildEvalProject(
			sourceProject({
				"main.js":
					'import { load as a } from "./a/load.js";\nimport { load as b } from "./b/load.js";\nconsole.log(await a(), await b());\n',
				"a/load.js": load,
				"b/load.js": load,
				"a/value.js": 'export const value = "a";\n',
				"b/value.js": 'export const value = "b";\n',
			}),
			pack,
			"locked",
		);
		const { stdout, report } = runOne(target);
		expect(stdout).toBe("a b\n");
		expect(report).toMatchObject({ cold: 1, warm: 1 });
	}, 120_000);

	test("flagless RegExp literals complete without compiling a plan", async () => {
		const target = await evalScript(
			pack,
			`const backslash = String.fromCharCode(92);
const pattern = "a" + backslash + String.fromCharCode(0xd800);
const source = "/" + pattern + "/";
const direct = eval(source);
const again = eval(source);
const indirect = (0, eval)(source);
direct.lastIndex = 5;
console.log(direct.source === pattern, again.source === pattern, indirect.source === pattern,
  direct !== again, direct !== indirect, again.lastIndex, indirect.lastIndex,
  Object.getPrototypeOf(indirect) === RegExp.prototype);
console.log(eval("(/a/i).flags"));
try { eval("/x" + backslash + "/"); } catch (error) { console.log(error.name); }
`,
		);
		const { stdout, report } = runOne(target);
		expect(stdout).toBe(nodeScript(target));
		expect(report.compiles).toBe(2);
		expect(runOne(target, STRESS_ENV).stdout).toBe(stdout);
	}, 120_000);

	test("a disabled cache compiles every request and changes no result", async () => {
		const target = await evalScript(pack, READ_TWICE);
		const { stdout, report } = runOne(target, { MAL_EVAL_PLAN_CACHE: "off" });
		expect(stdout).toBe("2 4\n");
		expect(report).toMatchObject({
			disabled: 2,
			cold: 0,
			warm: 0,
			compiles: 2,
			entries: 0,
		});
	}, 120_000);

	test("a binding value edit keeps the build record that a binding edit replaces", async () => {
		const target = sourceProject({ "main.js": READ_TWICE });
		await buildEvalScript(target, pack, "full");
		const edits = [
			["read(1), read(2)", "read(3), read(4)", "6 8\n", "reused-record"],
			["let x = v;", "let x = v, y;", "6 8\n", "emitted"],
		] as const;
		for (const [from, to, expected, action] of edits) {
			writeFileSync(
				target.graph.entry,
				readFileSync(target.graph.entry, "utf8").replace(from, to),
			);
			const trace = new Trace();
			await buildEvalScript(target, pack, "full", trace);
			const family = trace.families.find(
				({ id }) => id === `${SCRIPT_MODULE_PREFIX}main.js#read`,
			);
			expect(family?.action, `${from} -> ${to}`).toBe(action);
			const { stdout, report } = runOne(target);
			expect(stdout).toBe(expected);
			expect(report).toMatchObject({ cold: 1, warm: 1 });
		}
	}, 300_000);

	test("a request made by the code of the same key hits instead of waiting", async () => {
		const target = await evalScript(pack, NESTED);
		const { stdout, report } = runOne(target);
		expect(stdout).toBe("3\n");
		expect(report).toMatchObject({ cold: 1, warm: 3, compiles: 1 });
	}, 120_000);

	test("failed compilations publish no entry and the key compiles later", async () => {
		const target = await evalScript(pack, FAILED_PRODUCERS);
		const { stdout, report } = runOne(target);
		expect(stdout).toBe("SyntaxError,SyntaxError RangeError 42\n");
		expect(report.inserts).toBe(1);
		expect(report.entries).toBe(1);
		expect(report.failures).toBe(report.compiles - 1);
	}, 120_000);

	test("a worker terminated while compiling keeps no entry for that source", () => {
		const target = buildEvalProject(
			sourceProject({ "main.js": TERMINATED, "worker.js": TERMINATED_WORKER }),
			pack,
			"locked",
		);
		const finished = run(target, {}, ["finish"]);
		expect(finished.stdout).toBe(nodeReferenceOutput([target.graph.entry, "finish"]));
		expect(finished.reports).toContainEqual(
			expect.objectContaining({ compiles: 2, failures: 0, inserts: 2, entries: 2 }),
		);
		const { stdout, stderr, reports, status } = run(target);
		expect(status, stderr).toBe(0);
		expect(stdout).toBe("42\n");
		expect(reports).toContainEqual(
			expect.objectContaining({ compiles: 2, failures: 1, inserts: 1, entries: 1 }),
		);
	}, 120_000);

	test("workers keep their own caches", () => {
		const target = buildEvalProject(
			sourceProject({ "main.js": SHARED_WORKERS, "worker.js": SHARED_WORKER }),
			pack,
			"locked",
		);
		const { stdout, stderr, reports, status } = run(target);
		expect(status, stderr).toBe(0);
		expect(stdout).toBe("1 2 3 1 2 3 1 2 3\n");
		expect(reports).toHaveLength(3);
		for (const report of reports)
			expect(report).toMatchObject({ cold: 1, warm: 2, compiles: 1 });
	}, 120_000);

	test("a worker under its heap limit trims the cache to fit what fits without it", () => {
		const target = buildEvalProject(
			sourceProject({ "main.js": PRESSURE, "worker.mjs": PRESSURE_WORKER }),
			pack,
			"locked",
		);
		let fits = 0;
		while (fits < 32) {
			const probe = run(target, { MAL_EVAL_PLAN_CACHE: "off", RETAIN: String(fits + 1) });
			expect(probe.status, probe.stderr).toBe(0);
			if (probe.stdout === "heap limit\n") break;
			expect(probe.stdout).toBe(`4160 ${fits + 1} 42\n`);
			fits++;
		}
		expect(fits).toBeGreaterThan(0);
		expect(fits).toBeLessThan(32);
		const { stdout, report } = runOne(target, { RETAIN: String(fits) });
		expect(stdout).toBe(`4160 ${fits} 42\n`);
		expect(report.trims).toBeGreaterThan(0);
		expect(report.peakBytes).toBeLessThanOrEqual(report.byteLimit);
	}, 300_000);

	test("closures outlive the eviction of their plans and memory returns between rounds", () => {
		const target = evalProgram(pack, "locked", LIVE_CLOSURES);
		const { stdout, report } = runOne(target, {
			...residentMemoryEnvironment(),
			MAL_HOST_GC: "1",
		});
		expect(stdout).toBe("2497500 true 42\n");
		expect(report.evictions).toBeGreaterThan(0);
		expect(report.entries).toBeLessThanOrEqual(report.capacity);
		expect(report.peakBytes).toBeLessThanOrEqual(report.byteLimit);
	}, 300_000);

	test("repeated hits retain nothing past their registrations", () => {
		const target = evalProgram(pack, "locked", REPEATED_HITS);
		const { stdout, report } = runOne(target, residentMemoryEnvironment());
		expect(stdout).toBe("330000 true\n");
		expect(report).toMatchObject({ cold: 1, warm: 109_999, compiles: 1 });
	}, 300_000);

	test("live runtime-compiled code counts as heap, not as ArrayBuffer memory", () => {
		const target = evalProgram(pack, "locked", CODE_MEMORY);
		const { stdout } = runOne(target, { MAL_HOST_GC: "1" });
		expect(stdout).toBe("0 true 390\n");
	}, 120_000);

	test("a live computed read sees a property added after eviction and collection", () => {
		const target = evalProgram(
			pack,
			"locked",
			`${COLLECT}
const read = (0, eval)('(target) => target["late_eval_property"]');
const target = {};
console.log(read(target));
(0, eval)("0");
collect();
collect();
console.log(read(target), read(target));
const key = ["late", "eval", "property"].join("_");
const prototype = {};
Object.defineProperty(prototype, key, { get() { return this.value; } });
Object.setPrototypeOf(target, prototype);
target.value = 42;
console.log(read(target), read(target));
`,
			true,
		);
		const { stdout } = runOne(target, {
			...STRESS_ENV,
			MAL_HOST_GC: "1",
			MAL_EVAL_PLAN_CACHE: "1",
		});
		expect(stdout).toBe("undefined\nundefined undefined\n42 42\n");
	}, 120_000);

	describe("atoms", () => {
		let target: Project;
		beforeAll(() => {
			target = evalProgram(pack, "locked", ATOMS);
		}, 120_000);

		const atoms = (row: string, count: number) =>
			runOne(target, {}, [row, String(count)]).report.atoms;

		test.each(ATOM_FLAT_ROWS)(
			"distinct %s sources leave the atom count flat",
			(row) => {
				expect(atoms(row, 1000)).toBe(atoms(row, 200));
			},
			300_000,
		);

		test("sources that create properties add one atom each", () => {
			expect(atoms("creates", 1000) - atoms("creates", 200)).toBe(800);
		}, 300_000);

		test.each([...ATOM_FLAT_ROWS, "creates"])(
			"%s string constants survive collections at every allocation",
			(row) => {
				const args = [row, "20"];
				expect(runOne(target, STRESS_ENV, args).stdout).toBe(
					nodeReferenceOutput([target.graph.entry, ...args]),
				);
			},
			300_000,
		);
	});
});

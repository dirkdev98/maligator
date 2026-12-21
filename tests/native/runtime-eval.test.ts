import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { build as buildApplication } from "../../src/driver/build.ts";
import type { PrimordialPolicy } from "../../src/driver/pack.ts";
import {
	build,
	hostTarget,
	prepareHostPack,
	removeProjects,
	scratchRoot,
	sourceProject,
} from "../poc/support.ts";
import type { Project } from "../poc/support.ts";

const sanitizer = process.env.MAL_UBSAN === "1" ? "ubsan" : "none";

/** Case 1 of runtime eval, with its text arriving as data after launch. */
const CASE_1 = `const run = (0, eval);
const [, , head, tail] = process.argv;
console.log(run(head + tail), run("var __empty") === undefined);
const o = { toString() { throw 1 } };
console.log(run(o) === o);
`;
const CASE_1_ARGS = ["1; if (true) ", "{ 6 * 7 }"];

/** Case 2: aliases, property, comma and optional calls of eval are indirect. */
const DIRECT = `globalThis.__mg = 8;
function choose() {
	let __mg = 1;
	const other = eval;
	console.log({ eval }.eval("__mg"), (0, eval)("__mg"));
	return [eval("++__mg"), __mg, other("__mg"), eval?.("__mg")];
}
console.log(JSON.stringify(choose()));
delete globalThis.__mg;
`;

/** Case 3, run under the Script goal: the saved callee decides direct eval. */
const RUNTIME_IDENTITY = `function invoke(eval) {
	let x = 5;
	return eval("x");
}
console.log(
	invoke(globalThis.eval),
	invoke((s) => "ordinary-" + s),
);
function replacedDuringArguments(eval) {
	var x = 2;
	const getter = {
		get source() {
			eval = (s) => "replacement-" + s;
			return "var x = 7; x";
		},
	};
	return [eval(...[getter.source]), x, eval("x")];
}
console.log(JSON.stringify(replacedDuringArguments(globalThis.eval)));
`;

/** Case 4: eval closures share the caller's cells after its activation returns. */
const ESCAPING = `function make(v) {
	let x = v;
	const inc = eval("() => ++x");
	return [inc, () => x];
}
const [a, read] = make(2);
const [b] = make(9);
console.log(a(), b(), a(), read());
`;

const SEMANTICS = `const run = (0, eval);
const show = (label, compute) => {
	try {
		console.log(label, JSON.stringify(compute()));
	} catch (error) {
		console.log(label, "threw", error.constructor.name);
	}
};
const position = (text) => /:(\\d+:\\d+)\\)?$/.exec(run(text).stack.split("\\n")[1])[1];
show("loop", () => run("var i = 0; while (i < 3) { i++; i * 10 }"));
show("empty if", () => run("5; if (false) 6;"));
show("finally", () => run("try { 4 } finally { 5 }"));
show("break", () => run("a: { 2; break a; }"));
show("var", () => {
	run("var evalVar = 7");
	return [globalThis.evalVar, delete globalThis.evalVar, typeof evalVar];
});
show("function", () => {
	run("function evalFunction() { return 9 }");
	return [evalFunction(), delete globalThis.evalFunction];
});
show("lexical", () => [run("let evalLet = 2; evalLet * 21"), typeof globalThis.evalLet]);
show("closure", () => run("let k = 4; () => k + 1")());
show("class", () => run("class Probe { m() { return 3 } } new Probe().m()"));
show("this", () => run("this") === globalThis);
show("later global", () => {
	globalThis.later = 11;
	return run("later + 1");
});
show("nested", () => run("(0, eval)('3 * 3')"));
show("wrapper", () => {
	const text = new String("6 * 7");
	return [run(text) === text, run(7)];
});
show("throw", () => run("throw new TypeError('boom')"));
show("typescript", () => run("let n: number = 1"));
show("import", () => run("import x from 'y'"));
show("after BMP", () => position("'é', new Error('x')"));
show("after surrogate pair", () => position("'😀', new Error('x')"));
show("later line", () => position("'é';\\n 'ü', new Error('x')"));
`;

/** The indirect eval half of tests/local/eval-replaced-globals.mjs. */
const REPLACED_GLOBALS = `const realm = globalThis;
const indirectEval = eval;
const names = ["Number", "Object", "Array", "String", "Map", "Set", "Math", "Reflect", "globalThis"];
const originals = names.map((name) => realm[name]);
let result;
try {
	for (const name of names) realm[name] = null;
	result = indirectEval("[1 + 2, Number, Object, Array, String, Map, Set, Math, Reflect, globalThis]");
} finally {
	for (let index = 0; index < names.length; index++) realm[names[index]] = originals[index];
}
console.log(result[0], result.length, result.slice(1).every((value) => value === null));
let reads = 0;
Object.defineProperty(realm, "Number", {
	configurable: true,
	get() {
		reads++;
		return 17;
	},
});
let rejected;
try {
	indirectEval("Number +");
} catch (error) {
	rejected = error instanceof SyntaxError;
}
const afterCompile = reads;
const value = indirectEval("Number + 1");
const afterRun = reads;
Object.defineProperty(realm, "Number", { configurable: true, writable: true, value: originals[0] });
console.log(rejected, afterCompile, value, afterRun);
`;

afterAll(removeProjects);

/** Builds `source` as an eval-enabled executable against a pack with the runtime compiler. */
function evalProgram(
	pack: string,
	primordials: PrimordialPolicy,
	source: string,
	preciseRoots = false,
): Project {
	const target = sourceProject({ "main.js": source });
	const config = path.join(target.root, "eval.config.mjs");
	writeFileSync(config, "export default { engine: { eval: true } };\n");
	const result = build(target, pack, [
		"--config",
		config,
		"--realms",
		...(preciseRoots ? ["--precise-roots"] : []),
		...(primordials === "mutable" ? ["--primordials", "mutable"] : []),
		"--workers",
		"0",
	]);
	expect(result.status, result.stderr).toBe(0);
	return target;
}

/**
 * Runs `target` with no `PATH` and an empty temporary directory, so a compiler
 * process or a source file written for one would fail or remain visible.
 */
function runIsolated(target: Project, args: ReadonlyArray<string> = [], stress = false) {
	const temporary = path.join(scratchRoot(), "tmp");
	mkdirSync(temporary);
	const result = spawnSync(target.output, args, {
		encoding: "utf8",
		env: {
			...process.env,
			PATH: "",
			TMPDIR: temporary,
			...(stress ? { MAL_GC_STRESS: "1", MAL_GC_VERIFY: "1" } : {}),
		},
	});
	return { ...result, temporaryFiles: readdirSync(temporary) };
}

function node(target: Project, args: ReadonlyArray<string> = []): string {
	return spawnSync(process.execPath, [target.graph.entry, ...args], { encoding: "utf8" })
		.stdout;
}

describe.skipIf(hostTarget !== "aarch64-apple-darwin")(
	"eval through the runtime compiler component",
	() => {
		const packs = {} as Record<PrimordialPolicy, string>;
		beforeAll(() => {
			for (const primordials of ["locked", "mutable"] as const)
				packs[primordials] = prepareHostPack({
					sanitizer,
					primordials,
					realmsEnabled: true,
					runtimeCompiler: true,
				}).packJson;
		}, 30 * 60_000);

		test("case 1 compiles text it builds after launch, in process and without temporary sources", () => {
			const target = evalProgram(packs.locked, "locked", CASE_1);
			const run = runIsolated(target, CASE_1_ARGS);
			expect(run.status, run.stderr).toBe(0);
			expect(run.stdout).toBe("42 true\ntrue\n");
			expect(run.stdout).toBe(node(target, CASE_1_ARGS));
			expect(run.temporaryFiles).toEqual([]);
		}, 120_000);

		test("the compiler and the code it emits survive a collection at every allocation", () => {
			const target = evalProgram(packs.locked, "locked", CASE_1);
			const run = runIsolated(target, CASE_1_ARGS, true);
			expect(run.status, run.stderr).toBe(0);
			expect(run.stdout).toBe("42 true\ntrue\n");
		}, 600_000);

		test("only an identifier reference to eval uses the caller's bindings", () => {
			const target = evalProgram(packs.locked, "locked", DIRECT);
			const run = runIsolated(target);
			expect(run.status, run.stderr).toBe(0);
			expect(run.stdout).toBe("8 8\n[2,2,8,8]\n");
			expect(run.stdout).toBe(node(target));
		}, 120_000);

		test("the saved eval callee controls dispatch even when an argument replaces it", async () => {
			const target = sourceProject({ "main.js": RUNTIME_IDENTITY });
			const config = path.join(target.root, "eval.config.mjs");
			writeFileSync(config, "export default { engine: { eval: true } };\n");
			await buildApplication({
				entry: target.graph.entry,
				output: target.output,
				store: target.store,
				pack: packs.locked,
				config,
				realms: true,
				scriptGoals: { [realpathSync(target.graph.entry)]: "sloppy" },
				persistence: "off",
				schedule: { helpers: 0, coordinatorCompiles: true, spawn: "eager" },
			});
			const run = runIsolated(target);
			expect(run.status, run.stderr).toBe(0);
			expect(run.stdout).toBe('5 ordinary-x\n[7,7,"replacement-x"]\n');
			const reference = spawnSync(
				process.execPath,
				[
					"--input-type=commonjs",
					"-e",
					'require("node:vm").runInThisContext(require("node:fs").readFileSync(process.argv[1], "utf8"))',
					target.graph.entry,
				],
				{ encoding: "utf8" },
			);
			expect(reference.status, reference.stderr).toBe(0);
			expect(run.stdout).toBe(reference.stdout);
		}, 120_000);

		test.each([{ precise: false }, { precise: true }])(
			"escaping eval closures retain distinct cells across collection (precise roots = $precise)",
			({ precise }) => {
				const target = evalProgram(packs.locked, "locked", ESCAPING, precise);
				const run = runIsolated(target, [], true);
				expect(run.status, run.stderr).toBe(0);
				expect(run.stdout).toBe("3 10 4 4\n");
				expect(run.stdout).toBe(node(target));
			},
			600_000,
		);

		test("eval code completes, declares, throws and locates like Node's indirect eval", () => {
			const target = evalProgram(packs.locked, "locked", SEMANTICS);
			const run = runIsolated(target);
			expect(run.status, run.stderr).toBe(0);
			expect(run.stdout).toBe(node(target));
		}, 120_000);

		test("eval code reads replaced globals, and a global getter runs only while it executes", () => {
			const target = evalProgram(packs.mutable, "mutable", REPLACED_GLOBALS);
			const run = runIsolated(target);
			expect(run.status, run.stderr).toBe(0);
			expect(run.stdout).toBe("3 10 true\ntrue 0 18 1\n");
			expect(run.stdout).toBe(node(target));
		}, 120_000);
	},
);

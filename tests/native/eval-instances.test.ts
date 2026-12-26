import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	buildsEvalFixtures,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";
import {
	buildEvalProject,
	evalProgram,
	prepareHostEvalPack,
	removeProjects,
	residentMemoryEnvironment,
	scratchRoot,
	sourceProject,
} from "../poc/support.ts";
import type { Project } from "../poc/support.ts";

/** Runs a Script with Node's `vm` contexts as the realms of the Test262 host's `$262`. */
const NODE_262 = `const vm = require("node:vm");
globalThis.$262 = { createRealm: () => ({ global: vm.runInNewContext("globalThis") }) };
vm.runInThisContext(require("node:fs").readFileSync(process.argv[1], "utf8"));
`;

/** Runs `cases` in order and prints a line of JSON for each, named by its key. */
const PRINT_CASES = `(async () => {
	for (const [name, run] of Object.entries(cases)) console.log(name + "\\t" + JSON.stringify(await run()));
})();
`;

/** Realms `a` and `b` beside the main one, and `errorOf`, which names a thrown error's realm. */
const REALM_PRELUDE = `var who = "main";
const [a, b] = ["a", "b"].map((name) => {
	const { global } = $262.createRealm();
	global.who = name;
	return global;
});
const realms = { main: globalThis, a, b };
function errorOf(run) {
	try { return run(); } catch (error) {
		for (const [name, realm] of Object.entries(realms))
			for (const kind of ["TypeError", "SyntaxError", "ReferenceError", "RangeError"])
				if (Object.getPrototypeOf(error) === realm[kind].prototype) return name + "." + kind;
		return String(error);
	}
}
`;

const REALMS = `${REALM_PRELUDE}const eachRealm = (inspect) => Object.values(realms).map(inspect);
const constructorsOf = (realm) => [
	realm.Function,
	realm.eval("(function* () {}).constructor"),
	realm.eval("(async function () {}).constructor"),
	realm.eval("(async function* () {}).constructor"),
];

const cases = {
	"indirect eval runs in the realm of the called eval": () =>
		eachRealm((realm) => [(0, realm.eval)("who"), realm.eval("this") === realm]),
	"each Function constructor compiles in its own realm": () =>
		Promise.all(eachRealm(async (realm) => {
			const [plain, generator, async, asyncGenerator] = constructorsOf(realm).map((C) => C("return who"));
			return [plain(), generator().next().value, await async(), (await asyncGenerator().next()).value];
		})),
	"results take their prototypes from the realm that compiled them": () =>
		eachRealm((realm) => [
			Object.getPrototypeOf(realm.eval("({})")) === realm.Object.prototype,
			Object.getPrototypeOf(realm.eval("[]")) === realm.Array.prototype,
			realm.eval("(async () => {})()") instanceof realm.Promise,
			...constructorsOf(realm).map((C) => Object.getPrototypeOf(C("")) === C.prototype),
		]),
	"compile and execution errors belong to the realm that threw them": () =>
		eachRealm((realm) => [
			...["(", "let q; let q", "null.x", "missing", "new Array(-1)"].map((text) => errorOf(() => realm.eval(text))),
			...constructorsOf(realm).map((C) => errorOf(() => C("("))),
			...constructorsOf(realm).map((C) => errorOf(() => C({ toString: () => null.x }))),
		]),
	"a class called without new refuses in its own realm": () =>
		[a.eval("(class Named {})"), b.eval("(class {})")].map((C) => [
			errorOf(() => C()), errorOf(() => C(...[])), errorOf(() => ({ C }).C()), errorOf(() => [1].map(C)),
		]),
	"a foreign eval stored as eval reaches its own global scope only": () => {
		function evaluate(eval) {
			let local = "local";
			eval("var declared = who + '!'");
			return [eval("typeof local + ':' + who"), typeof declared, local];
		}
		return [evaluate(a.eval), evaluate(b.eval), a.declared, b.declared, typeof globalThis.declared];
	},
	"new.target of another realm chooses the prototype and not the scope": () => {
		const crossed = Reflect.construct(a.Function, ["return who"], b.Function);
		const fallback = Reflect.construct(a.Function, ["return who"], b.eval("(function () {}).bind()"));
		return [
			crossed(), Object.getPrototypeOf(crossed) === b.Function.prototype,
			Object.getPrototypeOf(crossed.prototype) === a.Object.prototype,
			fallback(), Object.getPrototypeOf(fallback) === b.Function.prototype,
		];
	},
	"callbacks between realms each run in their own": () => [
		a.eval("(f) => [1, 2].map((x) => f(x, who))")((x, caller) => [x, caller, who]),
		[1, 2].map(b.eval("(value) => who + value")),
		[3, 1, 2].sort(a.Function("x", "y", "return who === 'a' ? x - y : 0")),
		a.Array.from([1, 2], b.Function("value", "return this.who + value")),
	],
	"an exception that leaves another realm through builtin frames restores the caller's realm": () => [
		errorOf(() => [1].map(a.eval("(value) => [value].forEach(() => { null.x })"))),
		errorOf(() => b.Function("run", "try { return [0].map(run) } finally { this.finished = who }")(() => a.eval("null.x"))),
		b.finished, who, Object.getPrototypeOf([]) === Array.prototype,
	],
	"closures of every realm follow their own global through writes and deletes": () => {
		const readers = eachRealm((realm) => realm.eval("() => who"));
		const writers = eachRealm((realm) => realm.eval("(value) => { who = value; }"));
		const seen = [];
		for (let round = 0; round < 3; round++) {
			writers.forEach((write, index) => write(["main", "a", "b"][index] + round));
			seen.push(readers.map((read) => read()));
		}
		delete a.who;
		seen.push(readers.map((read) => errorOf(read)));
		for (const [name, realm] of Object.entries(realms)) realm.who = name;
		return [...seen, readers.map((read) => read())];
	},
	"a source conversion may compile in other realms": () => {
		const text = (label) => ({
			toString: () => "return who + " + JSON.stringify(label + a.eval("who") + b.Function("return who")() + eval("who")),
		});
		return [b.Function(text(1))(), a.Function(text(2))(), Function(text(3))()];
	},
	"suspended functions resume in their own realm": async () => {
		const generator = a.eval("(function* () { while (true) yield who; })")();
		const settle = b.eval("(async (value) => { try { await value } catch { return who } })");
		return [generator.next().value, generator.next().value, await settle(Promise.reject(1)), who];
	},
};
${PRINT_CASES}`;

/** Derived constructors from the runtime compiler, from compiled code, and from another realm. */
const DERIVED_RESULTS = `${REALM_PRELUDE}class ReturnsPrimitive extends Object { constructor() { super(); return 1; } }
class SkipsSuper extends Object { constructor() {} }
class CatchesOwnResult extends Object { constructor() { super(); try { return 0; } catch { return; } } }
const derived = "[class extends Object { constructor() { return null; } }, " +
	"class extends Object { constructor() {} }, class extends Object { constructor() { this.x = 1; } }]";
const constructIn = (realm) => realm.eval("(C) => new C()");
const foreign = a.eval(derived);
const cases = {
	"constructors of another realm fail in the realm that runs new": () =>
		foreign.map((C) => errorOf(() => new C())),
	"runtime and compiled constructors fail in the realm of the code that constructs them": () => [
		...foreign.map((C) => errorOf(() => constructIn(b)(C))),
		...eval(derived).map((C) => errorOf(() => constructIn(a)(C))),
		...[ReturnsPrimitive, SkipsSuper].map((C) => errorOf(() => constructIn(b)(C))),
	],
	"super() and Reflect.construct construct from their caller's realm": () => [
		errorOf(() => new (class extends foreign[0] {})()),
		errorOf(() => Reflect.construct(foreign[1], [])),
		errorOf(() => new (a.eval("(class extends Object { constructor(base) { return new base(); } })"))(SkipsSuper)),
	],
	"the constructor's own catch cannot intercept the check of its result": () => [
		errorOf(() => new CatchesOwnResult()),
		errorOf(() => constructIn(a)(CatchesOwnResult)),
	],
};
${PRINT_CASES}`;

/**
 * [[Construct]] checks a derived constructor's result once the caller's context runs
 * again (steps 10.c and 12), so a non-object result and a `this` that super() never
 * bound fail in the constructing realm, while reading `this` before super() fails in
 * the constructor's own. Node allocates step 12's ReferenceError in the constructor's
 * realm, so these follow the specification, as Test262's
 * derived-this-uninitialized-realm.js does.
 */
const DERIVED_ERRORS: Record<string, ReadonlyArray<string>> = {
	"constructors of another realm fail in the realm that runs new": [
		"main.TypeError",
		"main.ReferenceError",
		"a.ReferenceError",
	],
	"runtime and compiled constructors fail in the realm of the code that constructs them":
		[
			"b.TypeError",
			"b.ReferenceError",
			"a.ReferenceError",
			"a.TypeError",
			"a.ReferenceError",
			"main.ReferenceError",
			"b.TypeError",
			"b.ReferenceError",
		],
	"super() and Reflect.construct construct from their caller's realm": [
		"main.TypeError",
		"main.ReferenceError",
		"a.ReferenceError",
	],
	"the constructor's own catch cannot intercept the check of its result": [
		"main.TypeError",
		"a.TypeError",
	],
};

const SHADOW_REALMS = `globalThis.who = "main";
const realm = new ShadowRealm();
const other = new ShadowRealm();
const errorOf = (run) => {
	try { return typeof run(); } catch (error) { return [error.name, error.constructor === globalThis[error.name]]; }
};
const cases = {
	"code evaluated in a ShadowRealm sees only that realm's global": () => [
		realm.evaluate("typeof who"), realm.evaluate("globalThis.who = 'shadow'; (0, eval)('who')"),
		realm.evaluate("Function('return who')()"),
		realm.evaluate("(function* () {}).constructor('return who')().next().value"),
		other.evaluate("typeof who"), who,
	],
	"a ShadowRealm's eval and Function leave as callable wrappers of its boundary": () => {
		const shadowEval = realm.evaluate("eval"), shadowFunction = realm.evaluate("Function");
		function local(eval) { let secret = 1; return eval("typeof secret + ':' + typeof Object"); }
		return [
			local(shadowEval), shadowFunction("return 1 + 1")(),
			...["({})", "(", "null.x"].map((text) => errorOf(() => shadowEval(text))),
			errorOf(() => shadowFunction("return {}")()), errorOf(() => new shadowFunction("return 1")),
		];
	},
};
${PRINT_CASES}`;

/** Evaluates messages with indirect eval, or a program of `functions` functions after announcing it. */
const WORKER = `import { parentPort, workerData } from "node:worker_threads";
globalThis.who = workerData;
parentPort.on("message", ({ text, functions }) => {
	if (functions !== undefined) {
		text = Array.from({ length: functions }, (_, i) =>
			"function f" + i + "(a, b) { return a > b ? a * " + i + " : [a, b].map((x) => x + " + i + "); }").join("\\n");
		parentPort.postMessage("compiling");
	}
	try { parentPort.postMessage((0, eval)(text)); } catch (error) { parentPort.postMessage(error.name); }
});
`;

const WORKER_CLIENT = `import { once } from "node:events";
import { Worker } from "node:worker_threads";
function start(name) {
	const worker = new Worker(new URL("./worker.js", import.meta.url), { workerData: name });
	return {
		worker,
		async ask(message) {
			worker.postMessage(message);
			return (await once(worker, "message"))[0];
		},
	};
}
`;

const SHARED_SOURCE = `${WORKER_CLIENT}globalThis.who = "main";
const text = "(function () { globalThis.count = (globalThis.count ?? 0) + 1; return who + count; })()";
const first = start("first"), second = start("second");
const seen = [];
for (let round = 0; round < 3; round++)
	seen.push((0, eval)(text), await first.ask({ text }), await second.ask({ text }));
seen.push(await first.ask({ text: "missing" }), await second.ask({ text }), (0, eval)(text));
console.log(seen.join(" "));
await Promise.all([first.worker.terminate(), second.worker.terminate()]);
`;

const TERMINATED_COMPILE = `${WORKER_CLIENT}const kept = start("kept"), stopped = start("stopped");
const read = "() => who + 1";
await Promise.all([kept.ask({ text: "who" }), stopped.ask({ text: "who" })]);
console.log(await stopped.ask({ functions: 20_000 }));
let finished = false;
stopped.worker.on("message", () => { finished = true; });
await new Promise((resolve) => setTimeout(resolve, 30));
const busy = kept.ask({ text: "let sum = 0; for (let i = 0; i < 100; i++) sum += (0, eval)('(x) => x + ' + i)(1); sum" });
const exitCode = await stopped.worker.terminate();
console.log(exitCode, finished, await busy, await kept.ask({ text: "(" + read + ")()" }), (0, eval)("6 * 7"));
const later = start("later");
console.log(await later.ask({ text: "(" + read + ")()" }));
await Promise.all([kept.worker.terminate(), later.worker.terminate()]);
`;

const SHADOWED_GLOBAL = `import vm from "node:vm";
globalThis.shade = "object";
const read = () => shade;
const accessors = (0, eval)("[() => shade, (value) => { shade = value; }]");
const seen = () => [read(), accessors[0](), globalThis.shade].join();
console.log(seen(), seen());
vm.runInThisContext("let shade = { toString: () => 'lexical' };");
console.log(seen());
accessors[1]({ toString: () => "written" });
for (let i = 0; i < 20; i++) (0, eval)("[" + i + "]");
console.log(seen());
`;

const RELEASED_PROTOTYPES = `let sum = 0;
for (let i = 0; i < 100; i++) {
	const dynamic = (0, eval)("(function () { return " + i + "; })");
	Object.setPrototypeOf({}, dynamic);
	sum += dynamic();
}
console.log(sum);
`;

const SUSPENDED_CODE = `let open;
const gate = new Promise((resolve) => { open = resolve; });
const waiting = (0, eval)("(async (gate, name) => { const held = { name }; const read = () => held.name; await gate; return [held.name, read(), this === undefined]; })")(gate, "async");
const steps = (0, eval)("(function* (name) { const held = [name]; held.push(yield held[0]); return held.join(); })")("generator");
const first = steps.next().value;
let sum = 0;
for (let i = 0; i < 40; i++) sum += (0, eval)("(() => { const values = [" + i + "]; return values.map((x) => x)[0]; })")();
open();
waiting.then((result) => console.log(sum, first, steps.next("resumed").value, result.join()));
`;

const EXHAUSTED_STACK = `const errors = [];
function deepest(attempt) {
	try { deepest(attempt); } catch {
		try { attempt(); } catch (error) { errors.push(error instanceof RangeError); }
	}
}
deepest(() => (0, eval)("1"));
deepest(() => Function("return 1"));
console.log(errors.join(), (0, eval)("6 * 7"), Function("return 8")());
`;

const FAILED_STARTS = `let sink;
function deepest() {
	try { deepest(); } catch { try { (0, eval)("1"); } catch {} }
}
function fail(count) {
	for (let i = 0; i < count; i++) {
		deepest();
		for (let k = 0; k < 60_000; k++) sink = { k, list: [k] };
	}
}
fail(20);
const before = process.memoryUsage().rss;
fail(150);
console.log(process.memoryUsage().rss - before < 32 * 1024 * 1024, (0, eval)("6 * 7"));
`;

const ALLOCATING_EVAL = `const before = process.memoryUsage().rss;
eval("for (let i = 0; i < 4e6; i++) ({ i, list: [i] })");
console.log(process.memoryUsage().rss - before < 256 * 1024 * 1024);
`;

/** Tears the program's isolates down at exit, with every freed block overwritten. */
const POISON_AT_EXIT = { MAL_GC_AT_EXIT: "1", MallocScribble: "1" };

const caseNames = (source: string) =>
	[...source.matchAll(/^\t"(.*)": (?:async )?\(\) =>/gm)].map((match) => match[1]!);

const caseLine = (output: string, name: string) =>
	output.split("\n").find((line) => line.startsWith(`${name}\t`));

function run(target: Project, environment: NodeJS.ProcessEnv = {}): string {
	const result = spawnSync(target.output, [], {
		encoding: "utf8",
		env: { ...process.env, ...environment },
		timeout: 60_000,
	});
	expect(result.status, `${result.signal} ${result.stderr}`).toBe(0);
	return result.stdout;
}

/**
 * The output of a Test262-host Script built from one program image as a compiled and
 * a portable binary, each also run under GC stress.
 */
function realmOutputs(fixture: string, name: string): Array<readonly [string, string]> {
	const { compiled, interpreted } = buildBackendPairFromOneProgramImage({
		fixture,
		name,
		entryGoal: "script",
		entryStrict: false,
		mainFile: "runtime/test262_main.c",
		outDir: path.dirname(fixture),
		config: resolveBuildConfig({
			engine: { primordials: "locked", eval: true, realms: true },
		}),
	});
	const outputs: Array<readonly [string, string]> = [];
	for (const [label, binary] of [
		["compiled", compiled],
		["portable", interpreted],
	] as const) {
		const env = { MAL_TEST262: "1" };
		outputs.push([label, runToStdout(binary, { env })]);
		outputs.push([
			`${label} under GC stress`,
			runToStdout(binary, { env: { ...env, ...STRESS_ENV }, timeoutMs: 60_000 }),
		]);
	}
	return outputs;
}

afterAll(removeProjects);

describe.skipIf(!buildsEvalFixtures())("instances of runtime code", () => {
	describe("realms", () => {
		let expected: string;
		const outputs: Array<readonly [string, string]> = [];
		beforeAll(() => {
			const fixture = path.join(scratchRoot(), "realms.js");
			writeFileSync(fixture, REALMS);
			expected = nodeReferenceOutput(["-e", NODE_262, fixture]);
			expect(
				expected
					.trimEnd()
					.split("\n")
					.map((line) => line.split("\t", 1)[0]),
			).toEqual(caseNames(REALMS));
			outputs.push(...realmOutputs(fixture, "eval-realms"));
		}, 600_000);

		test.each(caseNames(REALMS))("%s", (name) => {
			const line = caseLine(expected, name);
			expect(line).toBeDefined();
			for (const [label, output] of outputs)
				expect(caseLine(output, name), label).toBe(line);
		});
	});

	describe("derived constructor results across realms", () => {
		const outputs: Array<readonly [string, string]> = [];
		beforeAll(() => {
			const fixture = path.join(scratchRoot(), "derived.js");
			writeFileSync(fixture, DERIVED_RESULTS);
			outputs.push(...realmOutputs(fixture, "eval-derived-realms"));
			for (const [label, output] of outputs)
				expect(
					output
						.trimEnd()
						.split("\n")
						.map((line) => line.split("\t", 1)[0])
						.sort(),
					label,
				).toEqual(Object.keys(DERIVED_ERRORS).sort());
		}, 600_000);

		test.each(Object.entries(DERIVED_ERRORS))("%s", (name, errors) => {
			for (const [label, output] of outputs)
				expect(caseLine(output, name), label).toBe(`${name}\t${JSON.stringify(errors)}`);
		});
	});

	describe("with one linked runtime compiler", () => {
		let pack: string;
		beforeAll(() => {
			pack = prepareHostEvalPack();
		}, 30 * 60_000);

		describe("ShadowRealm", () => {
			let expected: string;
			let output: string;
			beforeAll(() => {
				const target = evalProgram(pack, "locked", SHADOW_REALMS, false, "main.cjs");
				expected = nodeReferenceOutput([
					"--experimental-shadow-realm",
					target.graph.entry,
				]);
				output = run(target);
				expect(
					output
						.trimEnd()
						.split("\n")
						.map((line) => line.split("\t", 1)[0]),
				).toEqual(
					expected
						.trimEnd()
						.split("\n")
						.map((line) => line.split("\t", 1)[0]),
				);
			}, 120_000);

			test.each(caseNames(SHADOW_REALMS))("%s", (name) => {
				const line = caseLine(expected, name);
				expect(line).toBeDefined();
				expect(caseLine(output, name)).toBe(line);
			});
		});

		test.each([
			[
				"workers that compile the same source keep their own globals",
				SHARED_SOURCE,
				"main1 first1 second1 main2 first2 second2 main3 first3 second3 ReferenceError second4 main4\n",
			],
			[
				"terminating a worker while it compiles leaves the other isolates usable",
				TERMINATED_COMPILE,
				"compiling\n1 false 5050 kept1 42\nlater1\n",
			],
		])(
			"%s",
			(_, source, expected) => {
				const target = buildEvalProject(
					sourceProject({ "main.js": source, "worker.js": WORKER }),
					pack,
					"locked",
				);
				expect(run(target)).toBe(expected);
				expect(run(target, POISON_AT_EXIT)).toBe(expected);
			},
			120_000,
		);

		test("a lexical declaration of a runtime Script shadows a global that code already read", () => {
			const target = evalProgram(pack, "locked", SHADOWED_GLOBAL);
			const expected = nodeReferenceOutput([target.graph.entry]);
			expect(run(target)).toBe(expected);
			expect(run(target, STRESS_ENV)).toBe(expected);
		}, 120_000);

		test("an eval function used as a prototype is released once at exit", () => {
			const target = evalProgram(pack, "locked", RELEASED_PROTOTYPES);
			expect(run(target, POISON_AT_EXIT)).toBe("4950\n");
		}, 120_000);

		test("suspended runtime code resumes after other code was compiled and collected", () => {
			const target = evalProgram(pack, "locked", SUSPENDED_CODE);
			const expected = nodeReferenceOutput([target.graph.entry]);
			expect(run(target)).toBe(expected);
			expect(run(target, STRESS_ENV)).toBe(expected);
		}, 120_000);

		test("compiling on an exhausted stack throws the caller's RangeError and later code compiles", () => {
			const target = evalProgram(pack, "locked", EXHAUSTED_STACK);
			expect(run(target)).toBe("true,true 42 8\n");
		}, 120_000);

		test.each([
			["failed compiler starts do not accumulate realms", FAILED_STARTS, "true 42\n"],
			[
				"a direct eval collects what its loop allocates before it returns",
				ALLOCATING_EVAL,
				"true\n",
			],
		])(
			"%s",
			(_, source, expected) => {
				expect(
					run(evalProgram(pack, "locked", source), residentMemoryEnvironment()),
				).toBe(expected);
			},
			120_000,
		);
	});
});

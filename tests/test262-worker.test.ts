import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { artifactDigest } from "../src/artifact-store.ts";
import type { Test262Measurements } from "../src/test262/inventory.ts";
import { prepareTest262Product } from "../src/test262/pack.ts";
import type { Test262Variant } from "../src/test262/policy.ts";
import type { Test262CaseOutcome } from "../src/test262/queue.ts";
import { prepareTest262Scratch, startTest262Worker } from "../src/test262/run.ts";
import type { Test262RunOptions, Test262Work } from "../src/test262/run.ts";
import type { Test262Frontmatter } from "../src/test262/types.ts";

const HARNESS = {
	"sta.js": `
function Test262Error(message) { this.message = message || ""; }
Test262Error.prototype.toString = function () { return "Test262Error: " + this.message; };
function $DONOTEVALUATE() { throw "Test262: This statement should not be evaluated."; }
`,
	"assert.js":
		"function assert(value, message) { if (value !== true) throw new Test262Error(message); }",
	"doneprintHandle.js": `
function $DONE(error) {
	print(error ? "Test262:AsyncTestFailure:" + error : "Test262:AsyncTestComplete");
}
`,
	"nested/same.js": "function same(left, right) { return left === right; }",
	"order/first.js": "'use strict';\nvar order = ['first'];",
	"order/second.js": "order.push('second');",
	"broken.js": "var = ;",
};

const SHARED_INT32 = "var ia = new Int32Array(new SharedArrayBuffer(16));\n";
const OTHER_REALM = "var other = $262.createRealm().global;\n";
const AWAIT_REPORT =
	"var report = null;\nwhile ((report = $262.agent.getReport()) === null) $262.agent.sleep(1);\n";

interface Case {
	readonly source: string;
	readonly frontmatter: Test262Frontmatter;
}

/** Assignment to an undeclared name throws only in strict code, so the variants differ. */
const STRICTNESS_PROBE = "test/strictness/assign-undeclared.js";
const CASES: Record<string, Case> = {
	[STRICTNESS_PROBE]: { source: "undeclaredTarget = 1;\n", frontmatter: {} },
	"test/includes/nested.js": {
		source: "assert(same(1, 1), 'nested include');\n",
		frontmatter: { includes: ["nested/same.js"] },
	},
	"test/includes/order.js": {
		// `with` is a syntax error if the first include's directive reached the test.
		source: "with ({}) {}\nassert(order.join() === 'first,second', 'include order');\n",
		frontmatter: { includes: ["order/first.js", "order/second.js"] },
	},
	"test/flags/only-strict.js": {
		source: "assert((function () { return this; })() === undefined, 'strict this');\n",
		frontmatter: { flags: ["onlyStrict"] },
	},
	"test/flags/no-strict.js": {
		source:
			"with ({}) {}\nassert((function () { return this; })() === this, 'sloppy this');\n",
		frontmatter: { flags: ["noStrict"] },
	},
	"test/flags/raw.js": {
		source: `with ({}) {}
if (typeof assert !== "undefined" || typeof Test262Error !== "undefined")
	throw new Error("harness evaluated");
`,
		frontmatter: { flags: ["raw"] },
	},
	"test/flags/module.js": {
		source:
			"assert(this === undefined, 'module this');\nassert(typeof import.meta === 'object', 'import.meta');\n",
		frontmatter: { flags: ["module"] },
	},
	"test/flags/module-throws-after-deadline.js": {
		source: `${SHARED_INT32}await Atomics.waitAsync(ia, 0, 0, 10).value;
throw new Test262Error("after the deadline");
`,
		frontmatter: {
			flags: ["module"],
			negative: { phase: "runtime", type: "Test262Error" },
		},
	},
	"test/flags/module-never-settles.js": {
		source: "await new Promise(function () {});\n",
		frontmatter: { flags: ["module"] },
	},
	"test/async/completes.js": {
		source: "Promise.resolve().then(function () { $DONE(); });\n",
		frontmatter: { flags: ["async"] },
	},
	"test/async/never.js": {
		source: "new Promise(function () {}).then($DONE, $DONE);\n",
		frontmatter: { flags: ["async"] },
	},
	"test/async/fails.js": {
		source:
			"Promise.reject(new Test262Error('first line\\nTest262:AsyncTestComplete')).then($DONE, $DONE);\n",
		frontmatter: { flags: ["async"] },
	},
	"test/async/padded-completion.js": {
		source: "print(' Test262:AsyncTestComplete ');\n",
		frontmatter: { flags: ["async"] },
	},
	"test/async/embedded-completion.js": {
		source: "print('noise\\nTest262:AsyncTestComplete\\nnoise');\n",
		frontmatter: { flags: ["async"] },
	},
	"test/async/logged-completion.js": {
		source: "console.log('Test262:AsyncTestComplete');\n",
		frontmatter: { flags: ["async"] },
	},
	"test/async/completes-beside-noise.js": {
		source:
			"print('noise\\nTest262:AsyncTestFailure: quoted');\nPromise.resolve().then(function () { $DONE(); });\n",
		frontmatter: { flags: ["async"] },
	},
	"test/blocking/can-block.js": {
		source: `${SHARED_INT32}assert(Atomics.wait(ia, 0, 0, 1) === "timed-out", "wait");\n`,
		frontmatter: { flags: ["CanBlockIsTrue"] },
	},
	"test/blocking/cannot-block.js": {
		source: `${SHARED_INT32}var thrown;
try { Atomics.wait(ia, 0, 0, 0); } catch (error) { thrown = error; }
assert(thrown instanceof TypeError, "wait throws");
`,
		frontmatter: { flags: ["CanBlockIsFalse"] },
	},
	"test/negative/early.js": {
		source: "$DONOTEVALUATE();\n1 +;\n",
		// Staging a missing include fails the case, so a pass proves none was staged.
		frontmatter: {
			negative: { phase: "parse", type: "SyntaxError" },
			includes: ["missing.js"],
		},
	},
	"test/negative/thrown-at-runtime.js": {
		source: "throw new SyntaxError('at runtime');\n",
		frontmatter: { negative: { phase: "parse", type: "SyntaxError" } },
	},
	"test/negative/rejected-at-parse.js": {
		source: "1 +;\n",
		frontmatter: { negative: { phase: "runtime", type: "SyntaxError" } },
	},
	"test/negative/broken-include.js": {
		source: "throw new SyntaxError('expected');\n",
		frontmatter: {
			negative: { phase: "runtime", type: "SyntaxError" },
			includes: ["broken.js"],
		},
	},
	"test/isolation/first.js": {
		source: `globalThis.leaked = 1;
$262.agent.start('$262.agent.report("first case"); $262.agent.leaving();');
${SHARED_INT32}Atomics.waitAsync(ia, 0, 0).value.then(function () { print("Test262:AsyncTestFailure: a job of the first case"); });
Array.prototype.push = function () { throw new Test262Error("modified intrinsic"); };
`,
		frontmatter: {},
	},
	"test/isolation/second.js": {
		source: `assert(typeof leaked === "undefined", "global of the first case");
assert($262.agent.getReport() === null, "agent report of the first case");
var list = [];
list.push(1);
assert(list.length === 1, "intrinsic of the first case");
${SHARED_INT32}assert(Atomics.notify(ia, 0) === 0, "waiter of the first case");
Atomics.waitAsync(ia, 0, 0, 50).value.then(function () { $DONE(); });
`,
		frontmatter: { flags: ["async"] },
	},
	"test/realm/global.js": {
		source: `${OTHER_REALM}assert(other !== this, "global");
assert(other.Array !== Array, "constructor");
assert(other.Object.prototype !== Object.prototype, "prototype");
other.Array.prototype.marker = 1;
assert(Array.prototype.marker === undefined, "changed intrinsic");
other.leaked = 1;
assert(typeof leaked === "undefined", "global binding");
`,
		frontmatter: { features: ["cross-realm"] },
	},
	"test/realm/function.js": {
		source: `${OTHER_REALM}var f = other.Function("return this;");
assert(Object.getPrototypeOf(f) === other.Function.prototype, "prototype");
assert(f() === other, "sloppy this");
assert(other.Function("return Array;")() === other.Array, "free names");
`,
		frontmatter: { features: ["cross-realm"] },
	},
	"test/realm/primitive-prototype.js": {
		source: `${OTHER_REALM}var C = new other.Function();
C.prototype = 0;
assert(Object.getPrototypeOf(Reflect.construct(Array, [], C)) === other.Array.prototype);
`,
		frontmatter: { features: ["cross-realm", "Reflect"] },
	},
	"test/realm/object-prototype.js": {
		source: `${OTHER_REALM}var C = new other.Function();
var proto = {};
C.prototype = proto;
assert(Object.getPrototypeOf(Reflect.construct(Array, [], C)) === proto);
`,
		frontmatter: { features: ["cross-realm", "Reflect"] },
	},
	"test/realm/same-realm.js": {
		source: `var C = new Function();
C.prototype = 0;
assert(Object.getPrototypeOf(Reflect.construct(Array, [], C)) === Array.prototype);
`,
		frontmatter: { features: ["Reflect"] },
	},
	"test/agent/broadcast.js": {
		source: `$262.agent.start(\`
	$262.agent.receiveBroadcast(function (sab, big) {
		Atomics.store(new Int32Array(sab), 0, 42);
		$262.agent.report(typeof big + ":" + big);
		$262.agent.leaving();
	});
\`);
var sab = new SharedArrayBuffer(16);
$262.agent.broadcast(sab, 7n);
${AWAIT_REPORT}assert(report === "bigint:7", "report");
assert(Atomics.load(new Int32Array(sab), 0) === 42, "write");
`,
		frontmatter: { features: ["Atomics", "BigInt", "SharedArrayBuffer"] },
	},
	"test/agent/notify.js": {
		source: `${SHARED_INT32}Atomics.waitAsync(ia, 0, 0, 10000).value.then(function (outcome) {
	$DONE(outcome === "ok" ? undefined : outcome);
});
assert(Atomics.notify(ia, 0) === 1, "notify");
`,
		frontmatter: { flags: ["async"], features: ["Atomics.waitAsync"] },
	},
	"test/agent/never-leaves.js": {
		source: `$262.agent.start(\`
	$262.agent.receiveBroadcast(function (sab) {
		$262.agent.report("waiting");
		Atomics.wait(new Int32Array(sab), 0, 0);
	});
\`);
$262.agent.broadcast(new SharedArrayBuffer(16));
${AWAIT_REPORT}assert(report === "waiting", "report");
`,
		frontmatter: { features: ["Atomics", "SharedArrayBuffer"] },
	},
};

type Backend = "compiled" | "native";
type Run = readonly [file: string, variant: Test262Variant];

let corpus: string;
const products = {} as Record<Backend, Test262RunOptions>;
let directories = 0;

function work(
	[file, variant]: Run,
	{ scratch }: Test262RunOptions = products.compiled,
): Test262Work {
	return {
		file: {
			path: file,
			frontmatter: CASES[file]!.frontmatter,
			sourceDigest: artifactDigest(readFileSync(path.join(corpus, file))),
		},
		variant,
		directory: path.join(scratch, "cases", `case-${directories++}`),
	};
}

async function observe(
	items: ReadonlyArray<Test262Work>,
	run: Test262RunOptions = products.compiled,
): Promise<Array<Test262CaseOutcome<Test262Measurements>>> {
	const participant = startTest262Worker(run);
	try {
		const outcomes = [];
		for (const item of items) outcomes.push(await participant.run(item, () => {}));
		return outcomes;
	} finally {
		await participant.terminate();
	}
}

function evidence(outcome: Test262CaseOutcome<Test262Measurements>) {
	return outcome.kind === "observed"
		? {
				verdict: outcome.observation.verdict,
				layer: outcome.observation.layer,
				actual: outcome.observation.actual,
			}
		: outcome;
}

/** Runs the cases in order in one worker. */
async function verdicts(backend: Backend, ...runs: ReadonlyArray<Run>) {
	const product = products[backend];
	const items = runs.map((run) => work(run, product));
	return (await observe(items, product)).map(evidence);
}

const PASSED = {
	verdict: "PASSED",
	layer: undefined,
	actual: { phase: "completion" },
};
const PASSED_ASYNC = {
	...PASSED,
	actual: { phase: "completion", async: "complete" },
};

beforeAll(() => {
	const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "mal-test262-worker-")));
	corpus = path.join(root, "corpus");
	mkdirSync(corpus);
	// As in the real corpus, this roots the file names a build's diagnostics use.
	writeFileSync(path.join(corpus, "package.json"), "{}");
	for (const [name, source] of Object.entries(HARNESS)) {
		mkdirSync(path.dirname(path.join(corpus, "harness", name)), { recursive: true });
		writeFileSync(path.join(corpus, "harness", name), source);
	}
	for (const [file, { source }] of Object.entries(CASES)) {
		mkdirSync(path.dirname(path.join(corpus, file)), { recursive: true });
		writeFileSync(path.join(corpus, file), source);
	}
	for (const backend of ["compiled", "native"] as const) {
		const scratch = path.join(root, `scratch-${backend}`);
		prepareTest262Scratch(corpus, scratch);
		const product = prepareTest262Product(backend);
		products[backend] = {
			corpus,
			scratch,
			pack: product.packJson,
			...(product.runner === undefined ? {} : { runner: product.runner }),
			product: backend === "native" ? "native" : "portable",
			timeoutMs: 60_000,
			measure: false,
		};
	}
}, 1_200_000);

afterAll(() => rmSync(path.dirname(corpus), { recursive: true, force: true }));

/** Hides the linker from workers that start later; `xcrun` finds ld through its own path. */
function hideLinker() {
	if (process.platform === "darwin") vi.stubEnv("DEVELOPER_DIR", "/nonexistent");
	else vi.stubEnv("PATH", "/nonexistent");
}

afterEach(() => {
	vi.unstubAllEnvs();
});

describe("Test262 case worker", () => {
	it("gives strict, sloppy, strict of one path in one worker the verdicts of three fresh workers", async () => {
		const sequence = (["strict", "sloppy", "strict"] as const).map((variant) =>
			work([STRICTNESS_PROBE, variant]),
		);
		const together = await observe(sequence);
		const fresh = [];
		for (const item of sequence) fresh.push(...(await observe([item])));

		const strict = {
			verdict: "FAILED",
			layer: "runtime",
			actual: { phase: "runtime", error: "ReferenceError" },
		};
		expect(together.map(evidence)).toEqual(fresh.map(evidence));
		expect(together.map(evidence)).toEqual([strict, PASSED, strict]);
	}, 300_000);

	it("reports a host without a linker as infrastructure and passes once it is back", async () => {
		const run: Run = ["test/includes/nested.js", "sloppy"];
		hideLinker();
		const [missing] = await verdicts("native", run);
		vi.unstubAllEnvs();
		const [restored] = await verdicts("native", run);

		expect(missing).toMatchObject({ verdict: "HARNESS_ERROR", layer: "link" });
		expect(restored).toEqual(PASSED);
	}, 300_000);
});

describe("Test262 interpretation rules", () => {
	it.each([
		["stages includes from below a harness subdirectory", "includes/nested", "sloppy"],
		["evaluates includes in order as separate scripts", "includes/order", "sloppy"],
		["runs an onlyStrict case as strict code", "flags/only-strict", "strict"],
		["runs a noStrict case as sloppy code", "flags/no-strict", "sloppy"],
		["runs a raw case unmodified and without the harness", "flags/raw", "sloppy"],
		["runs a module case as module code beside the harness", "flags/module", "strict"],
		["lets a CanBlockIsTrue case wait", "blocking/can-block", "strict"],
		["keeps a CanBlockIsFalse case from waiting", "blocking/cannot-block", "strict"],
	] as const)(
		"%s",
		async (_rule, name, variant) => {
			expect(await verdicts("compiled", [`test/${name}.js`, variant])).toEqual([PASSED]);
		},
		300_000,
	);

	it("judges a module only after the event loop finished its evaluation", async () => {
		const [throws, pending] = await verdicts(
			"compiled",
			["test/flags/module-throws-after-deadline.js", "strict"],
			["test/flags/module-never-settles.js", "strict"],
		);
		expect(throws).toEqual({
			verdict: "PASSED",
			layer: undefined,
			actual: { phase: "runtime", error: "Test262Error" },
		});
		expect(pending).toMatchObject({ verdict: "FAILED", layer: "runtime" });
	}, 300_000);

	it("credits a parse negative with the frontend's SyntaxError without staging the harness", async () => {
		expect(await verdicts("compiled", ["test/negative/early.js", "strict"])).toEqual([
			{
				verdict: "PASSED",
				layer: undefined,
				actual: { phase: "parse", error: "SyntaxError" },
			},
		]);
	}, 300_000);

	it("fails a parse negative that throws its error only at runtime", async () => {
		expect(
			await verdicts("compiled", ["test/negative/thrown-at-runtime.js", "strict"]),
		).toEqual([{ verdict: "FAILED", layer: "parse", actual: { phase: "compiled" } }]);
	}, 300_000);

	it("fails a runtime negative that the frontend rejects at parse", async () => {
		expect(
			await verdicts("compiled", ["test/negative/rejected-at-parse.js", "strict"]),
		).toEqual([
			{
				verdict: "COMPILE_FAILED",
				layer: "parse",
				actual: { phase: "parse", error: "SyntaxError" },
			},
		]);
	}, 300_000);

	it("blames the harness for an include the frontend rejects", async () => {
		expect(
			await verdicts("compiled", ["test/negative/broken-include.js", "strict"]),
		).toEqual([
			{
				verdict: "COMPILE_FAILED",
				layer: "harness",
				actual: { phase: "resolution", error: "SyntaxError" },
			},
		]);
	}, 300_000);
});

describe.each(["compiled", "native"] as const)("Test262 host on %s", (backend) => {
	it.each([
		["passes an async case whose $DONE reports completion", "completes", "complete"],
		["fails an async case whose $DONE reports an error", "fails", "failed"],
		["fails an async case that prints nothing", "never", "missing"],
		["takes no completion from a padded print", "padded-completion", "missing"],
		["takes no completion from a line of a print", "embedded-completion", "missing"],
		["takes no completion from the console", "logged-completion", "missing"],
		["takes no failure from a line of a print", "completes-beside-noise", "complete"],
	] as const)(
		"%s",
		async (_rule, name, async) => {
			expect(await verdicts(backend, [`test/async/${name}.js`, "strict"])).toEqual([
				async === "complete"
					? PASSED_ASYNC
					: {
							verdict: "FAILED",
							layer: "runtime",
							actual: { phase: "completion", async },
						},
			]);
		},
		300_000,
	);

	it("keeps a case's globals, intrinsics, jobs and agents from the next case", async () => {
		expect(
			await verdicts(
				backend,
				["test/isolation/first.js", "sloppy"],
				["test/isolation/second.js", "sloppy"],
			),
		).toEqual([PASSED, PASSED_ASYNC]);
	}, 300_000);

	it.each([
		["creates a realm with its own global object and intrinsics", "global"],
		["gives a realm's Function constructor ownership of its functions", "function"],
		[
			"takes the fallback for a primitive newTarget prototype from the newTarget's realm",
			"primitive-prototype",
		],
		["constructs with a foreign newTarget's object prototype", "object-prototype"],
		["falls back to the current realm for a same-realm newTarget", "same-realm"],
	] as const)(
		"%s",
		async (_rule, name) => {
			expect(await verdicts(backend, [`test/realm/${name}.js`, "strict"])).toEqual([
				PASSED,
			]);
		},
		300_000,
	);

	it("starts an agent that takes a broadcast, writes shared memory and reports", async () => {
		expect(await verdicts(backend, ["test/agent/broadcast.js", "strict"])).toEqual([
			PASSED,
		]);
	}, 300_000);

	it("settles a waitAsync that the main agent notifies", async () => {
		expect(await verdicts(backend, ["test/agent/notify.js", "strict"])).toEqual([
			PASSED_ASYNC,
		]);
	}, 300_000);

	it("finishes a case whose agent never leaves", async () => {
		expect(await verdicts(backend, ["test/agent/never-leaves.js", "strict"])).toEqual([
			PASSED,
		]);
	}, 300_000);
});

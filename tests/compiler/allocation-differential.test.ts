import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { WatchProcess } from "../../bench/poc/scaling/harness.ts";
import { build as buildApplication } from "../../src/driver/build.ts";
import { WEB_GLOBAL_INSTALLERS } from "../../src/driver/image/optional-globals.generated.ts";
import { prepareRunner, runnerForImage } from "../../src/runtime-pack/runner.ts";
import {
	buildsNarrow,
	buildsNative,
	prepareHostPack,
	preparedPack,
} from "../poc/support.ts";
import { ENDS_WITH_REQUESTS, EVERY_SITE_MISSES, MIXED_RATES } from "./exit-programs.ts";
import { repositoryRoot } from "./program.ts";

/**
 * Register allocation checked against a spill-only frame: each fixture compiles to a
 * native executable with allocated registers, one that keeps every value in its frame
 * slot, on arm64 two with x64's few registers and garbage in whatever an operation may
 * change, and a portable image whose runner evaluates the same verified plan without any
 * machine code. All of them and Node must print the same output and exit alike.
 */

const cli = path.join(repositoryRoot, "src/driver/cli.ts");
const INPUTS = [["7"], ["0"], ["-3"], ["2.5"], ["2147483647"], ["abc"], []];
// The programs finish in milliseconds; a miscompiled loop fails instead of hanging.
const RUN_TIMEOUT_MS = 10_000;

const scratch: Array<string> = [];
afterAll(() => {
	for (const directory of scratch) rmSync(directory, { recursive: true, force: true });
});

function workspace(source: string | Record<string, string>, entryName = "main.js") {
	const root = mkdtempSync(path.join(tmpdir(), "mal-allocation-"));
	scratch.push(root);
	mkdirSync(path.join(root, "source"));
	const entry = path.join(root, "source", entryName);
	writeFileSync(path.join(root, "source", "package.json"), '{ "type": "module" }\n');
	const files = typeof source === "string" ? { [entryName]: source } : source;
	for (const [name, text] of Object.entries(files)) {
		const file = path.join(root, "source", name);
		mkdirSync(path.dirname(file), { recursive: true });
		writeFileSync(file, text);
	}
	return { root, entry, store: path.join(root, "store") };
}

type Workspace = ReturnType<typeof workspace>;

function build(space: Workspace, output: string, args: ReadonlyArray<string>): string {
	const built = spawnSync(
		process.execPath,
		[cli, "build", space.entry, "-o", output, "--store", space.store, ...args],
		{ encoding: "utf8" },
	);
	expect(built.status, built.stderr).toBe(0);
	return output;
}

/** Every equality, presence test and `typeof` of values whose operations tell their kind. */
function operandTests(): Array<string> {
	const values = [
		...["undefined", "null", "({ a: 1 })", "[1]", "(() => 1)", "typeof n", "'object'"],
		...["+n", "0", "n > 1", "10n", "Symbol()"],
	];
	const answers = ["undefined", "object", "function", "string", "number", "boolean"];
	const tests = values.flatMap((value) => [
		`!${value}`,
		`(${value} ?? "none") === "none"`,
		`(${value} ? 1 : 2) === 1`,
		...[...answers, "bigint", "symbol", "none"].map(
			(answer) => `typeof ${value} === "${answer}"`,
		),
		...values.flatMap((other) =>
			["==", "!=", "===", "!=="].map((operator) => `${value} ${operator} ${other}`),
		),
	]);
	return tests.map((test, at) => `seen.push(((n) => ${test})(n) ? ${at % 10} : "-")`);
}

/** Builds what the CLI has no flag for, since it exists for tests only. */
function buildNarrow(space: Workspace, options: { pack: string; preciseRoots: boolean }) {
	const products = {
		narrow: path.join(space.root, "narrow"),
		narrowSpillOnly: path.join(space.root, "narrow-spill-only"),
	};
	const source = `
import { build } from ${JSON.stringify(pathToFileURL(path.join(repositoryRoot, "src/driver/build.ts")).href)};
const { outputs, ...options } = JSON.parse(process.argv[1]);
for (const [allocation, output] of outputs) await build({ ...options, allocation, output });
`;
	const built = spawnSync(
		process.execPath,
		[
			"--input-type=module",
			"--eval",
			source,
			JSON.stringify({
				entry: space.entry,
				store: space.store,
				outputs: [
					["narrow", products.narrow],
					["narrow-spill-only", products.narrowSpillOnly],
				],
				persistence: "off",
				schedule: { helpers: 0, coordinatorCompiles: true, spawn: "eager" },
				...options,
			}),
		],
		{ encoding: "utf8" },
	);
	expect(built.status, built.stderr).toBe(0);
	return products;
}

function run(command: string, args: ReadonlyArray<string>, env?: NodeJS.ProcessEnv) {
	const result = spawnSync(command, args, {
		encoding: "utf8",
		timeout: RUN_TIMEOUT_MS,
		...(env && { env: { ...process.env, ...env } }),
	});
	return { stdout: result.stdout, status: result.status, signal: result.signal };
}

let pack = "";
let runners: ReturnType<typeof prepareRunner>;
if (buildsNative) {
	beforeAll(() => {
		pack = preparedPack();
		runners = prepareRunner(pack);
	}, 30 * 60_000);
}

/** Builds every product from one store, so the modes must not share families. */
function buildAll(
	source: string | Record<string, string>,
	entry?: string,
	mutablePack?: string,
	preciseRoots = false,
) {
	const space = workspace(source, entry);
	const roots = preciseRoots ? ["--precise-roots"] : [];
	const native = ["--pack", mutablePack ?? pack, ...roots];
	const portable = ["--product", "portable", ...roots];
	if (mutablePack !== undefined) portable.push("--primordials", "mutable");
	const allocated = build(space, path.join(space.root, "allocated"), native);
	return {
		space,
		allocated,
		spillOnly: build(space, path.join(space.root, "spill-only"), [
			...native,
			"--allocation",
			"spill-only",
		]),
		...(buildsNarrow
			? buildNarrow(space, { pack: mutablePack ?? pack, preciseRoots })
			: {}),
		image: build(space, path.join(space.root, "app.image"), portable),
	};
}

function agreeWithNode(
	source: string | Record<string, string>,
	env?: NodeJS.ProcessEnv,
	inputs: ReadonlyArray<ReadonlyArray<string>> = INPUTS,
	entry?: string,
	preciseRoots = false,
	nodeFlags: ReadonlyArray<string> = [],
) {
	const { space, image, ...executables } = buildAll(
		source,
		entry,
		undefined,
		preciseRoots,
	);
	const runner = runnerForImage(runners, readFileSync(image));
	for (const args of inputs) {
		const node = run(process.execPath, [...nodeFlags, space.entry, ...args]);
		for (const [mode, executable] of Object.entries(executables))
			expect(run(executable, args, env), `${mode} ${args.join(" ")}`).toEqual(node);
		expect(run(runner, [image, ...args], env), `portable ${args.join(" ")}`).toEqual(
			node,
		);
	}
}

function report(command: string, args: ReadonlyArray<string>) {
	const { status, stdout, stderr } = spawnSync(command, args, {
		encoding: "utf8",
		timeout: RUN_TIMEOUT_MS,
	});
	return { status, stdout, stderr };
}

/** Runs each product once, keeping the status and both streams of a failing program. */
function runProducts({ space: _, image, ...executables }: ReturnType<typeof buildAll>) {
	const products = Object.entries(executables).map(
		([mode, executable]) => [mode, report(executable, [])] as const,
	);
	return {
		...Object.fromEntries(products),
		reference: report(runnerForImage(runners, readFileSync(image)), [image]),
	};
}

describe.skipIf(!buildsNative)("runtime errors in compiled code", () => {
	test("calling a noncallable constant evaluates arguments before throwing", () => {
		agreeWithNode(
			`
const f = 1;
function attempt() { f(console.log("argument")); }
try {
  if (process.argv[2]) attempt();
} catch (error) { console.log(error.name); }
console.log("done");
`,
			undefined,
			[[], ["call"]],
		);
	});

	test("assigning to a const evaluates the RHS before throwing", () => {
		agreeWithNode(
			`
const value = 3;
let seen = 0;
function attempt() { value = ++seen; }
try {
  if (process.argv[2]) attempt();
} catch (error) { console.log(error.name); }
console.log(value, seen);
`,
			undefined,
			[[], ["assign"]],
		);
	});

	test("a locked global rejects writes after evaluating the RHS", () => {
		const { space, allocated, spillOnly, image } = buildAll(`
function attempt() { Number = (console.log("right"), () => 99); }
try {
  if (process.argv[2]) attempt();
} catch (error) {
  console.log(error.name);
  if (process.argv[3]) console.log(error.message);
}
console.log(Number("7"));
`);
		const runner = runnerForImage(runners, readFileSync(image));
		const lock =
			'data:text/javascript,Object.defineProperty(globalThis,"Number",{writable:false})';
		for (const args of [[], ["assign"]]) {
			const node = run(process.execPath, ["--import", lock, space.entry, ...args]);
			expect(run(allocated, args)).toEqual(node);
			expect(run(spillOnly, args)).toEqual(node);
			expect(run(runner, [image, ...args])).toEqual(node);
		}
		for (const [command, args] of [
			[allocated, []],
			[spillOnly, []],
			[runner, [image]],
		] as const)
			expect(run(command, [...args, "assign", "message"]).stdout).toContain(
				"Cannot assign locked primordial binding 'Number'",
			);
	});
});

/** Uses of an object by a name that the compiled code only has as a value. */
const BY_NAME = `const n = +process.argv[2]
const read = (object, name) => object[name]
const has = (object, name) => name in object
const owns = (object, name) => Object.hasOwn(object, name)
const write = (object, name, value) => { object[name] = value; return object }
const attempt = (run) => { try { return run() } catch (error) { return error.name } }
const listed = (object) => { const seen = []; for (const name of Object.keys(object)) seen.push(name, object[name]); return seen }
const walked = (object) => { const seen = []; for (const name in object) seen.push(name, object[name]); return seen }
const named = (object) => { const seen = []; for (const name in object) if (Object.hasOwn(object, name)) seen.push(name); return seen }
const twice = (run) => { run(); run(); return run() }
const about = (object, name) => twice(() => [read(object, name), has(object, name), owns(object, name)])
const all = (object) => twice(() => [listed(object), walked(object), named(object), Object.keys(object), Object.entries(object)])
`;

describe.skipIf(!buildsNative)("mutable primordials", () => {
	let mutablePack: string;
	let mutableRunners: ReturnType<typeof prepareRunner>;
	beforeAll(() => {
		mutablePack = prepareHostPack({ primordials: "mutable" }).packJson;
		mutableRunners = prepareRunner(mutablePack);
	}, 30 * 60_000);

	test.each([
		[
			"observes a rebound global function even when its old result could fold",
			`
			const read = () => Number("27") === 27
			console.log(read())
			Number = () => "Juniper"
			console.log(read())
		`,
		],
		[
			"calls the console method obtained before a mutating argument runs",
			`
			const original = console.log
			function replace() {
				console.log = function (message) {
					original(this === console, "patched", message)
				}
				return "first"
			}
			console.log(replace())
			console.log("second")
		`,
		],
		[
			"reads what an array inherits for its holes, and asks the iteration of the moment",
			`
			const pair = ([a, b]) => a + ":" + b;
			const loop = (m) => { let s = ""; for (const [k, v] of m) s += k + "=" + v + ";"; return s };
			const rest = (l) => { const [a, ...r] = l; return JSON.stringify([a, r]) + (1 in r) };
			Array.prototype[1] = "inherited";
			console.log("hole", pair(["x", , 3]));
			console.log("rest", rest([1, 2, , 4]).length);
			delete Array.prototype[1];
			Array.prototype[2] = "third";
			console.log("rest", rest([1, 2, , 4]));
			delete Array.prototype[2];
			const map = new Map([[1, 2]]);
			const original = Array.prototype[Symbol.iterator];
			Array.prototype[Symbol.iterator] = function* () { yield "own"; yield "iterator" };
			const seen = loop(map);
			Array.prototype[Symbol.iterator] = original;
			console.log("entry", seen);
		`,
		],
		[
			"iterates array literals and entries as the program says",
			`
			const original = Array.prototype[Symbol.iterator]
			const map = new Map([["k", 1]])
			const swap = (a, b) => { [a, b] = [b, a]; return a + ":" + b }
			const named = (p = [1, 2]) => { const q = [p[0], p[1]]; const [x, y] = q; return x + "," + y + "," + q.length }
			const pairs = (source) => { let out = ""; for (const [k, v] of source) out += k + "=" + v + ";"; return out }
			const kinds = (k) => [[k, "b"].includes("a"), [k, 2].join("+"), Math.max(...[1, 2])].join("|")
			const run = () => console.log(swap("a", "b"), named(), pairs(map), pairs([[5, 6]].entries()), kinds("a"))
			run()
			let calls = 0
			Array.prototype[Symbol.iterator] = function () { calls++; const copy = []; for (let i = 0; i < this.length; i++) copy.push(this[i] + "?"); return original.call(copy) }
			run()
			console.log(calls > 0)
			Array.prototype[Symbol.iterator] = original
			Array.prototype.includes = () => "includes"
			Array.prototype.join = function () { return "joined" + this.length }
			run()
			Array.prototype[3] = "inherited"
			const missing = () => { const p = [1, 2]; const [, , , last] = [1, 2, 3, , 5]; return p[3] + last }
			console.log(missing())
		`,
		],
		[
			"finds names that Object.prototype gained and lost",
			`${BY_NAME}
			const plain = { x: 1 }, table = Object.fromEntries(Array.from({ length: 400 }, (_, at) => ["n" + at, at]))
			const report = () => console.log([plain, table].map((object) => about(object, "later")), listed(plain), walked(plain), named(plain))
			report()
			Object.prototype.later = 2; report()
			delete Object.prototype.later; report()
			console.log(Object.keys(write({}, "later", 3)))
			Object.defineProperty(Object.prototype, "later", { configurable: true, get() { return Object.keys(this).length }, set(value) { console.log("set", value) } })
			report()
			console.log(Object.keys(write({}, "later", 4)))
			delete Object.prototype.later; report()
			console.log(Object.keys(write({}, "later", 5)))
		`,
		],
		[
			"keeps the shape's own list of names from what the program puts in the way",
			`${BY_NAME}
			const object = { a: 1, b: 2 }
			const original = Object.keys, iterate = Array.prototype[Symbol.iterator], caught = []
			console.log(all(object))
			Object.keys = (value) => original(value).reverse()
			console.log(listed(object))
			Object.keys = original
			Array.prototype[Symbol.iterator] = function () { caught.push(this); this.push("more"); return iterate.call(this) }
			console.log(listed(object), listed(object))
			Array.prototype[Symbol.iterator] = iterate
			console.log(caught, caught[0] === caught[1], all(object))
			const steps = Object.getPrototypeOf([].values()), next = steps.next
			steps.next = function () { const step = next.call(this); return step.done ? step : { done: false, value: step.value + "!" } }
			console.log(listed(object))
			steps.next = next
			console.log(all(object))
		`,
		],
		[
			"iterates a list of names as the code after its call left iterating",
			`${BY_NAME}
			const object = { a: 1, b: 2 }, iterate = Array.prototype[Symbol.iterator]
			const spoil = () => { Array.prototype[Symbol.iterator] = function () { this.reverse(); return iterate.call(this) } }
			const late = (object) => { const list = Object.keys(object); spoil(); let seen = ""; for (const name of list) seen += name; return seen }
			const seen = [late(object), late(object), late(object)]
			Array.prototype[Symbol.iterator] = iterate
			console.log(seen, all(object))
		`,
		],
		[
			"keeps a list of names that more than the loop reads, and leaves out names that went",
			`
			const own = (object) => { let list, seen = ""; for (const name of (list = Object.keys(object))) seen += name; list.push("extra"); return seen + list.length }
			const left = (object) => { const seen = []; for (const name in object) { seen.push(name); if (name === "a") delete object.b } return seen.join() }
			const other = (object, next) => { const seen = []; for (const name in object) { if (name === "b") object = next; if (Object.hasOwn(object, name)) seen.push(name) } return seen.join() }
			const make = (at) => at % 2 ? { a: 1, b: 2, c: 3 } : { a: 1, b: 2, c: 3, d: 4 }
			for (let at = 0; at < 6; at++) console.log(own(make(at)), left(make(at)), other(make(at), { b: 1 }))
		`,
		],
		[
			"counts what another function in the place of Object.keys returns",
			`
			const keys = (value) => Object.keys(value).length
			const values = (value) => { const all = Object.values(value); return all.length }
			const attempt = (run) => { try { return run() } catch (error) { return error.name } }
			const original = Object.keys
			let reads = 0
			console.log(keys({ a: 1 }), values({ a: 1 }))
			Object.keys = function (value) {
				return this === Object && value === 7 ? { get length() { return ++reads } } : original(value)
			}
			console.log(keys(7), keys(7), keys({ a: 1 }), reads)
			Object.values = original
			console.log(values({ a: 1, get b() { reads++ } }), values("abc"), reads)
			Object.keys = Object.getOwnPropertyNames
			console.log(keys([1, 2]), keys({ a: 1 }))
			Object.keys = () => undefined
			console.log(attempt(() => keys({})))
			Object.keys = 5
			console.log(attempt(() => keys({})))
		`,
		],
		[
			"reads a field that a private record lacks from Object.prototype, and its own ones from itself",
			`
			const missing = (flag) => { const p = flag ? { end: 1 } : { size: 2 }; return p.end }
			const own = (value) => { const p = { end: 0 }; p.end = value; return p.end }
			const added = (value) => { const p = { size: 0 }; p.end = value; return p.end }
			function store(p, enabled) { if (enabled) p.end = 1; return p.end }
			const passed = (enabled) => [store({ size: 2 }, enabled), store({ end: 2 }, enabled)]
			console.log(missing(true), missing(false), own(3), added(4), passed(true), passed(false))
			let writes = 0
			Object.defineProperty(Object.prototype, "end", {
				configurable: true,
				get() { return "inherited " + Object.keys(this) },
				set(value) { writes += value },
			})
			console.log(missing(true), missing(false), own(3), added(4), passed(true), passed(false), writes)
		`,
		],
		[
			"looks up a replaced Math global even after the numeric kernel ran",
			`
			const find = () => Math.max(12, 21)
			console.log(find())
			Math = { max() { return this.label }, label: "Juniper" }
			console.log(find())
		`,
		],
		[
			"reads a Math member accessor defined after the first call",
			`
			const find = () => Math.max(12, 21)
			console.log(find())
			let reads = 0
			Object.defineProperty(Math, "max", {
				get() {
					reads++
					return () => "Juniper"
				}
			})
			console.log(find(), reads)
		`,
		],
		[
			"runs an inherited getter that changes a field of a returned object once",
			`
			const token = () => ({ end: 1 })
			const find = () => {
				const made = token()
				made.next
				return made.end + 1
			}
			console.log(find())
			let reads = 0
			Object.defineProperty(Object.prototype, "next", {
				get() {
					reads++
					this.end = "Juniper"
				}
			})
			console.log(find(), reads)
		`,
		],
		[
			"throws when a previously resolved Math global is deleted",
			`
			const find = () => Math.max(12, 21)
			console.log(find())
			delete globalThis.Math
			try { find() } catch (error) { console.log(error.name) }
		`,
		],
		[
			"reads a replaced Array prototype method on an existing array",
			`
			const items = [9, 12]
			const render = () => items.join(",")
			console.log(render())
			Array.prototype.join = function (separator) { return this[1] + separator + "Juniper" }
			console.log(render())
		`,
		],
	])("%s", (_name, source) => {
		const { space, image, ...executables } = buildAll(source, undefined, mutablePack);
		const runner = runnerForImage(mutableRunners, readFileSync(image));
		const node = run(process.execPath, [space.entry]);
		expect(node.status).toBe(0);
		for (const [mode, executable] of Object.entries(executables))
			expect(run(executable, []), mode).toEqual(node);
		expect(run(runner, [image]), "portable").toEqual(node);
	});

	test("the operands of a replaced Math function survive collections in its call", () => {
		const { space, image, ...executables } = buildAll(
			`
			const make = (x) => ({ x })
			const pick = (a, b) => Math.max(make(a), make(b))
			console.log(pick(1, 2))
			Math.max = (a, b) => ({ sum: a.x + b.x })
			console.log(pick(1, 2).sum)
		`,
			undefined,
			mutablePack,
			true,
		);
		const runner = runnerForImage(mutableRunners, readFileSync(image));
		const node = run(process.execPath, [space.entry]);
		expect(node.status).toBe(0);
		const collecting = { MAL_GC_STRESS: "1", MAL_GC_VERIFY: "1" };
		for (const [mode, executable] of Object.entries(executables))
			expect(run(executable, [], collecting), mode).toEqual(node);
		expect(run(runner, [image], collecting), "portable").toEqual(node);
	});

	test("keeps locked and mutable products distinct across rebuilds", () => {
		const space = workspace(`
			try { globalThis.Number = () => "Juniper" } catch {}
			console.log(Number("27"))
		`);
		const native = path.join(space.root, "app");
		const image = path.join(space.root, "app.image");
		for (const [primordials, expected, runtimePack, runtimeRunners] of [
			["locked", "27\n", pack, runners],
			["mutable", "Juniper\n", mutablePack, mutableRunners],
			["locked", "27\n", pack, runners],
		] as const) {
			build(space, native, ["--pack", runtimePack]);
			build(space, image, ["--product", "portable", "--primordials", primordials]);
			const runner = runnerForImage(runtimeRunners, readFileSync(image));
			expect(run(native, [])).toEqual({ stdout: expected, status: 0, signal: null });
			expect(run(runner, [image])).toEqual({ stdout: expected, status: 0, signal: null });
		}
	});
});

function agreeWithNodeInStoreModes(source: string) {
	agreeWithNode(
		{
			"main.js": 'import "./sloppy.cjs"; import "./strict.cjs";',
			"sloppy.cjs": source,
			"strict.cjs": `"use strict";\n${source}`,
		},
		undefined,
		[[]],
	);
}

describe.skipIf(!buildsNative)("allocated registers against spill-only frames", () => {
	test("a zero int32 remainder takes the sign of its dividend, whatever the divisor's", () => {
		agreeWithNode(
			`
let divisor = -2;
for (let value = -4; value <= 4; value += 4) {
  console.log(value % divisor);
  divisor = -divisor;
}
`,
			undefined,
			[[]],
		);
	});

	test("a spill-only build emits other code than the allocated build sharing its store", () => {
		const { allocated, spillOnly } = buildAll(LOOPS);
		expect(readFileSync(spillOnly).equals(readFileSync(allocated))).toBe(false);
	});

	test("a function agrees that takes more parameters than registers pass, however many it gets", () => {
		agreeWithNode(
			`
const functions = [
	(a, b, c, d, e) => [a, b, c, d, e],
	(a, b, c, d, e) => [e, a],
	(a, b = a, c = 3, d = b, e = "e") => [a, b, c, d, e],
	function (a, _b, c, d) { return [d, c, a, arguments.length]; },
	function* (a, b, c, d, e) { yield e; yield d; yield [a, b, c]; },
];
for (const [index, take] of functions.entries())
	for (let count = 0; count <= 6; count++) {
		const passed = Array.from({ length: count }, (_, at) => ({ at }));
		const { 0: a, 1: b, 2: c, 3: d, 4: e, 5: f } = passed;
		const results = [
			take(...passed),
			[
				() => take(),
				() => take(a),
				() => take(a, b),
				() => take(a, b, c),
				() => take(a, b, c, d),
				() => take(a, b, c, d, e),
				() => take(a, b, c, d, e, f),
			][count](),
		];
		for (const result of results) console.log(index, count, JSON.stringify([...result]));
	}
`,
			undefined,
			[[]],
		);
	});

	test("arguments moved into calls and rotated through loop phis agree", () => {
		agreeWithNode(ARGUMENT_MOVES);
	});

	test("a function agrees whose own call decides whether its entry is worth it", () => {
		const file = "tests/local/recursive-fast-entry-cycle.mjs";
		agreeWithNode(readFileSync(path.join(repositoryRoot, file), "utf8"), undefined, [[]]);
	});

	test.each([
		["elements of every kind of view", "typed-array-element-kinds"],
		["private members of objects that may not have them", "private-brands"],
	])("%s agree", (_, name) => {
		const file = path.join(repositoryRoot, `tests/local/${name}.mjs`);
		agreeWithNode(readFileSync(file, "utf8"), undefined, [[]]);
	});

	test("private accessors share one brand and use the original receiver", () => {
		agreeWithNode(
			`
			class Box {
				#value = 1;
				get #item() { return this.#value; }
				set #item(value) { this.#value = value; }
				static read(box) { return box.#item; }
				static write(box, value) { box.#item = value; }
				static has(box) { return #item in box; }
			}
			class Child extends Box {}
			const child = new Child();
			const unbranded = Object.create(child);
			Box.write(child, 8);
			console.log(Box.read(child), Box.has(child), Box.has(unbranded));
			try { Box.read(unbranded); } catch (error) { console.log(error.name); }
		`,
			undefined,
			[[]],
		);
	});

	test("static private accessors are installed before static fields and require their own brand", () => {
		agreeWithNode(
			`
			let value = 1;
			class Base {
				static initial = this.#item;
				static set #item(next) { value = next; }
				static get #item() { return value; }
				static read() { return this.#item; }
				static write(next) { this.#item = next; }
			}
			class Child extends Base {}
			Base.write(2);
			console.log(Base.initial, Base.read());
			try { Child.read(); } catch (error) { console.log(error.name); }
		`,
			undefined,
			[[]],
		);
	});

	test("missing private getter and setter throw at access time", () => {
		agreeWithNode(
			`
			class C {
				get #readonly() { return 1; }
				set #writeonly(value) { console.log(value); }
				read() { return this.#writeonly; }
				write() { this.#readonly = 3; }
			}
			const c = new C();
			try { c.read(); } catch (error) { console.log(error.name, error.message); }
			try { c.write(); } catch (error) { console.log(error.name, error.message); }
		`,
			undefined,
			[[]],
		);
	});

	test("nested arrows keep super's home and the original receiver", () => {
		agreeWithNode(
			`
			class Base {
				get item() { return this.value; }
				set item(value) { this.value = value; }
				read() { return this.value * 2; }
				static label() { return this.name; }
			}
			class Child extends Base {
				arrow() { return () => (value) => { super.item = value; return super.item + super.read(); }; }
				static labelArrow = () => super.label();
			}
			const fn = new Child().arrow()();
			console.log(fn.call({ value: 100 }, 4), Child.labelArrow());
			Object.setPrototypeOf(Child.prototype, { item: 1, read() { return this.item; } });
			console.log(fn(3));
		`,
			undefined,
			[[]],
		);
	});

	test("an arrow's super call binds the enclosing derived constructor receiver", () => {
		agreeWithNode(
			`
			const field = 12;
			class Base { constructor(value) { this.value = value; this.target = new.target.name; } }
			class Child extends Base {
				field = field;
				constructor(field) {
					const read = () => this.value;
					const create = () => (field) => super(field + 1);
					try { read(); } catch (error) { console.log(error.name); }
					const result = create()(field);
					console.log(result === this, read());
				}
			}
			const child = new Child(3);
			console.log(child.field, child.target);
		`,
			undefined,
			[[]],
		);
	});

	test("a super() run by the parent constructor makes the outer super() throw", () => {
		agreeWithNode(
			`
			let constructed = 0;
			class Base { constructor(callback) { constructed++; if (callback) callback(); } }
			class Child extends Base {
				constructor(spread) {
					const inner = () => super();
					try {
						if (spread) super(...[inner]); else super(inner);
						console.log("bound twice");
					} catch (error) {
						console.log(error.name, constructed, this instanceof Child);
					}
				}
			}
			new Child(false);
			new Child(true);
		`,
			undefined,
			[[]],
		);
	});

	test("an object method's arrow uses the method's home after the method is borrowed", () => {
		agreeWithNode(
			`
			const proto = { get item() { return this.value; } };
			const home = { __proto__: proto, arrow() { return () => super.item; } };
			const other = { value: 7, arrow: home.arrow };
			const read = other.arrow();
			console.log(read());
			Object.setPrototypeOf(home, { get item() { return this.value * 2; } });
			console.log(read());
		`,
			undefined,
			[[]],
		);
	});

	test("BigInt updates coerce once and preserve the postfix value", () => {
		agreeWithNode(
			`
			let conversions = 0;
			let value = { [Symbol.toPrimitive]() { conversions++; return 9007199254740993n; } };
			console.log(String(value++), String(value), conversions);
			console.log(String(--value), typeof value);
			console.log(String(value *= 2n), String(value >>= 1n));
		`,
			undefined,
			[[]],
		);
	});

	test("BigInt member updates read and write through accessors in order", () => {
		agreeWithNode(
			`
			let value = 10n;
			const object = {
				get item() { console.log('get'); return value; },
				set item(next) { console.log('set', typeof next); value = next; },
			};
			console.log(String(object.item--), String(value));
			console.log(String(++object.item), String(value));
			console.log(String(object.item += 8n));
		`,
			undefined,
			[[]],
		);
	});

	test("object spread reads enumerable own keys in order and defines data properties", () => {
		agreeWithNode(
			`
			const marker = Symbol('marker');
			const source = {
				get x() { console.log('get x'); return 3; },
				get 1() { console.log('get index'); return 4; },
				[marker]: 5, ['__proto__']: 6,
			};
			Object.setPrototypeOf(source, { inherited: 7 });
			Object.defineProperty(source, 'hidden', { value: 8 });
			function last() { console.log('last'); return 9; }
			const copy = { set x(value) { console.log('setter', value); }, ...source,
				...null, ...'xy', last: last() };
			console.log(Object.keys(copy).join(','), copy.x, copy[marker], copy['__proto__']);
			console.log(copy[0], copy[1], copy.inherited, copy.hidden, Object.getPrototypeOf(copy) === Object.prototype);
		`,
			undefined,
			[[]],
		);
	});

	test("int32 and double operators, overflow, -0 and Math calls agree", () => {
		agreeWithNode(NUMBERS);
	});

	test("a call leaves what the caller was called with alone, whatever the callee writes", () => {
		agreeWithNode(
			`
function count() { return arguments.length; }
function both(first) { const inner = count(); return arguments.length * 10 + inner + first; }
console.log(both(1, 2, 3), both(1), both(0, 1, 2, 3, 4, 5));
`,
			undefined,
			[[]],
		);
	});

	test("a call keeps the function it calls while it passes arguments that need memory", () => {
		agreeWithNode(
			`
const words = [1, 2, 3, 4, 5];
const plain = (call, w) => call(w[0], w[1], w[2], w[3], w[4]);
const method = (object, w) => object.take(w[0], w[1], () => "last", w[3]);
const halves = (object, a, b) => object.take(a / 2, b * 1.5, a, b, a + b);
const create = (Class, w) => new Class(w[0], w[1], w[2], w[3]).kept;
const text = (all) => all.map((one) => (typeof one === "function" ? one() : one)).join();
const objects = [
	{ tag: "a", take(...all) { return this.tag + text(all); } },
	{ tag: "b", take(a, b, c, d) { return this.tag + text([d, c, b, a]); } },
	{ tag: "c", take: (a) => a },
];
class Keeps { constructor(...all) { this.kept = text(all); } }
function Sums(a, b, c, d) { this.kept = a + b + c + d; }
for (let round = 0; round < 3; round++) {
	console.log(plain((a, b, c, d, e) => text([e, d, c, b, a]), words), plain(Math.max, words));
	for (const object of objects) console.log(method(object, words), halves(object, round, 3));
	console.log(create(Keeps, words), create(Sums, words));
}
`,
			undefined,
			[[]],
		);
	});

	test("loops agree whose bounds stay unknown, and counters that stop at the end of int32 or pass it", () => {
		agreeWithNode(
			`
// Each variable feeds the others, so nothing about one of them can be told in time.
function tangled() {
  const seen = [];
  let p = 1, q = 2, r = 3, s = 5, trail = 0;
  for (let i = 0; i < 60; i++) {
    const t = q - r;
    q = r - s; r = s - p; s = p - t; p = t;
    trail = (trail + i * 1000) % 977;
    if (i % 12 === 11) seen.push(p, q, r, s, trail);
  }
  return seen.join();
}
function edge(rounds) {
  let a = 2147483640, b = 2147483646, c = -2147483640, d = 7;
  for (let i = 0; i < rounds; i++) {
    const t = b - d;
    b = a - 1; a = d - c; c = t - a; d = c - b;
  }
  return [a, b, c, d].join();
}
function up() { let n = 0; for (let i = 2147483645; i < 2147483647; i++) n += i; return n }
function past() { let last = 0; for (let i = 2147483645; i <= 2147483647; i++) { last = i + 1; if (last > 2147483649) break } return last }
function down() { let last = 0; for (let i = -2147483646; i >= -2147483648; i--) last = i - 1; return last }
function twice() { const all = []; for (let i = 1; i < 2147483647; i *= 2) all.push(i * 2); return all.join() }
console.log(tangled(), up(), past(), down(), twice());
for (let rounds = 0; rounds < 9; rounds++) console.log(edge(rounds));
`,
			undefined,
			[[]],
		);
	});

	describe("array mutation and Math calls", () => {
		test("push leaves a hole absent", () => {
			agreeWithNode(
				`
const baskets = [4, , 7];
console.log(baskets.push(9), 1 in baskets, baskets[3]);
`,
				undefined,
				[[]],
			);
		});

		test("pop reads an inherited index after the prototype changes", () => {
			agreeWithNode(
				`
function take(baskets) { return baskets.pop(); }
const baskets = [4, 7];
console.log(take(baskets));
baskets.length = 2;
const prototype = Object.create(Array.prototype, {
  1: { get() { console.log("inherited"); return 11; } },
});
Object.setPrototypeOf(baskets, prototype);
console.log(take(baskets), baskets.length);
`,
				undefined,
				[[]],
			);
		});

		test("push uses an inherited index setter after the prototype changes", () => {
			agreeWithNode(
				`
function add(baskets, parcel) { return baskets.push(parcel); }
const baskets = [4];
console.log(add(baskets, 7));
const prototype = Object.create(Array.prototype);
Object.setPrototypeOf(baskets, prototype);
Object.defineProperty(prototype, "2", {
  set(parcel) { console.log("inherited", parcel, this === baskets); },
});
console.log(add(baskets, 11), Object.hasOwn(baskets, "2"), baskets.length);
`,
				undefined,
				[[]],
			);
		});

		test("pop reads and deletes an accessor in a non-dense array", () => {
			agreeWithNode(
				`
const baskets = [4];
Object.defineProperty(baskets, "4", {
  configurable: true,
  get() { console.log("own"); return 7; },
});
console.log(baskets.pop(), baskets.length, Object.hasOwn(baskets, "4"));
`,
				undefined,
				[[]],
			);
		});

		test("push rejects a non-writable length before creating the index", () => {
			agreeWithNode(
				`
const baskets = [4];
Object.defineProperty(baskets, "length", { writable: false });
try { baskets.push(7); } catch (error) { console.log(error.name); }
console.log(baskets.length, 1 in baskets);
`,
				undefined,
				[[]],
			);
		});

		test("pop deletes the own index before a non-writable length rejects the update", () => {
			agreeWithNode(
				`
const baskets = [4, 7];
Object.defineProperty(baskets, "length", { writable: false });
try { baskets.pop(); } catch (error) { console.log(error.name); }
console.log(baskets.length, 1 in baskets);
`,
				undefined,
				[[]],
			);
		});

		test.each(["push", "pop"])("%s rejects a frozen array", (method) => {
			agreeWithNode(
				`
const baskets = Object.freeze([4, 7]);
try { baskets.${method}(${method === "push" ? "11" : ""}); }
catch (error) { console.log(error.name); }
console.log(baskets.length, baskets[1]);
`,
				undefined,
				[[]],
			);
		});

		test.each(["push", "pop"])("%s never consults array species", (method) => {
			agreeWithNode(
				`
const baskets = [4, 7];
baskets.constructor = {
  get [Symbol.species]() { throw new Error("species was read"); },
};
console.log(baskets.${method}(${method === "push" ? "11" : ""}), baskets.length);
`,
				undefined,
				[[]],
			);
		});

		test("a shadowing push getter runs before the argument and its method keeps the receiver", () => {
			agreeWithNode(
				`
const baskets = [4];
function add() {
  return baskets.push((console.log("argument"), 7));
}
console.log(add());
Object.defineProperty(baskets, "push", { get() {
  console.log("getter");
  return function (parcel) { return this[0] + parcel; };
} });
console.log(add(), baskets.length);
`,
				undefined,
				[[]],
			);
		});

		test("push and pop retain a heap value across a collection", () => {
			agreeWithNode(
				`
const baskets = [4];
baskets.push(7);
baskets.pop();
baskets.push({ parcel: 11 });
const scratch = [];
for (let index = 0; index < 32; index++) scratch.push({ index });
console.log(baskets.pop().parcel, scratch.length);
`,
				{ MAL_GC_STRESS: "1", MAL_GC_VERIFY: "1" },
				[[]],
			);
		});

		test("Math.max converts both operands in order even when the first becomes NaN", () => {
			agreeWithNode(
				`
function maximum(values) { return Math.max(values[0], values[1]); }
console.log(Number.isNaN(maximum([
  { valueOf() { console.log("first"); return NaN; } },
  { valueOf() { console.log("second"); return 7; } },
])));
`,
				undefined,
				[[]],
			);
		});

		test("Math.max propagates NaN and prefers positive zero", () => {
			agreeWithNode(
				`
function maximum(values) { return Math.max(values[0], values[1]); }
console.log(Number.isNaN(maximum([NaN, 7])));
console.log(Object.is(maximum([-0, -0]), -0), Object.is(maximum([-0, 0]), 0));
`,
				undefined,
				[[]],
			);
		});

		test("Math.trunc calls valueOf exactly once", () => {
			agreeWithNode(
				`
const measurements = [{ valueOf() { console.log("coerce"); return -7.5; } }];
console.log(Math.trunc(measurements[0]));
`,
				undefined,
				[[]],
			);
		});

		test("Math.trunc preserves NaN and the sign of a negative value truncated to zero", () => {
			agreeWithNode(
				`
function truncate(values) { return Math.trunc(values[0]); }
console.log(Number.isNaN(truncate([NaN])));
console.log(Object.is(truncate([-0.5]), -0), Object.is(truncate([-0]), -0));
`,
				undefined,
				[[]],
			);
		});
	});

	test("loops that nothing reaches leave the code around them as it is", () => {
		agreeWithNode(
			`
function returned(a, b) { return a; while (b) ; return b; }
function thrown(a, b) { try { throw a; for (; b;) ; } catch (error) { return error; } return b; }
function left(a, b) { while (a) { break; do ; while (b); } return a; }
const from = process.argv.length;
console.log(returned(from + 1), thrown(from + 2), left(from + 3));
`,
			undefined,
			[[]],
		);
	});

	test("calls, recursion, returns and values live across calls agree", () => {
		agreeWithNode(CALLS);
	});

	test("module variables agree that change between two reads of them", () => {
		agreeWithNode({
			"main.js": `
import { before, early, limit, late, setLate, names, waiting, Shape } from "./values.js";
import { helper } from "./helper.cjs";
let position = 0;
var phase = "none";
const seen = [];
const note = (...values) => { seen.push(values.join()); };
const next = () => { position++; };
export function wrap() {
  const from = position;
  if (from) position = 0;
  return [from, position].join();
}
export function scan(n) {
  const start = position;
  while (position < n) { const at = position; next(); if (position === at) return -1; }
  position += start;
  return [start, position, limit, limit + position].join();
}
function twice(call) {
  const first = [phase, late, limit];
  call(first);
  return [...first, phase, late, limit].join();
}
function guarded(call) {
  try { position = 40; call(); position = 41; return "none" }
  catch (error) { return error + position + limit }
  finally { position = 42; note(position, limit) }
}
function* steps() { yield phase; yield phase; return phase }
const paused = steps();
note(paused.next().value, twice(() => setLate(7)), twice(() => setLate(8)));
phase = "first";
note(paused.next().value, twice(() => {}), scan(3), scan(9));
for (phase of ["loop", "again"]) note(twice(() => setLate(phase)), phase, position);
note(wrap(), wrap());
note(paused.next().value, guarded(() => { throw "thrown" }), guarded(() => {}), position);
note(before, early, names.join("|"), helper(limit), new Shape(limit).size, new Shape(2) instanceof Shape);
const pending = waiting();
setLate("resolved");
note(await pending, late);
var marks = "";
const mark = () => {
  const old = marks;
  class Counter { static #total = 0; static { if (!old) marks = "+" } add() { return (Counter.#total += limit) } }
  return [old, marks, new Counter().add(), new Counter().add()].join();
};
note(mark(), mark(), marks);
if (process.argv.length > 2) note(process.argv[2]);
for (const line of seen) console.log(line);
`,
			"values.js": `
import { probe } from "./cycle.js";
export const limit = 5;
export let late = 1;
export const setLate = (value) => { const old = late; late = value; return [old, late] };
export const names = [];
var stage = "start";
names.push(stage);
if (names.length) stage = "later";
names.push(stage);
export var early = "set";
export const before = probe;
export async function waiting() {
  const first = late;
  await null;
  return [first, late, early, limit].join();
}
export class Shape { constructor(size) { this.size = size + limit } }
export function peek(call) {
  const found = [early, typeof early];
  call();
  try { found.push(limit) } catch (error) { found.push(error.name) }
  try { found.push(limit) } catch (error) { found.push(error.message) }
  return found.join();
}
`,
			"cycle.js": `
import { peek, early } from "./values.js";
export const probe = peek(() => {}) + early;
`,
			"helper.cjs": `
let calls = 0;
exports.helper = (limit) => { calls++; return [calls, limit, calls].join("/") };
`,
		});
	});

	test("a default expression exports the value at evaluation", () => {
		agreeWithNode(
			{
				"main.js":
					'import value, { current } from "./values.js"; console.log(value, current);',
				"values.js": "export let current = 4; export default current; current += 3;",
			},
			undefined,
			[[]],
		);
	});

	test("a named default function is available during cyclic evaluation", () => {
		agreeWithNode(
			{
				"main.js":
					'import "./consumer.js"; export default function answer() { return 42; }',
				"consumer.js":
					'import answer from "./main.js"; console.log(answer.name, answer());',
			},
			undefined,
			[[]],
		);
	});

	test("a default expression can capture an imported function value", () => {
		agreeWithNode(
			{
				"main.js": 'import answer from "./bridge.js"; console.log(answer());',
				"bridge.js": 'import { answer } from "./answer.js"; export default answer;',
				"answer.js": "export function answer() { return 42; }",
			},
			undefined,
			[[]],
		);
	});

	test("an anonymous default function has the inferred name and constructs", () => {
		agreeWithNode(
			{
				"main.js":
					'import Create from "./create.js"; console.log(Create.name, new Create(42).value);',
				"create.js": "export default function (value) { this.value = value; }",
			},
			undefined,
			[[]],
		);
	});

	test("an anonymous default class has the inferred name when its static body runs", () => {
		agreeWithNode(
			{
				"main.js":
					'import Counter from "./counter.js"; console.log(Counter.label, new Counter().read());',
				"counter.js":
					"export default class { static label = this.name; read() { return 42; } }",
			},
			undefined,
			[[]],
		);
	});

	test("assigning a named default class updates its imported binding", () => {
		agreeWithNode(
			{
				"main.js":
					'import Counter, { change } from "./counter.js"; change(); console.log(Counter);',
				"counter.js":
					"export default class Counter {} export function change() { Counter = 42; }",
			},
			undefined,
			[[]],
		);
	});

	test("a namespace object reads current bindings through direct and reexported imports", () => {
		agreeWithNode(
			{
				"main.js": `import * as direct from "./counter.js";
import { counter } from "./forward.js";
console.log(direct === counter, counter.count, Object.keys(counter).join(","));
direct.increment();
console.log(counter.count, counter.default);`,
				"forward.js": 'export * as counter from "./counter.js";',
				"counter.js":
					"export let count = 0; export function increment() { count++; } export default 42;",
			},
			undefined,
			[[]],
		);
	});

	test("a namespace property observes its binding's TDZ in a cycle", () => {
		agreeWithNode(
			{
				"main.js": 'import "./consumer.js"; export const live = 42;',
				"consumer.js": `import * as main from "./main.js";
try { console.log(main.live); } catch (error) { console.log(error.name); }`,
			},
			undefined,
			[[]],
		);
	});

	test("a namespace excludes ambiguous star exports and star-exported defaults", () => {
		agreeWithNode(
			{
				"main.js":
					'import * as all from "./aggregate.js"; console.log(Object.keys(all).join(","), all.ok);',
				"aggregate.js": 'export * from "./left.js"; export * from "./right.js";',
				"left.js":
					'export const collision = 1, ok = 42; export default 4; export { table as rows, run as call, table as one } from "./names.js";',
				"right.js":
					'export const collision = 2; export { again as rows, go as call, table as one } from "./names.js";',
				"names.js":
					"export const table = { a: 1 }, again = table, run = () => 1, go = run;",
			},
			undefined,
			[[]],
		);
	});

	test("a namespace export set follows changes on watch and restart", async () => {
		const space = workspace({
			"main.js":
				'import * as values from "./values.js"; console.log(Object.keys(values).join(","));',
			"values.js": "export const first = 1;",
		});
		const output = path.join(space.root, "app");
		const watched = path.join(space.root, "watched");
		const watcher = new WatchProcess({
			entry: space.entry,
			store: path.join(space.root, "watch-store"),
			output: watched,
			pack,
		});
		async function check(after: number) {
			expect(
				await watcher.next(
					(value) => value.type === "build" && value.ok === true,
					after,
					15_000,
				),
			).toBeDefined();
			const expected = run(process.execPath, [space.entry]);
			expect(expected.status).toBe(0);
			const restarted = build(space, output, ["--pack", pack]);
			const clean = build(
				{ ...space, store: mkdtempSync(path.join(space.root, "clean-")) },
				path.join(space.root, "clean"),
				["--pack", pack],
			);
			expect([run(watched, []), run(restarted, []), run(clean, [])]).toEqual([
				expected,
				expected,
				expected,
			]);
		}
		try {
			await check(0);
			const after = watcher.messages.length;
			writeFileSync(
				path.join(path.dirname(space.entry), "values.js"),
				"export const first = 1, second = 2;",
			);
			await check(after);
		} finally {
			await watcher.quit();
		}
	}, 120_000);

	test("package exports select the first matching condition for a subpath pattern", () => {
		agreeWithNode(
			{
				"main.js":
					'import answer from "@local/example/feature/answer"; console.log(answer);',
				"node_modules/@local/example/package.json": JSON.stringify({
					exports: {
						"./feature/*": {
							require: "./wrong.cjs",
							node: "./features/*.mjs",
							import: "./wrong.mjs",
						},
					},
				}),
				"node_modules/@local/example/features/answer.mjs": "export default 42;",
			},
			undefined,
			[[]],
		);
	});

	test("package imports may delegate to a dependency's main entry", () => {
		agreeWithNode(
			{
				"main.js": 'import answer from "#answer"; console.log(answer);',
				"package.json": JSON.stringify({
					type: "module",
					imports: { "#answer": "example" },
				}),
				"node_modules/example/package.json": JSON.stringify({
					type: "module",
					main: "src/answer",
				}),
				"node_modules/example/src/answer.js": "export default 42;",
			},
			undefined,
			[[]],
		);
	});

	test("a package export edit, symlink retarget and previously absent nearer package update the same import on watch and restart", async () => {
		const space = workspace({
			"main.js": 'import "./feature/use.js";',
			"feature/use.js": 'import value from "sample/value"; console.log(value);',
			"node_modules/sample/package.json": '{"exports":{"./value":"./first.mjs"}}',
			"node_modules/sample/first.mjs": "export default 1;",
			"node_modules/sample/second.mjs": "export default 2;",
			"node_modules/sample/third.mjs": "export default 3;",
		});
		const directory = path.dirname(space.entry);
		const pkg = path.join(directory, "node_modules/sample");
		const selected = path.join(pkg, "selected.mjs");
		symlinkSync("second.mjs", selected);
		const output = path.join(space.root, "app");
		const watched = path.join(space.root, "watched");
		const watcher = new WatchProcess({
			entry: space.entry,
			store: path.join(space.root, "watch-store"),
			output: watched,
			pack,
		});
		// A build still settling an earlier step's events can report after `after`;
		// only one whose first event follows the change has read it. Both processes
		// stamp events from the same wall clock.
		const now = () => performance.timeOrigin + performance.now();
		async function check(after: number, changedAt = 0) {
			const message = await watcher.next(
				(value) =>
					value.type === "build" &&
					value.ok === true &&
					(value.trigger?.firstEventAt ?? 0) >= changedAt,
				after,
				15_000,
			);
			expect(message).toBeDefined();
			const expected = run(process.execPath, [space.entry]);
			expect(expected.status).toBe(0);
			const restarted = build(space, output, ["--pack", pack]);
			const clean = build(
				{ ...space, store: mkdtempSync(path.join(space.root, "clean-")) },
				path.join(space.root, "clean"),
				["--pack", pack],
			);
			expect([run(watched, []), run(restarted, []), run(clean, [])]).toEqual([
				expected,
				expected,
				expected,
			]);
		}
		try {
			await check(0);
			let after = watcher.messages.length;
			let changedAt = now();
			writeFileSync(
				path.join(pkg, "next.json"),
				'{"exports":{"./value":"./selected.mjs"}}',
			);
			renameSync(path.join(pkg, "next.json"), path.join(pkg, "package.json"));
			await check(after, changedAt);
			after = watcher.messages.length;
			changedAt = now();
			symlinkSync("third.mjs", `${selected}.new`);
			renameSync(`${selected}.new`, selected);
			await check(after, changedAt);
			after = watcher.messages.length;
			changedAt = now();
			const nearer = path.join(directory, "feature/node_modules");
			mkdirSync(nearer);
			const ready = path.join(space.root, "ready");
			mkdirSync(ready);
			writeFileSync(
				path.join(ready, "package.json"),
				'{"exports":{"./value":"./value.mjs"}}',
			);
			writeFileSync(path.join(ready, "value.mjs"), "export default 4;");
			renameSync(ready, path.join(nearer, "sample"));
			await check(after, changedAt);
		} finally {
			await watcher.quit();
		}
	}, 120_000);

	test("bare and node:process default imports preserve the original process object", () => {
		agreeWithNode(
			`
import bare from "process";
import prefixed from "node:process";
const installed = globalThis.process;
globalThis.process = {};
console.log(bare === prefixed, prefixed === installed);
`,
			undefined,
			[[]],
		);
	});

	test("a named process import reads the installed export even after mutation", () => {
		agreeWithNode(
			`
import process, { cwd, argv } from "node:process";
process.cwd = () => "changed";
console.log(cwd() === process.cwd(), argv === process.argv);
`,
			undefined,
			[[]],
		);
	});

	test("global process.argv reads use the current JavaScript array", () => {
		agreeWithNode(
			`
import { argv } from "node:process";
argv[2] = "changed";
console.log(argv[2], process.argv[2]);
process.argv = ["node", "entry", "replacement"];
console.log(argv[2], process.argv[2]);
process.argv.length = 1;
console.log(process.argv[2]);
`,
			undefined,
			[["original"]],
		);
	});

	test("process.argv reports the decoded path of the original script", () => {
		const { space, allocated, spillOnly, image } = buildAll(
			'import { argv } from "node:process"; console.log(argv[1]);',
			"entry % #.mjs",
		);
		const expected = run(process.execPath, [space.entry]);
		expect([
			run(allocated, []),
			run(spillOnly, []),
			run(runnerForImage(runners, readFileSync(image)), [image]),
		]).toEqual([expected, expected, expected]);
	});

	test("dynamic import waits until after the requesting job and returns a live namespace", () => {
		agreeWithNode(
			{
				"main.js": `console.log("start");
import("./counter.js").then(ns => { console.log(ns.count); ns.bump(); console.log(ns.count); });
queueMicrotask(() => console.log("microtask"));
console.log("end");`,
				"counter.js":
					'console.log("evaluate"); export let count = 0; export function bump() { count++; }',
			},
			undefined,
			[[]],
		);
	});

	test("static and dynamic imports share one module evaluation and namespace", () => {
		agreeWithNode(
			{
				"main.js":
					'import * as first from "./value.js"; import("./value.js").then(next => console.log(first === next, next.default));',
				"value.js": 'console.log("evaluated"); export default 42;',
			},
			undefined,
			[[]],
		);
	});

	test("dynamic import reuses the failure of a module that threw", () => {
		agreeWithNode(
			{
				"main.js": `import("./fail.js").catch(first => {
  import("./fail.js").catch(second => console.log(first === second, second.message));
});`,
				"fail.js": 'console.log("evaluated"); throw new Error("failed");',
			},
			undefined,
			[[]],
		);
	});

	test("a missing dynamic import rejects its promise", () => {
		agreeWithNode(
			'import("./missing.js").catch(error => console.log(error.code));',
			undefined,
			[[]],
		);
	});

	test("a dynamic dependency can read the entry's evaluated bindings", () => {
		agreeWithNode(
			{
				"main.js":
					'export const base = 41; import("./reply.js").then(ns => console.log(ns.answer));',
				"reply.js": 'import { base } from "./main.js"; export const answer = base + 1;',
			},
			undefined,
			[[]],
		);
	});

	test("creating a missing dynamic dependency updates watch, restart and clean builds", async () => {
		const space = workspace(
			'import("./optional.js").then(ns => console.log(ns.default), error => console.log(error.code));',
		);
		const output = path.join(space.root, "app");
		const watched = path.join(space.root, "watched");
		const watcher = new WatchProcess({
			entry: space.entry,
			store: path.join(space.root, "watch-store"),
			output: watched,
			pack,
		});
		async function check(after: number) {
			expect(
				await watcher.next(
					(value) => value.type === "build" && value.ok === true,
					after,
					15_000,
				),
			).toBeDefined();
			const expected = run(process.execPath, [space.entry]);
			expect(expected.status).toBe(0);
			const restarted = build(space, output, ["--pack", pack]);
			const clean = build(
				{ ...space, store: mkdtempSync(path.join(space.root, "clean-")) },
				path.join(space.root, "clean"),
				["--pack", pack],
			);
			expect([run(watched, []), run(restarted, []), run(clean, [])]).toEqual([
				expected,
				expected,
				expected,
			]);
		}
		try {
			await check(0);
			const after = watcher.messages.length;
			writeFileSync(
				path.join(path.dirname(space.entry), "optional.js"),
				"export default 42;",
			);
			await check(after);
		} finally {
			await watcher.quit();
		}
	}, 120_000);

	test("a conditional require runs its dependency on first use and caches it", () => {
		const { space, allocated, spillOnly, image } = buildAll(
			{
				"main.cjs":
					'console.log("entry"); if (false) require("./unused.cjs"); console.log(require("./used.cjs"), require("./used.cjs"));',
				"unused.cjs": 'console.log("unused");',
				"used.cjs": 'console.log("loaded"); module.exports = 42;',
			},
			"main.cjs",
		);
		const expected = run(process.execPath, [space.entry]);
		expect([
			run(allocated, []),
			run(spillOnly, []),
			run(runnerForImage(runners, readFileSync(image)), [image]),
		]).toEqual([expected, expected, expected]);
	});

	test("a circular require sees the partial exports object", () => {
		agreeWithNode(
			{
				"main.js":
					'import first from "./first.cjs"; console.log(first.finished, first.saw);',
				"first.cjs":
					'exports.ready = "early"; const next = require("./second.cjs"); exports.saw = next.saw; exports.finished = true;',
				"second.cjs":
					'const first = require("./first.cjs"); exports.saw = first.ready + ":" + String(first.finished);',
			},
			undefined,
			[[]],
		);
	});

	test("ESM snapshots statically detected named CommonJS exports", () => {
		agreeWithNode(
			{
				"main.js":
					'import value, { count, bump, "module.exports" as alias } from "./counter.cjs"; bump(); console.log(count, value.count, alias === value);',
				"counter.cjs": "exports.count = 1; exports.bump = () => { exports.count++; };",
			},
			undefined,
			[[]],
		);
	});

	test("CommonJS functions close over the wrapper's hoisted variables", () => {
		agreeWithNode(
			{
				"main.js": 'import count from "./counter.cjs"; console.log(count());',
				"counter.cjs":
					"module.exports = read; var count = 42; function read() { return count; }",
			},
			{ MAL_GC_STRESS: "1", MAL_GC_VERIFY: "1" },
			[[]],
		);
	});

	test("a previously absent optional require loads the new module on watch and restart", async () => {
		const space = workspace(
			{
				"main.cjs":
					'try { console.log(require("./optional.cjs")); } catch (error) { console.log(error.code); }',
			},
			"main.cjs",
		);
		const output = path.join(space.root, "app");
		const watched = path.join(space.root, "watched");
		const watcher = new WatchProcess({
			entry: space.entry,
			store: path.join(space.root, "watch-store"),
			output: watched,
			pack,
		});
		async function check(after: number) {
			expect(
				await watcher.next(
					(value) => value.type === "build" && value.ok === true,
					after,
					15_000,
				),
			).toBeDefined();
			const expected = run(process.execPath, [space.entry]);
			expect(expected.status).toBe(0);
			const restarted = build(space, output, ["--pack", pack]);
			const clean = build(
				{ ...space, store: mkdtempSync(path.join(space.root, "clean-")) },
				path.join(space.root, "clean"),
				["--pack", pack],
			);
			expect([run(watched, []), run(restarted, []), run(clean, [])]).toEqual([
				expected,
				expected,
				expected,
			]);
		}
		try {
			await check(0);
			const after = watcher.messages.length;
			writeFileSync(
				path.join(path.dirname(space.entry), "optional.cjs"),
				"module.exports = 42;",
			);
			await check(after);
		} finally {
			await watcher.quit();
		}
	}, 120_000);

	test("a failed CommonJS module is evaluated afresh by the next require", () => {
		agreeWithNode(
			{
				"main.js": 'import run from "./loader.cjs"; run();',
				"loader.cjs": `module.exports = () => {
  for (let i = 0; i < 2; i++) try { require("./fails.cjs"); } catch (error) { console.log(error.message); }
};`,
				"fails.cjs": 'console.log("ran"); throw new Error("failed");',
			},
			undefined,
			[[]],
		);
	});

	test("a CommonJS package applies the require condition and extension lookup", () => {
		agreeWithNode(
			{
				"main.js": 'import value from "sample"; console.log(value);',
				"node_modules/sample/package.json":
					'{"type":"commonjs","exports":{"import":"./entry.cjs","require":"./answer.cjs"}}',
				"node_modules/sample/entry.cjs":
					'module.exports = require("sample") + require("./extra");',
				"node_modules/sample/answer.cjs": "module.exports = 40;",
				"node_modules/sample/extra.js": "module.exports = 2;",
			},
			undefined,
			[[]],
		);
	});

	test("a CommonJS CLI guarded by require.main runs when executed directly", () => {
		agreeWithNode(
			{
				"tides.cjs": `function main() { console.log("high tide at", process.argv[2] ?? "noon"); }
module.exports = main;
if (require.main === module) main();`,
			},
			undefined,
			[["06:40"], []],
			"tides.cjs",
		);
	});

	test("a CommonJS entry and the module it requires both see the entry as main", () => {
		agreeWithNode(
			{
				"main.cjs": `const harbour = require("./harbour.cjs");
console.log(typeof require.main, require.main === module, process.mainModule === module);
console.log(harbour.mainDuringLoad === module, harbour.mainLater() === module, harbour.isMain);`,
				"harbour.cjs": `exports.mainDuringLoad = require.main;
exports.mainLater = () => require.main;
exports.isMain = require.main === module;`,
			},
			undefined,
			[[]],
			"main.cjs",
		);
	});

	test("CommonJS metadata reflects loading, cache hits, cycles and failed loads", () => {
		agreeWithNode(
			{
				"main.cjs": `exports.module = module;
const dep = require("./dep.cjs");
require("node:path");
require("./dep.cjs");
console.log(module.id, module.filename === __filename, module.path === __dirname, module.loaded);
console.log(dep.id === dep.filename, dep.filename === __dirname + "/dep.cjs", dep.path === __dirname, dep.loaded);
console.log(module.children.length, module.children[0] === dep, dep.children[0] === module);
try { require("./failed.cjs"); } catch (error) { console.log(error.message); }
console.log(module.children.length);
process.on("exit", () => console.log(module.loaded));`,
				"dep.cjs": `const parent = require("./main.cjs").module;
console.log(parent.children[0] === module, parent.loaded, module.loaded);
module.exports = module;`,
				"failed.cjs": 'throw new Error("failed");',
			},
			{ MAL_GC_STRESS: "1", MAL_GC_VERIFY: "1" },
			[[]],
			"main.cjs",
		);
	});

	test("CommonJS reached from an ES module entry has no main module", () => {
		agreeWithNode(
			{
				"main.js":
					'import buoy from "./buoy.cjs"; console.log(buoy, typeof process.mainModule);',
				"buoy.cjs": "module.exports = [typeof require.main, require.main === module];",
			},
			undefined,
			[[]],
		);
	});

	test("values reaching catch and finally handlers through exception edges agree", () => {
		agreeWithNode(EXCEPTIONS);
	});

	test("nested loops with break, continue and more live values than registers agree", () => {
		agreeWithNode(LOOPS);
	});

	test("bitwise, shift and exponent operators on int32s, doubles, conversions and BigInts agree", () => {
		agreeWithNode(OPERATORS);
	});

	test("free globals read, assign, update and throw ReferenceError as in Node", () => {
		agreeWithNode(GLOBALS);
	});

	test("string and template values, concatenation, comparison and string methods agree", () => {
		agreeWithNode(STRINGS);
	});

	test("constructors, receivers, function values and spread arguments agree", () => {
		agreeWithNode(CONSTRUCTION);
	});

	test("switch, optional chaining and nullish coalescing agree", () => {
		agreeWithNode(BRANCHING);
	});

	test("for-of loops step and close iterators as in Node", () => {
		agreeWithNode(ITERATION);
	});

	test.each([
		["conservative", false],
		["exact", true],
	])(
		"loops keep their place while they nest, recurse and collect with %s roots",
		(_, exact) => {
			agreeWithNode(
				PLACES_OF_LOOPS,
				{ MAL_GC_STRESS: "1", MAL_GC_VERIFY: "1" },
				[[]],
				undefined,
				exact,
			);
		},
	);

	test("an array nothing else holds is collected once its loop or pattern ended, while the function goes on", () => {
		const space = workspace(`
			const buffers = () => Array.from({ length: 8 }, () => new ArrayBuffer(1 << 20));
			function live() {
				globalThis.__mal_collect_garbage();
				return process.memoryUsage().arrayBuffers >> 20;
			}
			function finished() {
				let bytes = 0;
				for (const buffer of buffers()) bytes += buffer.byteLength;
				return live();
			}
			function left() {
				for (const buffer of buffers()) if (buffer.byteLength > 0) break;
				return live();
			}
			function pattern() {
				const [{ byteLength }] = buffers();
				return live();
			}
			console.log([finished(), left(), pattern()].map((count) => count < 3).join());
		`);
		const native = path.join(space.root, "app");
		build(space, native, ["--pack", pack]);
		// A register may still hold the last buffer that was read.
		expect(run(native, [], { MAL_HOST_GC: "1" })).toEqual({
			stdout: "true,true,true\n",
			status: 0,
			signal: null,
		});
	});

	test("object and array patterns with defaults and rest, and rest parameters, agree", () => {
		agreeWithNode(PATTERNS);
	});

	test("named and star reexports observe later writes to a dependency's bindings", () => {
		agreeWithNode(
			{
				"main.js": `import { current, previous, update } from "./public.js"
console.log(current, previous)
update()
console.log(current, previous)
`,
				"public.js": `export { count as current } from "./counter.js"
export * from "./counter.js"
`,
				"counter.js": `let count = 2
var previous
export { count, previous }
export function update() { previous = count; count++ }
`,
			},
			{ MAL_GC_STRESS: "1" },
			[[]],
		);
	});

	test("ESM cycles evaluate dependencies once and expose hoisted functions and var before the entry body", () => {
		agreeWithNode(
			{
				"main.js": `import "./left.js"
import "./right.js"
export var status = "ready"
export function identify() { return "entry" }
console.log("entry", status)
`,
				"left.js": `import "./right.js"
console.log("left")
`,
				"right.js": `import { identify, status } from "./main.js"
import "./left.js"
console.log("right", identify(), status)
`,
			},
			undefined,
			[[]],
		);
	});

	test("a cycle can call a reassigned function binding before its owner evaluates", () => {
		agreeWithNode(
			{
				"main.js": `import "./observer.js"
export function identify() { return "original" }
export function update() { identify = () => "replacement" }
console.log(identify())
`,
				"observer.js": `import { identify, replace } from "./relay.js"
const value = identify
console.log(value())
replace()
`,
				"relay.js": `import { identify as current, update } from "./main.js"
export { current as identify, update as replace }
`,
			},
			undefined,
			[[]],
		);
	});

	test("a discarded import read inside a handler preserves a cross-module TDZ", () => {
		agreeWithNode(
			{
				"main.js": `import "./cycle.js"
let original = 7
export { original as renamed }
console.log("live", original)
`,
				"cycle.js": `import { renamed as local } from "./main.js"
try { local } catch (error) { console.log(error.name, error.message) }
`,
			},
			undefined,
			[[]],
		);
	});

	test("an uncaught read of a constant in a cycle fails before the entry executes", () => {
		const { space, allocated, spillOnly, image } = buildAll({
			"main.js": `import "./second.js"
export const initial = 1
console.log("entry")
`,
			"second.js": `import { initial } from "./main.js"
console.log("dependency")
console.log(initial)
`,
		});
		const outcome = (command: string, args: Array<string>) => {
			const run = spawnSync(command, args, { encoding: "utf8", timeout: RUN_TIMEOUT_MS });
			return {
				stdout: run.stdout,
				status: run.status,
				error: /^(?:Uncaught )?(ReferenceError: .*?)\r?$/m.exec(run.stderr)?.[1],
			};
		};
		const node = outcome(process.execPath, [space.entry]);
		expect(node.status).toBe(1);
		expect(node.error).toContain("before initialization");
		for (const [command, args] of [
			[allocated, []],
			[spillOnly, []],
			[runnerForImage(runners, readFileSync(image)), [image]],
		] as const)
			expect(outcome(command, [...args])).toEqual(node);
	});

	test("class methods, accessors and fields use the derived receiver and new.target", () => {
		agreeWithNode(
			{
				"base.js": `export class Base {
  static label = "base"
  n = 1
  constructor(value) { this.n += value; this.target = new.target.name }
  get doubled() { return this.n * 2 }
  set doubled(value) { this.n = value / 2 }
  describe() { return this.target + ":" + this.doubled }
  static describe() { return this.label }
}
`,
				"main.js": `import { Base } from "./base.js"
let order = ""
function key() { order += "key "; return "extra" }
class Child extends Base {
  static label = order + "child";
  [key()] = this.n + 3
  constructor(value) { super(value); super.doubled = this.doubled + 4 }
  describe() { return super.describe() + ":" + this.extra }
  static describe() { return super.describe() + "!" }
}
class Grandchild extends Child {}
const result = new Grandchild(5)
console.log(result.describe(), Child.describe())
console.log(result instanceof Grandchild, result instanceof Child, result instanceof Base, Base instanceof Child)
console.log(Object.keys(result).join(","), Object.keys(Child.prototype).join(","), new Base(2).target)
`,
			},
			{ MAL_GC_STRESS: "1" },
			[[]],
		);
	});

	test("instanceof invokes a custom hook and preserves the invalid operand error", () => {
		agreeWithNode(
			`
class Checker { static [Symbol.hasInstance](value) { return value === 4 } }
class Point {}
console.log(new Point() instanceof Point, 4 instanceof Checker, 3 instanceof Checker)
try { console.log(0 instanceof 7) } catch (error) { console.log(error.name, error.message) }
`,
			undefined,
			[[]],
		);
	});

	test("private fields keep distinct brands, including on derived instances", () => {
		agreeWithNode(
			`
const outer = 8
class Base {
  #n = outer
  constructor(outer) { this.#n += outer }
  update() { return ++this.#n }
  static owns(value) { return #n in value }
}
class Child extends Base {
  #n = outer * 2
  constructor(outer) { super(outer) }
  read() { return this.#n }
  static owns(value) { return #n in value }
}
const base = new Base(2)
const child = new Child(3)
console.log(base.update(), child.update(), child.read())
console.log(Base.owns(base), Base.owns(child), Child.owns(base), Child.owns(child))
`,
			{ MAL_GC_STRESS: "1" },
			[[]],
		);
	});

	test("class constructor and derived receiver errors match Node", () => {
		agreeWithNode(
			`
class Base {}
class Missing extends Base { constructor() {} }
class Early extends Base { constructor() { console.log(this); super() } }
class Twice extends Base { constructor() { super(); super() } }
class Primitive extends Base { constructor() { return 7 } }
try { Base() } catch (error) { console.log(error.name, error.message) }
try { new Missing() } catch (error) { console.log(error.name, error.message) }
try { new Early() } catch (error) { console.log(error.name, error.message) }
try { new Twice() } catch (error) { console.log(error.name, error.message) }
try { new Primitive() } catch (error) { console.log(error.name, error.message) }
try { class Invalid extends 7 {} } catch (error) { console.log(error.name, error.message) }
function Parent() {}
Parent.prototype = 0
try { class Invalid extends Parent {} } catch (error) { console.log(error.name, error.message) }
`,
			undefined,
			[[]],
		);
	});

	test("new.target is lexical for an arrow and undefined on an ordinary call", () => {
		agreeWithNode(
			`
function Sample() { const target = () => new.target; console.log(target()?.name) }
Sample()
new Sample()
`,
			undefined,
			[[]],
		);
	});

	test("nested closures read and assign a shared binding through their parent", () => {
		agreeWithNode(
			`
function counter(initial) {
  let total = initial
  return () => {
    let calls = 0
    return (step) => { calls++; total += step; return calls + ":" + total }
  }
}
const make = counter(2)
const first = make()
const second = make()
console.log(first(3), second(5), first(-4))
console.log(counter(99)()(1))
`,
			{ MAL_GC_STRESS: "1" },
			[[]],
		);
	});

	test("closures in loop bodies keep per-iteration bindings across mutation and continue", () => {
		agreeWithNode(
			`
function collect() {
  const closures = []
  let shared = 10
  for (let i = 0; i < 5; i++) {
    if (i === 1) continue
    let value = i * 2
    closures.push(() => () => { i += 10; return [i, ++value, shared++] })
  }
  for (const [index, item] of closures.entries()) console.log(index, item()(), item()())
}
collect()
`,
			{ MAL_GC_STRESS: "1" },
			[[]],
		);
	});

	test("a closure created before a declaration sees its TDZ and later initialization", () => {
		agreeWithNode(
			`
function factory() {
  const read = () => () => later
  const get = read()
  try { get() } catch (error) { console.log(error.name, error.message) }
  let later = 7
  return get
}
console.log(factory()())
`,
			undefined,
			[[]],
		);
	});

	test("BigInt literals parse each radix and retain full precision without a global read", () => {
		agreeWithNode(
			`
const mask = 0xff_00n
function wide() { return (1n << 100n) + mask }
console.log(String(wide()), String(-0b11n), String(0o763n ** 2n))
console.log(1n === 1, 1n == 1, 1n < 2, Number(0xffn), Number({ valueOf() { return 16n } }))
try { console.log(+1n) } catch (error) { console.log(error.name, error.message) }
try { console.log(1n + 1) } catch (error) { console.log(error.name, error.message) }
`,
			{ MAL_GC_STRESS: "1" },
			[[]],
		);
	});

	test("switch case declarations share scope with fallthrough and obey their TDZ", () => {
		agreeWithNode(
			`
function select(k) {
  switch (k) {
    case 1:
      const value = "defined"
    case 2:
      return value
    default:
      return "other"
  }
}
function discriminate() {
  const name = "outer"
  switch (name) {
    case typeof name:
      const name = "inner"
      return name
  }
}
console.log(select(1), select(0))
try { select(2) } catch (error) { console.log(error.name, error.message) }
try { discriminate() } catch (error) { console.log(error.name, error.message) }
`,
			undefined,
			[[]],
		);
	});

	test("computed and numeric object keys are evaluated once in order and define own properties", () => {
		agreeWithNode(
			`
const events = []
const accessor = { [Symbol.toPrimitive]() { events.push("key"); return "computed" } }
function value() { events.push("value"); return 8 }
const symbol = Symbol("method")
const obj = {
  [accessor]: value(),
  8: "eight",
  "2": "two",
  [symbol]() { return this.computed },
  get [3]() { return this.computed * 2 },
  set [3](next) { this.computed = next },
  ["__proto__"]: 7
}
console.log(events.join(","), Object.keys(obj).join(","), obj[symbol](), obj[3], obj[symbol].name)
obj[3] = 9
console.log(obj.computed, obj["__proto__"])
`,
			{ MAL_GC_STRESS: "1" },
			[[]],
		);
	});

	test("instance fields read the outer local and parameter at each construction", () => {
		agreeWithNode(
			`
function sample(parameter) {
  let x = 1
  class Box { value = x; input = parameter }
  const first = new Box()
  x = 2
  parameter = 7
  const second = new Box()
  console.log(first.value, first.input, second.value, second.input)
}
sample(5)
`,
			{ MAL_GC_STRESS: "1" },
			[[]],
		);
	});

	test("a static block writes the outer binding before code after the class reads it", () => {
		agreeWithNode(
			`
function sample() {
  let label = "before"
  class Box { static { label = "after" } }
  console.log(Box.name, label)
}
sample()
`,
			undefined,
			[[]],
		);
	});

	test("a class in a loop keeps the iteration binding used by its fields", () => {
		agreeWithNode(
			`
function sample() {
  const constructors = []
  for (let i = 0; i < 3; i++) {
    class Box { value = i }
    constructors.push(Box)
  }
  console.log(constructors.map((Box) => new Box().value).join(","))
}
sample()
`,
			{ MAL_GC_STRESS: "1" },
			[[]],
		);
	});

	test("private methods are shared by instances and reject reassignment", () => {
		agreeWithNode(
			`
class Steps {
  #step(value) { return value + 1 }
  read() { return this.#step }
  run() { return this.#step(3) }
  replace() { this.#step = () => 0 }
}
const first = new Steps()
const second = new Steps()
console.log(first.read() === second.read(), first.read().name, first.run())
try { first.replace() } catch (error) { console.log(error.name, error.message) }
`,
			{ MAL_GC_STRESS: "1" },
			[[]],
		);
	});

	test("named host imports read a file and digest its bytes without exposing globals", () => {
		const directory = mkdtempSync(path.join(tmpdir(), "mal-host-imports-"));
		scratch.push(directory);
		const input = path.join(directory, "sample.txt");
		writeFileSync(input, "ficus\n");
		agreeWithNode(
			`
import { readFileSync as read } from "node:fs"
import { createHash as hash } from "node:crypto"
const input = read(process.argv[2], "utf8")
console.log(input.trim(), hash("sha256").update(input).digest("hex"))
console.log(typeof readFileSync, typeof createHash)
`,
			undefined,
			[[input]],
		);
	});

	test("spread, iteration and construction report the source operand and preserve getter throws", () => {
		agreeWithNode(
			`
const value = 4
try { for (const item of value) console.log(item) } catch (error) { console.log(error.name, error.message) }
try { console.log([...value]) } catch (error) { console.log(error.name, error.message) }
try { console.log(Math.max(...value)) } catch (error) { console.log(error.name, error.message) }
try { value(...[]) } catch (error) { console.log(error.name, error.message) }
try { new value() } catch (error) { console.log(error.name, error.message) }
try { new value(...[]) } catch (error) { console.log(error.name, error.message) }
const explosive = { get [Symbol.iterator]() { throw new RangeError("iterator getter") } }
try { console.log([...explosive]) } catch (error) { console.log(error.name, error.message) }
`,
			undefined,
			[[]],
		);
	});

	test("module bindings that functions read and assign keep one value and their dead zone", () => {
		agreeWithNode(MODULE_STATE);
	});

	test("a stack overflow names the overflowing function at the position Node names", () => {
		agreeWithNode(OVERFLOW);
	});

	test("values a loop that calls nothing keeps in registers survive the collections its polls run", () => {
		// Stress leaves a requested collection pending, so every loop header polls the
		// runtime and every 64th poll collects.
		agreeWithNode(POLLED_LOOP, { MAL_GC_STRESS: "1", MAL_GC_VERIFY: "1" });
	});

	test("precise roots preserve loop and exception locals through collecting calls", () => {
		agreeWithNode(
			`
function grow(seed) {
	let value = { weight: seed }
	let total = 0.5
	for (let step = 0; step < 70; step++) {
		const previous = value
		const use = () => previous.weight
		try {
			const scratch = { step, use }
			if (step % 3 === 0) throw { delta: scratch.use() }
			value = { weight: previous.weight + scratch.step }
		} catch (error) {
			total += error.delta / 2
			value = { weight: use() + 1 }
		}
	}
	return [value.weight, total]
}
console.log(grow(Number(process.argv[2])).join(","))
`,
			{ MAL_GC_STRESS: "1", MAL_GC_VERIFY: "1" },
			[["7"], ["-3"]],
			undefined,
			true,
		);
	});

	test("precise roots stay complete around comparisons, captured writes, exceptions and resumptions", () => {
		agreeWithNode(
			`
async function walk(seed) {
	let kept = { weight: seed }
	let seen = 0
	const grow = () => { kept = { weight: kept.weight + 1 } }
	for (let step = 0; step < 40; step++) {
		const held = { text: "key" + (step % 4) }
		if (held.text === "key" + (step % 3)) seen++
		grow()
		const before = kept
		await step
		try {
			if (step % 5 === 0) throw { delta: before.weight }
		} catch (error) {
			seen += error.delta + held.text.length
		}
	}
	return [kept.weight, seen]
}
walk(Number(process.argv[2])).then((result) => console.log(result.join(",")))
`,
			{ MAL_GC_STRESS: "1", MAL_GC_VERIFY: "1" },
			[["7"], ["-3"]],
			undefined,
			true,
		);
	});

	test("termination stops a loop that calls nothing and runs none of its finally blocks", () => {
		const { allocated, spillOnly, image } = buildAll(SPIN);
		// The pack requests termination with a terminated worker's status 1.
		const watchdog = { MAL_POC_WATCHDOG_MS: "200" };
		const terminated = { stdout: "0\n", status: 1, signal: null };
		expect({
			allocated: run(allocated, ["7"], watchdog),
			spillOnly: run(spillOnly, ["7"], watchdog),
			reference: run(
				runnerForImage(runners, readFileSync(image)),
				[image, "7"],
				watchdog,
			),
		}).toEqual({ allocated: terminated, spillOnly: terminated, reference: terminated });
	});

	describe("exception landing", () => {
		test("preserves a folded local value when a catch conditionally updates it", () => {
			agreeWithNode(
				`function g(x) { if (x) throw 1 }
function f(c) {
  let acc = 0;
  try { acc = acc * 31; g(c); } catch (e) { if (c) acc = 2; }
  return acc;
}
console.log(f(0), f(1));`,
				undefined,
				[[]],
			);
		});
	});

	test("a warmed named read follows own shadowing and inherited getter replacement", () => {
		agreeWithNode(
			`
function read(receiver) { return receiver.value.number; }
class Box {
  #data = { number: 2 };
  get value() { return this.#data; }
}
const box = new Box();
console.log(read(box), read(box));
Object.defineProperty(box, "value", { value: { number: 3 }, configurable: true });
console.log(read(box));
const other = new Box();
console.log(read(other));
Object.defineProperty(Box.prototype, "value", {
  get() { return { number: this === other ? 4 : -1 }; }
});
console.log(read(other), read(other));
`,
			{ MAL_GC_STRESS: "1", MAL_GC_VERIFY: "1" },
			[[]],
		);
	});

	test("a warmed inherited getter still propagates its exception", () => {
		agreeWithNode(
			`
function read(box) { return box.value; }
class Box {
  fail = false;
  get value() {
    if (this.fail) throw new RangeError("getter failed");
    return 7;
  }
}
const box = new Box();
console.log(read(box), read(box));
box.fail = true;
try { read(box); } catch (error) { console.log(error.name, error.message); }
`,
			{ MAL_GC_STRESS: "1", MAL_GC_VERIFY: "1" },
			[[]],
		);
	});

	test("a named method read switches receivers after warming on a builtin", () => {
		agreeWithNode(
			`
function read(receiver) { return receiver.isInteger; }
const original = Number.isInteger;
console.log(read(Number) === original, read(Number) === original);
const other = { isInteger: (value) => value === 1.5 };
console.log(read(other)(1.5), read(Number)(1.5));
`,
			undefined,
			[[]],
		);
	});

	describe("integer-indexed views", () => {
		const indexed = `
function read(view, key) { return view[key] }
function write(view, key, value) { view[key] = value }
`;

		test("numeric element kinds round, narrow and read back at a nonzero byte offset", () => {
			agreeWithNode(
				`${indexed}
const kinds = [
  Int8Array, Uint8Array, Uint8ClampedArray, Int16Array, Uint16Array,
  Int32Array, Uint32Array, Float16Array, Float32Array, Float64Array
]
const values = [-65537, -129, -0, 0.5, 1.5, 2.5, 127.5, 254.5, 255.5,
  65537, 2147483648, 4294967295, 1.00048828125, 1.0000000596046448, NaN, Infinity, -Infinity]
for (const Kind of kinds) {
  const width = Kind.BYTES_PER_ELEMENT
  const buffer = new ArrayBuffer((values.length + 2) * width)
  const view = new Kind(buffer, width, values.length)
  const full = new Kind(buffer)
  for (let i = 0; i < values.length; i++) write(view, i, values[i])
  console.log(Kind.name, full[0], full[values.length + 1])
  for (let i = 0; i < values.length; i++) {
    const result = read(view, i)
    console.log(Object.is(result, -0) ? "-0" : String(result))
  }
}
`,
				undefined,
				[[]],
			);
		});

		test("numeric misses retain coercion while other keys and receivers use property semantics", () => {
			agreeWithNode(
				`${indexed}
const view = new Uint8Array([5, 9])
let coerced = 0
const value = { valueOf() { return ++coerced + 20 } }
const prototype = Object.create(Object.getPrototypeOf(view))
Object.defineProperty(prototype, "01", { get() { return this[1] + 80 } })
Object.setPrototypeOf(view, prototype)
for (const key of [0, -0, -1, 2, 0.25, NaN, "1", "-0", "01"]) {
  console.log(String(key), read(view, key))
  try { write(view, key, value) } catch (error) { console.log(error.name) }
}
console.log(coerced, view[0], view[1], read({ 0: 123 }, 0), read([456], 0), read("abc", 0))
const accessor = { get 0() { return view[0] + 100 } }
console.log(read(accessor, 0))
try { write(view, 100, Symbol()) } catch (error) { console.log(error.name) }
const signed = new BigInt64Array(1)
const unsigned = new BigUint64Array(1)
write(signed, 0, 9223372036854775808n)
write(unsigned, 0, "-1")
console.log(String(read(signed, 0)), String(read(unsigned, 0)))
const whole = new Uint8Array([83, 91, 47])
const narrow = new Uint8Array(whole.buffer, 1, 1)
console.log(read(narrow, 1))
write(narrow, 1, 101)
console.log(whole[2])
`,
				undefined,
				[[]],
			);
		});

		test("a callback can detach the active view and replace its owner's field", () => {
			agreeWithNode(
				`${indexed}
function sweep(owner, change) {
  const first = owner.column
  for (let i = 0; i < 4; i++) {
    if (i === 1) change(owner)
    write(first, i, i + 10)
    console.log(read(first, i), read(owner.column, i))
  }
}
sweep({ column: new Uint8Array(4) }, (owner) => {
  const old = owner.column.buffer.transfer()
  owner.column = new Int32Array(4).fill(new Uint8Array(old)[0] + 50)
})
const view = new Uint8Array([2])
write(view, 0, { valueOf() { view.buffer.transfer(); return 255 } })
console.log(read(view, 0))
`,
				{ MAL_GC_STRESS: "1", MAL_GC_VERIFY: "1" },
				[[]],
			);
		});

		test("a private own data field keeps its view through calls that receive the view", () => {
			agreeWithNode(
				`
function update(view, index) { view[index] += 5 }
function kernel(length) {
  const owner = { column: new Int32Array(1), column: new Uint8Array(length) }
  for (let i = 0; i < length; i++) {
    update(owner.column, i)
    owner.column[i] += i
  }
  return owner.column[length - 1]
}
console.log(kernel(Number(process.argv[2])))
`,
				undefined,
				[["9"], ["513"]],
			);
		});

		test("fixed-length and length-tracking views recheck their extent after shrink and growth", () => {
			agreeWithNode(
				`${indexed}
const buffer = new ArrayBuffer(16, { maxByteLength: 32 })
const fixed = new Int32Array(buffer, 4, 3)
const tracking = new Int32Array(buffer, 4)
for (const bytes of [16, 8, 0, 16, 24]) {
  buffer.resize(bytes)
  console.log(fixed.length, tracking.length, read(fixed, 0), read(tracking, 0))
  write(fixed, 2, 33)
  write(tracking, 3, 44)
  console.log(read(fixed, 2), read(tracking, 2), read(tracking, 3))
}
const shared = new SharedArrayBuffer(4, { maxByteLength: 8 })
const words = new Int32Array(shared)
const alias = new Int32Array(shared)
write(words, 0, 123)
console.log(read(alias, 0), read(words, 1))
shared.grow(8)
write(alias, 1, 456)
console.log(read(words, 1))
`,
				undefined,
				[[]],
			);
		});

		test("a leaf loop can keep the view as the sole root for its backing buffer", () => {
			agreeWithNode(
				`
function kernel(view) {
  const length = view.length | 0
  let sum = 0
  for (let i = 0; i < length; i++) {
    view[i] = i - 257
    sum += view[i]
  }
  return sum
}
console.log(kernel(new Int32Array(Number(process.argv[2]))))
`,
				{ MAL_GC_STRESS: "1", MAL_GC_VERIFY: "1" },
				[["9"], ["513"]],
			);
		});
	});

	describe("private field hints", () => {
		test("a field at the hinted index of another class does not satisfy the private brand", () => {
			agreeWithNode(
				`
class Owner {
  #value = 1
  static read(receiver) { return receiver.#value }
  static write(receiver, value) { receiver.#value = value }
}
class Other {
  #value = 2
  read() { return this.#value }
}
const owner = new Owner()
const other = new Other()
console.log(Owner.read(owner))
Owner.write(owner, { number: 3 })
for (const receiver of [other, Object.create(owner), null, 4]) {
  try { console.log(Owner.read(receiver)) } catch (error) { console.log(error.name) }
  try { Owner.write(receiver, 9); console.log("write succeeded") } catch (error) { console.log(error.name) }
}
console.log(Owner.read(owner).number, other.read())
`,
				{ MAL_GC_STRESS: "1", MAL_GC_VERIFY: "1" },
				[[]],
			);
		});
	});

	describe("ordinary function expressions", () => {
		test("the name refers to the same closure after the outer binding changes", () => {
			agreeWithNode(
				`
				let outer = function self() { return () => self; };
				const copy = outer;
				outer = null;
				console.log(copy.name, copy()() === copy, typeof self);
			`,
				undefined,
				[[]],
			);
		});

		test("the name of a module constant is available on direct calls", () => {
			agreeWithNode(
				`
				const invoke = function self() { return self; };
				console.log(invoke() === invoke);
			`,
				undefined,
				[[]],
			);
		});

		test("writing the private name of a strict function throws at runtime", () => {
			agreeWithNode(
				`
				const invoke = function self() {
					try { self = 1; } catch (error) { console.log(error.name, error.message); }
				};
				invoke();
			`,
				undefined,
				[[]],
			);
		});

		test("writing the private name of a sloppy function leaves the name bound", () => {
			agreeWithNode(
				{
					"main.js": 'import "./sloppy.cjs";',
					"sloppy.cjs": `
					const invoke = function self() {
						console.log(self = 1, self === invoke);
					};
					invoke();
				`,
				},
				undefined,
				[[]],
			);
		});

		test("function expressions have dynamic receivers and are constructible", () => {
			agreeWithNode(
				`
				const object = {value: 42, fn: function (x) { return () => [this.value, x]; }};
				const maker = [function (x) { this.value = x; }][0];
				console.log(object.fn(9)().join(":"), new maker(12).value);
			`,
				undefined,
				[[]],
			);
		});

		test("new.target is retained by an arrow inside a constructor", () => {
			agreeWithNode(
				`
				const make = [function named() {
					if (new.target) this.target = () => new.target;
					else return new.target;
				}][0];
				console.log(make() === undefined, new make().target() === make);
			`,
				undefined,
				[[]],
			);
		});

		test("strict arguments are unmapped and captured by arrows", () => {
			agreeWithNode(
				`
				const fn = [function (x) {
					const read = () => arguments;
					x = 10;
					const args = read();
					console.log(args.length, args[0], args[1], x);
				}][0];
				fn(2, 4);
			`,
				undefined,
				[[]],
			);
		});

		test("mapped arguments and a parameter read each other's writes", () => {
			agreeWithNode(
				{
					"main.js": 'import "./sloppy.cjs";',
					"sloppy.cjs": `
					const fn = [function self(x) {
						x = 10;
						console.log(arguments[0], arguments.callee === self);
						arguments[0] = 20;
						console.log(x);
					}][0];
					fn(2);
				`,
				},
				undefined,
				[[]],
			);
		});

		test("redefining a mapped arguments index can disconnect the parameter", () => {
			agreeWithNode(
				{
					"main.js": 'import "./sloppy.cjs";',
					"sloppy.cjs": `
					const fn = [function (x) {
						Object.defineProperty(arguments, "0", { value: 20, writable: false });
						console.log(x);
						x = 30;
						console.log(Object.getOwnPropertyDescriptor(arguments, "0").value);
					}][0];
					fn(2);
				`,
				},
				undefined,
				[[]],
			);
		});

		test("one sloppy call boxes its primitive receiver once", () => {
			agreeWithNode(
				{
					"main.js": 'import "./sloppy.cjs";',
					"sloppy.cjs": `
					const fn = [function () {
						console.log(this === (() => this)(), typeof this, this.valueOf());
					}][0];
					fn.call(2);
				`,
				},
				undefined,
				[[]],
			);
		});
	});

	describe("nested function declarations", () => {
		test("body declarations are available before their statement and capture their peers", () => {
			agreeWithNode(
				`
				function outer(x) {
					return first();
					function first() { return second(); }
					function second() { return x; }
				}
				console.log(outer(42));
			`,
				undefined,
				[[]],
			);
		});

		test("strict block declarations are hoisted only inside the block", () => {
			agreeWithNode(
				`
				function outer(x) {
					{
						console.log(inner());
						function inner() { return x; }
					}
					console.log(typeof inner);
				}
				outer(42);
			`,
				undefined,
				[[]],
			);
		});

		test("a sloppy block declaration copies its value out when evaluated", () => {
			agreeWithNode(
				{
					"main.js": 'import "./sloppy.cjs";',
					"sloppy.cjs": `
					function outer(enter) {
						console.log(typeof chosen);
						if (enter) {
							console.log(chosen());
							function chosen() { return 42; }
						}
						console.log(typeof chosen);
					}
					outer(false);
					outer(true);
				`,
				},
				undefined,
				[[]],
			);
		});

		test("Annex B preserves an enclosing lexical binding", () => {
			agreeWithNode(
				{
					"main.js": 'import "./sloppy.cjs";',
					"sloppy.cjs": `
					let chosen = 1;
					{
						{
							function chosen() { return 42; }
							console.log(chosen());
						}
						console.log(chosen);
					}
				`,
				},
				undefined,
				[[]],
			);
		});

		test("switch declarations are instantiated before selecting a case", () => {
			agreeWithNode(
				`
				function outer(x) {
					switch (x) {
						case choose(): return "yes";
						case 2: function choose() { return 1; }
					}
				}
				console.log(outer(1));
			`,
				undefined,
				[[]],
			);
		});
	});
	describe("property store strictness", () => {
		test("frozen stores preserve assignment results in sloppy code and throw in strict code", () => {
			agreeWithNodeInStoreModes(`
				const object = Object.freeze({ value: 3, zero: 0, empty: null });
				const array = Object.freeze([3]);
				let index = 0;
				try { console.log(object.value = 5); } catch (error) { console.log(error.name); }
				try { console.log(array[index] += 2); } catch (error) { console.log(error.name); }
				try { console.log(object.value &&= 5); } catch (error) { console.log(error.name); }
				try { console.log(object.zero ||= 5); } catch (error) { console.log(error.name); }
				try { console.log(object.empty ??= 5); } catch (error) { console.log(error.name); }
				try { console.log(++object.value); } catch (error) { console.log(error.name); }
				try { console.log(array[index]--); } catch (error) { console.log(error.name); }
				console.log(object.value, object.zero, object.empty, array[index]);
			`);
		});

		test("destructuring continues past frozen targets only in sloppy code", () => {
			agreeWithNodeInStoreModes(`
				const object = Object.freeze({ value: 3 });
				let after = 0;
				try {
					[object.value, after] = [5, 6];
					console.log("array", object.value, after);
				} catch (error) { console.log(error.name, after); }
				try {
					({ value: object["value"], after } = { value: 7, after: 8 });
					console.log("object", object.value, after);
				} catch (error) { console.log(error.name, after); }
			`);
		});

		test("frozen loop targets run the body only in sloppy code", () => {
			agreeWithNodeInStoreModes(`
				const object = Object.freeze({ value: 3 });
				try {
					for (object.value in { key: 1 }) console.log("in", object.value);
				} catch (error) { console.log(error.name); }
				try {
					for (object.value of [5]) console.log("of", object.value);
				} catch (error) { console.log(error.name); }
			`);
		});

		test("a warmed store observes a transition to a frozen receiver", () => {
			agreeWithNodeInStoreModes(`
				const object = { value: 0 };
				function write(value) { return object.value = value; }
				for (let i = 1; i <= 8; i++) write(i);
				Object.freeze(object);
				try { console.log(write(9)); } catch (error) { console.log(error.name); }
				console.log(object.value);
			`);
		});

		test("failed ordinary and super stores respect strictness on inherited properties", () => {
			agreeWithNodeInStoreModes(`
				const prototype = Object.defineProperty({}, "value", { value: 3 });
				const object = {
					__proto__: prototype,
					get item() { return 7; },
					write(value) { return super.value = value; },
				};
				try { console.log(object.value = 5); } catch (error) { console.log(error.name); }
				try { console.log(object.write(6)); } catch (error) { console.log(error.name); }
				try { console.log(object.item = 8); } catch (error) { console.log(error.name); }
				console.log(Object.hasOwn(object, "value"), object.value, object.item);
			`);
		});

		test("class definitions are strict within sloppy code", () => {
			agreeWithNodeInStoreModes(`
				const object = Object.freeze({ value: 3 });
				try {
					class Box { static result = (object.value = 5); }
					console.log(Box.result);
				} catch (error) { console.log(error.name); }
				try {
					class Box { result = (object.value = 6); }
					console.log(new Box().result);
				} catch (error) { console.log(error.name); }
				try { console.log(object.value = 7); } catch (error) { console.log(error.name); }
			`);
		});

		test("a primitive receiver rejects an own property store only in strict code", () => {
			agreeWithNodeInStoreModes(`
				try { console.log("s".x = 1); } catch (error) { console.log(error.name); }
				console.log("s".x);
			`);
		});

		test("a setter exception escapes a store in either mode", () => {
			agreeWithNodeInStoreModes(`
				const object = { set value(value) { throw value; } };
				try { object.value = "setter threw"; } catch (error) { console.log(error); }
			`);
		});

		test("a false Proxy set trap rejects the write and throws only in strict code", () => {
			agreeWithNodeInStoreModes(`
				const target = { value: 3 };
				const object = new Proxy(target, {
					set(target, key, value) { console.log(key, value); return false; },
				});
				try { console.log(object.value = 5); } catch (error) { console.log(error.name); }
				console.log(target.value);
			`);
		});
	});

	describe("expression operators and array elisions", () => {
		test("delete removes an own property without reading its getter", () => {
			agreeWithNode(
				`
				const obj = { get key() { console.log("getter"); return 1; } };
				console.log(delete obj.key, Object.hasOwn(obj, "key"));
			`,
				undefined,
				[[]],
			);
		});

		test("delete on an optional member skips the key when its base is nullish", () => {
			agreeWithNode(
				`
				const read = () => { console.log("key"); return "value"; };
				let obj = null;
				console.log(delete obj?.[read()]);
				obj = {value: 1};
				console.log(delete obj?.[read()], Object.hasOwn(obj, "value"));
			`,
				undefined,
				[[]],
			);
		});

		test("strict delete throws for a non-configurable own property", () => {
			agreeWithNode(
				`
				const object = {};
				Object.defineProperty(object, "x", { value: 1 });
				try { delete object.x; } catch (error) { console.log(error.name); }
			`,
				undefined,
				[[]],
			);
		});

		test("delete of a super reference evaluates the key without coercing it", () => {
			agreeWithNode(
				`
				class Parent {}
				class Child extends Parent {
					remove() {
						const key = () => {
							console.log("key");
							return { toString() { console.log("coerce"); return "value"; } };
						};
						try { delete super[key()]; } catch (error) { console.log(error.name); }
					}
				}
				new Child().remove();
			`,
				undefined,
				[[]],
			);
		});

		test("sloppy delete returns false for a non-configurable own property", () => {
			agreeWithNode(
				{
					"main.js": 'import "./sloppy.cjs";',
					"sloppy.cjs": `console.log(delete "x".length);`,
				},
				undefined,
				[[]],
			);
		});

		test("sloppy identifier delete distinguishes global properties and local bindings", () => {
			agreeWithNode(
				{
					"main.js": 'import "./sloppy.cjs";',
					"sloppy.cjs": `
					globalThis.exampleDelete = 42;
					let local = 1;
					console.log(delete exampleDelete, typeof exampleDelete, delete local, local);
				`,
				},
				undefined,
				[[]],
			);
		});

		test("void evaluates its operand and produces undefined", () => {
			agreeWithNode(
				`
				const object = { get value() { console.log("read"); return 2; } };
				console.log(void object.value);
			`,
				undefined,
				[[]],
			);
		});

		test("a sequence evaluates operands from left to right and yields the last value", () => {
			agreeWithNode(
				`
				const step = (x) => { console.log(x); return x; };
				console.log((step(1), step(2), step(3)));
			`,
				undefined,
				[[]],
			);
		});

		test("in checks inherited properties without calling getters", () => {
			agreeWithNode(
				`
				const parent = { get name() { console.log("getter"); } };
				const object = Object.create(parent);
				console.log("name" in object, "missing" in object);
			`,
				undefined,
				[[]],
			);
		});

		test("in checks the right operand before coercing the left operand", () => {
			agreeWithNode(
				`
				const key = { toString() { console.log("coerce"); return "x"; } };
				const right = () => { console.log("right"); return 1; };
				try { console.log(key in right()); } catch (error) { console.log(error.name); }
			`,
				undefined,
				[[]],
			);
		});

		test("logical assignment evaluates the right side only for a matching value", () => {
			agreeWithNode(
				`
				let a = 0, b = 5, c = false, d = null;
				const right = (x) => { console.log("right", x); return x; };
				console.log(a &&= right(1), b ||= right(2), c ??= right(3), d ??= right(4));
				console.log(a ||= right(5), b &&= right(6), c, d);
			`,
				undefined,
				[[]],
			);
		});

		test("a logical assignment errors on an immutable binding only when it stores", () => {
			agreeWithNode(
				`
				const filled = 42;
				const empty = null;
				console.log(filled ??= 0);
				try { empty ??= (console.log("right"), 1); } catch (error) { console.log(error.name); }
			`,
				undefined,
				[[]],
			);
		});

		test("logical assignment reads and writes through one evaluation of its object and key", () => {
			agreeWithNode(
				`
				const obj = { get value() { console.log("get"); return null; },
					set value(x) { console.log("set", x); } };
				const base = () => { console.log("base"); return obj; };
				const key = () => { console.log("key"); return "value"; };
				console.log(base()[key()] ??= (console.log("right"), 42));
			`,
				undefined,
				[[]],
			);
		});

		test("a declaration named constructor links like other functions", () => {
			agreeWithNode(
				`
				function constructor() { return 42; }
				console.log(constructor());
			`,
				undefined,
				[[]],
			);
		});

		test("array holes increase length and remain absent across spread and trailing positions", () => {
			agreeWithNode(
				`
				const items = [, 1, , ...[2], , 3, ,];
				console.log(items.length, Object.keys(items).join(":"), items[2], items[4]);
			`,
				undefined,
				[[]],
			);
		});
	});
	describe("literal evaluation and module metadata", () => {
		test("string literals keep unpaired UTF-16 code units", () => {
			agreeWithNode(
				String.raw`
				const text = "\uD800x\uDC00\uD83D\uDE80";
				console.log(text.length, text.charCodeAt(0), text.charCodeAt(2), text.codePointAt(3));
			`,
				undefined,
				[[]],
			);
		});

		test("an unpaired code unit can name a property in a literal and a binding pattern", () => {
			agreeWithNode(
				String.raw`
				const object = { "\uD800": 42 };
				const { "\uD800": value } = object;
				console.log(Object.keys(object)[0].charCodeAt(0), value, object["\uD800"]);
			`,
				undefined,
				[[]],
			);
		});

		test("a regexp literal uses the intrinsic constructor and retains its flags", () => {
			agreeWithNode(
				`
				const RegExp = () => { throw new Error("local constructor"); };
				const pattern = /a+[b-d]/gi;
				console.log(pattern.source, pattern.flags, pattern.test("AAc"), typeof RegExp);
			`,
				undefined,
				[[]],
			);
		});

		test("each evaluation of a regexp literal starts with a fresh lastIndex", () => {
			agreeWithNode(
				`
				const regex = () => /a/g;
				const first = regex();
				first.test("a");
				const second = regex();
				console.log(first === second, first.lastIndex, second.lastIndex);
			`,
				undefined,
				[[]],
			);
		});

		test("for-in visits integer keys before string keys and suppresses shadowed prototype keys", () => {
			agreeWithNode(
				`
				const parent = { inherited: 1, hidden: 1, own: 1 };
				const object = Object.create(parent);
				object.own = 1;
				object[10] = 1;
				object[2] = 1;
				Object.defineProperty(object, "hidden", { value: 1 });
				const keys = [];
				for (const key in object) keys.push(key);
				console.log(keys.join(":"));
			`,
				undefined,
				[[]],
			);
		});

		test("for-in skips a key deleted before visiting it", () => {
			agreeWithNode(
				`
				const object = { first: 1, removed: 2, last: 3 };
				const keys = [];
				for (const key in object) {
					keys.push(key);
					if (key === "first") delete object.removed;
				}
				console.log(keys.join(":"));
			`,
				undefined,
				[[]],
			);
		});

		test("for-in allocates a fresh lexical binding for each iteration", () => {
			agreeWithNode(
				`
				const read = [];
				for (let key in { first: 1, second: 2 }) read.push(() => key);
				console.log(read[0](), read[1]());
			`,
				undefined,
				[[]],
			);
		});

		test("reading a later module constant throws when its initializer runs", () => {
			agreeWithNode(
				{
					"main.js": `import("./fail.js").catch(error => console.log(error.name, error.message));`,
					"fail.js": "const A = B + 1; const B = 2; console.log(A);",
				},
				undefined,
				[[]],
			);
		});

		test("for-of assigns a hoisted var binding", () => {
			agreeWithNode(
				`
				function run() {
					console.log(typeof last);
					const get = () => last;
					for (var last of [4, 9]) console.log(get());
					console.log(last);
				}
				run();
			`,
				undefined,
				[[]],
			);
		});

		test("a tagged template preserves a separate frozen strings object at each site", () => {
			agreeWithNode(
				"const tag = (strings) => strings; " +
					"const first = () => tag`abc`; const other = () => tag`abc`; " +
					"const value = first(); console.log(value === first(), value === other(), " +
					"Object.isFrozen(value), Object.isFrozen(value.raw));",
				undefined,
				[[]],
			);
		});

		test("a tag receives its member receiver, raw escape, and substitutions", () => {
			agreeWithNode(
				"const object = { tag(parts, value) { " +
					"console.log(this === object, parts[0], JSON.stringify(parts.raw[0]), value); } }; " +
					"object.tag`\\xG${42}`;",
				undefined,
				[[]],
			);
		});

		test("parenthesizing an optional member tag retains its receiver", () => {
			agreeWithNode(
				"const target = { tag() { console.log(this === target); } }; " +
					"(target?.tag)`x`;",
				undefined,
				[[]],
			);
		});

		test("import.meta has one mutable null-prototype object per module", () => {
			agreeWithNode(
				{
					"main.js": `
					import { child } from "./dep.mjs";
					const original = import.meta;
					original.sample = 42;
					console.log(Object.keys(original).join(":"), Object.getPrototypeOf(original) === null);
					console.log(import.meta === original, import.meta !== child(), child() === child());
					console.log(import.meta.main, child().main, import.meta.sample);
				`,
					"dep.mjs": "export const child = () => import.meta;",
				},
				undefined,
				[[]],
			);
		});

		test("import.meta names and resolves relative to the original source file", () => {
			agreeWithNode(
				{
					"main.js": 'import "./space file.mjs";',
					"space file.mjs": `
					console.log(import.meta.url, import.meta.filename, import.meta.dirname);
					console.log(import.meta.resolve("./other file.mjs"), import.meta.resolve("fs"));
					console.log(new URL("./other file.mjs", import.meta.url).href);
				`,
				},
				undefined,
				[[]],
			);
		});
		test("import.meta resolves bare packages and package import patterns", () => {
			agreeWithNode(
				{
					"package.json": JSON.stringify({
						type: "module",
						imports: { "#asset/*": "./assets/*" },
					}),
					"main.js": `
					console.log(import.meta.resolve("example-pack"));
					const specifier = "#asset/" + process.argv[2];
					console.log(import.meta.resolve(specifier));
				`,
					"node_modules/example-pack/package.json": JSON.stringify({
						exports: "./index.mjs",
					}),
					"node_modules/example-pack/index.mjs": "export {};",
				},
				undefined,
				[["missing.json"]],
			);
		});
	});

	describe("generators", () => {
		test("parameters initialize at invocation and the body waits for next", () => {
			agreeWithNode(
				`
const steps = [];
function* parcels(item = steps.push("parameter")) {
  steps.push("body");
  return item;
}
const parcelsHere = parcels();
console.log(steps.join());
console.log(JSON.stringify(parcelsHere.next(7)), steps.join());
`,
				undefined,
				[[]],
			);
		});

		test("generator methods keep their receiver and inherit the function's instance prototype", () => {
			agreeWithNode(
				`
class Shelf {
  *items() { yield this.item; }
}
const shelf = new Shelf();
shelf.item = "label";
const items = shelf.items();
console.log(Object.getPrototypeOf(items) === Shelf.prototype.items.prototype);
console.log(items[Symbol.iterator]() === items, items.next().value);
try { new Shelf.prototype.items(); } catch (error) { console.log(error.name); }
`,
				undefined,
				[[]],
			);
		});

		test("live locals and sent values survive repeated yields under GC stress", () => {
			agreeWithNode(
				`
function* labels(item) {
  const format = (index) => item.name + index;
  let total = 0;
  for (let index = 0; index < 3; index++) total += yield {label: format(index), total};
  return total;
}
const iterator = labels({name: "shelf"});
console.log(JSON.stringify([iterator.next(), iterator.next(3), iterator.next(4), iterator.next(5)]));
`,
				{ MAL_GC_STRESS: "1", MAL_GC_VERIFY: "1" },
				[[]],
			);
		});

		test("a return remains pending through a yield in finally", () => {
			agreeWithNode(
				`
function* parcels() {
  try { yield "open"; } finally { yield "closing"; }
}
const iterator = parcels();
console.log(JSON.stringify([iterator.next(), iterator.return("sealed"), iterator.next("ignored")]));
`,
				undefined,
				[[]],
			);
		});

		test("a throw reaches the enclosing catch after a yield in finally", () => {
			agreeWithNode(
				`
function* parcels() {
  try {
    try { yield "open"; } finally { yield "closing"; }
  } catch (reason) { return reason; }
}
const iterator = parcels();
console.log(JSON.stringify([iterator.next(), iterator.throw("torn"), iterator.next()]));
`,
				undefined,
				[[]],
			);
		});

		test("re-entering a running generator throws and closes an uncaught activation", () => {
			agreeWithNode(
				`
function* parcels() { iterator.next(); }
const iterator = parcels();
try { iterator.next(); } catch (error) { console.log(error.name); }
console.log(JSON.stringify(iterator.next()));
`,
				undefined,
				[[]],
			);
		});

		test("yield star passes through inner results and forwards every completion", () => {
			agreeWithNode(
				`
const log = [];
const packet = { get done() { log.push("done"); return false; }, get value() { log.push("value"); return 7; } };
const source = {
  [Symbol.iterator]() { return this; },
  next(value) { log.push("next", arguments.length, value); return packet; },
  throw(value) { log.push("throw", value); return packet; },
  return(value) { log.push("return", value); return {done: true, value: "closed"}; }
};
function* labels() { return yield* source; }
const iterator = labels();
console.log(iterator.next("ignored") === packet, iterator.next("sent") === packet, iterator.throw("torn") === packet);
console.log(JSON.stringify(iterator.return("close")), JSON.stringify(log));
`,
				undefined,
				[[]],
			);
		});

		test("yield star closes an inner iterator with no throw method", () => {
			agreeWithNode(
				`
const inner = {
  [Symbol.iterator]() { return this; },
  next() { return {value: 7}; },
  return() { console.log("close", arguments.length); return {}; }
};
function* outer() { yield* inner; }
const iterator = outer();
iterator.next();
try { iterator.throw("broken"); } catch (error) { console.log(error.name); }
`,
				undefined,
				[[]],
			);
		});

		test("synchronous consumers use the generator iterator protocol", () => {
			agreeWithNode(
				`
function* parcels() { yield "blue"; yield "gold"; }
const [first, ...rest] = parcels();
let sequence = "";
for (const item of parcels()) sequence += item;
console.log(first, rest.join(), sequence, [...parcels()].join(), Array.from(parcels()).join());
`,
				undefined,
				[[]],
			);
		});

		test("async generator requests settle in queue order", () => {
			agreeWithNode(
				`
async function* parcels() {
  yield Promise.resolve("first");
  yield (await Promise.resolve("second")).toUpperCase();
  return Promise.resolve("sealed");
}
const iterator = parcels();
Promise.all([iterator.next(), iterator.next(), iterator.next(), iterator.next()])
  .then(values => console.log(JSON.stringify(values)));
`,
				undefined,
				[[]],
			);
		});

		test("async yield star preserves a promise supplied as an asynchronous iterator value", () => {
			agreeWithNode(
				`
const label = Promise.resolve("blue");
const source = {
  [Symbol.asyncIterator]() { return this; },
  next() { return { value: label }; },
};
async function* parcels() { yield* source; }
parcels().next().then(item => console.log(item.value === label));
`,
				undefined,
				[[]],
			);
		});

		test("async yield star forwards a rejected return operand to throw", () => {
			const { allocated, spillOnly, image } = buildAll(`
const source = {
  [Symbol.asyncIterator]() { return this; },
  next() { return { value: "blue" }; },
  throw(reason) { return { done: true, value: reason }; },
};
async function* parcels() { return yield* source; }
const iterator = parcels();
iterator.next()
  .then(() => iterator.return(Promise.reject("torn")))
  .then(item => console.log(item.value, item.done));
`);
			const runner = runnerForImage(runners, readFileSync(image));
			const expected = { stdout: "torn true\n", status: 0, signal: null };
			expect(run(allocated, [])).toEqual(expected);
			expect(run(spillOnly, [])).toEqual(expected);
			expect(run(runner, [image])).toEqual(expected);
		});

		test("for await unwraps promises yielded by a synchronous iterator", () => {
			agreeWithNode(
				`
function* parcels() { yield Promise.resolve("blue"); yield "gold"; }
async function open() {
  let sequence = "";
  for await (const item of parcels()) sequence += item;
  console.log(sequence);
}
open();
`,
				undefined,
				[[]],
			);
		});

		test("breaking for await waits for an asynchronous iterator's return", () => {
			agreeWithNode(
				`
async function* parcels() {
  try { yield "blue"; } finally { console.log(await Promise.resolve("closing")); }
}
async function open() {
  for await (const item of parcels()) {
    console.log(item);
    break;
  }
  console.log("closed");
}
open();
`,
				undefined,
				[[]],
			);
		});
		test("for await preserves a body throw when closing rejects", () => {
			agreeWithNode(
				`
const source = {
  [Symbol.asyncIterator]() { return this; },
  next() { return { value: "blue" }; },
  return() { console.log("closing"); return Promise.reject("close"); },
};
async function open() {
  try {
    for await (const ignored of source) throw "body";
  } catch (reason) { console.log(reason); }
}
open();
`,
				undefined,
				[[]],
			);
		});
	});

	describe("async functions", () => {
		test("awaits interleave with promise reactions in Node's order", () => {
			agreeWithNode(
				`
const log = []
const ready = Promise.resolve()
async function plain() {
  log.push("plain 1")
  await undefined
  log.push("plain 2")
  await ready
  log.push("plain 3")
}
async function thenable() {
  log.push("thenable 1")
  const value = await { then(resolve) { log.push("then called"); resolve(7) } }
  log.push("thenable " + value)
}
async function forwards() { return Promise.resolve(5) }
async function direct() { return 6 }
plain()
thenable()
forwards().then((value) => log.push("forwards " + value))
direct().then((value) => log.push("direct " + value))
ready.then(() => log.push("tick 1")).then(() => log.push("tick 2"))
  .then(() => log.push("tick 3")).then(() => log.push("tick 4"))
log.push("sync")
setTimeout(() => console.log(log.join("\\n")), 0)
`,
				undefined,
				[[]],
			);
		});

		test("returns, throws and breaks pass through finally blocks that await", () => {
			agreeWithNode(
				`
const steps = []
async function overrides() {
  try { return "try" } finally { await null; steps.push("finally ran") }
}
async function rethrows() {
  try { await Promise.reject(new TypeError("first")) } finally { steps.push("cleanup"); await 1 }
}
async function replaces() {
  try { throw new Error("inner") }
  catch (error) { await 0; throw new RangeError("wrapped " + error.message) }
  finally { steps.push("replaces finally") }
}
async function exits() {
  for (let i = 0; i < 5; i++) {
    try {
      if (i === 2) break
      await i
      steps.push("loop " + i)
    } finally { steps.push("loop finally " + i) }
  }
  return "done"
}
const report = (label) => [
  (value) => steps.push(label + " fulfilled " + value),
  (error) => steps.push(label + " rejected " + error.name + ": " + error.message),
]
overrides().then(...report("overrides"))
rethrows().then(...report("rethrows"))
replaces().then(...report("replaces"))
exits().then(...report("exits"))
setTimeout(() => console.log(steps.join("\\n")), 0)
`,
				undefined,
				[[]],
			);
		});

		test("a throwing parameter default rejects the promise instead of throwing", () => {
			agreeWithNode(
				`
async function configured(value = Number(process.argv[2]) > 0 ? missing.value : 1) {
  return value
}
const pending = configured()
console.log(typeof pending.then)
pending.then((value) => console.log("fulfilled", value), (error) => console.log("rejected", error.name))
`,
				undefined,
				[["1"], ["0"]],
			);
		});

		test("closures capture per-iteration bindings and values that live across awaits", () => {
			agreeWithNode(
				`
const readers = []
async function collect(count) {
  let shared = 0
  const tag = { name: "batch" }
  for (let i = 0; i < count; i++) {
    const label = "item " + i
    await null
    shared += i
    readers.push(() => label + " of " + tag.name + " sees " + shared)
  }
  const bump = () => shared++
  await bump()
  return bump
}
collect(Number(process.argv[2])).then((bump) => {
  bump()
  console.log(readers.map((read) => read()).join(", "))
})
`,
				{ MAL_GC_STRESS: "1", MAL_GC_VERIFY: "1" },
				[["3"], ["0"]],
			);
		});

		test("async arrows, methods and class methods keep their receiver across awaits", () => {
			agreeWithNode(
				`
const counter = {
  total: 10,
  async add(amount) {
    await null
    this.total += amount
    const later = async () => { await null; return this.total }
    return later()
  },
}
class Account {
  #balance = 0
  constructor(owner) { this.owner = owner }
  async deposit(amount) {
    const before = this.#balance
    await Promise.resolve()
    this.#balance = before + amount
    return this.owner + " has " + this.#balance
  }
  static async open(owner, amount) {
    const account = new Account(owner)
    await account.deposit(amount)
    return account
  }
}
const square = async (value) => (await value) * (await value)
async function main() {
  console.log(await counter.add(5), counter.total)
  const account = await Account.open("Robin", 4)
  console.log(await account.deposit(3))
  console.log(await square(Promise.resolve(9)))
}
main()
`,
				undefined,
				[[]],
			);
		});

		test("a call that throws before its await rejects or reaches the enclosing catch", () => {
			agreeWithNode(
				`
const fail = (message) => { throw new Error(message) }
async function guarded(input) {
  try {
    await (input > 0 ? fail("inside try") : input)
    return "awaited " + input
  } catch (error) {
    return "caught " + error.message
  }
}
async function unguarded() {
  const value = await fail("unguarded")
  return value
}
guarded(Number(process.argv[2])).then(console.log)
const result = unguarded()
console.log(typeof result.then)
result.catch((error) => console.log("rejected", error.message))
`,
				undefined,
				[["1"], ["0"]],
			);
		});

		test("awaited dynamic imports evaluate a module once and catch its failure", () => {
			agreeWithNode(
				{
					"main.js": `
globalThis.evaluations = (globalThis.evaluations ?? 0) + 1
export const label = "entry"
async function load() {
  const self = await import("./main.js")
  const again = await import("./main.js")
  console.log(self === again, self.label, globalThis.evaluations)
  try {
    await import("./fail.js")
  } catch (error) {
    console.log("caught", error.message)
  }
  const { answer } = await import("./answer.js")
  return answer
}
load().then((answer) => console.log("answer", answer))
console.log("sync")
`,
					"fail.js": 'throw new Error("broken module")',
					"answer.js": "export const answer = 42",
				},
				undefined,
				[[]],
			);
		});

		test("async functions and methods are not constructors and have no prototype property", () => {
			agreeWithNode(
				`
async function declared(a, b = 1) {}
const expression = async function () {}
const holder = { async method() {} }
class Owner { async run() {} }
for (const fn of [declared, expression, holder.method, Owner.prototype.run]) {
  let constructed = "constructed"
  try { new fn() } catch (error) { constructed = error.name }
  console.log(fn.name, fn.length, fn.constructor.name, Object.hasOwn(fn, "prototype"), constructed)
}
`,
				undefined,
				[[]],
			);
		});

		test("async function expressions keep their name, arguments and hoisted bindings across awaits", () => {
			agreeWithNode(
				`
const named = async function twice(value) {
  const first = await value
  return typeof twice + " " + first * 2 + " " + arguments.length
}
function outer(label) {
  async function inner(delay) {
    var hoisted = label
    await null
    return hoisted + ":" + delay + ":" + [...arguments].join("+")
  }
  return inner
}
async function main() {
  console.log(await named(Promise.resolve(Number(process.argv[2])), "extra"))
  console.log(await outer("box")(4, 5))
  console.log(await (async function () { return "anonymous" })())
}
main()
`,
				undefined,
				[["21"], ["abc"]],
			);
		});

		test("awaits inside operands, switch discriminants and loops keep partial results", () => {
			agreeWithNode(
				`
const later = (value) => new Promise((resolve) => setTimeout(() => resolve(value), 0))
async function operands(input) {
  const parts = [1, await 2, 3]
  const record = { first: await later("x"), second: parts.length }
  const sum = (await 4) + (await later(5)) * 2
  const chosen = input > 0 ? await "positive" : await "other"
  const fallback = (await null) ?? (await "default")
  const largest = Math.max(await 3, parts[0], await later(input))
  return [parts.join(","), record.first, record.second, sum, chosen, fallback, largest].join(" ")
}
async function branch(kind) {
  switch (await kind) {
    case "one": return 1
    case "two": { const value = await later(2); return value }
    default: return -1
  }
}
async function iterate() {
  const seen = []
  for (const letter of ["p", "q", "r"]) seen.push(await letter)
  const closing = {
    [Symbol.iterator]() {
      let step = 0
      return { next: () => ({ value: step, done: step++ > 3 }), return: () => { seen.push("closed"); return {} } }
    },
  }
  for (const value of closing) {
    await null
    if (value === 2) break
    seen.push(value)
  }
  let count = 0
  while ((await count) < 3) count++
  seen.push(count)
  return seen.join(" ")
}
async function main() {
  console.log(await operands(Number(process.argv[2])))
  console.log(await branch("one"), await branch("two"), await branch("three"))
  console.log(await iterate())
  let total = 0
  for (let i = 0; i < 2000; i++) total += await i
  console.log(total)
}
main()
`,
				undefined,
				[["7"], ["-3"], ["abc"]],
			);
		});
	});
	describe("unhandled rejections", () => {
		const failsAfterAwait = `async function fails(label) {
  await null
  throw new TypeError(label + " thrown after await")
}
console.log("start")
`;

		test.each([
			[
				"a Node module",
				`import { EventEmitter } from "node:events"
const emitter = new EventEmitter()
emitter.on("ready", (label) => fails(label))
${failsAfterAwait}emitter.emit("ready", "job")
`,
			],
			[
				"setImmediate next to web timers",
				`${failsAfterAwait}setTimeout(() => setImmediate(() => fails("job")), 0)\n`,
			],
		])(
			"a program that uses %s exits as Node does and names the reason",
			(_use, source) => {
				const built = buildAll(source);
				const node = report(process.execPath, [built.space.entry]);
				const reason = node.stderr.split("\n").find((line) => /^[A-Z]\w*: /.test(line));
				expect(reason, node.stderr).toBeDefined();
				for (const [mode, product] of Object.entries(runProducts(built))) {
					expect({ status: product.status, stdout: product.stdout }, mode).toEqual({
						status: node.status,
						stdout: node.stdout,
					});
					expect(product.stderr, mode).toContain(reason);
				}
			},
		);

		test.each([
			["no host API", 'Promise.reject(new Error("unobserved"))'],
			["only web timers", 'setTimeout(() => Promise.reject(new Error("unobserved")), 0)'],
			[
				"only Web APIs",
				'new AbortController()\nnew Response("x").text().then(() => Promise.reject(new Error("unobserved")))',
			],
		])(
			"a program that uses %s reports the rejection and exits with status 0",
			(_use, rejection) => {
				const built = buildAll(`console.log("start")\n${rejection}\n`);
				for (const [mode, product] of Object.entries(runProducts(built))) {
					expect({ status: product.status, stdout: product.stdout }, mode).toEqual({
						status: 0,
						stdout: "start\n",
					});
					expect(product.stderr, mode).toContain(
						"Uncaught (in promise) Error: unobserved",
					);
				}
			},
		);
	});
	describe("top-level await", () => {
		const settleLater = (value: string) =>
			`await new Promise((resolve) => setTimeout(() => resolve(${value}), 2))`;

		test("an entry body resumes after each await with its bindings and closures intact", () => {
			agreeWithNode(
				`
let count = Number(process.argv[2])
const read = () => count
console.log("before", read())
count += ${settleLater("10")}
Promise.resolve().then(() => console.log("job before the next await"))
console.log("after", read(), await 5)
for (let index = 0; index < 3; index++) count += await index
console.log("loop", read())
`,
				undefined,
				[["7"], ["abc"]],
			);
		});

		test("importers wait for an awaiting dependency while sync siblings run first", () => {
			agreeWithNode(
				{
					"main.js": `import { slow } from "./slow.js"
import "./second.js"
import { quick } from "./quick.js"
console.log("main", slow, quick)
`,
					"slow.js": `console.log("slow start")
${settleLater('"late"')}
console.log("slow end")
export const slow = "slow"
`,
					"second.js": `console.log("second start")
await null
console.log("second end")
`,
					"quick.js": `console.log("quick")
export const quick = "quick"
`,
				},
				undefined,
				[[]],
			);
		});

		test("a for await loop alone makes its module finish before its importer", () => {
			agreeWithNode(
				{
					"main.js": `import { total } from "./sum.js"
console.log("main", total)
`,
					"sum.js": `async function* ticks() {
  for (let index = 1; index <= 3; index++) yield ${settleLater("index")}
}
export let total = 0
for await (const tick of ticks()) {
  total += tick
  console.log("tick", tick)
}
`,
				},
				undefined,
				[[]],
			);
		});

		test("an exported binding written after an await is live in its importer", () => {
			agreeWithNode(
				{
					"main.js": `import { count, describe } from "./counter.js"
console.log("main", count, describe())
`,
					"counter.js": `export let count = 0
let stage = "before"
count++
await Promise.resolve()
stage = "after"
count++
export function describe() { return stage + ":" + count }
`,
				},
				undefined,
				[[]],
			);
		});

		test("an importer of a reexport waits for the awaiting module behind it", () => {
			agreeWithNode(
				{
					"main.js": `import { slow } from "./reexport.js"
console.log("main", slow)
`,
					"reexport.js": 'export { slow } from "./slow.js"\n',
					"slow.js": `console.log("slow start")
${settleLater('"late"')}
console.log("slow end")
export const slow = "slow"
`,
				},
				undefined,
				[[]],
			);
		});

		test("a cycle through an awaiting module evaluates each module once in Node's order", () => {
			agreeWithNode(
				{
					"main.js": `import { a } from "./a.js"
console.log("main", a())
`,
					"a.js": `import { b } from "./b.js"
console.log("a start")
await null
export function a() { return "a+" + b }
console.log("a end")
`,
					"b.js": `import { a } from "./a.js"
console.log("b", typeof a)
export const b = "b"
`,
				},
				undefined,
				[[]],
			);
		});

		/**
		 * A worker that imports the barrel back runs while the barrel is still evaluating,
		 * so it sets the flag before the barrel reaches the module that awaits it. Waiting
		 * on that module from the worker would never settle.
		 */
		const cycleThroughBarrel = (barrel: string) => ({
			"barrel.js": barrel,
			"worker.js": `import "./barrel.js"
globalThis.ready = true
console.log("worker")
export const label = "worker"
`,
			"gate.js": `await (globalThis.ready ? 0 : new Promise(() => {}))
console.log("gate open")
export const gate = "open"
`,
		});

		test("a cycle back into a module without a body runs before that module's later imports", () => {
			agreeWithNode(
				{
					"main.js": `import "./barrel.js"
console.log("main")
`,
					...cycleThroughBarrel(`import "./worker.js"
import "./gate.js"
`),
				},
				undefined,
				[[]],
			);
		});

		test("a cycle back into a reexport-only module runs before that module's later reexports", () => {
			agreeWithNode(
				{
					"main.js": `import { label, gate } from "./barrel.js"
console.log("main", label, gate)
`,
					...cycleThroughBarrel(`export * from "./worker.js"
export * from "./gate.js"
`),
				},
				undefined,
				[[]],
			);
		});

		test("a dynamic import of a module without a body keeps its cycle's evaluation order", () => {
			agreeWithNode(
				{
					"main.js": `console.log("main start")
await import("./barrel.js")
console.log("main end", globalThis.ready)
`,
					...cycleThroughBarrel(`import "./worker.js"
import "./gate.js"
`),
				},
				undefined,
				[[]],
			);
		});

		test("a dynamic import of an awaiting module resolves once its body finishes and evaluates it once", () => {
			agreeWithNode(
				{
					"main.js": `console.log("main start")
const first = import("./lazy.js")
const second = import("./lazy.js")
first.then((namespace) => console.log("main got", namespace.value))
Promise.all([first, second]).then(([one, other]) => console.log("same", one === other))
Promise.resolve().then(() => console.log("main job"))
console.log("main end")
`,
					"lazy.js": `console.log("lazy start")
${settleLater('"x"')}
export const value = "lazy"
console.log("lazy end")
`,
				},
				undefined,
				[[]],
			);
		});

		test("an awaiting entry imports CommonJS modules statically and dynamically", () => {
			agreeWithNode(
				{
					"main.js": `import config from "./config.cjs"
import { slow } from "./slow.js"
console.log("main", config.name, slow)
const { helper } = await import("./helper.cjs")
console.log("helper", helper())
`,
					"config.cjs": `console.log("config")
module.exports = { name: "fictional-app" }
`,
					"helper.cjs": `console.log("helper loads")
exports.helper = () => "helped"
`,
					"slow.js": `console.log("slow start")
await null
export const slow = "slow"
`,
				},
				undefined,
				[[]],
			);
		});

		test("a failing dynamic import of an awaiting module rejects every import with one error", () => {
			agreeWithNode(
				{
					"main.js": `const errors = []
for (let attempt = 0; attempt < 2; attempt++) {
  try {
    await import("./bad.js")
  } catch (error) {
    errors.push(error)
  }
}
console.log(errors.length, errors[0].message, errors[0] === errors[1])
`,
					"bad.js": `console.log("bad evaluates once")
await null
throw new Error("lazy failure")
`,
				},
				undefined,
				[[]],
			);
		});

		test("suspended module evaluations survive a collection at every allocation", () => {
			agreeWithNode(
				{
					"main.js": `import { slow } from "./slow.js"
const { value } = await import("./lazy.js")
console.log("main", slow, value)
`,
					"slow.js": `const pending = [{ label: "kept" }]
${settleLater('"late"')}
export const slow = pending[0].label
`,
					"lazy.js": `await null
export const value = ["lazy"].join("")
`,
				},
				{ MAL_GC_STRESS: "1", MAL_GC_VERIFY: "1" },
				[[]],
			);
		});

		test("a dependency's rejection exits with status 1, names the reason and skips its importers", () => {
			const built = buildAll({
				"main.js": `import "./ok.js"
import "./bad.js"
console.log("main never runs")
`,
				"ok.js": 'console.log("ok")\n',
				"bad.js": `setTimeout(() => console.log("dropped timer"), 50)
console.log("bad start")
${settleLater("undefined")}
throw new RangeError("dependency failed")
`,
			});
			const node = report(process.execPath, [built.space.entry]);
			expect(node.status).toBe(1);
			for (const [mode, product] of Object.entries(runProducts(built))) {
				expect({ status: product.status, stdout: product.stdout }, mode).toEqual({
					status: node.status,
					stdout: node.stdout,
				});
				expect(product.stderr, mode).toContain("RangeError: dependency failed");
			}
		});

		test("an entry await that never settles exits with status 13 and warns", () => {
			const built = buildAll('console.log("start")\nawait new Promise(() => {})\n');
			const node = report(process.execPath, [built.space.entry]);
			expect(node.status).toBe(13);
			for (const [mode, product] of Object.entries(runProducts(built))) {
				expect({ status: product.status, stdout: product.stdout }, mode).toEqual({
					status: node.status,
					stdout: node.stdout,
				});
				expect(product.stderr, mode).toContain(
					"Warning: Detected unsettled top-level await at file://",
				);
			}
		});
	});
	describe("import defer", () => {
		/** Node parses `import defer` only behind V8's flag for the proposal. */
		const agreeWithDeferringNode = (files: Record<string, string>) =>
			agreeWithNode(files, undefined, [[]], undefined, false, ["--js-defer-import-eval"]);

		test("a deferred module evaluates once, when an export is first read", () => {
			agreeWithDeferringNode({
				"main.js": `import defer * as later from "./later.js"
console.log("main start")
console.log(later.value, later.value)
`,
				"later.js": `console.log("later evaluates")
export const value = "ready"
`,
			});
		});

		test("symbol keys and then leave a deferred module unevaluated", () => {
			agreeWithDeferringNode({
				"main.js": `import defer * as later from "./later.js"
console.log(Object.prototype.toString.call(later), later.then, later[Symbol.iterator], "then" in later)
console.log("main")
console.log(later.value)
`,
				"later.js": `console.log("later evaluates")
export const value = "ready"
`,
			});
		});

		test("an import defer evaluates the module's top-level-await dependencies before its importer", () => {
			agreeWithDeferringNode({
				"main.js": `import defer * as later from "./later.js"
import "./other.js"
console.log("main", later.value)
`,
				"later.js": `import "./slow.js"
console.log("later")
export const value = "later value"
`,
				"slow.js": `console.log("slow start")
await new Promise((resolve) => setTimeout(resolve, 2))
console.log("slow end")
`,
				"other.js": 'console.log("other")\n',
			});
		});

		test("a deferred module's evaluation error is rethrown on every read", () => {
			agreeWithDeferringNode({
				"main.js": `import defer * as broken from "./broken.js"
for (let attempt = 0; attempt < 2; attempt++) {
  try {
    broken.value
  } catch (error) {
    console.log(attempt, error === globalThis.failure, error.message)
  }
}
`,
				"broken.js": `console.log("broken evaluates")
globalThis.failure = new Error("broken")
throw globalThis.failure
export const value = 1
`,
			});
		});

		test("reading a deferred namespace while a module it imports evaluates throws a TypeError", () => {
			agreeWithDeferringNode({
				"main.js": `import "./owner.js"
import defer * as later from "./later.js"
console.log("main", later.value)
`,
				"owner.js": `import defer * as later from "./later.js"
export const name = "owner"
try {
  later.value
} catch (error) {
  console.log("early", error instanceof TypeError)
}
`,
				"later.js": `import { name } from "./owner.js"
console.log("later evaluates", name)
export const value = "later"
`,
			});
		});

		test("an eager import of a deferred module evaluates it in place behind its own namespace", () => {
			agreeWithDeferringNode({
				"main.js": `import defer * as deferred from "./later.js"
import "./between.js"
import * as eager from "./later.js"
console.log("main", deferred === eager, Object.prototype.toString.call(eager), deferred.value === eager.value)
`,
				"between.js": 'console.log("between")\n',
				"later.js": `console.log("later")
export const value = "both"
`,
			});
		});

		test("a worker entry evaluates its deferred import on first read", () => {
			agreeWithDeferringNode({
				"main.js": `import { Worker } from "node:worker_threads"
const worker = new Worker(new URL("./child.js", import.meta.url))
worker.on("message", (message) => console.log(message))
`,
				"child.js": `import { parentPort } from "node:worker_threads"
import defer * as later from "./later.js"
parentPort.postMessage(\`before \${globalThis.laterEvaluated}\`)
parentPort.postMessage(\`read \${later.value} \${globalThis.laterEvaluated}\`)
`,
				"later.js": `globalThis.laterEvaluated = true
export const value = "ready"
`,
			});
		});
	});
	test.each(["main.mjs", "main.cjs"])(
		"%s orders its promise jobs and process.nextTick callbacks as Node does",
		(entry) => {
			agreeWithNode(
				{
					[entry]: `process.nextTick(() => console.log("tick"))
Promise.resolve().then(() => console.log("promise job"))
queueMicrotask(() => console.log("queued job"))
console.log("entry")
`,
				},
				undefined,
				[[]],
				entry,
			);
		},
	);
	describe("global script declarations", () => {
		/** Builds the three products of `entry` with the given Script goals and runs each. */
		async function runScriptProgram(
			space: Workspace,
			scriptGoals: Record<string, "sloppy" | "strict">,
		) {
			const options = {
				entry: realpathSync(space.entry),
				store: space.store,
				scriptGoals,
				persistence: "off",
				schedule: { helpers: 0, coordinatorCompiles: true, spawn: "eager" },
			} as const;
			const allocated = path.join(space.root, "allocated");
			const spilled = path.join(space.root, "spilled");
			const image = path.join(space.root, "program.image");
			await buildApplication({ ...options, pack, output: allocated });
			await buildApplication({
				...options,
				pack,
				output: spilled,
				allocation: "spill-only",
			});
			await buildApplication({ ...options, product: "portable", output: image });
			return [
				run(allocated, []),
				run(spilled, []),
				run(runnerForImage(runners, readFileSync(image)), [image]),
			];
		}

		/**
		 * An entry module imports the sloppy scripts in order; Node runs the same
		 * scripts in order in its main context, whose loader takes their imports.
		 */
		async function expectScriptsAgreeWithNode(scripts: Record<string, string>) {
			const names = Object.keys(scripts);
			const space = workspace(
				{
					...scripts,
					"main.mjs": names.map((name) => `import "./${name}";`).join("\n"),
					"reference.cjs": `const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { constants, runInThisContext } = require("node:vm");
for (const name of ${JSON.stringify(names)}) {
	const filename = join(__dirname, name);
	runInThisContext(readFileSync(filename, "utf8"), {
		filename,
		importModuleDynamically: constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
	});
}
`,
				},
				"main.mjs",
			);
			const directory = path.dirname(realpathSync(space.entry));
			const results = await runScriptProgram(
				space,
				Object.fromEntries(
					names.map((name) => [path.join(directory, name), "sloppy"] as const),
				),
			);
			const expected = run(process.execPath, [path.join(directory, "reference.cjs")]);
			for (const result of results) expect(result).toEqual(expected);
		}

		test.each(["sloppy", "strict"] as const)(
			"the last function declaration wins in a %s script",
			async (goal) => {
				const source = `
				${goal === "strict" ? '"use strict";' : ""}
				console.log(read());
				function read() { return "first"; }
				var read;
				function read() { return "last"; }
			`;
				const space = workspace(source, "main.cjs");
				const entry = realpathSync(space.entry);
				const expected = run(process.execPath, [entry]);
				for (const result of await runScriptProgram(space, { [entry]: goal }))
					expect(result).toEqual(expected);
			},
		);

		test("a script that imports its own file evaluates it once more, as a module", async () => {
			await expectScriptsAgreeWithNode({
				"self.js": `
					var evaluations = (globalThis.evaluations ?? 0) + 1;
					globalThis.evaluations = evaluations;
					console.log("evaluation", evaluations, typeof this);
					if (evaluations === 1)
						Promise.all([import("./self.js"), import("./self.js")]).then(async ([first, second]) => {
							const third = await import("./self.js");
							console.log(first === second, first === third, first[Symbol.toStringTag], globalThis.evaluations);
						});
				`,
			});
		});

		test("later scripts share a script's lexical bindings and their dead zone", async () => {
			await expectScriptsAgreeWithNode({
				"first.js": `
					let counter = 1;
					const label = "first";
					class Shape {}
					function readLater() { return later; }
				`,
				"second.js": `
					try { readLater(); } catch (error) { console.log(error.constructor.name); }
					let later = "later";
					console.log(readLater(), counter, label, typeof Shape, "counter" in globalThis);
					counter++;
					try { label = "changed"; } catch (error) { console.log(error.constructor.name); }
				`,
				"third.js": `console.log(counter, label);`,
			});
		});

		test("a global lexical declaration hides the global property a site cached", async () => {
			await expectScriptsAgreeWithNode({
				"first.js": `
					globalThis.shadowed = "property";
					function read() { return shadowed; }
					function write(value) { shadowed = value; }
					for (let i = 0; i < 3; i++) read();
					write("written");
					console.log(read());
				`,
				"second.js": `
					let shadowed = "lexical";
					console.log(read(), globalThis.shadowed);
					write("assigned");
					console.log(shadowed, globalThis.shadowed);
				`,
			});
		});

		test("cached global data accesses follow descriptor changes and deletion", async () => {
			await expectScriptsAgreeWithNode({
				"properties.js": `
					function read() { return changing; }
					function type() { return typeof changing; }
					function write(value) { "use strict"; changing = value; }
					function get(object) { return object.changing; }
					function set(object, value) { object.changing = value; }
					function attempt(action) {
						try { console.log(action()); }
						catch (error) { console.log(error.name); }
					}

					globalThis.changing = 1;
					write(2);
					set(globalThis, 3);
					console.log(read(), type(), get(globalThis));

					Object.defineProperty(globalThis, "changing", { value: 4 });
					console.log(read(), get(globalThis));
					Object.defineProperty(globalThis, "changing", { writable: false });
					attempt(() => write(5));
					set(globalThis, 5);
					console.log(read(), get(globalThis));

					delete globalThis.changing;
					attempt(read);
					attempt(() => write(6));
					console.log(type(), get(globalThis));

					let backing = "getter";
					Object.defineProperty(globalThis, "changing", {
						configurable: true,
						get() { return backing; },
						set(value) { backing = value; }
					});
					console.log(read(), type(), get(globalThis));
					write("bare");
					console.log(get(globalThis));
					set(globalThis, "named");
					console.log(read());
				`,
			});
		});

		test("a deleted global resolves through a prototype or is created by a sloppy store", async () => {
			await expectScriptsAgreeWithNode({
				"properties.js": `
					function read() { return drifting; }
					function type() { return typeof drifting; }
					function write(value) { drifting = value; }
					write(1);
					write(2);
					console.log(read(), type());
					delete globalThis.drifting;
					console.log(type());
					const prototype = Object.create(Object.getPrototypeOf(globalThis));
					Object.setPrototypeOf(globalThis, prototype);
					prototype.drifting = "inherited";
					console.log(read(), type());
					write(3);
					console.log(read(), prototype.drifting);
				`,
			});
		});

		test("named sites distinguish the global receiver and follow its table through growth", async () => {
			await expectScriptsAgreeWithNode({
				"properties.js": `
					function get(object) { return object.stored; }
					function set(object, value) { object.stored = value; }
					for (let i = 0; i < 32; i++) globalThis["padding" + i] = i;
					set(globalThis, "global");
					set(globalThis, "before");
					console.log(get(globalThis));
					for (let i = 32; i < 512; i++) globalThis["padding" + i] = i;
					for (let i = 0; i < 512; i++) delete globalThis["padding" + i];
					set(globalThis, "after");
					console.log(get(globalThis));
					const ordinary = { stored: "ordinary" };
					console.log(get(ordinary));
					set(ordinary, "changed");
					console.log(get(globalThis), get(ordinary));
				`,
			});
		});

		test("cached global stores invalidate inherited reads after the global becomes a prototype", async () => {
			await expectScriptsAgreeWithNode({
				"properties.js": `
					function write(value) { inheritedFromGlobal = value; }
					function read(object) { return object.inheritedFromGlobal; }
					write("first");
					write("before");
					const child = Object.create(globalThis);
					console.log(read(child));
					write("after");
					console.log(read(child));
				`,
			});
		});

		test("a script whose lexical declaration collides runs none of its code", async () => {
			await expectScriptsAgreeWithNode({
				"first.js": `let taken = 1; console.log("first");`,
				"second.js": `console.log("second"); let taken = 2;`,
			});
		});
	});

	describe("labeled control flow", () => {
		test("continue and break resolve nested labels on the same loop", () => {
			agreeWithNode(
				`
				let n = 0;
				outer: alias: while (n < 10) {
					while (true) {
						n++;
						if (n < 4) continue alias;
						break outer;
					}
				}
				console.log(n);
			`,
				undefined,
				[[]],
			);
		});

		test("a labeled break exits a block from its nested loop", () => {
			agreeWithNode(
				`
				region: {
					for (const value of [1, 2]) {
						console.log(value);
						break region;
					}
					console.log("still in region");
				}
				console.log("done");
			`,
				undefined,
				[[]],
			);
		});

		test("a labeled continue runs finally and closes the iterator it leaves", () => {
			agreeWithNode(
				`
				const iterable = {
					[Symbol.iterator]() {
						return { next() { return { value: 1, done: false }; },
							return() { console.log("close"); return {}; } };
					}
				};
				next: for (const step of [1, 2]) {
					for (const value of iterable) {
						try { continue next; }
						finally { console.log("finally", step, value); }
					}
				}
			`,
				undefined,
				[[]],
			);
		});
	});
	describe("assignment references", () => {
		test("an array rest assignment makes its reference before draining the iterator", () => {
			agreeWithNode(
				`
				const events = [];
				const target = { set value(array) { events.push("set:" + array.length); } };
				const key = { toString() { events.push("coerce"); return "value"; } };
				const iterable = {
					[Symbol.iterator]() {
						events.push("iterator");
						return { next() { events.push("next"); return { done: true }; } };
					}
				};
				const base = () => { events.push("base"); return target; };
				const property = () => { events.push("property"); return key; };
				[...base()[property()]] = iterable;
				console.log(events.join(":"));
			`,
				undefined,
				[[]],
			);
		});

		test("destructuring can replace a hoisted function binding", () => {
			agreeWithNode(
				`
				function read() { return 1; }
				const original = read;
				[read] = [() => 2];
				console.log(original(), read());
			`,
				undefined,
				[[]],
			);
		});

		test("assigning before let initialization throws after evaluating the right side", () => {
			agreeWithNode(
				`
				try {
					late = (console.log("right"), 1);
					let late;
				} catch (error) { console.log(error.name, error.message); }
			`,
				undefined,
				[[]],
			);
		});
	});

	describe("CommonJS JSON modules", () => {
		test("repeated requires return the same parsed value", () => {
			agreeWithNode(
				{
					"main.js": 'import "./main.cjs";',
					"main.cjs": `
					const first = require("./sample.json");
					const second = require("./sample.json");
					console.log(first === second, first.name, first.items.length, Object.hasOwn(first, "__proto__"));
				`,
					"sample.json": '{"name":"example","items":[1,2],"__proto__":42}',
				},
				undefined,
				[[]],
			);
		});

		test("an invalid JSON module throws only when required", () => {
			agreeWithNode(
				{
					"main.js": 'import "./main.cjs";',
					"main.cjs": `
					function load(flag) {
						if (flag) require("./invalid.json");
						console.log("ready");
					}
					load(false);
					try { load(true); } catch (error) { console.log(error.name); }
				`,
					"invalid.json": '{"value":}',
				},
				undefined,
				[[]],
			);
		});
	});
});

const ARGUMENT_MOVES = `const n = Number(process.argv[2])
function weigh(a, b, c, d, e, f, g, h, i, j) {
  return a * 1 + b * 2 + c * 3 + d * 4 + e * 5 + f * 6 + g * 7 + h * 8 + i * 9 + j * 10
}
function shuffle(a, b, c, d, e, f, g, h, i, j) {
  return weigh(j, a, i, b, h, c, g, d, f, e) - weigh(b, c, d, e, f, g, h, i, j, a)
}
let a = n
let b = n + 1
let c = 0.5
let d = -n
for (let k = 0; k < 7; k++) {
  const t = a
  a = b
  b = c
  c = d
  d = t
}
console.log(shuffle(n, 1, 2, 3, 4, 5, 6, 7, 8, 9), shuffle(9, 8, 7, 6, 5, 4, 3, 2, 1, n))
console.log(a, b, c, d, weigh(n), weigh())
`;

const NUMBERS = `const n = Number(process.argv[2])
function mix(x, y) {
  const sum = x + y
  const difference = x - y
  const product = x * y
  const quotient = x / y
  const rest = x % y
  console.log(sum, difference, product, quotient, rest, -x, -y)
  console.log(x < y, x <= y, x > y, x >= y, x === y, x !== y, x == y, x != y)
}
mix(n, 3)
mix(n * 1000003, 2147483647)
mix(n + 0.25, -0.5)
mix(-0, n)
mix(n, 0)
let big = 2147483600 + n
let fraction = n / 7
let count = 0
for (let k = 0; k < 100; k++) {
  big = big + k
  fraction = fraction * 1.01 + (k % 4)
  count = count - k * 3
}
console.log(big, fraction, count, -count % 7, Math.sqrt(big), Math.floor(fraction), Math.round(-2.5 * n))
console.log(Math.max(big, fraction, n), Math.min(-0, 0), Math.abs(count), Math.trunc(-fraction), Math.ceil(n / 3))
`;

const CALLS = `const n = Number(process.argv[2])
function fib(k) { return k < 2 ? k : fib(k - 1) + fib(k - 2) }
function pick(x) {
  if (x > 5) return x / 2
  if (x < 0) return -x
  return x === 0 ? 0.5 : x
}
function keep(x) {
  const a = x + 1
  const b = x * 2
  const c = x / 3
  const d = fib(10) + a
  const e = fib(5) * b
  const f = pick(c) - pick(-a)
  return a + b + c + d + e + f + pick(x)
}
function count(x, depth) { return depth > 0 ? count(x + depth, depth - 1) + 1 : x }
console.log(fib(15), keep(n), keep(n + 0.5), pick(n), pick(-n), count(n, 40))
`;

const EXCEPTIONS = `const n = Number(process.argv[2])
function risky(i) { if (i % 3 === 0) throw i; return i * 2 }
let sum = 0
let scaled = 0.5
let caught = 0
for (let i = 0; i < 12; i = i + 1) {
  try {
    sum = sum + risky(i + n)
    scaled = scaled * 1.5
  } catch (e) {
    sum = sum - e
    caught = caught + 1
  } finally {
    scaled = scaled + 1
  }
}
function nested(x) {
  const a = x
  const b = x * 2
  const c = x / 4
  try {
    try { if (x > 0) throw a + b } catch (e) { throw e + c }
    return a - b
  } catch (e) {
    return e * 2 + a
  } finally {
    console.log(a, b, c)
  }
}
let big = 2147483646 + n
let steps = 0
const empty = {}
for (let i = 0; i < 4; i = i + 1) {
  try { big = big + 1; steps = steps + 1; empty.missing.value } catch (e) { console.log(big, steps) }
}
console.log(sum, scaled, caught, nested(n), nested(-n), big, steps)
`;

const LOOPS = `const n = Number(process.argv[2])
function touch(x) { return x + 1 }
let total = 0
let product = 1
let alternating = 0.5
for (let i = 0; i < 30; i++) {
  if (i % 5 === 4) continue
  if (i > n + 20) break
  for (let j = 0; j < i % 4; j++) {
    total = total + i * j
    product = product * 1.0001 + j
  }
  alternating = -alternating + i / 3
}
let k = n
let steps = 0
do { k = k - 3; steps++ } while (k > 0 && steps < 1000)
let w = 0
while (w < n * 2 && w < 50) w = w + 1.5
let v0 = n
let v1 = n + 1
let v2 = n * 2
let v3 = n / 3
let v4 = 0.25
let v5 = -n
let v6 = n * n
let v7 = 1
let v8 = 2.5
let v9 = n - 7
let v10 = 3
let v11 = n % 4
let v12 = 1.75
let v13 = 4
for (let i = 0; i < 9; i++) {
  v0 = touch(v1 + i)
  v1 = v2 - v3
  v2 = v4 * 2 + v5
  v3 = v6 / 4 + v7
  v4 = v8 - v9
  v5 = touch(v10 + v11)
  v6 = v12 * v13 - i
  v7 = v0 + v13
  v8 = v1 * 0.5
  v9 = v2 + v4
  v10 = v3 - v5
  v11 = v6 % 5
  v12 = v7 / 3
  v13 = v8 + v9
}
console.log(total, product, alternating, k, steps, w)
console.log(v0, v1, v2, v3, v4, v5, v6, v7, v8, v9, v10, v11, v12, v13)
`;

// The exponent RangeError and the assignment to `undefined` print only the error's
// name: the runtime words those two messages differently from V8.
const OPERATORS = `const text = process.argv[2]
const n = Number(text)
function bits(x, y) {
  console.log(x | y, x & y, x ^ y, ~x, x << y, x >> y, x >>> y, x ** y)
}
bits(n, 3)
bits(n, 33)
bits(n, -1)
bits(-n, 31)
bits(n * 2147483648, 32)
bits(n + 4294967296, 0)
bits(-0, n)
bits(n / 0, 1)
bits(text, n)
bits(true, n)
bits(undefined, false)
let hash = 0
for (let i = 0; i < 50; i++) hash = (hash * 31 + i + n) | 0
let rotate = -1640531527
for (let i = 0; i < 20; i++) rotate = (rotate << 5) | (rotate >>> 27)
let unsigned = 0
for (let i = 0; i < 40; i++) unsigned = (unsigned + 123456789 * i) >>> 0
let flags = n | 0
flags |= 12
flags &= ~4
flags ^= 3
flags <<= 2
flags >>= 1
flags >>>= 0
let power = 2
power **= n
console.log(hash, rotate, unsigned, flags, power, 2 ** 31 | 0, 2 ** 32 >>> 0, -1 >>> 0, (-1 >>> 0) | 0, 2 ** -1, (-2) ** 0.5, 0 ** -1, (-8) ** (1 / 3))
const first = { valueOf() { console.log(1); return n } }
const second = { valueOf() { console.log(2); return 3 }, toString() { return text } }
console.log(first | second, first << second, first ** second)
const named = { toString() { console.log(3); return text } }
console.log(named >>> 1, ~named)
const big = BigInt(5)
function attempt(compute) {
  try { console.log(compute()) } catch (e) { console.log(e.name, e.message) }
}
attempt(() => big | BigInt(3))
attempt(() => big << BigInt(2))
attempt(() => big >> BigInt(1))
attempt(() => big ** BigInt(3))
attempt(() => ~big)
attempt(() => big ^ n)
attempt(() => big >>> BigInt(1))
attempt(() => n ** big)
try { big ** BigInt(-1) } catch (e) { console.log(e.name) }
console.log(typeof n, typeof text, typeof first, typeof (() => n), typeof big, typeof undefined)
`;

const GLOBALS = `const n = Number(process.argv[2])
globalThis.counter = n
counter = counter + 1
counter++
++counter
counter |= 0
counter **= 2
counter -= 1
console.log(counter, globalThis.counter, typeof counter, typeof missing)
function bump(step) { counter += step; return typeof missing === typeof undefined ? counter : -1 }
console.log(bump(2), bump(-1), globalThis.counter)
const calls = { count: 0 }
const probe = () => { calls.count = calls.count + 1; return calls.count }
try { undeclared = probe() } catch (e) { console.log(e.name, e.message, calls.count) }
try { console.log(undeclared) } catch (e) { console.log(e.name, e.message) }
try { undeclaredCount++ } catch (e) { console.log(e.name, e.message) }
try { undeclared += probe() } catch (e) { console.log(e.name, e.message, calls.count) }
try { undefined = n } catch (e) { console.log(e.name) }
console.log(typeof undeclared, typeof globalThis.undeclared, Infinity - n, NaN === NaN, undefined)
globalThis.undeclared = 3
undeclared = undeclared * n
console.log(undeclared, globalThis.Math === Math, Math.max(n, 2), typeof Math.max)
`;

const STRINGS = `const input = process.argv[2] ?? "none"
const n = Number(input)
const greeting = "h\u00e9llo"
const quoted = 'it\\'s'
console.log(greeting, quoted, greeting.length, greeting.charCodeAt(1), greeting.slice(1, 3), greeting.indexOf("l"), greeting[4])
console.log(\`\${input}:\${n + 1}\`, \`plain\`, \`\${n}\${n}\`, "a" + n, n + "b", "x" + true + null + undefined)
console.log(input < "5", "abc" < "abd", "b" > "a", input == n, "10" == 10, input === "7")
let built = ""
for (let i = 0; i < 4; i++) built = built + String.fromCharCode(97 + i) + i
console.log(built, built.length, built.toUpperCase(), built.includes("c2"))
const named = { toString() { return "named" }, valueOf() { return 42 } }
console.log(\`\${named}\`, "" + named, named + 1)
try { console.log(\`\${Symbol("s")}\`) } catch (error) { console.log(error.name, error.message) }
`;

const CONSTRUCTION = `const n = Number(process.argv[2])
function Point(x, y) {
  this.x = x
  this.y = y
}
function Replaced(value) {
  this.ignored = true
  return { value }
}
function Kept(value) {
  this.kept = value
  return 5
}
function Counter(start) {
  this.count = start
  const bump = () => { this.count = this.count + 1 }
  bump()
}
function sum(a, b, c) { return a + b + c }
function strictThis() { return typeof this }
const point = new Point(n, 2)
console.log(point.x, point.y, new Replaced(n).value, new Replaced(n).ignored, new Kept(n).kept, new Counter(n).count)
console.log(typeof sum, sum.name, sum.length, Point.length, strictThis())
const alias = sum
const values = [n, 2, 3]
console.log(alias(1, 2, 3), alias === sum, sum(...values), sum(0, ...[n, 6]), Math.max(...values, 9))
console.log([0, ...values, 4].length, [...values, ...values].join("-"), new Point(...values).y)
console.log(new Error("boom " + n).message, new Point().x)
const arrow = () => 1
try { new arrow() } catch (error) { console.log(error.name) }
try { new n() } catch (error) { console.log(error.name) }
try { sum(...n) } catch (error) { console.log(error.name) }
`;

const BRANCHING = `const n = Number(process.argv[2])
function classify(value) {
  switch (typeof value) {
    case "number":
      if (value > 5) return "big"
    case "bigint":
      return "numeric"
    default:
      return "other"
    case "string":
      break
  }
  return "text"
}
function letters(k) {
  let out = ""
  switch (k) {
    default:
      out += "?"
    case 1:
      out += "a"
    case 2:
      out += "b"
      break
    case 7:
      out += "c"
  }
  return out
}
console.log(classify(n), classify("s"), classify(null), letters(n), letters(1), letters(2))
const holder = { inner: { value: n }, method() { return this.inner.value } }
const missing = n > 5 ? undefined : null
console.log(missing?.x, holder?.inner.value, holder.absent?.value, holder.inner?.["value"], missing?.a.b.c)
console.log(missing?.(), holder.method?.(), holder.absent?.(), holder?.method())
console.log(missing ?? "fallback", n ?? 1, 0 ?? 1, "" ?? "x", null == undefined, null === undefined, typeof null)
`;

const ITERATION = `const n = Number(process.argv[2])
function total(values) {
  let sum = 0
  for (const value of values) {
    if (value < 0) continue
    if (value > 100) break
    sum += value
  }
  return sum
}
function firstOver(values, limit) {
  for (const value of values) if (value > limit) return value
  return -1
}
function trace(limit) {
  const log = []
  const iterator = {
    count: 0,
    next() {
      this.count = this.count + 1
      log.push("next" + this.count)
      return { value: this.count, done: this.count > 3 }
    },
    return() {
      log.push("return")
      return {}
    },
  }
  const iterable = {}
  iterable[Symbol.iterator] = () => {
    iterator.count = 0
    return iterator
  }
  for (const value of iterable) if (value === limit) break
  try {
    for (const value of iterable) if (value === 1) throw new Error("stop")
  } catch (error) {
    log.push(error.message)
  }
  for (const value of iterable) log.push("v" + value)
  return log.join(" ")
}
let text = ""
for (const ch of "h\u00e9" + n) text += ch.toUpperCase()
console.log(total([1, 2, -5, n, 200, 7]), firstOver([1, n, 9], 4), text, trace(n))
for (const [index, value] of ["x", "y"].entries()) console.log(index, value)
try { for (const value of n) console.log(value) } catch (error) { console.log(error.name) }
`;

const PLACES_OF_LOOPS = `const log = [];
function counted(n, name, closes) {
  return {
    [Symbol.iterator]() {
      let i = 0;
      return {
        next: () => (i < n ? { value: { i: i++ }, done: false } : { value: "end", done: true }),
        return() { log.push(name); return closes(); },
      };
    },
  };
}
const attempt = (f) => { try { return f() } catch (error) { return error.name + ": " + error.message } };
const pairs = (left, right) => {
  const out = [];
  for (const x of left) for (const y of right) { if (y === 3) break; out.push(x + ":" + y); }
  return out.join();
};
const find = (values) => { for (const value of values) if (value.i === 1) return "at " + value.i; return "none"; };
const fails = (values) => { for (const value of values) if (value.i === 1) throw new RangeError("in the loop"); };
const grows = (values) => { let seen = 0; for (const value of values) { if (seen < 5) values.push([value]); seen++; } return seen; };
const shrinks = (values) => { const seen = []; for (const value of values) { seen.push(value); values.length = 2; } return seen.join(); };
const each = (values) => { const seen = []; for (const value of values) seen.push(String(value)); return seen.join("|"); };
const takeApart = ([a, , b = "none " + a, ...rest]) => [a, b, rest.length].join();
const depth = (node) => { let total = node.length; for (const child of node) total += depth(child); return total; };
function* steps(values) {
  let total = 0;
  for (const value of values) total += value;
  yield total;
  for (const value of values) yield value * 2;
  yield* values;
  yield* "h\u00e9\u{1F600}";
}
async function waits(values) {
  let total = 0;
  for (const value of values) { for (const other of values) total += other; total += await value; }
  return total;
}
const fine = () => ({});
console.log(pairs([1, 2], [2, 3, 4]), pairs("ab", new Set([1, 2])), find(counted(3, "a", fine)), find([{ i: 0 }]));
console.log(attempt(() => fails(counted(3, "b", fine))), attempt(() => fails(counted(3, "c", () => { throw new Error("closing") }))));
console.log(attempt(() => find(counted(3, "d", () => { throw new Error("closing") }))), attempt(() => find(counted(3, "e", () => 5))));
console.log(grows([1]), shrinks([1, 2, 3, 4]), each([1, , 3]), each("a\u{1F600}b" + log.length), each(new Map([[1, 2]])));
console.log(takeApart([1, 2]), takeApart("abcdef"), takeApart(new Set([5, 6, 7, 8])), depth([[[]], [[], [[]]]]));
console.log([...steps([1, 2, 3])].join());
for (const wrong of [5, undefined, { [Symbol.iterator]: () => 3 }, { [Symbol.iterator]: () => ({ next: 7 }) }, { [Symbol.iterator]: () => ({ next: () => "x" }) }])
  console.log(attempt(() => each(wrong)));
const accessor = [1, 2, 3];
Object.defineProperty(accessor, 1, { get: () => "read" });
class Own extends Array { *[Symbol.iterator]() { yield "own"; } }
console.log(each(accessor), each(Own.of(1, 2)));
waits([1, 2, 3]).then((total) => console.log(total, log.join()));
`;

const PATTERNS = `const double = (x) => x * 2
const n = Number(process.argv[2])
function point({ x, y = 0, ...rest }) {
  return x + "," + y + "," + Object.keys(rest).join("|")
}
function options({ verbose = false, depth: level = 1 } = {}) {
  return verbose + ":" + level
}
function collect(first, ...others) {
  return first + ":" + others.length + ":" + others.join("+")
}
function nested(n) {
  const { a: { b }, c: [d, ...e] } = { a: { b: n }, c: [2, 3, 4] }
  const [f, [g, h] = [5, 6], ...i] = [7, undefined, 8, 9]
  const { 0: zero, ["k" + 1]: k1 } = Object.assign(["z"], { k1: "one" })
  const [late = double(n)] = []
  return [b, d, e.join(""), f, g, h, i.join(""), zero, k1, late].join(" ")
}
console.log(point({ x: n, z: 3, w: 4 }), point({ x: 2, y: n }), options(), options({ verbose: true, depth: n }))
console.log(collect(n), collect(1, 2, n), collect.length, double.name, nested(n))
try { const { missing } = null } catch (error) { console.log(error.message) }
try { point() } catch (error) { console.log(error.message) }
const holder = { inner: undefined }
try { const { field } = holder.inner } catch (error) { console.log(error.message) }
try { for (const { a } of [undefined]) console.log(a) } catch (error) { console.log(error.message) }
`;

const MODULE_STATE = `let count = 0
const items = []
const label = "items"
function add(value) {
  count++
  items.push(value)
  return count
}
const report = () => \`\${label}: \${items.join(",")} (\${count})\`
function early() {
  try {
    return pending
  } catch (error) {
    return error.name + ": " + error.message
  }
}
function assignEarly() {
  try {
    pending = "too soon"
  } catch (error) {
    return error.name
  }
}
console.log(early(), assignEarly())
add(Number(process.argv[2]))
add(2)
console.log(report(), count)
let pending = "ready"
console.log(early())
let total = 0
;[1, 2, 3].forEach((value) => {
  total += value
})
console.log(total)
function reset() {
  count = 0
  return count
}
console.log(reset(), count, typeof count, (count += 5), count--, count)
`;

// `sum` makes no call, not even a comparison that could run `valueOf`, so its loop
// values take caller-saved registers.
const POLLED_LOOP = `const n = Number(process.argv[2])
function churn(k) {
  const junk = []
  for (let i = 0; i < k; i++) junk[i] = [i]
  return junk.length
}
function sum(limit) {
  const bound = limit | 0
  let total = 0
  let mixed = 0
  let scaled = 0.5
  for (let i = 0; i < bound; i++) {
    total = (total + i) | 0
    mixed = mixed ^ (i * 7)
    scaled = scaled * 1.0001 + 0.25
  }
  return total + mixed * 2 + scaled
}
churn(500)
console.log(sum(20000 + n))
churn(500)
console.log(sum(30000))
`;

const SPIN = `function spin(limit) {
  let total = 0
  try {
    for (let i = 0; ; i++) total = (total + i * limit) | 0
  } finally {
    console.log(-1)
  }
  return total
}
console.log(0)
console.log(spin(Number(process.argv[2])))
`;

// Node names where each function's entry check would stop: the first statement, a
// first declaration's initializer, the parameter list when a default runs first, or
// the operator of an arrow's expression body.
const OVERFLOW = `const n = Number(process.argv[2])
function declared(x) { const next = x + 1; return declared(next) + 1 }
function defaulted(x = n) { return defaulted(x + 1) + 1 }
const arrow = (x) => arrow(x + 1) + 1
const expression = function (x) {
  if (x < 0) return 0
  return expression(x + 1) + 1
}
function top(overflow) {
  try {
    return overflow(n)
  } catch (error) {
    return error.stack.split("\\n").slice(0, 3).join("\\n")
  }
}
console.log(top(declared))
console.log(top(defaulted))
console.log(top(arrow))
console.log(top(expression))
`;

describe.skipIf(!buildsNative)("Node built-in modules", () => {
	test("assert imports and both require spellings share a callable module with strict assertions", () => {
		agreeWithNode(
			{
				"main.js": `
				import assert, { AssertionError, strict } from "node:assert";
				import strictAssert, { deepEqual, equal } from "assert/strict";
				import * as namespace from "node:assert/strict";
				import loaded from "./load.cjs";
				console.log(assert === loaded.assert, strictAssert === loaded.strictAssert);
				console.log(strict === strictAssert, namespace.default === strictAssert);
				console.log(namespace.deepEqual === deepEqual, strictAssert.equal === equal);
				console.log(assert.ok === strictAssert.ok, assert.ok === assert);
				console.log(equal === assert.strictEqual, strictAssert.equal === strictAssert.strictEqual);
				assert("nonempty");
				assert.equal(1, "1");
				deepEqual({ fruit: ["pear"] }, { fruit: ["pear"] });
				try {
					equal(1, "1");
				} catch (error) {
					console.log(error instanceof AssertionError, error.code);
				}
			`,
				"load.cjs": `module.exports = {
				assert: require("assert"),
				strictAssert: require("node:assert/strict"),
			};`,
			},
			undefined,
			[[]],
		);
	});
	test("events imports share the EventEmitter constructor and delivery order with require", () => {
		agreeWithNode(
			{
				"main.js": `
				import Events, { EventEmitter, listenerCount } from "node:events";
				import loaded from "./load.cjs";
				console.log(Events === loaded, Events === EventEmitter, loaded.listenerCount === listenerCount);
				const emitter = new EventEmitter();
				emitter.once("fruit", (value) => console.log("once", value));
				emitter.on("fruit", (value) => console.log("each", value));
				console.log(listenerCount(emitter, "fruit"));
				emitter.emit("fruit", "pear");
				emitter.emit("fruit", "fig");
				console.log(listenerCount(emitter, "fruit"));
			`,
				"load.cjs": `module.exports = require("events");`,
			},
			undefined,
			[[]],
		);
	});

	test.each(["main.mjs", "main.cjs"])(
		"provides Buffer without an import in %s",
		(entry) => {
			agreeWithNode(
				`const bytes = Buffer.from("fig", "utf8");
			console.log(Buffer.isBuffer(bytes), bytes.toString("hex"));`,
				undefined,
				[[]],
				entry,
			);
		},
	);

	test("created require loads and resolves CommonJS and JSON relative to the importing URL", () => {
		agreeWithNode(
			{
				"src/main.mjs": `
					import Module, { builtinModules, createRequire as makeRequire, isBuiltin } from "node:module";
					const load = makeRequire(import.meta.url);
					const other = makeRequire(import.meta.url);
					console.log(builtinModules.includes("tls"), isBuiltin("node:dns/promises"), isBuiltin("fig"));
					console.log(load("module") === Module, load.resolve("node:path"));
					console.log(load.resolve("./fruit.cjs").endsWith("/src/fruit.cjs"));
					const fruit = load("./fruit.cjs");
					console.log(fruit.name, fruit === other("./fruit.cjs"), load("./fruit.json").color);
				`,
				"src/fruit.cjs": 'module.exports = { name: "fig" };',
				"src/fruit.json": '{"color":"purple"}',
			},
			undefined,
			[[]],
			"src/main.mjs",
		);
	});

	test("created require shares cached children through its own synthetic parent", () => {
		agreeWithNode(
			{
				"main.mjs": `import { createRequire } from "node:module";
					const load = createRequire(import.meta.url);
					const other = createRequire(import.meta.url);
					const child = load("./child.cjs");
					load("./child.cjs");
					const another = other("./another.cjs");
					other("./child.cjs");
					console.log(load.main === undefined, "main" in load);
					console.log(child.parent.filename === import.meta.filename, child.parent.loaded);
					console.log(child.parent !== another.parent, child.parent.children.length,
						another.parent.children.length, another.parent.children[1] === child);`,
				"child.cjs": "module.exports = module;",
				"another.cjs": "module.exports = module;",
			},
			undefined,
			[[]],
			"main.mjs",
		);
	});

	test("created require from CommonJS points to the entry module", () => {
		agreeWithNode(
			`const { createRequire } = require("node:module");
			const load = createRequire(__filename);
			console.log(load.main === module, load.main === require.main);`,
			undefined,
			[[]],
			"main.cjs",
		);
	});

	test("an edited caller adds a local edge to an existing created require", () => {
		const space = workspace({ "orchard/fruit.json": '{"name":"fig"}' });
		const anchor = path.join(path.dirname(space.entry), "orchard", "anchor.cjs");
		const output = path.join(space.root, "app");
		for (const request of ["node:path", "./fruit.json"]) {
			writeFileSync(
				space.entry,
				`import { createRequire } from "node:module";
				const load = createRequire(${JSON.stringify(pathToFileURL(anchor).href)});
				function caller() {
					console.log(load.resolve(${JSON.stringify(request)}));
				}
				caller();`,
			);
			build(space, output, ["--pack", pack]);
			expect(run(output, [])).toEqual(run(process.execPath, [space.entry]));
		}
	});

	test("TLS named exports share the constructor and context factory with CommonJS", () => {
		agreeWithNode(
			{
				"main.js": `import tls, { TLSSocket, createSecureContext } from "node:tls";
					import loaded from "./load.cjs";
					console.log(tls === loaded, TLSSocket === loaded.TLSSocket,
						createSecureContext() instanceof tls.SecureContext);`,
				"load.cjs": 'module.exports = require("tls");',
			},
			undefined,
			[[]],
		);
	});

	test("DNS promise lookup shares exports with node:dns and resolves a numeric address", () => {
		agreeWithNode(
			`import dns from "node:dns";
			import promises, { lookup } from "node:dns/promises";
			console.log(dns.promises === promises);
			lookup("127.0.0.1").then(({ address, family }) => console.log(address, family));`,
			undefined,
			[[]],
		);
	});

	test("stream promise pipeline resolves after delivering the input", () => {
		agreeWithNode(
			`import stream, { Readable, Writable } from "node:stream";
			import { pipeline } from "node:stream/promises";
			console.log(stream.promises.pipeline === pipeline);
			let text = "";
			const output = new Writable({ write(chunk, encoding, done) { text += chunk; done(); } });
			pipeline(Readable.from(["fig", " pear"]), output).then(() => console.log(text));`,
			undefined,
			[[]],
		);
	});

	test("buffer imports share the constructor with require and preserve view and encoding behavior", () => {
		agreeWithNode(
			{
				"main.js": `
				import buffer, { Blob, Buffer, isUtf8 } from "node:buffer";
				import loaded from "./load.cjs";
				console.log(buffer === loaded, Buffer === loaded.Buffer, isUtf8 === loaded.isUtf8);
				const bytes = Buffer.from("café");
				const alias = bytes.subarray(1, 3);
				alias[0] = 117;
				const blob = new Blob([bytes]);
				console.log(Buffer.isBuffer(alias), isUtf8(bytes), bytes.toString("hex"), blob.size);
			`,
				"load.cjs": `module.exports = require("buffer");`,
			},
			undefined,
			[[]],
		);
	});

	test("util imports share helpers with require and preserve inspection and equality", () => {
		agreeWithNode(
			{
				"main.js": `
				import util, { inspect, isDeepStrictEqual } from "util";
				import loaded from "./load.cjs";
				console.log(util === loaded, inspect === loaded.inspect, isDeepStrictEqual === loaded.isDeepStrictEqual);
				const value = { fruit: ["pear", "fig"] };
				console.log(inspect(value));
				console.log(isDeepStrictEqual(value, { fruit: ["pear", "fig"] }));
				console.log(isDeepStrictEqual(value, { fruit: ["fig", "pear"] }));
			`,
				"load.cjs": `module.exports = require("node:util");`,
			},
			undefined,
			[[]],
		);
	});
	test("util MIME parameters are iterable without an application Map read", () => {
		agreeWithNode(
			`
			import { MIMEType } from "node:util";
			const type = new MIMEType('text/plain; charset=UTF-8');
			console.log(type.essence, type.params.get("charset"));
			for (const entry of type.params) console.log(entry.join("="));
		`,
			undefined,
			[[]],
		);
	});

	test("HTTP imports share constructors with require and exchange a local request and response", () => {
		agreeWithNode(
			{
				"main.js": `
				import http, { createServer, get, IncomingMessage } from "node:http";
				import loaded from "./load.cjs";
				console.log(http === loaded, createServer === loaded.createServer, get === loaded.get);
				const server = createServer((request, response) => {
					console.log(request instanceof IncomingMessage, request.method, request.url);
					response.writeHead(201, { "Content-Type": "text/plain" });
					response.end("pear");
				});
				server.listen(0, "127.0.0.1", () => {
					get({ host: "127.0.0.1", port: server.address().port, path: "/fruit", agent: false }, (response) => {
						let body = "";
						response.on("data", (chunk) => { body += chunk.toString(); });
						response.on("end", () => {
							console.log(response.statusCode, response.headers["content-type"], body);
							server.close();
						});
					});
				});
			`,
				"load.cjs": `module.exports = require("http");`,
			},
			undefined,
			[[]],
		);
	});

	test("net imports share socket APIs with require and transfer bytes over loopback", () => {
		agreeWithNode(
			{
				"main.js": `
				import net, { Socket, createConnection, createServer, isIP } from "net";
				import * as namespace from "node:net";
				import loaded from "./load.cjs";
				console.log(net === loaded, namespace.default === net, namespace.Socket === Socket);
				console.log(createConnection === loaded.connect, isIP("127.0.0.1"), isIP("::1"));
				const server = createServer((socket) => socket.end("fig"));
				server.listen(0, "127.0.0.1", () => {
					const client = createConnection(server.address().port, "127.0.0.1");
					console.log(client instanceof Socket);
					let body = "";
					client.on("data", (chunk) => { body += chunk.toString(); });
					client.on("end", () => {
						console.log(body);
						server.close();
					});
				});
			`,
				"load.cjs": `module.exports = require("node:net");`,
			},
			undefined,
			[[]],
		);
	});

	test("stream imports share constructors with require and finish after delivering data", () => {
		agreeWithNode(
			{
				"main.js": `
				import stream, { PassThrough, Readable, finished } from "node:stream";
				import loaded from "./load.cjs";
				console.log(stream === loaded, PassThrough === loaded.PassThrough, finished === loaded.finished);
				const output = new PassThrough();
				output.setEncoding("utf8");
				let body = "";
				output.on("data", (chunk) => { body += chunk; });
				finished(output, (error) => console.log(error === undefined, body));
				Readable.from(["fig", " pear"]).pipe(output);
			`,
				"load.cjs": `module.exports = require("stream");`,
			},
			undefined,
			[[]],
		);
	});
});

describe.skipIf(!buildsNative)("Node native host installers", () => {
	test.each([
		[
			"zlib decompresses gzip data",
			`import { gzipSync, gunzipSync } from "node:zlib";
			 console.log(gunzipSync(gzipSync("fig and pear")).toString());`,
		],
		[
			"https agents inherit from HTTP agents",
			`import https, { Agent } from "node:https";
			 import { Agent as HttpAgent } from "node:http";
			 console.log(https.globalAgent instanceof Agent, new Agent() instanceof HttpAgent);`,
		],
		[
			"crypto computes a one-shot digest",
			`import { hash } from "node:crypto";
			 console.log(hash("sha256", "fig and pear"));`,
		],
		[
			"fs exposes file metadata",
			`import { statSync } from "node:fs";
			 console.log(statSync(process.argv[1]).isFile());`,
		],
		[
			"fs/promises resolves a file metadata promise",
			`import { stat } from "node:fs/promises";
			 stat(process.argv[1]).then((entry) => console.log(entry.isFile()));`,
		],
		[
			"path normalizes dot segments",
			`import path from "path";
			 console.log(path.join("/shop", "fruit", "..", "pears"));`,
		],
		[
			"path/win32 normalizes Windows separators",
			String.raw`import { normalize } from "node:path/win32";
			 console.log(normalize("C:\\shop/fruit/../pears"));`,
		],
		[
			"path/posix shares the explicit POSIX object",
			`import explicit from "node:path/posix";
			 import { posix } from "node:path";
			 console.log(explicit === posix);`,
		],
		[
			"url decodes paths escaped by pathToFileURL",
			`import { fileURLToPath, pathToFileURL } from "node:url";
			 console.log(fileURLToPath(pathToFileURL("/tmp/fig # pear")));`,
		],
		[
			"os identifies the platform",
			`import { platform } from "node:os";
			 console.log(platform());`,
		],
		[
			"string_decoder buffers a split UTF-8 character",
			`import { Buffer } from "node:buffer";
			 import { StringDecoder } from "node:string_decoder";
			 const bytes = Buffer.from("é");
			 const decoder = new StringDecoder("utf8");
			 console.log(decoder.write(bytes.subarray(0, 1)), decoder.end(bytes.subarray(1)));`,
		],
		[
			"child_process captures a synchronous child's output",
			`import { spawnSync } from "node:child_process";
			 const child = spawnSync("/bin/sh", ["-c", "printf pears"], { encoding: "utf8" });
			 console.log(child.stdout, child.status);`,
		],
		[
			"querystring preserves repeated parameters",
			`import { parse } from "node:querystring";
			 console.log(JSON.stringify(parse("fruit=fig&fruit=pear")));`,
		],
		[
			"timers exports the live global immediate scheduler",
			`import { setImmediate as schedule } from "node:timers";
			 schedule(() => console.log(schedule === setImmediate));`,
		],
		[
			"timers/promises resolves the supplied value",
			`import { setImmediate } from "node:timers/promises";
			 setImmediate("pear").then((value) => console.log(value));`,
		],
		[
			"worker_threads transfers a message through a port",
			`import { MessageChannel, receiveMessageOnPort } from "node:worker_threads";
			 const channel = new MessageChannel();
			 channel.port1.postMessage({ fruit: "pear" });
			 console.log(receiveMessageOnPort(channel.port2).message.fruit);
			 channel.port1.close();
			 channel.port2.close();`,
		],
		[
			"worker_threads exposes undefined worker data on the main thread",
			`import { workerData } from "node:worker_threads";
			 console.log(workerData);`,
		],
	])("%s", (_behavior, source) => agreeWithNode(source, undefined, [[]]));
});

describe.skipIf(!buildsNative)("Node built-in module edges", () => {
	test("named reexports keep the built-in function binding", () => {
		agreeWithNode(
			{
				"main.js": `import { stat } from "./barrel.js";
				import { statSync } from "node:fs";
				console.log(stat === statSync);`,
				"barrel.js": `export { statSync as stat } from "node:fs";`,
			},
			undefined,
			[[]],
		);
	});

	test("star reexports expose built-in named exports without the default", () => {
		agreeWithNode(
			{
				"main.js": `import * as paths from "./barrel.js";
				console.log(paths.join("fruit", "pear"), typeof paths.default);`,
				"barrel.js": `export * from "node:path";`,
			},
			undefined,
			[[]],
		);
	});

	test("namespace reexports share the built-in namespace", () => {
		agreeWithNode(
			{
				"main.js": `import { paths } from "./barrel.js";
				import * as direct from "node:path";
				console.log(paths === direct);`,
				"barrel.js": `export * as paths from "path";`,
			},
			undefined,
			[[]],
		);
	});

	test("dynamic built-in imports fulfill with a reusable namespace", () => {
		agreeWithNode(
			`
			import("node:path").then((first) => {
				import("path").then((second) => console.log(first === second, first.join("fruit", "pear")));
			});
		`,
			undefined,
			[[]],
		);
	});
});

describe.skipIf(!buildsNative)("Web platform globals", () => {
	test.each([
		[
			"Request, Response and Headers bodies clone and read as text",
			`const request = new Request("http://example.test/basket", {
  method: "POST",
  body: "fig and pear",
  headers: { "x-fruit": "fig" },
})
const copy = request.clone()
const headers = new Headers({ "content-type": "text/plain" })
headers.append("x-crate", "pear")
const response = new Response("quince", { status: 201, headers })
Promise.all([request.text(), copy.text(), response.clone().text(), Response.json({ fruit: "fig" }).json()]).then(
  ([original, cloned, text, json]) =>
    console.log(request.method, request.url, request.headers.get("x-fruit"), original, cloned,
      request.bodyUsed, copy.bodyUsed, response.status, [...response.headers].join(";"), text, json.fruit),
)
`,
		],
		[
			"Blob, File and FormData keep their parts",
			`const blob = new Blob(["fig", " and ", "pear"], { type: "text/plain" })
const file = new File(["quince"], "quince.txt", { type: "text/plain", lastModified: 7 })
const form = new FormData()
form.append("fruit", "fig")
form.append("fruit", "pear")
form.set("basket", file)
blob.slice(4, 7).text().then((slice) =>
  console.log(blob.size, blob.type, slice, file.name, file.size, file.lastModified, file instanceof Blob,
    form.getAll("fruit").join(), form.get("basket").name, [...form.keys()].join()),
)
`,
		],
		[
			"atob, btoa and structuredClone round-trip values",
			`const encoded = btoa("fig and pear")
const source = { fruit: ["fig", "pear"], count: 3, nested: { ripe: true } }
source.self = source
const copy = structuredClone(source)
console.log(encoded, atob(encoded), copy !== source, copy.self === copy, copy.fruit.join(), copy.nested.ripe)
try {
  structuredClone(() => 1)
} catch (error) {
  console.log(error.name)
}
`,
		],
		[
			"Event, EventTarget and AbortController dispatch and abort",
			`const target = new EventTarget()
const seen = []
target.addEventListener("ripe", (event) => seen.push(event.type + ":" + event.detail), { once: true })
target.dispatchEvent(new CustomEvent("ripe", { detail: "fig" }))
target.dispatchEvent(new CustomEvent("ripe", { detail: "pear" }))
const controller = new AbortController()
controller.signal.addEventListener("abort", () => seen.push("aborted:" + controller.signal.reason))
controller.abort("enough")
const event = new Event("fall", { cancelable: true })
event.preventDefault()
console.log(seen.join(), controller.signal.aborted, event.defaultPrevented, new DOMException("late", "AbortError").name)
const timed = AbortSignal.timeout(5)
timed.addEventListener("abort", () => console.log("timeout", timed.reason.name))
`,
		],
		[
			"a Response body reads as a ReadableStream the program never names",
			`const body = new Response("fig and pear").body
const reader = body.getReader()
const decoder = new TextDecoder()
const chunks = []
function pump() {
  return reader.read().then(({ value, done }) => {
    if (done) return console.log(chunks.join(""), body.constructor.name, body.locked)
    chunks.push(decoder.decode(value, { stream: true }))
    return pump()
  })
}
pump()
`,
		],
		[
			"CompressionStream and DecompressionStream round-trip gzip",
			`const text = "fig and pear ".repeat(20)
const compressed = new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"))
new Response(compressed).arrayBuffer().then((bytes) => {
  const restored = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"))
  return new Response(restored).text().then((back) => console.log(back === text, bytes.byteLength < text.length))
})
`,
		],
		[
			"URLPattern matches and captures path groups",
			`const pattern = new URLPattern({ pathname: "/fruit/:name" })
console.log(pattern.test("http://example.test/fruit/fig"), pattern.exec("http://example.test/fruit/pear").pathname.groups.name, pattern.pathname)
`,
		],
		[
			"crypto fills random values and digests through crypto.subtle",
			`const bytes = crypto.getRandomValues(new Uint8Array(12))
crypto.subtle.digest("SHA-256", new TextEncoder().encode("fig and pear")).then((digest) =>
  console.log(bytes.length, typeof crypto.subtle, crypto instanceof Crypto, crypto.randomUUID().length,
    Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("")),
)
`,
		],
	])("%s", (_behavior, source) => agreeWithNode(source, undefined, [[]]));

	test("every Web global the runtime declares has Node's type", () => {
		const names = [...WEB_GLOBAL_INSTALLERS.keys()];
		agreeWithNode(
			`console.log([${names.map((name) => `typeof ${name}`).join(", ")}].join())\n`,
			undefined,
			[[]],
		);
	});

	test("fetch sends a request to a loopback server and reads its response", async () => {
		const server = spawn(
			process.execPath,
			[
				"--input-type=module",
				"--eval",
				`import { createServer } from "node:http";
const server = createServer((request, response) => {
  let body = "";
  request.on("data", (chunk) => (body += chunk));
  request.on("end", () => {
    response.setHeader("content-type", "text/plain");
    response.end(request.method + " " + request.url + " " + body);
  });
});
server.listen(0, "127.0.0.1", () => console.log(server.address().port));`,
			],
			{ stdio: ["ignore", "pipe", "inherit"] },
		);
		try {
			const [port] = (await once(server.stdout, "data")) as [Buffer];
			agreeWithNode(
				`fetch("http://127.0.0.1:" + process.argv[2] + "/basket?fruit=fig", { method: "POST", body: "pear" })
  .then((response) => response.text().then((text) => console.log(response.status, response.headers.get("content-type"), text)))
`,
				undefined,
				[[port.toString().trim()]],
			);
		} finally {
			server.kill();
		}
	});
});

describe.skipIf(!buildsNative)("values read once while nothing can change them", () => {
	const n = "const n = Number(process.argv[2]);\n";
	const cases: ReadonlyArray<readonly [name: string, source: string]> = [
		[
			"a callback updates a captured variable between two reads",
			`function counter(start) {
	let value = start
	const read = (between) => {
		const before = value
		between()
		return [before, value, value === before]
	}
	return [read, () => { value += 1 }]
}
const [read, bump] = counter(n)
console.log(read(bump), read(() => {}))`,
		],
		[
			"a capture is read around a call and in its handler",
			`const make = (point) => (between) => {
	try {
		return [point.x, between(point), point.x, point === point]
	} catch (error) {
		return [error.message, point.x]
	}
}
const read = make({ x: n })
console.log(read((point) => { point.x++ }), read(() => { throw new Error("stop") }))`,
		],
		[
			"loop closures each keep the binding of their iteration",
			`const reads = []
for (let i = 0; i < 3; i++) {
	reads.push((step) => { const before = i; i += step; return [before, i, i + n, i + n] })
}
console.log(reads.map((read) => read(10)), reads.map((read) => read(0)))`,
		],
		[
			"an async function and a generator read a binding on both sides of a suspension",
			`let shared = n
const settled = { value: n }
async function waits(fixed) {
	const read = async () => {
		const before = [shared, settled.value, typeof fixed, fixed + 1]
		await null
		return [before, shared, settled.value, typeof fixed, fixed + 1]
	}
	const pending = read()
	shared = "later"
	settled.value = "later"
	return pending
}
function* yields(fixed) {
	const own = { value: fixed }
	const before = shared
	const sent = yield own
	return [before, shared, own.value, sent + fixed, sent + fixed]
}
const steps = yields(n)
steps.next().value.value = "changed"
shared = "between"
console.log(steps.next(2).value)
waits(n).then((read) => console.log(read))`,
		],
		[
			"a getter runs for every read",
			`let runs = 0
const counted = { get value() { return ++runs * n } }
const twice = (object) => object.value + object.value
console.log(twice(counted), runs, counted.value, counted.value, runs)`,
		],
		[
			"a proxy sees every read, write and conversion",
			`const log = []
const proxy = new Proxy({ value: n }, {
	get(target, key) { log.push("get " + String(key)); return target[key] },
	set(target, key, value) { log.push("set " + key); target[key] = value; return true },
})
const use = (object) => {
	const own = { value: 1 }
	const before = own.value + object.value + object.value
	object.value = 3
	own.value = object.value
	return [before, own.value, object.value]
}
console.log(use(proxy), proxy + "" === proxy + "", log)`,
		],
		[
			"a write through an alias reaches the other name",
			`const alias = (same) => {
	const first = { value: n, other: "kept" }
	const second = same ? first : { value: "second", other: "" }
	const before = first.value
	second.value = "written"
	return [before, first.value, first.other, second.value]
}
console.log(alias(n > 0), alias(n <= 0))`,
		],
		[
			"a callee that received an object changes, deletes and redefines its properties",
			`const own = (change) => {
	const point = { x: n, y: 1 }
	const before = point.x + point.y
	change(point)
	return [before, point.x, point.y, point.x]
}
let reads = 0
console.log(
	own((point) => { point.x = "written" }),
	own((point) => { delete point.y }),
	own((point) => Object.defineProperty(point, "x", { get: () => ++reads })),
	own(() => {}),
)
try {
	console.log(own(Object.freeze))
	const frozen = { x: n }
	Object.freeze(frozen)
	frozen.x = 1
} catch (error) {
	console.log(error.name)
}`,
		],
		[
			"an unrelated own write keeps the other property's value",
			`const move = (step) => {
	const point = { x: n, y: step }
	const x = point.x
	point.y = x + step
	const y = point.y
	point.x = y
	return [x, point.x, point.y, y]
}
console.log(move(1), move("s"))`,
		],
		[
			"a getter that allocates and throws leaves the values its handler reads",
			`const holder = {
	get value() {
		let list = []
		for (let i = 0; i < 40; i++) list = [list, { i }, "text" + i]
		throw new Error("spent " + list.length)
	},
}
const make = (text) => (object) => {
	const label = text + n
	const own = { label }
	try {
		return [label, object.value, text + n]
	} catch (error) {
		return [error.message, text + n, label, own.label, typeof object, text]
	}
}
const read = make("label ")
console.log(read(holder), read({ value: { nested: 1 } }))`,
		],
		[
			"NaN equals nothing on any path",
			`const test = (x) => {
	const same = x === x
	if (x === x) return [same, !(x !== x), x < 1, !(x >= 1)]
	return [same, x !== x, x !== x, x < 1, x >= 1, x == x]
}
console.log(test(n), test(NaN), test(0 / 0), test("NaN"))
const ordered = (x) => {
	if (x < 1) return "below"
	return x >= 1 ? "above" : "neither"
}
console.log(ordered(n), ordered(NaN), ordered(undefined))`,
		],
		[
			"zeros keep their signs",
			`const signs = (x) => [1 / (x * 0), 1 / (x * -0), 1 / (x * 0), 0 * x === -0 * x]
const equal = (x) => {
	if (x === 0) return [1 / x, x === -0, Object.is(x, -0)]
	return x
}
console.log(signs(n), equal(-0), equal(0), equal(n))`,
		],
		[
			"every conversion of an object runs, in order",
			`const log = []
const make = (name) => ({
	valueOf() { log.push(name); return log.length },
	toString() { log.push(name + " text"); return name },
})
const use = (a, b) => [a + b, a + b, a * 1, +a, +a, \`\${a}\${a}\`, a < b, a < b, a == 9, a == 9, -b, ~b]
console.log(use(make("a"), make("b")), use(n, make("c")), log)`,
		],
		[
			"a join brings another value or another object",
			`const join = (flag, x) => {
	let object = { value: x, kind: "first" }
	let sum = x + 1
	if (flag) {
		object = { value: "other", kind: "second" }
		sum = x + 2
	}
	const before = [object.value, object.kind, sum]
	if (flag) object.value = sum
	return [before, object.value, x + 1, flag ? "yes" : "no"]
}
const again = (limit) => {
	const seen = []
	const state = { step: 0 }
	for (let i = 0; i < limit; i++) {
		seen.push(state.step, i * 2, i * 2)
		state.step = i * 2 + 1
	}
	return [seen, state.step]
}
const given = (limit, change) => {
	const state = { step: 0 }
	const seen = []
	for (let i = 0; i < limit; i++) {
		seen[i] = state.step
		change(state)
	}
	return seen
}
const count = (state) => { state.step++ }
console.log(join(n > 0, n), join(n <= 0, n), again(3), given(3, count))`,
		],
		[
			"a function that takes and gives several fields is called in a handler and in an async function",
			`function pair(p, by) {
	let sum = 0
	for (let i = 0; i < 3; i++) sum += p.x * i
	return { sum: sum + by, difference: p.x - by }
}
const both = (x) => pair({ x }, 1).sum + pair({ x }, 2).difference
const handled = (x) => {
	let last
	try {
		last = pair({ x }, 1).sum
		return [pair({ x }, 2).sum, pair({ x }, 3).difference, last]
	} catch (error) {
		return [error.name, last]
	}
}
const awaited = async (x) => {
	const { sum, difference } = pair({ x }, await 4)
	return [sum, difference, pair({ x }, await sum).difference]
}
console.log(both(n), handled(n), handled(Symbol()), handled(2n))
awaited(n).then((seen) => console.log(seen))`,
		],
		[
			"an object holds two others under one name",
			`const held = (x) => {
	const first = { at: x }, second = { at: x + 1 }
	const outer = { inner: first, inner: second }
	first.at = "first"
	return [outer.inner.at, first.at, second.at]
}
console.log(held(n))`,
		],
		[
			"objects that joined change through an alias, a getter, a throw and a callback",
			`const joined = (flag, between) => {
	const first = { value: n, kind: "first" }
	const second = { kind: "second", value: "other" }
	let object = flag ? first : second
	const before = [object.value, object.value]
	first.value = "alias"
	const written = [object.value, object.kind, object.value]
	if (n < 0) object = { value: "third", kind: "third" }
	try {
		between(object)
		return [before, written, object.value, object.value, object.kind]
	} catch (error) {
		return [before, written, error.message, object.value, object.value, object.kind]
	}
}
let reads = 0
const changes = [
	() => {},
	(object) => { object.value = "callback" },
	(object) => Object.defineProperty(object, "value", { get: () => ++reads }),
	(object) => { delete object.kind; throw new Error("after " + object.value) },
	(object) => { joined(true, (inner) => { inner.value = object.value; object.value = "reentered" }) },
]
for (const change of changes) console.log(joined(true, change), joined(false, change), reads)`,
		],
	];
	const stress = { MAL_GC_STRESS: "1", MAL_GC_VERIFY: "1" };
	const everywhere = (files: string | Record<string, string>, entry?: string) => {
		agreeWithNode(files, undefined, [["7"], ["-3"], ["abc"]], entry);
		agreeWithNode(files, stress, [["7"], ["-3"]], entry, true);
	};

	test.each(cases)("%s", (_, source) => {
		everywhere(n + source);
	});

	test("one of 400 fields is read after each of 400 joins", () => {
		const each = (text: (at: number) => string) =>
			Array.from({ length: 400 }, (_, at) => text(at)).join(", ");
		const literal = `{ ${each((at) => `p${at}: a`)} }`;
		agreeWithNode(
			`const f = (a) => {
	const x = ${literal}
	const y = ${literal}
	return [${each((at) => `(a === ${at} ? x : y).p0`)}]
}
const found = f(Number(process.argv[2]))
console.log(found.length, found.every((value) => value === 3))`,
			undefined,
			[["3"]],
		);
	});

	test("functions with 70 records, arguments, arms or variables", () => {
		const each = (text: (at: number) => string, by = "\n") =>
			Array.from({ length: 70 }, (_, at) => text(at)).join(by);
		everywhere(
			`${n}const show = (record) => record.x
const holding = (a) => {
	const all = { ${each((at) => `k${at}: { v: a + ${at} }`, ", ")}, twice: undefined }
	all.k3.v = "written"
	return [${each((at) => `all.k${at}.v`, ", ")}]
}
const late = (see, a) => {
	${each((at) => `const p${at} = { x: a + ${at} }`)}
	let kept = a
	if (see) { kept = 1; see(${each((at) => `p${at}, p${at}`, ", ")}) }
	${each((at) => `const x${at} = p${at}.x`)}
	return [kept, ${each((at) => `x${at}`, ", ")}]
}
const joined = (k) => {
	const a = { x: 1, y: k }, b = { x: 2, y: "b" }
	${each((at) => `a.x = k + ${at}`)}
	let p
	switch (k) { ${each((at) => `case ${at}: p = ${at % 2 ? "a" : "b"}; break;`)} default: p = a }
	if (k > 0) p.x = "joined"
	return [show(p), show(k === 7 ? b : a), a.x, b.x]
}
const constant = (k) => {
	let s, t = 1
	switch (k) { ${each((at) => `case ${at}: s = 1; break;`)} case "abc": s = 2; break; default: s = 1 }
	const off = false
	if (off) t = k
	return [s, s + 1, t + 1]
}
const handled = (g) => {
	${each((at) => `let v${at} = 0`)}
	try { ${each((at) => `v${at} = g(${at})`)} } catch (error) { v0 = error }
	return [${each((at) => `v${at}`, ", ")}]
}
const looped = (rounds) => {
	${each((at) => `let v${at} = ${at}`)}
	while (rounds-- > 0) { ${each((at) => `v${at} = v${(at + 1) % 70} + 1`)} }
	return [${each((at) => `v${at}`, ", ")}]
}
const passed = (g) => {
	const own = (value) => [g.length, value]
	const all = (...given) => given.map((one, at) => one(at)[1]).join()
	return [all(${each(() => "own", ", ")}), own(n)]
}
const write = (...records) => { for (const record of records) record.x += "!" }
console.log(holding(n).join())
console.log(late(undefined, n).join())
console.log(late(write, n).join())
console.log(joined(n).join(), joined(6).join(), constant(n).join(), constant(process.argv[2]).join())
console.log(handled((at) => { if (at === n * 5) throw "thrown"; return at }).join())
console.log(looped(3).join(), passed(show).join())`,
		);
	});

	test("sloppy arguments alias their parameters", () => {
		everywhere(
			{
				"main.cjs": `${n}function mapped(x) {
	const before = x + 1
	arguments[0] = "changed"
	return [before, x + 1, x + 1, arguments[0]]
}
function captured(x) {
	const read = () => [x, x]
	const before = read()
	arguments[0] = "changed"
	return [before, read()]
}
console.log(mapped(n), captured(n))`,
			},
			"main.cjs",
		);
	});
});

describe.skipIf(!buildsNative)("what a closure finds in a name", () => {
	const KEEP = `const n = +process.argv[2];
const log = (...all) => console.log(...all);
const kept = [];
const keep = (f) => (kept.push(f), f);
const all = () => {
	const found = kept.map((f) => { try { return f(); } catch (error) { return error.name; } });
	kept.length = 0;
	return found;
};
`;
	const closures = (source: string, entry?: string) => {
		const files = { [entry ?? "main.js"]: KEEP + source };
		agreeWithNode(files, undefined, [["7"], ["1"]], entry);
		agreeWithNode(
			files,
			{ MAL_GC_STRESS: "1", MAL_GC_VERIFY: "1" },
			[["7"]],
			entry,
			true,
		);
	};

	test("code that runs in another order than it is written", () => {
		closures(`function patterns(a) {
	const [[b = a++] = (keep(() => a), [])] = [];
	const { [(keep(() => a), "c")]: c = (a += 2), d = keep(() => a) } = {};
	log(b, c, d(), a, all());
}
function heads() {
	for (let i = 0; i++ < 3; keep(() => i)) keep(() => i);
	log(all());
	for (let i = 0, step = () => i++; i < 6 && kept.length < 4; step(), i += 2) keep(() => i);
	log(all());
	for (const x of [keep(() => typeof x)]) keep(() => x);
	log(all().length);
	for (const x in { p: 1, q: 2 }) keep(() => x);
	log(all());
}
function clauses(x) {
	switch (x) {
		default:
			let late = x;
			keep(() => late);
		case keep(() => x++):
			keep(() => late);
			x += 5;
			break;
		case 7:
			keep(() => late);
	}
	log(all(), x);
}
function classes(a) {
	class A {
		static first = (a = a + 1);
		static self = A.first;
		own = a;
		#hidden() { return a; }
		read() { return [this.#hidden(), A.first]; }
		static { a++; keep(() => [a, A.self]); }
		[(keep(() => A), "key")]() { return A; }
	}
	const made = new A();
	a *= 2;
	class B extends A {
		constructor() { const early = () => this; keep(early); keep(() => super.read()); log(all()); super(); this.late = early() === this; }
	}
	log(made.own, made.read(), new A().own, new B().late, made.key() === A);
}
function cycle(a) {
	const early = () => odd(a);
	try { log(early()); } catch (error) { log(error.name); }
	const even = (m) => (m <= 0 ? a : odd(m - 1)), odd = (m) => (m <= 0 ? -a : even(m - 1));
	log(even(4), odd(4), early());
}
patterns(n); heads(); clauses(n); clauses(1); classes(n); cycle(n);`);
	});

	test("generators, async functions and handlers", () => {
		closures(`function* steps(a) {
	const before = () => a;
	const sent = yield before();
	const after = () => [a, sent, before()];
	yield after();
	try { yield () => sent; } finally { yield after(); }
}
async function waits(a) {
	const before = () => a;
	const b = await before();
	const after = () => [a, b, before()];
	for (const c of [1, 2]) { await c; keep(() => [c, after()]); }
	return all();
}
async function apart(a, mode) {
	let calls = 0;
	const now = () => a + ++calls;
	const later = () => [a, now(), calls];
	const both = { now, later, sum: () => calls + a };
	keep(now);
	if (mode) await a;
	try {
		if (mode > 1) keep(later);
		const got = await (mode > 2 ? Promise.reject(now()) : now());
		return [got, both.later(), both.sum()];
	} catch (error) {
		return [error, later()];
	}
}
function handler(a) {
	const f = () => a;
	try { keep(() => [a, f()]); if (a) throw a; } catch { const g = () => [f(), a]; keep(g); }
	log(all());
}
const walk = steps(n);
log(walk.next().value, walk.next(8).value, walk.next().value(), walk.next().value);
handler(n); handler(0);
waits(n).then(log).then(async () => {
	for (const mode of [0, 1, 2, 3]) log(await apart(n, mode), all());
});`);
	});

	test("what a function makes only where it needs it", () => {
		closures(`function guarded(a, ...rest) {
	const seen = () => [a, rest.length, total];
	let total = a;
	if (a > 5) { keep(seen); keep(seen); total++; rest.push(total); }
	return a;
}
function rounds(a) {
	const same = () => a;
	const found = [];
	do { var last = [a, () => last.length]; found.push(same); } while (found.length < 3);
	return [new Set(found).size, last[1](), last === last];
}
function cleanup(a) {
	let count = 0;
	const failed = () => ++count + a;
	try { if (a > 5) throw new Error("no"); } catch { return [failed(), failed(), count]; }
	return count;
}
function* passes(...rest) {
	const first = () => rest.concat(yielded);
	let yielded = 0;
	yielded = yield 1;
	if (yielded) yield first();
	rest.length = 0;
	yield first();
}
function ordered(a) {
	log(typeof later === "function", a);
	if (a > 5) { a = later(a); return a; }
	return [again(), a];
	function later(b) { return again() + b; }
	function again() { return a--; }
}
guarded(n, 1, 2); log(all());
log(rounds(n), cleanup(n), ordered(n));
const walk = passes(n, 3);
log(walk.next().value, walk.next(n > 5 ? 8 : 0).value, walk.next().value);`);
	});

	test("sloppy functions in blocks, mapped arguments and variables beside parameters", () => {
		closures(
			`function hoisted(a) {
	log(typeof inner, use());
	{ function inner() { return [a, typeof inner]; } inner(); a++; }
	log(inner());
	inner = 3;
	log(typeof inner, use());
	function use() { return typeof inner + a; }
}
function mapped(a, b) {
	const read = () => [a, b, arguments.length];
	arguments[0] = "changed";
	b = 4;
	return [read(), arguments[1]];
}
function defaults(a, b = () => a, c = (a = 5)) { var a; const inner = () => a; a = 6; return [b(), c, inner()]; }
hoisted(n); log(mapped(n, 2), defaults(n));`,
			"main.cjs",
		);
	});
});

describe.skipIf(!buildsNative)(
	"calls and results resolved before the program runs",
	() => {
		const stress = { MAL_GC_STRESS: "1", MAL_GC_VERIFY: "1" };
		const everywhere = (files: string | Record<string, string>, entry?: string) => {
			agreeWithNode(files, undefined, [["7"], ["abc"]], entry);
			agreeWithNode(files, stress, [["7"]], entry, true);
		};
		const n = "const n = +process.argv[2];\n";

		test.each<[name: string, main: string, parse: string]>([
			[
				"a writer that runs later",
				"console.log(parse.read(n)); parse.swap(); console.log(parse.read(n))",
				"exports.read = (s) => [1, s]; exports.swap = () => { exports.read = (s) => [2, s] }",
			],
			[
				"a replaced module.exports",
				"console.log(parse.read(n), Object.keys(parse))",
				"exports.read = () => 1; module.exports = { read: (s) => [2, s] }",
			],
			[
				"a mutation through an alias",
				'const alias = require("./parse.cjs"); console.log(use(n)); alias["re" + "ad"] = (s) => `alias ${s}`; console.log(use(n))',
				"exports.read = (s) => `own ${s}`",
			],
			[
				"a getter export",
				"console.log(use(n), use(n), parse.reads)",
				'exports.reads = 0; Object.defineProperty(exports, "read", { get() { exports.reads++; return (s) => [exports.reads, s] } })',
			],
			[
				"the receiver of a required member",
				'console.log(require("./parse.cjs").read(n), (0, parse.read)(n))',
				'exports.mark = "own"; exports.read = function (s) { return [this?.mark, s] }',
			],
			[
				"an export that throws, with its frames",
				"try { use(n) } catch (error) { console.log(error.message, error.stack.split('\\n').slice(1, 3).map((line) => /(\\w+) \\(/.exec(line)[1])) }",
				"exports.read = function read(s) { throw new Error(`no ${s}`) }",
			],
		])("CommonJS: %s", (_, main, parse) => {
			everywhere(
				{
					"main.cjs": `${n}const parse = require("./parse.cjs");
function use(s) { return parse.read(s) }
${main}`,
					"parse.cjs": parse,
				},
				"main.cjs",
			);
		});

		test("CommonJS: a cycle that reads an export before and after it exists", () => {
			everywhere(
				{
					"main.cjs": `${n}exports.early = (s) => ["early", s];
const other = require("./other.cjs");
exports.late = (s) => ["late", s];
console.log(other.seen, other.use(n))`,
					"other.cjs": `const main = require("./main.cjs");
exports.use = (s) => [main.early(s), main.late(s)];
try { exports.seen = exports.use(0) } catch (error) { exports.seen = error.name }`,
				},
				"main.cjs",
			);
		});

		const store = `${n}class Store {
	constructor(base) { this.base = base }
	at(i) { return this.base + i }
	use(i) { return this.at(i) }
}
const store = new Store(n);
const use = (i) => store.at(i);
`;
		test.each<[name: string, source: string]>([
			[
				"arguments that replace the method",
				"const replace = () => { Store.prototype.at = () => 0; return 1 }; console.log(store.at(replace()), store.at(1))",
			],
			[
				"an own property that shadows the method",
				"console.log(use(1)); store.at = (i) => `own ${i}`; console.log(use(1), store.use(1)); delete store.at; console.log(use(1))",
			],
			[
				"a subclass that overrides the method",
				"class Sub extends Store { at(i) { return [super.at(i), super.use === this.use] } } console.log(new Sub(2).use(1), store.use(1))",
			],
			[
				"a changed prototype",
				"console.log(use(1)); Store.prototype.at = function (i) { return [this.base, i] }; console.log(use(1)); Object.setPrototypeOf(store, { at: () => 3 }); console.log(use(1))",
			],
			[
				"a getter under the method's name",
				"let reads = 0; Object.defineProperty(Store.prototype, `at`, { get() { reads++; return (i) => i } }); console.log(use(1), use(2), reads)",
			],
			[
				"a proxy receiver",
				"const seen = []; const proxy = new Proxy(store, { get: (o, key, r) => { seen.push(key); return Reflect.get(o, key, r) } }); console.log(Store.prototype.use.call(proxy, 1), seen)",
			],
			[
				"a borrowed method and receiver",
				"const borrowed = { base: `b`, at: store.at, use: store.use }; console.log(borrowed.use(1), store.use.call({ at: () => 9 }, 1)); try { store.use.call({}, 1) } catch (error) { console.log(error.name) } try { store.use.call(null, 1) } catch (error) { console.log(error.name) }",
			],
			[
				"a value that is no longer callable",
				"store.at = 4; try { use(1) } catch (error) { console.log(error instanceof TypeError) }",
			],
			[
				"a method that throws, with its frames",
				"class Bad extends Store { at(i) { throw new RangeError(`at ${i}`) } } const bad = new Bad(1); const run = () => bad.use(n); try { run() } catch (error) { console.log(error.message, error.stack.split(`\\n`).slice(1, 4).map((line) => /(\\w+) \\(/.exec(line)[1])) }",
			],
			[
				"generator and async methods",
				"class Many { *each(i) { yield this; yield i } async later(i) { await 0; return [this === many, i] } } const many = new Many(); const go = async () => { console.log([...many.each(n)][1], await many.later(n)); console.log(many.each(1)[Symbol.toStringTag], many.later(1) instanceof Promise) }; go()",
			],
			[
				"closures of one function over other bindings",
				"const make = (k) => ({ get: () => k }); class Box { constructor(k) { this.get = make(k).get } } const a = new Box(1); const b = new Box(n); const read = (box) => box.get(); console.log(read(a), read(b))",
			],
			[
				"missing, extra and heap arguments",
				"class Args { all(a, b) { return [a, b, arguments.length] } } const args = new Args(); console.log(args.all(), args.all(1), args.all({ n }, [n], `x` + n))",
			],
		])("methods: %s", (_, source) => {
			everywhere(store + source);
		});

		// Verifying the heap at each allocation of a full stack takes longer than a run may.
		test("methods: a recursion that never ends", () => {
			agreeWithNode(
				"class Endless { down() { return 1 + this.down() } } try { new Endless().down() } catch (error) { console.log(error instanceof RangeError) }",
				undefined,
				[[]],
			);
		});

		test.each<[name: string, source: string]>([
			[
				"a string writer next to a number writer",
				"function token(s) { const t = { end: 1 }; if (s > 5) t.end = `end`; return t } console.log(token(n).end + 1, token(1).end + 1)",
			],
			[
				"a second constructor",
				"class A { end = 1 } class B { end = `b` } const token = (s) => s > 5 ? new A() : new B(); function use(s) { return token(s).end + 1 } console.log(use(n), use(1))",
			],
			[
				"an object that escaped",
				"let kept; function token() { const t = { end: 1 }; kept = t; return t } function use(f) { const t = token(); f(); return t.end + 1 } console.log(use(() => {}), use(() => { kept.end = `kept` }))",
			],
			[
				"a getter that changes a field between the call and its read",
				"let runs = 0; class Token { end = 1; get next() { runs++; this.end = `next`; return 0 } } function token() { return new Token() } class Maker { token() { return new Token() } } const maker = new Maker(); function exact() { const t = token(); t.next; return t.end + 1 } function guarded() { const t = maker.token(); return [t.end + 1, t.next, t.end + 1] } function looped() { const t = token(); let sum = 0; for (let i = 0; i < 3; i++) { sum += t.end + 1; t.next } return sum } console.log(exact(), guarded(), looped(), runs)",
			],
			[
				"two results of one function, of which one runs a getter that changes a field",
				"class Token { end = 1; get next() { this.end = `next`; return 0 } } class Maker { token() { return new Token() } } const maker = new Maker(); function first() { const a = maker.token(), x = a.end + 1, b = maker.token(); b.next; return [x, b.end + 1] } function last() { const b = maker.token(); b.next; const y = b.end + 1, a = maker.token(); return [a.end + 1, y] } console.log(first(), last())",
			],
			[
				"a subclass that adds and redefines a field",
				"class Base { end = 1 } class Sub extends Base { extra = 2; end = `sub` } function token(s) { return s ? new Sub() : new Base() } console.log(token(1).end + 1, token(0).end + 1, token(1).extra + 1)",
			],
			[
				"a constructor that returns another object",
				"class Token { end = 1; constructor(s) { if (s > 5) return { end: `other` } } } function token(s) { return new Token(s) } console.log(token(n).end + 1, token(1).end + 1)",
			],
			[
				"a field read before it is written",
				"class Token { end; constructor(s) { this.before = this.end; this.end = s | 0 } } function token(s) { return new Token(s) } const t = token(n); console.log(token(n).before + 1, token(n).end + 1)",
			],
			[
				"a setter an assignment would reach",
				"class Base { set end(value) {} get end() { return `inherited` } } class Token extends Base { constructor() { super(); this.end = 1 } } function token() { return new Token() } function own() { return { end: 1 } } console.log(token().end + 1, own().end + 1)",
			],
			[
				"a Number result whose method is replaced by one that returns a string",
				"class Size { get size() { return 1 } count(i) { return i | 0 } } const size = new Size(); function use(i) { let sum = 0; for (let k = 0; k < 3; k++) { sum = sum + size.count(i) + 1; if (k === 1) Size.prototype.count = () => `text` } return sum } console.log(use(n))",
			],
			[
				"a Number result of a method that throws inside a handler",
				"class Size { count(i) { if (i > 1) throw new Error(`big`); return i | 0 } } const size = new Size(); function use(i) { let sum = 1; try { sum = size.count(i) + sum } catch (error) { sum = `${error.message} ${sum}` } return sum } console.log(use(n), use(1))",
			],
		])("results: %s", (_, source) => {
			everywhere(n + source);
		});
	},
);

describe.skipIf(!buildsNative)("exits of compiled code", () => {
	/**
	 * Every helper that can collect does, before its work, and what was freed is poisoned.
	 * A run that ends with other root or frame stacks than it began with is aborted.
	 */
	const stress = { MAL_GC_STRESS: "1", MAL_GC_VERIFY: "1", MAL_GC_AT_EXIT: "1" };

	describe("reads that leave for the runtime only when they miss", () => {
		const everywhere = (files: string | Record<string, string>) => {
			agreeWithNode(files, undefined, [["7"], ["abc"]]);
			agreeWithNode(files, stress, [["7"]], undefined, true);
		};

		test("an empty binding throws inside and outside a handler, with every live value kept", () => {
			everywhere(`
const n = +process.argv[2]
const text = "live " + n
function read(which) {
  const own = { text: text + which }, size = n * 1.5
  try { return which ? [later, own] : [other(), own] } catch (error) { return [error.name, error.message, own, size] }
}
function other() { return kind + later }
function bare(a, b) { const kept = [a, b]; later; return kept }
console.log(read(0), read(1))
try { bare({ a: n }, [n]) } catch (error) { console.log(error.message, /at (\\w+)/.exec(error.stack)[1]) }
let kind = "kind", later = { value: n }
console.log(read(0), read(1), bare({ a: n }, [n]))
later = undefined
console.log(read(0), read(1))`);
		});

		test("modules in a cycle see each other's writes, empty bindings and hoisted variables", () => {
			everywhere({
				"main.js": `import { step, seen } from "./other.js"
export let count = 10
export var hoisted = "set"
export function up() { return ++count }
for (let i = 0; i < 3; i++) console.log(step(i), count)
count = { now: "an object" }
console.log(step(9), seen)`,
				"other.js": `import { count, hoisted, up } from "./main.js"
export const seen = []
const attempt = () => { try { return count } catch (error) { return error.message } }
seen.push(attempt(), hoisted)
export function step(by) {
  const before = count
  if (typeof before === "number") up()
  seen.push(attempt(), hoisted)
  return [before, count, by]
}`,
			});
		});

		test("private fields of objects that outgrew their cell, functions, arrays and proxies", () => {
			everywhere(`
const n = +process.argv[2]
class Base { constructor(target) { return target } }
class Mark extends Base {
  #mark = { n }
  #count = 0
  static #total = [0]
  static read(from) { from.#count++; this.#total[0]++; return [from.#mark, from.#count, this.#total] }
  static swap(from, value) { const before = from.#mark; from.#mark = value; return before }
}
const large = {}
for (let i = 0; i < 40; i++) large["key" + i] = i
const late = {}
const removed = { a: 1, b: 2, c: 3 }
const targets = [{}, large, late, removed, function named() {}, [1, 2], new Map(), new Proxy({}, {}), Object.freeze({ x: 1 })]
for (const target of targets) if (Object.isExtensible(target)) new Mark(target)
for (let i = 0; i < 40; i++) late["key" + i] = i
delete removed.a
removed.d = 4
const attempt = (run) => { try { return run() } catch (error) { return error.name } }
for (let round = 0; round < 3; round++)
  for (const target of targets) console.log(attempt(() => JSON.stringify(Mark.read(target))), attempt(() => Mark.swap(target, [round])))
for (const target of [null, undefined, n, "text", Symbol.iterator, Object.create(large)]) console.log(attempt(() => Mark.read(target)))`);
		});

		test("named reads that share their miss keep their own position, handler and live values", () => {
			everywhere(`
const n = +process.argv[2]
const log = []
const at = (depth) => /:(\\d+:\\d+)\\)?$/.exec(new Error().stack.split("\\n")[depth])[1]
const note = (name, value) => { log.push(name + "@" + at(4)); return value }
class Row {
  constructor(depth) { this.depth = depth }
  get first() { return note("first", { n }) }
  get second() { return note("second", this.depth > 0 ? read(new Row(this.depth - 1), n * 0.5).length : n / 3) }
  get third() { return note("third", "text " + this.depth) }
  get bad() { note("bad"); throw new RangeError("bad " + this.depth) }
}
function read(row, factor) {
  const first = row.first; const scaled = n * factor
  const second = row.second, third = row.third
  return [first, scaled, second, third, row.depth, row.missing, row.third, factor]
}
function guarded(row, factor) {
  let got = "nothing"; const scaled = n * factor
  try { got = row.first; got = row.second; got = [row.third, row.bad]; got = row.depth } catch (error) { return [got, error.message, scaled, row.third] }
  finally { log.push(row.missing, row.depth) }
}
function thrown(row, factor) { const all = [row.first, n * factor, row.second, row.third]; return [all, row.bad, row.depth] }
function* steps(row) { const own = [n]; yield row.first; yield [row.second, own]; try { yield row.bad } catch (error) { yield error.message } yield [row.third, row.depth, own] }
console.log(JSON.stringify([read(new Row(2), 1.5), guarded(new Row(1), 2.5), [...steps(new Row(1))]]))
try { thrown(new Row(0), 3.5) } catch (error) { console.log(error.message, /at (\\w+).*:(\\d+:\\d+)/.exec(error.stack.split("\\n")[2]).slice(1).join(" ")) }
const shapes = [new Row(0), { first: 1, second: 2, third: 3, depth: 4 }, { depth: 4, third: 3, second: 2, first: 1 }, "text", n, [1], new Proxy({}, { get: (_, key) => String(key) }), Object.create({ third: "inherited" }), null]
for (let round = 0; round < 3; round++) for (const shape of shapes) {
  try { console.log(JSON.stringify(read(shape, round))) } catch (error) { console.log(error.name, /at (\\w+).*:(\\d+:\\d+)/.exec(error.stack.split("\\n")[1]).slice(1).join(" ")) }
}
console.log(log.join(" "))`);
		});

		test("strings read for the first time in any order, in loops, handlers and resumed code", () => {
			everywhere(`
const n = +process.argv[2]
function pick(which, scale) {
  const kept = scale * 1.5
  switch (which) {
    case 0: return ["zero", kept]
    case 1: return ["one" + kept, "zero"]
    case 2: try { throw "two" } catch (caught) { return [caught, "after two", kept] }
    case 3: return { three: "three", other: "one" }
    case 4: return "\\u{1f600} caf\\u00e9" + kept + ""
    default: return ["else", "zero", which]
  }
}
for (const which of [4, 2, 9, 0, 3, 1, 0, 2, 4]) console.log(JSON.stringify(pick(which, n)))
async function later(flag) { const own = [n]; const a = "before"; await null; return [a, flag ? "yes" : "no", "after", own] }
Promise.all([later(false), later(true)]).then((all) => console.log(JSON.stringify(all)))`);
		});

		test("empty closure bindings throw at their own position, inside and outside a handler", () => {
			everywhere(`
const n = +process.argv[2]
// An assignment is compared by its line: V8 points at the operator, this compiler at the name.
const where = (error) => error.name + " " + error.message + " " + /at (assign.*:\\d+(?=:)|(\\w+).*:(\\d+:\\d+))/.exec(error.stack.split("\\n")[1]).slice(1).map((part) => part?.replace(/ .*:/, " ")).join(" ")
const attempt = (run, ...args) => { try { return JSON.stringify(run(...args)) } catch (error) { return where(error) } }
for (let round = 0; round < 2; round++) {
  const read = function read(which, scale) {
    const own = { text: "own " + which }, size = scale * 1.5
    switch (which) {
      case 0: return [a, own, size]
      case 1: return [own, b, size]
      case 2: return [size, own, c]
      case 3: return [d + 1, own]
      case 4: return [own, a, b, c, d, e]
      default: return [size, a]
    }
  }
  const assign = function assign(which, scale) {
    const own = { text: "own " + which }, size = scale * 1.5
    if (which === 0) { e = own; return [e, size] }
    if (which === 1) { a = own; return [a, size] }
    try { b = own; d = size; e = own; return [b, size] } catch (error) { return [own, size, where(error)] }
  }
  const guarded = function guarded(which, scale) {
    let got = [scale * 2.5]; const own = { text: "own " + which }
    try { got = [got, a]; got = [got, b]; got = [got, c, d, e] } catch (error) { return [got, own, where(error)] }
    finally { try { d } catch (error) { got.push(where(error)) } }
    return got
  }
  const all = () => { for (let which = 0; which < 6; which++) console.log(which, attempt(read, which, n), attempt(assign, which % 3, n)); console.log(attempt(guarded, round, n)) }
  all()
  let a = { round }; all()
  let b = [n, round], c = "c" + n; all()
  let d = n * 0.5; const e = null; all()
}`);
		});

		test("a class whose instances have more private fields than a shape holds", () => {
			const names = Array.from({ length: 150 }, (_, at) => `#f${at}`);
			everywhere(`
const n = +process.argv[2]
class Wide {
  ${names.map((name, at) => `${name} = n + ${at};`).join(" ")}
  sum() { let sum = 0; ${names.map((name) => `sum += this.${name};`).join(" ")} return sum }
  turn() { ${names.map((name, at) => `this.${name} = [this.${names[(at + 1) % names.length]}];`).join(" ")} return JSON.stringify([this.#f0, this.#f149, this.#f77]).length }
}
const wide = [new Wide(), new Wide()]
console.log(wide.map((each) => each.sum()), wide[0].turn(), wide[1].sum(), attempt(() => wide[0].sum.call({})))
function attempt(run) { try { return run() } catch (error) { return error.name } }`);
		});
	});

	describe("collections that every kind of exit runs into", () => {
		// Owner: H. What a site forgot to name is gone or reused by the time it is read.
		const COLLECTING = readFileSync(
			path.join(repositoryRoot, "tests/local/collecting-exits.js"),
			"utf8",
		);

		test.each([
			["conservative roots", false],
			["precise roots", true],
		])(
			"a getter, a throw, cleanup and a suspension keep what is live with %s",
			(_, precise) => {
				for (const env of [undefined, stress])
					agreeWithNode(COLLECTING, env, [["7"], ["abc"]], undefined, precise);
			},
		);

		test.each([
			[
				"every site misses, runs its getter once and keeps its position and live values",
				EVERY_SITE_MISSES,
			],
			[
				"one read site answers at any rate of misses and keeps its position and live values",
				MIXED_RATES,
			],
			["a generator that ended is in no trace", ENDS_WITH_REQUESTS],
		])("%s", (_, source) => {
			for (const precise of [false, true])
				for (const env of [undefined, stress])
					agreeWithNode(source, env, [["7"]], undefined, precise);
		});
	});
});

describe.skipIf(!buildsNative)("values of which a caller asks only a part", () => {
	const stress = { MAL_GC_STRESS: "1", MAL_GC_VERIFY: "1" };
	const everywhere = (source: string) => {
		agreeWithNode(source, undefined, [["7"], ["abc"]]);
		agreeWithNode(source, stress, [["7"]], undefined, true);
	};

	test.each<[name: string, source: string]>([
		[
			"a second caller that keeps the object",
			`
function place(i) { return { line: i | 0, column: [i], text: "at " + i } }
const kept = []
const use = (i) => { const at = place(i); return at.line + at.column.length + at.text }
const keep = (i) => { const at = place(i); kept.push(at); return at.line }
console.log(use(n), keep(n), use(1), keep(2))
kept[0].line = "changed"
console.log(kept, kept[0] === kept[1], use(n))`,
		],
		[
			"a field nobody reads whose initializer throws, and what ran before it",
			`
const log = []
const step = (name, value) => { log.push(name); if (value === n) throw new Error(name); return value }
function make(i) { return { a: step("a", 1), unread: step("unread", i), b: step("b", 2) } }
function use(i) { const { a, b } = make(i); return a + b }
for (const i of [n, 0]) {
  try { console.log(use(i)) }
  catch (error) { console.log(error.message, error.stack.split("\\n").slice(1, 4).map((line) => /at (\\w+)/.exec(line)?.[1])) }
}
console.log(log.join())`,
		],
		[
			"a getter, a setter and a prototype in the literal",
			`
let reads = 0
const base = { from: "base" }
function lazy(i) { return { i, get twice() { reads++; return this.i * 2 }, set twice(v) { reads += v } } }
function derived(i) { return { i, __proto__: base } }
function own(i) { return { i, ["__proto__"]: "own" } }
const use = (i) => { const one = lazy(i); return [one.twice, one.twice, derived(i).from, derived(i).i, own(i).i, own(i)["__proto__"]] }
console.log(use(n), use(2), reads)`,
		],
		[
			"a function replaced while the program runs",
			`
function make(i) { return { a: i, b: 1 } }
function use(i) { const made = make(i); return [made.a, made.b] }
console.log(use(n))
make = (i) => ({ a: "replaced", get b() { return i } })
console.log(use(n))`,
		],
		[
			"a recursive factory",
			`
function depth(i, seen) { if (i <= 0) return { size: 0, seen }; const below = depth(i - 1, seen + "," + i); return { size: below.size + 1, seen: below.seen } }
function use(i) { const { size, seen } = depth(i, "s"); return size + seen }
console.log(use(5), use(40).length, use(n))
function endless(i) { const { a, b } = endless(i + 1); return { a: b, b: a } }
try { endless(0).a } catch (error) { console.log(error instanceof RangeError) }`,
		],
		[
			"a result used after a suspension",
			`
function make(i) { return { a: [i], b: { i }, c: i + 0.5 } }
const later = async (i) => { const made = make(i); await null; const a = made.a; await null; return [a, made.b, made.c] }
function* each(i) { const { a, b } = make(i); yield a; yield b; return make(i).c }
later(n).then((all) => console.log(all, [...each(n)]))
const table = { x: 1, y: 2 }
const counted = async () => { const keys = Object.keys(table); await null; table.z = 3; return keys.length + Object.keys(table).length }
counted().then(console.log)`,
		],
		[
			"joins of two functions, and one with a value of another kind",
			`
function near(i) { return { x: i, y: "near" } }
function far(i) { return { y: ["far"], z: 0, x: i * 1.5 } }
function use(i, c) { let at = near(i); if (c) at = far(i); return [at.x, at.y] }
function loop(count) { let at = near(0); for (let i = 0; i < count; i++) at = i % 2 ? near(at.x + 1) : far(at.x + 1); return [at.x, at.y] }
function mixed(i, other) { const at = i > 1 ? near(i) : other; return at.x }
console.log(use(n, 0), use(n, 1), loop(5), loop(0), mixed(2), mixed(0, { x: "other" }))
try { mixed(0) } catch (error) { console.log(error.name) }`,
		],
		[
			"calls inside a handler",
			`
function make(i) { if (i === 1) throw new TypeError("one"); return { a: i, b: [i] } }
function first(i) { let seen = "none"; try { seen = make(i).a } catch (error) { return [seen, error.message] } finally { seen = "done" } return seen }
function both(i) { let seen = 0; try { const { a, b } = make(i); seen = a; seen = b.length } catch (error) { return [seen, error.message] } return seen }
console.log(first(1), first(n), both(1), both(n))`,
		],
		[
			"more fields than arguments, of every kind of value",
			`
function make() { return { a: n, b: -0, c: NaN, d: 0.1, e: "text" + n, f: [n], g: null, h: undefined, i: 7n, j: Symbol.iterator, k: () => n, l: true, m: 2 ** 40 } }
function use() { const { a, b, c, d, e, f, g, h, i, j, k, l, m } = make(); return [a, Object.is(b, -0), c, d + 1, e, f, g, h, i, String(j), k(), l, m + 1] }
function some(x, y, z) { const { m, b, f } = make(x, y, z); return [m, 1 / b, f] }
console.log(use(), some(1, 2, 3))`,
		],
		[
			"a pattern with a default and a nested pattern",
			`
function make(i) { return { a: i > 1 ? i : undefined, inner: { b: i, c: [i, 2] } } }
function use(i) { const { a = "default", inner: { b, c: [, second] } } = make(i); return [a, b, second] }
console.log(use(n), use(0))`,
		],
		[
			"a trace that leaves out the frames up to the function itself",
			`
function make(i, at) { Error.captureStackTrace(at, make); return { a: i, b: [i] } }
const caller = (at) => /at (\\w+)/.exec(at.stack.split("\\n")[1])[1]
function use(i) { const at = {}, { a, b } = make(i, at); return [a, b.length, caller(at)] }
function keep(i) { const at = {}, made = make(i, at); return [made, caller(at)] }
console.log(use(n), keep(n))`,
		],
	])("fields: %s", (_, source) => {
		everywhere(`const n = +process.argv[2];${source}`);
	});

	test.each<[name: string, source: string]>([
		[
			"accessors, which values read and keys leave alone",
			`
let reads = 0
const table = { a: 1, get b() { reads++; return this.a }, set c(value) {} }
console.log(keys(table), reads, values(table), reads)
const throws = { get a() { throw new Error("read") }, b: 1 }
console.log(keys(throws), attempt(() => values(throws)))
const grows = { get a() { this.z = 1; delete this.b; return 0 }, b: 2, c: 3 }
console.log(keys(grows), values(grows), keys(grows))`,
		],
		[
			"symbols, deleted, hidden, integer and inherited properties",
			`
const table = { a: 1, [Symbol("s")]: 2, 7: 3, b: 4, "-1": 5 }
delete table.a
Object.defineProperty(table, "hidden", { value: 6, enumerable: false })
const child = Object.create(table, { own: { value: 1, enumerable: true } })
for (const each of [table, child, Object.create(null), Object.freeze({ x: 1 }), new (class { p = 1; #q = 2; m() {} })(n)])
  console.log(keys(each), values(each))
const large = {}
for (let i = 0; i < 300; i++) large["key" + i] = large[i * 3] = i
for (let i = 0; i < 100; i++) delete large["key" + i * 2]
console.log(keys(large), values(large))`,
		],
		[
			"arrays, strings, other exotic objects and primitives",
			`
const list = [1, , 3]
list.name = "list"
class Named extends Array { get extra() { return 1 } }
for (const each of [list, [], Named.of(1, 2), "text", "\\u{1F600}", new String("ab"), 5, n, true, 7n, Symbol.iterator, () => 1, new Map([[1, 2]]), new Uint8Array(3), new Date(0), /x/g])
  console.log(keys(each), values(each))
const own = (function () { return arguments })(1, 2)
console.log(keys(own), values(own), keys(globalThis) === Object.keys(globalThis).length)`,
		],
		[
			"a proxy, with every trap it sees",
			`
const log = []
const traps = new Proxy({}, { get: (_, trap) => (target, ...rest) => { log.push([trap, ...rest.filter((item) => typeof item !== "object").map(String)].join(" ")); return Reflect[trap](target, ...rest) } })
const proxy = new Proxy({ a: 1, get b() { return 2 }, [Symbol("s")]: 3 }, traps)
console.log(keys(proxy), log.splice(0).join())
console.log(values(proxy), log.splice(0).join())
const refuses = new Proxy({}, { ownKeys() { throw new Error("refused") } })
console.log(attempt(() => keys(refuses)), attempt(() => values(refuses)))`,
		],
		[
			"null and undefined",
			"console.log(attempt(() => keys(null)), attempt(() => values(undefined)), attempt(() => keys()))",
		],
		[
			"a change between the call and the read of its length",
			`
function change(table) { const all = Object.keys(table), rest = Object.values(table); table.added = 1; delete table.a; return [all.length, rest.length, Object.keys(table).length] }
console.log(change({ a: 1, b: 2 }), change({}))
function either(table, c) { const all = c ? Object.keys(table) : c === 0 ? Object.values(table) : [1, 2, 3]; return all.length }
console.log(either({ a: 1 }, 1), either({ a: 1 }, 0), either({ a: 1 }))
function required(table) { const { length } = Object.keys(table); return length > 1 ? "many" : length }
console.log(required({ a: 1 }), required({ a: 1, b: 2 }))
function guarded(table) { try { return Object.keys(table).length } catch (error) { return error.name } }
console.log(guarded({ a: 1 }), guarded(null))`,
		],
	])("counts: %s", (_, source) => {
		everywhere(`const n = +process.argv[2];
const keys = (value) => Object.keys(value).length
const values = (value) => { const all = Object.values(value); return all.length }
const attempt = (run) => { try { return run() } catch (error) { return error.name } }
${source}`);
	});
});

/** Code for `x` and `pad`. What a pass may add to a function is a share of what it has. */
const LONG = Array.from(
	{ length: 90 },
	(_, at) => `pad = (pad * ${at + 3} + x) | 0`,
).join("; ");

describe.skipIf(!buildsNative)("records only their own function observes", () => {
	const stress = { MAL_GC_STRESS: "1", MAL_GC_VERIFY: "1" };
	const prelude = `
const n = +process.argv[2];
let log = [];
const step = (name, value) => { log.push(name); if (value === "throw") throw new Error(name); return value };
const show = (...values) => { console.log(...values, log.join()); log = [] };`;

	test.each<[name: string, source: string]>([
		[
			"an update runs both initializers and its value in order",
			`
function updated(a, b) { const p = { start: 0, end: a() }; p.end = b(); return p.end }
function renamed(first, next) { const cell = { end: first(), size: first() }; cell.size += next(); return cell.end + ":" + cell.size-- + ":" + cell.size }
show(updated(() => step("a", 1), () => step("b", n)), renamed(() => step("c", n), () => step("d", "2")))`,
		],
		[
			"a join runs one arm, whose other fields still take effect",
			`
function joined(flag, a, b) { const p = flag ? { end: a() } : { end: b() }; return p.end }
function wider(flag) { const p = flag ? { end: step("x", 1), size: step("y", 2) } : { size: step("z", n), end: "s", size: step("again", 4) }; return p.size + p.end }
show(joined(n > 1, () => step("a", 1), () => step("b", 2)), joined(n < 1, () => step("a", 1), () => step("b", 2)), wider(n > 1), wider(false))`,
		],
		[
			"a handler sees the fields as the throw left them",
			`
function caught(values) { const p = { at: 0, seen: "none" }; try { for (const value of values) { p.at++; p.seen = step("v" + p.at, value); p.at += 10 } } catch (error) { return [error.message, p.at, p.seen] } finally { step("f" + p.at) } return [p.at, p.seen] }
function kept(act) { const p = { at: 0 }; try { act(0); p.at = 1; act(1); p.at = 2; act(2) } catch { return p.at } return 9 }
const until = (last) => (at) => step("k" + at, at === last ? "throw" : at);
show(caught([n, "throw", 3]), caught([1, 2]), caught([]), kept(until(0)), kept(until(1)), kept(until(2)), kept(until(n)))`,
		],
		[
			"loops update, replace and exchange records",
			`
function count(limit) { const p = { n: 0, last: "none" }; while (p.n < limit) { p.last = p.n; p.n++; if (p.n === 3) continue; if (p.n > 5) break } return [p.n, p.last] }
function replace(limit) { let p = { n: 0, text: "" }; while (p.n < limit && p.n < 9) p = { text: p.text + p.n, n: p.n + 2 }; return p }
function text(limit) { const { n: end, text: all } = replace(limit); let p = { n: 0, text: "" }; while (p.n < limit && p.n < 9) p = { text: p.text + p.n, n: p.n + 2 }; return [end, all, p.n, p.text] }
function exchange(rounds) { let a = { n: 0 }, b = { n: 100 }; for (let i = 0; i < rounds && i < 9; i++) { const t = a; a = b; b = t; a.n++ } return a.n + "/" + b.n }
function least(limit) { const p = { n: 0, last: "none" }; while (p.n < limit) { p.last = p.n; p.n++; if (p.n > 5) break } return [p.n, p.last] }
function inner(limit) { const p = { n: 0 }; let turns = 0; while (step("n" + p.n, p.n < limit && p.n < 9)) for (;;) { if (++turns % 3 === 0) break; p.n++ } return p.n + "/" + turns }
show(count(n), text(n), exchange(n), exchange(2), least(n), inner(n))`,
		],
		[
			"loops keep a record in some rounds and replace or write it in others",
			`
function skip(limit) { let p = { n: 0 }; let i = 0; while (i < limit && i < 9) { i++; if (i & 1) continue; p = { n: p.n + i } } return p.n }
function wrote(limit) { let p = { n: 0, last: "none" }; let i = 0; while (i < limit && i < 9) { i++; if (i % 3 === 1) { p.n += i; continue } if (i % 3 === 2) { p.last = i; continue } p = { last: p.last + "/" + i, n: p.n * 2 } } return p.n + ":" + p.last }
function traded(limit) { let p = { n: 0 }, q = { n: 100 }; let i = 0; while (i < limit && i < 9) { i++; if (i & 1) continue; if (i & 2) { const t = p; p = q; q = t; continue } p.n++; q = { n: q.n + p.n } } return p.n + "," + q.n }
function again(limit) { let p = { n: 1 }; a: for (;;) { for (let i = 0; i < limit && i < 9; i++) { if (i === 2) continue; if (step("at" + p.n, p.n) > 20) break a; if (i === 3) { p = { n: p.n * 2 }; continue a } p.n++ } return p.n } return -p.n }
function thrown(limit) { let p = { n: 0 }; let i = 0; while (i < limit && i < 9) { i++; try { if (i & 1) continue; if (i === 4) throw p; p = { n: p.n + i } } catch (error) { p.n = error.n + 50 } } return p.n }
for (const limit of [n, 2, 5]) show(skip(limit), wrote(limit), traded(limit), again(limit), thrown(limit))`,
		],
		[
			"a record stays one object under two names, in another object, for a caller and in a comparison",
			`
function names(flag) { const a = { n: 0 }; let p = { n: 1 }; if (flag) p = a; p.n = 7; return a.n }
function twice(flag) { const a = { n: 0 }; let p = { n: 1 }, q = { n: 2 }; if (flag) { p = a; q = a } p.n = 7; return q.n + "," + (p === q) }
function handed(use) { const p = { n: 1 }; use(p); p.n += 1; return p.n }
function nested(value) { const p = { n: 0 }, q = { p: null }; q.p = p; p.n = value; const { ...copy } = p; p.n = "after"; return [q, copy] }
function shared(flag, use) { const q = { n: 0 }; use(q); let p = { n: 1 }; if (flag) p = q; p.n += 2; return p.n + ":" + q.n }
show(nested(n), shared(true, (q) => { q.n = n }), shared(false, (q) => { q.n = n })); show(names(true), names(false), twice(true), twice(false), handed((p) => { p.n = n }), handed((p) => { Object.defineProperty(p, "n", { get: () => step("get", 5), set() { step("set") } }) }))`,
		],
		[
			"small functions read, write and make the records of their callers",
			`
function width(p) { return p.end - p.start }
function span(start, end) { return { end, start } }
function either(a, b) { if (a > b) return { start: b, end: a, turned: "yes" }; return { start: a, end: b, turned: "no" } }
function update(p, enabled, y) { if (enabled) p.x = y }
function climb(p) { for (let i = 0; i < 3 && p.at < 9; i++) { p.at++; p.steps += p.at } }
const passed = (a, b) => width(span(a, b))
const picked = (flag, a, b) => width(flag ? { start: a, end: b } : { start: b, end: a, more: [a] })
const ordered = (a, b) => { const p = either(a, b); return width(p) + p.turned }
const updated = (enabled, y) => { const p = { x: "first" }; update(p, enabled, y); return p.x }
const climbed = (rounds) => { const p = { at: 0, steps: "" }; for (let i = 0; i < rounds && i < 4; i++) climb(p); return p.steps + "/" + p.at }
const once = (value) => width({ start: { valueOf: () => step("start", 1) }, end: { valueOf: () => step("end", value) } })
show(passed(n, 9), picked(n > 1, n, 9), picked(false, n, 9), ordered(n, 3), ordered(3, n), updated(true, n), updated(false, n), climbed(n), once(n))`,
		],
		[
			"small functions keep the records of their callers, replace a field or throw between two",
			`
const kept = []
function keep(p) { kept.push(p); return p.x }
function set(p, x) { p.x = x; return p }
function move(p, q) { p.x = 1; return q.x }
function fill(p, value) { p.x = value; step("fill", value); p.y = value }
const later = () => { for (const p of kept) p.x += "!" }
const seen = (x) => { const p = { x, y: 0 }; const first = keep(p); p.y = first; later(); return p.x }
const same = (x) => { const p = { x }; return set(p, 1) === p && set({ x }, 2).x + move(p, p) + move({ x: 5 }, p) }
const failed = (value) => { const p = { x: "x", y: "y" }; try { fill(p, 1); fill(p, value) } catch (error) { p.y += error.message } return p.x + p.y }
show(seen(n), seen("s"), same(n), failed("throw"), failed(n), JSON.stringify(kept), kept[0] === kept[1])`,
		],
		[
			"records in records, and what only code that never runs observes",
			`
const DEBUG = false
const tree = (a) => { const p = { left: { v: a }, right: { v: 1 } }; const q = p.left; q.v += 1; p.right.v = p.left.v; return p.right.v + ":" + (p.left === q) }
const swapped = (a) => { const p = { in: { v: a } }, old = p.in; p.in = { v: "new" }; old.v = "old"; return p.in.v + old.v }
const shared = (a) => { const o = { v: 0 }, p = { x: o, y: o }; p.x.v = a; if (DEBUG) step(p); return p.y.v }
const looped = (rounds) => { const p = { at: { n: 0 }, all: "" }; while (p.at.n < rounds && p.at.n < 5) { p.at.n++; p.all += p.at.n; if (DEBUG) step(p.at) } return p.all }
const handled = (value) => { const p = { v: 0 }; try { p.v = 1; step("h", value); p.v = 2; if (DEBUG) step(p) } catch { return "caught " + p.v } return p.v }
const given = (value) => { const p = { in: { v: value } }; ((o) => { o.in.v = o; o.in = { v: 2 } })(p); return p.in.v }
show(tree(n), swapped(n), shared(n), looped(n), handled(n), handled("throw"), given(n))`,
		],
		[
			"a record from the only arm that a settled branch leaves",
			`
const settled = (a, b) => {
	let text = ""
	${Array.from({ length: 24 }, (_, at) => `text += a * ${at} + b`).join("; ")}
	const spare = { x: b, y: b }
	const p = true ? { x: a, y: b } : spare
	try { p.x -= b; step(p.y) } catch { p.x = "caught" }
	return [text, p.x, p.y, spare.x].join()
}
show(settled(n, 5), settled(0, "s"))`,
		],
		[
			"an object that one path needs has the fields as they are there, and stays the one that is used",
			`
let saved
const use = (x, y, debug, observe) => { const p = { x }; p.x = y; if (debug) return observe(p); return p.x }
const length = (first, second, observe) => { const p = { start: first(), end: second() }; if (observe) observe(p); return p.end - p.start }
const from = (end, observe) => { const p = { start: 2, end }; if (observe) observe(p); return p.end - p.start }
const accessor = (p) => { saved = p; Object.defineProperty(p, "end", { get() { p.start = 4; return step("get", 10) } }) }
const lazy = () => ({ valueOf() { if (saved) saved.start = 4; return step("valueOf", 10) } })
const twice = (a, b, see) => { const p = { a, b }; if (a) see(p); p.a = 7; if (b) see(p); return p.a + p.b }
const chosen = (a, see) => { const p = { a }, q = { a: 1 }; const r = a ? p : q; if (a) see(p); p.a += 1; return r.a + ":" + q.a + (r === p) }
const mine = (x, see) => { const p = { x, me: null }; if (x) { p.me = p; see(p) } return p.x }
const own = []
const keep = (p) => { own.push(p); for (const key of Object.keys(p)) if (typeof p[key] === "number") p[key] += 100 }
let sum = (p) => p.x + p.y
const guarded = (x, flag) => { const p = { x, y: 1 }; if (flag) return sum(p) + p.x; return p.x }
show(guarded(n, false), guarded(n, true)); sum = (p) => { p.x += "!"; return p.y }; show(guarded(n, false), guarded(n, true))
show(use(1, n, false), use(1, n, true, (p) => JSON.stringify(p)), length(() => step("a", n), () => step("b", 9)))
show(length(() => step("a", n), () => step("b", 9), (p) => { step("see", 0); p.start = 1 }), from(5), from(5, accessor), saved.start)
show(from(lazy(), (p) => { saved = p }), saved.start); saved = undefined; show(from(lazy()))
show(twice(0, 0, keep), twice(n, 0, keep), twice(0, n, keep), twice(n, n, keep), own.length, own.at(-1) === own.at(-2), JSON.stringify(own))
show(chosen(n, keep), chosen(0, keep), mine(0, keep), mine(n, keep), own.at(-1).me === own.at(-1))
try { show(twice(n, 1, Object.freeze)) } catch (error) { show(error.name) }`,
		],
		[
			"an object that one path needs, in loops, handlers and suspensions",
			`
const seen = []
const see = (p) => { seen.push(p); for (const key of Object.keys(p)) if (typeof p[key] === "number") p[key] += 10; if (seen.length % 4 === 3) step("throw", "throw") }
const attempt = (run) => { try { return run() } catch (error) { return "threw " + (error.message ?? JSON.stringify(error)) } }
const loop = (rounds, at) => { const p = { sum: 0, last: -1 }; for (let i = 0; i < rounds; i++) { p.sum += i; p.last = i; if (i === at) see(p) } return p.sum + p.last }
const each = (rounds, every) => { let sum = 0; for (let i = 0; i < rounds; i++) { const p = { i, twice: i * 2 }; if (i % every === 1) see(p); sum += p.twice + p.i } return sum }
const caught = (x) => { const p = { x, y: 0 }; try { if (x > 1) see(p); p.y = 3 } catch (error) { p.y = error.message } return p.x + ":" + p.y }
const handed = (x, first, second) => { const p = { x }; let q = p; try { q = first(); second() } catch { return q } return p.x }
const thrown = (x) => { const p = { x, y: 1 }; if (x > 5) throw p; if (x > 3) { try { see(p) } finally { p.y = 9 } } return p.y + p.x }
const pair = (x) => { const p = { x }, q = { one: 1, y: x }; if (x) ((...all) => all.forEach(see))(p, q, p); return p.x + q.y + q.one }
function* turns(x) { const p = { x, n: 0 }; p.n++; if (x > 1) yield p; p.n++; yield p.n; return p.x }
const slow = async (x) => { const p = { x, n: 0 }; p.n++; if (x > 1) await see(p); p.n++; return p.n + p.x }
for (let round = 0; round < 3; round++) {
	show(...[-1, 0, 3].map((at) => attempt(() => loop(5, at))), attempt(() => each(5, 2)), attempt(() => each(5, 9)))
	show(...[0, 2, 4, n].flatMap((x) => [caught(x), attempt(() => thrown(x)), attempt(() => pair(x)), attempt(() => JSON.stringify([...turns(x)]))]))
}
show(handed(n, () => { throw 1 }, see).x, handed(n, () => ({ x: "other" }), () => { throw 1 }).x, handed(n, () => 1, () => 1))
show(JSON.stringify(seen))
Promise.all([0, 2, n].map((x) => slow(x).catch((error) => error.message))).then((all) => show(...all, JSON.stringify(seen.at(-1))))`,
		],
		[
			"an object that one path needs, in functions long enough for tests of whether it is there",
			`
const seen = []
const see = (p, ...rest) => { seen.push(p); for (const key of Object.keys(p)) if (typeof p[key] === "number") p[key] += 10; if (seen.length % 5 === 4) step("throw", "throw"); return rest.length }
const attempt = (run) => { try { return run() } catch (error) { return "threw " + error.message } }
const joined = (x, y) => { let pad = x; ${LONG}; const p = { a: x, b: y }, q = { a: 2, b: pad }; const r = x > 1 ? p : q; return [q.b, p.a, r.b, r === p].join() }
const chosen = (x, y) => { let pad = x; ${LONG}; const p = { a: 2, b: pad }; p.a = p.a; const by = pad * (p.a ? y : 2); const q = { a: by, b: y }; const r = x > 1 ? q : p; return [p.a, p.b, q.a, r.b].join() }
const compared = (x, other) => { let pad = x; ${LONG}; const p = { x, y: pad }; let same = "none"; try { if (x > 1) { same = p === other; see(other, same) } } catch { return same + ":" + p.y } return same + ":" + p.x }
const counted = (x) => { let pad = x; ${LONG}; const p = { x, n: 0 }; let at = "start"; try { if (x > 1) { at = "first"; see(p); at = "second"; see(p, p.n) } p.n++ } catch { return at + p.n + p.x } return at + p.n + pad }
const nested = (x, y) => { let pad = x; ${LONG}; const q = { x, y: pad }; if (x > 1) { const p = { q, n: 1, z: 2 }; if (y) see(p); return (p.q === q) + ":" + p.n + p.z } return q.y }
const looped = (x, at) => { let pad = x; ${LONG}; const p = { sum: 0, last: -1 }; let i = 0; do { p.sum += i; p.last = i + pad; if (i === at) see(p) } while (++i < 5); return p.sum + ":" + p.last }
const spun = (x) => { let pad = x; ${LONG}; const p = { n: 0, m: pad }; if (x > 1) see(p); while (p.n < 25) p.n += 7; return p.n + ":" + p.m }
const written = (x, y) => { let pad = x; ${LONG}; const p = { a: x, b: y }; let t; if (x > 1) { see(p); t = p.a } else t = "small"; p.b = t; p.a = p.b; return p.a + ":" + p.b + pad }
const guarded = (x) => { let pad = x; ${LONG}; const p = { x, y: pad }; if (x > 1) see(p); try { p.x = step("in", x); p.y = step("on", x > 5 ? "throw" : x) } catch { p.x += "!" } return p.x + ":" + p.y }
const deny = (p) => { Object.defineProperty(p, "x", { get() { throw new Error("denied") } }) }
const early = (x) => { let pad = x; ${LONG}; const p = { x, y: pad }; try { if (x > 1) deny(p); return p.x + p.y } catch (error) { return error.message } }
const last = (x) => { let pad = x; ${LONG}; const p = { n: 0 }; let q = { n: pad }; do { p.n += 7; if (p.n > 12) see(p); q.n++; if (x > 1) q = p } while (p.n < 30); return p.n + ":" + q.n }
for (let round = 0; round < 3; round++) for (const x of [0, 2, n]) {
	show(joined(x, "y"), chosen(x, "y"), attempt(() => compared(x, { x: 5 })), attempt(() => counted(x)), attempt(() => nested(x, true)), nested(x, false))
	show(early(x), attempt(() => last(x)), attempt(() => looped(x, 2)), looped(x, 9), attempt(() => spun(x)), attempt(() => written(x, 3)), attempt(() => guarded(x)))
}
show(JSON.stringify(seen))`,
		],
		[
			"functions that stay calls get the fields of records in their place",
			`
function area(o, k) { let t = 0; for (let i = 0; i < k; i++) t += (o.right - o.left) * (i & 3) - (o.bottom - o.top) + (t % 7) - (t >> 2); return t + o.left + o.top * 3 }
function outer(o, k) { let s = 0; for (let i = 0; i < 3; i++) s += area(o, k + i) - area({ left: i, right: k, top: s, bottom: o.left }, i + 2); return s }
function walk(p, k) { if (k < 1) return p.x + p.y; let s = walk(p, k - 1) + p.x * k; for (let i = 0; i < 2; i++) s ^= p.y + i; return s }
function add(p, q) { let x = p.x + q.x, y = p.y + q.y; for (let i = 0; i < 3; i++) { x = (x * 3 + i) | 0; y = (y * 5 - i) | 0 } return { x, y } }
function option({ a = 1, b } = {}) { let s = a; for (let i = 0; i < 5; i++) s = (s * 7 + b) | 0; return s }
function asked(o) { let s = 0; for (let i = 0; i < 5; i++) s += i * n; if (o == null || typeof o !== "object") return s; return s + (o ? o.a : "none") }
const joined = (flag) => area(flag ? { left: n, right: 9, top: 2, bottom: 5 } : { bottom: 5, top: n, right: 1, left: 3, more: [n] }, 4)
const looped = () => { const o = { left: 1, right: 2, top: 3, bottom: 4 }; let s = ""; for (let i = 0; i < 4; i++) { o.left = i; o.right += n; s += area(o, i + 2) + " " } return s }
const added = () => { const r = add({ x: n, y: 2 }, { x: 5, y: n }); return r.x - r.y }
show(outer({ left: n, right: 9, top: 2, bottom: 5 }, 7), walk({ x: n, y: 4 }, 5), joined(n > 1), joined(false), looped(), added(), JSON.stringify(add({ x: n, y: 2 }, { x: 5, y: n })))
show(option({ a: undefined, b: n }), option({ a: 5, b: n }), option(), asked({ a: n }), asked(null), asked(n))
const seen = new Proxy({ left: 1, right: { valueOf: () => step("right", 5) }, top: 2, bottom: n }, { get: (o, k) => step(k, o[k]) })
show(area(seen, 2))
let conversions = 0
const failing = { valueOf() { conversions++; throw new Error("no " + conversions) } }
for (let i = 0; i < 2; i++) try { area({ left: failing, right: 1, top: failing, bottom: 1 }, 3) } catch (error) { show(error.message, conversions) }`,
		],
		[
			"fields that travel as Numbers, from inputs of any kind",
			`
const attempt = (run) => { try { return run() } catch (error) { return error.name } }
const noisy = (name, value) => ({ valueOf() { return step(name, value) } })
const inputs = [0, -0, 1.5, -7, 2147483647, NaN, Infinity, "12", "pear", null, undefined, true, 5n, Symbol.iterator, [3], n]
function area(o, k) { let t = 0; for (let i = 0; i < k; i++) t += (o.right - o.left) * (i & 3) - (t % 7) - (t >> 2); return t + o.left * 3 }
function span(o, k) { let t = 0; for (let i = 0; i < k; i++) t += (o.right - o.left) * (i & 3) - i; return t + o.left * 3 }
function inverse(o) { let t = 1; for (let i = 0; i < 4; i++) t = t * 3 - i * t; return t / o.x + ":" + t / o.y }
function least(o) { let t = 0; for (let i = 0; i < 4; i++) t += i * o.x; return t > 9 ? o.y : o.x }
function twice(o) { let t = 0; for (let i = 0; i < 4; i++) t += i * t; return area(o, 4) + area(o, 5) + t }
function sum(p, k) { if (k < 1) return p.x * p.y; let t = 0; for (let i = 0; i < 4; i++) t = (t * 3 + i * k) | 0; return sum(p, k - 1) + p.x * t }
function walk(p) { if (p.x < 0) return 1 + walk(p.next); let t = 0; for (let i = 0; i < 9; i++) t = (t * 3 + i * p.x) | 0; return p.x }
const both = (a, b) => area({ left: +a, right: b | 0 }, 3) - 1
const mixed = (a, b) => span({ left: a, right: +b }, 3)
const joined = (a, b) => twice(a ? { left: +a, right: 1 } : { right: 2, left: +b }) - 1
const updated = (a, b) => { const p = { x: +a, y: b | 0 }; if (p.y) p.x = p.y * p.x; else p.y = -p.x; return inverse(p) }
const replaced = (a, b) => { const p = { x: +a, y: 1 }; if (b) p.y = b; return inverse(p) }
const chosen = (a, b) => 1 / least({ x: +a, y: +b })
const chain = (a, b) => sum({ x: a | 0, y: +b }, 3) - 1
const walked = (a, b) => walk({ x: a | 0, next: { x: b } })
for (const use of [both, mixed, joined, updated, replaced, chosen, chain, walked]) for (const a of inputs) show(...inputs.map((b) => attempt(() => use(a, b))))
for (const use of [both, mixed, joined, updated, replaced, chosen, chain, walked]) show(attempt(() => use(noisy("a", 3), noisy("b", 4))), attempt(() => use(noisy("c", "throw"), noisy("d", 1))), attempt(() => use(noisy("e", 0), noisy("f", "throw"))))`,
		],
		[
			"what a call left in a field decides the operation on it",
			`
const inputs = [n, "a", 41, null, undefined]
let last
function put(p, key, value) { p[key] = value }
function keep(p) { last = p }
function read(p) { return p.x }
function both(p, q) { return p.x + q.x }
function bump(p) { p.x += 1; return p.x }
const attempt = (act) => { try { return act() } catch (error) { return error.message } }
const add = (v) => { const p = { x: 1 }; put(p, "x", v); try { return read(p) + 1 } catch { return "caught" } }
const under = (v) => { const p = { x: 1 }; put(p, "x", v); try { return read(p) < 5 } catch { return "caught" } }
const kept = (v) => { const p = { x: 1 }; keep(p); last.x = v; try { return read(p) - 1 } catch { return "caught" } }
const beside = (v) => { const p = { x: 1 }, q = { x: 2 }; put(q, "x", v); try { return both(p, q) + 1 } catch { return "caught" } }
const twice = (v) => { const p = { x: 1 }; put(p, "x", v); try { return bump(p) + read(p) } catch { return "caught" } }
const filled = (v = 3) => { const p = { x: 1 }; put(p, "x", v); try { return read(p) + 1 } catch { return "caught" } }
const numbers = () => { const p = { x: +n }; try { return read(p) + 1 } catch { return "caught" } }
for (const use of [add, under, kept, beside, twice, filled, numbers]) for (const order of [inputs, inputs.toReversed()]) {
	show(...order.map((v) => attempt(() => use(v))))
	let calls = 0; show(use({ valueOf() { calls++; return 4 } }), calls)
}`,
		],
		[
			"tests that the kind of an operand answers",
			`
const seen = []
${operandTests().join("\n")}
show(seen.join(""), n)`,
		],
		[
			"functions that observe the object of a record get it",
			`
let last
function save(o) { let s = 0; for (let i = 0; i < 4; i++) s += o.v * i; last = o; return s }
function mutate(o) { for (let i = 0; i < 4; i++) o.v = (o.v * 3 + i) | 0; o.w = o.v ^ 5 }
function same(o, p) { let s = o.v; for (let i = 0; i < 6; i++) s = (s * 5 + p.v) | 0; return o === p ? s : -s }
function vector(o) { let s = o.v; for (let i = 0; i < 6; i++) s = (s * 5 + i) | 0; arguments[0].v = 1; return s + o.v + arguments.length }
function caught(o) { let s = o.v; for (let i = 0; i < 6; i++) s = (s * 5 + i) | 0; return () => o.v++ + s }
const saved = () => { const o = { v: n }; const s = save(o); o.v = 77; return [s, last.v, last === o] }
const mutated = () => { const o = { v: n, w: 0 }; mutate(o); return o.v + o.w }
const compared = () => { const o = { v: n }; return [same(o, o), same(o, { v: n })] }
const counted = () => { const o = { v: n }; const next = caught(o); next(); return [next(), o.v] }
show(saved(), mutated(), compared(), vector({ v: n }), counted())`,
		],
		[
			"a name of the record on another one hands on the record itself",
			`
const plain = (out, x) => { const p = { x }, h = { p }; out.x = h.p }
const nested = (out, x) => { const p = { x }, h = { q: { p } }; out.x = h.q.p }
const written = (out, x) => { const p = { x }, h = { p }; h.p.x = [x]; out.x = h.p; return p.x }
const computed = (out, key, x) => { const p = { x }, h = { p }; out[key] = h.p; return p.x }
const later = (out, x) => { const p = { x }, h = { p }; out.x = h.p; out.x.x = "late"; return p.x }
const own = (x) => { const p = { x, self: 0 }, h = { p }; p.self = h.p; return p.self === p && p.self.x }
const thrown = (x) => { const p = { x }, h = { p }; try { throw h.p } catch (e) { return e === p && e.x } }
const taken = { set x(p) { step("set " + typeof p, 0); this.last = p } }
const refusing = { set x(p) { step("refused", "throw") } }
const attempt = (act) => { try { return act() } catch (error) { return error.message } }
for (const put of [plain, nested, written, later, (out, x) => computed(out, "x", x), (out, x) => computed(out, "y" + x, x)]) {
	const out = {}; show(put(out, n), JSON.stringify(out)); show(put(taken, n), JSON.stringify(taken.last)); show(attempt(() => put(refusing, n)))
}
show(own(n), thrown(n))`,
		],
		[
			"a write to a record shows under the name that a dropped branch left it",
			`
const DEBUG = false
const returned = (x) => { const inner = { v: x }, o = { inner, k: x }; if (DEBUG) show(o); o.k++; const p = o.inner; inner.v = o.k; return p }
const joined = (x, y) => { const inner = { v: x }, o = { inner, k: x }; if (DEBUG) show(o); o.k++; const p = y ? o.inner : null; inner.v = o.k; return p }
const captured = (x) => { const inner = { v: x }, o = { inner, k: x }; if (DEBUG) show(o); o.k++; const p = o.inner; inner.v = o.k; return () => p }
const stored = (x) => { const inner = { v: x }, o = { inner, k: x }; if (DEBUG) show(o); o.k++; const { inner: p } = o; inner.v = o.k; return [p] }
show(...[returned(n), joined(n, true), joined(n, false), captured(n)(), stored(n)].map((value) => JSON.stringify(value)))`,
		],
		[
			"a missing field asks the prototype",
			`
function missing(flag, base) { const p = flag ? { end: 1 } : { __proto__: base, size: 2 }; return p.end }
function inherited(value) { const p = { n: value }; return typeof p.toString + p.n }
show(missing(true), missing(false, { get end() { return step("get", n) } }), missing(false), inherited(n))`,
		],
		[
			"fields across suspensions",
			`
function* totals(start) { const p = { sum: start, count: 0 }; try { while (p.count < 4) { p.sum += yield p.sum; p.count++ } } catch (error) { p.count = error.message } finally { step("end" + p.count) } return p.sum + ":" + p.count }
const run = (last) => { const it = totals(n), out = [it.next().value, it.next(1).value, it.next(2).value]; out.push(last(it)); return out };
show(run((it) => it.throw(new Error("in")).value), run((it) => it.return(5).value), run((it) => { it.next(3); return it.next("s").value }))
function* turns(start) { const p = { n: start }; while (p.n < 9) p.n += yield p.n; return p.n }
const it = turns(n); show(it.next().value, it.next(1).value, it.next(1).value, it.next(1).done)
async function slow(times) { const p = { sum: 0, text: "" }; for (let i = 0; i < times; i++) { p.sum += await i; p.text = [p.text, i] } return [p.sum, String(p.text)] }
slow(4).then((value) => show(value))`,
		],
		[
			"arrays that only carry values swap, join, grow by a round and come up short",
			`
const flip = (a, b) => { [a, b] = [b, a]; return [a, b].join() }
const joined = (flag, a) => { const p = flag ? [1, a] : [a]; const [x, y = "none", z = step("z", 3)] = p; return [x, y, z, p.length, p[1], p[7]].join("|") }
const rounds = (limit) => { let p = [0, 1]; for (let i = 0; i < limit && i < 9; i++) p = [p[1], p[0] + p[1]]; return p[0] + "/" + p[1] }
const caught = (act) => { const p = [0, "none"]; try { p[0]++; p[1] = act(1); p[0]++; p[1] = act(2) } catch { return p[0] + ":" + p[1] } return p[1] }
const nested = (a) => { const [[x, y = step("y", 2)], { z }, ...rest] = [[a], { z: step("in", a) }, 4, 5]; rest[0]++; return [x, y, z, rest, Array.isArray(rest)].join(";") }
show(flip(n, "b"), joined(n > 1, n), joined(false, null), joined(true), rounds(n), caught((v) => step("c" + v, v)), caught((v) => step("d" + v, v === 2 ? "throw" : v)), nested(n))`,
		],
		[
			"arrays go between functions as elements, and whole where something else sees them",
			`
const text = "ab12cd345";
function scan(from, kept) { let end = from; while (end < text.length && (text[end] < "a") === (text[from] < "a")) end++; if (kept) return kept; if (end === from) return ["end", from, "extra"]; return [text.slice(from, end), end] }
const all = () => { let at = 0; const seen = []; for (;;) { const [piece, end, more] = scan(at); if (more) return seen.join(); seen.push(piece); at = end } }
const other = (kept) => { const [a, b, c] = scan(0, kept); return [a, b, c].join() }
function area(p, twice) { let sum = 0; for (let i = 0; i < (twice ? 2 : 1); i++) sum += p[0] * p[1] + p.length; return sum }
function total([x, y = step("missing", 5), z]) { let sum = 0; for (let i = 0; i < 2; i++) sum += x * y; return sum + ":" + z }
const last = []; function keep(p) { last.push(p); return p[0] }
const wide = (a) => { const p = [a, 2]; const first = keep(p); last[0][1] = 9; return first + p[1] }
show(all(), other(), other("xy"), other(new Set([1, 2])), other({ *[Symbol.iterator]() { try { yield 1; yield 2; yield 3; yield 4 } finally { step("closed") } } }))
show(area([n, 2], true), area({ 0: 1, 1: 2, length: "x" }), area("35"), total([n]), total([n, 2, 3]), total("45"), wide(n), last.length)
try { total({ 0: 1, 1: 2, length: 2 }) } catch (error) { show(error.name) }`,
		],
		[
			"arrays that are changed in every other way are arrays",
			`
const longer = (a) => { const p = [a]; p[1] = 2; p[4] = 5; return [p.length, p.join()] }
const shorter = (a) => { const p = [a, 2, 3]; p.length = 1; const [x, y] = p; return [x, y, p.length] }
const holes = (a) => { const p = [a, , 3]; const [x, y = "hole", z] = p; return [x, y, z, 1 in p, p.length] }
const gone = (a) => { const p = [a, 2]; delete p[0]; return [p[0], 0 in p, p.length] }
const own = (a) => { const p = [a, 2]; p[Symbol.iterator] = function* () { yield "own" }; const [x, y] = p; return [x, y] }
const same = (a) => { const p = [a]; const q = p; const r = [...p]; q[0] = 7; return [p === q, p === r, p[0], r[0]] }
const keyed = (key) => { const p = [n, 2]; p[key] = 9; return [p[0], p[1], p.length, p[key]] }
const frozen = (a) => { const p = Object.freeze([a]); try { p[0] = 1 } catch (error) { return error.name } }
show(longer(n), shorter(n), holes(n), gone(n), own(n), same(n), keyed("0"), keyed("x"), keyed(3), frozen(n))
function* turns(limit) { let p = [0, ""]; while (p[0] < limit && p[0] < 3) { const sent = yield p[0]; p = [p[0] + 1, p[1] + sent] } return p.length + p[1] }
const it = turns(n); show(it.next().value, it.next("a").value, it.next("b").value, it.next("c").value)
async function slow() { let p = [1, 2], q = 0; for (let i = 0; i < 3; i++) { [p[0], q] = [await q, p[0]]; p = [p[1], p[0]] } return [p, q] }
slow().then((value) => show(JSON.stringify(value)))`,
		],
		[
			"an array that a function returns is cut like any other",
			`
const pair = () => [1, 2], either = (flag) => flag ? [1, 2] : { 0: 3, 1: 4, length: 9 };
const cut = (p, length) => { p.length = length; return p[1] };
const own = (length) => { const p = pair(); p.length = length; const [x, y = "gone"] = p; return x + ":" + y };
const held = (length) => { const o = { p: pair() }; o.p.length = length; return o.p[1] };
const joined = (flag, length) => { let p = pair(); if (flag) p = [3, 4]; p.length = length; return p[1] };
const mixed = (flag, length) => { const p = either(flag); p.length = length; return p[1] + ":" + p.length };
const grown = () => { const p = pair(); p[1] = 5; p[4] = 6; return p[1] + ":" + p.length };
for (const length of [0, 1, 2, 3, -1, 1.5]) for (const run of [() => cut(pair(), length), () => own(length), () => held(length), () => joined(true, length), () => joined(false, length), () => mixed(true, length), () => mixed(false, length)])
	try { show(run()) } catch (error) { show(error.name) }
show(grown())`,
		],
		[
			"an assignment pattern leaves what the iterator and its handler can see",
			`
const values = (...items) => ({ [Symbol.iterator]: () => { let at = 0; return { next: () => ({ value: step("next" + at, items[at++]), done: at > items.length }), return() { step("return"); return {} } } } });
const plain = (source) => { let a = "a", b = "b"; [a, b = a] = source; return [a, b].join() }
const kept = (source) => { let a = "a", b = "b"; try { [a, b] = source } catch { return a + b } return b + a }
const seen = (make) => { let a = "a", b = "b"; [a, b] = make(() => a + b); return [a, b].join() }
const fixed = () => { const c = 1; let a = 0; try { [a, c] = values(5, 6) } catch (error) { return a + error.name } }
const members = (o) => { let i = 0; [o[i++], o[i++]] = [i, step("value", i)]; return JSON.stringify(o) }
const setter = { set 0(v) { step("set " + v) }, get length() { return 1 } };
show(plain(values(1, 2, 3)), plain(values(1)), plain([4]), plain("xyz"), kept(values(1, "throw")), kept(values(1, 2)))
show(seen((read) => values(1, 2, read())), seen((read) => ({ *[Symbol.iterator]() { yield read(); yield read() } })), fixed(), members({}), members(setter))
for (const bad of [null, undefined, 5, {}]) try { plain(bad) } catch (error) { show(error.name) }
try { plain(values("throw")) } catch (error) { show(error.message) }`,
		],
		[
			"an array that a write makes longer counts, and an object is no iterable",
			`
const longer = (a) => { const p = [a]; p[3] = 5; return p.length + ":" + p[3] }
const next = (a) => { const p = [a]; p[1] = 5; const [x, y] = p; return x + y + p.length }
const none = (a) => { const p = { a }; const [] = p; return p.a }
const either = (flag, a) => { const p = flag ? [a, 1] : { a }; const [x] = p; return x }
const caught = (act) => { try { return act(n) } catch (error) { return error.name } }
const copied = (a) => { const p = [...[a, , 3]]; return [p.length, 1 in p, Object.keys(p).join("/")].join() }
const passed = (...all) => [all.length, 1 in all].join()
show(longer(n), next(n), caught(none), caught((a) => either(true, a)), caught((a) => either(false, a)), copied(n), passed(...[n, , 3]))`,
		],
		[
			"a record that a function only hands to itself goes without any field",
			`
let left = 3;
function object(at, end) { if (left-- > 0) object(at, end) }
function array(at, end) { if (left-- > 0) array(at, end) }
for (let i = 0; i < n; i++) { object({}, 0); left += 9; array([], 0) }
show(left, object.length)`,
		],
		[
			"a pattern in another one binds from its own value",
			`
{ const { 0: [x, y] } = [[7, n]]; show(x, y); }
{ const { 0: [x, y], length } = [[7, n], 5]; show(x, y, length); }
{ const { 0: { 0: [x] } } = [[[n]]]; show(x); }
{ const { length: size, 1: [x, ...r] } = [0, [n, 2, 3]]; show(size, x, r); }
{ let x, y; ({ 0: [x, y] } = [[7, n]]); show(x, y); }
{ const list = [[n, 1]]; const [[a, b], ...[[c], d]] = [...list, [3, 4], 5]; show(a, b, c, d); }
{ const list = [[n, 1]]; const [first, [a, b] = [8, 9]] = [...list]; show(first, a, b); }
{ const [[a, b], { c: [d] }] = [[1, n], { c: [4, 5] }]; show(a, b, d); }
{ const [[a] = [6], [b] = [n]] = [undefined, [3]]; show(a, b); }
const map = () => new Map([["m", [1, n]], ["o", "xy"]]);
{ const out = []; for (const [k, [a, b]] of map()) out.push(k, a, b); show(out); }
{ const out = []; for (const [k, { length }] of map()) out.push(k, length); show(out); }
{ const out = []; for (const [[a], b] of [["pq", n], [[3, 4], 5]]) out.push(a, b); show(out); }
{ const out = []; for (const [k, ...[v]] of map()) out.push(k, v); show(out); }
{ const out = []; for (const { 1: [a, b] } of map()) out.push(a, b); show(out); }
{ const out = []; for (const [k, [a, b]] of Object.entries({ p: [1, n], q: "zw" })) out.push(k, a, b); show(out); }
{ const out = []; let k, a, b; for ([k, [a, b]] of map()) out.push(k, a, b); show(out); }
{ const out = [], o = {}; for ([o.k, [o.a]] of map()) out.push(o.k, o.a); show(out); }
{ const f = ([[a, b], c] = [[1, n], 3]) => [a, b, c]; show(f(), f([[4, 5], 6])); }
{ try { for (const [k, [a]] of new Map([["m", 5]])) show(k, a); } catch (e) { show(e.name); } }`,
		],
		[
			"methods that only read a short literal find, join and convert as on an array",
			`
const has = (a, k) => [a, "b", 3].includes(k); const at = (a, k) => [a, "b", 3, a].indexOf(k)
const text = (a, b) => [a, b, "c"].join(), glued = (a) => [a].join("+"), dashed = (a, b) => [a, b].join("--")
const odd = [NaN, 0, -0, undefined, null, "b", 3, 3n, "3", n]
for (const a of odd) show(odd.map((k) => (has(a, k) ? 1 : 0) + ":" + at(a, k)).join())
const named = (name) => ({ toString() { return step(name, name) } })
show(text(null, undefined), text([1, [2, null]], {}), glued(null), glued(n), dashed(named("x"), named("y")), Math.max(...[n, 3], ...[...[9]]))
for (const act of [() => [step("e1", 1), step("e2", "throw")].includes(step("k", 1)), () => text(Symbol("s")), () => dashed(named("throw"), named("z"))]) try { show(act()) } catch (error) { show(error.message) }`,
		],
		[
			"an array that only some paths hand on is the same one to all that get it",
			`
const got = [];
const place = (x, hand) => { const at = [x, x + 1]; at[0] += 5; if (hand) { got.push(at); hand(at); at[1] = "own" } const sum = at[0] + ":" + at[1]; if (hand) got.push(at); return sum }
show(place(n), place(n, () => {}), place(n, (at) => { at.length = 0 }), place(n, (at) => { Object.defineProperty(at, 0, { get() { return step("get", "g") } }) }))
show(got.map((at) => at.join("/")).join(), got[0] === got[1], got[1] === got[2], got.map((at) => at.length).join(), Array.isArray(got[0]))
const caught = (hand) => { const at = [n, 0]; try { at[1] = 1; if (hand) hand(at); at[1] = 2 } catch { return at.join() } return at[0] + "|" + at[1] }
show(caught(), caught((at) => { at[1] = 7; throw new Error() }), caught((at) => { at.push(8) }), caught(Object.freeze))
const rounds = (limit) => { let out = ""; for (let i = 0; i < limit; i++) { const at = [i, i * 2]; if (i % 3 === 1) got.push(at); at[1]++; out += at[0] + at[1] + ","; } return out }
got.length = 0; show(rounds(8), JSON.stringify(got))`,
		],
		[
			"an array that one function makes for another is whole wherever something keeps it",
			`
const kept = [];
const keep = (p) => { kept.push(p); p[0]++; p.push("k") };
function span(text, at) { let end = at; while (text(end)) end++; return [at, end] }
function later(text, at) { let from = at; while (text(-from)) from++; return span(text, from) }
function either(flag, at) { let end = at; while (end % 4) end++; if (flag) return [at, end]; return [at, end, "more"] }
function mixed(flag, at) { let end = at; while (end % 4) end++; return flag ? [at, end] : { 0: at, 1: end, length: 2 } }
function area([x, y], rounds) { let s = 0; for (let i = 0; i < rounds; i++) s += x * y; return s }
function size(p, rounds) { let s = 0; for (let i = 0; i < rounds; i++) s += p.length + p[1]; return s }
const cut = (a) => { const p = [a, 2, 3]; p.length = 1; return p };
const until = (limit) => (at) => at < limit && at >= 0;
const some = (go, all) => { const p = span(until(9), 1); if (go) keep(p); return p[0] + p[1] + (all ? p.length : 0) };
const far = (go) => { const p = later(until(6), 2); const [from, to] = p; if (go) { keep(p); return p.join("/") } return from + to };
const copy = (go) => { const p = cut(n); if (go) keep(p); return p[0] + ":" + p.length };
for (const go of [false, true]) show(some(go), some(go, true), far(go), copy(go));
show(area(span(until(5), 2), 3), area(later(until(5), 2), 3), size(span(until(5), 2), 3), size(either(n > 5, 3), 2), area(either(n > 5, 3), 2));
const joined = (flag) => { const p = flag ? span(until(3), 1) : [n, 4]; const [a, b] = p; return a + "," + b };
const lengths = (flag) => { const p = either(flag, 1); const [, , c = "none"] = p; if (p.length > 2) keep(p); return p[1] + c };
show(joined(true), joined(false), lengths(true), lengths(false));
for (const flag of [true, false]) try { const [a, b] = mixed(flag, 1); show(a, b) } catch (error) { show(error.name) }
for (const flag of [true, false]) try { show(area(mixed(flag, 1), 2)) } catch (error) { show(error.name) }
let total = 0; for (let i = 0; i < 9; i++) { const [a, b] = span(until(i), 0); total += a - b } show(total);
show(JSON.stringify(kept), kept.every(Array.isArray), new Set(kept).size)`,
		],
		[
			"a loop over the entries of an object reads all of them first",
			`
const pairs = (object) => { const out = []; for (const [key, value] of Object.entries(object)) out.push(key, value); return JSON.stringify(out) }
const whole = (object) => { const out = []; for (const entry of Object.entries(object)) { entry.push(9); out.push(entry) } return JSON.stringify(out) }
const early = (object) => { for (const [key, value] of Object.entries(object)) if (value === n) return key; return "none" }
function* lazily(object) { for (const [key, value] of Object.entries(object)) yield key + value }
const wide = Object.fromEntries(Array.from({ length: 70 }, (_, i) => ["w" + i, i]));
const traps = { ownKeys(t) { step("keys"); return Reflect.ownKeys(t) }, get(t, k) { return step("get " + String(k), t[k]) } };
for (const object of [{ a: 1, b: n, 3: "x" }, {}, [5, , n], "h\u00e9", 4, wide, { get g() { return step("g", "got") }, h: n }, { [Symbol("s")]: 1, t: 2 }, new Proxy({ a: 1, b: n }, traps)])
	show(pairs(object), whole(object), early(object), [...lazily(object)].join())
for (const bad of [null, undefined, { a: 1, get b() { return step("b", "throw") } }]) try { pairs(bad) } catch (error) { show(error.name, error.message) }
const gone = { get a() { delete gone.b; return 1 }, b: 2, c: 3 }; show(pairs(gone))
const grown = { a: 1, b: 2 }; const met = []; for (const [k, v] of Object.entries(grown)) { grown.b = 5; grown.c = 6; met.push(k, v) } show(met.join())
const mixed = []; for (const [k, v, more = "none"] of Object.entries(grown)) mixed.push(k, v, more); for (const [k, ...rest] of Object.entries(grown)) mixed.push(k, rest.length, rest); for (const { 0: k, length } of Object.entries(grown)) mixed.push(k + length); show(mixed.join())
{ const Object = { entries: (value) => [[value, "own"]] }; const seen = []; for (const [k, v] of Object.entries(n)) seen.push(k, v); show(seen.join()) }`,
		],
		[
			"a rest element gets a new array of all that is left",
			`
const rest = (source) => { const [first, ...others] = source; others.push("own"); return [first, others.length, 1 in others, others] }
const dense = [{ n: 1 }, { n: 2 }, { n: 3 }], cut = [1, 2], shifted = [0, 1, 2, 3]; cut.length = 4; shifted.shift();
const own = [1, 2, 3]; own[Symbol.iterator] = function* () { yield "a"; yield "b" };
for (const source of [dense, [1], [], [1, , 3], cut, shifted, own, "a\u00e9\u{1f600}z", new Map([[1, 2], [3, 4]]), new Set([1, 2, 3]), new Uint8Array([1, 2, 3]), (function* () { yield 1; yield 2; yield 3 })()]) show(JSON.stringify(rest(source)))
show(dense.length, rest(dense)[3][0] === dense[1])
const steps = (last) => ({ [Symbol.iterator]: () => { let i = 0; return { next() { step("next"); if (i === 2) return last(); return { value: i++, done: false } }, return() { step("return"); return {} } } } });
for (const last of [() => ({ done: true }), () => step("last", "throw"), () => 5]) try { show(JSON.stringify(rest(steps(last)))) } catch (error) { show(error.name, error.message) }
const past = () => { const [a, b, c, ...others] = steps(() => ({ done: true })); return [a, b, c, others.length].join() }; show(past())
const nested = () => { const [a, ...[b, ...c]] = new Set([1, 2, 3, 4]); const o = {}; let x; [x, ...o.rest] = new Set([1, 2, 3]); return JSON.stringify([a, b, c, x, o]) }; show(nested())`,
		],
		[
			"loops over entries get both values, whatever makes the entries",
			`
const map = new Map([["a", n], ["b", 2], ["c", 3]]), set = new Set([4, "five"]);
const pairs = (source) => { let out = ""; for (const [k, v] of source) out += k + "=" + v + ";"; return out }
const parts = (source) => { let out = ""; for (const [, v, more = "none"] of source) out += v + more; for (const [k] of source) out += k; for (const [] of source) out += "."; return out }
const assigned = (source) => { let k, v; for ([k, v] of source) if (v === 2) break; return k + v }
const closures = (source) => { const all = []; for (const [k, v] of source) all.push(() => k + v); return all.map((read) => read()).join() }
const within = () => { let out = ""; for (const [k, v] of map) for (const [i, x] of [k, v].entries()) { for (const [s] of set.entries()) out += s; out += i + x } return out }
const holed = [1, , 3]; const typed = new Uint8Array([7, 8]);
show(pairs(map), pairs(set.entries()), pairs(holed.entries()), pairs(typed.entries()), pairs(Object.entries({ x: 1, y: n })), pairs(["ab", [1, 2], new Set([5, 6])]))
show(parts(map), parts([...map]), assigned(map), assigned([[1, 2], [3, 4]]), closures(map), within())
const grown = new Map([[1, 1]]); let turns = 0; for (const [k, v] of grown) { if (turns++ < 5) grown.set(k + 1, v * 2); grown.delete(k) } show(turns, grown.size)
const it = map.entries(); it.next(); show(pairs(it), pairs(it))
function* lazy() { try { for (const [k, v] of map) yield k + v } finally { step("end") } } const g = lazy(); show(g.next().value, g.next().value, g.return(5).value)
class Own extends Map { *[Symbol.iterator]() { yield ["own", 1] } } show(pairs(new Own([[1, 2]])))
for (const bad of [[1], [[1, 2], null], 5]) try { pairs(bad) } catch (error) { show(error.message) }
const slow = async () => { let out = ""; for (const [k, v] of map) { await null; out += k + v } for await (const [k, v] of map) out += v + k; return out }
slow().then((value) => show(value))`,
		],
	])("%s", (_, source) => {
		agreeWithNode(prelude + source, undefined, [["7"], ["0"], ["abc"]]);
		agreeWithNode(prelude + source, stress, [["7"]], undefined, true);
	});
});

describe.skipIf(!buildsNative)("arguments and results in registers", () => {
	const stress = { MAL_GC_STRESS: "1", MAL_GC_VERIFY: "1" };
	const show = `const n = +process.argv[2]
const show = (...values) => console.log(...values.map((value) => Object.is(value, -0) ? "-0" : value))
`;
	const everywhere = (files: string | Record<string, string>, entry?: string) => {
		agreeWithNode(files, undefined, [["7"], ["abc"]], entry);
		agreeWithNode(files, stress, [["7"]], entry, true);
	};

	test.each<[name: string, source: string]>([
		[
			"values at the edges of an int32 and a double",
			`
function add(a, b) { return a + b }
function scale(a, b) { return a * b - a }
const clip = (a, b) => (a > b ? b : a)
const odd = [0, -0, 1, -1, 2147483647, -2147483648, 4294967296, 0.1, 1e308, 5e-324, NaN, Infinity, -Infinity, n]
for (const x of odd) for (const y of odd) show(add(+x, +y), scale(+x, +y), clip(+x, +y), 1 / clip(+x, +y))
let sum = 2147483600
for (let i = 0; i < 100; i++) sum = add(+sum, i)
show(sum, add(2147483647, 1), scale(65536, 65536), add(-0, -0))`,
		],
		[
			"missing and extra arguments, beside calls that pass all",
			`
const log = []
const seen = (value) => { log.push(value); return +value }
function add(a, b) { return a + b }
function step(at, by = 2) { return at * by }
function either(a, b, c) { return c === undefined ? a - b : a - b + c }
show(add(+n, 1), add(+n), add(), add(+n, 2, 3), add(+n, seen(4), seen(5), seen(6)))
show(step(+n, 3), step(+n), step(), step(+n, undefined), step(+n, null))
show(either(+n, 1), either(+n, 1, 2), either(+n, 1, undefined), log.join())`,
		],
		[
			"every way to call a function that has such an entry",
			`
function add(a, b) { return a + b }
const twice = (a) => a * 2
function Point(x, y) { this.x = x * 2; this.y = y * 2; this.kind = new.target === undefined }
function Size(a) { if (this instanceof Size) this.a = a * 2; else return a * 2 }
const by = add
show(add(+n, 1), by(+n, 1), add.call(null, +n, 1), add.apply(null, [+n, 1]), add.apply(null, ["a", 1]))
show(Reflect.apply(add, undefined, [+n, "b"]), add(...[+n, 3]), add.bind(null, +n)(4), [1, 2, "c"].map(add).join())
show([3, 1, 2].map(twice).join(), [1, 2, 3].reduce(add), ["x", 2].reduce(add, +n), twice(+n))
show(new Point(+n, 1), new Size(+n).a, new Size("4").a, Reflect.construct(Size, [2]).a)
function* each() { yield add(+n, 1); return twice(+n) }
const late = async () => { const first = add(+n, 5); await 0; return add(first * 1, twice(+n)) }
show([...each()].join()); late().then(show)`,
		],
		[
			"callers that pass another kind",
			`
function add(a, b) { return a + b }
function less(a, b) { return a < b ? "less" : a * b }
show(add(+n, 1), add("a", 1), add(+n, "b"), add(null, true), add(undefined, 1), add([1], {}), add(3n, 4n))
show(less(+n, 1), less(1, +n), less("a", "b"), less("2", 3), less({ valueOf: () => 4 }, 2))
for (const wrong of [[1n, 1], [Symbol.iterator, 1]]) try { add(...wrong) } catch (error) { show(error.name) }
try { show(add(4n, +n)) } catch (error) { show(error.name) }`,
		],
		[
			"a path that returns an argument of another kind",
			`
function pick(value, text) { if (value > 3) return text; return value * 2 }
for (const at of [n, 1.5, 4]) show(pick(+at, "text"), pick(+at, at), pick(+at), pick(+at, 2n))`,
		],
		[
			"a method, a binding and a prototype replaced while the program runs",
			`
class Cursor { constructor() { this.at = 0 } move(by, width) { return this.at = this.at + by * width } }
const store = (object, name, value) => { object[name] = value }
const cursor = new Cursor()
let grow = function (a, b) { return a * b }
const use = (i) => [cursor.move(+i, 2) - 1, grow(+i, 3) - 1]
show(...use(n), ...use(1.5))
grow = (a, b) => \`\${a}/\${b}\`
show(...use(n))
store(cursor, "move", function (by, width) { return [this === cursor, by, width, arguments.length] })
show(...use(2).map(String))
delete cursor.move
store(Cursor.prototype, "move", (by) => -by)
show(...use(0), ...use(3))
grow = undefined
try { use(1) } catch (error) { show(error.name) }`,
		],
		[
			"recursion, also until the stack is full",
			`
function fib(i) { return i < 2 ? i : fib(i - 1) + fib(i - 2) }
function gcd(a, b) { return b === 0 ? a : gcd(b, a % b) }
function down(i) { return i === 0 ? "ground" : down(i - 1) }
function deep(i) { return deep(i + 1) + 1 }
const even = (i) => (i === 0 ? true : odd(i - 1)), odd = (i) => (i === 0 ? false : even(i - 1))
show(fib(12), fib(+n), gcd(48, 36), gcd(1.5, 0.5), gcd(+n, 0), down(9), even(10), odd(+n || 3))
for (let round = 0; round < 2; round++)
  try { show(deep(+n)) } catch (error) { show(error.name, error instanceof RangeError) }
show(fib(5))`,
		],
		[
			"a throw, with its trace",
			`
function check(value, most) { if (value * 2 > most) throw new RangeError("over " + most); return value * 2 }
function outer(value) { return check(+value, 9) + 1 }
const trace = (run) => {
  try { return run() } catch (error) {
    return error.message + error.stack.split("\\n").slice(1, 3).map((line) => /at (\\w+).*:(\\d+:\\d+)/.exec(line).slice(1).join(" ")).join()
  }
}
show(trace(() => outer(1)), trace(() => outer(5)), trace(() => outer(n)))
let seen = 0
for (let i = 0; i < 9; i++) try { seen += check(i, 9) } catch { seen += 100 } finally { seen++ }
show(seen)`,
		],
		[
			"a trace that leaves out the frames up to the function itself",
			`
function grow(value, at) { Error.captureStackTrace(at, grow); return value * 2 }
const caller = (at) => /at (\\w+)/.exec(at.stack.split("\\n")[1])[1]
function direct(value) { const at = {}; return grow(+value, at) + 1 + caller(at) }
function indirect(value) { const at = {}; return Reflect.apply(grow, null, [+value, at]) + caller(at) }
show(direct(n), indirect(n))`,
		],
		[
			"collections while arguments and results are in registers",
			`
function label(text, at, size) { return [[text], { at: at * 2 }, text + size * 3] }
function build(at, size) { let kept = null; for (let i = 0; i < size; i++) kept = { kept: i % 9 ? kept : null, at }; return at * 2 + kept.at }
function wait(at, rounds) { let sum = 0; for (let i = 0; i < rounds * 1000; i++) sum += at; return sum }
class Page { constructor(name) { this.name = name } line(text, at) { return [this.name + text, { at: at * 2 }] } }
const page = new Page("page " + n)
for (let i = 0; i < 20; i++) show(JSON.stringify(label("text" + i, i * 1.5, +n)), build(i * 0.5, 40), wait(i, 3), JSON.stringify(page.line("line" + i, i / 2)))
function nest(i, depth) { const own = { i }; return depth > 0 ? nest(i * 2, depth - 1) + own.i : own.i * 1 }
show(nest(1, 200), nest(+n, 40))`,
		],
		[
			"any arguments, to functions that take registers and that need a vector",
			`
const text = (value) => JSON.stringify(value) + typeof value
const none = () => "none"
function one(a) { return text(a) }
function two(a, b) { return [text(a), { b }] }
function three(a, b, c) { let made = null; for (let i = 0; i < 9; i++) made = { made: i ? made : a }; return [made, b, text(c)] }
function four(a, b, c, d) { return [text(a), text(b), text(c), text(d)] }
function second(_, b, __, d) { return [b, text(d)] }
function some(a, b = [text(a)], c = b) { return [a, b, c] }
function rest(a, ...others) { return [a, others, others.length] }
function listed(a) { arguments[0] = "set"; return [a, arguments.length, [...arguments]] }
function made(a) { return [new.target === undefined, text(a)] }
function* each(a, b) { yield text(a); yield [b] }
const late = async (a, b, c) => { await a; return [a, text(b), c] }
function captured(a, b) { return () => [a, text(b)] }
class Page { #name = "page"; line(a, b, c) { return [this.#name, a, text(b), c] } all(...lines) { return [this.#name, lines] } }
const page = new Page()
const print = (...values) => console.log(JSON.stringify(values))
for (let i = 0; i < 4; i++) {
  const x = "x" + i, y = [i], z = i * 1.5
  print(none(), none(x), none(x, y, z, i), one(), one(x), one(x, y), one(x, y, z), one(x, y, z, i))
  print(two(), two(x), two(x, y), two(x, y, z), two(x, y, z, i), three(), three(x), three(x, y), three(x, y, z), three(x, y, z, i))
  print(four(), four(x), four(x, y), four(x, y, z), four(x, y, z, i), second(x, y, z), second(x, y, z, i), second(x))
  print(some(), some(x), some(x, y), some(x, undefined, z), rest(), rest(x), rest(x, y), rest(x, y, z), rest(x, y, z, i))
  print(listed(), listed(x), listed(x, y, z), listed(x, y, z, i), made(), made(x), made(x, y), captured(x)(), captured(x, y)(z))
  print([...each()], [...each(x)], [...each(x, y, z)], page.line(), page.line(x), page.line(x, y, z), page.line(x, y, z, i), page.all(), page.all(x, y, z))
  late(x, y).then(print); late(x, y, z, i).then(print)
}`,
		],
		[
			"fields and Numbers through one entry",
			`
function place(at, width) { return { line: at - (at % width), column: at % width, text: "at " + at, half: at / 2 } }
const use = (i) => { const { line, column } = place(+i, 4); return line * 10 + column }
const all = (i) => { const { half, text, line } = place(i * 3, 5); return text + half + line }
const keep = (i) => place(i, 4)
for (const i of [n, 0, -0, 9.5, NaN]) show(use(i), all(i), keep(i).column, JSON.stringify(keep(i)))
show(keep("6").text)`,
		],
	])("%s", (_, source) => {
		everywhere(show + source);
	});

	test("a function that passes itself less than its callers do", () => {
		everywhere(
			{
				"main.mjs": `${show}
function other(value, depth, next) { return depth < 1 ? value : other(next, depth - 1, value) }
function unread(value, depth, next) { return depth < 1 ? value : unread(value, next, 0) }
function none(list) { return list.length < 1 ? 0 : none(list.slice(1)) }
show(other(+n, 0, "a") + 1, other(+n, 1, "b") + 1, other(+n, 2, "c") + 1, other(+n, 3, null) + 1)
show(unread(+n, 0, 1) + 1, unread(+n, 2, "0") + 1, unread(+n, 3, null) + 1, unread(+n, 4, 0) + 1)
show(none([]) - 1, none([n]) - 1, none([n, 2]) * 2, none("text") - 1)`,
			},
			"main.mjs",
		);
	});

	test("functions of another module, also when it stores another one later", () => {
		everywhere(
			{
				"main.mjs": `import * as space from "./math.mjs"
import { add, clip, swap, Cursor } from "./math.mjs"
${show}
const cursor = new Cursor()
const use = (i) => [add(+i, 1) - 1, clip(i * 2, 9), space.add(+i, 2), cursor.move(+i, 2)]
show(...use(n), ...use(-0), add("a", 1))
swap()
show(...use(n))`,
				"math.mjs": `export let add = function (a, b) { return a + b }
export function clip(value, most) { return value > most ? most : value * 1 }
export class Cursor { move(by, width) { return by * width } }
export function swap() { add = (a, b) => [a, b].join("+") }
export const own = [add(1, 2) * 1, clip(3, 4) * 1, clip(5, 4) * 1, new Cursor().move(1, 2) * 1]
`,
			},
			"main.mjs",
		);
	});
});

describe.skipIf(!buildsNative)("calls that run a copy of the body they reach", () => {
	const stress = { MAL_GC_STRESS: "1", MAL_GC_VERIFY: "1" };
	const show = `const n = +process.argv[2]
const text = (value) => Object.is(value, -0) ? "-0" : typeof value === "symbol" ? "symbol" : String(value)
const show = (...values) => console.log(...values.map(text))
const attempt = (run) => { try { return text(run()) } catch (error) { return error?.name ?? text(error) } }
const frames = (error, count) => error.stack.split("\\n").slice(1, count + 1)
  .map((line) => /([\\w$]+) \\(.*?([\\w.]+:\\d+:\\d+)\\)$/.exec(line)?.slice(1).join(" ")).join(", ")
const trace = (run, count) => { try { return text(run()) } catch (error) { return error.name + ": " + frames(error, count) } }
const odd = [0, -0, 1, -7, 2147483647, 0.5, NaN, Infinity, "12", "pear", null, undefined, true, 9n, Symbol.iterator, {}, n]
`;
	const everywhere = (files: string | Record<string, string>, entry?: string) => {
		agreeWithNode(files, undefined, [["7"], ["abc"]], entry);
		agreeWithNode(files, stress, [["7"]], entry, true);
	};

	test.each<[name: string, source: string]>([
		[
			"any operands, whose conversions run user code in the same order",
			`
function blend(a, b) { return (a - b) * (a + b) }
function within(value, low, high) { return value >= low && value <= high }
const log = []
const noisy = (name, value) => ({ valueOf() { log.push(name); if (value === "throw") throw new RangeError(name); return value } })
const use = (a, b) => blend(a, b)
const between = (a, b, c) => within(a, b, c)
for (const a of odd) for (const b of odd) show(attempt(() => use(a, b)), attempt(() => between(a, b, 9)))
show(attempt(() => use(noisy("a", 3), noisy("b", 4))), attempt(() => use(noisy("c", 3), noisy("d", "throw"))), attempt(() => between(noisy("e", 5), noisy("f", 1), noisy("g", 8))))
show(log.join())`,
		],
		[
			"arguments in order, extra ones too, and one that throws",
			`
const log = []
const seen = (value) => { log.push(value); return value }
const fail = (value) => { log.push("fail " + value); throw new TypeError("fail") }
function first(a) { return a }
function sum(a, b) { return a + b }
const use = (i) => [first(seen(i), seen(i + 1), seen(i + 2)), sum(seen(i), seen(2)), sum(first(seen(3)), first(seen(4)))]
const broken = (i) => sum(seen(i), fail(i), seen("never"))
show(...use(n), attempt(() => broken(n)), attempt(() => first(1, fail(2))), log.join())`,
		],
		[
			"missing arguments, defaults and a parameter the body assigns",
			`
function step(at, by = 2) { return at + by }
function half(at) { at = at / 2; return at }
function either(a, b) { return b === undefined ? a : b }
function clamp(value, low) { if (value < low) value = low; return value }
const use = (i) => [step(i), step(i, undefined), step(i, null), step(i, 5, 6), step(), half(i), i, half(), either(i), either(i, 0), either(), clamp(i, 9), clamp(9, i), i]
show(...use(n)); show(...use("4")); show(...use(-0))
for (let i = 0; i < 3; i++) { let j = i; j = half(j) + step(j); show(i, j) }`,
		],
		[
			"zeros of either sign, passed and returned",
			`
function inverse(value) { if (value) return value; return 1 / value }
function same(value) { if (value) return 1; return value }
function scaled(value, by) { if (by) return value * by; return [value, by, value * by].map(text).join(" ") }
const use = (i) => [inverse(-0), inverse(0), inverse(0 / -3), inverse(0 * 5), inverse(0 * i), same(-0), same(0), same(0 / -3), scaled(i, -0), scaled(i, 0), scaled(-0, 1), scaled(-0, 0)]
show(...use(n)); show(...use(-1)); show(1 / same(-0), 1 / same(0), Object.is(same(-0), -0), Object.is(same(0 / 3), -0))`,
		],
		[
			"recursion of one function and of two",
			`
function down(i) { return i === 0 ? "ground" : down(i - 1) }
const even = (i) => (i === 0 ? true : odds(i - 1)), odds = (i) => (i === 0 ? false : even(i - 1))
function twice(i) { return i * 2 }
function deep(i) { return twice(i) + deep(i + 1) }
const use = (i) => [down(i), even(i), odds(i)]
show(...use(6), ...use(1))
for (let round = 0; round < 2; round++) show(attempt(() => deep(n)))
show(twice(n))`,
		],
		[
			"methods, their receivers, and classes that override them",
			`
class Shape {
  constructor(width) { this.width = width }
  get area() { return this.width * this.width }
  scaled(by) { return this.width * by }
  self() { return this }
  add(by) { this.width += by; return this.width }
}
class Square extends Shape { scaled(by) { return "square " + super.scaled(by) } }
const shape = new Shape(3)
const use = (of, by) => [of.scaled(by), of.self() === of, of.add(by), of.width, of.area]
show(...use(shape, 2), ...use(new Square(4), 5))
const { self, scaled } = shape
show(self(), attempt(() => scaled(2)), self.call(5), attempt(() => use({ scaled: () => 1, self: () => 2, add: () => 3 }, 1)), attempt(() => use(null, 1)))
shape.scaled = (by) => "own " + by
show(...use(shape, 2))
Shape.prototype.scaled = function (by) { return [this.width, by, arguments.length].join("/") }
delete shape.scaled
show(...use(shape, 2))`,
		],
		[
			"a method that stops being the one a call was resolved to",
			`
class Meter {
  constructor(at) { this.at = at }
  move(by) { this.at += by; return this.at }
  peek(name) { return this[name] }
  whole() { return this }
}
const meter = new Meter(1)
const use = (i) => [meter.move(i), meter.peek("at"), meter.whole() === meter, meter.move(), meter.peek("at", i)]
const during = (i) => meter.move((Meter.prototype.move = function (by) { return [this === meter, by, arguments.length].join() }, i))
show(...use(2)); meter.at = 5; show(during(3)); show(...use(4))
meter.peek = (name) => "own " + name; show(...use(5))
meter.whole = null; show(attempt(() => use(6)))
delete meter.whole; Object.setPrototypeOf(meter, { move: () => "moved", get whole() { throw new RangeError("whole") } }); show(attempt(() => use(7)))
Object.setPrototypeOf(meter, null); show(attempt(() => use(8)), meter.at)`,
		],
		[
			"a function called by its name and through a value that may hold another",
			`
const seen = []
function tick() { seen.push("tick") }
function long() { for (let i = 0; i < 3; i++) seen.push(i); for (let i = 0; i < 3; i++) seen.push([i]) }
const other = () => { seen.push("other") }
function first(f = tick, g = long) { tick(); f(); long(); g() }
function last(f = tick, g = long) { f(); tick(); g(); long() }
for (const f of [undefined, other]) { first(f, f); last(f, f); show(seen.splice(0).join()) }`,
		],
		[
			"functions that are replaced while the program runs",
			`
let pick = (value) => value + 1
const table = { read: (value) => value * 2 }
const other = (value) => "other " + value
const use = (i) => [pick(i), table.read(i)]
const during = (i) => pick((pick = other, i))
show(...use(n)); show(during(n), ...use(n))
table.read = other; show(...use(n))
pick = undefined; show(attempt(() => use(n)))
pick = { valueOf: () => 1 }; show(attempt(() => use(n)))
pick = class { constructor() { this.a = 1 } }; show(attempt(() => use(n)))
pick = new Proxy(other, { apply: (target, self, [value]) => "trapped " + target(value) }); show(...use(n))
pick = other.bind(null, "bound"); show(...use(n))`,
		],
		[
			"bodies that see how they were called or keep their variables",
			`
function count(a) { return arguments.length + a }
function linked(a) { arguments[0] = 9; return a }
function kind(a) { return new.target === undefined ? a : { a } }
function later(a) { return () => a++ }
function rest(a, ...others) { return others.length + a }
const use = (i) => { const one = later(i), two = later(i); return [count(i, 2, 3), linked(i), kind(i), new kind(i).a, one(), one(), two(), rest(i, 1, 2)] }
show(...use(n)); show(...use(1))`,
		],
		[
			"a copy in a loop, a handler, a generator and an async function",
			`
function mix(a, b) { return (a * 31 + b) % 1009 }
function field(record, name) { if (name === "a") return record.a; if (name === "b") return record.b; return record.c[name] }
let sum = 0
for (let i = 0; i < 400; i++) { sum = mix(sum, i); if (sum % 7 === 0) continue; for (let j = 0; j < 2; j++) sum = mix(j, sum) }
show(sum)
const guarded = (record) => { let at = 0; try { at = 1; at += field(record, "a"); at += field(record, "b") } catch (error) { return [at, error.name].join() } finally { at = mix(at, 5) } return at }
show(guarded({ a: 1, b: 2 }), guarded(null), guarded({ a: 2, get b() { throw new RangeError("b") } }))
function* each(from) { for (let i = from; i < 4; i++) { const got = yield mix(i, from); from = mix(got ?? 1, i) } return mix(from, 1) }
const steps = each(1); show(steps.next().value, steps.next(5).value, steps.next(6).value, JSON.stringify(steps.next()))
const wait = async (a) => { const one = mix(a, 1); const two = mix(await one, await mix(one, 2)); return [one, two, field({ a: two }, "a")].join() }
wait(n).then(show, show)
wait("4").then(show, show)`,
		],
		[
			"a body with a loop of its own",
			`
function count(to) { let at = 0; while (at < to) at++; return at }
const once = (i) => count(i)
const nested = (i) => { let sum = 0; for (let j = 0; j < i; j++) sum += count(j); return sum }
show(once(n), once("4"), once(-1), once(null), nested(n), nested(3))
show(attempt(() => once({ valueOf() { throw new RangeError("to") } })), attempt(() => once(1n)))
function last(node) { while (node.next) node = node.next; return node }
const end = (node) => last(node)
const broken = { get next() { throw new RangeError("next") } }
show(end({ next: { next: { at: n } } }).at, end({ at: 1 }).at, attempt(() => end({ next: broken })), attempt(() => end(null)))`,
		],
		[
			"several copies of one body in a caller, which keep their own values",
			`
function wrap(value, name) { return { value, name } }
function pickBy(record, flag) { return flag ? record.value : record.name }
const use = (i) => {
  const a = wrap(i, "a"), b = wrap(a, "b"), c = wrap(b, "c")
  return [pickBy(a, true), pickBy(a, false), pickBy(b, true) === a, pickBy(c, i > 3) === b, pickBy(c, i <= 3)]
}
show(...use(n)); show(...use(2)); show(wrap(1) === wrap(1))
const kept = []
for (let i = 0; i < 50; i++) kept.push(wrap("text" + i, [i]))
show(kept.map((one) => pickBy(one, true) + pickBy(one, false)).join())`,
		],
		[
			"a throw in a copy, with the frames and positions of a call",
			`
function read(record) { return record.inner.value }
function total(a, b) {
  return a * 2 +
    a / b
}
class Cell { constructor(of) { this.of = of } load(key) { return this.of[key] } }
const bad = { get value() { throw new RangeError("value") }, valueOf() { throw new RangeError("number") } }
const one = (record) => read(record)
const two = (a, b) => { const before = 1; return before + total(a, b) + total(b, a) }
const cell = new Cell(bad), empty = new Cell(null)
const three = (key) => cell.load(key)
const four = (key) => empty.load(key)
const twice = (record, other) => read(record) + read(other)
show(trace(() => one({}), 3), trace(() => one({ inner: bad }), 4))
show(trace(() => two(1, bad), 4), trace(() => two(bad, 1), 4), trace(() => two(1n, 2), 3))
show(trace(() => three("value"), 4), trace(() => four("value"), 3))
show(trace(() => twice({ inner: 1 }, { inner: bad }), 4), trace(() => twice({ inner: bad }, {}), 4), trace(() => twice({ inner: 1 }, {}), 3))`,
		],
		[
			"a throw in a copy that a private entry holds, with three frames",
			`
const bad = { get value() { throw new RangeError("value") } }
function read(record) { return record.value }
function scale(value, record) { return value * 2 + value / 3 - read(record) }
function place(value, record) { return { at: value, read: read(record), text: "at " + value } }
const numbers = (value, record) => scale(+value, record) + 1
const fields = (value, record) => { const { at, read } = place(value, record); return at + read }
show(numbers(n, { value: 1 }), fields(n, { value: 1 }))
show(trace(() => numbers(n, bad), 4), trace(() => fields(n, bad), 4))
show(trace(() => numbers(n, null), 3), trace(() => fields(n, null), 3))`,
		],
		[
			"a trace cut at a copied function, and at the caller of one",
			`
let cut
const target = { get value() { const at = {}; Error.captureStackTrace(at, cut); return frames(at, 2).replace(/, run module_job.*|^run module_job.*/, "") } }
function read(record) { return record.value }
function outer(record) { return read(record) + "." }
function scale(value, record) { return value * 2 + value / 3 + ": " + read(record) }
function place(value, record) { return { at: value, read: read(record), text: "at " + value } }
const plain = (record) => outer(record)
const numbers = (value, record) => scale(+value, record) + "!"
const fields = (value, record) => { const { at, read } = place(value, record); return at + read }
for (cut of [undefined, read, outer, scale, place, plain, numbers, fields])
  show(plain(target), numbers(n, target), fields(n, target))`,
		],
		[
			"a stack overflow in a caller, with its own frames",
			`
function half(value) { return value / 2 }
function deep(value) {
  return half(value) +
    deep(value + 1)
}
try { deep(n) } catch (error) { show(error.name, frames(error, 6).split(", ").slice(2).join()) }`,
		],
		[
			"collections while a copy runs",
			`
function pair(a, b) { return [a, { b }] }
function join(a, b) { return a + "-" + b }
function named(record, key) { return record[key] + record.tail }
const use = (i) => { const [a, { b }] = pair("left" + i, "right" + i); return join(a, b) + named({ ["key" + i]: join(b, a), tail: "tail" + i }, "key" + i) }
for (let i = 0; i < 30; i++) show(use(i))`,
		],
	])("%s", (_, source) => {
		everywhere(show + source);
	});

	test("sloppy functions, whose receiver is an object", () => {
		everywhere(
			{
				"package.json": "{}",
				"main.js": `${show}
function self() { return this }
function strict() { "use strict"; return this }
const direct = () => [self() === globalThis, strict() === undefined]
const through = (record) => [typeof record.self(), typeof record.strict(), record.self() === record]
show(...direct(), ...through({ self, strict }), typeof self.call(n), typeof strict.call(n))
function assign(a) { a = a + 1; return a }
show(assign(n), n)`,
			},
			"main.js",
		);
	});

	test("stores and deletes in the mode of the function they come from", () => {
		everywhere(
			{
				"package.json": "{}",
				"main.js": `${show}
const { sloppy, strict } = require("./modes.js")
const fromSloppy = (record) => [attempt(() => strict.store(record, 2)), attempt(() => strict.drop(record))]
const inSloppy = (record) => strict.store(record, 3)
const within = (record) => { "use strict"; return [attempt(() => sloppy.store(record, 4)), attempt(() => sloppy.drop(record))] }
const inStrict = (record) => { "use strict"; return sloppy.store(record, 5) }
for (const make of [() => Object.freeze({ at: 1 }), () => ({ at: 1 }), () => ({ get at() { return 6 } })])
  show(...fromSloppy(make()), attempt(() => inSloppy(make())), ...within(make()), attempt(() => inStrict(make())))`,
				"modes.js": `exports.sloppy = {
  store(record, value) { record.at = value; return record.at },
  drop(record) { return delete record.at }
}
exports.strict = {
  store(record, value) { "use strict"; record.at = value; return record.at },
  drop(record) { "use strict"; return delete record.at }
}
`,
			},
			"main.js",
		);
	});

	test("functions of another module, also in a trace", () => {
		everywhere(
			{
				"main.mjs": `import { add, clip, Cursor, read, swap } from "./shared.mjs"
${show}
const cursor = new Cursor()
const use = (i) => [add(i, 1), clip(i, 3), clip("x", 3), cursor.move(i, 2)]
const nested = (record) => read(record)
show(...use(n)); swap(); show(...use(n))
show(trace(() => nested(null), 3), trace(() => nested({ get value() { throw new RangeError("value") } }), 4))`,
				"shared.mjs": `export let add = (a, b) => a + b
export function clip(value, most) { return value > most ? most : value }
export function read(record) {
  return record.value
}
export class Cursor { move(by, width) { return by * width } }
export function swap() { add = (a, b) => [a, b].join("+") }
`,
			},
			"main.mjs",
		);
	});
});

describe.skipIf(!buildsNative)("element accesses checked before their loop", () => {
	// Each program meets one compiled loop with receivers and limits its guard accepts and
	// refuses, so the ordinary path runs in the same code as the short one.
	const show = `
const text = (value) => Object.is(value, -0) ? "-0" : String(value)
const attempt = (run) => { try { return run() } catch (error) { return error.name } }
const kinds = [
  Int8Array, Uint8Array, Uint8ClampedArray, Int16Array, Uint16Array, Int32Array,
  Uint32Array, Float16Array, Float32Array, Float64Array
]
`;
	const stress = { MAL_GC_STRESS: "1", MAL_GC_VERIFY: "1" };
	const everywhere = (source: string) => {
		agreeWithNode(show + source, undefined, [[]]);
		agreeWithNode(show + source, stress, [[]], undefined, true);
	};

	test("every element kind reads and writes at a byte offset and beside another view", () => {
		everywhere(`
const values = [-65537, -129, -0, 0.5, 1.5, 254.5, 255.5, 65537, 2147483648, 4294967295,
  1.00048828125, NaN, Infinity]
function fill(view, from, n) { for (let i = 0; i < n; i++) view[i] = from[i] }
function dump(view, n) { let out = ""; for (let i = 0; i < n; i++) out += text(view[i]) + " "; return out }
function copy(to, from, n) { let i = 0; while (n > i) { to[i] = from[i]; i += 2 } }
function shift(view, n) { for (let i = 1; i < n; i++) view[i - 1] = view[i] }
function bump(view, n) { for (let i = 0; i < n; i++) view[i] += 1 }
for (const Kind of kinds) {
  const width = Kind.BYTES_PER_ELEMENT
  const n = values.length
  const buffer = new ArrayBuffer((n + 2) * width)
  const view = new Kind(buffer, width, n)
  const whole = new Kind(buffer)
  fill(view, values, n)
  console.log(Kind.name, dump(view, n), dump(whole, n + 2))
  copy(whole, view, n)
  shift(view, n)
  bump(whole, n + 2)
  console.log(dump(view, n), dump(whole, n + 2))
  for (const Other of kinds) {
    const other = new Other(3)
    copy(other, view, 3)
    console.log(dump(other, 3))
  }
}
`);
	});

	test("a limit that is no array length leaves every access to its own check", () => {
		everywhere(`
function sum(view, n) {
  let out = "", steps = 0
  for (let i = 0; i < n; i++) { if (++steps > 7) return out + "stopped at " + i; out += text(view[i]) + " " }
  return out + "ended after " + steps
}
function store(view, n) {
  let steps = 0
  for (let i = 0; i <= n; i++) { if (++steps > 7) return steps; view[i] = i + 40 }
  return steps
}
function ahead(view, n) {
  let out = ""
  for (let i = -2; i < n; i++) { if (i > 5) return out; out += text(view[i + 2]) + " " }
  return out
}
const limits = [NaN, -1, -0, 0, 2.5, 3, 4, 5, 2147483647, 2147483648, 4294967297, Infinity,
  undefined, null, "3", true, { valueOf() { console.log("asked"); return 2 } }, 3n]
for (const n of limits) {
  const view = new Uint8Array([9, 8, 7, 6])
  console.log(text(typeof n === "object" && n ? "object" : n), sum(view, n), store(view, n), ahead(view, n), view.join())
}
console.log(attempt(() => sum(new Uint8Array(4), Symbol())))
`);
	});

	test("other receivers keep their own element semantics", () => {
		everywhere(`
function read(view, n) { let out = ""; for (let i = 0; i < n; i++) out += text(view[i]) + " "; return out }
function write(view, n, value) { for (let i = 0; i < n; i++) view[i] = value }
const traps = []
const proxy = new Proxy([1, 2, 3], {
  get(target, key) { traps.push("get " + String(key)); return target[key] },
  set(target, key, value) { traps.push("set " + String(key)); target[key] = value; return true }
})
class Named extends Int16Array { get extra() { return 1 } }
class List extends Array {}
const tracked = new ArrayBuffer(4, { maxByteLength: 8 })
const gone = new Uint8Array(4)
gone.buffer.transfer()
const accessor = { get 1() { traps.push("getter"); return 5 }, set 1(value) { traps.push("setter " + value) } }
const receivers = [
  [1, , 3], List.of(4, 5, 6), proxy, new Named([7, 8, 9]), accessor, "pear", gone, () => 1,
  new Int32Array(new SharedArrayBuffer(16)), new Uint8Array(tracked), new Uint8Array(tracked, 1, 3),
  new BigInt64Array([1n, -2n, 3n]), new BigUint64Array([4n, 5n, 6n]), 12, undefined, null
]
for (let round = 0; round < 2; round++)
  for (const receiver of receivers) {
    console.log(attempt(() => read(receiver, 3)), attempt(() => write(receiver, 0, 1)))
    console.log(attempt(() => write(receiver, 3, 2)), attempt(() => read(receiver, 4)))
    console.log(attempt(() => write(receiver, 3, 2n)), attempt(() => read(receiver, 0)))
    console.log(traps.splice(0).join(), tracked.byteLength)
    if (receiver === accessor) tracked.resize(8)
  }
tracked.resize(2)
console.log(read(receivers[9], 4), read(receivers[10], 4))
`);
	});

	test("a detach in the loop loses the memory at that access and nothing before it", () => {
		everywhere(`
const detach = {
  transfer: (view) => view.buffer.transfer(),
  shorter: (view) => view.buffer.transfer(3),
  clone: (view) => structuredClone(view.buffer, { transfer: [view.buffer] }),
}
let taken
const log = []
function inBody(view, n, how) {
  let sum = 0
  for (let i = 0; i < n; i++) {
    view[i] = i + 10
    if (i === 2) taken = detach[how](view)
    log.push(text(view[i]))
    sum += view[i] === undefined ? 1000 : view[i]
  }
  return sum
}
function inCallee(view, n, change) {
  let sum = 0
  for (let i = 0; i < n; i++) { view[i] = i + 20; change(view, i); sum = sum * 3 + (view[i] | 0) }
  return sum
}
function inConversion(view, n, value) {
  let last = "none"
  for (let i = 0; i < n; i++) { view[i] = value(view, i); last = text(view[i]) + "/" + i }
  return last
}
function inUpdate(view, n, value) { for (let i = 0; i < n; i++) view[i] += value(view, i) }
for (const how of Object.keys(detach)) for (const Kind of [Uint8Array, Float64Array, Int32Array]) {
  const change = (view, i) => { if (i === 3) { log.push("detached"); taken = detach[how](view) } }
  const value = (view, i) => ({ valueOf() { log.push("converted " + i); change(view, i); return i + 30 } })
  const show = () => { const kept = new Uint8Array(taken); console.log(how, Kind.name, kept.join(), log.splice(0).join()) }
  console.log(inBody(new Kind(6), 6, how)); show()
  console.log(inCallee(new Kind(6), 6, change)); show()
  console.log(inConversion(new Kind(6), 6, value)); show()
  console.log(inUpdate(new Kind(6), 6, value)); show()
}
`);
	});

	test("a view that shrinks and grows in the loop is measured at every access", () => {
		everywhere(`
function run(view, n, buffer) {
  let out = ""
  for (let i = 0; i < n; i++) {
    if (i === 1) buffer.resize(4)
    if (i === 4) buffer.resize(12)
    view[i] = i + 1
    out += text(view[i]) + " "
  }
  return out
}
for (const make of [(buffer) => new Uint8Array(buffer), (buffer) => new Uint8Array(buffer, 1, 6), (buffer) => new Int16Array(buffer, 2)]) {
  const buffer = new ArrayBuffer(8, { maxByteLength: 16 })
  console.log(run(make(buffer), 6, buffer), new Uint8Array(buffer).join())
}
const shared = new SharedArrayBuffer(4, { maxByteLength: 8 })
const grows = new Uint8Array(shared)
let out = ""
for (let i = 0; i < 8; i++) { if (i === 3) shared.grow(8); grows[i] = i + 1; out += text(grows[i]) + " " }
console.log(out)
`);
	});

	test("the guard answers again for each entry into its loop", () => {
		everywhere(`
const views = [new Uint8Array([1, 2, 3]), [4, 5, 6], new Float32Array([0.5, 1.5]), "pear", new Uint8Array([7, 8, 9])]
views[4].buffer.transfer()
let out = ""
for (let round = 0; round < 2; round++)
  for (let v = 0; v < views.length; v++) {
    const view = views[v]
    const n = view.length || 3
    for (let i = 0; i < n; i++) out += text(view[i]) + " "
    for (let i = 0; i <= n; i++) out += text(view[i]) + ";"
  }
console.log(out)
`);
	});

	test("the guard answers again after an overflow left the first version of the code", () => {
		everywhere(`
function rows(views, n) {
  let product = 1, out = ""
  for (let r = 0; r < views.length; r++) {
    const view = views[r]
    product = product * 70000
    for (let i = 0; i < n; i++) out += text(view[i]) + " "
    out += text(product) + ";"
  }
  return out
}
function later(first, second, n) {
  let product = 1, out = ""
  for (let i = 0; i < n; i++) { product = product * 70000; out += text(first[i]) + " " }
  for (let i = 0; i < n; i++) { second[i] = first[i]; out += text(second[i]) + "/" + product + " " }
  return out
}
const tracked = new Uint8Array(new ArrayBuffer(2, { maxByteLength: 8 }))
const views = [new Uint8Array([1, 2, 3]), new Uint8Array([4, 5, 6]), new Float64Array([0.5, 1.5]), tracked,
  new BigInt64Array([7n, 8n]), new Int16Array([9]), new Float32Array([1.5, 2.5, 3.5]), [1.25, "x"]]
console.log(rows(views, 3), rows(views.toReversed(), 3))
for (const first of views) for (const second of views)
  console.log(attempt(() => later(first, second, 3)))
`);
	});

	test("loops nested past what the search for proofs climbs read what is there", () => {
		const depth = 40;
		const opened = Array.from({ length: depth }, (_, at) => `while (enter(${at})) {`);
		const reads = Array.from(
			{ length: depth },
			() => "sum = sum * 3 + (view[i] ?? 7) | 0",
		);
		everywhere(`
let entered = new Set(), taken
const enter = (at) => !entered.has(at) && Boolean(entered.add(at))
function nested(view, n, detachAt) {
  let sum = 0
  for (let i = 0; i < n; i++) {
    entered = new Set()
    ${opened.join(" ")}
    ${reads.slice(0, depth / 2).join("; ")}
    if (i === detachAt) taken = view.buffer.transfer()
    ${reads.slice(depth / 2).join("; ")}
    ${"}".repeat(depth)}
  }
  return sum
}
for (const Kind of [Uint8Array, Float64Array, Array])
  console.log(nested(Kind.from([3, 1, 4]), 3, -1), nested(Kind.from([3, 1, 4]), 5, -1))
console.log(nested(Uint8Array.from([3, 1, 4]), 3, 1), nested(Float64Array.from([3, 1, 4]), 3, 0), taken.byteLength)
`);
	});

	test("a loop that leaves early, moves its counter, throws or nests keeps its state", () => {
		everywhere(`
function find(view, n, wanted) { for (let i = 0; i < n; i++) if (view[i] === wanted) return i; return -1 }
function pairs(view, n) { let s = 0; for (let i = 0; i < n; i++) { s = s * 10 + view[i]; i++; s = s * 10 + (view[i] ?? 9) } return s }
function rewind(view, n) { let s = "", again = 2; for (let i = 0; i < n; i++) { s += view[i]; if (i === 2 && again-- > 0) i = -1 } return s }
function guarded(view, n, fail) {
  const seen = []
  for (let i = 0; i < n; i++) {
    try { view[i] = i * 2; fail(view, i); seen.push(view[i]) }
    catch (error) { seen.push(error + "@" + i + ":" + view[i]) }
    finally { view[i] += 1 }
  }
  return seen.join()
}
function table(view, rows, columns) {
  let s = 0
  for (let r = 0; r < rows; r++) for (let c = 0; c < columns; c++) s = (s * 7 + view[r * columns + c] + view[c] * view[r]) | 0
  return s
}
function overflow(view, n) {
  let product = 1, s = 0
  for (let i = 0; i < n; i++) { product = product * 1000; s += view[i] * product; view[i] = product }
  return s + " " + product
}
for (const Kind of [Uint8Array, Int32Array, Float64Array, Array]) {
  const make = () => Kind.from([3, 1, 4, 1, 5, 9])
  console.log(find(make(), 6, 4), find(make(), 6, 7), pairs(make(), 5), rewind(make(), 6))
  console.log(guarded(make(), 6, (view, i) => { if (i % 2) throw "odd" }))
  if (Kind !== Array)
    console.log(guarded(make(), 6, (view, i) => { if (i === 3) { view.buffer.transfer(); throw "gone" } }))
  console.log(table(make(), 2, 3), table(make(), 0, 3), table(make(), 3, 3), overflow(make(), 6))
}
`);
	});
});

describe.skipIf(!buildsNative)("portable runner handoff", () => {
	test("an added installer preserves arguments, environment, streams and exit status", () => {
		const { space, image } = buildAll(`
			import { readFileSync } from "node:fs";
			process.stdout.write(process.argv[2] + " " + readFileSync(0, "utf8"));
			process.stderr.write(process.env.MAL_PORTABLE_HANDOFF_NOTE);
			process.exitCode = 23;
		`);
		const options = {
			encoding: "utf8" as const,
			env: { ...process.env, MAL_PORTABLE_HANDOFF_NOTE: "pear" },
			input: "fig",
			timeout: RUN_TIMEOUT_MS,
		};
		const capture = (command: string, entry: string) => {
			const { stdout, stderr, status } = spawnSync(command, [entry, "fruit"], options);
			return { stdout, stderr, status };
		};
		expect(capture(runners.runner, image)).toEqual(
			capture(process.execPath, space.entry),
		);
	});

	test("an added installer preserves the program's terminating signal", () => {
		const { space, image } = buildAll(`
			import { platform } from "node:os";
			if (platform() === process.platform) process.kill(process.pid, "SIGKILL");
		`);
		expect(run(runners.runner, [image])).toEqual(run(process.execPath, [space.entry]));
	});
});

describe.skipIf(!buildsNative)("names only known when the program runs", () => {
	const stress = { MAL_GC_STRESS: "1", MAL_GC_VERIFY: "1" };
	const cases: ReadonlyArray<readonly [name: string, source: string]> = [
		[
			"objects of many shapes",
			`
const letters = [..."abcdefghijkl"]
const objects = letters.map((_, at) => Object.fromEntries(letters.slice(at % 7, at + 2).map((name, i) => [name, i * n])))
for (const object of [...objects, ...objects]) console.log(letters.map((name) => about(object, name)).join(), listed(object).join(), walked(object).join())
const copy = (from) => { const to = {}; for (const name of Object.keys(from)) to[name] = from[name]; return to }
for (const object of [...objects, ...objects]) console.log(Object.keys(copy(object)).join())`,
		],
		[
			"names that are numbers, symbols, objects and spelled index-like",
			`
const mark = Symbol("mark")
const odd = [0, "0", 12, "12", -1, "-1", 1.5, "1.5", "01", -0, NaN, "NaN", null, undefined, true, "", mark, Symbol.iterator, { toString: () => "a" }, 4294967294, "4294967295"]
for (const make of [() => ({}), () => ({ a: 1 }), () => [7, 8], () => Object.create(null)]) {
  const object = make()
  console.log(odd.map((name) => about(object, name).join()))
  for (const name of odd) twice(() => write(object, name, n))
  console.log(odd.map((name) => about(object, name).join()), all(object), Object.getOwnPropertySymbols(object))
}`,
		],
		[
			"__proto__ and constructor",
			`
const parent = { inherited: n }
for (const name of ["__proto__", "constructor", "hasOwnProperty"]) {
  const object = write({ a: 1 }, name, parent)
  console.log(name, Object.getPrototypeOf(object) === parent, all(object), about(object, "inherited"), owns(object, name), read(object, name) === parent)
  const own = JSON.parse('{ "' + name + '": 5, "b": 1 }')
  console.log(about(own, name), all(own), all(write(own, name, null)))
  const bare = write(Object.create(null), name, parent)
  console.log(about(bare, name)[1], Object.keys(bare))
}
console.log(attempt(() => write({}, "__proto__", 3)), attempt(() => { const a = {}; write(write({}, "__proto__", a), "x", 1); return write(a, "__proto__", write({}, "__proto__", a)) }))`,
		],
		[
			"getters, setters and read-only names, on the object and its prototypes",
			`
let calls = 0
const base = { get got() { calls++; return this.x }, set got(value) { calls++; this.kept = value }, get only() { return calls } }
Object.defineProperty(base, "fixed", { value: 1, writable: false })
const own = { x: 1, get got() { return calls++ } }
for (const make of [() => Object.create(base), () => ({ __proto__: base, x: n }), () => ({ ...own }), () => own]) {
  const object = make()
  for (const name of ["got", "only", "fixed", "x"]) console.log(name, about(object, name), attempt(() => twice(() => write(object, name, n))) === object, about(object, name), calls)
  console.log(all(object), attempt(() => write(object, "only", 1)), attempt(() => write(object, "fixed", 1)))
}
const bare = { a: 1 }, getting = { a: 1, get b() { return n } }
for (const object of [bare, getting, bare, getting]) console.log(about(object, "b"))`,
		],
		[
			"a prototype that gains, loses and replaces names",
			`
class Base { method() {} }
class Derived extends Base { x = 1; y = 2 }
const one = new Derived(), plain = { x: 1 }
const names = ["x", "method", "later", "toString"]
const report = () => console.log(names.map((name) => [one, plain].map((object) => [typeof read(object, name), has(object, name), owns(object, name)].join())))
report(); report()
Base.prototype.later = 1; report(); report()
delete Base.prototype.method; report()
delete Base.prototype.later; report()
Object.setPrototypeOf(Base.prototype, { later: 3 }); report()
Object.setPrototypeOf(one, null); report()
const above = { shared: 1 }, below = Object.create(above), fixed = (object) => object.shared
console.log(twice(() => [read(below, "shared"), fixed(below), has(below, "gained"), read(below, "gained")]))
write(above, "shared", n)
console.log(read(below, "shared"), fixed(below))
for (let i = 0; i < 4; i++) console.log(twice(() => [read(below, "shared"), fixed(below)]), write(above, "shared", i) === above, read(below, "shared"), fixed(below))
write(above, "gained", n)
console.log(about(below, "gained"), about(below, "shared"), fixed(below), walked(below))
twice(() => write({ shared: 1, gained: 1 }, "last", 1))
console.log(about(below, "last")[1])
write(above, "last", n)
console.log(about(below, "last"))`,
		],
		[
			"an object that changes inside its loop",
			`
const changes = {
  adds: (object, name) => { object[name + "+"] = 1 },
  removes: (object) => { delete object.c },
  moves: (object) => { delete object.b; object.b = "again" },
  writes: (object, name) => { object[name] = name + n },
  hides: (object) => { Object.defineProperty(object, "c", { enumerable: false }) },
  freezes: (object) => { Object.freeze(object) },
  reparents: (object) => { Object.setPrototypeOf(object, { c: "above", d: 1 }) },
}
for (const [kind, change] of Object.entries(changes))
  for (const loop of ["keys", "in"]) {
    const object = { a: 1, b: 2, c: 3 }, seen = []
    if (loop === "in") for (const name in object) { seen.push(name, read(object, name), has(object, name)); change(object, name) }
    else for (const name of Object.keys(object)) { seen.push(name, read(object, name), has(object, name)); change(object, name) }
    console.log(kind, loop, seen, all(object))
  }`,
		],
		[
			"frozen, sealed and closed objects, hidden names and constant ones",
			`
for (const close of [Object.freeze, Object.seal, Object.preventExtensions]) {
  const object = close({ a: 1, b: 2 })
  console.log(about(object, "a"), about(object, "c"))
  console.log(twice(() => ["a", "c"].map((name) => attempt(() => read(write(object, name, n), name)))), about(object, "a"), about(object, "c"), all(object))
  const child = Object.create(object)
  console.log(attempt(() => read(write(child, "a", n), "a")), attempt(() => read(write(child, "c", n), "c")), all(child))
}
const hidden = () => Object.defineProperty({ a: 1 }, "b", { value: 2, writable: true, configurable: true })
for (const object of [hidden(), hidden(), write(hidden(), "c", 3)]) console.log(about(object, "b"), all(object))
const constant = () => Object.defineProperty({ a: 1 }, "b", { value: 2, enumerable: true })
for (const object of [constant(), constant()]) console.log(about(object, "b"), attempt(() => write(object, "b", n)), about(object, "b"))
const grown = (closed) => { const object = {}; if (closed) Object.preventExtensions(object); return attempt(() => Object.keys(write(object, "a", 1))) }
console.log(grown(false), grown(false), grown(true), grown(false))`,
		],
		[
			"proxies, functions, arguments, strings, wrappers and typed arrays",
			`
const log = []
const proxy = new Proxy({ a: 1, b: 2 }, new Proxy({}, { get: (_, trap) => (...rest) => { log.push(trap + ":" + String(typeof rest[1] === "string" ? rest[1] : "")); return Reflect[trap](...rest) } }))
console.log(about(proxy, "a"), about(proxy, "c"), all(proxy), Object.keys(write(proxy, "c", n)), log.length)
const own = (function () { return arguments })(1, 2)
const wrapped = new String("ab"), typed = new Uint8Array(2), list = [1, , 3], called = Object.assign(() => 1, { a: 1 })
list.a = 1
for (const object of [own, wrapped, typed, list, called, new Map(), new Date(0), /x/g])
  console.log(["a", "length", "0", "1", "2", "size", "zz"].map((name) => about(object, name).slice(1)), Object.keys(object), walked(object).length, attempt(() => read(write(object, "a", n), "a")), attempt(() => read(write(object, "0", n), "0")), Object.keys(object))
for (const parent of [own, wrapped, list, called, proxy])
  console.log(["length", "0", "7", "a", "zz"].map((name) => about(Object.create(parent), name)))
console.log(["0", "7", "a"].map((name) => about(Object.create(typed), name)))
console.log(twice(() => [has(own, "callee"), owns(own, "callee"), attempt(() => read(own, "callee"))]))
for (const value of ["text", n, true, 5n, Symbol.iterator]) console.log(read(value, "length"), attempt(() => has(value, "length")), owns(value, "length"), Object.keys(value), attempt(() => listed(value)), attempt(() => write(value, "x", 1) === value))
for (const value of [null, undefined]) console.log([read, has, owns, write, listed, walked].map((ask) => attempt(() => ask(value, "a", 1))))`,
		],
		[
			"names that were put together",
			`
const long = "a rather long name of a field ", parts = "one,two,three," + long + n
const object = {}
for (const part of parts.split(",")) twice(() => write(object, part, part.length))
write(object, long + "x" + n, "rope")
write(object, parts.slice(4, 7) + "s", "slice")
console.log(all(object), about(object, "t" + "wo"), about(object, parts.slice(0, 3)), about(object, long + "x" + String(n)), about(object, long + "y" + n), "three" in object, about(object, parts.slice(3)))`,
		],
		[
			"a dictionary whose names come and go",
			`
const table = {}
for (let i = 0; i < 400; i++) table["name" + i] = i
const ask = (name) => [read(table, name), has(table, name), owns(table, name)]
let sum = 0
for (let i = 0; i < 420; i++) { const [value, there, own] = ask("name" + i); sum += (value ?? 7) + there * 2 + own * 3 }
for (let i = 0; i < 400; i += 3) delete table["name" + i]
for (let i = 0; i < 400; i++) { const [value, there, own] = ask("name" + i); sum += (value ?? 7) + there * 2 + own * 3 }
table.name3 = "again"
console.log(sum, ask("name3"), ask("name6"), ask("toString").slice(1), Object.keys(table).at(-1), named(table).length, listed(table).length)
for (const name of Object.keys(table)) delete table[name]
console.log(all(table), Object.keys(write(table, "first", 1)))
const emptied = (name) => { const object = { a: 1, b: 2, c: 3 }; delete object.b; delete object.a; delete object.c; return write(object, name, n) }
const left = emptied("left"), right = emptied("right")
for (const name of ["left", "right", "left"]) console.log(about(left, name), about(right, name))`,
		],
		[
			"a list of names that the program keeps and changes",
			`
const object = { a: 1, b: 2, c: 3 }
twice(() => listed(object)); twice(() => walked(object))
const mine = Object.keys(object), yours = Object.keys({ a: 0, b: 0, c: 0 })
mine.push("mine"); mine[0] = "changed"; yours.length = 1
console.log(mine, yours, mine === yours, Object.keys(object), all(object))
const after = (object) => { const list = Object.keys(object); let seen = ""; for (const name of list) seen += name; list.push(seen); return list }
const during = (object) => { const list = Object.keys(object); for (const name of list) if (list.length < 9) list.push(name + name); return list }
console.log(twice(() => [after(object), during(object)]), all(object))
const kept = []
for (const list of [Object.keys(object)]) kept.push(list)
kept[0].reverse()
const [first, ...rest] = Object.keys(object)
rest.push(first)
console.log(kept, rest, all(object), [...Object.keys(object), "end"])`,
		],
	];

	test.each(cases)("%s", (_, source) => {
		agreeWithNode(BY_NAME + source, undefined, [["7"], ["abc"]]);
		agreeWithNode(BY_NAME + source, stress, [["7"]], undefined, true);
	});

	test("the queues of a stream, which exist once something reads them", () => {
		const source = `${BY_NAME}import { Readable } from "node:stream"
for (let i = 0; i < 3; i++) {
  const state = new Readable({ read() {} })._readableState
  for (const name of ["buffer", "pipes", "length", "awaitDrainWriters"])
    console.log(twice(() => [has(state, name), Array.isArray(read(state, name)), typeof read(state, name)]))
}`;
		agreeWithNode(source, undefined, [["7"]]);
	});

	test("a module namespace", () => {
		const files = {
			"main.js": `${BY_NAME}import * as space from "./other.js"
console.log(["b", "a", "zz", "default"].map((name) => about(space, name)), all(space), attempt(() => write(space, "a", 1)))`,
			"other.js": "export let b = 2; export const a = 1; export default 3",
		};
		agreeWithNode(files, undefined, [["7"]]);
	});
});

import { spawnSync } from "node:child_process";
import { cpSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { LINUX_PACK_TARGET, prepareLinuxPack } from "../../bench/poc/pack/prepare.ts";
import { maligatorCacheDirectory } from "../../src/cache-root.ts";
import { pinnedZigDownload } from "../../src/toolchain-fetch.ts";
import {
	build,
	canLink,
	preparedPack,
	removeProjects,
	scratchRoot,
	sourceProject,
} from "./support.ts";
import type { Project } from "./support.ts";

// Preparation compiles the runtime when the artifact cache lacks it.
const PREPARE_TIMEOUT_MS = 20 * 60_000;

interface Run {
	readonly status: number | null;
	readonly stdout: string;
	readonly stderr: string;
}

interface RunOptions {
	readonly args?: ReadonlyArray<string>;
	readonly env?: Readonly<Record<string, string>>;
}

function run(command: string, args: ReadonlyArray<string>, env = {}): Run {
	const { status, stdout, stderr } = spawnSync(command, args, {
		encoding: "utf8",
		env: { ...process.env, ...env },
	});
	return { status, stdout, stderr };
}

/** A JavaScript expression that evaluates to `text` without a string literal. */
function stringExpression(text: string): string {
	return `String.fromCharCode(${[...text].map((character) => character.charCodeAt(0)).join(", ")})`;
}

/** A copy of the manifest `pack` that lists every installer but `removed`. */
function packWithout(pack: string, ...removed: ReadonlyArray<string>): string {
	const manifest = JSON.parse(readFileSync(pack, "utf8")) as {
		installers: Array<string>;
	};
	manifest.installers = manifest.installers.filter((name) => !removed.includes(name));
	const copy = scratchRoot();
	cpSync(path.dirname(pack), copy, { recursive: true });
	const reduced = path.join(copy, "pack.json");
	writeFileSync(reduced, JSON.stringify(manifest));
	return reduced;
}

afterAll(removeProjects);

describe.skipIf(!canLink)("globals a program reads", () => {
	let pack = "";
	beforeAll(() => {
		pack = preparedPack();
	}, PREPARE_TIMEOUT_MS);

	/** Builds `main` against `against` and runs the executable and Node alike. */
	function runBoth(main: string, options: RunOptions = {}, against = pack) {
		const target = sourceProject({ "main.js": main });
		const built = build(target, against);
		if (built.status !== 0) throw new Error(`the build failed:\n${built.stderr}`);
		const { args = [], env = {} } = options;
		return {
			product: run(target.output, args, env),
			node: run(process.execPath, [target.graph.entry, ...args], env),
		};
	}

	function expectNodeBehaviour(main: string, options: RunOptions = {}): void {
		const { product, node } = runBoth(main, options);
		expect({ status: product.status, stdout: product.stdout }).toEqual({
			status: node.status,
			stdout: node.stdout,
		});
	}

	test("JSON parses and stringifies as in Node", () => {
		expectNodeBehaviour(
			`const parsed = JSON.parse(${stringExpression('{"a":[1,2.5,true,null],"b":{"c":"d"}}')});
console.log(parsed.a.length, parsed.a[3], parsed.b.c);
console.log(JSON.stringify({ a: [1, -0, parsed.a[3]], b: undefined, c: { d: 2 } }));
console.log(JSON.stringify(parsed, undefined, 2));
`,
		);
	});

	test("Map, Set, WeakMap and WeakSet keep entries and print as in Node", () => {
		expectNodeBehaviour(
			`const map = Reflect.construct(Map, [[[1, 2], [3, 4]]]);
map.set(5, 6);
map.delete(1);
const set = Reflect.construct(Set, [[1, 2, 2, 3]]);
const key = {};
const weakMap = Reflect.construct(WeakMap, [[[key, 7]]]);
const weakSet = Reflect.construct(WeakSet, [[key]]);
console.log(map.size, map.get(3), map.has(1), set.size, Array.from(set).join());
console.log(weakMap.get(key), weakMap.has({}), weakSet.has(key), weakSet.has({}));
console.log(map, set);
`,
		);
	});

	test("Date computes UTC times and serializes as in Node", () => {
		expectNodeBehaviour(
			`const day = Reflect.construct(Date, [Date.UTC(2021, 1, 28, 23, 59, 30)]);
console.log(day.getTime(), day.toISOString(), day.getUTCDay(), JSON.stringify(day));
console.log(typeof Date.now(), Date.now() > Date.UTC(2020, 0, 1));
`,
		);
	});

	test("performance reports a monotonic clock and its time origin", () => {
		expectNodeBehaviour(
			`const start = performance.now();
console.log(typeof start, start >= 0, performance.now() >= start);
console.log(typeof performance.timeOrigin, performance.timeOrigin > Date.UTC(2020, 0, 1));
`,
		);
	});

	test("TextEncoder and TextDecoder round-trip UTF-8 as in Node", () => {
		expectNodeBehaviour(
			`const text = ${stringExpression("caf\u00e9 \u20ac")};
const bytes = Reflect.construct(TextEncoder, []).encode(text);
console.log(bytes.length, Array.from(bytes).join());
console.log(Reflect.construct(TextDecoder, []).decode(bytes) === text);
`,
		);
	});

	test("queueMicrotask runs after the main module, in order with promise jobs", () => {
		expectNodeBehaviour(
			`queueMicrotask(() => console.log(2));
Promise.resolve().then(() => console.log(3));
queueMicrotask(() => console.log(4));
console.log(1);
`,
		);
	});

	test("timers fire in delay order and a cleared timer never runs", () => {
		expectNodeBehaviour(
			`setTimeout(() => console.log(4), 30);
const cancelled = setTimeout(() => console.log(99), 1);
clearTimeout(cancelled);
setTimeout(() => console.log(2), 0);
const state = { ticks: 0, interval: undefined };
state.interval = setInterval(() => {
	state.ticks = state.ticks + 1;
	if (state.ticks === 3) {
		clearInterval(state.interval);
		console.log(3, state.ticks);
	}
}, 1);
console.log(1);
`,
		);
	});

	test("setImmediate runs after the main module and clearImmediate cancels it", () => {
		expectNodeBehaviour(
			`setImmediate(() => console.log(2));
clearImmediate(setImmediate(() => console.log(99)));
console.log(1);
`,
		);
	});

	test("process exposes argv, env, stdout and exitCode as in Node", () => {
		expectNodeBehaviour(
			`console.log(process.argv.length - 2, process.argv[2]);
console.log(process.env.MAL_FIXTURE_GREETING, typeof process.env.MAL_FIXTURE_ABSENT);
process.stdout.write(${stringExpression("written\n")});
console.log(2);
process.stdout.write(${stringExpression("after\n")});
process.exitCode = 3;
`,
			{ args: ["fixture-argument"], env: { MAL_FIXTURE_GREETING: "hello" } },
		);
	});

	test("process.exit ends the program with its code before pending timers", () => {
		expectNodeBehaviour(
			`console.log(1);
setTimeout(() => console.log(99), 0);
process.exit(4);
`,
		);
	});

	test("globalThis reaches the globals of every installer", () => {
		expectNodeBehaviour(
			`const names = [${["JSON", "Map", "WeakSet", "Date", "performance", "TextDecoder", "queueMicrotask", "setTimeout", "process", "BigInt"].map(stringExpression).join(", ")}];
console.log(globalThis.globalThis === globalThis, names.map((name) => typeof globalThis[name]).join());
`,
		);
	});

	test("feature detection finds no trace of an installer the pack lacks", () => {
		const { product } = runBoth(
			`console.log(typeof JSON, typeof BigInt, Object.hasOwn(globalThis, ${stringExpression("BigInt")}));
`,
			{},
			packWithout(pack, "json", "bigint"),
		);
		expect(product).toMatchObject({ status: 0, stdout: "undefined undefined false\n" });
	});

	test("a build that reads a global whose installer the pack lacks fails naming both", () => {
		const reduced = packWithout(pack, "json");
		const target = sourceProject({
			"main.js": `import { encode } from "./encode.js";\nconsole.log(encode(1));\n`,
			"encode.js":
				"export function encode(value) {\n\treturn JSON.stringify(value);\n}\n",
		});
		const built = build(target, reduced);
		expect(built.status).not.toBe(0);
		expect(built.stderr).toContain(`the runtime pack ${reduced} lacks installers`);
		expect(built.stderr).toContain(
			"encode.js reads `JSON`, which needs the `json` installer",
		);
		expect(existsSync(target.output)).toBe(false);
	});
});

// Preparing needs the pinned Zig and Rust's x86-64 Linux standard library; linking
// needs ld.lld. Running needs an x86-64 Linux host.
const pinnedZig = pinnedZigDownload(
	process.platform,
	process.arch,
	maligatorCacheDirectory(),
)?.executable;
const linkable =
	(process.env.ZIG !== undefined || (pinnedZig !== undefined && existsSync(pinnedZig))) &&
	spawnSync("rustup", ["target", "list", "--installed"], { encoding: "utf8" })
		.stdout?.split("\n")
		.includes(LINUX_PACK_TARGET) === true &&
	spawnSync("ld.lld", ["--version"]).status === 0;
const runnable = process.platform === "linux" && process.arch === "x64";

describe.skipIf(!linkable)(`globals on ${LINUX_PACK_TARGET}`, () => {
	let target: Project;
	let built: ReturnType<typeof build>;
	beforeAll(() => {
		target = sourceProject({
			"main.js": `const map = Reflect.construct(Map, [[[1, 2]]]);
console.log(JSON.stringify({ size: map.size }), Date.UTC(2020, 0, 1), typeof performance.now());
queueMicrotask(() => console.log(2));
setTimeout(() => console.log(3), 0);
console.log(typeof globalThis.TextEncoder, typeof process.argv);
`,
		});
		built = build(target, prepareLinuxPack().packJson, ["--target", LINUX_PACK_TARGET]);
	}, PREPARE_TIMEOUT_MS);

	test("a program reaching every installer links against the pack's rows", () => {
		expect(built.status, built.stderr).toBe(0);
	});

	test.runIf(runnable)("a program reaching every installer runs as in Node", () => {
		expect(run(target.output, []).stdout).toBe(
			run(process.execPath, [target.graph.entry]).stdout,
		);
	});
});

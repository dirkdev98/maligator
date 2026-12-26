import { spawnSync } from "node:child_process";
import { cpSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { LINUX_PACK_TARGET, prepareLinuxPack } from "../../src/runtime-pack/prepare.ts";
import { prepareRunner } from "../../src/runtime-pack/runner.ts";
import {
	build,
	buildsNative,
	canLinkLinuxPack,
	hostTarget,
	patchesMachO,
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

describe.skipIf(!buildsNative)("globals a program reads", () => {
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
		const { product, node } = runBoth(
			`const fired = [];
const oneShots = new Promise((resolve) => {
	setTimeout(() => {
		fired.push("late");
		resolve();
	}, 20);
	const cancelled = setTimeout(() => console.log("cancelled"), 1);
	clearTimeout(cancelled);
	setTimeout(() => fired.push("early"), 0);
});
const interval = new Promise((resolve) => {
	let ticks = 0;
	const timer = setInterval(() => {
		if (++ticks === 3) {
			clearInterval(timer);
			resolve(ticks);
		}
	}, 1);
});
fired.push("main");
Promise.all([oneShots, interval]).then(([, ticks]) => console.log(fired.join(","), ticks));
`,
		);
		for (const result of [node, product])
			expect(result).toMatchObject({ status: 0, stdout: "main,early,late 3\n" });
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

	test.each(["native", "portable"] as const)(
		"%s reaches optional language components",
		(product) => {
			const target = sourceProject({
				"main.js": `const obj = { value: 5 };
const proxy = new Proxy(obj, { get(target, key) { return target.value + 1; } });
const weak = new WeakRef(obj);
const registry = new FinalizationRegistry(() => {});
registry.register(obj, 42, obj);
const cells = new Int32Array(new SharedArrayBuffer(4));
const stack = new DisposableStack();
stack.defer(() => console.log("disposed"));
const asyncStack = new AsyncDisposableStack();
asyncStack.defer(() => console.log("disposed async"));
console.log(typeof Proxy, proxy.value, typeof WeakRef, weak.deref() === obj);
console.log(typeof FinalizationRegistry, registry.unregister(obj));
console.log(typeof Atomics, Atomics.add(cells, 0, 7), Atomics.load(cells, 0));
console.log(typeof DisposableStack, stack.disposed, typeof AsyncDisposableStack, asyncStack.disposed);
stack.dispose();
asyncStack.disposeAsync().then(() => console.log(asyncStack.disposed));
console.log(typeof Temporal, typeof Temporal.Now.instant, Temporal.PlainDate.from("2024-02-29").day);
console.log(typeof Intl, new Intl.NumberFormat("en-US").format(12345));
console.log(typeof Intl.Collator, typeof Intl.PluralRules, typeof Intl.DateTimeFormat,
  typeof Intl.ListFormat, typeof Intl.DisplayNames, typeof Intl.RelativeTimeFormat,
  typeof Intl.Segmenter, typeof Intl.DurationFormat);
`,
			});
			expectProductMatchesNode(target, product);
		},
	);

	function expectProductMatchesNode(
		target: Project,
		product: "native" | "portable",
		node = run(process.execPath, [target.graph.entry]),
	) {
		const portable = product === "portable";
		const built = build(target, pack, portable ? ["--product", "portable"] : []);
		expect(built.status, built.stderr).toBe(0);
		expect(node.status, node.stderr).toBe(0);
		const result = portable
			? run(prepareRunner(pack).runner, [target.output])
			: run(target.output, []);
		expect(result.status, result.stderr).toBe(0);
		expect(result.stdout).toBe(node.stdout);
	}

	test.each(["native", "portable"] as const)(
		"%s exposes optional language globals alongside host imports",
		(product) => {
			const target = sourceProject({
				"main.js": `import assert from "node:assert";
import { EventEmitter } from "node:events";
import { format } from "node:util";
import { createServer } from "node:net";
const names = ["Proxy", "WeakRef", "FinalizationRegistry", "Atomics",
  "DisposableStack", "AsyncDisposableStack", "Temporal", "Intl"];
const ownNames = Object.getOwnPropertyNames(globalThis);
assert(names.every((name) => ownNames.includes(name)));
const event = new EventEmitter();
event.on("report", () => console.log(format("%s", typeof createServer)));
event.emit("report");
`,
			});
			expectProductMatchesNode(target, product);
		},
	);

	test.each([
		["Unicode normalization", `console.log("e\\u0301".normalize().length);`],
		["string match", `console.log("abcb".match("b").index);`],
		["string search", `console.log("abcb".search("c"));`],
		["string matchAll", `console.log([...("abcb".matchAll("b"))].length);`],
		["string split", `console.log("abcb".split("b").join("|"));`],
		[
			"a computed member read",
			`function read(text, member, arg) { return text[member](arg); }
console.log(read("abcb", "match", "b").index, read("e\\u0301", "normalize", "NFC").length);
`,
		],
		[
			"a reflected member",
			`const descriptor = Object.getOwnPropertyDescriptor(String.prototype, "match");
console.log(descriptor.value.call("abcb", "b").index);
`,
		],
		[
			"destructuring a computed key",
			`function method(key) {
  const { [key]: member } = String.prototype;
  return member;
}
console.log(method("normalize").call("e\\u0301").length);
`,
		],
		[
			"a BigInt read from a DataView",
			`const view = new DataView(new ArrayBuffer(8));
view.setInt32(4, -1);
const value = view.getBigInt64(0);
console.log(typeof value, (value + value).toString());
`,
		],
		[
			"a BigInt written to a DataView",
			`const view = new DataView(new ArrayBuffer(8));
view.setBigInt64(0, "12");
console.log(view.getInt32(4));
`,
		],
		[
			"a BigInt accessor under a computed key",
			`function read(view, member) { return view[member](0); }
console.log(read(new DataView(new ArrayBuffer(8)), "getBigUint64").toString());
`,
		],
		[
			"a BigInt read from a Buffer",
			`console.log(Buffer.from([1, 0, 0, 0, 0, 0, 0, 1]).readBigInt64LE().toString());`,
		],
		[
			"process.hrtime.bigint",
			`console.log(process.hrtime.bigint().toString().length > 3);`,
		],
		[
			"BigInt file times",
			`import { statSync } from "node:fs";
const { mtimeNs } = statSync(process.execPath, { bigint: true });
console.log(typeof mtimeNs, mtimeNs.toString().length);
`,
		],
		[
			"a BigInt column",
			`import { DatabaseSync } from "node:sqlite";
const statement = new DatabaseSync(":memory:").prepare("select 9007199254740993 as n");
statement.setReadBigInts(true);
console.log(statement.get().n.toString());
`,
		],
		[
			"the flags Node accepts",
			`console.log(process.allowedNodeEnvironmentFlags.has("-"));`,
		],
		[
			"a member of process under a computed key",
			`const name = ["allowed", "NodeEnvironmentFlags"].join("");
console.log(process[name].has("-"), Reflect.get(process, name).has("-"));
`,
		],
		[
			"a computed member of process next to the program's own Set",
			`const name = ["allowed", "NodeEnvironmentFlags"].join("");
console.log(new Set([1]).size, name in process, Object.keys(process).includes(name));
console.log(process[name] instanceof Set, process[name].has("-"));
`,
		],
		[
			"a member of a required process under a computed key",
			`import { createRequire } from "node:module";
const host = createRequire(import.meta.url)("process");
console.log(host[["allowed", "NodeEnvironmentFlags"].join("")].has("-"));
`,
		],
		[
			"globals named through Node's `global`",
			`console.log(typeof global, typeof global.Map, new global.URL("http://a.test/b").pathname);`,
		],
		[
			"a global under a computed key of `global`",
			`console.log(typeof global[["Weak", "Ref"].join("")]);`,
		],
		[
			"a computed member of the process that `global` holds",
			`console.log(global.process[["allowed", "NodeEnvironmentFlags"].join("")].has("-"));`,
		],
		[
			"Node's surface of the performance global",
			`performance.mark("a");
console.log(typeof PerformanceObserver, performance.getEntriesByType("mark").length);`,
		],
		[
			"a member of performance under a computed key",
			`console.log(typeof performance[["ma", "rk"].join("")]);`,
		],
		[
			"assignments to Error's stack hooks",
			`Error.prepareStackTrace = (_, sites) => sites.length;
Error.stackTraceLimit = 1;
const target = {};
(function outer() { Error.captureStackTrace(target); })();
console.log(target.stack);`,
		],
		[
			"util.stripVTControlCharacters",
			`import { stripVTControlCharacters } from "node:util";
console.log(stripVTControlCharacters("\\u001b[31mred\\u001b[39m"));
`,
		],
		["a console format with %j", `console.log("%j", { a: 1 });`],
		[
			"a console format known only at run time",
			`function print(format) { console.log(format, { a: 1 }); }
print(["%", "j"].join(""));
`,
		],
		[
			"a console method used as a value",
			`const { log } = console;
[["%j", [1]]].forEach(([format, value]) => log(format, value));
`,
		],
		[
			"util.format with %j",
			`import { format } from "node:util";\nconsole.log(format("%j", [1]));\n`,
		],
	])("%s runs like Node", (_, main) => {
		const target = sourceProject({ "main.js": main });
		const node = run(process.execPath, [target.graph.entry]);
		expectProductMatchesNode(target, "native", node);
		expectProductMatchesNode(target, "portable", node);
	});

	test.each([
		[
			"another object",
			`const table = { a: 1 };\nprocess.on("exit", () => console.log(table[process.argv[2]]));\n`,
			{ args: ["a"], env: {} },
		],
		[
			"process.env",
			`console.log(process.env[process.argv[2]]);\n`,
			{ args: ["MAL_FIXTURE_NAME"], env: { MAL_FIXTURE_NAME: "1" } },
		],
	])("a computed key on %s links nothing for process", (_, main, { args, env }) => {
		const target = sourceProject({ "main.js": main });
		const built = build(target, pack);
		expect(built.status, built.stderr).toBe(0);
		expect(built.trace?.details.installers).not.toContain("set");
		expect(run(target.output, args, env).stdout).toBe("1\n");
	});

	test("a static member of `global` links only the global it names", () => {
		const target = sourceProject({
			"main.js": `console.log(typeof global.Map);\n`,
		});
		const built = build(target, pack);
		expect(built.status, built.stderr).toBe(0);
		expect(built.trace).toBeDefined();
		expect([...(built.trace!.details.installers as Array<string>)].sort()).toEqual([
			"console",
			"map",
			"process",
		]);
		expect(run(target.output, [])).toMatchObject({ status: 0, stdout: "function\n" });
	});

	test.each([
		["a server", `import { serve } from "maligator:http";\nconsole.log(typeof serve);\n`],
		[
			"a server of embedded files",
			`import { embedDirectory } from "maligator:assets";
import { serveAsset } from "maligator:http";
console.log(typeof serveAsset(embedDirectory("./files")));
`,
		],
		[
			"a re-exported server",
			`import { serve } from "./server.js";\nconsole.log(typeof serve);\n`,
		],
	])("%s links no HTTP client", (_, main) => {
		const target = sourceProject({
			"main.js": main,
			"server.js": `export { serve } from "maligator:http";\n`,
			"files/page.txt": "page\n",
		});
		const built = build(target, pack);
		expect(built.status, built.stderr).toBe(0);
		expect(built.trace?.details.installers).toContain("maligator_internal_http");
		expect(built.trace?.details.installers).not.toContain("maligator_internal_fetch");
		expect(run(target.output, []).stdout).toBe("function\n");
	});

	test.each([
		`import { fetch, proxy } from "maligator:http";\nconst http = { fetch, proxy };\n`,
		`import * as http from "maligator:http";\n`,
		`const http = await import("maligator:http");\n`,
	])("the HTTP client works through %j", (main) => {
		const target = sourceProject({
			"main.js": `${main}const page = await http.fetch("data:text/plain,page");
console.log(await page.text(), typeof http.proxy("http://127.0.0.1/"));
`,
		});
		const built = build(target, pack);
		expect(built.status, built.stderr).toBe(0);
		expect(run(target.output, []).stdout).toBe("page function\n");
	});

	test("the performance clock links no perf_hooks", () => {
		const target = sourceProject({
			"main.js": `console.log(typeof performance === "object" && performance.now() > 0);\n`,
		});
		const built = build(target, pack);
		expect(built.status, built.stderr).toBe(0);
		expect(built.trace).toBeDefined();
		expect([...(built.trace!.details.installers as Array<string>)].sort()).toEqual([
			"console",
			"performance",
		]);
		expect(run(target.output, [])).toMatchObject({ status: 0, stdout: "true\n" });
	});

	test("a rebuild installs the engine newly reached by a member read", () => {
		const target = sourceProject({
			"main.js": `console.log("a,b".split(",").join("|"));`,
		});
		// Placed for development, a rebuild may patch the executable instead of linking.
		const options = patchesMachO ? ["--placement", "development"] : [];
		const initial = build(target, pack, options);
		expect(initial.status, initial.stderr).toBe(0);
		writeFileSync(target.graph.entry, `console.log("e\\u0301".normalize().length);`);
		const rebuilt = build(target, pack, options);
		expect(rebuilt.status, rebuilt.stderr).toBe(0);
		const product = run(target.output, []);
		expect(product.status, product.stderr).toBe(0);
		expect(product.stdout).toBe(run(process.execPath, [target.graph.entry]).stdout);
	});

	test("splitting on a string works even when the pack has no RegExp engine", () => {
		const { product, node } = runBoth(
			`console.log("a,b,c".split(",").join("|"));`,
			{},
			packWithout(pack, "regexp"),
		);
		expect(product.status, product.stderr).toBe(0);
		expect(product.stdout).toBe(node.stdout);
	});

	test("globalThis reaches the host globals of its installers", () => {
		expectNodeBehaviour(
			`const names = [${["JSON", "Map", "WeakSet", "Date", "performance", "TextDecoder", "queueMicrotask", "setTimeout", "process", "BigInt"].map(stringExpression).join(", ")}];
console.log(globalThis.globalThis === globalThis, names.map((name) => typeof globalThis[name]).join());
`,
		);
	});

	test("feature detection finds no trace of an installer the pack lacks", () => {
		const target = sourceProject({
			"main.js": `console.log(typeof JSON, typeof BigInt, Object.hasOwn(globalThis, ${stringExpression("BigInt")}));
`,
		});
		const built = build(target, packWithout(pack, "json", "bigint"));
		expect(built.status, built.stderr).toBe(0);
		expect(run(target.output, [])).toMatchObject({
			status: 0,
			stdout: "undefined undefined false\n",
		});
	});

	test("a build that reads a global whose installer the pack lacks fails naming both", () => {
		const reduced = packWithout(pack, "proxy");
		const target = sourceProject({
			"main.js": `import { encode } from "./encode.js";\nconsole.log(encode(1));\n`,
			"encode.js": "export function encode(value) {\n\treturn new Proxy(value, {});\n}\n",
		});
		const built = build(target, reduced);
		expect(built.status).not.toBe(0);
		expect(built.stderr).toContain(`the runtime pack ${reduced} lacks installers`);
		expect(built.stderr).toContain(
			"encode.js reads `Proxy`, which needs the `proxy` installer",
		);
		expect(existsSync(target.output)).toBe(false);
	});

	test("a build that reads a Web global whose row the pack lacks fails naming both", () => {
		const reduced = packWithout(pack, "fetch");
		const target = sourceProject({
			"main.js": `console.log(new Request(${stringExpression("http://example.test/")}).url);\n`,
		});
		const built = build(target, reduced);
		expect(built.status).not.toBe(0);
		expect(built.stderr).toContain(`the runtime pack ${reduced} lacks installers`);
		expect(built.stderr).toContain(
			"main.js reads `Request`, which needs the `fetch` installer",
		);
		expect(existsSync(target.output)).toBe(false);
	});
});

const runnable = hostTarget === LINUX_PACK_TARGET;
const linkable = runnable || canLinkLinuxPack(LINUX_PACK_TARGET);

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
		const pack = runnable ? preparedPack() : prepareLinuxPack().packJson;
		built = build(target, pack, ["--target", LINUX_PACK_TARGET]);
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

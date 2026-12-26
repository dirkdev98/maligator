import { spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import * as path from "node:path";
import { describe, expect, test } from "vitest";
import { WatchProcess } from "../../bench/poc/scaling/harness.ts";
import { runnerForImage } from "../../src/runtime-pack/runner.ts";
import { buildsNative } from "../poc/support.ts";
import {
	agreeWithNode,
	buildAll,
	buildNative,
	buildNativeAfterRestart,
	buildNativeAndPortable,
	pack,
	report,
	run,
	RUN_TIMEOUT_MS,
	runProducts,
	runners,
	workspace,
	setupAllocationTests,
} from "./allocation-testing.ts";

setupAllocationTests();

describe.skipIf(!buildsNative)("allocated registers against spill-only frames", () => {
	test("module variables agree that change between two reads of them", async () => {
		await agreeWithNode({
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

	test("a default expression exports the value at evaluation", async () => {
		await agreeWithNode(
			{
				"main.js":
					'import value, { current } from "./values.js"; console.log(value, current);',
				"values.js": "export let current = 4; export default current; current += 3;",
			},
			undefined,
			[[]],
		);
	});

	test("a named default function is available during cyclic evaluation", async () => {
		await agreeWithNode(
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

	test("a default expression can capture an imported function value", async () => {
		await agreeWithNode(
			{
				"main.js": 'import answer from "./bridge.js"; console.log(answer());',
				"bridge.js": 'import { answer } from "./answer.js"; export default answer;',
				"answer.js": "export function answer() { return 42; }",
			},
			undefined,
			[[]],
		);
	});

	test("an anonymous default function has the inferred name and constructs", async () => {
		await agreeWithNode(
			{
				"main.js":
					'import Create from "./create.js"; console.log(Create.name, new Create(42).value);',
				"create.js": "export default function (value) { this.value = value; }",
			},
			undefined,
			[[]],
		);
	});

	test("an anonymous default class has the inferred name when its static body runs", async () => {
		await agreeWithNode(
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

	test("assigning a named default class updates its imported binding", async () => {
		await agreeWithNode(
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

	test("a namespace object reads current bindings through direct and reexported imports", async () => {
		await agreeWithNode(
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

	test("a namespace property observes its binding's TDZ in a cycle", async () => {
		await agreeWithNode(
			{
				"main.js": 'import "./consumer.js"; export const live = 42;',
				"consumer.js": `import * as main from "./main.js";
try { console.log(main.live); } catch (error) { console.log(error.name); }`,
			},
			undefined,
			[[]],
		);
	});

	test("a namespace excludes ambiguous star exports and star-exported defaults", async () => {
		await agreeWithNode(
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
			const restarted = buildNativeAfterRestart(space, output);
			const clean = await buildNative(
				{ ...space, store: mkdtempSync(path.join(space.root, "clean-")) },
				path.join(space.root, "clean"),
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

	test("package exports select the first matching condition for a subpath pattern", async () => {
		await agreeWithNode(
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

	test("package imports may delegate to a dependency's main entry", async () => {
		await agreeWithNode(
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
			const restarted = buildNativeAfterRestart(space, output);
			const clean = await buildNative(
				{ ...space, store: mkdtempSync(path.join(space.root, "clean-")) },
				path.join(space.root, "clean"),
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

	test("bare and node:process default imports preserve the original process object", async () => {
		await agreeWithNode(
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

	test("a named process import reads the installed export even after mutation", async () => {
		await agreeWithNode(
			`
import process, { cwd, argv } from "node:process";
process.cwd = () => "changed";
console.log(cwd() === process.cwd(), argv === process.argv);
`,
			undefined,
			[[]],
		);
	});

	test("global process.argv reads use the current JavaScript array", async () => {
		await agreeWithNode(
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

	test("process.argv reports the decoded path of the original script", async () => {
		const { space, allocated, spillOnly, image } = await buildNativeAndPortable(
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

	test("dynamic import waits until after the requesting job and returns a live namespace", async () => {
		await agreeWithNode(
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

	test("static and dynamic imports share one module evaluation and namespace", async () => {
		await agreeWithNode(
			{
				"main.js":
					'import * as first from "./value.js"; import("./value.js").then(next => console.log(first === next, next.default));',
				"value.js": 'console.log("evaluated"); export default 42;',
			},
			undefined,
			[[]],
		);
	});

	test("dynamic import reuses the failure of a module that threw", async () => {
		await agreeWithNode(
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

	test("a missing dynamic import rejects its promise", async () => {
		await agreeWithNode(
			'import("./missing.js").catch(error => console.log(error.code));',
			undefined,
			[[]],
		);
	});

	test("a dynamic dependency can read the entry's evaluated bindings", async () => {
		await agreeWithNode(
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
			const restarted = buildNativeAfterRestart(space, output);
			const clean = await buildNative(
				{ ...space, store: mkdtempSync(path.join(space.root, "clean-")) },
				path.join(space.root, "clean"),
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

	test("a conditional require runs its dependency on first use and caches it", async () => {
		const { space, allocated, spillOnly, image } = await buildNativeAndPortable(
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

	test("a circular require sees the partial exports object", async () => {
		await agreeWithNode(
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

	test("ESM snapshots statically detected named CommonJS exports", async () => {
		await agreeWithNode(
			{
				"main.js":
					'import value, { count, bump, "module.exports" as alias } from "./counter.cjs"; bump(); console.log(count, value.count, alias === value);',
				"counter.cjs": "exports.count = 1; exports.bump = () => { exports.count++; };",
			},
			undefined,
			[[]],
		);
	});

	test("CommonJS functions close over the wrapper's hoisted variables", async () => {
		await agreeWithNode(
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
			const restarted = buildNativeAfterRestart(space, output);
			const clean = await buildNative(
				{ ...space, store: mkdtempSync(path.join(space.root, "clean-")) },
				path.join(space.root, "clean"),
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

	test("a failed CommonJS module is evaluated afresh by the next require", async () => {
		await agreeWithNode(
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

	test("a CommonJS package applies the require condition and extension lookup", async () => {
		await agreeWithNode(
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

	test("a CommonJS CLI guarded by require.main runs when executed directly", async () => {
		await agreeWithNode(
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

	test("a CommonJS entry and the module it requires both see the entry as main", async () => {
		await agreeWithNode(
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

	test("CommonJS metadata reflects loading, cache hits, cycles and failed loads", async () => {
		await agreeWithNode(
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

	test("CommonJS reached from an ES module entry has no main module", async () => {
		await agreeWithNode(
			{
				"main.js":
					'import buoy from "./buoy.cjs"; console.log(buoy, typeof process.mainModule);',
				"buoy.cjs": "module.exports = [typeof require.main, require.main === module];",
			},
			undefined,
			[[]],
		);
	});

	test("named and star reexports observe later writes to a dependency's bindings", async () => {
		await agreeWithNode(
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

	test("ESM cycles evaluate dependencies once and expose hoisted functions and var before the entry body", async () => {
		await agreeWithNode(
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

	test("a cycle can call a reassigned function binding before its owner evaluates", async () => {
		await agreeWithNode(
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

	test("a discarded import read inside a handler preserves a cross-module TDZ", async () => {
		await agreeWithNode(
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

	test("an uncaught read of a constant in a cycle fails before the entry executes", async () => {
		const { space, allocated, spillOnly, image } = await buildNativeAndPortable({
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

	test("module bindings that functions read and assign keep one value and their dead zone", async () => {
		await agreeWithNode(MODULE_STATE);
	});

	describe("top-level await", () => {
		const settleLater = (value: string) =>
			`await new Promise((resolve) => setTimeout(() => resolve(${value}), 2))`;

		test("an entry body resumes after each await with its bindings and closures intact", async () => {
			await agreeWithNode(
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

		test("importers wait for an awaiting dependency while sync siblings run first", async () => {
			await agreeWithNode(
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

		test("a for await loop alone makes its module finish before its importer", async () => {
			await agreeWithNode(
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

		test("an exported binding written after an await is live in its importer", async () => {
			await agreeWithNode(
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

		test("an importer of a reexport waits for the awaiting module behind it", async () => {
			await agreeWithNode(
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

		test("a cycle through an awaiting module evaluates each module once in Node's order", async () => {
			await agreeWithNode(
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

		test("a cycle back into a module without a body runs before that module's later imports", async () => {
			await agreeWithNode(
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

		test("a cycle back into a reexport-only module runs before that module's later reexports", async () => {
			await agreeWithNode(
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

		test("a dynamic import of a module without a body keeps its cycle's evaluation order", async () => {
			await agreeWithNode(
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

		test("a dynamic import of an awaiting module resolves once its body finishes and evaluates it once", async () => {
			await agreeWithNode(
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

		test("an awaiting entry imports CommonJS modules statically and dynamically", async () => {
			await agreeWithNode(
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

		test("a failing dynamic import of an awaiting module rejects every import with one error", async () => {
			await agreeWithNode(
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

		test("suspended module evaluations survive a collection at every allocation", async () => {
			await agreeWithNode(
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

		test("a dependency's rejection exits with status 1, names the reason and skips its importers", async () => {
			const built = await buildAll({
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

		test("an entry await that never settles exits with status 13 and warns", async () => {
			const built = await buildAll('console.log("start")\nawait new Promise(() => {})\n');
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
		const agreeWithDeferringNode = async (files: Record<string, string>) => {
			await agreeWithNode(files, undefined, [[]], undefined, false, [
				"--js-defer-import-eval",
			]);
		};

		test("a deferred module evaluates once, when an export is first read", async () => {
			await agreeWithDeferringNode({
				"main.js": `import defer * as later from "./later.js"
console.log("main start")
console.log(later.value, later.value)
`,
				"later.js": `console.log("later evaluates")
export const value = "ready"
`,
			});
		});

		test("symbol keys and then leave a deferred module unevaluated", async () => {
			await agreeWithDeferringNode({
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

		test("an import defer evaluates the module's top-level-await dependencies before its importer", async () => {
			await agreeWithDeferringNode({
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

		test("a deferred module's evaluation error is rethrown on every read", async () => {
			await agreeWithDeferringNode({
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

		test("reading a deferred namespace while a module it imports evaluates throws a TypeError", async () => {
			await agreeWithDeferringNode({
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

		test("an eager import of a deferred module evaluates it in place behind its own namespace", async () => {
			await agreeWithDeferringNode({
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

		test("a worker entry evaluates its deferred import on first read", async () => {
			await agreeWithDeferringNode({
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
		async (entry) => {
			await agreeWithNode(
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
	describe("CommonJS JSON modules", () => {
		test("repeated requires return the same parsed value", async () => {
			await agreeWithNode(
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

		test("an invalid JSON module throws only when required", async () => {
			await agreeWithNode(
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

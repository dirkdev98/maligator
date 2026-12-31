import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import { analyzeModule } from "../../src/compiler/analyzed-module.ts";
import { COMMONJS_WRAPPER } from "../../src/compiler/graph.ts";
import { planFamily } from "../../src/compiler/plan.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

it("preserves the live dictionary loaded from an image across requires and workers", () => {
	const directory = mkdtempSync(join(tmpdir(), "mal-module-dictionary-"));
	try {
		const fixture = join(directory, "main.mjs");
		const names = [
			"__proto__",
			"constructor",
			"s".repeat(63),
			"l".repeat(64),
			...Array.from({ length: 96 }, (_, index) => `feature-${index}`),
		];
		const data = Object.fromEntries(
			names.map((name, index) => [name, { index, tags: ["enabled", "default"] }]),
		);
		writeFileSync(join(directory, "data.json"), JSON.stringify(data, undefined, 2));
		writeFileSync(
			join(directory, "holder.cjs"),
			`exports.data = require("./data.json");
const peer = require("./peer.cjs");
exports.peerData = () => peer.data;
exports.reloadData = () => require("./data.json");`,
		);
		writeFileSync(
			join(directory, "peer.cjs"),
			`const holder = require("./holder.cjs");
Object.defineProperty(exports, "data", { get: () => holder.data });`,
		);
		writeFileSync(
			join(directory, "worker.cjs"),
			`const { parentPort } = require("node:worker_threads");
const data = require("./data.json");
parentPort.postMessage([data["feature-23"].index, Object.keys(data).at(-1)]);`,
		);
		writeFileSync(
			fixture,
			`import { Worker } from "node:worker_threads";
import holder from "./holder.cjs";
const data = holder.data;
const keys = Object.keys(data);
const original = keys.map((key) => data[key].index);
console.log(JSON.stringify([Object.getPrototypeOf(data) === Object.prototype,
  holder.reloadData() === data, holder.peerData() === data, keys, original]));
delete data["feature-23"];
Object.defineProperty(data, "feature-23", {
  get: () => ({ index: 900 }), enumerable: true, configurable: true
});
console.log(JSON.stringify([holder.peerData()["feature-23"].index, Object.keys(data).at(-1)]));
const worker = new Worker(new URL("./worker.cjs", import.meta.url));
worker.on("message", (value) => console.log(JSON.stringify(value)));`,
		);
		const expected = nodeReferenceOutput([fixture]);
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "module-dictionary",
			outDir: directory,
		});
		for (const executable of [pair.compiled, pair.interpreted]) {
			expect(runToStdout(executable, { env: STRESS_ENV })).toBe(expected);
		}
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}, 600_000);

it("retries a prepared module after an observer's exports setter throws", () => {
	const directory = mkdtempSync(join(tmpdir(), "mal-prepared-module-retry-"));
	try {
		const fixture = join(directory, "main.cjs");
		const data = Object.fromEntries(
			Array.from({ length: 96 }, (_, index) => [
				`field-${index}`,
				{ index, status: "new" },
			]),
		);
		writeFileSync(
			join(directory, "data.cjs"),
			`module.exports = ${JSON.stringify(data, undefined, 2)};\n`,
		);
		writeFileSync(
			fixture,
			`const children = module.children;
let intercepted = false;
module.children = new Proxy(children, {
  set(target, property, value, receiver) {
    if (!intercepted && typeof value === "object" && value !== null) {
      intercepted = true;
      Object.defineProperty(value, "exports", {
        set() { throw new Error("publication rejected"); },
        configurable: true
      });
    }
    return Reflect.set(target, property, value, receiver);
  }
});
try {
  require("./data.cjs");
} catch (error) {
  console.log(error.message);
}
module.children = children;
console.log(require("./data.cjs")["field-23"].status);`,
		);
		const expected = nodeReferenceOutput([fixture]);
		expect(expected).toBe("publication rejected\nnew\n");
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "prepared-module-retry",
			outDir: directory,
		});
		for (const executable of [pair.compiled, pair.interpreted]) {
			expect(runToStdout(executable, { env: STRESS_ENV })).toBe(expected);
		}
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}, 600_000);

it("keeps prepared closures joined through their mutable capture", () => {
	const directory = mkdtempSync(join(tmpdir(), "mal-prepared-closures-"));
	try {
		const fixture = join(directory, "main.mjs");
		const state = `let state = { count: 15 };
function read() { return state; }
function replace(count) { state = { count }; }
module.exports = { read, replace, alias: read };`;
		const module = analyzeModule("state.cjs", "dependency", state, { commonJS: [] });
		const plan = planFamily(module, COMMONJS_WRAPPER, {
			constants: [],
			calls: [],
			requires: [],
		});
		expect(plan.moduleImage?.references).toHaveLength(2);
		writeFileSync(join(directory, "state.cjs"), state);
		writeFileSync(
			join(directory, "worker.cjs"),
			`const state = require("./state.cjs");
require("node:worker_threads").parentPort.postMessage(state.alias().count);`,
		);
		writeFileSync(
			fixture,
			`import state from "./state.cjs";
import { Worker } from "node:worker_threads";
const before = state.read();
state.replace(30);
console.log(JSON.stringify([
  before.count, state.alias().count, state.alias === state.read,
  state.alias.name, state.replace.length, state.alias() === before
]));
const worker = new Worker(new URL("./worker.cjs", import.meta.url));
worker.on("message", (value) => console.log(value));`,
		);
		const expected = nodeReferenceOutput([fixture]);
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "prepared-closures",
			outDir: directory,
		});
		for (const executable of [pair.compiled, pair.interpreted]) {
			expect(runToStdout(executable, { env: STRESS_ENV })).toBe(expected);
		}
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}, 600_000);

it("prepares distinct closures that share a function-scoped loop variable", () => {
	const directory = mkdtempSync(join(tmpdir(), "mal-prepared-loop-"));
	try {
		const source = `const exportsByKey = { a: null, b: null };
for (var index = 0; index < 2; index++) exportsByKey["ab"[index]] = () => index;
module.exports = exportsByKey;`;
		const module = analyzeModule("loop.cjs", "dependency", source, { commonJS: [] });
		const plan = planFamily(module, COMMONJS_WRAPPER, {
			constants: [],
			calls: [],
			requires: [],
		});
		expect(plan.moduleImage?.references).toHaveLength(1);
		writeFileSync(join(directory, "loop.cjs"), source);
		const fixture = join(directory, "main.cjs");
		writeFileSync(
			fixture,
			`const { a, b } = require("./loop.cjs");
console.log(a(), b(), a === b);`,
		);
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "prepared-loop",
			outDir: directory,
		});
		const expected = nodeReferenceOutput([fixture]);
		for (const executable of [pair.compiled, pair.interpreted]) {
			expect(runToStdout(executable, { env: STRESS_ENV })).toBe(expected);
		}
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}, 600_000);

it("prepares a closure with a live required object while preserving the require cycle", () => {
	const directory = mkdtempSync(join(tmpdir(), "mal-prepared-required-object-"));
	try {
		const fixture = join(directory, "main.cjs");
		const source = `exports.ready = false;
const peer = require("./peer.cjs");
const read = function read() { return peer.value; };
const doubled = function doubled() { return peer.value * 2; };
const doubledAgain = function doubledAgain() { return peer.value * 2; };
const ready = function ready() { return peer.readyAtLoad; };
exports.readers = { read, doubled, doubledAgain, ready };
exports.ready = true;`;
		const module = analyzeModule("state.cjs", "dependency", source, {
			commonJS: ["./peer.cjs"],
		});
		const plan = planFamily(module, COMMONJS_WRAPPER, {
			constants: [],
			calls: [],
			requires: [{ kind: "commonjs", specifier: "./peer.cjs", symbol: "peer" }],
		});
		expect(plan.moduleImage).toMatchObject({ kind: "value" });
		writeFileSync(join(directory, "state.cjs"), source);
		writeFileSync(
			join(directory, "peer.cjs"),
			`const state = require("./state.cjs");
exports.readyAtLoad = state.ready;
exports.value = 25;`,
		);
		writeFileSync(
			fixture,
			`const state = require("./state.cjs");
const peer = require("./peer.cjs");
console.log(state.readers.read(), state.ready, state.readers.ready(), state.readers.doubled());
Object.defineProperty(peer, "value", { get() { console.log("getter"); return 40; } });
console.log(state.readers.read(), state.readers.doubledAgain());`,
		);
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "prepared-required-object",
			outDir: directory,
		});
		for (const executable of [pair.compiled, pair.interpreted]) {
			expect(runToStdout(executable, { env: STRESS_ENV })).toBe(
				nodeReferenceOutput([fixture]),
			);
		}
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}, 600_000);

it("keeps a replacement export's read of the original exports live", () => {
	const directory = mkdtempSync(join(tmpdir(), "mal-prepared-observed-exports-"));
	try {
		const fixture = join(directory, "main.cjs");
		writeFileSync(
			join(directory, "observed.cjs"),
			`const read = () => 1;
module.exports = { observed: exports.observed, read };`,
		);
		writeFileSync(
			fixture,
			`module.children = new Proxy(module.children, {
  set(children, key, child, receiver) {
    if (typeof child === "object" && child !== null) {
      Object.defineProperty(child.exports, "observed", {
        get() { console.log("observed"); return 40; }
      });
    }
    return Reflect.set(children, key, child, receiver);
  }
});
const result = require("./observed.cjs");
console.log(result.observed + result.read());`,
		);
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "prepared-observed-exports",
			outDir: directory,
			config: resolveBuildConfig({ engine: { primordials: "locked" } }),
		});
		for (const executable of [pair.compiled, pair.interpreted]) {
			expect(runToStdout(executable, { env: STRESS_ENV })).toBe(
				nodeReferenceOutput([fixture]),
			);
		}
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}, 600_000);

it("runs the observer between prepared export regions and preserves the later fallback", () => {
	const directory = mkdtempSync(join(tmpdir(), "mal-export-regions-"));
	try {
		const fixture = join(directory, "main.cjs");
		const source = `if (process.env.MAL_IMAGE_TEST_CASE === "observed") console.log("observer enabled");
exports.left = exports.right = exports.firstLeft = exports.firstRight =
  exports.after = exports.last = exports.afterLeft = exports.afterRight = void 0;
const initial = require("./peer.cjs");
Object.defineProperty(exports, "earlier", { enumerable: true, get: () => initial.left });
const peer = require("./peer-late.cjs");
Object.defineProperty(exports, "left", { enumerable: true, get: () => peer.left });
Object.defineProperty(exports, "right", { enumerable: true, get: () => peer.right });
Object.defineProperty(exports, "firstLeft", { enumerable: true, get: () => peer.left });
Object.defineProperty(exports, "firstRight", { enumerable: true, get: () => peer.right });
require("./observe-regions.cjs")(exports);
Object.defineProperty(exports, "afterLeft", { enumerable: true, get: () => peer.left });
Object.defineProperty(exports, "afterRight", { enumerable: true, get: () => peer.right });
Object.defineProperty(exports, "after", { enumerable: true, get: () => peer.left });
Object.defineProperty(exports, "last", { enumerable: true, get: () => peer.right });`;
		const dependencies = ["./peer.cjs", "./peer-late.cjs", "./observe-regions.cjs"];
		const module = analyzeModule("regions.cjs", "dependency", source, {
			commonJS: dependencies,
		});
		const plan = planFamily(module, COMMONJS_WRAPPER, {
			constants: [],
			calls: [],
			requires: dependencies.map((specifier) => ({
				kind: "commonjs",
				specifier,
				symbol: specifier,
			})),
		});
		expect(plan.moduleImage).toMatchObject({ kind: "exportRegions" });
		expect(plan.moduleImage?.references).toHaveLength(8);
		writeFileSync(join(directory, "regions.cjs"), source);
		writeFileSync(
			join(directory, "observe-regions.cjs"),
			`module.exports = exports => {
  console.log("middle", exports.left, exports.right, exports.after);
  if (process.env.MAL_IMAGE_TEST_CASE === "observed") {
    Reflect.defineProperty(exports, "last", {value: 9, writable: true, configurable: false});
  }
};`,
		);
		writeFileSync(
			join(directory, "peer.cjs"),
			`exports.left = 13;
exports.right = 20;`,
		);
		writeFileSync(
			join(directory, "peer-late.cjs"),
			`exports.left = 13;
exports.right = 20;`,
		);
		writeFileSync(
			fixture,
			`let seen;
module.children = new Proxy(module.children, {
  set(children, key, child, receiver) {
    if (seen === undefined && typeof child === "object" && child !== null) seen = child.exports;
    return Reflect.set(children, key, child, receiver);
  }
});
try {
  const result = require("./regions.cjs");
  const peer = require("./peer-late.cjs");
  console.log(result === seen, Object.keys(result).join(" "), result.earlier, result.left, result.right, result.after, result.last);
  Object.defineProperty(peer, "right", {get() { return 64; }});
  console.log(result.right, result.last, Object.getOwnPropertyDescriptor(result, "last").configurable);
} catch (error) {
  console.log(error.name, typeof Object.getOwnPropertyDescriptor(seen, "after").get, seen.last);
}`,
		);
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "prepared-export-regions",
			outDir: directory,
			config: resolveBuildConfig({ engine: { primordials: "locked" } }),
		});
		for (const scenario of ["fresh", "observed"]) {
			const env = { ...STRESS_ENV, MAL_IMAGE_TEST_CASE: scenario };
			const expected = nodeReferenceOutput([fixture], {
				env: { ...process.env, ...env },
			});
			for (const executable of [pair.compiled, pair.interpreted])
				expect(runToStdout(executable, { env })).toBe(expected);
		}
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}, 600_000);

it("keeps getters live after evaluating an aliased descriptor helper", () => {
	const directory = mkdtempSync(join(tmpdir(), "mal-prepared-descriptor-helper-"));
	try {
		const fixture = join(directory, "main.cjs");
		const source = `const define = Object.defineProperty;
let base = 13;
const getters = { LEFT: () => base + 2, RIGHT: () => base + 10 };
function attach(target, rows) {
  for (const name in rows) {
    define(target, name.toLowerCase(), { get: rows[name], enumerable: true });
  }
}
attach(exports, getters);
exports.update = function update(value) { base = value; };`;
		const module = analyzeModule("aliased-fields.cjs", "dependency", source, {
			commonJS: [],
		});
		const summary = module.outline.families.find(({ name }) => name === COMMONJS_WRAPPER);
		const initializerCallbackRevisions = summary?.initializerCallbacks?.map(
			(name) =>
				[
					name,
					module.outline.families.find((family) => family.name === name)!.body,
				] as const,
		);
		const plan = planFamily(module, COMMONJS_WRAPPER, {
			constants: [],
			calls: [],
			requires: [],
			...(initializerCallbackRevisions === undefined
				? {}
				: { initializerCallbackRevisions }),
		});
		expect(plan.moduleImage).toMatchObject({ kind: "exports" });
		writeFileSync(join(directory, "aliased-fields.cjs"), source);
		writeFileSync(
			fixture,
			`const values = require("./aliased-fields.cjs");
console.log(values.left, values.right, Object.keys(values).join(","));
values.update(30);
console.log(values.left, values.right);`,
		);
		const expected = nodeReferenceOutput([fixture]);
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "prepared-descriptor-helper",
			outDir: directory,
			config: resolveBuildConfig({ engine: { primordials: "locked" } }),
		});
		for (const executable of [pair.compiled, pair.interpreted])
			expect(runToStdout(executable, { env: STRESS_ENV })).toBe(expected);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}, 600_000);

it("runs the original descriptor loop when an observer changes its target", () => {
	const directory = mkdtempSync(join(tmpdir(), "mal-prepared-descriptor-loop-"));
	try {
		const fixture = join(directory, "main.cjs");
		const rows = Array.from(
			{ length: 24 },
			(_, index) => `key${index}: () => seed + ${index}`,
		);
		const source = `const define = Object.defineProperty;
let seed = 12;
const target = {};
require("./observe.cjs")(target);
function attach(receiver, fields) {
  for (const key in fields) define(receiver, key, { get: fields[key], enumerable: true });
}
attach(target, { ${rows.join(", ")} });
target.setSeed = (value) => { seed = value; };
module.exports = target;`;
		const module = analyzeModule("state.cjs", "dependency", source, {
			commonJS: ["./observe.cjs"],
		});
		const plan = planFamily(module, COMMONJS_WRAPPER, {
			constants: [],
			calls: [],
			requires: [{ kind: "commonjs", specifier: "./observe.cjs", symbol: "observe" }],
		});
		expect(plan.moduleImage?.kind).toBe("exportRegions");
		writeFileSync(join(directory, "state.cjs"), source);
		writeFileSync(
			join(directory, "observe.cjs"),
			`module.exports = target => {
  module.exports.target = target;
  if (process.env.MAL_IMAGE_TEST_CASE === "observed")
    Object.defineProperty(target, "key1", { value: 70, configurable: false });
};`,
		);
		writeFileSync(
			fixture,
			`const observe = require("./observe.cjs");
try {
  const state = require("./state.cjs");
  console.log(state.key0, state.key1);
  state.setSeed(40);
  console.log(state.key0, state.key1);
} catch (error) {
  console.log(error.name, typeof Object.getOwnPropertyDescriptor(observe.target, "key0").get, observe.target.key1);
}`,
		);
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "prepared-descriptor-loop",
			outDir: directory,
			config: resolveBuildConfig({ engine: { primordials: "locked" } }),
		});
		for (const scenario of ["fresh", "observed"]) {
			const env = { ...STRESS_ENV, MAL_IMAGE_TEST_CASE: scenario };
			const expected = nodeReferenceOutput([fixture], {
				env: { ...process.env, ...env },
			});
			for (const executable of [pair.compiled, pair.interpreted])
				expect(runToStdout(executable, { env })).toBe(expected);
		}
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}, 600_000);

it("runs a replacement descriptor helper live when its captured intrinsic changes", () => {
	const directory = mkdtempSync(join(tmpdir(), "mal-prepared-descriptor-call-"));
	try {
		const fixture = join(directory, "main.cjs");
		const rows = Array.from(
			{ length: 540 },
			(_, index) => `key${index}: () => seed + ${index}`,
		);
		const source = `"use strict";
((module) => {
  let define = Object.defineProperty;
  if (process.env.MAL_IMAGE_TEST_CASE === "observed") {
    define = function (target, key, descriptor) {
      if (key === "key0") console.log("observed descriptor");
      return Object.defineProperty(target, key, descriptor);
    };
  }
  const attach = (target, fields) => {
    for (const key in fields)
      define(target, key, { get: fields[key], enumerable: true });
  };
  const target = {};
  const alternate = {};
  let seed = 12;
  attach(target, { ${rows.join(", ")} });
  attach(alternate, { value: () => seed });
  target.alternate = alternate;
  target.setSeed = (value) => { seed = value; };
  module.exports = target;
})(module);`;
		const module = analyzeModule("state.cjs", "dependency", source, { commonJS: [] });
		const family = module.outline.families.find(
			({ name, initializerCallbacks }) =>
				name !== COMMONJS_WRAPPER && initializerCallbacks?.length,
		)!;
		const initializerCallbackRevisions = family.initializerCallbacks!.map((name) => {
			const body = module.outline.families.find((entry) => entry.name === name)!.body;
			return [name, body] as const;
		});
		const plan = planFamily(module, family.name, {
			constants: [],
			calls: [],
			requires: [],
			initializerCallbackRevisions,
		});
		expect(plan.moduleImage?.kind).toBe("exportRegions");
		expect(plan.moduleImage?.references).toHaveLength(rows.length);
		writeFileSync(join(directory, "state.cjs"), source);
		writeFileSync(
			fixture,
			`const result = require("./state.cjs");
console.log(result.key0, result.key${rows.length - 1}, result.alternate.value);
result.setSeed(40);
console.log(result.key0, result.key${rows.length - 1}, result.alternate.value);`,
		);
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "prepared-descriptor-call",
			outDir: directory,
			config: resolveBuildConfig({ engine: { primordials: "locked" } }),
		});
		for (const scenario of ["fresh", "observed"]) {
			const env = { ...STRESS_ENV, MAL_IMAGE_TEST_CASE: scenario };
			const expected = nodeReferenceOutput([fixture], {
				env: { ...process.env, ...env },
			});
			for (const executable of [pair.compiled, pair.interpreted])
				expect(runToStdout(executable, { env })).toBe(expected);
		}
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}, 600_000);

it("catches what a prepared descriptor helper throws where the helper is called", () => {
	const directory = mkdtempSync(join(tmpdir(), "mal-prepared-descriptor-throw-"));
	try {
		const fixture = join(directory, "main.cjs");
		const rows = Array.from(
			{ length: 120 },
			(_, index) => `k${index}: () => n + ${index}`,
		);
		writeFileSync(
			fixture,
			`const define = Object.defineProperty;
((module) => {
  let n = 1;
  function attach(target, fields) {
    for (const key in fields) define(target, key, { enumerable: true, get: fields[key] });
  }
  const target = define({}, "k4", { value: 9 });
  attach.used = true;
  try {
    attach(target, { ${rows.join(", ")} });
    console.log("defined");
  } catch (error) {
    console.log("caught", error.name, Object.keys(target).join());
  }
})(module);`,
		);
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "prepared-descriptor-throw",
			outDir: directory,
			config: resolveBuildConfig({ engine: { primordials: "locked" } }),
		});
		const expected = nodeReferenceOutput([fixture]);
		for (const executable of [pair.compiled, pair.interpreted])
			expect(runToStdout(executable, { env: STRESS_ENV })).toBe(expected);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}, 600_000);

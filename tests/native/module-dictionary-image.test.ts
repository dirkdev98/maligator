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

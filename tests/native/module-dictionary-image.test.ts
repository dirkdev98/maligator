import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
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
		writeFileSync(
			join(directory, "state.cjs"),
			`let state = { count: 15 };
function read() { return state; }
function replace(count) { state = { count }; }
module.exports = { read, replace, alias: read };`,
		);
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

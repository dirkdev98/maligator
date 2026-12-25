import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	buildNativeBinary,
	HOST_MAIN,
	runToStdout,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/worker-dynamic-entry/main.mjs";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-worker-dynamic-entry-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
const expected = nodeReferenceOutput([fixture]);

it.each([true, false])(
	"starts a worker from a module URL built by a helper (compiled=%s)",
	(compiled) => {
		const binary = buildNativeBinary({
			fixture,
			name: `worker-dynamic-entry-${compiled ? "compiled" : "interpreted"}`,
			mainFile: HOST_MAIN,
			outDir,
			compiled,
		});
		expect(runToStdout(binary, { timeoutMs: 30_000 })).toBe(expected);
	},
	300_000,
);

it("runs a worker that a local constant names and that imports its host module dynamically", () => {
	const main = path.join(outDir, "main.mjs");
	writeFileSync(
		main,
		`import { Worker } from "node:worker_threads";
function start() {
	const file = "./child.mjs";
	return new Worker(new URL(file, import.meta.url));
}
const worker = start();
const value = await new Promise((resolve, reject) => {
	worker.once("message", resolve);
	worker.once("error", reject);
});
console.log(value);
`,
	);
	writeFileSync(
		path.join(outDir, "child.mjs"),
		`const { parentPort } = await import("node:worker_threads");
parentPort.postMessage(42);
`,
	);
	const pair = buildBackendPairFromOneProgramImage({
		fixture: main,
		name: "worker-dynamic-builtin",
		outDir,
	});
	for (const binary of [pair.compiled, pair.interpreted])
		expect(runToStdout(binary, { timeoutMs: 30_000 })).toBe("42\n");
}, 300_000);

it("compiles paths whose constants name each other", () => {
	const main = path.join(outDir, "named-each-other.mjs");
	writeFileSync(
		main,
		`import { dirname } from "node:path";
function above(directory) {
	const parent = dirname(directory);
	{
		const directory = dirname(parent);
		return directory;
	}
}
console.log(above("/a/b/c"));
`,
	);
	const binary = buildNativeBinary({
		fixture: main,
		name: "named-each-other",
		mainFile: HOST_MAIN,
		outDir,
		compiled: true,
	});
	expect(runToStdout(binary)).toBe("/a\n");
}, 300_000);

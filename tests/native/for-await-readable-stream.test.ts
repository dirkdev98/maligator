import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";

const fixture = "tests/local/for-await-readable-stream.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-for-await-readable-stream-"));
let binaries: Array<string>;

// The spec's order. Node 26 differs: it settles a read without the spec's
// fulfillSteps job, a microtask sooner, and it hangs or crashes when next() or
// return() arrives while a read is in flight.
const unpatched = [
	"tick 0",
	"tick 1",
	"tick 2",
	"value 0",
	"tick 3",
	"tick 4",
	"value 1",
	"tick 5",
	"tick 6",
	"value 2",
	"tick 7",
	"tick 8",
	"loop done",
	"tick 9",
	"tick 10",
	"tick 11",
	"value a",
	"value b",
	"waits done",
	"loop x",
	"loop y",
	"loop w",
	'extra {"value":"z","done":false}',
	"loop done",
	"loop x",
	"loop done",
	'returned {"value":"stop","done":true} locked false',
	"break value 0",
	"break value 1",
	"cancel called",
	"cancelled with undefined true locked false",
	"kept value 0",
	"rest 1 done false",
	"value first",
	"caught source failed locked false",
	"value 0 store loop",
	"value 1 store loop",
	"value c store undefined",
	"outer 0",
	"outer 1",
	'nested {"value":2,"done":false}',
	"outer 3",
	"nested done",
];
const patchedThen = ['then on {"value":"one","done":false}', 'value "replaced"'];
const pullPatches = ["constructor read", "value patched"];
const output = (lines: Array<string>) => `${lines.join("\n")}\n`;

beforeAll(() => {
	// The fixture patches Object.prototype.then and Promise.prototype.constructor.
	const pair = buildBackendPairFromOneProgramImage({
		fixture,
		name: "for-await-readable-stream",
		mainFile: HOST_MAIN,
		outDir,
		config: resolveBuildConfig({ engine: { primordials: "mutable" } }),
	});
	binaries = [pair.compiled, pair.interpreted];
});
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

it("awaits each ReadableStream read with the spec's settlement and microtask order", () => {
	for (const binary of binaries) {
		expect(runToStdout(binary)).toBe(
			output([...unpatched, ...patchedThen, ...pullPatches]),
		);
		expect(runToStdout(binary, { env: { PULL_PATCHES_FIRST: "1" } })).toBe(
			output([...unpatched, ...pullPatches, ...patchedThen]),
		);
	}
});

it("keeps loops awaiting ReadableStream reads alive across collections", () => {
	for (const binary of binaries)
		expect(runToStdout(binary, { env: { ...STRESS_ENV, MAL_HOST_GC: "1" } })).toBe(
			output([...unpatched, ...patchedThen, ...pullPatches]),
		);
});

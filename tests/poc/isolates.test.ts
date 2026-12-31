import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readPack } from "../../src/driver/pack.ts";
import { compilePackEntry } from "../../src/runtime-pack/prepare.ts";
import { ProgramHarness, repositoryRoot, runNode } from "../compiler/program.ts";
import { buildsNative, preparedPack } from "./support.ts";

// Preparation compiles the runtime when the artifact cache lacks it.
const PREPARE_TIMEOUT_MS = 20 * 60_000;

/**
 * Each isolate builds objects of its own shape at the same sites, reads and writes
 * a module binding and globals, interns the same names and strings, and keeps objects
 * that only closures hold, so an isolate that saw another's caches, keys, bindings or
 * cells prints something else.
 */
const program = `
const index = Number(process.argv[2]);
const label = index === 0 ? "first" : "second";
let calls = 0;
const kept = [];
globalThis.total = 0;
if (index === 1) globalThis.marker = label;

function make(n) {
	return index === 0 ? { x: n, y: n * 10 } : { z: -n, y: n * 10, x: n };
}

function step(n) {
	calls++;
	const point = make(n);
	point.x = point.x + calls;
	total = total + point.x + point.y;
	const inner = { point, n: calls * 100 };
	let changes = index;
	kept.push(() => inner.n + inner.point.x + changes++);
	const held = kept.map((read) => read()).join(" ");
	const seen = typeof marker + "/" + typeof point.z;
	console.log(label + " step " + n + ": " + point.x + "," + point.y + " " + seen + " total " + total + " held " + held + " max " + Math.max(point.x, point.y));
}

globalThis.step = step;
console.log(label + " ready");
`;

/** Node runs the program, then the steps the harness gives that isolate. */
const oracle = `
await import("./main.js");
for (const n of process.argv.slice(3)) globalThis.step(Number(n));
`;

/** The harness's turns: both isolates step 1 and 2, the second alone steps 3 and 4 after the first is gone. */
const isolates = [
	{ label: "first", steps: [1, 2] },
	{ label: "second", steps: [1, 2, 3, 4] },
];

function linesOf(output: string, label: string): Array<string> {
	return output.split("\n").filter((line) => line.startsWith(`${label} `));
}

function runHarness(
	executable: string,
	layout: "own" | "shared",
	environment: Readonly<Record<string, string>> = {},
) {
	return spawnSync(executable, [layout], {
		encoding: "utf8",
		env: { ...process.env, ...environment },
		// The control may never end: the second collector then walks the heap of the first
		// isolate, which is gone.
		timeout: layout === "own" ? 30_000 : 10_000,
	});
}

describe.skipIf(!buildsNative)("two isolates of one compiled image", () => {
	let scratch: string;
	let harness: ProgramHarness;
	let executable: string;
	let expected: Map<string, Array<string>>;

	beforeAll(() => {
		scratch = mkdtempSync(path.join(os.tmpdir(), "mal-poc-isolates-test-"));
		const pack = preparedPack();
		const object = path.join(scratch, "harness.o");
		compilePackEntry(
			pack,
			path.join(repositoryRoot, "tests/fixtures/poc-isolates/harness.c"),
			object,
		);
		harness = new ProgramHarness(readPack(pack));
		const files = new Map([["main.js", program]]);
		executable = harness.build(files, "main.js", [object]).executable;
		const withOracle = new Map([...files, ["oracle.js", oracle]]);
		expected = new Map(
			isolates.map(({ label, steps }, index) => {
				const node = runNode(withOracle, "oracle.js", [
					String(index),
					...steps.map(String),
				]);
				expect(node.status, node.stderr).toBe(0);
				return [label, linesOf(node.stdout, label)];
			}),
		);
	}, PREPARE_TIMEOUT_MS);

	afterAll(() => {
		harness?.dispose();
		if (scratch !== undefined) rmSync(scratch, { recursive: true, force: true });
	});

	it.each<{ collections: string; environment: Readonly<Record<string, string>> }>([
		{ collections: "forced only", environment: {} },
		// Collects at every safepoint and verifies the heap after each collection.
		{
			collections: "every safepoint",
			environment: { MAL_GC_STRESS: "1", MAL_GC_VERIFY: "1" },
		},
	])(
		"keeps each isolate's caches, names and bindings while the other runs, collects and is torn down, with collections at $collections",
		({ environment }) => {
			const run = runHarness(executable, "own", environment);
			expect(run.error).toBeUndefined();
			expect(run.stderr).toBe("");
			expect(run.status).toBe(0);
			for (const { label } of isolates)
				expect(linesOf(run.stdout, label)).toEqual(expected.get(label));
		},
	);

	it("fails when the second isolate reaches the first one's compiled state", () => {
		const run = runHarness(executable, "shared");
		// The harness assigns shared state before it runs either program.
		expect(linesOf(run.stdout, "first")[0], run.stderr).toBe("first ready");
		if (run.status === 1 && /^isolate 1:/m.test(run.stderr)) return;

		const second = linesOf(run.stdout, "second");
		expect(second, run.stderr).not.toHaveLength(0);
		expect(second, run.stderr).not.toEqual(expected.get("second"));
	});
});

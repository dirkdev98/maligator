import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildNativeBinaryResult,
	resolveHarnessExecutionInvocation,
	scaledNativeRunTimeoutMs,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

/** Owner: H, one description of a collecting exit for both backends. */

const outDir = mkdtempSync(join(tmpdir(), "mal-collecting-exits-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

const PROGRAM = "tests/local/collecting-exits.js";
let expected: string;
beforeAll(() => {
	expected = nodeReferenceOutput([PROGRAM]);
});

/** Where the program makes garbage that has to be collected before it goes on. */
const COLLECTED = [
	"a getter read by a function",
	"a throw in a getter read by a function",
	"try",
	"catch",
	"finally after a throw",
	"finally after a return",
	"a step of an iterator",
	"the close of an iterator",
	"a throw in the close of an iterator",
	"a throw in the body of a loop",
	"a generator suspended in its body",
	"a generator suspended in try",
	"a throw sent to a generator",
	"a getter read by an async function",
	"a throw in a getter read by an async function",
	"a suspended async function",
	"a resumed async function",
	"catch in an async function",
	"finally in an async function",
	"an async generator after its await",
	"finally in an async generator",
	"a callback of reduce",
	"a callback of sort",
	"a callback of flatMap",
];

/**
 * What a call of `next`, `return` or `throw` runs of a generator's body. Those are builtins
 * written in C, and the runtime waits with a collection until they return.
 */
const HELD = [
	"a getter read by a generator",
	"a throw in a getter read by a generator",
	"a resumed generator",
	"catch in a generator",
	"finally in a generator",
	"an async generator",
];

/** What the probe saw of the garbage at each place: one outcome, or several joined. */
function outcomesOf(report: string): Record<string, string> {
	return Object.fromEntries(
		[...report.matchAll(/^place: (.*): (.*)$/gmu)].map(([, place, counts]) => {
			const seen = [...counts!.matchAll(/([1-9]\d*) (\w+)/gu)];
			return [place!, seen.map(([, , outcome]) => outcome).join()] as const;
		}),
	);
}

test.each(["conservative", "precise"] as const)(
	"every exit collects, has its effects once and leaves the root stacks as it found them with %s roots",
	(nativeStackRoots) => {
		const { binaryPath } = buildNativeBinaryResult({
			fixture: PROGRAM,
			name: `collecting-exits-${nativeStackRoots}`,
			outDir,
			mainFile: "tests/fixtures/collecting-exits/main.c",
			nativeStackRoots,
			config: resolveBuildConfig({ engine: { eval: false, realms: false } }),
		});
		const { executable, args } = resolveHarnessExecutionInvocation(binaryPath);
		const run = (added: NodeJS.ProcessEnv) => {
			const env = { ...process.env, ...added };
			const timeout = scaledNativeRunTimeoutMs(120_000, env);
			return spawnSync(executable, args, { encoding: "utf8", env, timeout });
		};
		const plain = run({});
		// The runtime counts its collections only for its statistics.
		const stressed = run({ ...STRESS_ENV, MAL_GC_STATS: "1" });
		for (const { status, stdout, stderr } of [plain, stressed]) {
			expect(status, stderr).toBe(0);
			expect(stdout).toBe(expected);
		}
		expect(outcomesOf(stressed.stderr)).toEqual(
			Object.fromEntries([
				...COLLECTED.map((place) => [place, "collected"]),
				...HELD.map((place) => [place, "held"]),
			]),
		);
	},
);

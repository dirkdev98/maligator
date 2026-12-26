import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildNativeBinary, HOST_MAIN, runToStdout } from "../../src/test-harness.ts";
import { cacheNodeReference } from "../helpers/node-reference-cache.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/node-timeout-refresh.mjs";
const referenceOutput = cacheNodeReference((scenario: string) =>
	nodeReferenceOutput(["--expose-gc", fixture], {
		env: { ...process.env, MAL_TIMER_REFRESH_SCENARIO: scenario },
		timeout: 5000,
	}),
);

const outDir = mkdtempSync(join(tmpdir(), "mal-timeout-refresh-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe.each(["conservative", "precise"] as const)(
	"Timeout refresh with %s roots",
	(roots) => {
		let binary: string;
		beforeAll(() => {
			binary = buildNativeBinary({
				fixture,
				name: `timeout-refresh-${roots}`,
				mainFile: HOST_MAIN,
				outDir,
				nativeStackRoots: roots,
			});
		});

		it.each([
			[
				"expired",
				"re-arms the expired handle with the original arguments and a new async resource",
			],
			["constructed", "re-arms an expired directly constructed timeout with a new ID"],
			["cancelled", "leaves cancelled timers inactive"],
			["active", "refreshes pending timers and timers in their own callbacks"],
			["queued", "postpones a due callback that has not started yet"],
			["unref", "lets the process exit after re-arming an unrefed timer"],
			[
				"collectable",
				"allows an unreachable expired handle and its argument to be collected",
			],
		])("%s %s", (scenario) => {
			const env = { ...process.env, MAL_TIMER_REFRESH_SCENARIO: scenario };
			const expected = referenceOutput(scenario);
			expect(
				runToStdout(binary, { env: { ...env, MAL_HOST_GC: "1" }, timeoutMs: 5000 }),
			).toBe(expected);
		});
	},
);

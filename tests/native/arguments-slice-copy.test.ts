import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { runArgumentsProbe } from "../helpers/arguments-probe.ts";
import { preparedNativeEvalConfig } from "../helpers/native-eval-config.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/arguments-slice-copy.cjs";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-arguments-slice-copy-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe.each(["mutable", "locked"] as const)(
	"arguments copies through slice (%s primordials)",
	(primordials) => {
		let compiled: string;
		let interpreted: string;
		let probe: ReturnType<typeof runArgumentsProbe> | undefined;
		let expected: string;
		beforeAll(() => {
			({ compiled, interpreted } = buildBackendPairFromOneProgramImage({
				fixture,
				name: `arguments-slice-copy-${primordials}`,
				outDir,
				config: preparedNativeEvalConfig({ primordials }),
				environment: { ...process.env, MAL_PERF_STATS: "1" },
			}));
			expected = nodeReferenceOutput([fixture]);
			probe = primordials === "locked" ? runArgumentsProbe(compiled) : undefined;
		}, 600_000);

		it("copy the incoming values, or the current ones once a mapped formal changed", () => {
			expect(probe?.stdout ?? runToStdout(compiled)).toBe(expected);
			expect(runToStdout(interpreted)).toBe(expected);
			for (const binary of [compiled, interpreted]) {
				expect(runToStdout(binary, { env: STRESS_ENV, timeoutMs: 60000 })).toBe(expected);
			}
		});

		it.runIf(primordials === "locked")(
			"copy without building an arguments object",
			() => {
				// 4000 copying calls; the shadowed, arrow, optional and written-formal cases build a few.
				expect(probe?.objects).toBeLessThan(20);
			},
		);
	},
);

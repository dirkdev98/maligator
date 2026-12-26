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

const fixture = "tests/local/arguments-forwarding.cjs";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-arguments-forwarding-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe.each(["mutable", "locked"] as const)(
	"arguments forwarding (%s primordials)",
	(primordials) => {
		let compiled: string;
		let interpreted: string;
		let probe: ReturnType<typeof runArgumentsProbe>;
		let expected: string;
		beforeAll(() => {
			({ compiled, interpreted } = buildBackendPairFromOneProgramImage({
				fixture,
				name: `arguments-forwarding-${primordials}`,
				outDir,
				config: preparedNativeEvalConfig({ primordials }),
				environment: { ...process.env, MAL_PERF_STATS: "1" },
			}));
			expected = nodeReferenceOutput([fixture]);
			probe = runArgumentsProbe(compiled);
		}, 600_000);

		it("pass the incoming values, or a real arguments object to any other apply", () => {
			expect(probe.stdout).toBe(expected);
			expect(runToStdout(interpreted)).toBe(expected);
			for (const binary of [compiled, interpreted]) {
				expect(runToStdout(binary, { env: STRESS_ENV, timeoutMs: 60000 })).toBe(expected);
			}
		});

		it("forward through builtin apply without building an arguments object", () => {
			// 4000 forwarding calls; the user-defined apply cases build two objects.
			expect(probe.objects).toBeLessThan(20);
		});
	},
);

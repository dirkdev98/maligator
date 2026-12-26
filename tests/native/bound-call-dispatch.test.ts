import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/bound-call-dispatch.js";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-bound-call-dispatch-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("bound function calls through cached dispatch and builtin callbacks", () => {
	let expected: string;
	beforeAll(() => {
		expected = nodeReferenceOutput([
			"--input-type=commonjs",
			"-e",
			'require("node:vm").runInThisContext(require("node:fs").readFileSync(process.argv[1], "utf8"))',
			fixture,
		]);
	});
	it.each(["locked", "mutable"] as const)(
		"matches Node for receivers, nested arguments, native, proxy and builtin callback targets under %s primordials",
		(primordials) => {
			const pair = buildBackendPairFromOneProgramImage({
				fixture,
				name: `bound-call-dispatch-${primordials}`,
				outDir,
				entryGoal: "script",
				entryStrict: false,
				config: resolveBuildConfig({
					engine: { primordials, realms: primordials === "mutable" },
				}),
			});
			for (const binary of [pair.compiled, pair.interpreted]) {
				expect(runToStdout(binary)).toBe(expected);
				expect(runToStdout(binary, { env: STRESS_ENV })).toBe(expected);
			}
		},
		600_000,
	);
});

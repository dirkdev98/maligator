import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { preparedNativeEvalConfig } from "../helpers/native-eval-config.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/numeric-sort-callback.mjs";
const expected = nodeReferenceOutput([fixture]).trim();

describe("numeric sort callbacks", () => {
	it("preserves numeric and effectful comparators in production", () => {
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "numeric-sort-callback-production",
			mainFile: HOST_MAIN,
			outDir: mkdtempSync(join(tmpdir(), "mal-numeric-sort-production-")),
			production: true,
			config: resolveBuildConfig({ engine: { eval: false, realms: false } }),
		});
		for (const binary of [pair.compiled, pair.interpreted]) {
			expect(runToStdout(binary).trim()).toBe(expected);
			expect(runToStdout(binary, { env: STRESS_ENV, timeoutMs: 60_000 }).trim()).toBe(
				expected,
			);
		}
	});

	it("preserves an overridden call property on the canonical sort builtin", () => {
		const overrideFixture = "tests/local/numeric-sort-call-override.mjs";
		const expectedOverride = nodeReferenceOutput([overrideFixture]).trim();
		const pair = buildBackendPairFromOneProgramImage({
			fixture: overrideFixture,
			name: "numeric-sort-call-override",
			mainFile: HOST_MAIN,
			outDir: mkdtempSync(join(tmpdir(), "mal-numeric-sort-call-override-")),
			config: preparedNativeEvalConfig(),
		});
		for (const binary of [pair.compiled, pair.interpreted])
			expect(runToStdout(binary, { env: STRESS_ENV }).trim()).toBe(expectedOverride);
	});

	it.each(["mutable", "locked"] as const)(
		"preserves ordering, callbacks, and coercion with %s primordials",
		(primordials) => {
			const pair = buildBackendPairFromOneProgramImage({
				fixture,
				name: `numeric-sort-callback-${primordials}`,
				mainFile: HOST_MAIN,
				outDir: mkdtempSync(join(tmpdir(), "mal-numeric-sort-callback-")),
				config:
					primordials === "mutable"
						? preparedNativeEvalConfig()
						: resolveBuildConfig({ engine: { primordials, eval: false } }),
			});
			for (const binary of [pair.compiled, pair.interpreted]) {
				expect(runToStdout(binary).trim()).toBe(expected);
				expect(runToStdout(binary, { env: STRESS_ENV, timeoutMs: 60_000 }).trim()).toBe(
					expected,
				);
			}
		},
	);
});

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import { buildNativeBinary, runToStdout, STRESS_ENV } from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

it("preserves result-only closure calls through coercion, reentry and collection", () => {
	const fixture = "tests/local/closure-result-contracts.js";
	const expected = nodeReferenceOutput([fixture]);
	const config = resolveBuildConfig({
		engine: { primordials: "locked", eval: false, realms: false },
	});
	const outDir = mkdtempSync(join(tmpdir(), "mal-closure-result-contracts-"));
	try {
		for (const compiled of [true, false]) {
			const binary = buildNativeBinary({
				fixture: resolve(fixture),
				name: `closure-result-contracts-${compiled ? "native" : "interpreted"}`,
				config,
				compiled,
				outDir,
			});
			expect(runToStdout(binary)).toBe(expected);
			expect(runToStdout(binary, { env: STRESS_ENV, timeoutMs: 60_000 })).toBe(expected);
		}
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
}, 600_000);

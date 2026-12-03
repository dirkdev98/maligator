import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	buildNativeBinary,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";

it("returns the matched URL components, captures and converted inputs", () => {
	const fixture = "tests/local/url-pattern.mjs";
	const node = execFileSync(process.execPath, [fixture], { encoding: "utf8" });
	// URLPattern creates group keys in pattern order. Node 26 enumerates this pair in reverse.
	const expected = node.replace(
		'"edition":"paper","id":"abc"',
		'"id":"abc","edition":"paper"',
	);
	const outDir = mkdtempSync(join(tmpdir(), "mal-url-pattern-"));
	try {
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			outDir,
			mainFile: HOST_MAIN,
			name: "url-pattern",
		});
		for (const binary of [pair.compiled, pair.interpreted]) {
			expect(runToStdout(binary, { env: STRESS_ENV })).toBe(expected);
		}
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
});

it("formats a legacy URL object when format is the only named import", () => {
	const fixture = "tests/local/node-url-format.mjs";
	const expected = execFileSync(process.execPath, [fixture], { encoding: "utf8" });
	const outDir = mkdtempSync(join(tmpdir(), "mal-node-url-format-"));
	try {
		const binary = buildNativeBinary({
			fixture,
			outDir,
			mainFile: HOST_MAIN,
			name: "node-url-format",
			production: true,
			toolchainBridge: false,
			config: resolveBuildConfig({
				engine: {
					primordials: "locked",
					eval: false,
					realms: false,
					regexp: false,
					temporal: false,
					intl: { enabled: false },
				},
			}),
		});
		expect(runToStdout(binary)).toBe(expected);
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
});

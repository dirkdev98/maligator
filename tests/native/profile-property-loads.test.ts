import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildNativeBinaryResult,
	HOST_MAIN,
	runToStdout,
} from "../../src/test-harness.ts";

it("counts the first property lookup and excludes subsequent getter and missing cache hits", () => {
	const directory = mkdtempSync(join(tmpdir(), "mal-profile-property-loads-"));
	try {
		const fixture = "tests/local/profile-property-loads.js";
		const config = resolveBuildConfig({
			engine: { eval: false, realms: false, temporal: false, intl: { enabled: false } },
		});
		const { binaryPath } = buildNativeBinaryResult({
			fixture,
			name: "profile-property-loads",
			outDir: directory,
			mainFile: HOST_MAIN,
			compiled: true,
			config,
			production: true,
			profileEnabled: true,
			environment: { ...process.env, MAL_PERF_STATS: "1" },
		});
		const capture = join(directory, "capture.bin");
		expect(
			runToStdout(binaryPath, {
				env: {
					MAL_PROFILE_CAPTURE: capture,
					MAL_PROFILE_COMPILER: "1",
					MAL_PROFILE_IDENTITY: "a".repeat(64),
				},
			}),
		).toBe("300 50 50\n");
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}, 300_000);

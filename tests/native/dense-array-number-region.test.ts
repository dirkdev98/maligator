import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/dense-array-number-region.js";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-dense-array-region-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("number loops over dense Arrays", () => {
	it("updates a bounded int32 window and preserves observable fallbacks", () => {
		const fixture = "tests/local/int32-array-window.mjs";
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "int32-array-window",
			outDir,
			mainFile: HOST_MAIN,
			production: true,
			toolchainBridge: false,
			config: resolveBuildConfig({}),
		});
		const expected = nodeReferenceOutput([fixture, "13"]);
		const result = spawnSync(pair.compiled, ["13"], {
			env: { ...process.env, ...STRESS_ENV },
			encoding: "utf8",
			timeout: 60000,
		});
		expect(result.status, result.stderr).toBe(0);
		expect(result.stdout).toBe(expected);
	}, 600000);

	it.each(["mutable", "locked"] as const)(
		"sums numbers and other elements over reloaded and hoisted Array lengths with %s primordials",
		(primordials) => {
			const pair = buildBackendPairFromOneProgramImage({
				fixture,
				name: `dense-array-region-${primordials}`,
				outDir,
				mainFile: HOST_MAIN,
				config: resolveBuildConfig({
					engine: { primordials, eval: false, realms: false },
				}),
			});
			const env = {
				MAL_HOST_GC: "1",
				DENSE_ARRAY_PROTOTYPE_HOLE: primordials === "mutable" ? "1" : "0",
			};
			const expected = nodeReferenceOutput([fixture], {
				env: { ...process.env, ...env },
			});
			for (const binary of [pair.compiled, pair.interpreted])
				for (const stress of [{}, STRESS_ENV])
					expect(
						runToStdout(binary, { env: { ...env, ...stress }, timeoutMs: 60000 }),
					).toBe(expected);
		},
		600000,
	);
});

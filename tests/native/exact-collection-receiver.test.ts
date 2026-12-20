import { mkdtempSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { beforeAll, describe, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	assertExactLines,
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";

const fixture = "tests/local/exact-collection-receiver.js";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-exact-collection-receiver-"));

describe("exact collection receiver brands", () => {
	let compiled: string;
	let interpreted: string;
	let trustedCompiled: string;
	let trustedInterpreted: string;

	beforeAll(() => {
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "exact-collection-receiver",
			outDir,
			config: resolveBuildConfig({ engine: { primordials: "locked" } }),
		});
		compiled = pair.compiled;
		interpreted = pair.interpreted;

		const trusted = buildBackendPairFromOneProgramImage({
			fixture,
			name: "exact-collection-receiver-trusted-interpreted",
			entryGoal: "script",
			mainFile: "runtime/test262_main.c",
			outDir,
			config: resolveBuildConfig({ engine: { primordials: "locked", realms: true } }),
		});
		trustedCompiled = trusted.compiled;
		trustedInterpreted = trusted.interpreted;
	}, 600_000);

	it("preserves private, global, shadowed, and cross-brand behavior", () => {
		for (const [binary, realmApi] of [
			[compiled, false],
			[interpreted, false],
			[trustedCompiled, true],
			[trustedInterpreted, true],
		] as const) {
			assertExactLines(
				runToStdout(binary, { env: realmApi ? { MAL_TEST262: "1" } : {} }),
				["exact-collection-receiver PASS"],
			);
		}
	});

	it("keeps collection contents alive under GC stress", () => {
		for (const [binary, realmApi] of [
			[compiled, false],
			[interpreted, false],
			[trustedCompiled, true],
			[trustedInterpreted, true],
		] as const) {
			assertExactLines(
				runToStdout(binary, {
					env: { ...STRESS_ENV, ...(realmApi ? { MAL_TEST262: "1" } : {}) },
				}),
				["exact-collection-receiver PASS"],
			);
		}
	});
});

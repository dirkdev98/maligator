import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	assertPassLine,
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";

const fixture = "tests/local/object-spread-shaped.js";
const outDir = mkdtempSync(join(tmpdir(), "mal-object-spread-shaped-"));
const config = resolveBuildConfig({
	engine: { primordials: "mutable", eval: false, realms: false },
});
const hostGc = { MAL_HOST_GC: "1" };

function run(binary: string, env: NodeJS.ProcessEnv = {}): void {
	assertPassLine(
		runToStdout(binary, {
			env: { ...hostGc, ...env },
			timeoutMs: 60_000,
		}),
		"object-spread-shaped",
	);
}

describe("shaped object-spread merge", () => {
	let compiled: string;
	let interpreted: string;

	beforeAll(() => {
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "object-spread-shaped",
			config,
			outDir,
		});
		compiled = pair.compiled;
		interpreted = pair.interpreted;
	}, 600_000);

	afterAll(() => rmSync(outDir, { recursive: true, force: true }));

	it("preserves compiled and interpreted semantics", () => {
		run(compiled);
		run(interpreted);
	});

	it("survives GC stress and verification", () => {
		run(compiled, STRESS_ENV);
		run(interpreted, STRESS_ENV);
	});
});

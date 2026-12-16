import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/map-copy-size.mjs";

describe("Map copy size", () => {
	const outDir = mkdtempSync(join(tmpdir(), "mal-map-copy-size-"));
	let binaries: Array<string>;
	beforeAll(() => {
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "map-copy-size",
			outDir,
			config: resolveBuildConfig({
				engine: { primordials: "mutable", realms: true, eval: true },
			}),
		});
		binaries = [pair.compiled, pair.interpreted];
	});
	afterAll(() => rmSync(outDir, { recursive: true, force: true }));
	const scenarios = nodeReferenceOutput([fixture], {
		env: { ...process.env, MAP_COPY_SIZE_CASE: "list" },
	})
		.trim()
		.split("\n");
	it.each(scenarios)("preserves %s in a fresh VM", (scenario) => {
		const env = { MAP_COPY_SIZE_CASE: scenario };
		const expected = nodeReferenceOutput([fixture], { env: { ...process.env, ...env } });
		for (const binary of binaries) {
			expect(runToStdout(binary, { env })).toBe(expected);
			expect(runToStdout(binary, { env: { ...env, ...STRESS_ENV } })).toBe(expected);
		}
	});
});

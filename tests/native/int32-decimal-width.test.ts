import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import { buildNativeBinary, runToStdout } from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/int32-decimal-width.js";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-int32-decimal-width-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("int32 decimal width", () => {
	it.each([
		["counts digits and the sign across the int32 range", "locked", "width"],
		["reads the length from the replacement String result", "mutable", "patched"],
	] as const)("%s", (_description, primordials, scenario) => {
		const binary = buildNativeBinary({
			fixture,
			outDir,
			name: `int32-decimal-width-${primordials}`,
			config: resolveBuildConfig({ engine: { primordials } }),
			compiled: true,
		});
		const env = { ...process.env, MAL_TEST_DECIMAL_WIDTH: scenario };
		expect(runToStdout(binary, { env })).toBe(nodeReferenceOutput([fixture], { env }));
	});
});

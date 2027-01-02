import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import { buildNativeBinary, HOST_MAIN, runToStdout } from "../../src/test-harness.ts";

const outDir = mkdtempSync(join(tmpdir(), "mal-numbered-property-keys-"));
let binary: string;

beforeAll(() => {
	binary = buildNativeBinary({
		fixture: "tests/local/numbered-property-keys.cjs",
		name: "numbered-property-keys",
		mainFile: HOST_MAIN,
		outDir,
		production: true,
		nativeStackRoots: "precise",
		config: resolveBuildConfig({
			engine: { primordials: "locked", eval: false, realms: false },
		}),
	});
}, 600_000);

afterAll(() => rmSync(outDir, { recursive: true, force: true }));

it("reads the property named by a negative number", () => {
	const env = { NUMBERED_PROPERTY_KEY: "-2", NUMBERED_PROPERTY_ACTION: "read" };
	expect(runToStdout(binary, { env })).toBe("negative large\n");
});

it("writes the property named by a negative number", () => {
	const env = { NUMBERED_PROPERTY_KEY: "-2", NUMBERED_PROPERTY_ACTION: "write" };
	expect(runToStdout(binary, { env })).toBe("changed large\n");
});

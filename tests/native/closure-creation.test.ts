import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/closure-creation.js";
// Each collection verifies thousands of live closures, so one at every safepoint takes
// minutes. A prime interval still reaches each kind of safepoint in every loop.
const SPARSE_STRESS_ENV = { ...STRESS_ENV, MAL_GC_STRESS: "41" };
const outDir = mkdtempSync(join(tmpdir(), "mal-closure-creation-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
let expected: string;
beforeAll(() => {
	expected = nodeReferenceOutput([fixture]);
});

// A closed image gives each definition a capture layout; eval keeps lexical chains.
// Frame copies need a production image, since relocatable overlays cannot carry them.
describe.each([
	{ image: "closed", evalEnabled: false, production: true },
	{ image: "dynamic", evalEnabled: true, production: false },
])("$image image", ({ image, evalEnabled, production }) => {
	it("creates closures with spec function properties across collections", () => {
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: `closure-creation-${image}`,
			evalEnabled,
			production,
			outDir,
		});
		// Stress collections retire the allocation cursors, so stressed runs create
		// closures on the general path and a plain run covers the fast one.
		for (const env of [{}, SPARSE_STRESS_ENV]) {
			expect(runToStdout(pair.compiled, { env })).toBe(expected);
			expect(runToStdout(pair.interpreted, { env })).toBe(expected);
		}
	});
});

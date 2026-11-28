import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";

const fixture = "tests/local/closure-creation.js";
const outDir = mkdtempSync(join(tmpdir(), "mal-closure-creation-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

function copiedClosureCount(
	pair: ReturnType<typeof buildBackendPairFromOneProgramImage>,
	name: string,
): number {
	const { native, runtime } = pair.programImage;
	const fn = native.functions.find(
		(candidate) =>
			String.fromCharCode(
				...(runtime.stringConstants[candidate.body.nameStringIndex] ?? []),
			) === name,
	);
	return fn?.storage?.captures.copiedClosureIps.length ?? 0;
}

// A closed image gives each definition a capture layout; eval keeps lexical chains.
// Frame copies need a production image, since relocatable overlays cannot carry them.
describe.each([
	{ image: "closed", evalEnabled: false, production: true },
	{ image: "dynamic", evalEnabled: true, production: false },
])("$image image", ({ image, evalEnabled, production }) => {
	it("creates closures with spec function properties across collections", () => {
		const expected = execFileSync(process.execPath, [fixture], { encoding: "utf8" });
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: `closure-creation-${image}`,
			evalEnabled,
			production,
			outDir,
		});
		if (!evalEnabled) expect(copiedClosureCount(pair, "copiedValues")).toBeGreaterThan(0);
		// Stress collections retire the allocation cursors, so stressed runs create
		// closures on the general path and a plain run covers the fast one.
		for (const env of [{}, STRESS_ENV]) {
			expect(runToStdout(pair.compiled, { env })).toBe(expected);
			expect(runToStdout(pair.interpreted, { env })).toBe(expected);
		}
	});
});

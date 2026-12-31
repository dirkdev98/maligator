import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { buildNativeBinary, runToStdout, STRESS_ENV } from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/layout-proofs.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-layout-proofs-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
let expected: string;
beforeAll(() => {
	expected = nodeReferenceOutput([fixture]);
});

it.each(["conservative", "precise"] as const)(
	"accesses by a proven layout stay correct as the object changes (%s roots)",
	(nativeStackRoots) => {
		const binary = buildNativeBinary({
			fixture,
			name: `layout-proofs-${nativeStackRoots}`,
			compiled: true,
			nativeStackRoots,
			outDir,
		});
		expect(runToStdout(binary)).toBe(expected);
		expect(runToStdout(binary, { env: STRESS_ENV, timeoutMs: 120_000 })).toBe(expected);
	},
	600_000,
);

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { buildNativeBinary, runToStdout, STRESS_ENV } from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

it("matches Node when a hot named length read changes receiver and resolution under GC stress", () => {
	const fixture = "tests/local/pack-named-length-invalidation.js";
	const expected = nodeReferenceOutput(["--expose-gc", fixture]);
	const outDir = mkdtempSync(join(tmpdir(), "mal-pack-named-length-"));
	try {
		const binary = buildNativeBinary({
			fixture,
			name: "pack-named-length-invalidation",
			outDir,
		});
		expect(runToStdout(binary, { env: { MAL_HOST_GC: "1", ...STRESS_ENV } })).toBe(
			expected,
		);
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
});

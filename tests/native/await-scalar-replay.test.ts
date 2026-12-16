import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import { buildNativeBinary, runToStdout } from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

it("preserves scalar Number arithmetic, coercions and finally across await", () => {
	const fixture = "tests/local/await-scalar-replay.mjs";
	const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-await-scalar-replay-"));
	try {
		const expected = nodeReferenceOutput([fixture]);
		const compiled = buildNativeBinary({
			fixture,
			name: "await-scalar-replay",
			compiled: true,
			config: resolveBuildConfig({}),
			outDir,
		});
		expect(runToStdout(compiled)).toBe(expected);
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
}, 600_000);

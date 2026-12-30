import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/constant-keys.js";

it("a key that turns out to be a constant string gives what the same key gives at run time", () => {
	const outDir = mkdtempSync(join(tmpdir(), "mal-constant-keys-"));
	try {
		const { compiled, interpreted } = buildBackendPairFromOneProgramImage({
			fixture,
			name: "constant-keys",
			outDir,
		});
		const expected = nodeReferenceOutput([fixture]);
		expect(runToStdout(compiled)).toBe(expected);
		expect(runToStdout(interpreted)).toBe(expected);
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
}, 600_000);

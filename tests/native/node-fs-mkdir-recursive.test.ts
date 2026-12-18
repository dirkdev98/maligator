import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { expect, it } from "vitest";
import { buildNativeBinary, HOST_MAIN, runToStdout } from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

it("creates missing ancestors and reports the first created directory and errors like Node", () => {
	const directory = mkdtempSync(path.join(tmpdir(), "mal-mkdir-recursive-test-"));
	const fixture = "tests/local/node-fs-mkdir-recursive.mjs";
	try {
		const expected = nodeReferenceOutput([fixture]);
		const binary = buildNativeBinary({
			fixture,
			name: "node-fs-mkdir-recursive",
			outDir: directory,
			mainFile: HOST_MAIN,
			compiled: false,
		});
		expect(runToStdout(binary)).toBe(expected);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

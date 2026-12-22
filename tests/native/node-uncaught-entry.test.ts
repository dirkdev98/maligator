import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const outDir = mkdtempSync(join(tmpdir(), "mal-node-uncaught-entry-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

it.each([
	["a module that throws", "module-throw.mjs"],
	["a module that awaits a rejection", "module-await.mjs"],
	["a module whose dependency throws", "failing-dependency.mjs"],
	["a CommonJS entry that throws", "commonjs-throw.cjs"],
	[
		"a CommonJS entry that throws after it required a module",
		"commonjs-throw-after-module.cjs",
	],
])("tells the listener what failed, and when, for %s", (_, entry) => {
	const fixture = `tests/local/node-uncaught-entry/${entry}`;
	const expected = nodeReferenceOutput([fixture]);
	const { compiled, interpreted } = buildBackendPairFromOneProgramImage({
		fixture,
		name: entry.replace(".", "-"),
		outDir,
	});
	expect(runToStdout(compiled)).toBe(expected);
	expect(runToStdout(interpreted)).toBe(expected);
});

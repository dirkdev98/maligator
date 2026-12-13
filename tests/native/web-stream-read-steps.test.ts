import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildNativeBinary, HOST_MAIN, runToStdout } from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/web-stream-read-steps.mjs";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-web-stream-read-steps-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("tee and Request body proxy source reads", () => {
	let expected: string;
	const binaries: Record<string, string> = {};

	beforeAll(() => {
		expected = nodeReferenceOutput([fixture]);
		for (const compiled of [true, false]) {
			binaries[compiled ? "compiled" : "interpreted"] = buildNativeBinary({
				fixture,
				name: `web-stream-read-steps-${compiled ? "compiled" : "interpreted"}`,
				mainFile: HOST_MAIN,
				outDir,
				compiled,
			});
		}
	}, 600_000);

	it.each(["compiled", "interpreted"])(
		"never look up a patched Object.prototype.then when %s",
		(variant) => {
			expect(runToStdout(binaries[variant]!)).toBe(expected);
		},
	);
});

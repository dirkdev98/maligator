import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { buildNativeBinary, HOST_MAIN, runToStdout } from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/date-parse-strings.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-date-parse-strings-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
let binary: string;
beforeAll(() => {
	binary = buildNativeBinary({
		fixture,
		name: "date-parse-strings",
		mainFile: HOST_MAIN,
		outDir,
	});
});

// The offsets of both zones differ from UTC, so a string read in the wrong zone shows.
it.each(["Europe/Amsterdam", "America/New_York"])(
	"takes and rejects the date strings that Node.js does in %s",
	(TZ) => {
		const expected = nodeReferenceOutput([fixture], { env: { ...process.env, TZ } });
		expect(runToStdout(binary, { env: { TZ } })).toBe(expected);
	},
);

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/byte-view-pairs.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-byte-view-pairs-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

let pair: ReturnType<typeof buildBackendPairFromOneProgramImage>;
beforeAll(() => {
	pair = buildBackendPairFromOneProgramImage({
		fixture,
		name: "byte-view-pairs",
		outDir,
	});
}, 600_000);

it.each([
	["copies and swaps adjacent Buffer bytes", "buffers"],
	["calls an overridden length getter on every iteration", "lengthOverride"],
	["copies values outside the byte range when the views are wider", "otherKinds"],
	["preserves the access order when the views overlap", "overlap"],
	["keeps the first store when the second index is out of bounds", "shortView"],
	["uses the new extent of a length-tracking view after a resize", "resizedView"],
	["uses ordinary property reads with a proxy receiver", "proxy"],
])("%s", (_behavior, scenario) => {
	const env = { BYTE_VIEW_PAIR_CASE: scenario };
	const expected = nodeReferenceOutput([fixture], {
		env: { ...process.env, ...env },
	}).trimEnd();
	for (const target of [pair.compiled, pair.interpreted])
		expect(runToStdout(target, { env: { ...STRESS_ENV, ...env } }).trimEnd()).toBe(
			expected,
		);
});

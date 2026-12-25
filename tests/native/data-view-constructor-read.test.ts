import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildNativeBinary, runToStdout, STRESS_ENV } from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/data-view-constructor-read.js";
const outDir = mkdtempSync(join(tmpdir(), "mal-data-view-constructor-read-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe.each([true, false])("temporary DataView reads (compiled: %s)", (compiled) => {
	let expected: string;
	let outputs: Array<string>;
	beforeAll(() => {
		expected = nodeReferenceOutput([fixture]);
		const binary = buildNativeBinary({
			fixture,
			compiled,
			name: `data-view-constructor-read-${compiled}`,
			outDir,
		});
		outputs = [runToStdout(binary), runToStdout(binary, { env: STRESS_ENV })];
	}, 600_000);

	it.each([
		["reads both byte orders for Int8", "Int8"],
		["reads both byte orders for Uint8", "Uint8"],
		["reads both byte orders for Int16", "Int16"],
		["reads both byte orders for Uint16", "Uint16"],
		["reads both byte orders for Int32", "Int32"],
		["reads both byte orders for Uint32", "Uint32"],
		["reads both byte orders for Float32", "Float32"],
		["reads both byte orders for Float64", "Float64"],
		[
			"checks detachment after coercing the read offset once",
			"detached-during-read",
			"coercions",
		],
		["rejects a negative read offset", "negative-offset"],
		["rejects a scalar crossing the end of the buffer", "out-of-range"],
		[
			"rejects a detached buffer before evaluating the offset",
			"detached-at-construction",
			"offset-evaluated",
		],
		["rejects a non-buffer constructor argument", "invalid-buffer"],
		["reads an attached resizable buffer", "resizable"],
		["has no length while its buffer is too short", "length-out-of-bounds"],
		["has no offset while its buffer is too short", "offset-out-of-bounds"],
		["has both again once its buffer grows", "back-in-bounds"],
		["loads the getter before evaluating arguments", "lookup-before-argument"],
		["calls a patched getter with the constructed receiver", "patched-method"],
	])("%s", (_description, ...labels) => {
		const select = (output: string) =>
			output.split("\n").filter((line) => labels.includes(line.split(" ")[0]!));
		const reference = select(expected);
		expect(reference).toHaveLength(labels.length);
		for (const output of outputs) expect(select(output)).toEqual(reference);
	});
});

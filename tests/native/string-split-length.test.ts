import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import { buildNativeBinary, runToStdout } from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/string-split-length.js";
const protocolFixture = "tests/local/string-split-length-protocol.js";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-split-length-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("literal split length", () => {
	let binary: string;
	let protocolBinary: string;
	beforeAll(() => {
		binary = buildNativeBinary({
			fixture,
			outDir,
			name: "split-length",
			compiled: true,
			config: resolveBuildConfig({}),
		});
		protocolBinary = buildNativeBinary({
			fixture: protocolFixture,
			outDir,
			name: "split-length-protocol",
			compiled: true,
		});
	});

	it.each([
		["counts empty and trailing fields", "fields"],
		["counts non-overlapping separators", "non-overlapping"],
		["calls an overridden split method", "overridden-method"],
	])("%s", (_description, scenario) => {
		const env = { ...process.env, MAL_TEST_SPLIT_LENGTH: scenario };
		expect(runToStdout(binary, { env })).toBe(nodeReferenceOutput([fixture], { env }));
	});

	it.each([
		[
			"looks up String.prototype Symbol.split only for the boxed separator",
			"string-prototype",
		],
		[
			"looks up Object.prototype Symbol.split only for the boxed separator",
			"object-prototype",
		],
	])("%s", (_description, scenario) => {
		const env = { ...process.env, MAL_TEST_SPLIT_LENGTH: scenario };
		expect(runToStdout(protocolBinary, { env })).toBe(
			nodeReferenceOutput([protocolFixture], { env }),
		);
	});
});

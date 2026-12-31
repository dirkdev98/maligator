import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/split-records.js";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-split-records-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("objects that a call passes or returns as their fields", () => {
	let expected: string;
	let compiled: string;
	let interpreted: string;

	beforeAll(() => {
		expected = nodeReferenceOutput([fixture]);
		({ compiled, interpreted } = buildBackendPairFromOneProgramImage({
			fixture,
			name: "split-records",
			production: true,
			config: resolveBuildConfig({}),
			outDir,
		}));
	}, 600_000);

	it("matches Node on both backends, also where the program sees the objects", () => {
		expect(runToStdout(compiled)).toBe(expected);
		expect(runToStdout(interpreted)).toBe(expected);
	});

	it("matches Node under collection stress", () => {
		expect(runToStdout(compiled, { env: STRESS_ENV, timeoutMs: 60_000 })).toBe(expected);
	});
});

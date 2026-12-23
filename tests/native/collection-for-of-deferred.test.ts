import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	assertResultPass,
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-collection-for-of-deferred-"));

describe("Set and Map for-of", () => {
	afterAll(() => rmSync(outDir, { recursive: true, force: true }));
	let compiled: string;
	let interpreted: string;
	let expected: string;
	beforeAll(() => {
		const fixture = "tests/local/collection-for-of-deferred.js";
		expected = nodeReferenceOutput([fixture]);
		assertResultPass(expected);
		({ compiled, interpreted } = buildBackendPairFromOneProgramImage({
			fixture,
			name: "collection-for-of-deferred",
			outDir,
		}));
	}, 600_000);

	it("preserves iteration and close order in compiled code", () => {
		expect(runToStdout(compiled)).toBe(expected);
	});

	it("preserves semantics under compiled GC stress", () => {
		expect(runToStdout(compiled, { env: STRESS_ENV })).toBe(expected);
	});

	it("preserves interpreted semantics", () => {
		expect(runToStdout(interpreted)).toBe(expected);
	});
});

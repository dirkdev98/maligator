import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, it } from "vitest";
import {
	assertExactLines,
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/native-for-in-own-keys.js";
const expected = nodeReferenceOutput([fixture]).trimEnd().split("\n");
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-for-in-own-keys-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("native for-in over silent prototype chains", () => {
	let compiled: string;
	let interpreted: string;

	beforeAll(() => {
		({ compiled, interpreted } = buildBackendPairFromOneProgramImage({
			fixture,
			name: "native-for-in-own-keys",
			outDir,
		}));
	}, 600_000);

	it("enumerates own keys and observes deletion, accessors and prototype changes", () => {
		assertExactLines(runToStdout(compiled), expected);
	});

	it("observes prototype changes between enumerations under collection stress", () => {
		assertExactLines(runToStdout(compiled, { env: STRESS_ENV }), expected);
	});

	it("matches the interpreted semantics", () => {
		assertExactLines(runToStdout(interpreted), expected);
	});
});

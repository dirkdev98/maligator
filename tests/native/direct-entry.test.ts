import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/direct-entry.mjs";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-direct-entry-"));
let expected: string;
let compiled: string;
let interpreted: string;

beforeAll(() => {
	expected = nodeReferenceOutput([fixture]);
	({ compiled, interpreted } = buildBackendPairFromOneProgramImage({
		fixture,
		name: "direct-entry",
		outDir,
	}));
}, 600_000);

afterAll(() => rmSync(outDir, { recursive: true, force: true }));

test("known calls and checked calls bind the same arguments and receiver", () => {
	expect(runToStdout(compiled)).toBe(expected);
	expect(runToStdout(interpreted)).toBe(expected);
});

test("receivers and positional arguments survive collection during a reentrant getter", () => {
	expect(runToStdout(compiled, { env: STRESS_ENV })).toBe(expected);
});

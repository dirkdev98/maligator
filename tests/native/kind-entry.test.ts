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

const fixture = "tests/local/kind-entry.mjs";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-kind-entry-"));
let expected: string;
let compiled: string;
let interpreted: string;

beforeAll(() => {
	expected = nodeReferenceOutput([fixture]);
	({ compiled, interpreted } = buildBackendPairFromOneProgramImage({
		fixture,
		name: "kind-entry",
		outDir,
	}));
}, 600_000);

afterAll(() => rmSync(outDir, { recursive: true, force: true }));

test("kind versions preserve numeric edge cases and observable coercion across calls", () => {
	expect(runToStdout(compiled)).toBe(expected);
	expect(runToStdout(interpreted)).toBe(expected);
});

test("conditional call entries preserve live values through collecting comparisons", () => {
	expect(runToStdout(compiled, { env: STRESS_ENV })).toBe(expected);
});

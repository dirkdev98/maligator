import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/record-escape-sites.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-record-escape-sites-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

let expected: string;
let compiled: string;
let interpreted: string;

beforeAll(() => {
	expected = nodeReferenceOutput([fixture]);
	({ compiled, interpreted } = buildBackendPairFromOneProgramImage({
		fixture,
		name: "record-escape-sites",
		production: true,
		// A `then` getter on `Object.prototype` observes the awaited record.
		config: resolveBuildConfig({ engine: { primordials: "mutable" } }),
		outDir,
	}));
}, 600_000);

it("returns and awaits records with the fields they hold at that point", () => {
	expect(runToStdout(compiled)).toBe(expected);
	expect(runToStdout(interpreted)).toBe(expected);
});

it("keeps the fields of a record created at its await alive under collection stress", () => {
	expect(runToStdout(compiled, { env: STRESS_ENV, timeoutMs: 60_000 })).toBe(expected);
});

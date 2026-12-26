import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
} from "../../src/test-harness.ts";
import { cacheNodeReference } from "../helpers/node-reference-cache.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const FIXTURE = "tests/local/node-sqlite-extensions.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-node-sqlite-extensions-"));
let binaries: { compiled: string; interpreted: string };
beforeAll(() => {
	binaries = buildBackendPairFromOneProgramImage({
		fixture: FIXTURE,
		name: "node-sqlite-extensions",
		mainFile: HOST_MAIN,
		outDir,
	});
});
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
const run = (backend: "compiled" | "interpreted", scenario: string) =>
	runToStdout(binaries[backend], { env: { NODE_SQLITE_CASE: scenario } });
const nodeOutput = cacheNodeReference((scenario: string) =>
	nodeReferenceOutput([FIXTURE], { env: { ...process.env, NODE_SQLITE_CASE: scenario } }),
);

describe.each(["compiled", "interpreted"] as const)(
	"node:sqlite extensions in %s code",
	(backend) => {
		it.each([
			["compile-options", "enables the same extensions as Node's SQLite"],
			["fts5", "searches FTS5 with diacritics removed, bm25, highlight and snippet"],
			["fts3", "searches FTS4 with parenthesized boolean queries and offsets"],
			["rtree", "queries R*Tree ranges and Geopoly areas"],
			["math", "evaluates math, percentile and dbstat functions"],
		])("%s: %s", (scenario) => {
			expect(run(backend, scenario)).toBe(nodeOutput(scenario));
		});
	},
);

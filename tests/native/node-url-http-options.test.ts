import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { beforeAll, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";

type FixtureResult = { httpOptions: unknown; formatted: unknown };

let expected: FixtureResult;
const results: Array<FixtureResult> = [];

beforeAll(() => {
	const directory = mkdtempSync(path.join(tmpdir(), "mal-url-http-options-"));
	const fixture = "tests/local/node-url-http-options.mjs";
	try {
		expected = JSON.parse(
			execFileSync(process.execPath, [fixture], { encoding: "utf8" }),
		) as FixtureResult;
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "node-url-http-options",
			outDir: directory,
			mainFile: HOST_MAIN,
		});
		for (const binary of [pair.compiled, pair.interpreted]) {
			for (const env of [{}, STRESS_ENV]) {
				results.push(JSON.parse(runToStdout(binary, { env })) as FixtureResult);
			}
		}
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

it("converts URL fields and enumerable extensions with Node's getter and coercion order", () => {
	for (const result of results) expect(result.httpOptions).toEqual(expected.httpOptions);
});

it("formats legacy queries, host fields and WHATWG URL options like Node", () => {
	for (const result of results) expect(result.formatted).toEqual(expected.formatted);
});

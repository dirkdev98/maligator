import { mkdtempSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import { buildNativeBinary, runToStdout, STRESS_ENV } from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/commonjs-export-methods/main.cjs";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-commonjs-export-methods-"));

// A closed program, as production builds compile it.
describe("methods of required CommonJS modules", () => {
	let expected: string;
	let compiled: string;
	let interpreted: string;

	beforeAll(() => {
		expected = nodeReferenceOutput([fixture]);
		const config = resolveBuildConfig({});
		compiled = buildNativeBinary({
			fixture: path.resolve(fixture),
			name: "commonjs-export-methods",
			config,
			outDir,
		});
		interpreted = buildNativeBinary({
			fixture: path.resolve(fixture),
			name: "commonjs-export-methods-interpreted",
			config,
			outDir,
			compiled: false,
		});
	}, 600_000);

	it("dispatches replaced methods and objects like Node in both backends", () => {
		expect(runToStdout(compiled)).toBe(expected);
		expect(runToStdout(interpreted)).toBe(expected);
	});

	it("keeps that dispatch under GC stress", () => {
		expect(runToStdout(compiled, { env: STRESS_ENV })).toBe(expected);
	});
});

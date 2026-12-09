import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	LITERAL_ONLY_SOURCE_HOST_MODULES,
	supportedNodeBuiltinNames,
} from "../../src/compiler/frontend/host-modules.ts";
import {
	assertResultPass,
	buildNativeBinary,
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-node-module-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

interface BuiltinResults {
	names: Array<string>;
	unloadable: Array<string>;
	prefixOnly: boolean;
	identity: boolean;
	valid: boolean;
	frozen: boolean;
	mutation: string;
	invalid: Array<boolean>;
	coerced: boolean;
	unsupported: Array<boolean>;
}

describe("node:module", () => {
	let bin: string;
	beforeAll(() => {
		bin = buildNativeBinary({
			fixture: "tests/local/node-module.cjs",
			name: "node-module",
			outDir,
		});
	});

	it("provides the AOT-aware createRequire shape", () => {
		assertResultPass(runToStdout(bin));
	});
});

describe("node:module builtin registry", () => {
	it("lists supported imports with Node's prefix, validation, and frozen-array behavior", () => {
		const fixture = "tests/local/node-builtin-modules.mjs";
		const oracle = JSON.parse(
			execFileSync(process.execPath, [fixture], { encoding: "utf8" }),
		) as BuiltinResults;
		const names = supportedNodeBuiltinNames();
		expect(names).toEqual(oracle.names.filter((name: string) => names.includes(name)));
		// The fixture names no built-in literally, so its computed requires miss these.
		const literalOnly = names.filter((name) =>
			LITERAL_ONLY_SOURCE_HOST_MODULES.has(
				name.startsWith("node:") ? name : `node:${name}`,
			),
		);
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "node-builtin-modules",
			mainFile: HOST_MAIN,
			outDir,
		});
		for (const binary of [pair.compiled, pair.interpreted]) {
			for (const env of [{}, STRESS_ENV]) {
				const actual = JSON.parse(runToStdout(binary, { env })) as BuiltinResults;
				expect(actual).toEqual({
					...oracle,
					names,
					unloadable: literalOnly,
					unsupported: [false, false, false, false],
				});
			}
		}
	});

	it("loads a source built-in the program names through its bare spelling", () => {
		const fixture = "tests/local/node-builtin-bare-source.mjs";
		const expected = execFileSync(process.execPath, [fixture], { encoding: "utf8" });
		const binary = buildNativeBinary({
			fixture,
			name: "node-builtin-bare-source",
			outDir,
		});
		expect(runToStdout(binary)).toBe(expected);
	});
});

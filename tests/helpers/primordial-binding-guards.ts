import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import type { ResolvedBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import type { BackendPairResult } from "../../src/test-harness.ts";

export const guardFixture = "tests/local/primordial-binding-guards.mjs";

/** Writers that store through [[Set]], with the baselines that leave every binding intact. */
export const setWriterCases = [
	"intact",
	"same-value",
	"assign-namespace",
	"assign-method",
	"assign-function",
	"assign-construct",
	"reflect-set",
	"object-assign",
	"object-keys",
	"mid-loop",
	"mid-loop-method",
] as const;

/** Writers that define or delete the binding instead of setting it. */
export const defineDeleteWriterCases = [
	"define-namespace",
	"define-accessor",
	"delete-namespace",
	"delete-method",
	"reflect-define",
] as const;

export function expectedGuardOutput(file: string, mode: string): string {
	return execFileSync(process.execPath, [file], {
		encoding: "utf8",
		env: { ...process.env, PRIMORDIAL_BINDING_CASE: mode },
	});
}

export function expectGuardNodeParity(
	pair: BackendPairResult,
	file: string,
	mode: string,
): void {
	const expected = expectedGuardOutput(file, mode);
	for (const binary of [pair.compiled, pair.interpreted]) {
		const env = { PRIMORDIAL_BINDING_CASE: mode };
		expect(runToStdout(binary, { env })).toBe(expected);
		expect(runToStdout(binary, { env: { ...env, ...STRESS_ENV } })).toBe(expected);
	}
}

export function buildGuardPair(
	outDir: string,
	name: string,
	file: string,
	config: ResolvedBuildConfig,
	perf = false,
): BackendPairResult {
	return buildBackendPairFromOneProgramImage({
		fixture: file,
		name,
		outDir,
		config,
		...(perf ? { environment: { ...process.env, MAL_PERF_STATS: "1" } } : {}),
	});
}

/**
 * Each realm setting compiles its own writer program and runs the cases on both
 * backends with and without GC stress. A test file runs its cases one after another,
 * so the settings, and the realm-free writer kinds, live in separate test files that
 * the sanitizer lane can run in parallel.
 */
export function describeCompiledGuardWriters(
	realms: boolean,
	cases: ReadonlyArray<string> = [...setWriterCases, ...defineDeleteWriterCases],
): void {
	describe(`global primordial calls rebound by compiled code with realms=${realms}`, () => {
		const outDir = mkdtempSync(
			path.join(os.tmpdir(), "mal-primordial-binding-guard-writers-"),
		);
		afterAll(() => rmSync(outDir, { recursive: true, force: true }));
		let pair: BackendPairResult;
		beforeAll(() => {
			pair = buildGuardPair(
				outDir,
				"guards-writers",
				guardFixture,
				resolveBuildConfig({ engine: { primordials: "mutable", realms } }),
			);
		});
		for (const mode of cases)
			it(`observes the ${mode} case like Node`, () =>
				expectGuardNodeParity(pair, guardFixture, mode));
	});
}

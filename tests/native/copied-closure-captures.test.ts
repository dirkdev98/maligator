import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/copied-closure-captures.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-copied-closure-captures-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
const commonjsFixture = join(outDir, "copied-closure-captures.cjs");
writeFileSync(commonjsFixture, readFileSync(fixture, "utf8"));
const references = new Map<string, string>();

describe.each(["conservative", "precise"] as const)(
	"%s capture roots",
	(nativeStackRoots) => {
		describe.each([fixture, commonjsFixture])("capture fixture %s", (fixture) => {
			let pair: ReturnType<typeof buildBackendPairFromOneProgramImage>;
			beforeAll(() => {
				pair = buildBackendPairFromOneProgramImage({
					fixture,
					outDir,
					name: `copied-closure-captures-${nativeStackRoots}`,
					nativeStackRoots,
					config: resolveBuildConfig({}),
				});
			});

			it.each([
				{
					scenario: "retained",
					behavior: "retains distinct scalar and heap captures after their owners return",
				},
				{
					scenario: "mutable",
					behavior: "shares writes between closures that retain a mutable binding",
				},
				{
					scenario: "mixed",
					behavior: "preserves copied readers when another path materializes their owner",
				},
				{
					scenario: "uninitialized",
					behavior: "preserves temporal dead zones before captured initialization",
				},
				{
					scenario: "replaced methods",
					behavior: "reads the state of the function that a method is by then",
				},
				{
					scenario: "private names",
					behavior: "keeps the private names of two evaluations of a class apart",
				},
				{
					scenario: "suspended",
					behavior: "reads again what others wrote while the caller waited",
				},
				{
					scenario: "initialized late",
					behavior: "keeps the error of a copied call before its function has a value",
				},
			] as const)("$behavior", ({ scenario }) => {
				const env = { COPIED_CAPTURE_CASE: scenario };
				const key = JSON.stringify([fixture, scenario]);
				const expected =
					references.get(key) ??
					nodeReferenceOutput([fixture], {
						env: { ...process.env, ...env },
					});
				references.set(key, expected);
				for (const binary of [pair.compiled, pair.interpreted]) {
					expect(runToStdout(binary, { env })).toBe(expected);
					expect(runToStdout(binary, { env: { ...env, ...STRESS_ENV } })).toBe(expected);
				}
			});
		});
	},
);

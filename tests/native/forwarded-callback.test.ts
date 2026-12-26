import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	buildNativeBinaryResult,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { cacheNodeReference } from "../helpers/node-reference-cache.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/forwarded-callback.js";
const referenceOutput = cacheNodeReference((kind: string) => {
	const env = { FORWARDED_CALLBACK_KIND: kind, MAL_HOST_GC: "1" };
	return nodeReferenceOutput(
		[
			"--expose-gc",
			"-e",
			`require("node:vm").runInThisContext(require("node:fs").readFileSync(${JSON.stringify(fixture)}, "utf8"), { filename: ${JSON.stringify(fixture)} });`,
		],
		{ env: { ...process.env, ...env } },
	);
});

const outDir = mkdtempSync(join(tmpdir(), "mal-forwarded-callback-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("forwarded callbacks", () => {
	it.each(["mutable", "locked"] as const)(
		"preserves boxed invocation with %s primordials",
		(primordials) => {
			const pair = buildBackendPairFromOneProgramImage({
				fixture,
				entryGoal: "script",
				entryStrict: false,
				name: `forwarded-callback-${primordials}`,
				outDir,
				mainFile: HOST_MAIN,
				config: resolveBuildConfig({
					engine: { primordials, eval: false, realms: true },
				}),
			});
			for (const kind of ["array", "typed", "map", "set", "reentry", "fallbacks"]) {
				const env = { FORWARDED_CALLBACK_KIND: kind, MAL_HOST_GC: "1" };
				const expected = referenceOutput(kind);
				expect(runToStdout(pair.compiled, { env, timeoutMs: 60000 })).toBe(expected);
				for (const binary of [pair.compiled, pair.interpreted]) {
					expect(
						runToStdout(binary, { env: { ...env, ...STRESS_ENV }, timeoutMs: 60000 }),
					).toBe(expected);
				}
			}
		},
		600000,
	);
	it("calls foreign callbacks and borrowed methods in their own realms", () => {
		const realmFixture = "tests/local/forwarded-callback-realms.js";
		const expected = nodeReferenceOutput([
			"--expose-gc",
			"-e",
			`globalThis.$262={createRealm(){return {global:require("node:vm").runInNewContext("globalThis")};}};require(${JSON.stringify(join(process.cwd(), realmFixture))});`,
		]);
		for (const compiled of [true, false]) {
			const built = buildNativeBinaryResult({
				fixture: realmFixture,
				name: `forwarded-realms-${compiled}`,
				compiled,
				mainFile: "runtime/test262_main.c",
				outDir,
				config: resolveBuildConfig({
					engine: { primordials: "mutable", realms: true, eval: true },
				}),
			});
			expect(
				runToStdout(built.binaryPath, {
					env: { MAL_TEST262: "1", MAL_HOST_GC: "1", ...STRESS_ENV },
					timeoutMs: 60000,
				}),
			).toBe(expected);
		}
	}, 600000);
});

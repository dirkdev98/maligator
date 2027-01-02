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
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/sort-callback-continuation.js";
const outDir = mkdtempSync(join(tmpdir(), "mal-sort-continuation-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("sort callbacks over String, BigInt and mixed elements", () => {
	it.each(["mutable", "locked"] as const)(
		"retains exact boxed invocations and coercion under %s primordials",
		(primordials) => {
			const pair = buildBackendPairFromOneProgramImage({
				fixture,
				name: `sort-continuation-${primordials}`,
				outDir,
				mainFile: HOST_MAIN,
				nativeStackRoots: "precise",
				config: resolveBuildConfig({
					engine: { primordials, eval: false, realms: false },
				}),
			});
			for (const kind of ["array", "typed", "mixed"]) {
				const env = { SORT_CALLBACK_KIND: kind, MAL_HOST_GC: "1" };
				const expected = nodeReferenceOutput([fixture], {
					env: { ...process.env, ...env },
				});
				for (const binary of [pair.compiled, pair.interpreted])
					for (const stress of [{}, STRESS_ENV])
						expect(
							runToStdout(binary, { env: { ...env, ...stress }, timeoutMs: 60_000 }),
						).toBe(expected);
			}
		},
		600_000,
	);

	it("preserves foreign builtin result realms and local comparator exceptions", () => {
		const realmFixture = "tests/local/sort-callback-realms.js";
		const expected = nodeReferenceOutput([
			"-e",
			`globalThis.$262={createRealm(){return {global:require("node:vm").runInNewContext("globalThis")};}};require(${JSON.stringify(join(process.cwd(), realmFixture))});`,
		]);
		for (const compiled of [true, false]) {
			const built = buildNativeBinaryResult({
				fixture: realmFixture,
				name: `sort-callback-realms-${compiled}`,
				compiled,
				mainFile: "runtime/test262_main.c",
				outDir,
				config: resolveBuildConfig({ engine: { primordials: "mutable", realms: true } }),
			});
			for (const stress of [{}, STRESS_ENV])
				expect(
					runToStdout(built.binaryPath, {
						env: { MAL_TEST262: "1", MAL_HOST_GC: "1", ...stress },
						timeoutMs: 60_000,
					}),
				).toBe(expected);
		}
	}, 600_000);
});

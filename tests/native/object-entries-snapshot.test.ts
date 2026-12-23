import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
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

const fixture = "tests/local/object-entries-snapshot.js";
const outDir = mkdtempSync(join(tmpdir(), "mal-object-entries-snapshot-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("Object.entries snapshots", () => {
	it("uses the captured builtin realm for both the outer Array and each pair", () => {
		const realmFixture = "tests/local/object-entries-snapshot-realms.js";
		const expected = nodeReferenceOutput([
			"-e",
			`globalThis.$262={createRealm(){return {global:require("node:vm").runInNewContext("globalThis")};}};require(${JSON.stringify(resolve(realmFixture))});`,
		]);
		for (const compiled of [true, false]) {
			const built = buildNativeBinaryResult({
				fixture: realmFixture,
				name: `object-entries-realms-${compiled}`,
				compiled,
				outDir,
				mainFile: "runtime/test262_main.c",
				config: resolveBuildConfig({ engine: { primordials: "mutable", realms: true } }),
			});
			for (const stress of [{}, STRESS_ENV])
				expect(
					runToStdout(built.binaryPath, {
						env: { MAL_TEST262: "1", MAL_HOST_GC: "1", ...stress },
					}),
				).toBe(expected);
		}
	}, 600000);

	it.each(["mutable", "locked"] as const)(
		"preserves eager data and cached pair/outer identity under %s primordials",
		(primordials) => {
			const pair = buildBackendPairFromOneProgramImage({
				fixture,
				name: `object-entries-${primordials}`,
				outDir,
				mainFile: HOST_MAIN,
				config: resolveBuildConfig({
					engine: { primordials, eval: false, realms: false },
				}),
			});
			for (const mode of ["immediate", "count", "index", "materialize", "semantics"]) {
				const env = {
					MAL_PRIMORDIALS: primordials,
					ENTRIES_CASE: mode,
					MAL_HOST_GC: "1",
				};
				const expected = nodeReferenceOutput(["--expose-gc", fixture], {
					env: { ...process.env, ...env },
				});
				for (const binary of [pair.compiled, pair.interpreted])
					for (const stress of [{}, STRESS_ENV])
						expect(
							runToStdout(binary, { env: { ...env, ...stress }, timeoutMs: 60000 }),
						).toBe(expected);
			}
		},
		600000,
	);
});

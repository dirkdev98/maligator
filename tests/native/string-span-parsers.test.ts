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
const fixture = "tests/local/string-span-parsers.js";
const outDir = mkdtempSync(join(tmpdir(), "mal-span-parsers-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
describe("numeric parsers over substrings", () => {
	it("preserves foreign parser realms and captured callees across coercion", () => {
		const fixture = "tests/local/string-span-parsers-realms.js";
		const expected = nodeReferenceOutput([
			"--expose-gc",
			"-e",
			`globalThis.$262={createRealm(){return {global:require("node:vm").runInNewContext("globalThis")}}};require(${JSON.stringify(resolve(fixture))});`,
		]);
		for (const compiled of [true, false]) {
			const built = buildNativeBinaryResult({
				fixture,
				name: `span-parser-realms-${compiled}`,
				compiled,
				outDir,
				mainFile: "runtime/test262_main.c",
				config: resolveBuildConfig({
					engine: { primordials: "mutable", eval: false, realms: true },
				}),
			});
			for (const stress of [{}, STRESS_ENV])
				expect(
					runToStdout(built.binaryPath, {
						env: { MAL_TEST262: "1", MAL_HOST_GC: "1", ...stress },
						timeoutMs: 60000,
					}),
				).toBe(expected);
		}
	}, 600000);

	it.each(["mutable", "locked"] as const)(
		"preserves parsing, coercion order, fallback and GC under %s primordials",
		(primordials) => {
			const env = { MAL_HOST_GC: "1", MAL_SPAN_MUTABLE: primordials };
			const expected = nodeReferenceOutput(["--expose-gc", fixture], {
				env: { ...process.env, ...env },
			});
			const pair = buildBackendPairFromOneProgramImage({
				fixture,
				name: `span-parsers-${primordials}`,
				outDir,
				mainFile: HOST_MAIN,
				config: resolveBuildConfig({
					engine: { primordials, eval: false, realms: false },
				}),
			});
			for (const binary of [pair.compiled, pair.interpreted])
				for (const stress of [{}, STRESS_ENV])
					expect(
						runToStdout(binary, { env: { ...env, ...stress }, timeoutMs: 60000 }),
					).toBe(expected);
		},
		600000,
	);
});

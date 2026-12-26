import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	buildNativeBinaryResult,
	runToStdout,
	HOST_MAIN,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import {
	createNodeReferenceCache,
	nodeReferenceOutput,
} from "../helpers/node-reference.ts";

const nodeReference = createNodeReferenceCache();
const fixture = "tests/local/string-span-locale-case.js";
const outDir = mkdtempSync(join(tmpdir(), "mal-span-locale-case-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
describe("Locale-sensitive case conversion of substrings", () => {
	it.each(["mutable", "locked"] as const)(
		"preserves bounded Unicode context, locale observation and ignored arguments under %s primordials",
		(primordials) => {
			const pair = buildBackendPairFromOneProgramImage({
				fixture,
				name: `span-locale-case-${primordials}`,
				outDir,
				mainFile: HOST_MAIN,
				config: resolveBuildConfig({
					engine: { primordials, eval: false, realms: false, intl: { enabled: true } },
				}),
			});
			for (const mode of [
				"range",
				"split",
				"regexp",
				"nested",
				"fallback",
				"locale-list",
			]) {
				const env = {
					SPAN_LOCALE_CASE_MODE: mode,
					SPAN_LOCALE_CASE_PRIMORDIALS: primordials,
					MAL_HOST_GC: "1",
				};
				// Node 26 skips later locale-list entries; ECMA-402 requires full canonicalization.
				const expected =
					mode === "locale-list"
						? '["locale lists PASS"]\n'
						: nodeReference(mode === "fallback" ? `${mode}:${primordials}` : mode, () =>
								nodeReferenceOutput(["--expose-gc", fixture], {
									timeout: 10000,
									env: { ...process.env, ...env },
								}),
							);
				for (const [backend, target] of [
					["compiled", pair.compiled],
					["interpreted", pair.interpreted],
				] as const) {
					const context = `${primordials} ${mode} ${backend}`;
					expect(
						runToStdout(target, { env: { ...env, ...STRESS_ENV }, timeoutMs: 60000 }),
						context,
					).toBe(expected);
				}
			}
		},
		600000,
	);
	it("preserves foreign locale-case methods, error realms and captured callees", () => {
		const fixture = "tests/local/string-span-locale-case-realms.js";
		const expected = nodeReferenceOutput(
			[
				"--expose-gc",
				"-e",
				`globalThis.$262={createRealm(){return {global:require("node:vm").runInNewContext("globalThis")}}};require("node:vm").runInThisContext(require("node:fs").readFileSync(${JSON.stringify(fixture)},"utf8"));`,
			],
			{ timeout: 10000 },
		);
		for (const compiled of [true, false]) {
			const built = buildNativeBinaryResult({
				fixture,
				name: `span-locale-case-realms-${compiled}`,
				compiled,
				outDir,
				mainFile: "runtime/test262_main.c",
				config: resolveBuildConfig({
					engine: {
						primordials: "mutable",
						eval: false,
						realms: true,
						intl: { enabled: true },
					},
				}),
			});
			expect(
				runToStdout(built.binaryPath, {
					env: { ...STRESS_ENV, MAL_TEST262: "1", MAL_HOST_GC: "1" },
					timeoutMs: 60000,
				}),
				`foreign locale case compiled=${compiled}`,
			).toBe(expected);
		}
	}, 600000);
});

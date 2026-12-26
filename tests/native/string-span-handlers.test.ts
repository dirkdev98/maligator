import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import {
	createNodeReferenceCache,
	nodeReferenceOutput,
} from "../helpers/node-reference.ts";

const nodeReference = createNodeReferenceCache();
const fixture = "tests/local/string-span-handlers.js";
const outDir = mkdtempSync(join(tmpdir(), "mal-span-handlers-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
describe("substrings beside unrelated exception handlers", () => {
	it.each(["mutable", "locked"] as const)(
		"preserves lifetimes, captures and repeated observations under %s primordials",
		(primordials) => {
			const pair = buildBackendPairFromOneProgramImage({
				fixture,
				entryGoal: "script",
				entryStrict: false,
				name: `span-handlers-${primordials}`,
				outDir,
				mainFile: HOST_MAIN,
				config: resolveBuildConfig({
					engine: { primordials, eval: false, realms: false },
				}),
			});
			for (const kind of [
				"split",
				"regexp",
				"range",
				"catch",
				"disjoint",
				"fallback",
				"protected",
			]) {
				const env = { SPAN_HANDLER_KIND: kind };
				const expected = nodeReference(kind, () =>
					nodeReferenceOutput(["--expose-gc", fixture], {
						timeout: 10000,
						env: { ...process.env, ...env },
					}),
				);
				for (const [backend, target] of [
					["compiled", pair.compiled],
					["interpreted", pair.interpreted],
				] as const) {
					expect(
						runToStdout(target, {
							env: { ...env, ...STRESS_ENV, MAL_HOST_GC: "1" },
							timeoutMs: 60000,
						}),
						`${primordials} ${kind} ${backend}`,
					).toBe(expected);
				}
			}
		},
		600000,
	);
});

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
const fixture = "tests/local/string-span-dynamic-equality.js";
const outDir = mkdtempSync(join(tmpdir(), "mal-span-equal-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
describe("strict equality of substrings with dynamic inputs", () => {
	it.each(["mutable", "locked"] as const)(
		"preserves values, aliases, escapes and non-coercing comparison under %s primordials",
		(primordials) => {
			const pair = buildBackendPairFromOneProgramImage({
				fixture,
				name: `span-equal-${primordials}`,
				outDir,
				mainFile: HOST_MAIN,
				config: resolveBuildConfig({
					engine: { primordials, eval: false, realms: false },
				}),
			});
			for (const mode of ["values", "fallback"]) {
				const context = `${primordials} ${mode}`;
				const env = { MAL_HOST_GC: "1", SPAN_EQUAL_KIND: mode };
				const expected = nodeReference(mode, () =>
					nodeReferenceOutput(["--expose-gc", fixture], {
						timeout: 10_000,
						env: { ...process.env, ...env },
					}),
				);
				for (const [backend, binary] of [
					["compiled", pair.compiled],
					["interpreted", pair.interpreted],
				] as const)
					expect(
						runToStdout(binary, { env: { ...env, ...STRESS_ENV }, timeoutMs: 60000 }),
						`${context} ${backend} GC stress`,
					).toBe(expected);
				expect(
					runToStdout(pair.compiled, { env, timeoutMs: 60000 }),
					`${context} compiled`,
				).toBe(expected);
			}
		},
		600000,
	);
});

import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";
const fixture = "tests/local/string-span-primitive-positions.js";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-span-primitives-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
describe("primitive positions in substrings", () => {
	it.each(["mutable", "locked"] as const)(
		"preserves primitive conversion, fallback order, UTF16 and GC under %s primordials",
		(primordials) => {
			const env = { MAL_HOST_GC: "1", MAL_SPAN_MUTABLE: primordials };
			const expected = nodeReferenceOutput([fixture], {
				env: { ...process.env, ...env },
			});
			const pair = buildBackendPairFromOneProgramImage({
				fixture,
				name: `span-primitives-${primordials}`,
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

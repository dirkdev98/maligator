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

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-array-initialization-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("fresh Array initialization", () => {
	it.each(
		(["mutable", "locked"] as const).flatMap((primordials) =>
			["region", "handlers"].map((kind) => ({
				primordials,
				kind,
				fixture: `tests/local/array-initialization-${kind}.js`,
			})),
		),
	)(
		"preserves prepared values, roots, and effects in $kind under $primordials primordials",
		({ primordials, kind, fixture }) => {
			const expected = nodeReferenceOutput([fixture], {
				env: { ...process.env, MAL_ARRAY_MUTABLE: primordials },
			});
			const pair = buildBackendPairFromOneProgramImage({
				fixture,
				name: `array-initialization-${kind}-${primordials}`,
				outDir,
				mainFile: HOST_MAIN,
				config: resolveBuildConfig({
					engine: { primordials, eval: false, realms: false },
				}),
			});
			for (const binary of [pair.compiled, pair.interpreted])
				for (const stress of [{}, STRESS_ENV])
					expect(
						runToStdout(binary, {
							env: { MAL_HOST_GC: "1", MAL_ARRAY_MUTABLE: primordials, ...stress },
							timeoutMs: 60_000,
						}),
					).toBe(expected);
		},
		600_000,
	);
});

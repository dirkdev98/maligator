import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildNativeBinary,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import {
	createNodeReferenceCache,
	nodeReferenceOutput,
} from "../helpers/node-reference.ts";

const nodeReference = createNodeReferenceCache();

it.each(["mutable", "locked"] as const)(
	"preserves surviving virtual values, helper entries and collecting fallbacks under %s primordials",
	(primordials) => {
		const directory = mkdtempSync(join(tmpdir(), "mal-surviving-span-"));
		try {
			const fixture = resolve("tests/local/surviving-span-flow.mjs");
			const expected = nodeReference(fixture, () =>
				nodeReferenceOutput(["--expose-gc", fixture]),
			);
			const config = resolveBuildConfig({
				engine: {
					primordials,
					eval: false,
					realms: false,
					temporal: false,
					intl: { enabled: false },
				},
			});
			for (const compiled of [true, false]) {
				const binary = buildNativeBinary({
					fixture: fixture,
					name: `surviving-span-${primordials}-${compiled}`,
					outDir: directory,
					config,
					compiled,
					profileEnabled: false,
					nativeStackRoots: "precise",
					mainFile: HOST_MAIN,
				});
				for (const env of [{ MAL_HOST_GC: "1" }, { ...STRESS_ENV, MAL_HOST_GC: "1" }])
					expect(runToStdout(binary, { env, timeoutMs: 120000 })).toBe(expected);
			}
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	},
	300000,
);

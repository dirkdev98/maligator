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

it.each([false, true])(
	"preserves primitive union conversions and collecting fallbacks with profiling %s",
	(profile) => {
		const directory = mkdtempSync(join(tmpdir(), "mal-primitive-unions-"));
		try {
			const fixture = resolve("tests/local/primitive-conversion-unions.mjs");
			const expected = nodeReference(fixture, () =>
				nodeReferenceOutput(["--expose-gc", fixture]),
			);
			const config = resolveBuildConfig({
				engine: {
					primordials: "locked",
					eval: false,
					realms: false,
					temporal: false,
					intl: { enabled: false },
				},
			});
			for (const compiled of [true, false]) {
				const binary = buildNativeBinary({
					fixture: fixture,
					name: `primitive-unions-${compiled}`,
					outDir: directory,
					config,
					compiled,
					profileEnabled: profile,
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

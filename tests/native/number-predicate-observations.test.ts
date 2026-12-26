import { mkdtempSync, readFileSync, rmSync } from "node:fs";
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
const fixture = resolve("tests/local/number-predicate-observations.mjs");
const source = readFileSync(fixture, "utf8");

it.each([
	{ primordials: "locked", profile: false, compiled: true },
	{ primordials: "mutable", profile: false, compiled: true },
	{ primordials: "locked", profile: true, compiled: true },
	{ primordials: "locked", profile: false, compiled: false },
] as const)(
	"preserves Number predicate effects and fallbacks with $primordials, profile=$profile, compiled=$compiled",
	({ primordials, profile, compiled }) => {
		const directory = mkdtempSync(join(tmpdir(), "mal-number-observations-"));
		try {
			const expected = nodeReference(primordials, () =>
				nodeReferenceOutput([
					"--expose-gc",
					"--input-type=module",
					"--eval",
					`${primordials === "locked" ? "Object.preventExtensions(Number.prototype);" : ""}\n${source}`,
				]),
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
			const binary = buildNativeBinary({
				fixture: fixture,
				name: "number-predicate-observations",
				outDir: directory,
				config,
				compiled,
				profileEnabled: profile,
				environment: profile ? { ...process.env, MAL_PERF_STATS: "1" } : process.env,
				nativeStackRoots: "precise",
				mainFile: HOST_MAIN,
			});
			for (const env of [{ MAL_HOST_GC: "1" }, { ...STRESS_ENV, MAL_HOST_GC: "1" }])
				expect(runToStdout(binary, { env, timeoutMs: 120000 })).toBe(expected);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	},
	300000,
);

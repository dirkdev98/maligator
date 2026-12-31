import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixtures = [
	{ name: "builtin alias results", fixture: "tests/local/builtin-alias-results.mjs" },
	{ name: "object normal results", fixture: "tests/local/object-normal-results.mjs" },
	{ name: "builtin result bounds", fixture: "tests/local/builtin-result-bounds.mjs" },
	{
		name: "object predicate results",
		fixture: "tests/local/object-predicate-results.mjs",
	},
	{ name: "membership", fixture: "tests/local/static-property-membership.mjs" },
	{ name: "fixed symbol properties", fixture: "tests/local/fixed-symbol-access.mjs" },
	{ name: "fixed symbols in closures", fixture: "tests/local/fixed-symbol-context.cjs" },
	{
		name: "a captured key of any kind on this",
		fixture: "tests/local/captured-key-on-this.cjs",
	},
	{ name: "a key that repeats", fixture: "tests/local/repeated-key-reads.mjs" },
	{ name: "enumerability", fixture: "tests/local/own-enumerability.mjs" },
	{ name: "joined key bounds", fixture: "tests/local/joined-object-key-bounds.mjs" },
];
it.each(
	fixtures.flatMap((fixture) =>
		(["mutable", "locked"] as const).map((primordials) => ({ ...fixture, primordials })),
	),
)(
	"preserves $name with $primordials primordials",
	(testCase) => {
		const { fixture, name, primordials } = testCase;
		const environment = { MAL_PRIMORDIALS: primordials };
		const expected = nodeReferenceOutput(["--expose-gc", fixture], {
			env: { ...process.env, ...environment },
		});
		const directory = mkdtempSync(join(tmpdir(), "mal-static-membership-"));
		try {
			const pair = buildBackendPairFromOneProgramImage({
				fixture,
				name,
				mainFile: HOST_MAIN,
				outDir: directory,
				config: resolveBuildConfig({
					engine: { primordials, eval: false, realms: false },
				}),
				nativeStackRoots: "precise",
			});
			for (const binary of [pair.compiled, pair.interpreted]) {
				expect(runToStdout(binary, { env: environment })).toBe(expected);
				expect(runToStdout(binary, { env: { ...environment, ...STRESS_ENV } })).toBe(
					expected,
				);
			}
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	},
	600000,
);

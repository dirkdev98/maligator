import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-mutable-primordial-regions-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

/** Builds a fixture with mutable primordials and checks both backends against Node. */
function describeMutablePrimordials(name: string, title: string): void {
	const fixture = `tests/local/${name}.mjs`;
	describe(title, () => {
		let compiled: string;
		let interpreted: string;
		let expected: string;
		beforeAll(() => {
			({ compiled, interpreted } = buildBackendPairFromOneProgramImage({
				fixture,
				name,
				outDir,
				config: resolveBuildConfig({ engine: { primordials: "mutable" } }),
			}));
			expected = nodeReferenceOutput([fixture]);
		});

		for (const mode of ["compiled", "interpreted"] as const) {
			it(`observes every replacement in ${mode} mode`, () => {
				const binary = mode === "compiled" ? compiled : interpreted;
				expect(runToStdout(binary)).toBe(expected);
				expect(runToStdout(binary, { env: STRESS_ENV })).toBe(expected);
			});
		}
	});
}

describeMutablePrimordials(
	"mutable-region-math",
	"numeric loops calling Math through a mutable global",
);

describeMutablePrimordials(
	"mutable-region-typed-kinds",
	"typed array loops over views from mutable global constructors",
);

describeMutablePrimordials(
	"mutable-region-record-columns",
	"record loops over Array.from results through mutable globals",
);

describeMutablePrimordials(
	"mutable-generator-fusion",
	"for-of loops over a private generator with a mutable generator protocol",
);

describeMutablePrimordials(
	"mutable-generator-fusion-throw",
	"a for-of loop over a private generator left by a throw after its body replaced return",
);

describeMutablePrimordials(
	"mutable-call-forms",
	"call, apply, bound and spread call sites with mutable Function and Array prototypes",
);

describeMutablePrimordials(
	"mutable-rest-iteration",
	"for-of loops over a rest parameter with mutable Array iteration prototypes",
);

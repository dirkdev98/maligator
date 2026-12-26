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
import {
	createNodeReferenceCache,
	nodeReferenceOutput,
} from "../helpers/node-reference.ts";

const nodeReference = createNodeReferenceCache();

it.each(
	[false, true].flatMap((profile) =>
		[false, true].map((locked) => [profile, locked] as const),
	),
)(
	"preserves operator completion and coercion order under GC with profiling=%s and locked primordials=%s",
	(profile, locked) => {
		const fixture = locked
			? "tests/local/operator-completion-effects.mjs"
			: "tests/local/mutable-comparison-effects.mjs";
		const directory = mkdtempSync(join(tmpdir(), "mal-operator-completion-"));
		try {
			const expected = nodeReference(fixture, () =>
				nodeReferenceOutput(["--expose-gc", fixture]),
			);
			const { compiled, interpreted } = buildBackendPairFromOneProgramImage({
				fixture,
				name: `operator-completion-${profile}-${locked}`,
				outDir: directory,
				mainFile: HOST_MAIN,
				nativeStackRoots: "precise",
				profileEnabled: profile,
				config: resolveBuildConfig({
					engine: { primordials: locked ? "locked" : "mutable" },
				}),
			});
			for (const binary of [compiled, interpreted])
				for (const stress of [{}, STRESS_ENV])
					expect(runToStdout(binary, { env: { MAL_HOST_GC: "1", ...stress } })).toBe(
						expected,
					);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	},
	300_000,
);

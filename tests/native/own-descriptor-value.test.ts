import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/own-descriptor-value.cjs";

it.each(["locked", "mutable"] as const)(
	"preserves descriptor value reads with %s primordials",
	(primordials) => {
		const directory = mkdtempSync(join(tmpdir(), "mal-own-descriptor-value-"));
		const env = { MAL_PRIMORDIALS: primordials };
		try {
			const { compiled, interpreted } = buildBackendPairFromOneProgramImage({
				fixture,
				entryGoal: "script",
				name: "own-descriptor-value",
				outDir: directory,
				config: resolveBuildConfig({
					engine: { primordials, eval: false, realms: false },
				}),
			});
			const expected = nodeReferenceOutput([fixture], {
				env: { ...process.env, ...env },
			});
			for (const binary of [compiled, interpreted]) {
				expect(runToStdout(binary, { env: { ...env, ...STRESS_ENV } })).toBe(expected);
			}
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	},
);

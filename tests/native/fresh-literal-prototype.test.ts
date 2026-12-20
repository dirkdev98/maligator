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

const fixture = "tests/local/fresh-literal-prototype.mjs";

it.each(["locked", "mutable"] as const)(
	"preserves literal prototype identity and evaluation with %s primordials",
	(primordials) => {
		const directory = mkdtempSync(join(tmpdir(), "mal-literal-prototype-"));
		const env = { MAL_PRIMORDIALS: primordials };
		try {
			const { compiled, interpreted } = buildBackendPairFromOneProgramImage({
				fixture,
				name: "fresh-literal-prototype",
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

import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/object-to-string-tags.mjs";

it("tags common and exotic receivers like Node, also after a watched prototype gains a tag", () => {
	const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-object-to-string-tags-"));
	try {
		const cases = [
			{ primordials: "locked", env: {} },
			{ primordials: "mutable", env: { MAL_TEST_CASE: "mutate" } },
		] as const;
		for (const { primordials, env } of cases) {
			const expected = nodeReferenceOutput([fixture], {
				env: { ...process.env, ...env },
			});
			const { compiled, interpreted } = buildBackendPairFromOneProgramImage({
				fixture,
				name: `object-to-string-tags-${primordials}`,
				outDir,
				config: resolveBuildConfig({ engine: { primordials } }),
				nativeStackRoots: "precise",
			});
			for (const binary of [interpreted, compiled]) {
				expect(runToStdout(binary, { env })).toBe(expected);
			}
			expect(runToStdout(compiled, { env: { ...STRESS_ENV, ...env } })).toBe(expected);
		}
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
}, 300_000);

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

const fixture = "tests/local/string-to-number-fast-path.mjs";

it("converts numeric text like Node across every StringToNumber caller and string storage", () => {
	const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-string-to-number-"));
	try {
		const expected = nodeReferenceOutput([fixture]);
		for (const primordials of ["locked", "mutable"] as const) {
			const { compiled, interpreted } = buildBackendPairFromOneProgramImage({
				fixture,
				name: `string-to-number-${primordials}`,
				outDir,
				config: resolveBuildConfig({ engine: { primordials } }),
			});
			for (const binary of [interpreted, compiled]) {
				expect(runToStdout(binary)).toBe(expected);
			}
			expect(runToStdout(compiled, { env: STRESS_ENV })).toBe(expected);
		}
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
}, 300_000);

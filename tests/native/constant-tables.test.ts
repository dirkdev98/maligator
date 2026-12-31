import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-constant-tables-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("literals of constants that are only looked up in", () => {
	it.each([
		["with every kind of key", "constant-tables", "locked"],
		["with a getter that sees the literal", "constant-tables-seen", "mutable"],
	] as const)(
		"match Node on both backends and under collection stress %s",
		(_, name, primordials) => {
			const fixture = `tests/local/${name}.js`;
			const expected = nodeReferenceOutput([fixture]);
			const { compiled, interpreted } = buildBackendPairFromOneProgramImage({
				fixture,
				name,
				production: true,
				config: resolveBuildConfig({ engine: { primordials } }),
				outDir,
			});
			expect(runToStdout(compiled)).toBe(expected);
			expect(runToStdout(interpreted)).toBe(expected);
			expect(runToStdout(compiled, { env: STRESS_ENV, timeoutMs: 60_000 })).toBe(
				expected,
			);
		},
		600_000,
	);
});

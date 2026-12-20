import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import type { BackendPairResult } from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/guarded-string-methods.js";
const outDir = mkdtempSync(join(tmpdir(), "mal-guarded-string-methods-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

function oracle(env: Record<string, string>): string {
	return nodeReferenceOutput([fixture], { env: { ...process.env, ...env } });
}

describe.each<{ primordials: "locked" | "mutable"; env: Record<string, string> }>([
	{ primordials: "locked", env: {} },
	{ primordials: "mutable", env: { GUARDED_STRING_PATCH: "1" } },
])(
	"String and RegExp methods on unknown receivers with $primordials primordials",
	({ primordials, env }) => {
		let pair: BackendPairResult;
		beforeAll(() => {
			pair = buildBackendPairFromOneProgramImage({
				fixture,
				outDir,
				name: `guarded-string-methods-${primordials}`,
				config: resolveBuildConfig({ engine: { primordials } }),
			});
		});

		it("matches Node on both backends", () => {
			const expected = oracle(env);
			for (const binary of [pair.compiled, pair.interpreted]) {
				expect(runToStdout(binary, { env })).toBe(expected);
				expect(runToStdout(binary, { env: { ...env, ...STRESS_ENV } })).toBe(expected);
			}
		});
	},
);

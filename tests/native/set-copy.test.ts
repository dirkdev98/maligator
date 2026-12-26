import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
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

const fixture = "tests/local/set-copy.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-set-copy-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("constructing a Set from a Set", () => {
	let pair: ReturnType<typeof buildBackendPairFromOneProgramImage>;
	beforeAll(() => {
		pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "set-copy",
			outDir,
			mainFile: HOST_MAIN,
			config: resolveBuildConfig({ engine: { primordials: "mutable", eval: false } }),
		});
	}, 600_000);

	for (const mode of ["compiled", "interpreted"] as const) {
		it.each([
			{ kind: "members", title: "copies live members in insertion order" },
			{ kind: "iterator", title: "honors an own iterator getter" },
			{ kind: "next", title: "honors a replaced iterator next method" },
			{ kind: "adder", title: "copies after the captured adder getter runs" },
		] as const)(`$title in ${mode}`, ({ kind }) => {
			const env = { ...process.env, SET_COPY_CASE: kind };
			const expected = nodeReference(kind, () =>
				nodeReferenceOutput(["--expose-gc", fixture], { env }),
			);
			expect(
				runToStdout(pair[mode], {
					env: { ...env, ...STRESS_ENV, MAL_HOST_GC: "1", MAL_GC_VERIFY: "1" },
					timeoutMs: 60_000,
				}),
			).toBe(expected);
		});
	}
});

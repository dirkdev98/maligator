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

it("preserves wrapping BigInt results and conversion order across backends", () => {
	const fixture = "tests/local/bigint-wrap-leaves.js";
	const expected = nodeReferenceOutput([fixture]);
	const outDir = mkdtempSync(join(tmpdir(), "mal-bigint-wrap-leaves-"));
	try {
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "bigint-wrap-leaves",
			nativeStackRoots: "precise",
			config: resolveBuildConfig({
				engine: { primordials: "locked", eval: false, realms: false },
			}),
			outDir,
		});
		const { runtime, native } = pair.programImage;
		for (const name of ["hash", "signed", "masked", "pair"]) {
			const fn = native.functions.find(
				({ body }) =>
					String.fromCharCode(
						...(runtime.stringConstants[body.nameStringIndex] ?? []),
					) === name,
			);
			expect(
				fn?.specializations.some(
					(region) =>
						region.kind === "numeric-fusion" &&
						region.bigIntWrapLeaves?.filter((leaf) => leaf.kind === "number-source")
							.length === (name === "pair" ? 2 : 1),
				),
				name,
			).toBe(true);
		}
		for (const binary of [pair.compiled, pair.interpreted])
			expect(runToStdout(binary, { env: STRESS_ENV })).toBe(expected);
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
}, 600_000);

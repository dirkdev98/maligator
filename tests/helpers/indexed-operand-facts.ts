import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import type { ResolvedBuildConfig } from "../../src/build-config.ts";
import { compileBuildFrontend } from "../../src/build-frontend-cache.ts";
import {
	stripCompactTypes,
	TYPE_STRIPPER_IDENTITY,
} from "../../src/compiler/frontend/compact-type-strip.ts";
import {
	deserializeCompilerArtifact,
	serializeCompilerArtifact,
} from "../../src/compiler/target/compiler-artifact-codec.ts";
import type { ProgramImage } from "../../src/compiler/target/program-image.ts";
import {
	buildNativeProgramImage,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { boxedNativeFactContract } from "./boxed-native-facts.ts";

const fixture = "tests/local/indexed-operand-facts.mjs";

/**
 * Runs the indexed operand fixture as each image a program can ship: compiled, compiled
 * with every fact boxed, and interpreted from the wire. A cold sanitizer build of the
 * boxed image takes minutes, so each image is its own case and each primordials mode
 * its own file, which keeps one such build per case and lets shards split the two.
 */
export function describeIndexedOperandFacts(primordials: "mutable" | "locked"): void {
	describe(`indexed operand facts under ${primordials} primordials`, () => {
		const outDir = mkdtempSync(join(tmpdir(), "mal-indexed-facts-"));
		afterAll(() => rmSync(outDir, { recursive: true, force: true }));
		let expected: string;
		let config: ResolvedBuildConfig;
		let images: Record<"ordinary" | "boxed", ProgramImage>;
		beforeAll(() => {
			expected = execFileSync(process.execPath, ["--expose-gc", fixture], {
				encoding: "utf8",
				env: { ...process.env, MAL_PRIMORDIALS: primordials },
			});
			config = resolveBuildConfig({
				engine: { primordials, eval: false, realms: false },
			});
			const { programImage } = compileBuildFrontend({
				entrypoint: resolve(fixture),
				config,
				stripTypes: stripCompactTypes,
				stripperIdentity: TYPE_STRIPPER_IDENTITY,
				enforcePolicies: false,
			});
			images = {
				ordinary: programImage,
				boxed: deserializeCompilerArtifact(
					serializeCompilerArtifact(boxedNativeFactContract(programImage)),
				),
			};
		});

		it.each([
			{ label: "ordinary", image: "ordinary", compiled: true, code: "compiled code" },
			{
				label: "boxed",
				image: "boxed",
				compiled: true,
				code: "compiled code with every fact boxed",
			},
			{
				label: "wire",
				image: "ordinary",
				compiled: false,
				code: "the interpreted wire image",
			},
		] as const)(
			"preserves indexed values and effects in $code",
			({ label, image, compiled }) => {
				const binary = buildNativeProgramImage(images[image], {
					name: `indexed-facts-${primordials}-${label}`,
					outDir,
					mainFile: HOST_MAIN,
					config,
					nativeStackRoots: "precise",
					compiled,
				});
				for (const stress of [{}, STRESS_ENV])
					expect(
						runToStdout(binary, {
							env: { MAL_HOST_GC: "1", MAL_PRIMORDIALS: primordials, ...stress },
							timeoutMs: 120000,
						}),
					).toBe(expected);
			},
			600000,
		);
	});
}

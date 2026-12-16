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

it("preserves wrapping BigInt results, loop state and conversion order across backends", () => {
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
		const functionNamed = (name: string) =>
			native.functions.find(
				({ body }) =>
					String.fromCharCode(
						...(runtime.stringConstants[body.nameStringIndex] ?? []),
					) === name,
			);
		for (const name of ["hash", "signed", "masked", "pair"]) {
			expect(
				functionNamed(name)?.specializations.some(
					(region) =>
						region.kind === "numeric-fusion" &&
						region.bigIntWrapLeaves?.filter((leaf) => leaf.kind === "number-source")
							.length === (name === "pair" ? 2 : 1),
				),
				name,
			).toBe(true);
		}
		const carryFor = (name: string) =>
			functionNamed(name)
				?.specializations.filter((region) => region.kind === "numeric-fusion")
				.find((region) => region.carried !== undefined)?.carried;
		for (const [name, width, signed, materializes] of [
			["lcg", 64, false, true],
			["nested", 32, false, true],
			["retryAfterThrow", 17, true, true],
			["discard", 64, false, false],
			["signed64", 64, true, true],
			["hashBeforeAwait", 64, false, true],
			["wrapAfterResume", 64, true, true],
			["throwAfterLoop", 32, false, true],
		] as const) {
			const carry = carryFor(name);
			expect(carry, name).toMatchObject({ width, signed });
			expect(carry?.exitIp !== undefined, name).toBe(materializes);
		}
		for (const name of ["hashAcrossAwait", "wrapWithHandler", "wrapUntilReturn"]) {
			expect(functionNamed(name), name).toBeDefined();
			expect(carryFor(name), name).toBeUndefined();
		}
		for (const binary of [pair.compiled, pair.interpreted])
			expect(runToStdout(binary, { env: STRESS_ENV })).toBe(expected);
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
}, 600_000);

it("calls a replaced BigInt wrapping builtin in an async loop", () => {
	const fixture = "tests/local/bigint-wrap-mutable.mjs";
	const expected = nodeReferenceOutput([fixture]);
	const outDir = mkdtempSync(join(tmpdir(), "mal-bigint-wrap-mutable-"));
	try {
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "bigint-wrap-mutable",
			config: resolveBuildConfig({
				engine: { primordials: "mutable", eval: false, realms: false },
			}),
			outDir,
		});
		for (const binary of [pair.compiled, pair.interpreted])
			expect(runToStdout(binary, { env: STRESS_ENV })).toBe(expected);
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
}, 600_000);

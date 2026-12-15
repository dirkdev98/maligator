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

it("keeps private member closures directly in their captures and preserves observable receivers", () => {
	const fixture = "tests/local/private-captured-members.mjs";
	const outDir = mkdtempSync(join(tmpdir(), "mal-private-captured-members-"));
	try {
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			outDir,
			name: "private-captured-members",
			config: resolveBuildConfig({
				engine: { primordials: "locked", eval: false, realms: false },
			}),
		});
		const expected = nodeReferenceOutput([fixture]);
		for (const binary of [pair.compiled, pair.interpreted]) {
			expect(runToStdout(binary)).toBe(expected);
			expect(runToStdout(binary, { env: STRESS_ENV })).toBe(expected);
		}
		const { runtime, native } = pair.programImage;
		const name = (index: number) =>
			String.fromCharCode(...(runtime.stringConstants[index] ?? []));
		for (const [factoryName, allocation, member] of [
			["makeReader", "CREATE_ARRAY", "readItem"],
			["makeOps", "CREATE_OBJECT_SHAPED", "add"],
			["makeSpawner", "CREATE_OBJECT_SHAPED", "spawn"],
			["makeIndexed", "CREATE_ARRAY", "0"],
		]) {
			const factory = native.functions.find(
				(fn) => name(fn.body.nameStringIndex) === factoryName,
			);
			expect(factory).toBeDefined();
			expect(factory!.body.instructions.some((op) => op.opcode === allocation)).toBe(
				false,
			);
			expect(
				native.functions.some((fn) =>
					fn.body.instructions.some(
						(op) =>
							op.opcode.startsWith("LOAD_PROPERTY_STATIC") &&
							"stringIndex" in op &&
							typeof op.stringIndex === "number" &&
							name(op.stringIndex) === member,
					),
				),
			).toBe(false);
		}
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
}, 600_000);

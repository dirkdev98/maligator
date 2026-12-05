import { execFileSync } from "node:child_process";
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
		const expected = execFileSync(process.execPath, [fixture], { encoding: "utf8" });
		for (const binary of [pair.compiled, pair.interpreted]) {
			expect(runToStdout(binary)).toBe(expected);
			expect(runToStdout(binary, { env: STRESS_ENV })).toBe(expected);
		}
		const { runtime, native } = pair.programImage;
		const name = (index: number) =>
			String.fromCharCode(...(runtime.stringConstants[index] ?? []));
		const factory = native.functions.find(
			(fn) => name(fn.body.nameStringIndex) === "makeReader",
		);
		expect(factory).toBeDefined();
		expect(factory!.body.instructions.some((op) => op.opcode === "CREATE_ARRAY")).toBe(
			false,
		);
		expect(
			native.functions.some((fn) =>
				fn.body.instructions.some(
					(op) =>
						op.opcode.startsWith("LOAD_PROPERTY_STATIC") &&
						"stringIndex" in op &&
						typeof op.stringIndex === "number" &&
						name(op.stringIndex) === "readItem",
				),
			),
		).toBe(false);
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
}, 600_000);

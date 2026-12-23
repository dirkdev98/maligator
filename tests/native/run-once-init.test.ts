import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildNativeBinaryResult,
	HOST_MAIN,
	resolveHarnessExecutionInvocation,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

// Run-once activations need a source-closed program, which eval rules out. The harness
// default enables eval, which would leave nothing run-once and bake the eval compiler
// into a production runtime.
const closedConfig = resolveBuildConfig({ engine: { eval: false, realms: false } });

function buildRunOnceBinary(fixture: string, name: string, outDir: string): string {
	const result = buildNativeBinaryResult({
		fixture,
		name,
		outDir,
		mainFile: HOST_MAIN,
		production: true,
		config: closedConfig,
	});
	return result.binaryPath;
}

it("executes setup once whether the module loop runs or skips", () => {
	const fixture = "tests/local/native-run-once-loop.mjs";
	const outDir = mkdtempSync(join(tmpdir(), "mal-run-once-init-"));
	try {
		const invocation = resolveHarnessExecutionInvocation(
			buildRunOnceBinary(fixture, "run-once-init", outDir),
		);
		for (const count of ["0", "8"]) {
			const expected = nodeReferenceOutput([fixture, count]);
			expect(
				execFileSync(invocation.executable, [...invocation.args, count], {
					encoding: "utf8",
					env: { ...process.env, ...STRESS_ENV },
				}),
			).toBe(expected);
		}
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
});

it("keeps the state of a module loop whose steps throw and are caught", () => {
	const fixture = "tests/local/native-run-once-init.mjs";
	const outDir = mkdtempSync(join(tmpdir(), "mal-run-once-throws-"));
	try {
		const invocation = resolveHarnessExecutionInvocation(
			buildRunOnceBinary(fixture, "run-once-throws", outDir),
		);
		expect(
			execFileSync(invocation.executable, [...invocation.args, "6"], {
				encoding: "utf8",
				env: { ...process.env, ...STRESS_ENV },
			}),
		).toBe(nodeReferenceOutput([fixture, "6"]));
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
});

it("preserves getter order and throws in one-time literal initialization", () => {
	const fixture = "tests/local/native-run-once-literals.mjs";
	const outDir = mkdtempSync(join(tmpdir(), "mal-run-once-literals-"));
	try {
		const invocation = resolveHarnessExecutionInvocation(
			buildRunOnceBinary(fixture, "run-once-literals", outDir),
		);
		expect(
			execFileSync(invocation.executable, invocation.args, {
				encoding: "utf8",
				env: { ...process.env, ...STRESS_ENV },
			}),
		).toBe(nodeReferenceOutput([fixture]));
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
});

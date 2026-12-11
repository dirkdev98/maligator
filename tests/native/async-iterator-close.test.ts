import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	assertPassLine,
	buildBackendPairFromOneProgramImage,
	buildNativeBinary,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-async-iterator-close-"));
const fixture = "tests/local/async-iterator-close.js";
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("AsyncIteratorClose", () => {
	let compiled: string;
	let interpreted: string;
	let expected: string;

	beforeAll(() => {
		expected = execFileSync(process.execPath, [fixture], {
			encoding: "utf8",
			timeout: 20000,
		});
		assertPassLine(expected, "async-iterator-close");
		({ compiled, interpreted } = buildBackendPairFromOneProgramImage({
			fixture,
			name: "async-iterator-close",
			outDir,
		}));
	});

	it.each([
		["compiled", () => compiled],
		["interpreted", () => interpreted],
	] as const)("matches Node through %s iteration and close", (_name, binary) => {
		expect(runToStdout(binary())).toBe(expected);
	});

	it.each([
		["compiled", () => compiled],
		["interpreted", () => interpreted],
	] as const)("retains close state under %s GC stress", (_name, binary) => {
		expect(runToStdout(binary(), { env: STRESS_ENV })).toBe(expected);
	});
});

it("adapts intrinsic synchronous steps without allocating an intermediate result per element", () => {
	const fixture = "tests/local/async-from-sync-steps.mjs";
	const env = { ...process.env, MAL_PERF_STATS: "1" };
	const binary = buildNativeBinary({
		fixture,
		name: "async-from-sync-steps",
		outDir,
		production: true,
		config: resolveBuildConfig({ engine: { primordials: "mutable" } }),
		environment: env,
	});
	const count = 32;
	const allocations = (mode: string) => {
		const args = [mode, String(count)];
		const result = spawnSync(binary, args, { encoding: "utf8", env });
		expect(result.status, result.stderr).toBe(0);
		expect(result.stdout).toBe(
			execFileSync(process.execPath, [fixture, ...args], { encoding: "utf8" }),
		);
		const match = /\bshaped_objects=(\d+)/.exec(result.stderr);
		expect(match).not.toBeNull();
		return Number(match![1]);
	};
	expect(allocations("forwarded") - allocations("intrinsic")).toBeGreaterThanOrEqual(
		count,
	);
	expect(
		allocations("forwarded-generator") - allocations("generator"),
	).toBeGreaterThanOrEqual(count);
});

describe("async-from-sync iteration of intrinsic generators", () => {
	const fixture = "tests/local/async-from-sync-generator.mjs";
	let binaries: { compiled: string; interpreted: string };
	let expected: string;

	beforeAll(() => {
		expected = execFileSync(process.execPath, [fixture], {
			encoding: "utf8",
			timeout: 20000,
		});
		binaries = buildBackendPairFromOneProgramImage({
			fixture,
			name: "async-from-sync-generator",
			outDir,
		});
	});

	it.each(["compiled", "interpreted"] as const)(
		"matches Node's step order and awaited completion values through %s iteration",
		(backend) => {
			expect(runToStdout(binaries[backend])).toBe(expected);
		},
	);
});

import { execFileSync } from "node:child_process";
import { beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	assertExactLines,
	buildNativeBinaryResult,
	HOST_MAIN,
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";

const expected = ["module-loop-bindings PASS"];

describe("module-level loops in numeric regions", () => {
	let compiled: string;
	let interpreted: string;
	let slotted = 0;

	beforeAll(() => {
		const pair = buildBackendPairFromOneProgramImage({
			fixture: "tests/local/module-loop-bindings.mjs",
			name: "module-loop-bindings",
		});
		({ compiled, interpreted } = pair);
		slotted = pair.programImage.native.functions
			.flatMap((fn) => fn.storage?.numericLoopRegions ?? [])
			.filter((region) => (region.slotSites?.length ?? 0) > 0).length;
	}, 600_000);

	it("keeps the loops' module bindings in region locals", () => {
		expect(slotted).toBeGreaterThan(0);
	});

	it("matches the original loops through entry declines, restarts and exits", () => {
		assertExactLines(runToStdout(compiled), expected);
		assertExactLines(runToStdout(interpreted), expected);
	});

	it("writes the bindings back when collection stress polls the loops out", () => {
		assertExactLines(runToStdout(compiled, { env: STRESS_ENV }), expected);
	});
});

it("publishes conditional closure writes at region exits and iteration restarts", () => {
	const fixture = "tests/local/captured-numeric-loop.mjs";
	const expected = execFileSync(process.execPath, [fixture], { encoding: "utf8" });
	const { programImage, binaryPath } = buildNativeBinaryResult({
		name: "captured-numeric-loop",
		fixture,
		production: true,
		mainFile: HOST_MAIN,
		config: resolveBuildConfig({}),
	});
	const capturedRegions = programImage.native.functions.flatMap((fn) =>
		(fn.storage?.numericLoopRegions ?? [])
			.filter((region) =>
				region.slotSites?.some(
					(ip) => fn.body.instructions[ip]?.opcode === "STORE_CAPTURED",
				),
			)
			.map((region) => region.kind),
	);
	expect(capturedRegions).toContain("fixed-numeric");
	expect(capturedRegions).toContain("integer");
	expect(runToStdout(binaryPath)).toBe(expected);
	expect(runToStdout(binaryPath, { env: STRESS_ENV })).toBe(expected);
});

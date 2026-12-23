import { beforeAll, describe, it } from "vitest";
import {
	assertExactLines,
	buildNativeBinaryResult,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";

const fixture = "tests/local/static-property-projection.js";

describe("native static-property projections", () => {
	let binary: string;

	beforeAll(() => {
		const result = buildNativeBinaryResult({
			fixture,
			name: "static-property-projection",
			compiled: true,
		});
		binary = result.binaryPath;
	}, 600_000);

	it("shares the warmed shape guard for adjacent ordinary and builtin own-slot reads", () => {
		assertExactLines(runToStdout(binary), ["static-property-projection PASS"]);
	});

	it("retains ordered getter and Proxy fallbacks under GC stress", () => {
		assertExactLines(runToStdout(binary, { env: STRESS_ENV }), [
			"static-property-projection PASS",
		]);
	});
});

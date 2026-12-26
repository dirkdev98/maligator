import { beforeAll, describe, expect, it } from "vitest";
import { buildNativeBinary, runToStdout, STRESS_ENV } from "../../src/test-harness.ts";

const fixture = "tests/local/string-projection-region.js";
const expected =
	"RESULT PASS 245,9,102,1010466,-12.5,16,Infinity,1,3,0,2,2,1,9,2,711,9,17,2,23 2 1";

describe("projected String producer-consumer regions", () => {
	let compiled: string;
	beforeAll(() => {
		compiled = buildNativeBinary({
			fixture,
			name: "string-projection-region-compiled",
			compiled: true,
		});
	});

	it("preserves fallbacks and callback exceptions in compiled code", () => {
		expect(runToStdout(compiled)).toContain(expected);
	});

	it("preserves fallbacks and callback exceptions in interpreted code", () => {
		const interpreted = buildNativeBinary({
			fixture,
			name: "string-projection-region-interpreted",
			compiled: false,
		});
		expect(runToStdout(interpreted)).toContain(expected);
	});

	it("keeps projected substrings rooted under verified GC stress", () => {
		expect(runToStdout(compiled, { env: STRESS_ENV })).toContain(expected);
	});
});

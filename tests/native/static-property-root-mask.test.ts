import { beforeAll, describe, it } from "vitest";
import {
	assertExactLines,
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";

const fixture = "tests/local/static-property-root-mask.js";
const hostGc = { MAL_HOST_GC: "1" };
const expected = ["static-property-root-mask PASS"];
const verificationEnv = {
	...hostGc,
	// The fixture already collects at each reentrant edge under sanitizers.
	...(process.env.MAL_ASAN === "1" || process.env.MAL_UBSAN === "1"
		? { MAL_GC_VERIFY: "1" }
		: STRESS_ENV),
};

describe("native static-property root-mask publication", () => {
	let binary: string;
	let interpreted: string;

	beforeAll(() => {
		const result = buildBackendPairFromOneProgramImage({
			nativeStackRoots: "precise",
			fixture,
			name: "static-property-root-mask",
			mainFile: HOST_MAIN,
		});
		binary = result.compiled;
		interpreted = result.interpreted;
	}, 600_000);

	it("preserves own, inherited, watched, Proxy, and getter load paths", () => {
		assertExactLines(runToStdout(binary, { env: hostGc }), expected);
	});

	it("republishes live roots at the real safepoint after a cache hit", () => {
		assertExactLines(runToStdout(binary, { env: verificationEnv }), expected);
	});

	it("preserves collecting getter, Proxy, mutation, and catch semantics when interpreted", () => {
		assertExactLines(runToStdout(interpreted, { env: hostGc }), expected);
	});

	it("preserves heap-valued load results and wide root sets with interpreted GC verification", () => {
		assertExactLines(runToStdout(interpreted, { env: verificationEnv }), expected);
	});
});

import { beforeAll, describe, it } from "vitest";
import {
	assertExactLines,
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";

const expected = ["native-property-read-regions PASS"];
const hostGc = { MAL_HOST_GC: "1" };
const verificationEnv = {
	...hostGc,
	// Reentrant edges force collection even when sanitizer instrumentation is active.
	...(process.env.MAL_ASAN === "1" || process.env.MAL_UBSAN === "1"
		? { MAL_GC_VERIFY: "1" }
		: STRESS_ENV),
};

describe("native property read region continuations", () => {
	let compiled: string;
	let interpreted: string;

	beforeAll(() => {
		const pair = buildBackendPairFromOneProgramImage({
			nativeStackRoots: "precise",
			fixture: "tests/local/native-property-read-regions.js",
			name: "native-property-read-regions",
		});
		({ compiled, interpreted } = pair);
	}, 600_000);

	it("preserves first, middle, and final fallback order and the original throw handlers", () => {
		assertExactLines(runToStdout(compiled, { env: hostGc }), expected);
	});

	it("publishes heap-valued prior results before collecting region continuations", () => {
		assertExactLines(runToStdout(compiled, { env: verificationEnv }), expected);
	});

	it("matches the interpreted property and exception semantics", () => {
		assertExactLines(runToStdout(interpreted, { env: hostGc }), expected);
	});

	it("preserves interpreted roots at the same explicit collecting edges", () => {
		assertExactLines(runToStdout(interpreted, { env: verificationEnv }), expected);
	});
});

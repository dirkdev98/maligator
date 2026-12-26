import { beforeAll, describe, it } from "vitest";
import {
	assertResultPass,
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";

const fixture = "tests/local/finite-string-region.js";

describe("finite string regions", () => {
	let pair: ReturnType<typeof buildBackendPairFromOneProgramImage>;
	beforeAll(() => {
		pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "finite-string-region",
		});
	});

	it.each(["compiled", "interpreted"] as const)(
		"preserves string and key semantics in %s mode",
		(backend) => {
			assertResultPass(runToStdout(pair[backend]));
		},
	);

	it("keeps program-image strings valid under verified GC stress", () => {
		assertResultPass(runToStdout(pair.compiled, { env: STRESS_ENV }));
	});
});

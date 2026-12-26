import { beforeAll, describe, it } from "vitest";
import {
	assertResultPass,
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";

const fixture = "tests/local/finite-construction-region.js";

describe("finite construction regions", () => {
	let pair: ReturnType<typeof buildBackendPairFromOneProgramImage>;
	beforeAll(() => {
		pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "finite-construction-region",
		});
	});

	it.each(["compiled", "interpreted"] as const)(
		"preserves guarded construction semantics in %s mode",
		(backend) => {
			assertResultPass(runToStdout(pair[backend]));
		},
	);

	it("keeps shape plans and dependency invalidation valid under GC stress", () => {
		assertResultPass(runToStdout(pair.compiled, { env: STRESS_ENV }));
	});
});

import { beforeAll, describe, it } from "vitest";
import {
	assertExactLines,
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";

const expected = ["module-private-classes PASS"];

describe("private names of module-level classes", () => {
	let compiled: string;
	let interpreted: string;

	beforeAll(() => {
		const pair = buildBackendPairFromOneProgramImage({
			fixture: "tests/local/module-private-classes.mjs",
			name: "module-private-classes",
		});
		({ compiled, interpreted } = pair);
	}, 600_000);

	it("keeps brands, statics, and per-evaluation names", () => {
		assertExactLines(runToStdout(compiled), expected);
	});

	it("keeps them under collection stress", () => {
		assertExactLines(runToStdout(compiled, { env: STRESS_ENV }), expected);
	});

	it("matches the interpreted semantics", () => {
		assertExactLines(runToStdout(interpreted), expected);
	});
});

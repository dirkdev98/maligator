import { beforeAll, describe, it } from "vitest";
import {
	assertExactLines,
	buildBackendPairFromOneProgramImage,
	buildNativeBinary,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";

const expected = ["receiver-cells PASS"];

describe("accesses that share the test of whether their receiver is an object", () => {
	const fixture = "tests/local/receiver-cells.js";
	let compiled: string;
	let interpreted: string;
	let precise: string;

	beforeAll(() => {
		const pair = buildBackendPairFromOneProgramImage({ fixture, name: "receiver-cells" });
		({ compiled, interpreted } = pair);
		precise = buildNativeBinary({
			fixture,
			name: "receiver-cells-precise",
			nativeStackRoots: "precise",
		});
	}, 600_000);

	it("reads and stores what each receiver has on both backends", () => {
		assertExactLines(runToStdout(compiled), expected);
		assertExactLines(runToStdout(interpreted), expected);
	});

	it("keeps the receivers under collection stress", () => {
		assertExactLines(runToStdout(compiled, { env: STRESS_ENV }), expected);
		assertExactLines(runToStdout(precise, { env: STRESS_ENV }), expected);
	});
});

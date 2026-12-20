import { beforeAll, describe, it } from "vitest";
import {
	assertExactLines,
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";

const expected = ["native-number-record-regions PASS"];

describe("native number record regions", () => {
	let compiled: string;
	let interpreted: string;

	beforeAll(() => {
		const pair = buildBackendPairFromOneProgramImage({
			fixture: "tests/local/native-number-record-regions.js",
			name: "native-number-record-regions",
		});
		({ compiled, interpreted } = pair);
	}, 600_000);

	it("matches array-slot reference arithmetic and every declined receiver", () => {
		assertExactLines(runToStdout(compiled), expected);
	});

	it("holds no heap state across an admitted region under collection stress", () => {
		assertExactLines(runToStdout(compiled, { env: STRESS_ENV }), expected);
	});

	it("matches the interpreted semantics", () => {
		assertExactLines(runToStdout(interpreted), expected);
	});
});

import { beforeAll, describe, expect, test } from "vitest";
import { sanitizerMode } from "../../src/build-flags.ts";
import { buildNativeBinary, runToStdout } from "../../src/test-harness.ts";

// Only a build with a sanitizer holds operations to their claims.
describe.skipIf(sanitizerMode() === "none")("an operation that breaks its claim", () => {
	let binary: string;
	beforeAll(() => {
		binary = buildNativeBinary({
			fixture: "tests/local/operation-claims.js",
			name: "operation-claims",
			mainFile: "runtime/operation_claim_test_main.c",
		});
	});
	const run = (name: string) =>
		runToStdout(binary, { env: { MAL_OPERATION_CLAIM_CASE: name } });

	test.each([
		["converts an operand", "converted", "converted an undeclared operand (operand 0)"],
		["calls an operand", "called", "called an undeclared operand (operand 0)"],
		["returns an operand", "returned", "returned an undeclared operand (operand 0)"],
		[
			"returns an old object as a new one",
			"notFresh",
			"returned a pre-existing object as fresh (operand 0)",
		],
	])("aborts when it %s against its claim", (_, name, reason) => {
		expect(() => run(name)).toThrow(`maligator runtime contract: probe ${reason}`);
	});
});

import { expect } from "vitest";

/** What the compiler would have to do for the check to pass. */
export type MissingOptimization =
	| "call known functions without the generic entry"
	| "pass numbers unboxed to known functions"
	| "skip results the caller does not consume"
	| "call collection methods without the generic entry"
	| "delay a capture environment until a closure needs it"
	| "define class fields through cached shape transitions"
	| "guard global primordials once per region"
	| "keep private record arrays in packed columns"
	| "sort records with a specialized kernel";

/**
 * Marks a check of a performance counter whose optimization the compiler lacks. The check
 * has to fail, so restoring the optimization turns the test red until the check is asserted
 * directly again. Assert the program's behaviour outside it: only the counter may be wrong.
 */
export function expectMissingOptimization(
	optimization: MissingOptimization,
	check: () => void,
): void {
	try {
		check();
	} catch (error) {
		if (error instanceof Error && error.name === "AssertionError") return;
		throw error;
	}
	expect.fail(`The compiler can "${optimization}" here now: assert this check directly`);
}

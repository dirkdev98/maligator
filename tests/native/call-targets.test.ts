import { mkdtempSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
} from "../../src/test-harness.ts";

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-call-targets-"));

/** Sloppy statements that assign to a call, as text because the formatter rejects them. */
const CASES: ReadonlyArray<
	readonly [statement: string, log: string, error: string | null]
> = [
	["target() = note('rhs')", "call", "Invalid left-hand side in assignment"],
	["(target()) = note('rhs')", "call", "Invalid left-hand side in assignment"],
	["target() += note('rhs')", "call", "Invalid left-hand side in assignment"],
	["async() = note('rhs')", "async", "Invalid left-hand side in assignment"],
	["target()++", "call", "Invalid left-hand side expression in postfix operation"],
	["--target()", "call", "Invalid left-hand side expression in prefix operation"],
	["missing() = note('rhs')", "", "missing is not defined"],
	[
		"for (target() in { a: 1 }) note('body')",
		"call",
		"Invalid left-hand side in for-loop",
	],
	["for (target() in {}) note('body')", "", null],
	[
		"for (target() of steps) note('body')",
		"next,call,return",
		"Invalid left-hand side in for-loop",
	],
	["for (target() of []) note('body')", "", null],
];

const SOURCE = `
let seen;
function note(entry, value) {
	seen.push(entry);
	return value;
}
function target() {
	return note("call", {});
}
function async() {
	return note("async", {});
}
const steps = {
	[Symbol.iterator]: () => ({
		next: () => note("next", { value: 1, done: false }),
		return: () => note("return", {}),
	}),
};
function observe(run) {
	seen = [];
	let error = null;
	try {
		run();
	} catch (thrown) {
		error = thrown instanceof ReferenceError ? thrown.message : String(thrown);
	}
	console.log(JSON.stringify([seen.join(","), error]));
}
${CASES.map(([statement]) => `observe(() => { ${statement} });`).join("\n")}
${CASES.map(([statement]) => `observe(() => eval(${JSON.stringify(statement)}));`).join("\n")}
`;

describe("sloppy assignment to a call", () => {
	let products: Record<"native" | "portable", string>;

	beforeAll(() => {
		const fixture = path.join(outDir, "call-targets.js");
		writeFileSync(fixture, SOURCE);
		const { compiled, interpreted } = buildBackendPairFromOneProgramImage({
			fixture,
			name: "call-targets",
			entryGoal: "script",
			entryStrict: false,
			outDir,
			evalEnabled: true,
		});
		products = { native: compiled, portable: interpreted };
	});

	it.each(["native", "portable"] as const)(
		"runs the call and throws before the right side, built ahead of time and by eval, in the %s product",
		(product) => {
			const lines = runToStdout(products[product]).trim().split("\n");
			const expected = CASES.map(([, log, error]) => [log, error]);
			expect(lines.map((line) => JSON.parse(line) as unknown)).toEqual([
				...expected,
				...expected,
			]);
		},
	);
});

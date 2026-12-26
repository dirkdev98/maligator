import { mkdtempSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import {
	assertExactLines,
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-finite-call-target-dispatch-"));
const expected = ["finite-call-target-dispatch PASS"];

describe("finite script call-target dispatch", () => {
	let interpreted: string;
	let compiled: string;

	beforeAll(() => {
		const pair = buildBackendPairFromOneProgramImage({
			fixture: "tests/local/finite-call-target-dispatch.js",
			name: "finite-call-target-dispatch",
			outDir,
			// A module stores its function declarations outside the body that writes their properties.
			entryGoal: "script",
		});
		interpreted = pair.interpreted;
		compiled = pair.compiled;
	});

	it.each([
		["interpreted", () => interpreted],
		["compiled", () => compiled],
	] as const)(
		"preserves candidate hits, alternate hits, throws, and fallback in %s output",
		(_, binary) => {
			assertExactLines(runToStdout(binary(), { env: { MAL_HOST_GC: "1" } }), expected);
		},
	);

	it("keeps guarded identities and arguments live across collection", () => {
		for (const binary of [compiled, interpreted]) {
			assertExactLines(
				runToStdout(binary, {
					env: { MAL_HOST_GC: "1", ...STRESS_ENV },
					timeoutMs: 60_000,
				}),
				expected,
			);
		}
	});
});

describe("open singleton script call targets", () => {
	let interpreted: string;
	let compiled: string;

	beforeAll(() => {
		const fixture = path.join(outDir, "singleton.js");
		// Exceed the inline budget so the late call specialization owns the mismatch.
		writeFileSync(
			fixture,
			`let calls = 0;
			function add(value) {
				calls++;
				${"value += 1;".repeat(300)}
				return this.bias + value + arguments.length;
			}
			function holder() {}
			holder.bias = 10;
			holder.run = add;
			function invoke(value) {
				let result = 0;
				for (let index = 0; index < 3; index++) result += holder.run(value);
				return result;
			}
			if (invoke(5) !== 948) throw new Error("receiver or arguments changed");
			holder.run = null;
			let threw = false;
			try { invoke(-5); } catch (error) { threw = error instanceof TypeError; }
			if (!threw || calls !== 3) throw new Error("non-callable target entered script");
			console.log("singleton-call-target PASS");`,
		);
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "singleton-call-target",
			outDir,
		});
		interpreted = pair.interpreted;
		compiled = pair.compiled;
	});

	it.each([
		["interpreted", () => interpreted],
		["compiled", () => compiled],
	] as const)("preserves a non-callable replacement in %s output", (_, binary) => {
		assertExactLines(runToStdout(binary()), ["singleton-call-target PASS"]);
		assertExactLines(runToStdout(binary(), { env: STRESS_ENV }), [
			"singleton-call-target PASS",
		]);
	});
});

describe("escaped object literal method calls", () => {
	const fixture = "tests/local/object-literal-method-guard.js";
	let expected: string;
	let interpreted: string;
	let compiled: string;

	beforeAll(() => {
		expected = nodeReferenceOutput([fixture]);
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "object-literal-method-guard",
			outDir,
		});
		interpreted = pair.interpreted;
		compiled = pair.compiled;
	});

	it.each([
		["interpreted", () => interpreted],
		["compiled", () => compiled],
	] as const)(
		"falls back when the escaped field is replaced in %s output",
		(_, binary) => {
			expect(runToStdout(binary(), { env: { MAL_HOST_GC: "1" } })).toBe(expected);
			expect(runToStdout(binary(), { env: { MAL_HOST_GC: "1", ...STRESS_ENV } })).toBe(
				expected,
			);
		},
	);
});

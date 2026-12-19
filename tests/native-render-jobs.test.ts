import { describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../src/build-config.ts";
import { analyzeSourceAndRunSemanticAnalysis } from "../src/compiler/frontend/semantic-analysis.ts";
import { compileSemanticProgramToProgramImage } from "../src/compiler/pipeline/compile-core.ts";
import { compilerProgramFactsFromConfig } from "../src/compiler/shared/compiler-facts.ts";
import { emitProgramImage } from "../src/compiler/target/emit-program-image.ts";
import type { EmitOptions } from "../src/compiler/target/emit-program-image.ts";
import { reversedNativeRenderSchedule } from "../src/compiler/target/native-render-job.ts";
import type { NativeRenderAcceptance } from "../src/compiler/target/native-render-job.ts";

// Frameless callees under callers that enter their fast paths, a self-recursive and a
// mutually recursive pair that cannot certify themselves, and a closure.
const image = compileSemanticProgramToProgramImage(
	analyzeSourceAndRunSemanticAnalysis(
		`
		function square(x) { return x * x; }
		function sumSquares(a, b) { return square(a) + square(b); }
		function norm(a, b) { return Math.sqrt(sumSquares(a, b)) + square(a); }
		function fact(n) { return n <= 1 ? 1 : n * fact(n - 1); }
		function even(n) { return n === 0 ? true : odd(n - 1); }
		function odd(n) { return n === 0 ? false : even(n - 1); }
		function scaled(k) { return (x) => square(x) * k; }
		const triple = scaled(3);
		for (let i = 0; i < 3; i++)
			globalThis.result = norm(i, i + 1) + fact(i) + (even(i) ? 1 : 0) + triple(i);
		`,
		"native-render-jobs.js",
	),
	{ facts: compilerProgramFactsFromConfig(resolveBuildConfig({})) },
);

function emitted(options: EmitOptions): string {
	return emitProgramImage(image, { compiled: true, ...options });
}

describe("first-pass render jobs accepted in callee-first order", () => {
	it("emit the serial C when every job runs before the proofs it reads", () => {
		const acceptances: Array<NativeRenderAcceptance> = [];
		const reversed = emitted({
			nativeRenderSchedule: reversedNativeRenderSchedule((counts) =>
				acceptances.push(counts),
			),
		});
		expect(reversed).toBe(emitted({}));
		expect(acceptances.length).toBeGreaterThan(0);
		// Callers rendered before their callees' proofs exist must rerun at acceptance.
		expect(acceptances[0]!.reruns).toBeGreaterThan(0);
		expect(acceptances[0]!.reruns).toBeLessThan(acceptances[0]!.speculated);
	});
});

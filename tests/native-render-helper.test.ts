import { expect, it } from "vitest";
import { resolveBuildConfig } from "../src/build-config.ts";
import { analyzeSourceAndRunSemanticAnalysis } from "../src/compiler/frontend/semantic-analysis.ts";
import { compileSemanticProgramToProgramImage } from "../src/compiler/pipeline/compile-core.ts";
import { compilerProgramFactsFromConfig } from "../src/compiler/shared/compiler-facts.ts";
import { emitProgramImageWithSourceMap } from "../src/compiler/target/emit-program-image.ts";
import { helperNativeRenderSchedule } from "../src/compiler/target/native-render-helper.ts";
import type { NativeRenderHelperCosts } from "../src/compiler/target/native-render-helper.ts";

const image = compileSemanticProgramToProgramImage(
	analyzeSourceAndRunSemanticAnalysis(
		`
		function square(x) { return x * x; }
		function sumSquares(a, b) { return square(a) + square(b); }
		function norm(a, b) { return Math.sqrt(sumSquares(a, b)) + square(a); }
		function fact(n) { return n <= 1 ? 1 : n * fact(n - 1); }
		class Point { constructor(x) { this.x = x; } get scaled() { return square(this.x); } }
		for (let i = 0; i < 3; i++)
			globalThis.result = norm(i, i + 1) + fact(i) + new Point(i).scaled;
		`,
		"native-render-helper.js",
	),
	{ facts: compilerProgramFactsFromConfig(resolveBuildConfig({})) },
);

it("renders a share of the first pass on a worker thread with the serial C and source map", () => {
	const costs: Array<NativeRenderHelperCosts> = [];
	const serial = emitProgramImageWithSourceMap(image, { compiled: true });
	const helped = emitProgramImageWithSourceMap(image, {
		compiled: true,
		nativeRenderSchedule: helperNativeRenderSchedule(
			(position) => position % 2 === 1,
			(cost) => costs.push(cost),
		),
	});
	expect(helped).toEqual(serial);
	expect(costs.length).toBeGreaterThan(0);
	expect(costs[0]!.helperJobs).toBeGreaterThan(0);
	expect(costs[0]!.resultBytes).toBeGreaterThan(0);
});

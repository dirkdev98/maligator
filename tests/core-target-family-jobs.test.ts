import { describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../src/build-config.ts";
import { analyzeSourceAndRunSemanticAnalysis } from "../src/compiler/frontend/semantic-analysis.ts";
import { compileSemanticProgramToProgramImage } from "../src/compiler/pipeline/compile-core.ts";
import { compilerProgramFactsFromConfig } from "../src/compiler/shared/compiler-facts.ts";
import type { CoreTargetFamilySchedule } from "../src/compiler/target/core-target-family-job.ts";
import { shuffledCoreTargetFamilySchedule } from "../src/compiler/target/core-target-family-job.ts";
import { emitProgramImage } from "../src/compiler/target/emit-program-image.ts";
import { serializeRuntimeImage } from "../src/compiler/target/program-image-codec.ts";

// Families whose rows carry direct entries with their control-flow edges, class layout
// sites and method calls, and exact array accesses from the whole-program plan.
const semantic = analyzeSourceAndRunSemanticAnalysis(
	`
	class Point {
		constructor(x, y) { this.x = x; this.y = y; }
		norm() { return Math.sqrt(this.x * this.x + this.y * this.y); }
	}
	function square(x) { return x * x; }
	function sumSquares(a, b) { return square(a) + square(b); }
	function fact(n) { return n <= 1 ? 1 : n * fact(n - 1); }
	function scaled(k) { return (x) => square(x) * k; }
	const triple = scaled(3);
	const points = Array.from([3, 1, 2], (value) => new Point(value, value + 1));
	const lengths = points.map((point) => point.norm()).sort((a, b) => a - b);
	let total = 0;
	for (let i = 0; i < 3; i++) total += sumSquares(i, i + 1) + fact(i) + triple(i);
	globalThis.result = total + lengths[0];
	`,
	"core-target-family-jobs.js",
);

function products(schedule?: CoreTargetFamilySchedule) {
	const image = compileSemanticProgramToProgramImage(semantic, {
		facts: compilerProgramFactsFromConfig(resolveBuildConfig({})),
		...(schedule === undefined ? {} : { targetFamilySchedule: schedule }),
	});
	return {
		wire: Buffer.from(serializeRuntimeImage(image.runtime)).toString("base64"),
		c: emitProgramImage(image, { compiled: true }),
	};
}

describe("Core target family jobs joined in function order", () => {
	it("lower families in a shuffled order to the serial wire and C", () => {
		expect(products(shuffledCoreTargetFamilySchedule(7))).toEqual(products());
	});
});

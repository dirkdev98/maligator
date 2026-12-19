import { describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../src/build-config.ts";
import { analyzeSourceAndRunSemanticAnalysis } from "../src/compiler/frontend/semantic-analysis.ts";
import { compileSemanticProgramToProgramImage } from "../src/compiler/pipeline/compile-core.ts";
import { compilerProgramFactsFromConfig } from "../src/compiler/shared/compiler-facts.ts";
import type { CoreTargetFamilySchedule } from "../src/compiler/target/core-target-family-job.ts";
import { permutedCoreTargetFamilySchedule } from "../src/compiler/target/core-target-family-job.ts";
import { emitProgramImage } from "../src/compiler/target/emit-program-image.ts";
import { serializeRuntimeImage } from "../src/compiler/target/program-image-codec.ts";

// Families whose bodies read shape and property cache layouts, including known-own-slot
// reads resolved through the shared shape origins, carry suspension cleanup and exception
// handlers, and name constants that relocation renumbers.
const semantic = analyzeSourceAndRunSemanticAnalysis(
	`
	function point(x, y) { return { x, y, label: "point" }; }
	function norm(p) { return p.x * p.x + p.y * p.y; }
	async function delayed(value) {
		const box = { value, label: "box" };
		await null;
		return box.value + norm(point(value, 1));
	}
	function* walk(limit) {
		for (let i = 0; i < limit; i++) {
			try { yield { step: i, label: "step" }; } finally { globalThis.walked = i; }
		}
	}
	function read(n, touch) {
		const object = { x: n };
		let sum = 0;
		for (let index = 0; index < n; index++) {
			touch(object);
			sum += object.x;
		}
		return sum;
	}
	function describe(value) {
		try { return value.label + ":" + JSON.stringify(value); } catch { return "unknown"; }
	}
	let steps = "";
	for (const step of walk(3)) steps += describe(step) + read(3, () => {});
	delayed(2).then((value) => { globalThis.result = steps + value + 10n; });
	`,
	"runtime-image-family-jobs.js",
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

describe("runtime image family jobs joined in function order", () => {
	it("converts and relocates families last to first to the serial wire and C", () => {
		const reversed = permutedCoreTargetFamilySchedule((count) =>
			Array.from({ length: count }, (_, index) => count - 1 - index),
		);
		expect(products(reversed)).toEqual(products());
	});
});

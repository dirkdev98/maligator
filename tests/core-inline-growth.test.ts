import { expect, it } from "vitest";
import { lowerSemanticProgramToCore } from "../src/compiler/core/core-frontend.ts";
import { optimizeCore } from "../src/compiler/core/optimize.ts";
import { analyzeSourceAndRunSemanticAnalysis } from "../src/compiler/frontend/semantic-analysis.ts";
import { coreFunctionNamed, coreOperations } from "./helpers/core-inspection.ts";

it("inlines a zero-growth exact call when the development expansion budget is zero", () => {
	const semantic = analyzeSourceAndRunSemanticAnalysis(
		`function makePair() {
			const identity = value => value;
			function compare(first, second) {
				return identity(first) === identity(second);
			}
			return [identity, compare];
		}
		globalThis.makePair = makePair;`,
		"/entry.js",
	);
	const { compilation } = optimizeCore(lowerSemanticProgramToCore(semantic), {
		mode: "development",
		verification: "per-pass",
	});
	const compare = coreFunctionNamed(compilation.program, "compare")!;
	expect(coreOperations(compare).some(({ opcode }) => opcode === "call")).toBe(false);
});

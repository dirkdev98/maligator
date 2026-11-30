import { describe, expect, it } from "vitest";
import {
	coreGeneratedCodeAdmitsRegion,
	coreGeneratedCodeOverheadCost,
} from "../src/compiler/core/core-ir-generated-cost.ts";

describe("Core generated-code cost", () => {
	it("applies the recorded weights deterministically", () => {
		const cost = coreGeneratedCodeOverheadCost({
			guards: 1,
			duplicatedInstructions: 2,
			genericTwins: 3,
			admissionChecks: 4,
			materializationPaths: 5,
			stateSynchronizations: 6,
			loopFrequency: 7,
		});

		expect(cost).toMatchObject({
			estimatedCStatements: 45,
			estimatedBinaryBytes: 368,
			compileScore: 104,
			runtimeScore: 329,
		});
		expect(coreGeneratedCodeAdmitsRegion(cost, 0)).toBe(true);
	});
});

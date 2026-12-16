import { expect, it } from "vitest";
import { inspectStaticValueFunctions } from "./helpers/static-values.ts";

it.each([true, false])(
	"virtualizes only the private filter counts with locked primordials %s",
	(locked) => {
		const functions = inspectStaticValueFunctions(
			`globalThis.same = function same(values) {
			const result = values.filter(x => x);
			return result.length + result.length;
		};
		globalThis.branch = function branch(values) {
			const result = values.filter(x => x);
			return result.length ? result.length : 0;
		};
		globalThis.indexed = function indexed(values, i) {
			const result = values.filter(x => x);
			return result.length + result[i];
		};`,
			["same", "branch", "indexed"],
			{ locked },
		);
		expect(functions.get("same")!.structure.allocations).toBe(0);
		expect(functions.get("branch")!.structure.allocations).toBe(0);
		expect(functions.get("indexed")!.structure.allocations).toBeGreaterThan(0);
	},
);

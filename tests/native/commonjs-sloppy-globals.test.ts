import { beforeAll, describe, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/commonjs-sloppy-globals.cjs";

describe("assignment to a missing global in CommonJS", () => {
	let products: Record<"native" | "portable", string>;

	let expected: string;
	beforeAll(() => {
		expected = nodeReferenceOutput([fixture]);
		const { compiled, interpreted } = buildBackendPairFromOneProgramImage({
			fixture,
			name: "commonjs-sloppy-globals",
		});
		products = { native: compiled, portable: interpreted };
	});

	it.each(["native", "portable"] as const)(
		"creates it in sloppy code and throws in strict code in the %s product",
		(product) => {
			expect(runToStdout(products[product])).toBe(expected);
		},
	);
});

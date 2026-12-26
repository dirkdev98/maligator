import { beforeAll, describe, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/self-tail-calls.mjs";

/** Node keeps a frame per call, so it runs the same program at a depth its stack holds. */
const NODE_DEPTH = "100";
const DEEPER_THAN_THE_STACK = "1000000";

describe("a strict function that ends in a call to itself", () => {
	let products: Record<"native" | "portable", string>;
	let expected: string;

	beforeAll(() => {
		expected = nodeReferenceOutput([fixture], {
			env: { ...process.env, DEPTH: NODE_DEPTH },
		});
		const { compiled, interpreted } = buildBackendPairFromOneProgramImage({
			fixture,
			name: "self-tail-calls",
		});
		products = { native: compiled, portable: interpreted };
	});

	it.each(["native", "portable"] as const)(
		"needs no stack per call and keeps its semantics in the %s product",
		(product) => {
			expect(
				runToStdout(products[product], { env: { DEPTH: DEEPER_THAN_THE_STACK } }),
			).toBe(expected);
		},
	);
});

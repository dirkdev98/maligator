import { describe, expect, test } from "vitest";
import { effectsOf, isPure } from "../../src/compiler/effects.ts";
import { isTerminator, mayThrow, Op } from "../../src/compiler/ir.ts";
import { Effect } from "../../src/compiler/runtime-operations.ts";

function effectsWith(op: number, facts: { primitive: boolean }): number {
	return effectsOf(
		{ op: [op], a: [0], b: [0], c: [0], constantRefs: [], operands: [] },
		0,
		{
			isPrimitive: () => facts.primitive,
			mayBeString: () => true,
		},
	);
}

const describedAs = (effect: number, facts: { primitive: boolean }) => (op: number) =>
	(effectsWith(op, facts) & effect) !== 0;

const nameOf = (op: number) =>
	Object.entries(Op).find(([, code]) => code === op)?.[0] ?? String(op);

describe("the shared contract of operations", () => {
	test("one whose code tests for no exception is described as throwing none", () => {
		const silent = Object.values(Op).filter(
			(op) => !mayThrow(op) && !isTerminator(op) && op !== Op.ConstantRead,
		);
		expect(
			silent.filter(describedAs(Effect.throws, { primitive: false })).map(nameOf),
		).toEqual([]);
	});

	test("one whose earlier value stands in for a later one is described as reading no state", () => {
		const reused = Object.values(Op).filter(isPure);
		expect(
			reused
				.filter(
					describedAs(Effect.reads | Effect.writes | Effect.reenters, {
						primitive: true,
					}),
				)
				.map(nameOf),
		).toEqual([]);
	});
});

import { describe, expect, test } from "vitest";
import { builtinOf } from "../../src/compiler/builtins.ts";
import { effectsOf, isPure } from "../../src/compiler/effects.ts";
import { Op } from "../../src/compiler/ir.ts";
import { Effect, runtime } from "../../src/compiler/runtime-operations.ts";

function effectsWith(op: number, facts: { primitive: boolean }): number {
	return effectsOf(
		{ op: [op], a: [0], b: [0], c: [0], constantRefs: [], names: ["x"], operands: [] },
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
	test("only the arguments Math.floor converts can reenter program code", () => {
		const call = {
			op: [Op.BuiltinCall],
			a: [builtinOf("Math", "floor", 2)],
			b: [0],
			c: [2],
			constantRefs: [],
			names: [],
			operands: [10, 11],
		};
		expect(
			effectsOf(call, 0, {
				isPrimitive: (value) => value === 10,
				mayBeString: () => false,
			}) & Effect.reenters,
		).toBe(0);
		expect(
			effectsOf(call, 0, {
				isPrimitive: (value) => value === 11,
				mayBeString: () => false,
			}) & Effect.reenters,
		).toBe(Effect.reenters);
	});

	test("ToNumeric can reenter through an object but never through a proven Number", () => {
		const call = {
			op: [Op.Runtime],
			a: [runtime("toNumeric")],
			b: [0],
			c: [1],
			constantRefs: [],
			names: [],
			operands: [10],
		};
		expect(
			effectsOf(call, 0, {
				isPrimitive: () => false,
				mayBeString: () => false,
			}) & Effect.reenters,
		).toBe(Effect.reenters);
		expect(
			effectsOf(call, 0, {
				isPrimitive: () => true,
				mayBeString: () => false,
			}) & Effect.reenters,
		).toBe(0);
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

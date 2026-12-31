import { describe, expect, test } from "vitest";
import { orderFields } from "../../src/compiler/field-order.ts";
import type { Maker } from "../../src/compiler/field-order.ts";

const literal = (origin: string, ...names: ReadonlyArray<string>): Maker => ({
	origin,
	names,
	ordered: names.length,
	others: [],
	by: [],
	constructs: undefined,
	parent: undefined,
	isMovable: true,
	isFixed: true,
});

const constructor = (
	name: string,
	names: ReadonlyArray<string>,
	rest: Partial<Maker> = {},
): Maker => ({ ...literal(`new:${name}`, ...names), constructs: name, ...rest });

/** The names by slot of each maker, for code that reads `asked` of the first one's objects. */
function slotsOf(makers: ReadonlyArray<Maker>, asked: ReadonlyArray<string>) {
	const orders = orderFields(makers, [
		{ names: asked, origin: undefined },
		...makers.map(({ origin }) => ({ names: asked, origin })),
	]);
	return makers.map((maker) => orders.get(maker)!.names.join());
}

/** The names that each maker has to keep slots for. */
function keptBy(makers: ReadonlyArray<Maker>, asked: ReadonlyArray<string>) {
	const orders = orderFields(makers, [{ names: asked, origin: undefined }]);
	return makers.map((maker) => orders.get(maker)!.kept.join());
}

describe("the slots of fields that the same code reads", () => {
	test("are the same for objects that get their names in another order", () => {
		const makers = [literal("a", "x", "y"), literal("b", "y", "x")];
		expect(slotsOf(makers, ["x", "y"])).toEqual(["x,y", "x,y"]);
	});

	test("start with the names that the code reads", () => {
		const makers = [
			literal("a", "extra", "start", "end"),
			literal("b", "start", "end"),
			literal("c", "end", "start"),
		];
		expect(slotsOf(makers, ["start", "end"])).toEqual([
			"start,end,extra",
			"start,end",
			"start,end",
		]);
	});

	test("take no work of an object that gets its names in that order", () => {
		const makers = [literal("a", "x", "y"), literal("b", "y", "x")];
		expect(keptBy(makers, ["x", "y"])).toEqual(["", "x"]);
	});

	test("stay as they are when all objects agree on them", () => {
		const makers = [literal("a", "x", "y", "one"), literal("b", "x", "y", "two")];
		expect(keptBy(makers, ["x", "y"])).toEqual(["", ""]);
	});

	test("stay as they are when a common name first would part objects that agree", () => {
		const makers = [
			literal("scalar", "tag", "kind", "test"),
			literal("list", "tag", "kind", "create", "test"),
			literal("options", "create", "test"),
			literal("others", "create", "test", "add"),
		];
		const orders = orderFields(makers, [
			{ names: ["tag", "kind"], origin: undefined },
			{ names: ["create", "test"], origin: undefined },
		]);
		expect(makers.map((maker) => orders.get(maker)!.kept)).toEqual([[], [], [], []]);
	});

	test("are those of the parent for what its subclasses make", () => {
		const makers = [
			constructor("Node", ["end", "start"]),
			constructor("Leaf", ["end", "start", "value"], {
				by: ["Node"],
				parent: "Node",
				isMovable: false,
			}),
			literal("a", "start", "end"),
			literal("b", "start", "end"),
		];
		const [node, leaf, first] = slotsOf(makers, ["start", "end"]);
		expect(leaf).toBe(`${node},value`);
		expect(node).toBe(first);
	});

	test("follow the definitions of an object that can't keep any", () => {
		const fixed = { ...literal("b", "y", "x"), isMovable: false };
		expect(slotsOf([literal("a", "x", "y"), fixed], ["x", "y"])[1]).toBe("y,x");
	});
});

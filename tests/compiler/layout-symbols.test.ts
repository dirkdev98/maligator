import { expect, test } from "vitest";
import {
	layoutSymbols,
	MAX_LAYOUTS,
	numberLayouts,
} from "../../src/compiler/layout-symbols.ts";

/** The numbers that code finds in an object with a layout: the first, and how many. */
function rangesOf(modules: ReadonlyArray<ReadonlyArray<string>>) {
	const values = new Map(numberLayouts(modules).values);
	return (layout: string) => {
		const { number, count } = layoutSymbols(layout);
		return [values.get(number)!, values.get(count)!] as const;
	};
}

test("the range of a layout has those that go on with it and no others", () => {
	const layouts = ["type", "type,start", "type,start,end", "type,value", "start"];
	const rangeOf = rangesOf([layouts]);
	const names = (layout: string) => layout.split(",");
	for (const layout of layouts) {
		const [first, count] = rangeOf(layout);
		for (const other of layouts) {
			const goesOn = names(layout).every((name, at) => names(other)[at] === name);
			const [number] = rangeOf(other);
			expect(number >= first && number < first + count, `${other} in ${layout}`).toBe(
				goesOn,
			);
		}
	}
});

test("the numbers don't depend on the order of the modules", () => {
	const modules = [["a,b", "c"], ["a,c", "a"], ["b"]];
	expect(
		numberLayouts(modules.toReversed().map((module) => module.toReversed())),
	).toEqual(numberLayouts(modules));
});

test("no object has a layout that a full table leaves out", () => {
	const used = Array.from({ length: MAX_LAYOUTS }, (_, at) => `used${at}`);
	const rangeOf = rangesOf([used, used, ["rare,layout"]]);
	expect(rangeOf("rare,layout")).toEqual([0, 0]);
	expect(new Set(used.map((layout) => rangeOf(layout)[0])).size).toBe(MAX_LAYOUTS);
});

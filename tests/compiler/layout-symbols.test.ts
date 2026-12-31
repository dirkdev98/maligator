import { expect, test } from "vitest";
import {
	CLOSED,
	closingText,
	freeText,
	KEPT,
	layoutText,
	MADE,
} from "../../src/compiler/ir.ts";
import {
	FIRST_KEPT,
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

const kept = (...names: ReadonlyArray<string>) => layoutText([KEPT, ...names]);
const holds = (id: string) => ({ id, isOptional: false });
/** What a module asks for that makes objects with a layout. */
const made = (layout: string) => `${MADE}${layout}`;

test("an object that keeps slots for names is told from one that only has the names", () => {
	const rangeOf = rangesOf([["a", "a,b", kept("a"), made(kept("a", "b", CLOSED))]]);
	const [plain, others] = rangeOf("a");
	const [first, count] = rangeOf(kept("a"));
	expect(plain + others).toBeLessThanOrEqual(FIRST_KEPT);
	expect(first).toBeGreaterThanOrEqual(FIRST_KEPT);
	expect(count).toBe(1);
});

test("a part of a layout has the objects of every maker that goes on with it", () => {
	const makers = [kept("a", "b", "c"), kept("a", "b", "d"), kept("a", "bc"), kept("a$")];
	const rangeOf = rangesOf([[...makers, ...makers.map(made), kept("a", "b"), kept("a")]]);
	const madeBy = (layout: string) => {
		const [first, count] = rangeOf(layout);
		return makers.filter((maker) => {
			const [number] = rangeOf(maker);
			return number >= first && number < first + count;
		});
	};
	expect(madeBy(kept("a", "b"))).toEqual(makers.slice(0, 2));
	expect(madeBy(kept("a"))).toEqual(makers.slice(0, 3));
});

test("the fields of a maker take no numbers of their own", () => {
	const names = Array.from({ length: 200 }, (_, at) => `field${at}`);
	const makers = Array.from({ length: 100 }, (_, at) => kept(`first${at}`, ...names));
	const rangeOf = rangesOf([[...makers, ...makers.map(made)]]);
	for (const maker of makers) expect(rangeOf(maker)[1]).toBe(1);
});

test("the objects of a class have the layout of its parent as well", () => {
	const parent = ["a", closingText("parent", [])];
	const child = kept(...parent, "b", closingText("child", []));
	const rangeOf = rangesOf([
		[kept(...parent), made(kept(...parent)), child, made(child)],
	]);
	const [first, count] = rangeOf(kept(...parent));
	const [number] = rangeOf(child);
	expect(number).toBeGreaterThan(first);
	expect(number).toBeLessThan(first + count);
});

test("a store by a part of a layout finds no object that has a type for the field", () => {
	const plain = kept("a", "b", closingText("plain", []));
	const typed = kept("a", "b", closingText("typed", [["b", holds("plain")]]));
	const storesTo = (name: string) => kept("a", "b", freeText([name]));
	const modules = [[made(plain), storesTo("a"), storesTo("b")]];
	expect(rangesOf(modules)(storesTo("b"))[1]).toBeGreaterThan(0);
	const rangeOf = rangesOf([...modules, [made(typed)]]);
	expect(rangeOf(storesTo("a"))[1]).toBeGreaterThan(0);
	expect(rangeOf(storesTo("b"))[1]).toBe(0);
});

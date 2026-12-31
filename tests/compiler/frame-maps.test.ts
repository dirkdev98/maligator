import { expect, test } from "vitest";
import { mapFrame } from "../../src/compiler/frame-maps.ts";
import { IN_SLOT } from "../../src/compiler/regalloc.ts";

/** A function whose value `i` has slot `i` and is read last by operation `lastRead(i)`. */
function mapsOf(slots: number, operations: number, lastRead: (value: number) => number) {
	const values = Array.from({ length: operations }, (_, value) => value);
	const locations = new Int16Array(operations).fill(IN_SLOT);
	const { words, maps, of } = mapFrame(
		{
			size: slots * 8,
			from: 0,
			isTemporary: () => false,
			slotBase: 0,
			slots: {
				count: slots,
				of: Int32Array.from(values, (value) => (value < slots ? value : -1)),
			},
			regions: new Map(),
			saved: [0, 0],
			entered: [],
			returnsDouble: false,
		},
		{
			end: Int32Array.from(values, (value) => 2 * lastRead(value)),
			rangeIndex: Int32Array.from([...values, operations], (value) => 2 * value),
			ranges: Int32Array.from(
				values.flatMap((value) => [2 * value + 1, 2 * lastRead(value)]),
			),
			weight: new Float64Array(operations),
			blockWeight: Int32Array.of(1),
		},
		{ offsets: [], sites: [] },
		values.map((site) => ({ read: 2 * site, locations, site })),
	);
	const needed = (operation: number) => {
		const map = maps[of[operation]!]!;
		return values.filter((slot) => {
			const word = words - 1 - slot;
			return slot < slots && ((map[Math.floor(word / 7)] ?? 0) >> (word % 7)) & 1;
		});
	};
	return { needed, bytes: maps.reduce((sum, map) => sum + map.length, 0) };
}

test("a call needs the slots whose values it or a later operation reads", () => {
	const { needed } = mapsOf(20, 40, (value) => value + 5);
	expect(needed(0)).toEqual([]);
	expect(needed(8)).toEqual([3, 4, 5, 6, 7]);
	expect(needed(24)).toEqual([19]);
	expect(needed(25)).toEqual([]);
});

test("the maps of a large frame keep every slot that a call needs and stay smaller than the function", () => {
	const lastRead = (value: number) => value + 50;
	const { needed, bytes } = mapsOf(1000, 4000, lastRead);
	for (let operation = 0; operation < 4000; operation += 37) {
		const slots = new Set(needed(operation));
		for (let value = 0; value < Math.min(operation, 1000); value++)
			if (lastRead(value) >= operation) expect(slots).toContain(value);
	}
	expect(needed(3000)).toEqual([]);
	expect(bytes).toBeLessThan(4000);
});

import { expect, test } from "vitest";
import { BRANCH26_REACH } from "../bench/poc/publication/arm64.ts";
import {
	chooseEditTarget,
	cleanLayout,
	movedFunctions,
	nextLayout,
} from "../bench/poc/publication/layout.ts";
import type { Program } from "../bench/poc/publication/program.ts";

test.each([
	[1, 32, true, 1],
	[2, 32, false, 1],
	[3, 32, false, 0],
] as const)(
	"models relocation when the function at index %d grows by %d bytes",
	(index, delta, relocated, moved) => {
		const program: Program = {
			count: 4,
			depth: 0,
			sizes: Int32Array.of(2048, 2048, 1024, 1024),
			seeds: new Uint32Array(4),
			callStart: new Int32Array(5),
			callees: new Int32Array(),
			helperStart: new Int32Array(5),
			helperTargets: new Int32Array(),
			helperNames: [],
			callerStart: new Int32Array(5),
			callerSites: new Int32Array(),
		};
		const previous = cleanLayout(program, {
			packing: "grouped",
			groupSize: 2,
			groupAlign: 4096,
			freeBytes: 16_384,
			tailBytes: BRANCH26_REACH,
		});
		const sizes = program.sizes.slice();
		sizes[index] = sizes[index]! + delta;
		const next = nextLayout(previous, program, { ...program, sizes }, index, "relocate");
		expect(next.relocated).toBe(relocated);
		expect(
			next.layout.offsets.filter((offset, i) => offset !== previous.offsets[i]),
		).toHaveLength(moved);
		expect(movedFunctions(previous, program, index, delta, "relocate")).toBe(moved);
	},
);

test("edit targets count the slack before a veneer island as the group limit", () => {
	const count = 4;
	const program: Program = {
		count,
		depth: 0,
		sizes: Int32Array.of(1024, 1024, 1024, 1024),
		seeds: new Uint32Array(count),
		callStart: new Int32Array(count + 1),
		callees: new Int32Array(),
		helperStart: new Int32Array(count + 1),
		helperTargets: new Int32Array(),
		helperNames: [],
		callerStart: new Int32Array(count + 1),
		callerSites: new Int32Array(),
	};
	const layout = cleanLayout(program, {
		packing: "grouped",
		groupSize: 2,
		groupAlign: 4096,
		freeBytes: 16_384,
		tailBytes: BRANCH26_REACH,
	});
	expect(chooseEditTarget(layout, program)).toEqual({
		index: 1,
		size: 1024,
		groupSlack: 2048,
	});
});

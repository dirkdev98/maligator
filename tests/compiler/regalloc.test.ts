import { describe, expect, test } from "vitest";
import { arm64Elf } from "../../src/compiler/arm64/target.ts";
import { Op } from "../../src/compiler/ir.ts";
import type { FamilyIr } from "../../src/compiler/ir.ts";
import { RegClass } from "../../src/compiler/liveness.ts";
import type { Liveness } from "../../src/compiler/liveness.ts";
import {
	allocate,
	assignSlots,
	CallClass,
	lostInCalls,
	registerPool,
	DOUBLE_BASE,
	IN_SLOT,
} from "../../src/compiler/regalloc.ts";
import { x64Elf } from "../../src/compiler/x64/target.ts";

const VALUES = 300;

/** The numbers below `limit` that one seed gives, the same on every run. */
function sequence(seed: number) {
	let state = seed;
	return (limit: number) => {
		state = (Math.imul(state, 1103515245) + 12345) >>> 0;
		return (state >>> 8) % limit;
	};
}

/**
 * Values with holes in their ranges, more of them live at once than there are registers,
 * joined by jumps whose phis and arguments want one register.
 */
function randomFunction(seed: number) {
	const next = sequence(seed);
	const classes = () =>
		Uint8Array.from(
			{ length: VALUES },
			() => [RegClass.none, RegClass.general, RegClass.double][next(3)]!,
		);
	const op = new Uint8Array(VALUES).fill(Op.Add);
	const a = new Int32Array(VALUES);
	const b = new Int32Array(VALUES);
	const c = new Int32Array(VALUES);
	const blockStart: Array<number> = [];
	const operands: Array<number> = [];
	for (let start = 20; start < VALUES - 20; start += 20 + next(10)) {
		const phis = 1 + next(4);
		op.fill(Op.Phi, start, start + phis);
		for (const jump of [start - 1, start + 12]) {
			op[jump] = Op.Jump;
			a[jump] = blockStart.length;
			b[jump] = operands.length;
			c[jump] = phis;
			for (let entry = 0; entry < phis; entry++) operands.push(next(jump));
		}
		blockStart.push(start);
	}
	blockStart.push(VALUES);
	const end = new Int32Array(VALUES).fill(-1);
	const rangeIndex = new Int32Array(VALUES + 1);
	const ranges: Array<number> = [];
	for (let value = 0; value < VALUES; value++) {
		let from = 2 * value + 1;
		for (let count = next(4); count > 0 && from < 2 * VALUES - 80; count--) {
			const to = 2 * Math.ceil(from / 2) + 2 * next(20);
			ranges.push(from, to);
			end[value] = to;
			from = to + 2 + 2 * next(15);
		}
		rangeIndex[value + 1] = ranges.length;
	}
	const live: Liveness = {
		end,
		rangeIndex,
		ranges: Int32Array.from(ranges),
		weight: Float64Array.from({ length: VALUES }, () => 1 + next(100)),
		blockWeight: new Int32Array(blockStart.length - 1).fill(1),
	};
	const ir = {
		length: VALUES,
		op,
		a,
		b,
		c,
		blocks: blockStart.length - 1,
		blockStart: Int32Array.from(blockStart),
		operands: Int32Array.from(operands),
	} as Partial<FamilyIr> as FamilyIr;
	return {
		ir,
		live,
		regClass: classes(),
		shadowClass: classes(),
		mayCall: Uint8Array.from({ length: VALUES }, () => {
			const kind = next(12);
			return kind < 2 ? kind + 1 : CallClass.none;
		}),
	};
}

describe.each([
	["arm64", arm64Elf.registers],
	["x64", x64Elf.registers],
])("the allocation for %s", (_, registers) => {
	const allocations = Array.from({ length: 200 }, (_, seed) => {
		const { ir, live, regClass, shadowClass, mayCall } = randomFunction(seed + 1);
		const { location, shadow } = allocate(ir, live, regClass, mayCall, registers, {
			shadowClass,
		});
		const { rangeIndex, ranges } = live;
		const held = [location, shadow].flatMap((places) =>
			Array.from(places, (at, value) => ({
				at,
				value,
				ranges: ranges.subarray(rangeIndex[value], rangeIndex[value + 1]),
			})).filter(({ at }) => at >= 0),
		);
		const inSlots = [...location, ...shadow].filter((at) => at === IN_SLOT).length;
		return { seed, held, inSlots, mayCall };
	});

	test("never places two values that are live together in one register", () => {
		const problems: Array<string> = [];
		for (const { seed, held } of allocations) {
			const holder = new Map<string, number>();
			for (const { at, value, ranges } of held)
				for (let index = 0; index < ranges.length; index += 2)
					for (
						let position = ranges[index]!;
						position <= ranges[index + 1]!;
						position++
					) {
						const place = `${at} at ${position}`;
						const other = holder.get(place);
						if (other !== undefined)
							problems.push(`seed ${seed}: v${other} and v${value} hold ${place}`);
						holder.set(place, value);
					}
		}
		expect(problems).toEqual([]);
		expect(allocations.every(({ inSlots }) => inSlots > 0)).toBe(true);
	});

	test("never keeps a value across a call in a register that the call may change", () => {
		const lost = allocations.flatMap(({ seed, held, mayCall }) =>
			held
				.filter(
					({ at, ranges }) =>
						!(at < DOUBLE_BASE
							? registers.general.kept.includes(at)
							: registers.double.kept.includes(at - DOUBLE_BASE)) &&
						mayCall.some(
							(calls, index) =>
								calls === CallClass.call &&
								ranges.some(
									(from, pair) =>
										pair % 2 === 0 && from <= 2 * index && ranges[pair + 1]! > 2 * index,
								),
						),
				)
				.map(({ value }) => `seed ${seed}: v${value}`),
		);
		expect(lost).toEqual([]);
	});

	test("uses a volatile double across a miss and for an operand that dies at an ordinary call", () => {
		const length = 5;
		const ir = {
			length,
			op: new Uint8Array(length).fill(Op.Add),
			blocks: 1,
			blockStart: Int32Array.of(0, length),
		} as Partial<FamilyIr> as FamilyIr;
		const live: Liveness = {
			end: Int32Array.of(4, -1, 8, -1, -1),
			rangeIndex: Int32Array.of(0, 2, 2, 4, 4, 4),
			ranges: Int32Array.of(1, 4, 5, 8),
			weight: Float64Array.of(1, 0, 1, 0, 0),
			blockWeight: Int32Array.of(1),
		};
		const classes = Uint8Array.of(
			RegClass.double,
			RegClass.none,
			RegClass.double,
			RegClass.none,
			RegClass.none,
		);
		const calls = Uint8Array.of(
			CallClass.none,
			CallClass.miss,
			CallClass.call,
			CallClass.none,
			CallClass.none,
		);
		const { location } = allocate(ir, live, classes, calls, registers);
		expect(lostInCalls(registers, location[0]!)).toBe(true);
		expect(location[2]).toBe(location[0]);
	});
});

test("a frame has a slot per value live at once, and a result never takes its operand's", () => {
	const PARAMETERS = [0, 3, 4];
	for (let seed = 1; seed <= 200; seed++) {
		const { live, regClass } = randomFunction(seed);
		const inSlot = (value: number) =>
			PARAMETERS.includes(value) || regClass[value] !== RegClass.none;
		const { count, of } = assignSlots(live, inSlot, PARAMETERS);
		const values = Array.from(of.keys()).filter(inSlot);
		const liveInSlots = (at: number) =>
			values.filter(
				(value) =>
					(value === at || PARAMETERS.includes(value) || value < at) &&
					(value === at || live.end[value]! >= 2 * at),
			);
		let most = 0;
		for (const at of values) {
			const held = liveInSlots(at);
			const slots = held.map((value) => of[value]!);
			expect(new Set(slots).size, `seed ${seed} at v${at}`).toBe(held.length);
			most = Math.max(most, held.length);
		}
		expect(count, `seed ${seed}`).toBe(most);
	}
});

test("a reserved scratch bars a dying operand and a newly defined value even with a placement hint", () => {
	const length = 6;
	const ir = {
		length,
		op: new Uint8Array(length).fill(Op.Add),
		blocks: 1,
		blockStart: Int32Array.of(0, length),
	} as Partial<FamilyIr> as FamilyIr;
	const live: Liveness = {
		end: Int32Array.of(4, -1, 6, 8, -1, -1),
		rangeIndex: Int32Array.of(0, 2, 2, 4, 6, 6, 6),
		ranges: Int32Array.of(1, 4, 5, 6, 7, 8),
		weight: Float64Array.of(3, 0, 10, 4, 0, 0),
		blockWeight: Int32Array.of(1),
	};
	const register = 7;
	const registers = {
		general: registerPool([register], []),
		double: registerPool([], []),
	};
	const { location } = allocate(
		ir,
		live,
		Uint8Array.of(
			RegClass.general,
			RegClass.none,
			RegClass.general,
			RegClass.general,
			RegClass.none,
			RegClass.none,
		),
		new Uint8Array(length),
		registers,
		{
			preferred: new Int16Array(length).fill(register),
			reservedGeneral: { register, before: Int32Array.of(0, 0, 0, 1, 1, 1, 1) },
		},
	);
	expect(location[0]).toBe(IN_SLOT);
	expect(location[2]).toBe(IN_SLOT);
	expect(location[3]).toBe(register);
});

/** Where values that are read last at `end` go when there is one register, number 7. */
function placeInOne(values: ReadonlyArray<{ end: number; weight: number } | undefined>) {
	const { length } = values;
	const isUsed = (value: number) => values[value] !== undefined;
	const all = values.map((_, value) => value);
	const live: Liveness = {
		end: Int32Array.from(values, (value) => (value === undefined ? -1 : 2 * value.end)),
		rangeIndex: Int32Array.from(
			[...all, length],
			(value) => 2 * all.slice(0, value).filter(isUsed).length,
		),
		ranges: Int32Array.from(
			values.flatMap((value, index) =>
				value === undefined ? [] : [2 * index + 1, 2 * value.end],
			),
		),
		weight: Float64Array.from(values, (value) => value?.weight ?? 0),
		blockWeight: Int32Array.of(1),
	};
	const { location } = allocate(
		{
			length,
			op: new Uint8Array(length).fill(Op.Add),
			blocks: 1,
			blockStart: Int32Array.of(0, length),
		} as Partial<FamilyIr> as FamilyIr,
		live,
		Uint8Array.from(values, (value) =>
			value === undefined ? RegClass.none : RegClass.general,
		),
		new Uint8Array(length),
		{ general: registerPool([7], []), double: registerPool([], []) },
	);
	return [...location].filter((_, value) => isUsed(value));
}

test("a value that is read little for its length leaves the register to short ones", () => {
	// The first is read five times at the end, and each of the others twice right away.
	const short = Array.from({ length: 5 }, (_, at) => [
		{ end: 2 * at + 2, weight: 2 },
		undefined,
	]).flat();
	const [long, ...others] = placeInOne([{ end: 11, weight: 5 }, ...short, undefined]);
	expect(long).toBe(IN_SLOT);
	expect(others).toEqual(others.map(() => 7));
});

test("values that are used as often as each other don't take turns to evict each other", () => {
	const values = Array.from({ length: 9 }, (_, at) => ({ end: at + 3, weight: 2 }));
	expect(placeInOne([...values, undefined, undefined, undefined])).toEqual([
		7,
		IN_SLOT,
		IN_SLOT,
		7,
		IN_SLOT,
		IN_SLOT,
		7,
		IN_SLOT,
		IN_SLOT,
	]);
});

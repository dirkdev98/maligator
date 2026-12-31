import type { FamilyAnalysis } from "./analysis.ts";
import { Op } from "./ir.ts";
import type { FamilyIr } from "./ir.ts";
import type { Liveness } from "./liveness.ts";
import type { RegionalHomes } from "./loop-homes.ts";
import { IN_SLOT, withoutGeneral } from "./regalloc.ts";
import type { Allocation, RegisterFile } from "./regalloc.ts";
import type { SiteLayout } from "./sites.ts";

/**
 * How many times the code of a function has to ask for the address of its sites' state before
 * a register of its own is worth saving and restoring one.
 */
const LEAST_USES = 2;

/**
 * What a value that lives in the frame costs per read, next to a load of the address: it is
 * written there as well, and the loops that values are in say more about how often they are
 * read than the ones around a site do, which may be on a path that is never taken.
 */
const COST_OF_SLOT = 2;

/** Whether operation `index`, which has a site, only asks for its state where it misses. */
function leavesStateAlone(ir: FamilyIr, index: number): boolean {
	switch (ir.op[index]) {
		case Op.GetNamed:
			return ir.names[ir.b[index]!] === "length";
		case Op.GetElement:
		case Op.UnitElement:
		case Op.ViewRead:
		case Op.LengthRead:
		case Op.MathCall:
			return true;
		default:
			return false;
	}
}

/**
 * How often the code of a function asks for the address of its sites' state where nothing
 * misses, in the unit of `Liveness.weight`. The reads of `known` methods don't.
 */
export function usesOfState(
	analysis: FamilyAnalysis,
	sites: SiteLayout,
	known: ReadonlyArray<ReadonlyMap<number, unknown>>,
): number {
	const { ir, blockOf } = analysis;
	const { blockWeight } = analysis.liveness;
	let uses = 0;
	for (const index of sites.state.keys())
		if (!leavesStateAlone(ir, index) && !known.some((reads) => reads.has(index)))
			uses += blockWeight[blockOf[index]!]!;
	return uses;
}

/** How often code reads what an allocation left in the frame. */
function readsOfSlots({ location, shadow }: Allocation, { weight }: Liveness): number {
	let reads = 0;
	for (let value = 0; value < location.length; value++) {
		if (location[value] === IN_SLOT) reads += weight[value]!;
		if (shadow[value] === IN_SLOT) reads += weight[value]!;
	}
	return reads;
}

/** The least often that code reads what one of `registers` holds. */
function leastHeld(
	{ location, shadow }: Allocation,
	{ weight }: Liveness,
	registers: ReadonlyArray<number>,
): number {
	const held = new Map(registers.map((register) => [register, 0]));
	for (const locations of [location, shadow])
		for (let value = 0; value < locations.length; value++) {
			const reads = held.get(locations[value]!);
			if (reads !== undefined) held.set(locations[value]!, reads + weight[value]!);
		}
	return Math.min(...held.values());
}

/**
 * Allocates with `place`, and gives the address of the function's site state a register for the
 * whole body when that costs the values less than the `uses` of it save. It has to be one that
 * calls leave alone. `registers` is what other versions of the body may use besides.
 */
export function placeWithState(
	place: (registers: RegisterFile) => Allocation,
	registers: RegisterFile,
	live: Liveness,
	uses: number,
): {
	allocation: Allocation;
	registers: RegisterFile;
	stateHome: number | undefined;
} {
	const allocation = place(registers);
	const { kept } = registers.general;
	const last = kept.at(-1);
	if (uses <= LEAST_USES || last === undefined)
		return { allocation, registers, stateHome: undefined };
	const free = kept.find((register) => !allocation.savedGeneral.includes(register));
	if (free !== undefined)
		return { allocation, registers: withoutGeneral(registers, free), stateHome: free };
	// What the registers hold can seldom move together, so the least that one of them holds
	// tells whether it is worth allocating again.
	if (COST_OF_SLOT * leastHeld(allocation, live, kept) >= uses)
		return { allocation, registers, stateHome: undefined };
	const others = withoutGeneral(registers, last);
	const without = place(others);
	const costs = readsOfSlots(without, live) - readsOfSlots(allocation, live);
	return COST_OF_SLOT * costs < uses
		? { allocation: without, registers: others, stateHome: last }
		: { allocation, registers, stateHome: undefined };
}

/** Whether the values and the loops of a body leave some register alone that calls keep. */
export function leavesKept(
	registers: RegisterFile,
	homes: RegionalHomes | undefined,
	{ savedGeneral }: Allocation,
): boolean {
	return registers.general.kept.some(
		(register) =>
			((homes?.saved ?? 0) & (1 << register)) === 0 && !savedGeneral.includes(register),
	);
}

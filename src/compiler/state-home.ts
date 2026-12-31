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

/** The one of `registers` whose values code reads the least often, and how often that is. */
function leastRead(
	{ location, shadow }: Allocation,
	{ weight }: Liveness,
	registers: ReadonlyArray<number>,
): { readonly register: number; readonly reads: number } {
	const held = new Map(registers.map((register) => [register, 0]));
	for (const locations of [location, shadow])
		for (let value = 0; value < locations.length; value++) {
			const reads = held.get(locations[value]!);
			if (reads !== undefined) held.set(locations[value]!, reads + weight[value]!);
		}
	let register = registers[0]!;
	for (const [other, reads] of held) if (reads <= held.get(register)!) register = other;
	return { register, reads: held.get(register)! };
}

/** The allocation with what it has in `register` in the frame instead. */
function movedToFrame(allocation: Allocation, register: number): Allocation {
	const moved = (locations: Int16Array) =>
		locations.map((at) => (at === register ? IN_SLOT : at));
	return {
		...allocation,
		location: moved(allocation.location),
		shadow: moved(allocation.shadow),
		savedGeneral: allocation.savedGeneral.filter((other) => other !== register),
	};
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
	if (uses <= LEAST_USES || kept.length === 0)
		return { allocation, registers, stateHome: undefined };
	const free = kept.find((register) => !allocation.savedGeneral.includes(register));
	if (free !== undefined)
		return { allocation, registers: withoutGeneral(registers, free), stateHome: free };
	const { register, reads } = leastRead(allocation, live, kept);
	return COST_OF_SLOT * reads < uses
		? {
				allocation: movedToFrame(allocation, register),
				registers: withoutGeneral(registers, register),
				stateHome: register,
			}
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

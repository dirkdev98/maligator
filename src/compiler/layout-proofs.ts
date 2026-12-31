import { FamilyAnalysis } from "./analysis.ts";
import { FOLLOWS, mayKnowMethod, STARTS_BLOCK } from "./cells.ts";
import { dominates } from "./dominators.ts";
import { firstBlock, homeFinder } from "./homes.ts";
import {
	hasLoop,
	isConstant,
	layoutText,
	Op,
	PRIVATE_FIELD,
	takesCell,
	toGraph,
} from "./ir.ts";
import type { FamilyIr } from "./ir.ts";
import { layoutFinder, mayHaveLayout, THIS } from "./layouts.ts";
import type { ExpectedLayout } from "./layouts.ts";
import { Effect, runtimeEffects } from "./runtime-operations.ts";
import { borrowedSites, isOnInstance } from "./sites.ts";
import { callsCharCodeAt, placeOf } from "./views.ts";

/** The accesses on `this`, whose reads are all of one value, go by this instead of one. */
const RECEIVER = -1;

/** Methods that a call most likely does right where it is. */
const HAS_OWN_CODE: ReadonlySet<string> = new Set(["pop", "push"]);

/** What may end a proof, as most operations don't and a function has many. */
const MAY_END = new Uint8Array(256);
for (const op of [
	Op.Call,
	Op.CallValue,
	Op.CallMethod,
	Op.AccessorCall,
	Op.GuardedCallValue,
	Op.GuardedCallMethod,
	Op.SetGlobal,
	Op.ModuleInitialize,
	Op.Runtime,
])
	MAY_END[op] = 1;

/**
 * Whether what comes after an operation can't count on a proof from before it: its usual way
 * runs something that may change any object. Another operation may do so where it misses, and
 * takes the proof away there.
 */
function endsProofs(ir: FamilyIr, index: number): boolean {
	switch (ir.op[index]) {
		case Op.CallMethod: {
			const method = ir.a[index]!;
			return ir.op[method] !== Op.GetNamed || !HAS_OWN_CODE.has(ir.names[ir.b[method]!]!);
		}
		case Op.Runtime:
			if (callsCharCodeAt(ir, index)) return false;
			return (runtimeEffects(ir.a[index]!) & (Effect.reenters | Effect.writes)) !== 0;
		default:
			return true;
	}
}

/**
 * Per block, the point since which nothing has ended a proof on any way there: an operation,
 * or ~block for the start of a block where several of them meet.
 */
function sinceWhen(
	ir: FamilyIr,
	{ predecessors: edges }: FamilyAnalysis,
): { readonly entry: Int32Array; readonly ends: ReadonlyArray<number> } {
	const { predecessorStart, predecessors } = edges;
	const ends: Array<number> = [];
	const last = new Int32Array(ir.blocks).fill(-1);
	for (let block = 0; block < ir.blocks; block++)
		for (let index = ir.blockStart[block]!; index < ir.blockStart[block + 1]!; index++)
			if (MAY_END[ir.op[index]!] !== 0 && endsProofs(ir, index)) {
				ends.push(index);
				last[block] = index;
			}
	const entry = new Int32Array(ir.blocks).fill(UNSEEN);
	entry[0] = ~0;
	for (let changed = true; changed;) {
		changed = false;
		for (let block = 1; block < ir.blocks; block++) {
			if (entry[block] === ~block) continue;
			let since = UNSEEN;
			for (let at = predecessorStart[block]!; at < predecessorStart[block + 1]!; at++) {
				const from = predecessors[at]!;
				const end = ir.blockStart[from + 1]! - 1;
				// What threw may have run anything first.
				const threw = ir.op[end] === Op.Check && ir.c[end] === block;
				const left = threw ? ~block : last[from]! >= 0 ? last[from]! : entry[from]!;
				if (left === UNSEEN || left === since) continue;
				since = since === UNSEEN ? left : ~block;
			}
			if (since === entry[block]) continue;
			// One that had another point before has two now.
			entry[block] = entry[block] === UNSEEN ? since : ~block;
			changed = true;
		}
	}
	return { entry, ends };
}

const UNSEEN = 0x7fffffff;

/**
 * One look at the layout of an object for the accesses of its fields that follow. What the
 * module knows of the objects that get somewhere says which layout they most likely have, and
 * where one has it, each of its fields is at a place that is known now.
 *
 * It holds until something runs that may change any object, so the accesses between two such
 * points share a proof. A look costs no more than an access saves by it.
 */
export function proveLayouts(
	ir: FamilyIr,
	expected: ReadonlyArray<ExpectedLayout>,
): FamilyIr {
	// A resumption has none of what the call computed.
	if (expected.length === 0 || ir.op[0] === Op.Resuming) return ir;
	// A constructor finds its object before that has the fields, so nothing is expected of it.
	const isConstructor = !expected.some(({ place }) => place === THIS);
	// A fast version of a loop waits for what the sites of the loop as it was learn, and an
	// access by a proof teaches its site nothing.
	const teaches = new Set(borrowedSites(ir).values());
	const accesses = new Map<number, Array<number>>();
	for (let index = 0; index < ir.length; index++) {
		if (!takesCell(ir, index) || teaches.has(index)) continue;
		const value = ir.a[index]!;
		if (isConstructor && isOnInstance(ir, value)) continue;
		if (!mayHaveLayout(ir, value)) continue;
		const key = ir.op[value] === Op.This ? RECEIVER : value;
		const known = accesses.get(key);
		if (known === undefined) accesses.set(key, [index]);
		else known.push(index);
	}
	const nameOf = (access: number) => ir.names[ir.b[access]!]!;
	const layoutOf = layoutFinder(expected);
	/** The accesses that a layout serves, with its names and where each of them is in it. */
	const served = new Map<
		number,
		{ names: ReadonlyArray<string>; slots: Map<string, number>; found: Array<number> }
	>();
	// One access pays for a look only when that is outside a loop that the access is in.
	const least = hasLoop(ir) ? 1 : 2;
	for (const [key, every] of accesses) {
		if (every.length < least) continue;
		const all = every.filter(
			(access) => ir.op[access] !== Op.GetNamed || !mayKnowMethod(ir, access),
		);
		if (all.length < least) continue;
		const names = [...new Set(all.map(nameOf))];
		const place = key === RECEIVER || isOnInstance(ir, key) ? THIS : placeOf(ir, key);
		const layout = layoutOf(place, names);
		if (layout === undefined) continue;
		const slots = new Map(layout.map((name, slot) => [name, slot]));
		slots.delete(PRIVATE_FIELD);
		const found = all.filter((access) => slots.has(nameOf(access)));
		if (found.length >= least) served.set(key, { names: layout, slots, found });
	}
	if (served.size === 0) return ir;

	const analysis = FamilyAnalysis.begin(ir, "optimize");
	const { blockOf, dominators } = analysis;
	const { entry, ends } = sinceWhen(ir, analysis);
	/** The point since which nothing ended a proof at an operation. */
	const sinceAt = (index: number): number => {
		const block = blockOf[index]!;
		const start = ir.blockStart[block]!;
		let low = 0;
		for (let high = ends.length; low < high;) {
			const middle = (low + high) >> 1;
			if (ends[middle]! < index) low = middle + 1;
			else high = middle;
		}
		return low > 0 && ends[low - 1]! >= start ? ends[low - 1]! : entry[block]!;
	};
	const homeOf = homeFinder(ir, analysis);
	const found: Array<{
		key: number;
		before: number;
		layout: string;
		inside: ReadonlyArray<number>;
	}> = [];
	for (const [key, { names, slots, found: all }] of served) {
		const groups = new Map<number, Array<number>>();
		for (const access of all) {
			const since = sinceAt(access);
			const group = groups.get(since);
			if (group === undefined) groups.set(since, [access]);
			else group.push(access);
		}
		for (const [since, group] of groups) {
			const starts = since < 0 ? ~since : firstBlock(ir, analysis, since);
			const has = key === RECEIVER ? 0 : firstBlock(ir, analysis, key);
			// Both dominate every access, so the later one is the one with the higher number.
			const from = Math.max(starts, has);
			const home = homeOf(group, from);
			if (home < 0) continue;
			const inside = group.filter((access) =>
				dominates(dominators, home, blockOf[access]!),
			);
			let fields = 0;
			for (const access of inside)
				fields = Math.max(fields, slots.get(nameOf(access))! + 1);
			found.push({
				key,
				before: placeIn(ir, home, inside, Math.max(key, since)),
				layout: layoutText(names.slice(0, fields)),
				inside,
			});
		}
	}
	if (found.length === 0) {
		analysis.handOver();
		return ir;
	}
	const graph = toGraph(ir);
	const add = (op: number, a: number, b: number, position: number): number => {
		graph.a.push(a);
		graph.b.push(b);
		graph.c.push(0);
		graph.position.push(position);
		return graph.op.push(op) - 1;
	};
	const texts = new Map<string, number>();
	const changed: Array<number> = [];
	// The last first, so that what comes before the others stays in its place.
	found.sort((left, right) => right.before - left.before);
	for (const { key, before, layout, inside } of found) {
		let text = texts.get(layout);
		if (text === undefined) texts.set(layout, (text = graph.names.push(layout) - 1));
		const position = ir.position[before]!;
		const value = key === RECEIVER ? add(Op.This, 0, 0, position) : key;
		const proof = add(Op.Layout, value, text, position);
		const block = blockOf[before]!;
		graph.blocks[block]!.splice(
			before - ir.blockStart[block]!,
			0,
			...(key === RECEIVER ? [value, proof] : [proof]),
		);
		for (const access of inside) {
			graph.a[access] = proof;
			changed.push(access);
		}
	}
	const proven = analysis.layOut(graph, undefined, changed);
	analysis.replace(proven).handOver();
	return proven;
}

/**
 * The operation of block `home` that a proof comes before: the first of its accesses there, or
 * else the end of the block, which leaves the proof the shortest way to go. `after` is the last
 * operation that it has to follow.
 */
function placeIn(
	ir: FamilyIr,
	home: number,
	inside: ReadonlyArray<number>,
	after: number,
): number {
	const start = ir.blockStart[home]!;
	const end = ir.blockStart[home + 1]! - 1;
	if (inside[0]! >= start && inside[0]! <= end) return inside[0]!;
	if (ir.op[end] !== Op.Branch && ir.op[end] !== Op.Check) return end;
	// The operation that may throw comes right before its `Check`, and a branch is fused with
	// the test right before it, and that with what it follows.
	let before = end;
	do {
		do before--;
		while (before > after && before >= start && isConstant(ir.op[before]!));
		if (before <= after || before < start || STARTS_BLOCK.has(ir.op[before]!)) {
			before++;
			// The results of a call are all read right after it.
			while (ir.op[before] === Op.Element) before++;
			return before;
		}
	} while (FOLLOWS.has(ir.op[before]!));
	return before;
}

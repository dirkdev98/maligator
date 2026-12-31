import { FamilyAnalysis } from "./analysis.ts";
import { FOLLOWS, mayKnowMethod, STARTS_BLOCK } from "./cells.ts";
import { dominates } from "./dominators.ts";
import { firstBlock, homeFinder } from "./homes.ts";
import {
	fieldTypes,
	freeText,
	hasLoop,
	isClosedLayout,
	isConstant,
	KEPT,
	layoutNames,
	layoutText,
	Op,
	PRIVATE_FIELD,
	takesCell,
	toGraph,
	writesBy,
} from "./ir.ts";
import type { FamilyIr } from "./ir.ts";
import { layoutFinder, mayHaveLayout, THIS, typesExpected } from "./layouts.ts";
import type { ExpectedLayout, Layout } from "./layouts.ts";
import { Effect, runtime, runtimeEffects } from "./runtime-operations.ts";
import { borrowedSites, isOnInstance } from "./sites.ts";
import { callsCharCodeAt, placeOf } from "./views.ts";

/** The layout that a call passes on what it knows of its receiver for, if it asks for one. */
function receivedBy({ op, a, callees }: FamilyIr, call: number): string | undefined {
	if (op[call] !== Op.GuardedCallMethod) return undefined;
	const callee = callees[a[call]!]!;
	return callee.kind === "symbol" ? callee.direct?.receives : undefined;
}

/** The accesses on `this`, whose reads are all of one value, go by this instead of one. */
const RECEIVER = -1;

const NEW_RECEIVER = runtime("newReceiver");

/** Whether a value is the object of a constructor whose body is here too. */
const isNew = (ir: FamilyIr, value: number): boolean =>
	ir.op[value] === Op.Runtime && ir.a[value] === NEW_RECEIVER;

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
 * points share a proof. A look costs no more than an access saves by it. For slots that the
 * object keeps it holds for as long as the value lives, and one that came with the call, for
 * `receives`, is no look at all.
 */
export function proveLayouts(
	ir: FamilyIr,
	expected: ReadonlyArray<ExpectedLayout>,
	receives?: string,
): FamilyIr {
	// A resumption has none of what the call computed.
	if (expected.length === 0 || ir.op[0] === Op.Resuming) return ir;
	// A constructor finds its object before that has the fields, so nothing is expected of it.
	const isConstructor = !expected.some(({ place }) => place === THIS);
	const accesses = new Map<number, Array<number>>();
	/** Per value, the calls of its methods that ask for its layout. */
	const calls = new Map<number, Array<number>>();
	for (let index = 0; index < ir.length; index++) {
		if (receivedBy(ir, index) !== undefined) {
			const value = ir.operands[ir.b[index]! + 1]!;
			if (ir.op[value] === Op.This || !mayHaveLayout(ir, value)) continue;
			const known = calls.get(value);
			if (known === undefined) calls.set(value, [index]);
			else known.push(index);
			if (!accesses.has(value)) accesses.set(value, []);
			continue;
		}
		if (!takesCell(ir, index)) continue;
		const value = ir.a[index]!;
		if (isConstructor && isOnInstance(ir, value)) continue;
		// A store into an object that is new here gives it the field.
		if (ir.op[index] !== Op.GetNamed && isNew(ir, value)) continue;
		if (!mayHaveLayout(ir, value)) continue;
		const key = ir.op[value] === Op.This ? RECEIVER : value;
		const known = accesses.get(key);
		if (known === undefined) accesses.set(key, [index]);
		else known.push(index);
	}
	const nameOf = (access: number) => ir.names[ir.b[access]!]!;
	const layoutOf = layoutFinder(expected);
	const types = typesExpected(expected);
	/** The accesses that a layout serves, with its names and where each of them is in it. */
	const knows = (layout: string, asked: string) =>
		layout === asked || layout.startsWith(`${asked},`);
	const served = new Map<
		number,
		{
			names: ReadonlyArray<string>;
			slots: Map<string, number>;
			found: Array<number>;
			passed: ReadonlyArray<number>;
		}
	>();
	/** The values that have the layout that the type of their field says, by their proofs. */
	const typed = new Set<number>();
	/** What the type of the field that a value was read from says. */
	const typeOf = (key: number): Layout | undefined => {
		// A `Check` behind the read leaves no place where every way has the value.
		if (key === RECEIVER || ir.op[key] !== Op.GetNamed || ir.op[key + 1] === Op.Check)
			return;
		const from = ir.a[key]!;
		const holder = served.get(ir.op[from] === Op.This ? RECEIVER : from);
		if (holder?.found.includes(key) !== true) return;
		const type = fieldTypes(layoutText(holder.names)).get(nameOf(key));
		return type === undefined ? undefined : types.get(type.id);
	};
	// A fast version of a loop waits for what the sites of the loop as it was learn, and an
	// access by a proof teaches its site nothing. No site learns a store to a typed field.
	const teaches = new Set(borrowedSites(ir).values());
	// One access pays for a look only when that is outside a loop that the access is in.
	const least = hasLoop(ir) ? 1 : 2;
	for (const [key, every] of accesses) {
		const isPassed = key === RECEIVER && receives !== undefined;
		const type = typeOf(key);
		const stores = every.some((access) => ir.op[access] !== Op.GetNamed);
		const asking = calls.get(key) ?? [];
		let fewest =
			type !== undefined && asking.length > 0
				? 0
				: isPassed || type !== undefined || stores
					? 1
					: least;
		if (every.length < fewest) continue;
		const all = every.filter(
			(access) => ir.op[access] !== Op.GetNamed || !mayKnowMethod(ir, access),
		);
		if (all.length < fewest) continue;
		const names = [...new Set(all.map(nameOf))];
		const place = key === RECEIVER || isOnInstance(ir, key) ? THIS : placeOf(ir, key);
		const layout = isPassed ? receives.split(",") : (type ?? layoutOf(place, names));
		if (layout === undefined) continue;
		const slots = new Map(
			layoutNames(layoutText(layout)).map((name, slot) => [name, slot]),
		);
		slots.delete(PRIVATE_FIELD);
		const fields = fieldTypes(layoutText(layout));
		const found = all.filter(
			(access) =>
				slots.has(nameOf(access)) &&
				(!teaches.has(access) ||
					(ir.op[access] !== Op.GetNamed && fields.has(nameOf(access)))),
		);
		if (stores && !isPassed && type === undefined) {
			// No site remembers a field with a type, so a store to one always pays for a look.
			if (
				!found.some(
					(access) => ir.op[access] !== Op.GetNamed && fields.has(nameOf(access)),
				)
			)
				fewest = least;
		}
		if (found.length < fewest) continue;
		const text = layoutText(layout);
		const passed = asking.filter((call) => knows(text, receivedBy(ir, call)!));
		if (found.length + passed.length === 0) continue;
		served.set(key, { names: layout, slots, found, passed });
		if (type !== undefined) typed.add(key);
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
		isTyped?: true;
	}> = [];
	for (const [key, { names, slots, found: accessed, passed }] of served) {
		const all =
			passed.length === 0
				? accessed
				: [...accessed, ...passed].sort((left, right) => left - right);
		if (typed.has(key)) {
			found.push({
				key,
				before: key + 1,
				layout: layoutText(names),
				inside: all,
				isTyped: true,
			});
			continue;
		}
		if (names[0] === KEPT) {
			const isPassed = key === RECEIVER && receives !== undefined;
			const whole = layoutText(names);
			const isClosed = isClosedLayout(whole);
			const from = key === RECEIVER ? 0 : firstBlock(ir, analysis, key);
			let left: ReadonlyArray<number> = all;
			while (left.length > 0) {
				// What came with the call costs next to nothing, so that pays from the first access.
				const home = homeOf(left, from, undefined, isPassed ? 1 : undefined);
				if (home < 0) break;
				const inside = left.filter((access) =>
					dominates(dominators, home, blockOf[access]!),
				);
				let last = 0;
				for (const access of inside)
					if (takesCell(ir, access)) last = Math.max(last, names.indexOf(nameOf(access)));
				// All of it when the value can be passed on to where it is asked for, or for what the
				// types of its fields say. No store goes by less, since those are for it to keep.
				const isWhole =
					key === RECEIVER ||
					inside.some((access) => !takesCell(ir, access)) ||
					(isClosed &&
						inside.some((access) => typed.has(access) || ir.op[access] !== Op.GetNamed));
				const stored = inside.filter(
					(access) =>
						takesCell(ir, access) &&
						ir.op[access] !== Op.GetNamed &&
						writesBy(whole, nameOf(access)),
				);
				const asked = isWhole
					? names
					: [
							...names.slice(0, last + 1),
							...(stored.length === 0
								? []
								: [freeText([...new Set(stored.map(nameOf))].sort())]),
						];
				found.push({
					key,
					before: placeIn(ir, home, inside, key),
					layout: layoutText(asked),
					inside,
				});
				left = left.filter((access) => !inside.includes(access));
			}
			continue;
		}
		const groups = new Map<number, Array<number>>();
		for (const access of accessed) {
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
	const add = (op: number, a: number, b: number, position: number, c = 0): number => {
		graph.a.push(a);
		graph.b.push(b);
		graph.c.push(c);
		graph.position.push(position);
		return graph.op.push(op) - 1;
	};
	const texts = new Map<string, number>();
	const changed: Array<number> = [];
	// The last first, so that what comes before the others stays in its place.
	// What a read finds is looked at right behind it, so that comes last of those at one place.
	found.sort(
		(left, right) =>
			right.before - left.before ||
			Number(left.isTyped === true) - Number(right.isTyped === true),
	);
	for (const { key, before, layout, inside, isTyped } of found) {
		let text = texts.get(layout);
		if (text === undefined) texts.set(layout, (text = graph.names.push(layout) - 1));
		const position = ir.position[before]!;
		const value = key === RECEIVER ? add(Op.This, 0, 0, position) : key;
		const isPassed = key === RECEIVER && layout === receives;
		const proof = add(Op.Layout, value, text, position, isTyped ? 2 : Number(isPassed));
		const block = blockOf[before]!;
		graph.blocks[block]!.splice(
			before - ir.blockStart[block]!,
			0,
			...(key === RECEIVER ? [value, proof] : [proof]),
		);
		for (const access of inside) {
			if (takesCell(ir, access)) graph.a[access] = proof;
			else graph.operands[ir.b[access]! + 1] = proof;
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

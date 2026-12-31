import { ORDINARY_SHAPED_FIELDS } from "./abi.ts";
import { PRIVATE_FIELD } from "./ir.ts";

/**
 * Where the objects of different makers keep the fields that the same code reads. Without a say
 * in it an object has its fields in the order in which it got them, so two makers that add the
 * same names in another order, or one more name in between, have them in different slots. What
 * makes an object can keep slots for names from the start instead, whatever order the names come
 * in, which is no work at all for a literal and little for a constructor.
 */

/** The names that something puts on an object. */
export interface AddedNames {
	/** Those that each object gets as plain data. */
	readonly names: ReadonlyArray<string>;
	/** How many of `names` come first, in this order. */
	readonly ordered: number;
	/** Those that some objects get, or not as plain data. */
	readonly others: ReadonlyArray<string>;
	/** The functions that add some of them, by name. */
	readonly by: ReadonlyArray<string>;
}

/** A literal, or a constructor with what the functions that it calls on its object add. */
export interface Maker extends AddedNames {
	readonly origin: string;
	/** The function that is a constructor. Undefined for a literal. */
	readonly constructs: string | undefined;
	/** The function that adds its names first, so that only that can keep slots for any. */
	readonly parent: string | undefined;
	/** Whether it can have its names in another order than it adds them in. */
	readonly isMovable: boolean;
	/** Whether its objects most likely keep a slot for a name until they go. */
	readonly isFixed: boolean;
}

/** The names that code reads of one value, and the maker of it, when that is known. */
export interface ReadNames {
	readonly names: ReadonlyArray<string>;
	readonly origin: string | undefined;
}

/** Where the objects of a maker have their fields. */
export interface FieldOrder {
	/** The names that it keeps the first slots for, none when it adds them in that order. */
	readonly kept: ReadonlyArray<string>;
	/** Names by slot, as far as every object of the maker has them there. */
	readonly names: ReadonlyArray<string>;
}

/** A name that more makers of a module have tells nothing of which one is read. */
const MOST_MAKERS = 256;

const isPublic = (name: string) => !name.startsWith(PRIVATE_FIELD);

/** Makers whose objects come to the same reads, and what those read. */
interface Group {
	readonly makers: Array<Maker>;
	readonly asked: Set<string>;
	readonly reads: Array<LikelyRead>;
}

/** What code reads of one value, and the makers that it can as well be of. */
interface LikelyRead {
	readonly names: ReadonlyArray<string>;
	readonly makers: ReadonlyArray<Maker>;
}

/** Chooses the slots of all makers, so that those in one group have a name in one place. */
export function orderFields(
	makers: ReadonlyArray<Maker>,
	reads: ReadonlyArray<ReadNames>,
): ReadonlyMap<Maker, FieldOrder> {
	const constructors = new Map(
		makers.flatMap((maker) =>
			maker.constructs === undefined ? [] : [[maker.constructs, maker] as const],
		),
	);
	const parents = new Set(makers.flatMap(({ parent }) => parent ?? []));
	const orders = new Map<Maker, FieldOrder>();
	const orderOf = (maker: Maker, group: Group, rank: ReadonlyMap<string, number>) => {
		const known = orders.get(maker);
		if (known !== undefined) return known;
		// A parent in a circle, which no program runs.
		orders.set(maker, inOrder(maker));
		const { constructs, names, ordered } = maker;
		const parent = constructors.get(maker.parent ?? "");
		let order: FieldOrder;
		if (parent !== undefined) {
			const before = orderOf(parent, group, rank);
			const isWhole = before.names.length === parent.names.length;
			const first = new Set(before.names);
			order = {
				kept: [],
				names:
					isWhole && parent.others.length === 0
						? [...first, ...names.slice(0, ordered).filter((name) => !first.has(name))]
						: before.names,
			};
		} else {
			const isKeptBefore = maker.by.some((name) => {
				const called = constructors.get(name);
				return called !== undefined && orderOf(called, group, rank).kept.length > 0;
			});
			const hasChildren = constructs !== undefined && parents.has(constructs);
			// What a function that it calls keeps would otherwise depend on what it added before.
			const places =
				isKeptBefore || (hasChildren && ordered < names.length) ? names : group.asked;
			order = keepSlots(maker, new Set(places), rank, isKeptBefore);
		}
		orders.set(maker, order);
		return order;
	};
	for (const group of groupsOf(makers, reads)) {
		if (!differs(group)) continue;
		const rank = ranksIn(group);
		for (const maker of group.makers) orderOf(maker, group, rank);
		// Makers that lack a name have those behind it elsewhere, so it can also part some that
		// agree already.
		if (servedBy(group, (maker) => orders.get(maker)!) <= servedBy(group, inOrder))
			for (const maker of group.makers) orders.set(maker, inOrder(maker));
	}
	for (const maker of makers) if (!orders.has(maker)) orders.set(maker, inOrder(maker));
	return orders;
}

/** Whether the objects of a maker can keep a slot for each name that it may add. */
export function keepsAll({ names, others, isFixed }: Maker): boolean {
	return (
		isFixed &&
		names.length + others.length <= ORDINARY_SHAPED_FIELDS &&
		(names.some(isPublic) || others.some(isPublic))
	);
}

/** All of those names by slot, those that something reads before the others. */
export function keptNames(maker: Maker, { names }: FieldOrder): ReadonlyArray<string> {
	return [...new Set([...names, ...maker.names, ...maker.others])].filter(isPublic);
}

const inOrder = ({ names, ordered }: Maker): FieldOrder => ({
	kept: [],
	names: names.slice(0, ordered),
});

/** Gives the names in `placed` the first slots, by `rank`, with as few kept as that takes. */
function keepSlots(
	maker: Maker,
	placed: ReadonlySet<string>,
	rank: ReadonlyMap<string, number>,
	keepsAll: boolean,
): FieldOrder {
	const { names, ordered, isMovable } = maker;
	// The runtime makes an object with more fields than that in another way.
	if (!isMovable || names.length > ORDINARY_SHAPED_FIELDS) return inOrder(maker);
	const wanted = names
		.filter((name) => placed.has(name) && isPublic(name))
		.sort((one, other) => rank.get(one)! - rank.get(other)!);
	const known = names.slice(0, ordered);
	const places = new Map(known.map((name, at) => [name, at]));
	const isWanted = new Set(wanted);
	const firstOther = known.findIndex((name) => !isWanted.has(name));
	// The last of them get their slots by themselves, when nothing else comes before them.
	let next = firstOther < 0 ? Infinity : firstOther;
	let kept = wanted.length;
	if (!keepsAll)
		for (; kept > 0; kept--) {
			const place = places.get(wanted[kept - 1]!) ?? Infinity;
			if (place >= next) break;
			next = place;
		}
	const first = new Set(wanted.slice(0, kept));
	return {
		kept: [...first],
		names: [...first, ...known.filter((name) => !first.has(name))],
	};
}

/**
 * The names of a group in the order of their slots: those that something reads first, and of
 * those the ones that most makers have, so that a maker without a name has the others where
 * makers with it do.
 */
function ranksIn({ makers, asked }: Group): ReadonlyMap<string, number> {
	const counts = new Map<string, number>();
	for (const { names } of makers)
		for (const name of names)
			if (isPublic(name)) counts.set(name, (counts.get(name) ?? 0) + 1);
	const ranked = [...counts].sort(
		([one, first], [other, second]) =>
			Number(asked.has(other)) - Number(asked.has(one)) || second - first,
	);
	return new Map(ranked.map(([name], at) => [name, at]));
}

/** How many of the reads of a group find all their names by one layout, in parts of a read. */
function servedBy({ reads }: Group, orderOf: (maker: Maker) => FieldOrder): number {
	const orders = new Map<Maker, ReadonlyMap<string, SlotPath>>();
	const paths: SlotPath = { slot: -1, next: new Map() };
	const pathsOf = (maker: Maker) => {
		let known = orders.get(maker);
		if (known === undefined) {
			const slots = new Map<string, SlotPath>();
			let path = paths;
			for (const name of orderOf(maker).names) {
				let next = path.next.get(name);
				if (next === undefined)
					path.next.set(name, (next = { slot: path.slot + 1, next: new Map() }));
				slots.set(name, (path = next));
			}
			orders.set(maker, (known = slots));
		}
		return known;
	};
	let served = 0;
	for (const { names, makers } of reads) {
		const counts = new Map<SlotPath, number>();
		let most = 0;
		for (const maker of makers) {
			const slots = pathsOf(maker);
			let last: SlotPath | undefined;
			for (const name of names) {
				const path = slots.get(name);
				if (path !== undefined && (last === undefined || path.slot > last.slot))
					last = path;
				else if (path === undefined && maker.names.includes(name)) {
					last = undefined;
					break;
				}
			}
			if (last === undefined) continue;
			const count = (counts.get(last) ?? 0) + 1;
			counts.set(last, count);
			most = Math.max(most, count);
		}
		served += most / makers.length;
	}
	return served;
}

/** The names of the first slots of an object, which are the same for all that share it. */
interface SlotPath {
	readonly slot: number;
	readonly next: Map<string, SlotPath>;
}

/** Whether a name that something reads isn't in one known slot for all makers that have it. */
function differs({ makers, asked }: Group): boolean {
	const slots = new Map<string, number>();
	return makers.some(({ names, ordered }) =>
		names.some((name, at) => {
			if (!asked.has(name)) return false;
			const slot = slots.get(name) ?? at;
			slots.set(name, slot);
			return at >= ordered || slot !== at;
		}),
	);
}

function groupsOf(
	makers: ReadonlyArray<Maker>,
	reads: ReadonlyArray<ReadNames>,
): Iterable<Group> {
	const joined = makers.map((_, at) => at);
	const groupOf = (maker: number): number => {
		let at = maker;
		while (joined[at] !== at) at = joined[at] = joined[joined[at]!]!;
		return at;
	};
	/** The first of the makers stands for the group. */
	const join = (one: number, other: number) => {
		const [left, right] = [groupOf(one), groupOf(other)];
		joined[Math.max(left, right)] = Math.min(left, right);
	};
	const byOrigin = new Map<string, number>();
	const constructors = new Map<string, number>();
	const byNames = new Map<string, number>();
	const having = new Map<string, Array<number>>();
	for (const [at, { constructs, names, ordered, origin }] of makers.entries()) {
		byOrigin.set(origin, at);
		if (constructs !== undefined) constructors.set(constructs, at);
		for (const name of names) {
			const others = having.get(name);
			if (others === undefined) having.set(name, [at]);
			else others.push(at);
		}
		// They have one shape, which another choice for one of them would make two.
		const alike = `${ordered}\n${names.join(",")}`;
		const known = byNames.get(alike);
		if (known === undefined) byNames.set(alike, at);
		else join(known, at);
	}
	for (const [at, { by, parent }] of makers.entries())
		for (const name of parent === undefined ? by : [parent, ...by]) {
			const called = constructors.get(name);
			if (called !== undefined) join(at, called);
		}
	const counts = new Int32Array(makers.length);
	const asked = reads.map(({ names, origin }) => {
		const maker = origin === undefined ? undefined : byOrigin.get(origin);
		if (maker !== undefined) return [maker];
		const found: Array<number> = [];
		let known = 0;
		let most = 0;
		for (const name of names) {
			const those = having.get(name);
			if (those === undefined || those.length > MOST_MAKERS) continue;
			known++;
			for (const at of those) {
				if (counts[at] === 0) found.push(at);
				most = Math.max(most, ++counts[at]!);
			}
		}
		// Half of the names could be those of anything.
		const isLikely = most > 1 && 2 * most > known;
		const likely = isLikely ? found.filter((at) => counts[at] === most) : [];
		for (const at of likely) join(likely[0]!, at);
		for (const at of found) counts[at] = 0;
		return likely;
	});
	const groups = new Map<number, Group>();
	for (const [at, maker] of makers.entries()) {
		const group = groups.get(groupOf(at));
		if (group === undefined)
			groups.set(groupOf(at), { makers: [maker], asked: new Set(), reads: [] });
		else group.makers.push(maker);
	}
	for (const [read, likely] of asked.entries()) {
		if (likely.length === 0) continue;
		const group = groups.get(groupOf(likely[0]!))!;
		const { names } = reads[read]!;
		for (const name of names) group.asked.add(name);
		group.reads.push({ names, makers: likely.map((at) => makers[at]!) });
	}
	return groups.values();
}

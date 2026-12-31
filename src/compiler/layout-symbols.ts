import { fingerprint } from "./fingerprint.ts";
import {
	CLOSED,
	fieldTypes,
	isClosedLayout,
	FREE,
	KEPT,
	layoutId,
	layoutNames,
	MADE,
	PRIVATE_FIELD,
} from "./ir.ts";

/**
 * The layouts of a program, numbered so that one range has a layout and all those that go on
 * with it. Only the program as a whole has the numbers. The code of a family names the ends of
 * the range by symbols, whose values the linker writes into the comparison, so that an edit
 * that adds a layout changes the code of no other family.
 */

const PREFIX = "_mal_layout_";

const symbolsWith = (id: string) => ({
	number: `${PREFIX}${id}_n`,
	count: `${PREFIX}${id}_c`,
});

/** The symbols of a layout, by its text: its number, and how many layouts start with it. */
export function layoutSymbols(layout: string): { number: string; count: string } {
	const id = layoutId(layout);
	return id === ""
		? symbolsWith(fingerprint(new TextEncoder().encode(layout)).replace(":", "_"))
		: typeSymbols(id);
}

/** The same for the layout that the type of a field names. */
export const typeSymbols = (id: string) => symbolsWith(`t${id}`);

/** Whether `symbol` is one of those, in either object format. */
export function isLayoutSymbol(symbol: string): boolean {
	return symbol.startsWith(PREFIX) || symbol.startsWith(PREFIX.slice(1));
}

/**
 * `MAL_LAYOUT_FIRST_KEPT`: the number of the first layout of kept slots. An object with such a
 * number has a bit for it.
 */
export const FIRST_KEPT = 2048;

/** The most layouts of kept slots that have a number, and the most of the others. */
export const MAX_LAYOUTS = 2047;

/** `offsetof(MalLayouts, nodes)`, `sizeof(MalLayoutNode)` and `sizeof(MalLayoutType)`. */
const HEADER_SIZE = 8;
const NODE_SIZE = 12;
const TYPE_SIZE = 8;
/** `MAL_LAYOUT_NO_SLOT`: comes behind the types of a layout. */
const NO_SLOT = 0xffff;

/** Of the names that stand for something else, `MAL_LAYOUT_KEPT` for one. */
const LENGTHS: ReadonlyMap<string, number> = new Map([
	[PRIVATE_FIELD, 0],
	[KEPT, 0xffff],
]);

/** The longest text that a row has room for. */
const MAX_TEXT = 0xfffe;

interface Node {
	readonly name: string;
	readonly nexts: Map<string, Node>;
	/** How many modules ask for a layout that this one is part of. */
	uses: number;
}

/** A layout with a number, which is the place of its row in the table. */
interface Row {
	readonly name: string;
	readonly text: string;
	/** The number after those that go on with it. */
	end: number;
	readonly fields: number;
}

/** The names of a layout, and those of `FREE` behind them. */
function split(layout: string): {
	readonly names: ReadonlyArray<string>;
	readonly free: ReadonlyArray<string>;
} {
	const names = layout.split(",");
	const last = names.at(-1)!;
	return last.startsWith(FREE)
		? { names: names.slice(0, -1), free: last.slice(FREE.length).split(";") }
		: { names, free: [] };
}

const compare = (left: string, right: string) => (left < right ? -1 : 1);

/**
 * Numbers what the modules of a program ask for: the table that the runtime looks shapes up
 * in, and the value of each symbol. The result depends on what they ask for and not on the
 * order.
 */
export function numberLayouts(asked: Iterable<ReadonlyArray<string>>): {
	readonly table: Uint8Array;
	readonly values: ReadonlyArray<readonly [symbol: string, value: number]>;
} {
	const root: Node = { name: "", nexts: new Map(), uses: 0 };
	const layouts = new Set<string>();
	/** By layout of kept slots: how many modules look for it, and which ones some object can have. */
	const looks = new Map<string, number>();
	const made = new Set<string>();
	for (const module of asked)
		for (const layout of module) {
			if (layout.startsWith(MADE)) {
				made.add(layout.slice(MADE.length));
				continue;
			}
			layouts.add(layout);
			// Only the type of a field, whose layout the code that makes such objects has.
			if (layout.startsWith(CLOSED)) continue;
			const { names } = split(layout);
			if (names[0] === KEPT) {
				const text = names.join(",");
				looks.set(text, (looks.get(text) ?? 0) + 1);
				continue;
			}
			let at = root;
			for (const name of names) {
				let next = at.nexts.get(name);
				if (next === undefined)
					at.nexts.set(name, (next = { name, nexts: new Map(), uses: 0 }));
				next.uses++;
				at = next;
			}
		}
	const nodes: Array<Row> = [];
	const ranges = new Map<string, readonly [number: number, count: number]>();
	const placed = mostUsed(root);
	const visit = (node: Node, prefix: string, fields: number) => {
		for (const child of [...node.nexts.values()].sort((left, right) =>
			compare(left.name, right.name),
		)) {
			if (!placed.has(child)) continue;
			const own = nodes.length + 1;
			const text = prefix === "" ? child.name : `${prefix},${child.name}`;
			const row = { name: child.name, text, end: 0, fields: fields + 1 };
			nodes.push(row);
			visit(child, text, fields + 1);
			row.end = nodes.length + 1;
			ranges.set(text, [own, row.end - own]);
		}
	};
	visit(root, "", 0);
	const plain = nodes.length;
	const kept = keptRows(mostLooked(made, looks));
	nodes.push(...kept);
	kept.forEach(({ text, end }, index) => {
		const own = FIRST_KEPT + index;
		ranges.set(text, [own, end - own]);
	});
	for (const text of looks.keys())
		if (!ranges.has(text)) {
			const first = placeOf(kept, orderOf(text));
			const count = placeOf(kept, `${orderOf(text)}${AFTER_NAMES}`) - first;
			if (count > 0) ranges.set(text, [FIRST_KEPT + first, count]);
		}

	/** The range of what an object with a layout can have, if there is any. */
	const rangeOf = (
		layout: string,
	): readonly [number: number, count: number] | undefined => {
		const { names, free } = split(layout);
		const range = ranges.get(names.join(","));
		if (range === undefined || free.length === 0) return range;
		const [first, count] = range;
		const from = first < FIRST_KEPT ? first - 1 : first - FIRST_KEPT + plain;
		return nodes
			.slice(from, from + count)
			.some(({ text }) => free.some((name) => fieldTypes(text).has(name)))
			? undefined
			: range;
	};
	const byId = new Map<string, readonly [number: number, count: number]>();
	for (const [text, range] of ranges)
		if (layoutId(text) !== "") byId.set(layoutId(text), range);
	/** Per closing node its place in `types`, from one, and one row for each and one behind them. */
	const places = new Map<number, number>();
	const types: Array<
		readonly [slot: number, first: number, count: number, isOptional: number]
	> = [];
	for (const [index, { text }] of nodes.entries()) {
		const fields = fieldTypes(text);
		if (fields.size === 0 || !isClosedLayout(text)) continue;
		places.set(index, types.length + 1);
		const names = layoutNames(text);
		// No object has a layout without a number, so that such a field can't have one at all.
		for (const [name, { id, isOptional }] of fields) {
			const [first, count] = byId.get(id) ?? [0, 0];
			types.push([names.indexOf(name), first, count, Number(isOptional)]);
		}
		types.push([NO_SLOT, 0, 0, 0]);
	}

	const names = new Map<string, number>();
	const typesAt = HEADER_SIZE + NODE_SIZE * nodes.length;
	let size = typesAt + TYPE_SIZE * types.length;
	for (const { name } of nodes)
		if (!names.has(name)) {
			names.set(name, size);
			size += name.length;
		}
	const table = new Uint8Array(size);
	const view = new DataView(table.buffer);
	view.setUint32(0, plain, true);
	view.setUint32(4, nodes.length - plain, true);
	nodes.forEach(({ name, end, fields }, index) => {
		const at = HEADER_SIZE + NODE_SIZE * index;
		view.setUint32(at, names.get(name)!, true);
		view.setUint16(at + 4, LENGTHS.get(name) ?? name.length, true);
		view.setUint16(at + 6, end, true);
		view.setUint16(at + 8, fields, true);
		view.setUint16(at + 10, places.get(index) ?? 0, true);
	});
	types.forEach((row, index) => {
		for (const [at, value] of row.entries())
			view.setUint16(typesAt + TYPE_SIZE * index + 2 * at, value, true);
	});
	for (const [name, at] of names)
		for (let index = 0; index < name.length; index++)
			table[at + index] = name.charCodeAt(index);

	const values = new Map<string, number>();
	const owners = new Map<string, string>();
	for (const layout of [...layouts].sort(compare)) {
		const { number, count } = layoutSymbols(layout);
		if (layout.startsWith(CLOSED) && owners.has(number)) continue;
		// Nothing has a layout in an empty range: one that is left out, and two with one symbol.
		const range = owners.has(number) ? undefined : rangeOf(layout);
		owners.set(number, layout);
		values.set(number, range?.[0] ?? 0);
		values.set(count, range?.[1] ?? 0);
	}
	return { table, values: [...values] };
}

/**
 * What layouts of kept slots are in the order of. One that goes on with another comes right
 * behind it, as nothing in a name is before what stands for a comma here.
 */
const orderOf = (layout: string): string => layout.replaceAll(",", "\0");

/** Comes behind that and before the names. */
const AFTER_NAMES = "\u0001";

/** How many rows come before `order`. */
function placeOf(rows: ReadonlyArray<Row>, order: string): number {
	let low = 0;
	for (let high = rows.length; low < high;) {
		const middle = (low + high) >> 1;
		if (orderOf(rows[middle]!.text) < order) low = middle + 1;
		else high = middle;
	}
	return low;
}

/**
 * The layouts of kept slots that get a number: what objects are made with, as far as some code
 * looks for it or the type of a field names it. Of more than fit those that most modules look for.
 */
function mostLooked(
	made: ReadonlySet<string>,
	looks: ReadonlyMap<string, number>,
): ReadonlyArray<string> {
	const uses = new Map<string, number>();
	for (const layout of made) {
		if (layout.length > MAX_TEXT) continue;
		let looked = layoutId(layout) === "" ? 0 : 1;
		/** Those of its parents, which their objects have when it goes on with them. */
		const parents: Array<string> = [];
		for (let end = layout.indexOf(","); end >= 0;) {
			const next = layout.indexOf(",", end + 1);
			const part = layout.slice(0, next < 0 ? undefined : next);
			looked += looks.get(part) ?? 0;
			if (layout.startsWith(CLOSED, end + 1) || next < 0) parents.push(part);
			end = next;
		}
		if (looked > 0)
			for (const part of parents) uses.set(part, (uses.get(part) ?? 0) + looked);
	}
	return [...uses]
		.sort(
			([left, more], [right, less]) =>
				less - more || left.length - right.length || compare(left, right),
		)
		.slice(0, MAX_LAYOUTS - 1)
		.map(([layout]) => layout);
}

/** The rows of layouts of kept slots, behind the one that all of them go on with. */
function keptRows(layouts: ReadonlyArray<string>): ReadonlyArray<Row> {
	if (layouts.length === 0) return [];
	const rows: Array<Row> = [{ name: KEPT, text: KEPT, end: 0, fields: 0 }];
	for (const [, text] of layouts
		.map((layout) => [orderOf(layout), layout] as const)
		.sort(([left], [right]) => compare(left, right)))
		rows.push({
			name: text.slice(KEPT.length),
			text,
			end: 0,
			fields: layoutNames(text).length,
		});
	/** The rows that the one at hand can go on with, each with the next one. */
	const open: Array<Row> = [];
	for (const [index, row] of rows.entries()) {
		while (open.length > 0 && !row.text.startsWith(`${open.at(-1)!.text},`))
			open.pop()!.end = FIRST_KEPT + index;
		open.push(row);
	}
	for (const row of open) row.end = FIRST_KEPT + rows.length;
	return rows;
}

/** The nodes that get a number: all of them, or as many as fit of what most modules ask for. */
function mostUsed(root: Node): ReadonlySet<Node> {
	const all: Array<{ node: Node; text: string }> = [];
	const visit = (node: Node, text: string) => {
		for (const next of node.nexts.values()) {
			const layout = `${text},${next.name}`;
			all.push({ node: next, text: layout });
			visit(next, layout);
		}
	};
	visit(root, "");
	if (all.length > MAX_LAYOUTS)
		// A part of a layout has at least as many uses as the whole, and a shorter text.
		all.sort(
			(left, right) =>
				right.node.uses - left.node.uses ||
				left.text.length - right.text.length ||
				compare(left.text, right.text),
		);
	return new Set(all.slice(0, MAX_LAYOUTS).map(({ node }) => node));
}

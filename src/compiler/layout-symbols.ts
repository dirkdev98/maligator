import { fingerprint } from "./fingerprint.ts";
import { PRIVATE_FIELD } from "./ir.ts";

/**
 * The layouts of a program, numbered so that one range has a layout and all those that go on
 * with it. Only the program as a whole has the numbers. The code of a family names the ends of
 * the range by symbols, whose values the linker writes into the comparison, so that an edit
 * that adds a layout changes the code of no other family.
 */

const PREFIX = "_mal_layout_";

/** The symbols of a layout, by its text: its number, and how many layouts start with it. */
export function layoutSymbols(layout: string): { number: string; count: string } {
	const id = PREFIX + fingerprint(new TextEncoder().encode(layout)).replace(":", "_");
	return { number: `${id}_n`, count: `${id}_c` };
}

/** Whether `symbol` is one of those, in either object format. */
export function isLayoutSymbol(symbol: string): boolean {
	return symbol.startsWith(PREFIX) || symbol.startsWith(PREFIX.slice(1));
}

/** The largest number that a shape word has room for. */
export const MAX_LAYOUTS = 4095;

/** `sizeof(MalLayouts)` and `sizeof(MalLayoutNode)`. */
const HEADER_SIZE = 4;
const NODE_SIZE = 12;

interface Node {
	readonly name: string;
	readonly nexts: Map<string, Node>;
	/** How many modules ask for a layout that this one is part of. */
	uses: number;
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
	for (const module of asked)
		for (const layout of module) {
			layouts.add(layout);
			let at = root;
			for (const name of layout.split(",")) {
				let next = at.nexts.get(name);
				if (next === undefined)
					at.nexts.set(name, (next = { name, nexts: new Map(), uses: 0 }));
				next.uses++;
				at = next;
			}
		}
	const kept = mostUsed(root);
	const nodes: Array<{ name: string; end: number; fields: number }> = [];
	const ranges = new Map<string, readonly [number: number, count: number]>();
	const visit = (node: Node, text: string, fields: number) => {
		for (const next of [...node.nexts.values()].sort((left, right) =>
			compare(left.name, right.name),
		)) {
			if (!kept.has(next)) continue;
			const row = { name: next.name, end: 0, fields };
			const number = nodes.push(row);
			const layout = text === "" ? next.name : `${text},${next.name}`;
			visit(next, layout, fields + 1);
			row.end = nodes.length + 1;
			ranges.set(layout, [number, row.end - number]);
		}
	};
	visit(root, "", 1);

	const names = new Map<string, number>();
	let size = HEADER_SIZE + NODE_SIZE * nodes.length;
	for (const { name } of nodes)
		if (!names.has(name)) {
			names.set(name, size);
			size += name.length;
		}
	const table = new Uint8Array(size);
	const view = new DataView(table.buffer);
	view.setUint32(0, nodes.length, true);
	nodes.forEach(({ name, end, fields }, index) => {
		const at = HEADER_SIZE + NODE_SIZE * index;
		view.setUint32(at, names.get(name)!, true);
		view.setUint16(at + 4, name === PRIVATE_FIELD ? 0 : name.length, true);
		view.setUint16(at + 6, end, true);
		view.setUint16(at + 8, fields, true);
	});
	for (const [name, at] of names)
		for (let index = 0; index < name.length; index++)
			table[at + index] = name.charCodeAt(index);

	const values = new Map<string, number>();
	const owners = new Map<string, string>();
	for (const layout of [...layouts].sort(compare)) {
		const { number, count } = layoutSymbols(layout);
		// Nothing has a layout in an empty range: one that is left out, and two with one symbol.
		const range = owners.has(number) ? undefined : ranges.get(layout);
		owners.set(number, layout);
		values.set(number, range?.[0] ?? 0);
		values.set(count, range?.[1] ?? 0);
	}
	return { table, values: [...values] };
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

import { encodeVersion } from "../../compiler/macho.ts";

/**
 * How a development link lays out the program's text, which decides what a watch
 * patch can do without `ld`. Both layouts put a zero-filled reserve first and an end
 * marker after the last family, and both are computed from the current inputs alone,
 * so a clean link and a restarted session agree on them.
 *
 * - `compact` packs families back to back, as a production link does. Growth that
 *   the bytes after a family cannot absorb moves the family into free space.
 * - `grouped` starts every group of `groupFamilies` families at a `granule`-aligned
 *   marker, so `ld` rounds each group up to the granule and the rounding is slack the
 *   group owns. Growth within the slack repacks the group behind the edited family,
 *   which is the layout a clean link of the new sizes produces, so only overflow
 *   moves code out of place.
 *
 * Grouped placement is the default. Small growth and shrinkage, the common edits,
 * repack one group and leave the text as a clean link lays it out, where compact
 * placement moves the family and the text drifts further from a clean layout with
 * every edit. Free space stays spread across the program, so a family that overflows
 * its group moves into another group within BL reach, where compact placement only
 * has the reserve and must link again once the program outgrows the reach. The price
 * is the repack, which rewrites the members behind the edited family and every
 * reference to them, and on average half a granule of text per group.
 */
export type Placement =
	| { readonly kind: "compact" }
	| {
			readonly kind: "grouped";
			readonly groupFamilies: number;
			readonly granule: number;
	  };

export const DEFAULT_PLACEMENT: Placement = {
	kind: "grouped",
	groupFamilies: 256,
	granule: 4096,
};

/** Development links place this zero-filled text first, as the free space growth moves into. */
export const RESERVE_SYMBOL = "_mal_watch_reserve";
/** Development links place this right after the last family, to bound its slot. */
export const END_SYMBOL = "_mal_watch_end";
/** Grouped placement starts each group at a marker named this plus the group's ordinal. */
export const GROUP_PREFIX = "_mal_watch_group$";

/**
 * Development links add this zero-filled section, which a patch moves a family's site
 * data into when the data outgrows the place the linker gave it.
 */
export const SITE_RESERVE_SEGMENT = "__TEXT";
export const SITE_RESERVE_SECTION = "__mal_watch_data";
export const SITE_RESERVE_BYTES = 64 * 1024;
export const SITE_ALIGN = 8;

/** Bytes of a marker object's text: what keeps two markers from sharing an address. */
export const MARKER_BYTES = 16;

/**
 * Whether code outside the program may hold the address of `symbol`: the entry body,
 * which the runtime pack calls. A patch never moves such a family, and grouped
 * placement gives it a group of its own, so growing a neighbor cannot shift it.
 */
export function isPinned(symbol: string): boolean {
	return !symbol.startsWith("_mal$");
}

/** The module part of a family symbol, `_mal$<module>$<name>`: its owner. */
function ownerOf(symbol: string): string {
	const end = symbol.indexOf("$", 5);
	return end < 0 ? symbol : symbol.slice(0, end);
}

export interface TextMarker {
	readonly symbol: string;
	/** A relocatable object defining `symbol` over zero-filled text. */
	readonly object: Uint8Array;
}

interface TextPlan {
	/** Symbols in their required text order, markers included. */
	readonly order: ReadonlyArray<string>;
	/** Objects to link beside the program, each kept through dead stripping with `-u`. */
	readonly markers: ReadonlyArray<TextMarker>;
}

/**
 * The text order and marker objects of a development link of `order`, the program's
 * family symbols in link order, with `reserve` bytes of free text before them.
 */
export function planText(
	order: ReadonlyArray<string>,
	reserve: number,
	placement: Placement,
	target: { readonly minimumOs: string; readonly sdk: string },
): TextPlan {
	const markers: Array<TextMarker> = [];
	const marker = (symbol: string, bytes: number, alignment: number) => {
		markers.push({ symbol, object: textObject(symbol, bytes, alignment, target) });
		return symbol;
	};
	if (placement.kind === "compact") {
		return {
			order: [
				marker(RESERVE_SYMBOL, reserve, MARKER_BYTES),
				...order,
				marker(END_SYMBOL, 0, MARKER_BYTES),
			],
			markers,
		};
	}
	const { granule } = placement;
	const planned = [marker(RESERVE_SYMBOL, reserve, granule)];
	for (const group of groupFamilies(order, placement.groupFamilies)) {
		planned.push(marker(`${GROUP_PREFIX}${markers.length - 1}`, 0, granule));
		planned.push(...group);
	}
	planned.push(marker(END_SYMBOL, 0, granule));
	return { order: planned, markers };
}

/**
 * Splits families in link order into groups of about `target`: a group takes whole
 * owners while they fit and an owner larger than `target` is split evenly, so a
 * group's members change only when its own owners do. A pinned family is a group of
 * its own.
 */
export function groupFamilies(
	order: ReadonlyArray<string>,
	target: number,
): Array<Array<string>> {
	const owners: Array<Array<string>> = [];
	for (const symbol of order) {
		const last = owners.at(-1);
		if (
			last !== undefined &&
			!isPinned(symbol) &&
			!isPinned(last[0]!) &&
			ownerOf(last[0]!) === ownerOf(symbol)
		)
			last.push(symbol);
		else owners.push([symbol]);
	}
	const groups: Array<Array<string>> = [];
	let current: Array<string> = [];
	const close = () => {
		if (current.length > 0) groups.push(current);
		current = [];
	};
	for (const members of owners) {
		if (isPinned(members[0]!)) {
			close();
			groups.push(members);
		} else if (members.length > target) {
			close();
			const parts = Math.ceil(members.length / target);
			for (let part = 0; part < parts; part++)
				groups.push(
					members.slice(
						Math.floor((part * members.length) / parts),
						Math.floor(((part + 1) * members.length) / parts),
					),
				);
		} else {
			if (current.length + members.length > target) close();
			current.push(...members);
		}
	}
	close();
	return groups;
}

const MH_MAGIC_64 = 0xfeedfacf;
const CPU_TYPE_ARM64 = 0x0100000c;
const MH_OBJECT = 1;
const MH_SUBSECTIONS_VIA_SYMBOLS = 0x2000;
const LC_SEGMENT_64 = 0x19;
const LC_SYMTAB = 0x2;
const LC_DYSYMTAB = 0xb;
const LC_BUILD_VERSION = 0x32;
const PLATFORM_MACOS = 1;
const PURE_INSTRUCTIONS = 0x80000400;
const N_SECT_EXT = 0x0f;

/**
 * An arm64 object whose only content is `bytes` zero bytes of `__TEXT,__text` aligned
 * to `alignment`, with `symbol` at its start. `ld` pads to the alignment with zeros,
 * so the bytes between a group's last family and the next marker are free text.
 */
function textObject(
	symbol: string,
	bytes: number,
	alignment: number,
	target: { readonly minimumOs: string; readonly sdk: string },
): Uint8Array {
	const log2 = Math.log2(alignment);
	if (!Number.isInteger(log2))
		throw new Error(`alignment ${alignment} is not a power of two`);
	const size = Math.max(bytes, MARKER_BYTES);
	const commands = 72 + 80 + 24 + 24 + 80;
	const content = 32 + commands;
	const symbols = content + size;
	const name = new TextEncoder().encode(symbol);
	const strings = symbols + 16;
	const stringSize = Math.ceil((name.length + 2) / 8) * 8;
	const out = new Uint8Array(strings + stringSize);
	const view = new DataView(out.buffer);
	let at = 0;
	const u32 = (...values: ReadonlyArray<number>) => {
		for (const value of values) {
			view.setUint32(at, value >>> 0, true);
			at += 4;
		}
	};
	const u64 = (value: number) => {
		view.setBigUint64(at, BigInt(value), true);
		at += 8;
	};
	const name16 = (text: string) => {
		out.set(new TextEncoder().encode(text), at);
		at += 16;
	};
	u32(
		MH_MAGIC_64,
		CPU_TYPE_ARM64,
		0,
		MH_OBJECT,
		4,
		commands,
		MH_SUBSECTIONS_VIA_SYMBOLS,
		0,
	);
	u32(LC_SEGMENT_64, 72 + 80);
	name16("");
	u64(0);
	u64(size);
	u64(content);
	u64(size);
	u32(7, 7, 1, 0);
	name16("__text");
	name16("__TEXT");
	u64(0);
	u64(size);
	u32(content, log2, 0, 0, PURE_INSTRUCTIONS, 0, 0, 0);
	u32(
		LC_BUILD_VERSION,
		24,
		PLATFORM_MACOS,
		encodeVersion(target.minimumOs),
		encodeVersion(target.sdk),
		0,
	);
	u32(LC_SYMTAB, 24, symbols, 1, strings, stringSize);
	u32(LC_DYSYMTAB, 80, 0, 0, 0, 1, 1, 0);
	at = symbols;
	u32(1);
	out[at] = N_SECT_EXT;
	out[at + 1] = 1;
	out.set(name, strings + 1);
	return out;
}

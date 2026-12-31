import type { Liveness } from "./liveness.ts";
import { IN_SLOT } from "./regalloc.ts";
import type { FrameSlots } from "./regalloc.ts";

/** The top bit of every byte in a table behind code is zero; see `encodePositions`. */
export const WORDS_PER_BYTE = 7;
/** While they are made, maps have the words of this many bytes in one number. */
const WORDS_PER_PART = WORDS_PER_BYTE * 4;
/** The frames up to this size have a map per call, which for a larger one takes too much. */
const EXACT_BYTES = 16;

/** The read position of a call behind the last operation, where no value is live. */
export const LEAVING = -1;

/**
 * Which words of a frame the function still needs after its calls. The collector reads it to
 * leave the others alone: they hold what earlier calls left there, or what this one is done
 * with, and a loop that runs long would keep both alive for as long as it runs.
 */
export interface FrameMaps {
	/** How many words from the frame record down the maps are about. */
	readonly words: number;
	/**
	 * A bit per word, `WORDS_PER_BYTE` to a byte from its lowest one, the word below the
	 * frame record first. What a map is too short for isn't needed.
	 */
	readonly maps: ReadonlyArray<ReadonlyArray<number>>;
}

type Span = readonly [from: number, to: number];

/** Offsets in a frame, from its lowest address. The maps are about what starts at `from`. */
export interface FrameLayout {
	readonly size: number;
	readonly from: number;
	/** Whether only the operation that stores a word reads it. */
	readonly isTemporary: (offset: number) => boolean;
	readonly slotBase: number;
	readonly slots: FrameSlots;
	/** Per value: the region of outputs or the iterator record that is live as long as it is. */
	readonly regions: ReadonlyMap<number, Span>;
	/** The registers saved for the caller. */
	readonly saved: Span;
	/** Parameters that the prologue spilled, whose slots are live before they are defined. */
	readonly entered: ReadonlyArray<number>;
	/** Whether the first slot has the result behind the last operation. */
	readonly returnsDouble: boolean;
}

/** The stores to words that belong to no value, each with the operation that made it. */
export interface FrameStores {
	readonly offsets: Array<number>;
	readonly sites: Array<number>;
}

/** A call, during which the collector may run if it has a read position. */
export interface FrameCall {
	/** The position whose live values it needs, or `LEAVING`. */
	readonly read: number | undefined;
	/** Where this version of the function has its values. */
	readonly locations: Int16Array;
	/** The operation that makes it. */
	readonly site: number;
}

/**
 * The maps of one compiled function, and per call the number of its map. They have words
 * without a reference as well, so a collector that verifies can overwrite everything that a
 * map leaves out.
 */
export function mapFrame(
	layout: FrameLayout,
	live: Liveness,
	stores: FrameStores,
	calls: ReadonlyArray<FrameCall>,
): FrameMaps & { readonly of: ReadonlyArray<number | undefined> } {
	const { size, from, isTemporary, slotBase, slots, regions, saved, entered } = layout;
	const operations = slots.of.length;
	const words = (size - from) >> 3;
	const parts = Math.ceil(words / WORDS_PER_PART);
	const bytes = Math.ceil(words / WORDS_PER_BYTE);
	/**
	 * So many operations that follow each other share what any of them needs, which bounds the
	 * maps of a large function by its operations instead of also by its frame.
	 */
	const shared = bytes <= EXACT_BYTES ? 1 : bytes;
	const rowOf = (operation: number) => (operation / shared) | 0;
	const emptyRows = () => new Int32Array((rowOf(operations - 1) + 1) * parts);
	const mark = (rows: Int32Array, first: number, last: number, offset: number) => {
		const word = ((size - offset) >> 3) - 1;
		const part = (word / WORDS_PER_PART) | 0;
		const bit = 1 << (word - part * WORDS_PER_PART);
		const end = rowOf(last) * parts + part;
		for (let at = rowOf(first) * parts + part; at <= end; at += parts) rows[at]! |= bit;
	};
	/** Words that keep what the function put there, whenever it did. */
	const kept = new Int32Array(parts);
	for (let offset = saved[0]; offset < saved[1]; offset += 8) mark(kept, 0, 0, offset);
	/** The temporary words, by the operations that store them. */
	let temporary: Int32Array | undefined;
	for (let at = 0; at < stores.offsets.length; at++) {
		const offset = stores.offsets[at]!;
		const site = stores.sites[at]!;
		if (isTemporary(offset)) mark((temporary ??= emptyRows()), site, site, offset);
		else mark(kept, 0, 0, offset);
	}
	const leaving = kept.slice();
	if (layout.returnsDouble) mark(leaving, 0, 0, slotBase);

	/** What the values need where a version of the function has them, by the operations. */
	const liveIn = (locations: Int16Array): Int32Array => {
		const rows = emptyRows();
		const markLive = (value: number, offset: number) => {
			const stop = live.rangeIndex[value + 1]!;
			for (let range = live.rangeIndex[value]!; range < stop; range += 2) {
				const first = (live.ranges[range]! + 1) >> 1;
				const last = live.ranges[range + 1]! >> 1;
				if (first <= last) mark(rows, first, last, offset);
			}
		};
		for (const value of entered) mark(rows, 0, value, slotBase + slots.of[value]! * 8);
		for (let value = 0; value < operations; value++)
			if (slots.of[value]! >= 0 && locations[value] === IN_SLOT)
				markLive(value, slotBase + slots.of[value]! * 8);
		for (const [value, region] of regions)
			for (let offset = region[0]; offset < region[1]; offset += 8) {
				// The callee fills the outputs of the operation.
				mark(rows, value, value, offset);
				markLive(value, offset);
			}
		return rows;
	};

	const versions = new Map<Int16Array, Int32Array>();
	const numbers = new Map<number, number>();
	const maps: Array<ReadonlyArray<number>> = [];
	/** The map of the last call, and its number. Many calls have the same one in a row. */
	const map = new Int32Array(parts).fill(-1);
	let number = -1;
	/** Looks for `map` by a number for each sequence of parts that a map starts with. */
	const numberOfMap = (): number => {
		let start = 0;
		for (let part = 0; part < parts - 1; part++) {
			const key = start * 2 ** WORDS_PER_PART + map[part]!;
			start = numbers.get(key) ?? numbers.size + 1;
			numbers.set(key, start);
		}
		const key = start * 2 ** WORDS_PER_PART + map[parts - 1]!;
		let found = numbers.get(key);
		if (found === undefined) {
			found = maps.push(bytesOf(map)) - 1;
			numbers.set(key, found);
		}
		return found;
	};
	const of: Array<number | undefined> = [];
	for (let call = 0; call < calls.length; call++) {
		const { read, locations, site } = calls[call]!;
		if (read === undefined) {
			of.push(undefined);
			continue;
		}
		let rows: Int32Array = leaving;
		let row = 0;
		if (read !== LEAVING) {
			const known = versions.get(locations);
			rows = known ?? liveIn(locations);
			if (known === undefined) versions.set(locations, rows);
			row = rowOf(read >> 1) * parts;
		}
		const own = rowOf(site) * parts;
		let changed = false;
		for (let part = 0; part < parts; part++) {
			let needed = kept[part]! | rows[row + part]!;
			if (temporary !== undefined) needed |= temporary[own + part]!;
			changed ||= needed !== map[part];
			map[part] = needed;
		}
		if (changed) number = numberOfMap();
		of.push(number);
	}
	return { words, maps, of };
}

/** The bytes of a map up to the last one that has a word. */
function bytesOf(map: Int32Array): ReadonlyArray<number> {
	const bytes: Array<number> = [];
	for (let part = 0; part < map.length; part++)
		for (let shift = 0; shift < WORDS_PER_PART; shift += WORDS_PER_BYTE)
			bytes.push((map[part]! >> shift) & 0x7f);
	while (bytes.at(-1) === 0) bytes.pop();
	return bytes;
}

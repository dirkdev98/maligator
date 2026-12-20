import { findSection } from "./macho.ts";
import type { ImageMetadata, Source } from "./macho.ts";

const VERSION = 1;
const REGULAR_PAGE = 2;
const COMPRESSED_PAGE = 3;
const OFFSET_MASK = 0xff_ffff;

interface Page {
	readonly compressed: boolean;
	/** File offset of the first-level entry's function offset, which a compressed page's entries count from. */
	readonly base: number;
	/** File offset of the entry array. */
	readonly entries: number;
	readonly count: number;
}

/** Byte access to the next generation, by file offset. */
export interface Bytes {
	read(offset: number, length: number): Buffer;
	write(offset: number, bytes: Uint8Array): void;
}

/**
 * The program's entries in `__TEXT,__unwind_info`, the table the unwinder searches
 * by function start. The code generator emits no unwind info, so `ld` gives the
 * reserve, every marker and every family an entry with encoding 0: no unwind. Any
 * layout of the program unwinds alike while the entries stay sorted, so a patch only
 * has to follow the families a repack shifted, which keeps the table where a clean
 * link of the new sizes puts it. A family that moved keeps its entry at its old
 * start, an encoding-0 entry for free text.
 */
export class UnwindEntries {
	readonly #base: number;
	readonly #pages: ReadonlyArray<Page>;
	/** Addresses of the program's entries, ascending, with the page and entry holding each. */
	readonly #addresses: Float64Array;
	readonly #page: Uint32Array;
	readonly #entry: Uint32Array;

	private constructor(
		base: number,
		pages: ReadonlyArray<Page>,
		addresses: Float64Array,
		page: Uint32Array,
		entry: Uint32Array,
	) {
		this.#base = base;
		this.#pages = pages;
		this.#addresses = addresses;
		this.#page = page;
		this.#entry = entry;
	}

	/**
	 * The entries for program text in `[start, end]`; undefined without unwind info.
	 * Returns a reason when that text has unwind info of its own, which a patch could
	 * not keep, or when the table is not in the shape `ld` writes.
	 */
	static read(
		source: Source,
		metadata: ImageMetadata,
		start: number,
		end: number,
	): UnwindEntries | string | undefined {
		const section = findSection(metadata, "__TEXT", "__unwind_info");
		if (section === undefined) return undefined;
		const bytes = source(section.fileOffset, section.size);
		if (bytes.length < 28 || bytes.readUInt32LE(0) !== VERSION)
			return "the unwind info has an unknown version";
		const commonAt = bytes.readUInt32LE(4);
		const commonCount = bytes.readUInt32LE(8);
		const indexAt = bytes.readUInt32LE(20);
		const indexCount = bytes.readUInt32LE(24);
		const pages: Array<Page> = [];
		const addresses: Array<number> = [];
		const pageOf: Array<number> = [];
		const entryOf: Array<number> = [];
		// The encoding of the entry that covers `start`; none before it is fine too.
		let covering: number | undefined;
		// The last first-level entry is a sentinel without a page.
		for (let index = 0; index + 1 < indexCount; index++) {
			const at = indexAt + 12 * index;
			const functionOffset = bytes.readUInt32LE(at);
			const pageAt = bytes.readUInt32LE(at + 4);
			const kind = bytes.readUInt32LE(pageAt);
			if (kind !== REGULAR_PAGE && kind !== COMPRESSED_PAGE)
				return `the unwind info has a second-level page of kind ${kind}`;
			const compressed = kind === COMPRESSED_PAGE;
			const entriesAt = pageAt + bytes.readUInt16LE(pageAt + 4);
			const count = bytes.readUInt16LE(pageAt + 6);
			const encodingsAt = compressed ? pageAt + bytes.readUInt16LE(pageAt + 8) : 0;
			pages.push({
				compressed,
				base: section.fileOffset + at,
				entries: section.fileOffset + entriesAt,
				count,
			});
			for (let entry = 0; entry < count; entry++) {
				let offset: number;
				let encoding: number;
				if (compressed) {
					const word = bytes.readUInt32LE(entriesAt + 4 * entry);
					offset = functionOffset + (word & OFFSET_MASK);
					const slot = word >>> 24;
					encoding =
						slot < commonCount
							? bytes.readUInt32LE(commonAt + 4 * slot)
							: bytes.readUInt32LE(encodingsAt + 4 * (slot - commonCount));
				} else {
					offset = bytes.readUInt32LE(entriesAt + 8 * entry);
					encoding = bytes.readUInt32LE(entriesAt + 8 * entry + 4);
				}
				// A patch rewrites a page's base to its first entry, as `ld` sets it.
				if (entry === 0 && offset !== functionOffset)
					return "an unwind page does not start at its first entry";
				const address = metadata.base + offset;
				if (address <= start) covering = encoding;
				if (address < start || address > end) continue;
				if (encoding !== 0)
					return `the program's text at 0x${address.toString(16)} has unwind info`;
				if (addresses.length > 0 && address <= addresses.at(-1)!)
					return "the unwind info is not sorted";
				addresses.push(address);
				pageOf.push(pages.length - 1);
				entryOf.push(entry);
			}
		}
		if (covering !== undefined && covering !== 0)
			return "the program's text has no unwind entry of its own";
		const lsdaFrom = bytes.readUInt32LE(indexAt + 8);
		const lsdaTo = bytes.readUInt32LE(indexAt + 12 * (indexCount - 1) + 8);
		for (let at = lsdaFrom; at < lsdaTo; at += 8) {
			const address = metadata.base + bytes.readUInt32LE(at);
			if (address >= start && address <= end)
				return `the program's text at 0x${address.toString(16)} has a language-specific data area`;
		}
		return new UnwindEntries(
			metadata.base,
			pages,
			Float64Array.from(addresses),
			Uint32Array.from(pageOf),
			Uint32Array.from(entryOf),
		);
	}

	/**
	 * Moves the entry at each `from` address to its `to` address and writes the pages
	 * that changed. A `from` without an entry is skipped: that family moved since `ld`
	 * placed it. Returns the next table, or a reason when a compressed page can no
	 * longer reach one of its entries.
	 */
	shift(
		shifts: ReadonlyArray<readonly [from: number, to: number]>,
		bytes: Bytes,
	): UnwindEntries | string {
		if (shifts.length === 0) return this;
		const previous = this.#addresses;
		const next = previous.slice();
		let low = Infinity;
		let high = -Infinity;
		for (const [from, to] of shifts) {
			const at = lowerBound(previous, from);
			if (previous[at] !== from) continue;
			next[at] = to;
			low = Math.min(low, from, to);
			high = Math.max(high, from, to);
		}
		if (low > high) return this;
		// Entries outside `[low, high]` keep their place, so sorting the ones inside
		// sorts the table.
		const first = lowerBound(previous, low);
		const last = lowerBound(previous, high + 1);
		next.subarray(first, last).sort();
		const touched = new Map<number, Array<number>>();
		for (let at = first; at < last; at++) {
			if (next[at] === previous[at]) continue;
			const page = this.#page[at]!;
			let slots = touched.get(page);
			if (slots === undefined) touched.set(page, (slots = []));
			slots.push(at);
		}
		for (const [index, slots] of touched) {
			const page = this.#pages[index]!;
			const width = page.compressed ? 4 : 8;
			const entries = bytes.read(page.entries, page.count * width);
			const base = bytes.read(page.base, 4).readUInt32LE(0);
			const offsets = new Float64Array(page.count);
			for (let entry = 0; entry < page.count; entry++)
				offsets[entry] = page.compressed
					? base + (entries.readUInt32LE(4 * entry) & OFFSET_MASK)
					: entries.readUInt32LE(8 * entry);
			for (const slot of slots) offsets[this.#entry[slot]!] = next[slot]! - this.#base;
			const start = offsets[0]!;
			for (let entry = 0; entry < page.count; entry++) {
				if (!page.compressed) {
					entries.writeUInt32LE(offsets[entry]!, 8 * entry);
					continue;
				}
				const relative = offsets[entry]! - start;
				if (relative > OFFSET_MASK)
					return "an unwind page cannot reach its entries after the patch";
				const word = entries.readUInt32LE(4 * entry);
				entries.writeUInt32LE(((word & ~OFFSET_MASK) | relative) >>> 0, 4 * entry);
			}
			bytes.write(page.entries, entries);
			if (start !== base) {
				const value = Buffer.allocUnsafe(4);
				value.writeUInt32LE(start);
				bytes.write(page.base, value);
			}
		}
		return new UnwindEntries(this.#base, this.#pages, next, this.#page, this.#entry);
	}
}

function lowerBound(sorted: Float64Array, value: number): number {
	let low = 0;
	let high = sorted.length;
	while (low < high) {
		const middle = (low + high) >>> 1;
		if (sorted[middle]! < value) low = middle + 1;
		else high = middle;
	}
	return low;
}

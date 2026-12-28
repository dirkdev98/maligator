import { grown } from "./columns.ts";
import { keywords } from "./tokens.ts";

/** Keywords come first, in the order of their tokens, and then what else the frontend looks for. */
const fixedTexts: ReadonlyArray<string> = [
	...keywords.keys(),
	"",
	"arguments",
	"Array",
	"eval",
	"__proto__",
	"createRequire",
	"getBuiltinModule",
	"charCodeAt",
	"exec",
	"includes",
	"indexOf",
	"join",
	"match",
	"replace",
	"replaceAll",
	"search",
	"split",
	"test",
];

/** How many names have the same number in every table. */
export const fixedNames = fixedTexts.length;

/**
 * The number that `text` has in every table, so that asking for that name compares numbers. Only
 * those that all tables start with have one.
 */
export function fixedName(text: string): number {
	const name = fixedTexts.indexOf(text);
	if (name < 0) throw new Error(`'${text}' has no fixed number`);
	return name;
}

/** How many threads and how many tables of each have ids of their own, within 31 bits. */
const THREADS = 2 ** 11;
const TABLES = 2 ** 20;

/** A slot has where the record of its name is plus one, where 0 says that it is free, and the hash. */
const SLOT_LENGTH = 2;

/** Four code units of ASCII are in one word from here on, as none of them is a zero. */
const FULL_WORD = 1 << 24;
/** Has a word stand for a single code unit. It is no part of a word of ASCII. */
const WIDE = 1 << 23;

let tables = 0;
/** Every table starts out as a copy of this one, which only has the fixed names. */
let fixedTable: NameTable | undefined;

/** By an ASCII code unit: 1 if a name can go on with it. */
export const ASCII_ID_PART = Uint8Array.from({ length: 128 }, (_, unit) =>
	Number(/[\w$]/.test(String.fromCharCode(unit))),
);

/** By an ASCII code unit: 1 if a string goes on with it that `internString` can take. */
const ASCII_STRING_PART = Uint8Array.from({ length: 128 }, (_, unit) =>
	Number(![0, 10, 13, 92].includes(unit)),
);

function hashWord(hash: number, word: number): number {
	return Math.imul(hash ^ word, 0x9e3779b1);
}

/** The slot to look in first. A product has its best bits at the top. */
function firstSlot(slots: Int32Array, hash: number): number {
	return (hash >>> (Math.clz32(slots.length) + 2)) * SLOT_LENGTH;
}

/** Puts a name that `slots` doesn't have in the first slot that is free for it. */
function place(slots: Int32Array, record: number, hash: number): void {
	let slot = firstSlot(slots, hash);
	while (slots[slot] !== 0) slot = (slot + SLOT_LENGTH) & (slots.length - 1);
	slots[slot] = record + 1;
	slots[slot + 1] = hash;
}

/**
 * Identifiers and string values, each by a number, so that scanning and binding index arrays
 * instead of hashing text. Keywords have the first numbers, in the order of their tokens: a
 * single lookup gives the scanner both the name of a word and its kind.
 *
 * Other numbers follow the order in which a table first sees the names, so they never belong in a
 * durable key. Parsing a changed module with the table of the version before it gives every name
 * it had the same number, and what a rejected one added is all that can leave a table again.
 */
export class NameTable {
	/**
	 * Tells the tables of this process apart, so that a body which reaches another thread
	 * without being detached doesn't pass for one of a table there. Never zero. An id comes back
	 * after a million tables of one thread, long after anything reads a body of the first.
	 */
	readonly id: number;
	readonly #texts: Array<string>;
	/** How many code units the names have together. */
	#units: number;
	/**
	 * What the names are, for a comparison that reads four code units at once and no string. The
	 * record of a name is the complement of its number, which is the only negative there, and then
	 * its code units. The one after the last has no name yet, and is where the next is written.
	 */
	#records: Int32Array;
	#next: number;
	/**
	 * Finds a name by its hash, with open addressing. It is no `Map`, as that needs a string to
	 * look for: most words of a source were in it before, and a string for each of those would
	 * only be there to be hashed.
	 */
	#slots: Int32Array;
	/** Where the word or string ends that `internWord` or `internString` took last. */
	wordEnd = 0;

	/**
	 * `thread` is the host's number for the thread that makes the table, which no other thread
	 * may have that exchanges bodies with it: 0 for the main one, and up to 2,047 for others. The
	 * compiler can't find that out itself, as it imports nothing from its host.
	 */
	constructor(thread: number) {
		if (!Number.isInteger(thread) || thread < 0 || thread >= THREADS)
			throw new RangeError(`no thread ${thread}: there are ids for ${THREADS}`);
		this.id = thread * TABLES + (tables++ % (TABLES - 1)) + 1;
		if (fixedTable === undefined) {
			this.#texts = [];
			this.#units = 0;
			this.#records = new Int32Array(1024).fill(-1, 0, 1);
			this.#next = 0;
			this.#slots = new Int32Array(SLOT_LENGTH * 512);
			for (const text of fixedTexts) this.intern(text);
		} else {
			this.#texts = fixedTable.#texts.slice();
			this.#units = fixedTable.#units;
			this.#records = fixedTable.#records.slice();
			this.#next = fixedTable.#next;
			this.#slots = fixedTable.#slots.slice();
		}
	}

	static {
		fixedTable = new NameTable(0);
	}

	get size(): number {
		return this.#texts.length;
	}

	/** How much memory it takes, if no name is a slice of a longer text. */
	get bytes(): number {
		return (
			2 * this.#units +
			8 * this.#texts.length +
			this.#records.byteLength +
			this.#slots.byteLength
		);
	}

	/** Forgets the names from number `size` on, which nothing may go on to use. */
	truncate(size: number): void {
		if (size >= this.#texts.length) return;
		for (const text of this.#texts.splice(size)) this.#units -= text.length;
		const slots = this.#slots;
		const records = this.#records;
		// A free slot ends the search for a name, so the others can't just stay where they are.
		this.#slots = new Int32Array(slots.length);
		for (let slot = 0; slot < slots.length; slot += SLOT_LENGTH) {
			const record = slots[slot]! - 1;
			if (record < 0) continue;
			const name = ~records[record]!;
			if (name < size) place(this.#slots, record, slots[slot + 1]!);
			else if (name === size) this.#next = record;
		}
		// A long text among them can have taken most of the room.
		if (records.length > 2 * this.#next) this.#records = records.slice(0, 2 * this.#next);
	}

	/** The number of what `text` has from `from` to `to`, which becomes a string if it is new. */
	intern(text: string, from = 0, to = text.length): number {
		const end = this.#write(text, from, to);
		const hash = this.#hash(end);
		const found = this.#find(end, hash);
		return found < 0 ? this.#add(text.slice(from, to), end, hash, ~found) : found;
	}

	/**
	 * The number of the word from `start` on, which becomes a string only if it is new, and
	 * `wordEnd` says where it ends. The caller knows that its first code unit is ASCII and part of
	 * it. Returns -1 if one of the others is an escape or no ASCII, which this can't tell from the
	 * end of the word.
	 */
	internWord(text: string, start: number): number {
		let records = this.#records;
		let end = this.#next + 1;
		let hash = 0;
		let word = text.charCodeAt(start);
		let unit = 0;
		let at = start + 1;
		for (; at < text.length; at++) {
			unit = text.charCodeAt(at);
			if (unit >= 128 || ASCII_ID_PART[unit] === 0) break;
			if (word < FULL_WORD) word = (word << 8) | unit;
			else {
				if (end + 2 >= records.length) records = this.#grow(end);
				records[end++] = word;
				hash = hashWord(hash, word);
				word = unit;
			}
		}
		if (unit >= 128 || unit === 92) return -1;
		records[end++] = word;
		hash = hashWord(hash, word);
		this.wordEnd = at;
		const found = this.#find(end, hash);
		return found < 0 ? this.#add(text.slice(start, at), end, hash, ~found) : found;
	}

	/**
	 * The number of the string that `quote` ends and whose first code unit is at `start`, where
	 * `wordEnd` says what comes after the quote. Returns -1 if that takes more than comparing code
	 * units: with an escape, a line terminator or the end of the text in it, or with no ASCII.
	 */
	internString(text: string, start: number, quote: number): number {
		let records = this.#records;
		let end = this.#next + 1;
		let hash = 0;
		let word = 0;
		for (let at = start; at < text.length; at++) {
			const unit = text.charCodeAt(at);
			if (unit === quote) {
				if (word !== 0) {
					records[end++] = word;
					hash = hashWord(hash, word);
				}
				this.wordEnd = at + 1;
				const found = this.#find(end, hash);
				return found < 0 ? this.#add(text.slice(start, at), end, hash, ~found) : found;
			}
			if (unit >= 128 || ASCII_STRING_PART[unit] === 0) return -1;
			if (word < FULL_WORD) word = (word << 8) | unit;
			else {
				if (end + 2 >= records.length) records = this.#grow(end);
				records[end++] = word;
				hash = hashWord(hash, word);
				word = unit;
			}
		}
		return -1;
	}

	has(text: string): boolean {
		const end = this.#write(text, 0, text.length);
		return this.#find(end, this.#hash(end)) >= 0;
	}

	text(name: number): string {
		const text = this.#texts[name];
		if (text === undefined) throw new Error(`no name ${name}`);
		return text;
	}

	/** Writes the record of a part of `text` after the last one, and returns where it ends. */
	#write(text: string, from: number, to: number): number {
		let end = this.#next + 1;
		const records = this.#withRoom(end + ((to - from) >>> 2) + 1);
		let word = 0;
		for (let at = from; at < to; at++) {
			const unit = text.charCodeAt(at);
			if (unit === 0 || unit >= 128) return this.#writeWide(text, from, to);
			if (word < FULL_WORD) word = (word << 8) | unit;
			else {
				records[end++] = word;
				word = unit;
			}
		}
		if (word !== 0) records[end++] = word;
		return end;
	}

	#writeWide(text: string, from: number, to: number): number {
		let end = this.#next + 1;
		const records = this.#withRoom(end + to - from);
		for (let at = from; at < to; at++) records[end++] = WIDE | text.charCodeAt(at);
		return end;
	}

	/** The records with room for one that ends at `end`, and for the start of one after it. */
	#withRoom(end: number): Int32Array {
		return end + 2 < this.#records.length ? this.#records : this.#grow(end);
	}

	#grow(end: number): Int32Array {
		return (this.#records = grown(this.#records, end + 3));
	}

	/** The hash of the record that ends at `end`, after the last one. */
	#hash(end: number): number {
		const records = this.#records;
		let hash = 0;
		for (let at = this.#next + 1; at < end; at++) hash = hashWord(hash, records[at]!);
		return hash;
	}

	/**
	 * The number of the name that has the same record as the one that ends at `end`, after the last
	 * one, or the complement of the slot that is free for it.
	 */
	#find(end: number, hash: number): number {
		const slots = this.#slots;
		const records = this.#records;
		const next = this.#next;
		let slot = firstSlot(slots, hash);
		for (;;) {
			const record = slots[slot]! - 1;
			if (record < 0) return ~slot;
			if (slots[slot + 1] === hash) {
				let at = next + 1;
				let other = record + 1;
				while (at < end && records[at] === records[other]) {
					at++;
					other++;
				}
				if (at === end && records[other]! < 0) return ~records[record]!;
			}
			slot = (slot + SLOT_LENGTH) & (slots.length - 1);
		}
	}

	/** Makes the record that ends at `end` the one of `text`. Its slot is free. */
	#add(text: string, end: number, hash: number, slot: number): number {
		const slots = this.#slots;
		slots[slot] = this.#next + 1;
		slots[slot + 1] = hash;
		const name = this.#texts.push(text) - 1;
		this.#units += text.length;
		this.#next = end;
		this.#withRoom(end + 1)[end] = ~(name + 1);
		if (2 * SLOT_LENGTH * (name + 1) > slots.length) this.#spread();
		return name;
	}

	#spread(): void {
		const slots = this.#slots;
		const larger = new Int32Array(2 * slots.length);
		for (let slot = 0; slot < slots.length; slot += SLOT_LENGTH)
			if (slots[slot] !== 0) place(larger, slots[slot]! - 1, slots[slot + 1]!);
		this.#slots = larger;
	}
}

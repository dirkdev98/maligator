import { keywords } from "./tokens.ts";

const words: ReadonlyArray<string> = [...keywords.keys()];

/** How many threads and how many tables of each have ids of their own, within 31 bits. */
const THREADS = 2 ** 11;
const TABLES = 2 ** 20;

/** A slot has the number of its name plus one, where 0 says that it is free, and the hash. */
const SLOT_LENGTH = 2;

let tables = 0;

/**
 * Adds a UTF-16 code unit to the hash of the part of a name before it, which is 0 for no part.
 * Whoever walks a name anyway can hash it on the way.
 */
export function hashUnit(hash: number, unit: number): number {
	return Math.imul(hash ^ unit, 0x01000193);
}

function hashOf(text: string, start: number, end: number): number {
	let hash = 0;
	for (let at = start; at < end; at++) hash = hashUnit(hash, text.charCodeAt(at));
	return hash;
}

/** The slot to look in first. A product has its best bits at the top, and the mask drops those. */
function firstSlot(slots: Int32Array, hash: number): number {
	return (hash ^ (hash >>> 15)) & (slots.length - SLOT_LENGTH);
}

/** Puts a name that `slots` doesn't have in the first slot that is free for it. */
function place(slots: Int32Array, name: number, hash: number): void {
	let slot = firstSlot(slots, hash);
	while (slots[slot] !== 0) slot = (slot + SLOT_LENGTH) & (slots.length - 1);
	slots[slot] = name + 1;
	slots[slot + 1] = hash;
}

const wordSlots = new Int32Array(SLOT_LENGTH * 512);
for (const [name, word] of words.entries())
	place(wordSlots, name, hashOf(word, 0, word.length));

/**
 * Identifiers and string values, each by a number, so that scanning and binding index arrays
 * instead of hashing text. Keywords have the first numbers, in the order of their tokens: a
 * single lookup gives the scanner both the name of a word and its kind.
 *
 * Numbers follow the order in which a table first sees the names, so they never belong in a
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
	readonly #texts = [...words];
	/** How many code units the names have together. */
	#units = 0;
	/**
	 * Finds a name by its hash, with open addressing. It is no `Map`, as that needs a string to
	 * look for: most words of a source were in it before, and a string for each of those would
	 * only be there to be hashed.
	 */
	#slots = wordSlots.slice();

	/**
	 * `thread` is the host's number for the thread that makes the table, which no other thread
	 * may have that exchanges bodies with it: 0 for the main one, and up to 2,047 for others. The
	 * compiler can't find that out itself, as it imports nothing from its host.
	 */
	constructor(thread: number) {
		if (!Number.isInteger(thread) || thread < 0 || thread >= THREADS)
			throw new RangeError(`no thread ${thread}: there are ids for ${THREADS}`);
		this.id = thread * TABLES + (tables++ % (TABLES - 1)) + 1;
	}

	get size(): number {
		return this.#texts.length;
	}

	/** How much memory it takes, if no name is a slice of a longer text. */
	get bytes(): number {
		return 2 * this.#units + 8 * this.#texts.length + this.#slots.byteLength;
	}

	/** Forgets the names from number `size` on, which nothing may go on to use. */
	truncate(size: number): void {
		for (const text of this.#texts.splice(size)) this.#units -= text.length;
		const slots = this.#slots;
		// A free slot ends the search for a name, so the others can't just stay where they are.
		this.#slots = new Int32Array(slots.length);
		for (let slot = 0; slot < slots.length; slot += SLOT_LENGTH)
			if (slots[slot]! > 0 && slots[slot]! <= size)
				place(this.#slots, slots[slot]! - 1, slots[slot + 1]!);
	}

	/**
	 * The number of what `text` has from `start` to `end`, which becomes a string only if it is
	 * new. A `hash` has to be the one that `hashUnit` gives for these code units.
	 */
	intern(
		text: string,
		start = 0,
		end = text.length,
		hash = hashOf(text, start, end),
	): number {
		const slots = this.#slots;
		let slot = firstSlot(slots, hash);
		for (;;) {
			const name = slots[slot]! - 1;
			if (name < 0) break;
			if (slots[slot + 1] === hash && this.#spells(name, text, start, end)) return name;
			slot = (slot + SLOT_LENGTH) & (slots.length - 1);
		}
		const name = this.#texts.length;
		this.#texts.push(text.slice(start, end));
		this.#units += end - start;
		slots[slot] = name + 1;
		slots[slot + 1] = hash;
		if (2 * SLOT_LENGTH * (name + 1) > slots.length) this.#grow();
		return name;
	}

	has(text: string): boolean {
		const slots = this.#slots;
		const hash = hashOf(text, 0, text.length);
		let slot = firstSlot(slots, hash);
		while (slots[slot] !== 0) {
			if (
				slots[slot + 1] === hash &&
				this.#spells(slots[slot]! - 1, text, 0, text.length)
			)
				return true;
			slot = (slot + SLOT_LENGTH) & (slots.length - 1);
		}
		return false;
	}

	text(name: number): string {
		const text = this.#texts[name];
		if (text === undefined) throw new Error(`no name ${name}`);
		return text;
	}

	#spells(name: number, text: string, start: number, end: number): boolean {
		const known = this.#texts[name]!;
		if (known.length !== end - start) return false;
		for (let at = 0; at < known.length; at++)
			if (known.charCodeAt(at) !== text.charCodeAt(start + at)) return false;
		return true;
	}

	#grow(): void {
		const slots = this.#slots;
		const larger = new Int32Array(2 * slots.length);
		for (let slot = 0; slot < slots.length; slot += SLOT_LENGTH)
			if (slots[slot] !== 0) place(larger, slots[slot]! - 1, slots[slot + 1]!);
		this.#slots = larger;
	}
}

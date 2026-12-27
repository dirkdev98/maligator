import { keywords } from "./tokens.ts";

const words: ReadonlyArray<string> = [...keywords.keys()];
const wordNames = new Map(words.map((word, name) => [word, name]));

/** How many threads and how many tables of each have ids of their own, within 31 bits. */
const THREADS = 2 ** 11;
const TABLES = 2 ** 20;

let tables = 0;

/**
 * Identifiers and string values, each by a number, so that scanning and binding index arrays
 * instead of hashing text. Keywords have the first numbers, in the order of their tokens: a
 * single lookup gives the scanner both the name of a word and its kind.
 *
 * Numbers follow the order in which a table first sees the names, so they never belong in a
 * durable key. A table only grows: parsing a changed module with the table of the version
 * before it gives every name it had the same number.
 */
export class NameTable {
	/**
	 * Tells the tables of this process apart, so that a body which reaches another thread
	 * without being detached doesn't pass for one of a table there. Never zero. An id comes back
	 * after a million tables of one thread, long after anything reads a body of the first.
	 */
	readonly id: number;
	readonly #names = new Map(wordNames);
	readonly #texts = [...words];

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

	intern(text: string): number {
		let name = this.#names.get(text);
		if (name === undefined) {
			name = this.#texts.length;
			this.#texts.push(text);
			this.#names.set(text, name);
		}
		return name;
	}

	text(name: number): string {
		const text = this.#texts[name];
		if (text === undefined) throw new Error(`no name ${name}`);
		return text;
	}
}

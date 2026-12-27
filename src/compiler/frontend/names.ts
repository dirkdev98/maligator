import { keywords } from "./tokens.ts";

const words: ReadonlyArray<string> = [...keywords.keys()];
const wordNames = new Map(words.map((word, name) => [word, name]));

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
	/** Tells the tables of this process apart. Never zero. */
	readonly id = ++tables;
	readonly #names = new Map(wordNames);
	readonly #texts = [...words];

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

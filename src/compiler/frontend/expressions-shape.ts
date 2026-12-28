import { singleArgumentMethodCall } from "../runtime-operations.ts";
import type { NameTable } from "./names.ts";

export function isArrayReader(name: string): boolean {
	return name === "includes" || name === "indexOf" || name === "join";
}

/** These methods can consume a RegExp without exposing it when the primordials are fixed. */
export function isStringRegExpMethod(name: string): boolean {
	return (
		name === "match" ||
		name === "replace" ||
		name === "replaceAll" ||
		name === "search" ||
		name === "split"
	);
}

/** What the call of a method has to know of its name. */
export const MethodKind = {
	none: 1,
	/** An operation can stand in for the call; see `singleArgumentMethodCall`. */
	fast: 2,
	/** See `isArrayReader`. */
	arrayReader: 4,
	/** It is one of a RegExp, which it leaves alone but for `lastIndex`. */
	ofRegExp: 8,
	/** See `isStringRegExpMethod`. */
	takesRegExp: 16,
} as const;

/** The `MethodKind` bits of each name that a call asked for, so that only the first compares text. */
export class MethodNames {
	/** By the number of the name, and 0 for what nothing asked for yet. */
	#kinds = new Uint8Array(512);

	kindOf(names: NameTable, name: number): number {
		const known = name < this.#kinds.length ? this.#kinds[name]! : 0;
		return known === 0 ? this.#add(names, name) : known;
	}

	/** Goes on to another table. The one so far had `count` names. */
	reset(count: number): void {
		this.#kinds.fill(0, 0, count);
	}

	#add(names: NameTable, name: number): number {
		if (name >= this.#kinds.length) {
			const kinds = new Uint8Array(Math.max(names.size, 2 * this.#kinds.length));
			kinds.set(this.#kinds);
			this.#kinds = kinds;
		}
		const text = names.text(name);
		const kind =
			MethodKind.none |
			(singleArgumentMethodCall(text) === undefined ? 0 : MethodKind.fast) |
			(isArrayReader(text) ? MethodKind.arrayReader : 0) |
			(text === "test" || text === "exec" ? MethodKind.ofRegExp : 0) |
			(isStringRegExpMethod(text) ? MethodKind.takesRegExp : 0);
		this.#kinds[name] = kind;
		return kind;
	}
}

/** Reuses source searches as completed functions advance through the file. */
export class ReceiverSpelling {
	readonly #text: string;
	#nextThis: number;
	#nextSuper: number;
	#lastThis = -1;
	#lastSuper = -1;

	constructor(text: string) {
		this.#text = text;
		this.#nextThis = text.indexOf("this");
		this.#nextSuper = text.indexOf("super");
	}

	includes(start: number, end: number, erased?: ReadonlyArray<number>): boolean {
		const thisLimit = end - 4;
		const superLimit = end - 5;
		if (this.#nextThis >= 0 && this.#nextThis <= thisLimit) {
			this.#lastThis = this.#text.lastIndexOf("this", thisLimit);
			this.#nextThis = this.#text.indexOf("this", thisLimit + 1);
		}
		if (this.#nextSuper >= 0 && this.#nextSuper <= superLimit) {
			this.#lastSuper = this.#text.lastIndexOf("super", superLimit);
			this.#nextSuper = this.#text.indexOf("super", superLimit + 1);
		}
		if (erased === undefined) return Math.max(this.#lastThis, this.#lastSuper) >= start;
		return (
			this.#survives("this", this.#lastThis, start, erased) ||
			this.#survives("super", this.#lastSuper, start, erased)
		);
	}

	#survives(
		word: string,
		last: number,
		start: number,
		erased: ReadonlyArray<number>,
	): boolean {
		for (let at = last; at >= start; at = this.#text.lastIndexOf(word, at - 1)) {
			let covered = false;
			for (let index = 0; index < erased.length; index += 2) {
				const left = erased[index]!;
				const right = erased[index + 1]!;
				if (left < right && left < at + word.length && right > at) {
					covered = true;
					break;
				}
			}
			if (!covered) return true;
			if (at === 0) break;
		}
		return false;
	}
}

const NEWER_SCRIPTS =
	/(\\[pP]\{(?:Script|Script_Extensions|sc|scx)=)(?:Beria_Erfe|Berf|Jurchen|Jurc|Proto_Cuneiform|Pcun|Seal|Sidetic|Sidt|Tai_Yo|Tayo|Tolong_Siki|Tols)\}/g;

/** Whether the host can make a RegExp whose syntax the runtime accepts. */
export function validateRegExp(pattern: string, flags: string): boolean {
	try {
		new RegExp(pattern, flags);
		return true;
	} catch (error) {
		if (!(error instanceof SyntaxError)) throw error;
		// The production parser screens these known scripts against the host grammar with Latin.
		const known = pattern.replace(NEWER_SCRIPTS, "$1Latin}");
		if (known === pattern) throw error;
		try {
			new RegExp(known, flags);
		} catch {
			throw error;
		}
		return false;
	}
}

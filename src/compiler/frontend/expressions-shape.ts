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

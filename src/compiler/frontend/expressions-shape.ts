import { singleArgumentMethods } from "../runtime-operations.ts";
import { fixedName, fixedNames } from "./names.ts";

const ARRAY_READERS: ReadonlyArray<string> = ["includes", "indexOf", "join"];
const STRING_REGEXP_METHODS: ReadonlyArray<string> = [
	"match",
	"replace",
	"replaceAll",
	"search",
	"split",
];

export function isArrayReader(name: string): boolean {
	return ARRAY_READERS.includes(name);
}

/** These methods can consume a RegExp without exposing it when the primordials are fixed. */
export function isStringRegExpMethod(name: string): boolean {
	return STRING_REGEXP_METHODS.includes(name);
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

/** The `MethodKind` bits by the number of the name. */
const methodKinds = new Uint8Array(fixedNames).fill(MethodKind.none);
for (const [kind, methods] of [
	[MethodKind.fast, singleArgumentMethods],
	[MethodKind.arrayReader, ARRAY_READERS],
	[MethodKind.ofRegExp, ["exec", "test"]],
	[MethodKind.takesRegExp, STRING_REGEXP_METHODS],
] as const)
	for (const method of methods) methodKinds[fixedName(method)]! |= kind;

/** The `MethodKind` bits of what the table calls `name`. */
export function methodKind(name: number): number {
	return name < fixedNames ? methodKinds[name]! : MethodKind.none;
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
		// Substituting Latin lets the host check the remaining grammar when its Unicode
		// tables lag the runtime.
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

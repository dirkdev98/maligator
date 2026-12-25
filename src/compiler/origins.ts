import type { Origin } from "./calls.ts";
import { LOCKED_MEMBERS } from "./locked-members.generated.ts";

/**
 * Every value something can hold: an `Origin` that starts with a letter of `Root` or of
 * `Known`. An operation nobody can follow gives `UNKNOWN`.
 */
export type Found = ReadonlyArray<Origin>;

export const Known = {
	/** A string constant. */
	text: "'",
	/** A string that only the running program knows, after what it is known to start with. */
	string: '"',
	/** A symbol, which names no global. */
	symbol: "@",
	/** Any other primitive. */
	primitive: "0",
	/**
	 * What a path from the global object leads to. Its first name alone stands for whatever
	 * the global object holds then. Only `isOriginal` tells that it is a built-in.
	 */
	builtin: "#",
	/** The global object. */
	global: "g",
	/** A parameter: its index, a tab, and the function. */
	parameter: "p",
	/** What a call of a function of the module gives, by that function. */
	result: "c",
	/** A constant of the module, by name. */
	constant: "k",
	/** A new object literal whose properties are all plain data, with no `get` or `set` among them. */
	record: "{",
	unknown: "?",
} as const;

export const UNKNOWN: Found = [Known.unknown];

const ORIGINALS: ReadonlySet<string> = new Set(
	[...LOCKED_MEMBERS].flatMap(([name, members]) => [
		name,
		...members.split(" ").map((member) => `${name}.${member}`),
	]),
);

/**
 * Whether a path from the global object leads to a built-in that no program can replace
 * while those are locked, or to nothing. A program can add members to a locked built-in,
 * but not to its prototype.
 */
export function isOriginal(path: string): boolean {
	if (ORIGINALS.has(path)) return true;
	const end = path.lastIndexOf(".");
	const owner = path.slice(0, end);
	return end > 0 && owner.endsWith(".prototype") && ORIGINALS.has(owner);
}

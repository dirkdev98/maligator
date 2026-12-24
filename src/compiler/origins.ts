import type { Origin } from "./calls.ts";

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
	/** A built-in, by its path from the global object. */
	builtin: "#",
	/** The global object. */
	global: "g",
	/** A parameter: its index, a tab, and the function. */
	parameter: "p",
	/** A constant of the module, by name. */
	constant: "k",
	/** A new object literal whose properties are all plain data, with no `get` or `set` among them. */
	record: "{",
	unknown: "?",
} as const;

export const UNKNOWN: Found = [Known.unknown];

import type { EncodedConstant } from "../facts.ts";
import { ANY, Type } from "../value-types.ts";

/**
 * What the solver of the whole program knows about the operations of a function. Generated
 * code uses an answer without a test, so each one holds on every run of the program: it
 * lists everything that can happen at its operation, or says that it can't.
 *
 * An operation is named by the symbol of its function and its index in the SSA that the
 * function was described from, which is what `AnalyzedModule.family` gives a plan before
 * anything rewrites it. Whoever rewrites the body asks first, or keeps the index of what it
 * moves. A private entry asks under the symbol of its function.
 *
 * Unknown is an answer like any other: `targets`, `receivers`, `objects` and `holders` are
 * left out where the set is open, and kinds are `ANY_KIND`. A build that solves nothing, an
 * operation that no description has, and a function that the inputs don't cover all read as
 * unknown, so a consumer has one case for all of them.
 */

/**
 * The kinds of a value: the bits of `Type`, with a Number split in two, and the marker that
 * no value of the language is.
 */
export const Kind = {
	/** A Number that is no int32. One that can be any Number has `int32` as well. */
	double: Type.number,
	boolean: Type.boolean,
	undefined: Type.undefined,
	null: Type.null,
	string: Type.string,
	object: Type.object,
	bigint: Type.bigint,
	symbol: Type.symbol,
	int32: 1 << 8,
	/** What a binding or an element holds before it has a value. */
	empty: 1 << 9,
} as const;

export const ANY_KIND = ANY | Kind.int32 | Kind.empty;

/** The `Type` bits of solved kinds, where an int32 is a Number and the marker is nothing. */
export function typesOf(kinds: number): number {
	return (kinds & ANY) | ((kinds & Kind.int32) === 0 ? 0 : Type.number);
}

/**
 * Every object that one place of the program makes, as one. The name says which place, by
 * what it starts with:
 *
 * - `<symbol>@<index>`: what the operation at that index of a function makes: a literal, an
 *   array, a regular expression, the result of a built-in that makes an object;
 * - `<symbol>`: the function objects of a function, whichever closure;
 * - a letter of `Made` and a symbol: what belongs to a function;
 * - a letter of `Made` and a module id: what belongs to a module;
 * - `Made.builtin` and its path from the global object: a built-in.
 *
 * No symbol has an `@` or starts with one of the letters.
 */
export type ObjectName = string;

export const Made = {
	/** The instances that `new` of a function makes. */
	instance: "new:",
	/** The `prototype` of a function. */
	prototype: "proto:",
	/** The `exports` of a CommonJS module. */
	exports: "exports:",
	namespace: "ns:",
	builtin: "#",
} as const;

export function madeAt(symbol: string, at: number): ObjectName {
	return `${symbol}@${at}`;
}

/** Where an answer stops knowing, for a list of what costs the most. */
export interface Cause {
	readonly why: string;
	/** The operation that lets the object or value out, when one does. */
	readonly symbol?: string;
	readonly at?: number;
}

export interface SolvedValue {
	/** Bits of `Kind`. It has `Kind.object` whenever the value can be an object. */
	readonly kinds: number;
	/**
	 * The objects that it can be. Left out when it can be one that came from code nobody
	 * described: then it can be any object.
	 */
	readonly objects?: ReadonlyArray<ObjectName>;
	/** The primitive that it always is. */
	readonly constant?: EncodedConstant;
	readonly cause?: Cause;
}

/** Whether every object that the value can be is listed. */
export function isClosed({ kinds, objects }: SolvedValue): boolean {
	return (kinds & Kind.object) === 0 || objects !== undefined;
}

/** What a call, a `new` or a tagged template reaches. */
export interface SolvedCall {
	/**
	 * Every function that it can enter: the program's by symbol, built-ins by their path. Left
	 * out when the callee can be a function nobody described.
	 */
	readonly targets?: ReadonlyArray<ObjectName>;
	/** The kinds of what the callee gets as `this`, before a sloppy function converts it. */
	readonly receiver: number;
	/** The fewest arguments that it passes. */
	readonly least: number;
	readonly cause?: Cause;
}

/** Where an object has a name when the access gets there. */
export const Place = {
	/** A data property of its own that it has had since it was made. */
	own: 0,
	/** A data property of its own, unless it has none yet: then as `absent`. */
	maybe: 1,
	/** On the object named by `holder`, with nothing in between that can get the name. */
	inherited: 2,
	/** A getter or setter runs, which `value.objects` of a read can't tell. */
	accessor: 3,
	/** Nowhere on its chain, so a read gives undefined and a store adds the property. */
	absent: 4,
	unknown: 5,
} as const;
export type Place = (typeof Place)[keyof typeof Place];

/** A read, store, `in`, `delete` or definition of a property by a name that the code spells. */
export interface SolvedAccess {
	/** The objects that it is on. Left out when the receiver can be any object. */
	readonly receivers?: ReadonlyArray<ObjectName>;
	/** The kinds of the receiver, which can be a primitive that the access wraps. */
	readonly kinds: number;
	/** Per receiver: where it has the name. */
	readonly places?: ReadonlyArray<Place>;
	/** For `Place.inherited`: the object that every such receiver finds the name on. */
	readonly holder?: ObjectName;
	/** The group that all its receivers are in, for `Solved.group`. */
	readonly group?: string;
	/**
	 * What the property holds wherever a receiver has it: all that is ever stored under the
	 * name, and undefined when a read can come before the first store.
	 */
	readonly value: SolvedValue;
	readonly cause?: Cause;
}

/** The one place where every receiver of an access has the name, or `Place.unknown`. */
export function placeOf({ places }: SolvedAccess): Place {
	const [first = Place.unknown] = places ?? [];
	return places?.every((place) => place === first) ? first : Place.unknown;
}

export interface SolvedField {
	readonly name: string;
	/** Whether every object of the group has it from the start, so that no access can miss it. */
	readonly always: boolean;
	readonly value: SolvedValue;
}

/**
 * The objects that meet at an access whose receivers are all known, and those that meet
 * them elsewhere. Nothing reads or writes a member by a name that the code spells without
 * the solver seeing it, so a layout of the group needs no test.
 */
export interface SolvedGroup {
	/** The name of its first member, which stays while the members do. */
	readonly id: string;
	readonly members: ReadonlyArray<ObjectName>;
	/** The data properties that members get, by name. */
	readonly fields: ReadonlyArray<SolvedField>;
	/**
	 * Per member: the names in the order in which each of its objects gets them, or null when
	 * two of its objects can differ.
	 */
	readonly orders: ReadonlyArray<ReadonlyArray<string> | null>;
	/** A member can get a property under a name that only the run knows. */
	readonly computed?: Cause;
	readonly deletes?: Cause;
	/** A property of a member can become an accessor or get other attributes. */
	readonly redefines?: Cause;
	/** A member can be frozen, sealed or made to refuse new properties. */
	readonly freezes?: Cause;
	/** A member can get another prototype than it was made with. */
	readonly reprototypes?: Cause;
	/** A member is the prototype of other objects. */
	readonly inherited?: Cause;
}

/** What happens to the objects that an operation makes. */
export interface SolvedLifetime {
	/**
	 * The functions that can have one in a parameter, a value or their result. Left out when
	 * code nobody described can.
	 */
	readonly holders?: ReadonlyArray<string>;
	/**
	 * Whether one can be stored where it outlives the call that holds it: in a property or an
	 * element, a module binding, or a variable that a function captures.
	 */
	readonly stored: boolean;
	/** Whether anything tells one from another object with the same content. */
	readonly observed: boolean;
	readonly cause?: Cause;
}

export const UNKNOWN_VALUE: SolvedValue = { kinds: ANY_KIND };
export const UNKNOWN_CALL: SolvedCall = { receiver: ANY_KIND, least: 0 };
export const UNKNOWN_ACCESS: SolvedAccess = { kinds: ANY_KIND, value: UNKNOWN_VALUE };
export const UNKNOWN_LIFETIME: SolvedLifetime = { stored: true, observed: true };

/** The answers about the operations of one function that aren't unknown, by ascending index. */
export interface SolvedOperations {
	readonly values?: ReadonlyArray<readonly [at: number, answer: SolvedValue]>;
	readonly calls?: ReadonlyArray<readonly [at: number, answer: SolvedCall]>;
	readonly accesses?: ReadonlyArray<readonly [at: number, answer: SolvedAccess]>;
	readonly lifetimes?: ReadonlyArray<readonly [at: number, answer: SolvedLifetime]>;
}

/**
 * All that a family's code may take from the solver, as part of its `FamilyInputs`: an answer
 * that changes gives the family another record key, and one that stays leaves its code alone
 * whatever else the program changed.
 */
export interface SolvedInputs {
	/** Per function that the plan can ask about, by symbol: its own, and those it can copy. */
	readonly functions: ReadonlyArray<readonly [symbol: string, answers: SolvedOperations]>;
	/** The groups that those answers name. */
	readonly groups?: ReadonlyArray<SolvedGroup>;
}

/** Reads the answers of one function. */
export class Solved {
	readonly #inputs: SolvedInputs | undefined;
	readonly #operations: SolvedOperations;
	#values: ReadonlyMap<number, SolvedValue> | undefined;
	#calls: ReadonlyMap<number, SolvedCall> | undefined;
	#accesses: ReadonlyMap<number, SolvedAccess> | undefined;
	#lifetimes: ReadonlyMap<number, SolvedLifetime> | undefined;

	constructor(inputs: SolvedInputs | undefined, symbol: string) {
		this.#inputs = inputs;
		this.#operations =
			inputs?.functions.find(([named]) => named === symbol)?.[1] ?? NO_OPERATIONS;
	}

	/** The answers of another function, whose operations a copy of its body brought along. */
	of(symbol: string): Solved {
		return new Solved(this.#inputs, symbol);
	}

	/** What the operation gives: a parameter, `this`, a result, a captured or module binding, a field. */
	value(at: number): SolvedValue {
		this.#values ??= new Map(this.#operations.values);
		return this.#values.get(at) ?? UNKNOWN_VALUE;
	}

	call(at: number): SolvedCall {
		this.#calls ??= new Map(this.#operations.calls);
		return this.#calls.get(at) ?? UNKNOWN_CALL;
	}

	/** The operations for which this function has a call answer. */
	callAnswers(): Iterable<readonly [number, SolvedCall]> {
		return this.#operations.calls ?? [];
	}

	access(at: number): SolvedAccess {
		this.#accesses ??= new Map(this.#operations.accesses);
		return this.#accesses.get(at) ?? UNKNOWN_ACCESS;
	}

	/** Of an operation that makes an object. */
	lifetime(at: number): SolvedLifetime {
		this.#lifetimes ??= new Map(this.#operations.lifetimes);
		return this.#lifetimes.get(at) ?? UNKNOWN_LIFETIME;
	}

	group(id: string | undefined): SolvedGroup | undefined {
		return id === undefined
			? undefined
			: this.#inputs?.groups?.find((group) => group.id === id);
	}
}

const NO_OPERATIONS: SolvedOperations = {};

let checked = false;

/**
 * The checked configuration of the solver: code that uses an answer also tests it, and stops
 * the program with the operation and the answer where it doesn't hold. An answer is trusted
 * without a test everywhere else, so this is how a wrong one shows up as itself instead of
 * as a program that goes wrong later. Per worker, and off unless a tool or test asks for it.
 */
export function checkSolved(on: boolean): void {
	checked = on;
}

export function checksSolved(): boolean {
	return checked;
}

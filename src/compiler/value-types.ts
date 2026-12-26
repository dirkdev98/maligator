/**
 * The JavaScript types a value may hold, as a bit set. Code generation keeps a value
 * typed exactly `NUMBER` as an unboxed double, so every set has to be sound: a value
 * whose set lacks a type never holds it.
 */
export const Type = {
	number: 1,
	boolean: 2,
	undefined: 4,
	null: 8,
	string: 16,
	object: 32,
	bigint: 64,
	symbol: 128,
} as const;

export const ANY = 0xff;

/** What `Int32Of` gives for a value that is no int32, besides for this one itself. */
export const NO_INT32 = -(2 ** 31);

export const NULLISH = Type.undefined | Type.null;

/** Types whose values the collector never follows. */
export const UNTRACED = Type.number | Type.boolean | Type.undefined | Type.null;

/** Types whose conversions neither run code nor throw: no BigInt, Symbol or object. */
export const PRIMITIVE =
	Type.number | Type.boolean | Type.undefined | Type.null | Type.string;

/** What `typeof` gives, in the order of the runtime's results, with the types that give it. */
export const TYPEOF_ANSWERS: ReadonlyArray<{
	readonly answer: string;
	readonly types: number;
}> = [
	{ answer: "undefined", types: Type.undefined },
	{ answer: "object", types: Type.null | Type.object },
	{ answer: "boolean", types: Type.boolean },
	{ answer: "number", types: Type.number },
	{ answer: "string", types: Type.string },
	{ answer: "symbol", types: Type.symbol },
	{ answer: "bigint", types: Type.bigint },
	{ answer: "function", types: Type.object },
];

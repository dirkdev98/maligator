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

export const NULLISH = Type.undefined | Type.null;

/** Types whose conversions neither run code nor throw: no BigInt, Symbol or object. */
export const PRIMITIVE =
	Type.number | Type.boolean | Type.undefined | Type.null | Type.string;

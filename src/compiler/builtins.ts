import { Effect, UNKNOWN } from "./runtime-operations.ts";
import { ANY, Type } from "./value-types.ts";

/** The `owner` of the methods of strings. */
const STRING_METHODS = "String.prototype";

/** The `owner` of the functions that the global object holds. */
export const GLOBAL_FUNCTIONS = "globalThis";

/**
 * The built-in functions that code calls without reading them. A method of strings gets the
 * string as its receiver, and no other function in here uses the one it is called with.
 */
export const BUILTINS = [
	number("sqrt", 1),
	number("floor", 1),
	number("ceil", 1),
	number("trunc", 1),
	number("round", 1),
	number("abs", 1),
	number("sign", 1),
	number("imul", 2),
	number("max"),
	number("min"),
	{
		owner: "Array",
		name: "isArray",
		arity: 1,
		converts: false,
		returns: Type.boolean,
		// A revoked Proxy throws, and no other object runs code.
		effects: Effect.reads | Effect.throws | Effect.collects,
	},
	numberTest("isFinite"),
	numberTest("isInteger"),
	numberTest("isNaN"),
	{
		owner: GLOBAL_FUNCTIONS,
		name: "String",
		arity: 1,
		converts: true,
		returns: Type.string,
		effects: UNKNOWN,
	},
	method("at"),
	method("charAt"),
	method("charCodeAt"),
	method("codePointAt"),
	method("concat"),
	method("endsWith"),
	method("includes"),
	method("indexOf"),
	method("lastIndexOf"),
	method("localeCompare"),
	method("match"),
	method("matchAll"),
	method("normalize"),
	method("padEnd"),
	method("padStart"),
	method("repeat"),
	method("replace"),
	method("replaceAll"),
	method("search"),
	method("slice"),
	method("split"),
	method("startsWith"),
	method("substring"),
	method("toLowerCase"),
	method("toString"),
	method("toUpperCase"),
	method("trim"),
	method("trimEnd"),
	method("trimStart"),
] as const satisfies ReadonlyArray<Builtin>;

export interface Builtin {
	/** The global object that holds it, a path from one, or `GLOBAL_FUNCTIONS`. */
	readonly owner: string;
	readonly name: string;
	/** How many arguments a call has at least. It ignores the ones after those, unless this is 0. */
	readonly arity: number;
	/** Whether it converts its arguments, in order. */
	readonly converts: boolean;
	/** The `Type` bits of its result. */
	readonly returns: number;
	/** `Effect` bits for arguments of any kind. */
	readonly effects: number;
}

export type BuiltinName = (typeof BUILTINS)[number]["name"];

function number<Name extends string>(name: Name, arity = 0) {
	return {
		owner: "Math",
		name,
		arity,
		converts: true,
		returns: Type.number,
		effects: UNKNOWN,
	} as const;
}

/** Tells something about a Number, and gives false for any other value. */
function numberTest<Name extends string>(name: Name) {
	return {
		owner: "Number",
		name,
		arity: 1,
		converts: false,
		returns: Type.boolean,
		effects: 0,
	} as const;
}

function method<Name extends string>(name: Name) {
	return {
		owner: STRING_METHODS,
		name,
		arity: 0,
		converts: true,
		returns: ANY,
		effects: UNKNOWN,
	} as const;
}

/** By name, the indices in `BUILTINS` of the methods of strings. */
export const STRING_BUILTINS: ReadonlyMap<string, number> = new Map(
	BUILTINS.flatMap(({ owner, name }, index) =>
		owner === STRING_METHODS ? [[name, index] as const] : [],
	),
);

const BUILTIN_INDEX: ReadonlyMap<string, number> = new Map(
	BUILTINS.map(({ owner, name }, index) => [`${owner}.${name}`, index]),
);

/** The index of `owner.name` in `BUILTINS` when a call with `count` arguments can use it, or -1. */
export function builtinOf(owner: string, name: string, count: number): number {
	const index = BUILTIN_INDEX.get(`${owner}.${name}`);
	return index !== undefined && count >= BUILTINS[index]!.arity ? index : -1;
}

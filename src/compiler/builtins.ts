import { MATH_ENTRIES } from "./abi.ts";
import { ANY_OPERAND, Effect, Operand, UNKNOWN, useOf } from "./runtime-operations.ts";
import type { OperandUses, OperationRow, RuntimeName } from "./runtime-operations.ts";
import { ANY, Type } from "./value-types.ts";

const STRING_METHODS = "String.prototype";
export const GLOBAL_FUNCTIONS = "globalThis";

export const FORWARD_CALL = -1;
export const FORWARD_APPLY = -2;
export const REFLECT_APPLY = -3;

export function forwardsBuiltin(identity: number): boolean {
	return (
		identity === FORWARD_CALL || identity === FORWARD_APPLY || identity === REFLECT_APPLY
	);
}

const CONVERTED =
	Operand.converts | Operand.reads | Operand.changes | Operand.keeps | Operand.calls;
const RAISES = Effect.throws | Effect.collects;
const CONVERTS = RAISES | Effect.reads | Effect.reenters;

export interface BuiltinRecordUse {
	readonly argument: number;
	/** The contract's field-reading order, also used to encode the literal recipe. */
	readonly fields: ReadonlyArray<string>;
	readonly operation: RuntimeName;
}

export interface Builtin extends OperationRow {
	readonly owner: string;
	readonly name: string;
	/** The minimum arity accepted by the direct builtin lowering. */
	readonly arity: number;
	readonly returns: number;
	/** Whether the runtime pack has a leaf for it, the callback's symbol with `_leaf` after it. */
	readonly leaf?: true;
	readonly callback?: string;
	/** Whether compiled code calls it by its symbol, also when every operand is a Number. */
	readonly called?: true;
	/** Whether any operand may be converted. */
	readonly converts: boolean;
	readonly record?: BuiltinRecordUse;
}

function builtin<Owner extends string, Name extends string>(
	owner: Owner,
	name: Name,
	arity: number,
	returns: number,
	effects: number,
	use: OperandUses,
	{
		leaf,
		called,
		primitive,
		record,
		exception = "possible",
	}: Partial<
		Pick<Builtin, "leaf" | "called" | "primitive" | "exception" | "record">
	> = {},
) {
	return {
		owner,
		name,
		arity,
		returns,
		effects,
		exception,
		// The collector stays off while a known native runs, also for the conversions that
		// run code of the program in it. A poll of the function that calls one, as it
		// returns, would collect nothing sooner than the poll of its own caller.
		polls: (effects & Effect.reenters) !== 0,
		use,
		fresh: (returns & Type.object) === 0,
		converts: [...use.prefix, ...(use.repeat ?? [])].some(
			(bits) => (bits & Operand.converts) !== 0,
		),
		...(leaf === undefined ? {} : { leaf }),
		...(called === undefined ? {} : { called }),
		...(record === undefined ? {} : { record }),
		...(primitive === undefined ? {} : { primitive }),
	} satisfies Builtin;
}

function math<Name extends string>(name: Name, arity = 0) {
	const use =
		arity === 0
			? { prefix: [], repeat: [CONVERTED] }
			: { prefix: Array<number>(arity).fill(CONVERTED) };
	return builtin("Math", name, arity, Type.number, CONVERTS, use, {
		...(MATH_ENTRIES.has(name) ? { called: true } : {}),
		primitive: {
			effects: Effect.collects,
			exception: "never",
			use: { prefix: [] },
		},
	});
}

function numberTest<Name extends string>(name: Name) {
	// The stress call seam may collect even when the callback just inspects the tag.
	return builtin(
		"Number",
		name,
		1,
		Type.boolean,
		Effect.collects,
		{ prefix: [0] },
		{
			exception: "never",
		},
	);
}

function stringOfCodes<Name extends string>(name: Name) {
	return builtin(
		"String",
		name,
		0,
		Type.string,
		CONVERTS,
		{ prefix: [], repeat: [CONVERTED] },
		{
			leaf: true,
			// A symbol and a BigInt are no Number, and not every Number is a code point.
			primitive: {
				effects: RAISES,
				exception: "possible",
				use: { prefix: [] },
			},
		},
	);
}

function method<Name extends string>(
	name: Name,
	returns: number,
	argumentsUsed: number | ReadonlyArray<number>,
	leaf?: true,
) {
	const prefix = [
		CONVERTED,
		...(typeof argumentsUsed === "number"
			? Array<number>(argumentsUsed).fill(CONVERTED)
			: argumentsUsed),
	];
	return builtin(
		STRING_METHODS,
		name,
		0,
		returns,
		CONVERTS,
		{ prefix },
		leaf === undefined ? {} : { leaf },
	);
}

/** A symbol method can return any value outright, before String conversion. */
function symbolMethod<Name extends string>(
	name: Name,
	args: ReadonlyArray<number>,
	leaf?: true,
) {
	return builtin(
		STRING_METHODS,
		name,
		0,
		ANY,
		UNKNOWN,
		{ prefix: [ANY_OPERAND, ...args] },
		leaf === undefined ? {} : { leaf },
	);
}

/** Direct callback indices shared with the runtime pack and portable executor. */
export const BUILTINS = [
	math("sqrt", 1),
	math("floor", 1),
	math("ceil", 1),
	math("trunc", 1),
	math("round", 1),
	math("abs", 1),
	math("sign", 1),
	math("imul", 2),
	math("max"),
	math("min"),
	// IsArray follows proxy targets and throws on revocation without calling a trap.
	builtin("Array", "isArray", 1, Type.boolean, RAISES | Effect.reads, {
		prefix: [Operand.reads],
	}),
	numberTest("isFinite"),
	numberTest("isInteger"),
	numberTest("isNaN"),
	builtin(
		GLOBAL_FUNCTIONS,
		"String",
		1,
		Type.string,
		CONVERTS,
		{ prefix: [CONVERTED] },
		{
			leaf: true,
			primitive: {
				effects: Effect.collects,
				exception: "possible",
				use: { prefix: [] },
			},
		},
	),
	method("at", Type.string | Type.undefined, 1, true),
	method("charAt", Type.string, 1, true),
	method("charCodeAt", Type.number, 1, true),
	method("codePointAt", Type.number | Type.undefined, 1, true),
	builtin(
		STRING_METHODS,
		"concat",
		0,
		Type.string,
		CONVERTS,
		{ prefix: [CONVERTED], repeat: [CONVERTED] },
		{ leaf: true },
	),
	method("endsWith", Type.boolean, 2, true),
	method("includes", Type.boolean, 2, true),
	method("indexOf", Type.number, 2, true),
	method("lastIndexOf", Type.number, 2, true),
	method("localeCompare", Type.number, 3),
	symbolMethod("match", [ANY_OPERAND], true),
	symbolMethod("matchAll", [ANY_OPERAND]),
	method("normalize", Type.string, 1),
	method("padEnd", Type.string, 2, true),
	method("padStart", Type.string, 2, true),
	method("repeat", Type.string, 1, true),
	symbolMethod("replace", [ANY_OPERAND, ANY_OPERAND], true),
	symbolMethod("replaceAll", [ANY_OPERAND, ANY_OPERAND], true),
	symbolMethod("search", [ANY_OPERAND], true),
	method("slice", Type.string, 2, true),
	symbolMethod("split", [ANY_OPERAND, ANY_OPERAND], true),
	method("startsWith", Type.boolean, 2, true),
	method("substring", Type.string, 2, true),
	method("toLowerCase", Type.string, 0, true),
	// thisStringValue unwraps a String object directly and rejects other objects.
	builtin(STRING_METHODS, "toString", 0, Type.string, RAISES | Effect.reads, {
		prefix: [Operand.reads],
	}),
	method("toUpperCase", Type.string, 0, true),
	method("trim", Type.string, 0, true),
	method("trimEnd", Type.string, 0, true),
	method("trimStart", Type.string, 0, true),
	math("fround", 1),
	math("clz32", 1),
	math("f16round", 1),
	math("pow", 2),
	math("hypot", 0),
	math("atan2", 2),
	math("cbrt", 1),
	math("exp", 1),
	math("expm1", 1),
	math("log", 1),
	math("log1p", 1),
	math("log10", 1),
	math("log2", 1),
	math("sin", 1),
	math("cos", 1),
	math("tan", 1),
	math("asin", 1),
	math("acos", 1),
	math("atan", 1),
	math("sinh", 1),
	math("cosh", 1),
	math("tanh", 1),
	math("asinh", 1),
	math("acosh", 1),
	math("atanh", 1),
	numberTest("isSafeInteger"),
	builtin(
		"Object",
		"defineProperty",
		3,
		Type.object,
		UNKNOWN,
		{
			prefix: [ANY_OPERAND, CONVERTED, ANY_OPERAND],
		},
		{
			record: {
				argument: 2,
				fields: ["enumerable", "configurable", "value", "writable", "get", "set"],
				operation: "definePropertyFields",
			},
		},
	),
	builtin("Object.prototype", "hasOwnProperty", 0, Type.boolean, CONVERTS, {
		prefix: [CONVERTED, CONVERTED],
	}),
	{
		...builtin("Array.prototype", "push", 0, Type.number, UNKNOWN, {
			prefix: [ANY_OPERAND],
			repeat: [ANY_OPERAND],
		}),
		callback: "mal_builtin_array_push",
	},
	{
		...builtin("Array.prototype", "pop", 0, ANY, UNKNOWN, { prefix: [ANY_OPERAND] }),
		callback: "mal_builtin_array_pop",
	},
	// A Proxy has a trap for it.
	builtin("Object", "getPrototypeOf", 1, Type.object | Type.null, UNKNOWN, {
		prefix: [ANY_OPERAND],
	}),
	stringOfCodes("fromCharCode"),
	stringOfCodes("fromCodePoint"),
] as const satisfies ReadonlyArray<Builtin>;

/** The C callback spelling shared by the generated entries and their identity tests. */
function builtinSymbol(owner: string, name: string): string {
	const member = name
		.replace("NaN", "Nan")
		.replace(/([a-z0-9])([A-Z])/g, "$1_$2")
		.replace(/([A-Z])([A-Z][a-z])/g, "$1_$2")
		.toLowerCase();
	return `${owner.toLowerCase().replace(".", "_")}_${member}`;
}

export const BUILTIN_CALLBACK_SYMBOLS = BUILTINS.map(
	({ owner, name, callback }: Builtin) =>
		callback ??
		(owner === GLOBAL_FUNCTIONS
			? `mal_builtin_${name.toLowerCase()}_constructor`
			: `mal_builtin_${builtinSymbol(owner, name)}`),
);

export function nativeIdentity(callback: string): string {
	return `mal_identity_${callback}`;
}

export type BuiltinName = (typeof BUILTINS)[number]["name"];

/** String method receiver is operand zero. Surplus arguments can be ignored. */
export function builtinOperandUse(index: number, operand: number): number {
	const builtin = BUILTINS[index];
	return builtin === undefined || !Number.isInteger(operand) || operand < 0
		? ANY_OPERAND
		: useOf(builtin.use, operand, 0);
}

export function builtinResultIsFresh(index: number): boolean {
	return BUILTINS[index]?.fresh ?? false;
}

/** Whether a builtin makes the string of the codes that it gets. */
export function builtinOfCodes(index: number): boolean {
	return BUILTINS[index]?.owner === "String";
}

export function builtinMayThrow(index: number): boolean {
	return BUILTINS[index]?.exception !== "never";
}

/** Above the digits of its fields a recipe says what a descriptor of constant flags defines. */
const RECIPE_FIELDS = (1 << 18) - 1;
const PLAIN_DATA = 1 << 18;
const PLAIN_FLAGS_SHIFT = 19;
const PLAIN_VALUE_SHIFT = 22;
/** The bits of `MalPropertyFlags`. */
const PLAIN_FLAGS: ReadonlyMap<string, number> = new Map([
	["writable", 1],
	["enumerable", 2],
	["configurable", 4],
]);

/**
 * What a recipe has besides the fields in `names` when they describe data whose flags are all
 * constants, so that the runtime needs no look at them: the flags, and where the value is.
 * `flag` gives the constant that a field has, or undefined.
 */
export function plainDescriptor(
	names: ReadonlyArray<string>,
	flag: (field: number) => boolean | undefined,
): number {
	let flags = 0;
	let value = 0;
	for (const [field, name] of names.entries()) {
		const bit = PLAIN_FLAGS.get(name);
		const set = bit === undefined ? undefined : flag(field);
		if (name === "value") value = field + 1;
		else if (bit === undefined || set === undefined) return 0;
		else if (set) flags |= bit;
	}
	return PLAIN_DATA | (flags << PLAIN_FLAGS_SHIFT) | (value << PLAIN_VALUE_SHIFT);
}

/** The names that the recipe of a record spells, in the order of the values it goes with. */
export function recordFields(use: BuiltinRecordUse, recipe: number): Array<string> {
	const names: Array<string> = [];
	for (let left = recipe & RECIPE_FIELDS; left !== 0; left >>>= 3)
		names.unshift(use.fields[(left & 7) - 1]!);
	return names;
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

export function builtinIndex(path: string): number | undefined {
	return BUILTIN_INDEX.get(path);
}

export function builtinIdentity(path: string): number | undefined {
	return path === "Reflect.apply" ? REFLECT_APPLY : builtinIndex(path);
}

/** Prototype calls carry their explicit receiver before the arguments. */
export function builtinHasReceiver(index: number): boolean {
	return BUILTINS[index]!.owner.endsWith(".prototype");
}

/** The index of `owner.name` in `BUILTINS` when a call with `count` arguments can use it, or -1. */
export function builtinOf(owner: string, name: string, count: number): number {
	const index = BUILTIN_INDEX.get(`${owner}.${name}`);
	return index !== undefined && count >= BUILTINS[index]!.arity ? index : -1;
}

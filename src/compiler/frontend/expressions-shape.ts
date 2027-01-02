import { lockedPathKind } from "../locked-write-policy.ts";
import { singleArgumentMethods } from "../runtime-operations.ts";
import { HirOp } from "./hir.ts";
import type { BodyReader } from "./hir.ts";
import { fixedName, fixedNames } from "./names.ts";

const ARRAY_READERS: ReadonlyArray<string> = ["includes", "indexOf", "join"];
const STRING_REGEXP_METHODS: ReadonlyArray<string> = [
	"match",
	"replace",
	"replaceAll",
	"search",
	"split",
];

/**
 * The built-in whose prototype gives a method to the empty literal that ends at `end`, as
 * `{}.toString` and `[].slice` are short for `Object.prototype.toString` and
 * `Array.prototype.slice`. Only fixed primordials make the two the same.
 */
export function literalMethodOwner(
	reader: BodyReader,
	end: number,
	name: string,
): "Object" | "Array" | undefined {
	const { pc } = reader;
	reader.seek(end);
	const owner =
		reader.op === HirOp.EndObject
			? "Object"
			: reader.op === HirOp.EndArray
				? "Array"
				: undefined;
	if (owner !== undefined) reader.seek(end - 1);
	const isEmpty = Number(reader.op) === (owner === "Object" ? HirOp.Object : HirOp.Array);
	reader.seek(pc);
	return owner !== undefined &&
		isEmpty &&
		lockedPathKind(`${owner}.prototype.${name}`) === "function"
		? owner
		: undefined;
}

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

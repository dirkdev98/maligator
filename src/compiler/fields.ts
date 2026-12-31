import { Op } from "./ir.ts";
import type { FamilyIr } from "./ir.ts";
import { LOCKED_FUNCTIONS } from "./locked-members.generated.ts";

/**
 * How operations make records and get at their fields. An object literal and an array
 * literal are the same to whoever follows one: an array is a record whose fields have its
 * indices for names, next to `length`.
 */

/**
 * The field that only an array has, for a reader that iterates its record. It holds no value,
 * so nothing carries it. No property that the language can name by itself has this name.
 */
export const ITERATED = "\uD800";

type Operations = Pick<
	FamilyIr,
	"op" | "a" | "b" | "c" | "constants" | "names" | "fixedBuiltins"
>;

/** Whether an operation makes an object that nothing else knows about, from its operands. */
export function isLiteral(op: number): boolean {
	return op === Op.Object || op === Op.Array;
}

/** The name of a field that an index reads or writes. */
export function isIndex(name: string): boolean {
	const index = Number(name);
	return (
		Number.isInteger(index) && index >= 0 && index < 2 ** 32 - 1 && String(index) === name
	);
}

/** The names that `Object.prototype` has: those of functions, and one accessor. */
const INHERITED: ReadonlySet<string> = new Set([
	...LOCKED_FUNCTIONS.get("Object.prototype")!.split(" "),
	"__proto__",
]);

/**
 * Whether an object literal that defines no property of this name reads as `undefined` there.
 * Nothing can add one to the prototype of a locked built-in.
 */
export function isMissing(
	{ fixedBuiltins }: Pick<Operations, "fixedBuiltins">,
	name: string,
): boolean {
	return fixedBuiltins === true && !isInherited(name);
}

/** Whether an object without a property of this name can have it from `Object.prototype`. */
export function isInherited(name: string): boolean {
	return INHERITED.has(name) || name === ITERATED;
}

/**
 * Per operand of a literal: the field that holds it. Undefined for a literal with an accessor
 * or a prototype, whose fields other code can answer for.
 */
export function literalNames(
	ir: Pick<FamilyIr, "op" | "a" | "c" | "literals">,
	literal: number,
): ReadonlyArray<string> | undefined {
	if (ir.op[literal] === Op.Array)
		return Array.from({ length: ir.c[literal]! }, (_, at) => String(at));
	const properties = ir.literals[ir.a[literal]!]!;
	return properties.every(({ kind }) => kind === "data")
		? properties.map(({ name }) => name)
		: undefined;
}

/** What two lists of names have in common only if they hold the same ones in the same order. */
export function namesKey(names: Iterable<string>): string {
	return JSON.stringify([...names]);
}

/**
 * The one field of the object in `a` that an operation reads or writes, or undefined for an
 * operation that does something else or whose key isn't known.
 */
export function accessedField(
	ir: Operations,
	index: number,
	op = ir.op[index],
): string | undefined {
	switch (op) {
		case Op.GetNamed:
		case Op.SetNamed:
		case Op.SetNamedSloppy:
			return ir.names[ir.b[index]!]!;
		case Op.GetElement:
		case Op.SetElement:
		case Op.SetElementSloppy: {
			const key = ir.b[index]!;
			if (ir.op[key] !== Op.Number) return undefined;
			const name = String(ir.constants[ir.a[key]!]);
			return isIndex(name) ? name : undefined;
		}
		default:
			return undefined;
	}
}

/** Static key of a runtime field definition, whose key has already been evaluated. */
export function definedFieldName(ir: FamilyIr, index: number): string | undefined {
	const key = ir.operands[ir.b[index]! + 1]!;
	return ir.op[key] === Op.String ? ir.names[ir.a[key]!] : undefined;
}

/** Whether an operation writes the value in `c` to a property of the object in `a`. */
export function writesProperty(op: number): boolean {
	return (
		op === Op.SetNamed ||
		op === Op.SetNamedSloppy ||
		op === Op.SetElement ||
		op === Op.SetElementSloppy
	);
}

/**
 * The fields an array pattern reads of an array, whose iteration gives its elements as long as
 * the program can't replace the iterator. Undefined for any other operation.
 */
export function iteratedFields(
	ir: Operations,
	index: number,
): ReadonlyArray<string> | undefined {
	if (ir.op[index] !== Op.Destructure || !ir.fixedBuiltins) return undefined;
	const elisions = ir.b[index]!;
	const names: Array<string> = [];
	for (let at = 0; at < ir.c[index]!; at++)
		if (at > 30 || (elisions & (1 << at)) === 0) names.push(String(at));
	return names;
}

/** The names among `names` that stand for a value. */
export function carriedFields(names: Iterable<string>): Array<string> {
	return [...names].filter((name) => name !== ITERATED);
}

/** What the literal with these fields is made of. An array has its `length` from its elements. */
export function madeOf(names: Iterable<string>): {
	readonly names: ReadonlyArray<string>;
	readonly iterated?: true;
} {
	const all = [...names];
	return all.includes(ITERATED)
		? { names: carriedFields(all).filter((name) => name !== "length"), iterated: true }
		: { names: all };
}

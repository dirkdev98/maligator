import { Op } from "./ir.ts";
import type { LiteralProperty } from "./ir.ts";
import { emitRuntime } from "./ssa.ts";
import type { SsaBuilder } from "./ssa.ts";
import { emitString } from "./string-emission.ts";

export function isArrayIndex(name: string): boolean {
	const index = Number(name);
	return (
		Number.isInteger(index) && index >= 0 && index < 2 ** 32 - 1 && String(index) === name
	);
}

/** Put named fields first so the runtime can build their shape before filling indexed fields. */
export function emitObjectLiteral(
	builder: SsaBuilder,
	properties: ReadonlyArray<LiteralProperty>,
	values: ReadonlyArray<number>,
	position: number,
): number {
	const isIndex = ({ kind, name }: LiteralProperty) =>
		kind === "data" && isArrayIndex(name);
	const order = [...properties.keys()];
	if (properties.some(isIndex) && properties.every(({ kind }) => kind === "data"))
		order.sort(
			(a, b) => Number(isIndex(properties[a]!)) - Number(isIndex(properties[b]!)),
		);
	return builder.emit(
		Op.Object,
		position,
		builder.literal(order.map((entry) => properties[entry]!)),
		builder.operandList(order.map((entry) => values[entry]!)),
		values.length,
	);
}

/**
 * Copies what a literal starts with. `names` are those it always goes on to define, before
 * anything else gets the object. Their values can still depend on what the copy runs.
 */
export function emitObjectClone(
	builder: SsaBuilder,
	value: number,
	reserve: number,
	names: Iterable<string>,
	position: number,
	literalPosition: number,
): number {
	// The runtime takes the capacity as a byte.
	return emitRuntime(builder, "cloneObject", position, [
		value,
		builder.number(Math.min(reserve, 255), literalPosition),
		...Array.from(names, (name) => [
			emitString(builder, name, literalPosition),
			builder.emit(Op.Undefined, literalPosition),
		]).flat(),
	]);
}

/**
 * The binding of a literal that `super` in its methods starts from. A summary of the function
 * has its key, so that can't say where in the file the literal is.
 */
export const OBJECT_HOME = "<object home>";

export function emitObjectDefinition(
	builder: SsaBuilder,
	object: number,
	key: number,
	value: number,
	kind: "data" | "get" | "set" | "method",
	position: number,
): void {
	const flag = kind === "data" ? 0 : kind === "get" ? 1 : kind === "set" ? 2 : 3;
	emitRuntime(builder, "literalDefine", position, [
		object,
		key,
		value,
		builder.number(flag, position),
	]);
}

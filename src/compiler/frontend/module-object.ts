import { CALLED_WITH_OBJECT } from "../constant-objects.ts";
import type { ConstantExpression } from "../facts.ts";
import { isImmutableGlobal } from "../module-names.ts";
import type { ModuleBinding } from "../module-names.ts";
import { isArrayIndex } from "../object-emission.ts";
import { FieldKind, HirOp } from "./hir.ts";
import type { BodyReader } from "./hir.ts";
import type { EmbedRead } from "./module-embed.ts";
import { inertInitializer, moduleConstant } from "./module-facts.ts";

export interface ModuleObject {
	readonly from: number;
	readonly to: number;
	readonly frozen: boolean;
	readonly table: boolean;
}

/** Recognizes a whole object initializer or the argument of a call to the original Object.freeze. */
export function moduleObject(
	reader: BodyReader,
	from: number,
	to: number,
	source: string,
	hasObjectBinding: boolean,
): ModuleObject | undefined {
	const argument = frozenArgument(reader, from, to, hasObjectBinding);
	if (argument !== undefined) [from, to] = argument;
	if (from >= to) return undefined;
	reader.seek(from);
	if (opAt(reader) !== HirOp.Object || from + reader.operand !== to - 1) return undefined;
	let table = false;
	for (let pc = from + 1; pc < to - 1;) {
		reader.seek(pc);
		const end = pc + reader.operand;
		reader.seek(pc + 1);
		if (
			opAt(reader) === HirOp.ObjectName &&
			isArrayIndex(reader.name(reader.operand)) &&
			!identifierKey(source[reader.position]!)
		) {
			table = true;
			break;
		}
		pc = end + 1;
	}
	return { from, to, table, frozen: argument !== undefined };
}

/** What a call to the original Object.freeze gets, if the initializer is one. */
function frozenArgument(
	reader: BodyReader,
	from: number,
	to: number,
	hasObjectBinding: boolean,
): readonly [from: number, to: number] | undefined {
	reader.seek(from);
	if (
		hasObjectBinding ||
		reader.op !== HirOp.ReadBinding ||
		reader.bindingName(reader.operand) !== "Object"
	)
		return undefined;
	reader.seek(to - 1);
	if (opAt(reader) !== HirOp.CallMethod || reader.operand !== 1) return undefined;
	reader.seek(from + 1);
	const isNamed = opAt(reader) === HirOp.PeekNamed;
	if (!isNamed && opAt(reader) !== HirOp.String) return undefined;
	if (reader.name(reader.operand) !== "freeze") return undefined;
	if (isNamed) return [from + 2, to - 1];
	reader.seek(from + 2);
	return opAt(reader) === HirOp.ElementMethod ? [from + 3, to - 1] : undefined;
}

/** Only named reads of plain own properties can use these facts. */
export function moduleObjectFields(
	reader: BodyReader,
	{ from, to }: ModuleObject,
	source: string,
	scope: ReadonlyMap<string, ModuleBinding>,
	constants: ReadonlySet<string>,
	embeds?: ReadonlyMap<number, EmbedRead>,
): ReadonlyArray<readonly [string, ConstantExpression]> | undefined {
	const fields = new Map<string, ConstantExpression>();
	for (let pc = from + 1; pc < to - 1;) {
		reader.seek(pc);
		const end = pc + reader.operand;
		reader.seek(end);
		if (reader.operand !== FieldKind.data && reader.operand !== FieldKind.method)
			return undefined;
		reader.seek(pc + 1);
		if (opAt(reader) !== HirOp.ObjectName) return undefined;
		const name = reader.name(reader.operand);
		const first = source[reader.position]!;
		if (first !== "." && !(first >= "0" && first <= "9")) {
			if (name === "__proto__" || CALLED_WITH_OBJECT.has(name)) return undefined;
			const value = moduleConstant(reader, pc + 2, end, scope, constants, embeds);
			if (value === undefined) fields.delete(name);
			else fields.set(name, value);
		} else {
			// Only a computed read asks for a number, but `1e309` is also the name `Infinity`.
			fields.delete(name);
		}
		pc = end + 1;
	}
	return fields.size === 0 ? undefined : [...fields];
}

/** An initializer may read a binding, but it may not invoke code to obtain its value. */
export function initializerRunsNoCode(
	reader: BodyReader,
	from: number,
	to: number,
	source: string,
	scope: ReadonlyMap<string, ModuleBinding>,
	constants: ReadonlySet<string>,
	primitives: ReadonlySet<string>,
	embeds?: ReadonlyMap<number, EmbedRead>,
): boolean {
	const parts: Array<readonly [number, number]> = [[from, to]];
	while (parts.length > 0) {
		const [first, end] = parts.pop()!;
		if (embeds?.get(first)?.end === end) continue;
		const taken: Array<number> = [];
		if (inertInitializer(reader, first, end, taken, undefined, false)) {
			for (const operand of taken) {
				const name = reader.bindingName(operand);
				if (!scope.has(name) && !isImmutableGlobal(name)) return false;
			}
			continue;
		}
		const argument = frozenArgument(reader, first, end, scope.has("Object"));
		if (argument !== undefined) {
			parts.push(argument);
			continue;
		}
		const object = moduleObject(reader, first, end, source, true);
		if (object !== undefined) {
			for (let pc = object.from + 1; pc < object.to - 1;) {
				reader.seek(pc);
				const endOfField = pc + reader.operand;
				reader.seek(pc + 1);
				if (opAt(reader) !== HirOp.ObjectName) return false;
				parts.push([pc + 2, endOfField]);
				pc = endOfField + 1;
			}
			continue;
		}
		reader.seek(first);
		if (opAt(reader) === HirOp.Array && first + reader.operand === end - 1) {
			for (let pc = first + 1; pc < end - 1;) {
				reader.seek(pc);
				if (opAt(reader) === HirOp.ArrayHoles) pc++;
				else {
					if (opAt(reader) !== HirOp.ArrayValue) return false;
					const endOfValue = pc + reader.operand;
					parts.push([pc + 1, endOfValue]);
					pc = endOfValue + 1;
				}
			}
			continue;
		}
		const expression = moduleConstant(reader, first, end, scope, constants, embeds);
		if (expression === undefined || !modulePrimitive(expression, primitives))
			return false;
	}
	return true;
}

export function modulePrimitive(
	expression: ConstantExpression,
	own: ReadonlySet<string>,
): boolean {
	const pending = [expression];
	while (pending.length > 0) {
		const value = pending.pop()!;
		switch (value.kind) {
			case "literal":
				break;
			case "read":
				if (value.specifier !== null || !own.has(value.name)) return false;
				break;
			case "unary":
				pending.push(value.argument);
				break;
			case "binary":
				pending.push(value.left, value.right);
				break;
			case "conditional":
				pending.push(value.test, value.then, value.otherwise);
				break;
		}
	}
	return true;
}

function identifierKey(first: string): boolean {
	return (
		first !== "'" && first !== '"' && first !== "." && !(first >= "0" && first <= "9")
	);
}

function opAt(reader: BodyReader): number {
	return reader.op;
}

import { CALLED_WITH_OBJECT } from "../constant-objects.ts";
import type { ConstantExpression } from "../facts.ts";
import type { ModuleBinding } from "../module-names.ts";
import { isArrayIndex } from "../object-emission.ts";
import { FieldKind, HirOp } from "./hir.ts";
import type { BodyReader } from "./hir.ts";
import { moduleConstant } from "./module-facts.ts";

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
	reader.seek(from);
	let frozen = false;
	if (
		reader.op === HirOp.ReadBinding &&
		!hasObjectBinding &&
		reader.bindingName(reader.operand) === "Object"
	) {
		reader.seek(to - 1);
		if (opAt(reader) !== HirOp.CallMethod || reader.operand !== 1) return undefined;
		reader.seek(from + 1);
		if (opAt(reader) === HirOp.PeekNamed && reader.name(reader.operand) === "freeze")
			from += 2;
		else if (opAt(reader) === HirOp.String && reader.name(reader.operand) === "freeze") {
			reader.seek(from + 2);
			if (opAt(reader) !== HirOp.ElementMethod) return undefined;
			from += 3;
		} else return undefined;
		to--;
		frozen = true;
	}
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
	return { from, to, table, frozen };
}

/** Only named reads of plain own properties can use these facts. */
export function moduleObjectFields(
	reader: BodyReader,
	{ from, to }: ModuleObject,
	source: string,
	scope: ReadonlyMap<string, ModuleBinding>,
	constants: ReadonlySet<string>,
): ReadonlyArray<readonly [string, ConstantExpression]> | undefined {
	const fields = new Map<string, ConstantExpression>();
	for (let pc = from + 1; pc < to - 1;) {
		reader.seek(pc);
		const end = pc + reader.operand;
		reader.seek(end);
		if (reader.operand !== FieldKind.data) return undefined;
		reader.seek(pc + 1);
		if (opAt(reader) !== HirOp.ObjectName) return undefined;
		const name = reader.name(reader.operand);
		const first = source[reader.position]!;
		if (first !== "." && !(first >= "0" && first <= "9")) {
			if (name === "__proto__" || CALLED_WITH_OBJECT.has(name)) return undefined;
			const value = moduleConstant(reader, pc + 2, end, scope, constants);
			if (value === undefined) fields.delete(name);
			else fields.set(name, value);
		}
		pc = end + 1;
	}
	return fields.size === 0 ? undefined : [...fields];
}

function identifierKey(first: string): boolean {
	return (
		first !== "'" && first !== '"' && first !== "." && !(first >= "0" && first <= "9")
	);
}

function opAt(reader: BodyReader): number {
	return reader.op;
}

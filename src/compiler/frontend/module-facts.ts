import { encodeConstant } from "../facts.ts";
import type { ConstantExpression } from "../facts.ts";
import { BINARY_OPERATORS } from "../ir.ts";
import { IMMUTABLE_GLOBALS, isImmutableGlobal } from "../module-names.ts";
import type { ModuleBinding } from "../module-names.ts";
import { ANY, Type } from "../value-types.ts";
import { BodyReader, Header, HirOp, OperandKind, OPERATIONS } from "./hir.ts";
import type { FunctionHir } from "./hir.ts";
import type { NameTable } from "./names.ts";

interface Mentions {
	readonly names: Set<string>;
	readonly writes: Set<string>;
	readonly nestedWrites: Set<string>;
}

/** Compatibility for the control's spelling-based module analysis, which includes locals. */
export function moduleMentions(
	root: FunctionHir,
	table: NameTable,
	range?: { readonly from: number; readonly to: number },
): Mentions {
	const names = new Set<string>();
	const writes = new Set<string>();
	const nestedWrites = new Set<string>();
	const pending = [root];
	while (pending.length > 0) {
		const written = pending.pop()!;
		const reader = new BodyReader(written.body, table);
		const whole = written !== root || range === undefined;
		const name = reader.name(reader.header(Header.name));
		if (whole && name) names.add(name);
		if (whole)
			for (let slot = 0; slot < reader.header(Header.locals); slot++)
				names.add(reader.bindingName(slot));
		else reader.seek(range.from - 1);
		while (reader.next() && (whole || reader.pc < range.to)) {
			const { op, operand } = reader;
			if (op === HirOp.Function) pending.push(written.functions[operand]!);
			if (op === HirOp.ImportMeta) {
				names.add("import");
				names.add("meta");
			}
			const kind = OPERATIONS[op]!.operand;
			if (kind === OperandKind.binding) {
				const name = reader.bindingName(operand);
				names.add(name);
				if (
					op === HirOp.WriteBinding ||
					op === HirOp.SetBinding ||
					op === HirOp.UpdateBinding
				)
					(written === root ? writes : nestedWrites).add(name);
			} else if (
				kind === OperandKind.name &&
				op !== HirOp.String &&
				op !== HirOp.BigInt &&
				op !== HirOp.ImportLiteral
			)
				names.add(reader.name(operand));
		}
	}
	return { names, writes, nestedWrites };
}

/** Constant-candidate recognition consumes the postfix interval of one initializer. */
export function moduleConstant(
	reader: BodyReader,
	from: number,
	to: number,
	scope: ReadonlyMap<string, ModuleBinding>,
	constants: ReadonlySet<string>,
): ConstantExpression | undefined {
	const values: Array<ConstantExpression | undefined> = [];
	for (let pc = from; pc < to; pc++) {
		reader.seek(pc);
		const { op, operand } = reader;
		switch (op) {
			case HirOp.SmallInt:
			case HirOp.Number:
			case HirOp.Boolean:
			case HirOp.Null:
			case HirOp.String: {
				const value =
					op === HirOp.SmallInt
						? operand
						: op === HirOp.Number
							? reader.constant(operand)
							: op === HirOp.Boolean
								? Boolean(operand)
								: op === HirOp.Null
									? null
									: reader.name(operand);
				if (typeof value === "string" && !value.isWellFormed()) return undefined;
				values.push({ kind: "literal", value: encodeConstant(value) });
				break;
			}
			case HirOp.ReadBinding: {
				const name = reader.bindingName(operand);
				const binding = scope.get(name);
				if (binding?.kind === "import")
					values.push({
						kind: "read",
						specifier: binding.specifier,
						name: binding.imported,
					});
				else if (constants.has(name))
					values.push({ kind: "read", specifier: null, name });
				else if (binding === undefined && isImmutableGlobal(name))
					values.push({
						kind: "literal",
						value: encodeConstant(IMMUTABLE_GLOBALS[name]),
					});
				else return undefined;
				break;
			}
			case HirOp.Neg:
			case HirOp.ToNumber:
			case HirOp.Not:
			case HirOp.BitNot: {
				const argument = values.pop();
				if (!argument) return undefined;
				const operator =
					op === HirOp.Neg
						? "-"
						: op === HirOp.ToNumber
							? "+"
							: op === HirOp.Not
								? "!"
								: "~";
				values.push({ kind: "unary", operator, argument });
				break;
			}
			case HirOp.Choose:
			case HirOp.Otherwise:
				break;
			case HirOp.EndChoose: {
				const otherwise = values.pop();
				const then = values.pop();
				const test = values.pop();
				if (!test || !then || !otherwise) return undefined;
				values.push({ kind: "conditional", test, then, otherwise });
				break;
			}
			default: {
				const operator = OPERATIONS[op]!.symbol;
				if (operator === undefined || !Object.hasOwn(BINARY_OPERATORS, operator))
					return undefined;
				const right = values.pop();
				const left = values.pop();
				if (!left || !right) return undefined;
				values.push({ kind: "binary", operator, left, right });
			}
		}
	}
	return values.length === 1 ? values[0] : undefined;
}

export function valueKinds(
	reader: BodyReader,
	pc: number,
	kinds: ReadonlyMap<string, number>,
): number {
	reader.seek(pc);
	switch (reader.op) {
		case HirOp.SmallInt:
		case HirOp.Number:
		case HirOp.ToNumber:
			return Type.number;
		case HirOp.BigInt:
			return Type.bigint;
		case HirOp.Null:
			return Type.null;
		case HirOp.String:
		case HirOp.TypeOf:
			return Type.string;
		case HirOp.Boolean:
		case HirOp.Not:
		case HirOp.DeleteValue:
		case HirOp.DeleteBinding:
		case HirOp.DeleteProperty:
		case HirOp.HasProperty:
		case HirOp.InstanceOf:
		case HirOp.Lt:
		case HirOp.Le:
		case HirOp.Gt:
		case HirOp.Ge:
		case HirOp.Eq:
		case HirOp.Ne:
		case HirOp.StrictEq:
		case HirOp.StrictNe:
			return Type.boolean;
		case HirOp.Void:
			return Type.undefined;
		case HirOp.Neg:
		case HirOp.BitNot:
			return Type.number | Type.bigint;
		case HirOp.EndArray:
		case HirOp.EndObject:
		case HirOp.Construct:
		case HirOp.Function:
			return Type.object;
		case HirOp.ReadBinding:
			return kinds.get(reader.bindingName(reader.operand)) ?? ANY;
		default:
			return ANY;
	}
}

export interface FirstReadsItem {
	readonly names: ReadonlySet<string>;
	readonly binds: ReadonlyArray<string>;
	readonly hoisted?: boolean;
	readonly inert?: boolean;
	readonly taken?: ReadonlySet<string>;
}

/** A name can only expose a delayed body after it becomes observable. */
export function moduleFirstReads(items: ReadonlyArray<FirstReadsItem>): Set<string> {
	const read = new Set<string>();
	const taken = new Set<string>();
	const later = new Set<string>();
	const behind = new Map<string, Array<ReadonlySet<string>>>();
	const use = (names: ReadonlySet<string>) => {
		const reached = [names];
		for (let next = 0; next < reached.length; next++)
			for (const name of reached[next]!) {
				if (read.has(name)) continue;
				read.add(name);
				const others = behind.get(name);
				if (others !== undefined) for (const other of others) reached.push(other);
			}
	};
	const hide = (name: string, names: ReadonlySet<string>) => {
		if (read.has(name)) use(names);
		else {
			const others = behind.get(name);
			if (others) others.push(names);
			else behind.set(name, [names]);
		}
	};
	for (const item of items)
		if (item.hoisted) for (const name of item.binds) hide(name, item.names);
	for (const item of items) {
		if (item.hoisted) continue;
		if (item.inert) {
			for (const name of item.taken ?? []) taken.add(name);
		} else use(item.names);
		for (const name of item.binds) {
			if (!read.has(name) && !taken.has(name)) later.add(name);
			if (item.inert) hide(name, item.names);
		}
	}
	return later;
}

import { CALLED_WITH_OBJECT } from "../constant-objects.ts";
import type { ConstantObject } from "../constant-objects.ts";
import type { ConstantExpression } from "../facts.ts";
import { Op } from "../ir.ts";
import type { LiteralProperty } from "../ir.ts";
import type { SsaBuilder } from "../ssa.ts";
import { emitString } from "../string-emission.ts";
import { BodyFlag, BodyReader, Header, HirOp, LocalKind } from "./hir.ts";
import type { FunctionHir, SealedBody } from "./hir.ts";
import { moduleConstant } from "./module-facts.ts";
import { moduleOpAt, ModuleOperands } from "./module-operands.ts";
import type { ModuleStatement, ProgramBody, WrittenDeclarator } from "./module-syntax.ts";
import type { NameTable } from "./names.ts";
import type { StatementBoundary } from "./parser.ts";

export interface EnumMember {
	readonly key: string;
	readonly from: number;
	readonly to: number;
}

export interface ModuleEnum {
	readonly declaration: WrittenDeclarator;
	readonly statement: ModuleStatement;
	readonly following?: ModuleStatement;
	readonly from: number;
	readonly to: number;
	readonly position: number;
	readonly body: FunctionHir;
	readonly bodyStart: number;
	readonly members: ReadonlyArray<EnumMember>;
}

/** Emits the synthesized literal with each original value's own source position. */
export function emitModuleEnum(
	builder: SsaBuilder,
	literal: ModuleEnum,
	names: NameTable,
): number {
	const reader = new BodyReader(literal.body.body, names);
	const properties: Array<LiteralProperty> = [];
	const values: Array<number> = [];
	for (const { key, from, to } of literal.members) {
		reader.seek(from);
		const position = literal.bodyStart + reader.position;
		let value =
			reader.op === HirOp.String
				? emitString(builder, reader.name(reader.operand), position)
				: builder.number(
						reader.op === HirOp.SmallInt
							? reader.operand
							: reader.constant(reader.operand),
						position,
					);
		for (let pc = from + 1; pc < to; pc++) {
			reader.seek(pc);
			value = builder.emit(
				reader.op === HirOp.Neg ? Op.Neg : Op.BitNot,
				literal.bodyStart + reader.position,
				value,
			);
		}
		properties.push(
			key === "__proto__" ? { kind: "prototype", name: "" } : { kind: "data", name: key },
		);
		values.push(value);
	}
	const order = [...properties.keys()];
	if (properties.every(({ kind }) => kind === "data"))
		order.sort(
			(left, right) =>
				Number(indexed(properties[left]!.name)) -
				Number(indexed(properties[right]!.name)),
		);
	return builder.emit(
		Op.Object,
		literal.position,
		builder.literal(order.map((entry) => properties[entry]!)),
		builder.operandList(order.map((entry) => values[entry]!)),
		values.length,
	);
}

function indexed(name: string): boolean {
	const index = Number(name);
	return (
		Number.isInteger(index) && index >= 0 && index < 2 ** 32 - 1 && String(index) === name
	);
}

export function isEnumTable(literal: ModuleEnum): boolean {
	return literal.members.some(({ key }) => indexed(key));
}

const NO_IMPORTS = new Map<string, never>();
const NO_CONSTANTS = new Set<string>();

/** Publishes the members that ordinary property reads can use as constants. */
export function enumFields(
	literal: ModuleEnum,
	names: NameTable,
): ConstantObject["fields"] | undefined {
	const reader = new BodyReader(literal.body.body, names);
	const fields = new Map<string, ConstantExpression>();
	for (const { key, from, to } of literal.members) {
		if (key === "__proto__" || CALLED_WITH_OBJECT.has(key)) return undefined;
		const expression = moduleConstant(reader, from, to, NO_IMPORTS, NO_CONSTANTS);
		if (expression !== undefined) fields.set(key, expression);
		else fields.delete(key);
	}
	return fields.size > 0 ? [...fields] : undefined;
}

/** Recognizes provisional folds so the caller can check uniqueness after their writes are removed. */
export function moduleEnums(
	program: ProgramBody,
	names: NameTable,
	fixedPrimordials: boolean,
	topFunctions: ReadonlyArray<{ readonly start: number }> = [],
	boundaries?: ReadonlyMap<SealedBody, ReadonlyArray<StatementBoundary>>,
): ReadonlyArray<ModuleEnum> {
	if (!fixedPrimordials || !program.enumSyntax || program.declarators === undefined)
		return [];
	const { declarators, statements, links } = program;
	const reader = new BodyReader(program.body, names);
	const found: Array<ModuleEnum> = [];
	let next = 0;
	for (const [index, statement] of statements.entries()) {
		for (
			;
			next < declarators.length && declarators[next]!.start < statement.end;
			next++
		) {
			const declaration = declarators[next]!;
			if (
				declaration.start < statement.start ||
				declaration.pattern !== undefined ||
				statement.kind !== "declaration" ||
				reader.localKind(declaration.slot) !== LocalKind.variable
			)
				continue;
			const { from, to } = declaration;
			let following: ModuleStatement | undefined;
			if (from === to) {
				const successor = statements[index + 1];
				if (
					(declarators[next + 1]?.start ?? Infinity) < statement.end ||
					successor?.kind !== "statement" ||
					links.some(({ start }) => statement.end <= start && start < successor.start) ||
					topFunctions.some(
						({ start }) => statement.end <= start && start < successor.start,
					)
				)
					continue;
				if (moduleOpAt(reader, successor.to - 1) !== HirOp.Drop) continue;
				following = successor;
			}
			const start = following?.from ?? from;
			const end = following === undefined ? to : following.to - 1;
			if (end - start < 7) continue;
			if (moduleOpAt(reader, end - 1) !== HirOp.Call || reader.operand !== 1) continue;
			if (moduleOpAt(reader, start) !== HirOp.Function) continue;
			const body = program.functions[reader.operand]!;
			const bodyStart = reader.position;
			const flags = body.body[Header.flags]!;
			if (
				body.body[Header.parameters] !== 1 ||
				flags &
					(BodyFlag.async |
						BodyFlag.generator |
						BodyFlag.method |
						BodyFlag.parameterDefaults |
						BodyFlag.parameterPatterns |
						BodyFlag.restParameter)
			)
				continue;
			if (
				moduleOpAt(reader, start + 1) !== HirOp.ReadBinding ||
				reader.operand !== declaration.slot
			)
				continue;
			if (
				moduleOpAt(reader, start + 2) !== HirOp.Or ||
				start + 2 + reader.operand !== end - 2
			)
				continue;
			if (moduleOpAt(reader, start + 3) !== HirOp.Object || reader.operand !== 1)
				continue;
			if (moduleOpAt(reader, start + 4) !== HirOp.EndObject) continue;
			if (following !== undefined) {
				if (
					moduleOpAt(reader, start + 5) !== HirOp.WriteBinding ||
					reader.operand !== declaration.slot
				)
					continue;
			}
			if (
				moduleOpAt(reader, start + (following === undefined ? 5 : 6)) !==
					HirOp.EndLogical ||
				reader.pc !== end - 2
			)
				continue;
			const members = enumMembers(
				body,
				names,
				following === undefined,
				boundaries?.get(body.body),
			);
			if (members === undefined) continue;
			found.push({
				declaration,
				statement,
				following,
				from: start,
				to: end,
				position: following?.start ?? declaration.enumCallStart ?? bodyStart,
				body,
				bodyStart,
				members,
			});
		}
	}
	return found;
}

function enumMembers(
	body: FunctionHir,
	names: NameTable,
	returnsObject: boolean,
	boundaries: ReadonlyArray<StatementBoundary> | undefined,
): ReadonlyArray<EnumMember> | undefined {
	const reader = new BodyReader(body.body, names);
	const length = reader.header(Header.operations);
	const inputs = new Int32Array(length * 3);
	const stack = new ModuleOperands();
	const steps: Array<number> = [];
	let returns = false;
	while (reader.next()) {
		const { op, pc } = reader;
		stack.enter(reader);
		const at = pc * 3;
		inputs[at] = stack.input(0);
		inputs[at + 1] = stack.input(1);
		inputs[at + 2] = stack.input(2);
		switch (op) {
			case HirOp.Drop:
				steps.push(inputs[at]);
				break;
			case HirOp.Return:
				if (pc !== length - 1) return undefined;
				steps.push(inputs[at]);
				returns = true;
				break;
			case HirOp.ReadBinding:
			case HirOp.NamedTarget:
			case HirOp.SmallInt:
			case HirOp.Number:
			case HirOp.String:
			case HirOp.Neg:
			case HirOp.BitNot:
			case HirOp.SetNamed:
			case HirOp.SetElement:
			case HirOp.Comma:
				break;
			default:
				return undefined;
		}
		stack.leave(reader);
	}
	const last = steps.at(-1);
	// A block or empty statement can have the same operations as the plain enum body.
	if (boundaries?.length && boundaries.length !== steps.length) return undefined;
	if (length > 0) {
		reader.seek(length - 1);
		if (reader.op !== HirOp.Drop && reader.op !== HirOp.Return) return undefined;
	}
	if (returnsObject && (!returns || last === undefined)) return undefined;
	const expressions: Array<number> = [];
	for (const expression of steps) {
		if (expression < 0) return undefined;
		const begin = expressions.length;
		let value = expression;
		reader.seek(value);
		while (reader.op === HirOp.Comma) {
			expressions.push(inputs[value * 3 + 1]!);
			const previous = inputs[value * 3]!;
			const follows = reader.operand === 1;
			value = previous;
			if (!follows) break;
			reader.seek(value);
		}
		expressions.push(value);
		for (let left = begin, right = expressions.length - 1; left < right; left++, right--)
			[expressions[left], expressions[right]] = [expressions[right]!, expressions[left]!];
	}
	if (returnsObject) {
		reader.seek(expressions.pop()!);
		if (reader.op !== HirOp.ReadBinding || reader.operand !== 0) return undefined;
	}

	const members: Array<EnumMember> = [];
	for (const expression of expressions) {
		let step = expression;
		const reverse: Array<EnumMember> = [];
		for (;;) {
			const op = moduleOpAt(reader, step);
			const named = op === HirOp.SetNamed;
			if (!named && op !== HirOp.SetElement) return undefined;
			const at = step * 3;
			const value = inputs[at + (named ? 1 : 2)]!;
			const property = inputs[at + 1]!;
			let object = inputs[at]!;
			let key: string | undefined;
			if (named) {
				key = reader.name(reader.operand);
				if (moduleOpAt(reader, object) !== HirOp.NamedTarget) return undefined;
				object = inputs[object * 3]!;
			} else {
				if (moduleOpAt(reader, property) === HirOp.String)
					key = reader.name(reader.operand);
			}
			if (moduleOpAt(reader, object) !== HirOp.ReadBinding || reader.operand !== 0)
				return undefined;
			const text = moduleOpAt(reader, value) === HirOp.String;
			let from = value;
			if (!text) {
				const number = numericLiteral(reader, inputs, value);
				if (number === undefined) return undefined;
				from = number.from;
			}
			if (key !== undefined) {
				if (!key.isWellFormed()) return undefined;
				members.push({ key, from, to: value + 1 });
				for (let index = reverse.length - 1; index >= 0; index--)
					members.push(reverse[index]!);
				break;
			}
			if (named || !text) return undefined;
			const nested = moduleOpAt(reader, property);
			if (nested !== HirOp.SetNamed && nested !== HirOp.SetElement) return undefined;
			const right = inputs[property * 3 + (nested === HirOp.SetNamed ? 1 : 2)]!;
			const number = numericLiteral(reader, inputs, right);
			if (number === undefined) return undefined;
			reverse.push({ key: String(number.value), from, to: value + 1 });
			step = property;
		}
	}
	return members;
}

function numericLiteral(reader: BodyReader, inputs: Int32Array, pc: number) {
	let from = pc;
	let op = moduleOpAt(reader, from);
	while (op === HirOp.Neg || op === HirOp.BitNot) {
		from = inputs[from * 3]!;
		op = moduleOpAt(reader, from);
	}
	if (op !== HirOp.SmallInt && op !== HirOp.Number) return undefined;
	let value = op === HirOp.SmallInt ? reader.operand : reader.constant(reader.operand);
	for (let at = from + 1; at <= pc; at++) {
		value = moduleOpAt(reader, at) === HirOp.Neg ? -value : ~value;
	}
	return { from, value };
}

import { CALLED_WITH_OBJECT } from "../constant-objects.ts";
import type { ConstantObject } from "../constant-objects.ts";
import type { ConstantExpression } from "../facts.ts";
import { CommonJSParameter } from "../graph.ts";
import { isArrayIndex, Op } from "../ir.ts";
import type { LiteralProperty } from "../ir.ts";
import type { SsaBuilder } from "../ssa.ts";
import { emitString } from "../string-emission.ts";
import {
	BodyFlag,
	BodyReader,
	Header,
	HirOp,
	LocalKind,
	OperandKind,
	OPERATIONS,
	operationSet,
	withOperations,
} from "./hir.ts";
import type { ChangedOperation, FunctionHir } from "./hir.ts";
import { moduleConstant } from "./module-facts.ts";
import { moduleOpAt, ModuleOperands } from "./module-operands.ts";
import type { ModuleStatement, ProgramBody, WrittenDeclarator } from "./module-syntax.ts";
import type { NameTable } from "./names.ts";
import { eachLink } from "./outer-uses.ts";

export interface EnumMember {
	readonly key: string;
	readonly from: number;
	readonly to: number;
}

export interface ModuleEnum {
	readonly declaration: WrittenDeclarator;
	readonly statement: ModuleStatement;
	readonly following?: ModuleStatement;
	readonly assignment?: number;
	readonly commonJSExport?: string;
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
				Number(isArrayIndex(properties[left]!.name)) -
				Number(isArrayIndex(properties[right]!.name)),
		);
	return builder.emit(
		Op.Object,
		literal.position,
		builder.literal(order.map((entry) => properties[entry]!)),
		builder.operandList(order.map((entry) => values[entry]!)),
		values.length,
	);
}

export function isEnumTable(literal: ModuleEnum): boolean {
	return literal.members.some(({ key }) => isArrayIndex(key));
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

const CONSTANTS = operationSet([
	HirOp.String,
	HirOp.SmallInt,
	HirOp.Number,
	HirOp.Boolean,
	HirOp.Null,
	HirOp.Neg,
	HirOp.Not,
	HirOp.BitNot,
]);
const ASSIGNMENTS = operationSet([HirOp.SetNamed]);

/**
 * Whether a CommonJS module may export a constant, which takes no more than its operations.
 * A module that doesn't can do without the cell that guards them, and so without its body
 * where nothing imports it.
 */
export function mayExportConstants(
	program: ProgramBody,
	names: NameTable,
	exported: ReadonlyArray<string>,
): boolean {
	const reader = new BodyReader(program.body, names);
	const constants = new Set<number>();
	/** Whether the value whose last operation is at `last` is a constant or holds one. */
	const isConstant = (last: number): boolean => {
		const op = moduleOpAt(reader, last);
		if (op === HirOp.ReadBinding) return constants.has(reader.operand);
		// `Object.freeze` gives its argument.
		if (op === HirOp.Call && moduleOpAt(reader, last - 1) === HirOp.EndObject)
			return isConstant(last - 1);
		if (op !== HirOp.EndObject) return CONSTANTS[op] !== 0;
		for (let pc = last - 1, depth = 1; pc >= 0; pc--) {
			const inside = moduleOpAt(reader, pc);
			if (inside === HirOp.EndObject) depth++;
			else if (inside === HirOp.Object && --depth === 0) break;
			else if (inside === HirOp.EndObjectField && depth === 1 && isConstant(pc - 1))
				return true;
		}
		return false;
	};
	for (const { slot, pattern, from, to } of program.declarators ?? [])
		if (pattern === undefined && to > from && isConstant(to - 1)) constants.add(slot);
	const targets = new Set(["exports", ...exported]);
	reader.seek(0);
	while (reader.nextOf(ASSIGNMENTS)) {
		const { pc } = reader;
		if (targets.has(reader.name(reader.operand)) && isConstant(pc - 1)) return true;
		reader.seek(pc);
	}
	return false;
}

/** Recognizes provisional folds so the caller can check uniqueness after their writes are removed. */
export function moduleEnums(
	program: ProgramBody,
	names: NameTable,
	fixedPrimordials: boolean,
	topFunctions: ReadonlyArray<{ readonly start: number }> = [],
	commonJS = false,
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
			let object = start + 3;
			let commonJSExport: string | undefined;
			if (
				commonJS &&
				following !== undefined &&
				moduleOpAt(reader, object) === HirOp.ReadBinding &&
				Number(reader.operand) === CommonJSParameter.exports &&
				moduleOpAt(reader, object + 1) === HirOp.NamedTarget
			) {
				commonJSExport = reader.name(reader.operand);
				object += 2;
			}
			if (moduleOpAt(reader, object) !== HirOp.Object || reader.operand !== 1) continue;
			if (moduleOpAt(reader, object + 1) !== HirOp.EndObject) continue;
			let finish = object + 2;
			if (
				following !== undefined &&
				(moduleOpAt(reader, finish++) !== HirOp.WriteBinding ||
					reader.operand !== declaration.slot)
			)
				continue;
			if (
				commonJSExport !== undefined &&
				(moduleOpAt(reader, finish++) !== HirOp.SetNamed ||
					reader.name(reader.operand) !== commonJSExport)
			)
				continue;
			if (finish !== end - 2 || moduleOpAt(reader, finish) !== HirOp.EndLogical) continue;
			const members = enumMembers(body, names, following === undefined);
			if (members === undefined) continue;
			found.push({
				declaration,
				statement,
				following,
				assignment: following === undefined ? undefined : object + 2,
				commonJSExport,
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

/** Projects reads of an initialized private numeric enum in a strict CommonJS wrapper. */
export function foldPrivateModuleEnums(
	program: ProgramBody,
	wrapper: FunctionHir,
	names: NameTable,
): FunctionHir {
	if (!program.enumSyntax || (wrapper.body[Header.flags]! & BodyFlag.strict) === 0)
		return wrapper;
	const candidates = moduleEnums(program, names, true);
	if (candidates.length === 0) return wrapper;
	const root = new BodyReader(wrapper.body, names);
	const repeated = new Set(program.repeatedVariables?.map(({ slot }) => slot));
	const declarations = Map.groupBy(program.declarators ?? [], ({ slot }) => slot);
	const bindings = new Map<number, EnumCapture>();
	for (const literal of candidates) {
		const { slot } = literal.declaration;
		if (
			!root.isOwnLocal(slot) ||
			repeated.has(slot) ||
			declarations.get(slot)?.length !== 1
		)
			continue;
		const values = numericEnumValues(literal, names);
		if (values === undefined || values.size === 0) continue;
		bindings.set(slot, {
			candidate: { literal, values, reads: [], escaped: false },
			initialized: false,
		});
	}
	if (bindings.size === 0) return wrapper;
	collectPrivateEnumReads(wrapper, names, bindings);
	const edits = new Map<FunctionHir, Map<number, ChangedOperation>>();
	for (const { candidate } of bindings.values()) {
		if (candidate.escaped) continue;
		for (const { written, at, member, position, value } of candidate.reads) {
			let changes = edits.get(written);
			if (changes === undefined)
				edits.set(written, (changes = new Map<number, ChangedOperation>()));
			changes.set(at, { op: HirOp.SmallInt, operand: value, position });
			// Preserve operation indices for closure plans and source ranges. A Number passes
			// through ToNumber unchanged, so normal SSA simplification drops the second word.
			changes.set(member, { op: HirOp.ToNumber, operand: 0, position });
		}
	}
	return edits.size === 0 ? wrapper : apply(wrapper);

	function apply(written: FunctionHir): FunctionHir {
		const changes = edits.get(written);
		const functions = written.functions.map(apply);
		if (
			changes === undefined &&
			functions.every((child, index) => child === written.functions[index])
		)
			return written;
		const body =
			changes === undefined
				? written.body
				: withOperations(written.body, written.body[Header.entry]!, changes);
		return { ...written, body, functions };
	}
}

function numericEnumValues(
	literal: ModuleEnum,
	names: NameTable,
): ReadonlyMap<string, number> | undefined {
	const reader = new BodyReader(literal.body.body, names);
	const values = new Map<string, number>();
	for (const { key, from, to } of literal.members) {
		if (key === "__proto__" || CALLED_WITH_OBJECT.has(key)) return undefined;
		if (moduleOpAt(reader, from) === HirOp.String) {
			values.delete(key);
			continue;
		}
		const value = numericMember(reader, from, to);
		if ((value | 0) === value && !Object.is(value, -0)) values.set(key, value);
		else values.delete(key);
	}
	return values;
}

interface EnumCapture {
	readonly candidate: PrivateEnum;
	readonly initialized: boolean;
}

interface PrivateEnum {
	readonly literal: ModuleEnum;
	readonly values: ReadonlyMap<string, number>;
	readonly reads: Array<{
		written: FunctionHir;
		at: number;
		member: number;
		position: number;
		value: number;
	}>;
	escaped: boolean;
}

/** Outside its initializer, the private receiver can only be used by plain own data reads. */
function collectPrivateEnumReads(
	root: FunctionHir,
	names: NameTable,
	bindings: ReadonlyMap<number, EnumCapture>,
): void {
	const initializers = new Map<number, number>();
	for (const {
		candidate: { literal },
	} of bindings.values())
		initializers.set(literal.from, literal.to);
	const pending = [{ written: root, bindings }];
	for (const { written, bindings } of pending) {
		const inRoot = written === root;
		const reader = new BodyReader(written.body, names);
		const after = ({ candidate, initialized }: EnumCapture, pc: number) =>
			initialized || (inRoot && pc >= candidate.literal.to);
		while (reader.next()) {
			const { op, operand, pc } = reader;
			const end = inRoot ? initializers.get(pc) : undefined;
			if (end !== undefined) {
				reader.seek(end - 1);
				continue;
			}
			if (op === HirOp.Function) {
				const child = written.functions[operand]!;
				const hoisted = inRoot && moduleOpAt(reader, pc + 1) === HirOp.DeclareFunction;
				reader.seek(pc);
				let captures: Map<number, EnumCapture> | undefined;
				let outer = 0;
				eachLink(reader, child, (linked) => {
					const capture = bindings.get(linked);
					if (capture !== undefined && !capture.candidate.escaped)
						(captures ??= new Map<number, EnumCapture>()).set(~outer, {
							candidate: capture.candidate,
							initialized: !hoisted && after(capture, pc),
						});
					outer++;
				});
				if (captures !== undefined) pending.push({ written: child, bindings: captures });
				continue;
			}
			const kind = OPERATIONS[op]!.operand;
			if (
				op === HirOp.Link ||
				(kind !== OperandKind.binding && kind !== OperandKind.local)
			)
				continue;
			const capture = bindings.get(operand);
			if (capture === undefined || capture.candidate.escaped) continue;
			const { candidate } = capture;
			if (
				inRoot &&
				op === HirOp.InitializeBinding &&
				pc === candidate.literal.declaration.to
			)
				continue;
			if (op !== HirOp.ReadBinding || moduleOpAt(reader, pc + 1) !== HirOp.GetNamed) {
				reader.seek(pc);
				candidate.escaped = true;
				continue;
			}
			const value = candidate.values.get(reader.name(reader.operand));
			if (value === undefined) candidate.escaped = true;
			else if (after(capture, pc))
				candidate.reads.push({
					written,
					at: pc,
					member: reader.pc,
					position: reader.position,
					value,
				});
		}
	}
}

function enumMembers(
	body: FunctionHir,
	names: NameTable,
	returnsObject: boolean,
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
	return { from, value: numericMember(reader, from, pc + 1) };
}

function numericMember(reader: BodyReader, from: number, to: number): number {
	let value =
		moduleOpAt(reader, from) === HirOp.SmallInt
			? reader.operand
			: reader.constant(reader.operand);
	for (let at = from + 1; at < to; at++) {
		value = moduleOpAt(reader, at) === HirOp.Neg ? -value : ~value;
	}
	return value;
}

import { encodeConstant } from "../facts.ts";
import type { ConstantExpression } from "../facts.ts";
import { BINARY_OPERATORS } from "../ir.ts";
import { IMMUTABLE_GLOBALS, isImmutableGlobal } from "../module-names.ts";
import type { ModuleBinding } from "../module-names.ts";
import { ANY, Type } from "../value-types.ts";
import {
	BodyFlag,
	BodyReader,
	Header,
	HirOp,
	OperandKind,
	OPERATIONS,
	operationSet,
} from "./hir.ts";
import type { FunctionHir } from "./hir.ts";
import type { EmbedRead, ModuleEmbeds } from "./module-embed.ts";
import { moduleOpAt, ModuleOperands } from "./module-operands.ts";
import type { NameTable } from "./names.ts";
import { assignsOuter, eachLink } from "./outer-uses.ts";

/**
 * What some code uses from outside of it, itself or in a function in it. A name is its number in
 * the name table of its own file, which any other table has for another name or not at all. So a
 * number may not be stored, or get to code that reads another file: that takes the text.
 */
export interface Mentions {
	readonly names: ReadonlyArray<number>;
	/** What imports of assets are called, which is in no table. */
	readonly added?: ReadonlyArray<string>;
	readonly directEval: boolean;
}

export interface FunctionMentions extends Mentions {
	/** Those of `names` that it assigns. */
	readonly writes?: ReadonlyArray<number>;
}

interface OperationRange {
	readonly from: number;
	readonly to: number;
}

/** What a function of the module itself mentions, which its outer slots have. */
export function functionMentions(
	written: FunctionHir,
	table: NameTable,
	embeds?: ModuleEmbeds["reads"],
): FunctionMentions {
	const reader = new BodyReader(written.body, table);
	const names: Array<number> = [];
	let writes: Array<number> | undefined;
	for (let slot = 0; slot < reader.header(Header.outers); slot++) {
		const name = reader.bindingNumber(~slot);
		names.push(name);
		if (assignsOuter(reader, slot)) (writes ??= []).push(name);
	}
	const directEval = (reader.header(Header.flags) & BodyFlag.containsDirectEval) !== 0;
	const added: Array<string> = [];
	if (embeds !== undefined && embeds.size > 0) addAssets(written, embeds, added);
	return { names, added, writes, directEval };
}

/** Adds what the assets are called that a function reads, or one in it. */
function addAssets(
	root: FunctionHir,
	embeds: ModuleEmbeds["reads"],
	added: Array<string>,
): void {
	const pending = [root];
	for (const { body, functions } of pending) {
		for (const { request } of embeds.get(body)?.values() ?? []) added.push(request.local);
		for (const written of functions) pending.push(written);
	}
}

/** The operations that name a binding, or that have a function which can. */
const NAMES_BINDING = operationSet(
	OPERATIONS.flatMap((operation, op) =>
		operation?.operand === OperandKind.binding || operation?.operand === OperandKind.local
			? [op]
			: [],
	).concat(HirOp.Function, HirOp.EvalCallee),
);

/** Whether the operand of an operation is a name that the whole module has. */
function isOfModule(reader: BodyReader, operand: number): boolean {
	return operand < 0 || reader.isOwnLocal(operand);
}

/**
 * What the code of the module itself mentions in `ranges`, but for the operations that `skip`
 * leaves out. The `Link`s for a function have the names of the module that it uses.
 */
export function moduleMentions(
	program: FunctionHir,
	table: NameTable,
	ranges: ReadonlyArray<OperationRange>,
	embeds?: ModuleEmbeds["reads"],
	skip?: ReadonlyMap<number, number>,
): Mentions {
	const names = new Set<number>();
	const added: Array<string> = [];
	let directEval = false;
	const reader = new BodyReader(program.body, table);
	const assets = embeds?.get(program.body);
	const hasAssets = embeds !== undefined && embeds.size > 0;
	const readsAll = skip === undefined && assets === undefined;
	for (const { from, to } of ranges) {
		reader.seek(from - 1);
		while (
			readsAll ? reader.nextOf(NAMES_BINDING, to) : reader.next() && reader.pc < to
		) {
			const asset = assets?.get(reader.pc);
			if (asset !== undefined) added.push(asset.request.local);
			const next = skip?.get(reader.pc) ?? asset?.end;
			if (next !== undefined) {
				reader.seek(next - 1);
				continue;
			}
			const { op, operand } = reader;
			if (NAMES_BINDING[op] === 0) continue;
			if (op === HirOp.EvalCallee) directEval = true;
			else if (op !== HirOp.Function) {
				if (isOfModule(reader, operand)) names.add(reader.bindingNumber(operand));
			} else {
				const written = program.functions[operand]!;
				directEval ||= (written.body[Header.flags]! & BodyFlag.containsDirectEval) !== 0;
				if (hasAssets) addAssets(written, embeds, added);
			}
		}
	}
	return { names: [...names], added, directEval };
}

interface ModuleWrites {
	/** The names that the code of the module assigns itself, outside of its classes. */
	readonly writes: Set<string>;
	/** Those that a class or function in that code assigns. */
	readonly nestedWrites: Set<string>;
	readonly directEval: boolean;
}

const MODULE_WRITES = operationSet([
	HirOp.Function,
	HirOp.Class,
	HirOp.ClassBody,
	HirOp.EndClass,
	HirOp.WriteBinding,
	HirOp.SetBinding,
	HirOp.UpdateBinding,
	HirOp.EvalCallee,
]);

/**
 * Which names of the module its code assigns, but for the operations that `skip` leaves out. The
 * outer slots of a function say what it assigns, and the `Link`s before it what those are here.
 */
export function moduleWrites(
	program: FunctionHir,
	table: NameTable,
	skip?: ReadonlyMap<number, number>,
): ModuleWrites {
	const writes = new Set<string>();
	const nestedWrites = new Set<string>();
	let directEval = false;
	const elements = new ClassElements();
	const reader = new BodyReader(program.body, table);
	while (skip === undefined ? reader.nextOf(MODULE_WRITES) : reader.next()) {
		const next = skip?.get(reader.pc);
		if (next !== undefined) {
			reader.seek(next - 1);
			continue;
		}
		const { op, operand } = reader;
		switch (op) {
			case HirOp.Function: {
				const written = program.functions[operand]!;
				directEval ||= (written.body[Header.flags]! & BodyFlag.containsDirectEval) !== 0;
				eachLink(reader, written, (outer, isAssigned) => {
					if (isAssigned && isOfModule(reader, outer))
						nestedWrites.add(reader.bindingName(outer));
				});
				break;
			}
			case HirOp.Class:
			case HirOp.ClassBody:
			case HirOp.EndClass:
				elements.enter(op);
				break;
			case HirOp.WriteBinding:
			case HirOp.SetBinding:
			case HirOp.UpdateBinding:
				if (reader.isAssigned(operand) && isOfModule(reader, operand))
					(elements.isInside ? nestedWrites : writes).add(reader.bindingName(operand));
				break;
			case HirOp.EvalCallee:
				directEval = true;
				break;
		}
	}
	return { writes, nestedWrites, directEval };
}

/** Where a walk over the operations of a module is among the elements of the classes in it. */
class ClassElements {
	/** Per open class, innermost last: whether its elements have started. */
	#open: Array<boolean> | undefined;
	#started = 0;

	get isInside(): boolean {
		return this.#started > 0;
	}

	enter(op: number): void {
		const open = (this.#open ??= []);
		if (op === HirOp.Class) open.push(false);
		else if (op === HirOp.EndClass) this.#started -= Number(open.pop() === true);
		else {
			open[open.length - 1] = true;
			this.#started++;
		}
	}
}

/** Constant-candidate recognition consumes the postfix interval of one initializer. */
export function moduleConstant(
	reader: BodyReader,
	from: number,
	to: number,
	scope: ReadonlyMap<string, ModuleBinding>,
	constants: ReadonlySet<string>,
	embeds?: ReadonlyMap<number, EmbedRead>,
): ConstantExpression | undefined {
	const values: Array<ConstantExpression | undefined> = [];
	for (let pc = from; pc < to; pc++) {
		const embed = embeds?.get(pc);
		if (embed !== undefined) {
			const { specifier } = embed.request.binding;
			values.push({ kind: "read", specifier, name: "default" });
			pc = embed.end - 1;
			continue;
		}
		reader.seek(pc);
		const { op, operand } = reader;
		switch (op) {
			case HirOp.SmallInt:
			case HirOp.Number:
			case HirOp.Boolean:
			case HirOp.Null:
			case HirOp.TemplateString:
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
	from: number,
	to: number,
	kinds: ReadonlyMap<string, number>,
	isBuiltin: (name: string) => boolean = () => false,
	isBound: (name: string) => boolean = () => true,
	source?: string,
): number {
	if (from >= to) return ANY;
	reader.seek(to - 1);
	const direct = simpleKinds(reader, kinds, isBound);
	if (direct !== undefined) return direct;
	if (!usesInput(reader.op)) return ANY;
	const values = new Int32Array(to - from);
	const stack = new ModuleOperands();
	const knownAt = (pc: number) => values[pc - from] || ANY;
	for (let pc = from; pc < to; pc++) {
		reader.seek(pc);
		stack.enter(reader);
		values[pc - from] = simpleKinds(reader, kinds, isBound) ?? fromInputs();
		reader.seek(pc);
		stack.leave(reader);
	}
	return knownAt(to - 1);

	function fromInputs(): number {
		const { op, operand, position } = reader;
		switch (op) {
			case HirOp.And:
			case HirOp.Or:
			case HirOp.Coalesce:
			case HirOp.Otherwise:
			case HirOp.BindingName:
				return knownAt(stack.input(op === HirOp.Otherwise ? 1 : 0));
			case HirOp.EndLogical:
				if (operand !== 0) return ANY;
				return knownAt(stack.input(0)) | knownAt(stack.input(1));
			case HirOp.EndChoose:
				return knownAt(stack.input(0)) | knownAt(stack.input(1));
			case HirOp.Comma:
				return knownAt(stack.input(1));
			case HirOp.EndPattern:
				return knownAt(stack.input(0));
			case HirOp.SetBinding:
				return knownAt(stack.input(1));
			case HirOp.SetNamed:
			case HirOp.SetElement:
			case HirOp.WriteBinding: {
				if (
					op !== HirOp.WriteBinding &&
					source !== undefined &&
					source[position] !== "="
				) {
					const previous = reader.pc - 1;
					if (previous < from) return ANY;
					reader.seek(previous);
					return reader.op === HirOp.PrefixUpdate ? Type.number | Type.bigint : ANY;
				}
				const value = stack.input(
					op === HirOp.SetNamed ? 1 : op === HirOp.SetElement ? 2 : 0,
				);
				if (value < from) return ANY;
				reader.seek(value);
				if (
					op === HirOp.WriteBinding &&
					reader.position === position &&
					OPERATIONS[reader.op]?.symbol !== undefined
				)
					return ANY;
				const object = stack.input(0);
				if (op !== HirOp.WriteBinding && object >= from) {
					const objectOp = moduleOpAt(reader, object);
					if (
						(op === HirOp.SetNamed && objectOp !== HirOp.NamedTarget) ||
						(op === HirOp.SetElement && objectOp === HirOp.PeekElement)
					)
						return ANY;
				}
				return knownAt(value);
			}
			case HirOp.Call:
			case HirOp.SpreadCall:
			case HirOp.CallMethod:
			case HirOp.SpreadMethod: {
				const method = op === HirOp.CallMethod || op === HirOp.SpreadMethod;
				const producer = stack.input(method ? 1 : 0);
				if (producer < from) return ANY;
				reader.seek(producer);
				if (!method)
					return (reader.op === HirOp.CalleeBinding || reader.op === HirOp.ReadBinding) &&
						reader.bindingName(reader.operand) === "Symbol" &&
						isBuiltin("Symbol")
						? Type.symbol
						: ANY;
				if (
					reader.op !== HirOp.PeekNamed ||
					!MAKE_OBJECTS.has(reader.name(reader.operand))
				)
					return ANY;
				const receiver = stack.input(0);
				if (receiver < from) return ANY;
				return moduleOpAt(reader, receiver) === HirOp.ReadBinding &&
					reader.bindingName(reader.operand) === "Object" &&
					isBuiltin("Object")
					? Type.object
					: ANY;
			}
			default:
				return ANY;
		}
	}
}

const MAKE_OBJECTS = new Set(["assign", "create", "entries", "fromEntries", "keys"]);

function usesInput(op: number): boolean {
	switch (op) {
		case HirOp.EndLogical:
		case HirOp.EndChoose:
		case HirOp.Comma:
		case HirOp.EndPattern:
		case HirOp.SetBinding:
		case HirOp.SetNamed:
		case HirOp.SetElement:
		case HirOp.WriteBinding:
		case HirOp.Call:
		case HirOp.SpreadCall:
		case HirOp.CallMethod:
		case HirOp.SpreadMethod:
			return true;
		default:
			return false;
	}
}

function simpleKinds(
	reader: BodyReader,
	kinds: ReadonlyMap<string, number>,
	isBound: (name: string) => boolean,
): number | undefined {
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
		case HirOp.TemplateString:
		case HirOp.EndTemplate:
		case HirOp.TypeOf:
			return Type.string;
		case HirOp.Boolean:
		case HirOp.Not:
		case HirOp.DeleteValue:
		case HirOp.DeleteBinding:
		case HirOp.DeleteProperty:
		case HirOp.EndDeleteChain:
		case HirOp.DeleteSuper:
		case HirOp.HasProperty:
		case HirOp.HasPrivate:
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
		case HirOp.Sub:
		case HirOp.Mul:
		case HirOp.Div:
		case HirOp.Mod:
		case HirOp.Pow:
		case HirOp.BitAnd:
		case HirOp.BitOr:
		case HirOp.BitXor:
		case HirOp.ShiftLeft:
		case HirOp.ShiftRight:
		case HirOp.ShiftRightUnsigned:
		case HirOp.PrefixUpdate:
		case HirOp.PostfixUpdate:
		case HirOp.UpdateBinding:
		case HirOp.UpdateNamed:
		case HirOp.UpdateElement:
			return Type.number | Type.bigint;
		case HirOp.Add:
			return Type.number | Type.bigint | Type.string;
		case HirOp.EndArray:
		case HirOp.EndObject:
		case HirOp.RegExp:
		case HirOp.SharedRegExp:
		case HirOp.ReceiverRegExp:
		case HirOp.RuntimeRegExp:
		case HirOp.Construct:
		case HirOp.SpreadConstruct:
		case HirOp.Function:
		case HirOp.EndClass:
			return Type.object;
		case HirOp.ReadBinding: {
			const name = reader.bindingName(reader.operand);
			return (
				kinds.get(name) ??
				(!isBound(name) && isImmutableGlobal(name)
					? name === "undefined"
						? Type.undefined
						: Type.number
					: ANY)
			);
		}
		default:
			return undefined;
	}
}

/**
 * Evaluating a literal container reads its values without running the functions it holds. Adds
 * the operands of the bindings that it reads to `taken`, and those of the classes that it extends
 * to `extended`.
 */
export function inertInitializer(
	reader: BodyReader,
	from: number,
	to: number,
	taken: Array<number>,
	extended?: Array<number>,
	inertClasses = true,
): boolean {
	for (let pc = from; pc < to; pc++) {
		reader.seek(pc);
		switch (reader.op) {
			case HirOp.ReadBinding:
				taken.push(reader.operand);
				break;
			case HirOp.ObjectField:
				if (moduleOpAt(reader, pc + 1) !== HirOp.ObjectName) return false;
				pc++;
				break;
			case HirOp.Class: {
				if (!inertClasses) return false;
				const after = pc + reader.operand;
				if (moduleOpAt(reader, pc + 1) === HirOp.ReadBinding) {
					const parent = reader.operand;
					if (moduleOpAt(reader, pc + 2) !== HirOp.Extends) return false;
					extended?.push(parent);
					pc += 2;
				}
				if (moduleOpAt(reader, pc + 1) !== HirOp.ClassBody || after >= to) return false;
				pc++;
				break;
			}
			case HirOp.Static: {
				const end = pc + reader.operand;
				if (moduleOpAt(reader, end) !== HirOp.EndStaticField) return false;
				break;
			}
			case HirOp.ClassName:
			case HirOp.EndClass:
			case HirOp.MemberName:
			case HirOp.PrivateMember:
			case HirOp.Member:
			case HirOp.Field:
			case HirOp.EndStaticField:
			case HirOp.Undefined:
			case HirOp.SmallInt:
			case HirOp.Number:
			case HirOp.String:
			case HirOp.BigInt:
			case HirOp.Boolean:
			case HirOp.Null:
			case HirOp.Link:
			case HirOp.Function:
			case HirOp.RegExpPattern:
			case HirOp.RegExp:
			case HirOp.SharedRegExp:
			case HirOp.RuntimeRegExp:
			case HirOp.TemplateString:
			case HirOp.Array:
			case HirOp.ArrayValue:
			case HirOp.ArrayHoles:
			case HirOp.EndArrayValue:
			case HirOp.EndArray:
			case HirOp.Object:
			case HirOp.EndObjectField:
			case HirOp.EndObject:
				break;
			default:
				return false;
		}
	}
	return true;
}

/** A step of a module that has names, by their numbers as in `Mentions`. */
export interface FirstReadsItem {
	readonly names: ReadonlyArray<number>;
	readonly binds: ReadonlyArray<number>;
	readonly hoisted?: boolean;
	readonly inert?: boolean;
	readonly taken?: ReadonlyArray<number>;
	readonly extended?: ReadonlyArray<number>;
}

const Read = { bound: 1, read: 2, taken: 4 } as const;

/**
 * The names that nothing reads before they have their value, of a table with `size` names. A
 * name can only expose a delayed body after it becomes observable.
 */
export function moduleFirstReads(
	items: ReadonlyArray<FirstReadsItem>,
	size: number,
): Set<number> {
	/** By name: whether the items bind it, and then whether it was read or taken by now. */
	const states = new Uint8Array(size);
	const later = new Set<number>();
	const behind = new Map<number, Array<ReadonlyArray<number>>>();
	const use = (names: ReadonlyArray<number>) => {
		const reached = [names];
		for (let next = 0; next < reached.length; next++)
			for (const name of reached[next]!) {
				if ((states[name]! & (Read.bound | Read.read)) !== Read.bound) continue;
				states[name]! |= Read.read;
				const others = behind.get(name);
				if (others !== undefined) for (const other of others) reached.push(other);
			}
	};
	const hide = (name: number, names: ReadonlyArray<number>) => {
		if ((states[name]! & Read.read) !== 0) use(names);
		else {
			const others = behind.get(name);
			if (others) others.push(names);
			else behind.set(name, [names]);
		}
	};
	for (const { binds } of items) for (const name of binds) states[name]! |= Read.bound;
	for (const item of items)
		if (item.hoisted) for (const name of item.binds) hide(name, item.names);
	for (const item of items) {
		if (item.hoisted) continue;
		for (const name of item.taken ?? []) states[name]! |= Read.taken;
		if (!item.inert) use(item.names);
		else if (item.extended !== undefined) use(item.extended);
		for (const name of item.binds) {
			if ((states[name]! & (Read.read | Read.taken)) === 0) later.add(name);
			if (item.inert) hide(name, item.names);
		}
	}
	return later;
}

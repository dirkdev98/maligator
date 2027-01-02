import type { ImportRecord } from "../analyzed-module.ts";
import { encodeConstant } from "../facts.ts";
import type { ConstantExpression } from "../facts.ts";
import { BINARY_OPERATORS, ENCODER_VIEW } from "../ir.ts";
import { lockedMemberPath, lockedPathKind } from "../locked-write-policy.ts";
import type { ModuleReach, ReachUse } from "../module-graph.ts";
import { IMMUTABLE_GLOBALS, isImmutableGlobal } from "../module-names.ts";
import type { ModuleBinding } from "../module-names.ts";
import { ANY, Type } from "../value-types.ts";
import { makesView, viewNamed } from "../views.ts";
import { literalMethodOwner } from "./expressions-shape.ts";
import {
	BodyFlag,
	BodyReader,
	Header,
	HirOp,
	OperandKind,
	OPERATIONS,
	operationSet,
} from "./hir.ts";
import type { FunctionHir, SealedBody } from "./hir.ts";
import type { EmbedRead, ModuleEmbeds } from "./module-embed.ts";
import { moduleOpAt, ModuleOperands } from "./module-operands.ts";
import type { NameTable } from "./names.ts";
import { assignsOuter } from "./outer-uses.ts";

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

export function moduleReach(
	table: NameTable,
	scope: ReadonlyMap<string, ModuleBinding>,
	imports: ReadonlyArray<ImportRecord>,
	exports: ReadonlyMap<string, string>,
	units: ReadonlyArray<{
		readonly name: string;
		readonly mentions: Mentions;
		readonly written: FunctionHir;
	}>,
	root: ReadonlyArray<Mentions & { readonly body: SealedBody }>,
	namespaceReads?: ReadonlyMap<SealedBody, ReadonlyMap<string, ReadonlySet<string>>>,
): ModuleReach | undefined {
	const requests = new Map<string, number>();
	for (const [index, record] of imports.entries())
		if (
			!record.resolveOnly &&
			!record.dynamicOnly &&
			record.require === undefined &&
			!record.phase
		)
			requests.set(record.specifier, index);
	const bindings = new Map<string, readonly [number, string]>();
	for (const [local, binding] of scope) {
		if (binding.kind !== "import") continue;
		const request = requests.get(binding.specifier);
		// If a binding has no named request we can index, count all of the module's imports.
		if (request === undefined) return undefined;
		bindings.set(local, [request, binding.imported]);
	}
	const indexes = new Map(units.map(({ name }, index) => [name, index]));
	const use = (
		mentions: ReadonlyArray<Mentions & { readonly body: SealedBody }>,
	): ReachUse => {
		const local = new Set<number>();
		const imported = new Map<number, Set<string>>();
		const addImport = (request: number, member: string) => {
			let members = imported.get(request);
			if (members === undefined) imported.set(request, (members = new Set()));
			members.add(member);
		};
		const add = (name: string) => {
			const index = indexes.get(name);
			if (index !== undefined) local.add(index);
			const binding = bindings.get(name);
			if (binding === undefined) return;
			addImport(...binding);
		};
		for (const { names, added, body } of mentions) {
			for (const [specifier, members] of namespaceReads?.get(body) ?? []) {
				const request = requests.get(specifier);
				if (request !== undefined)
					for (const member of members) addImport(request, member);
			}
			for (const name of names) add(table.text(name));
			for (const name of added ?? []) add(name);
		}
		return {
			...(local.size > 0 ? { units: [...local] } : {}),
			...(imported.size > 0
				? {
						imports: Array.from(imported).flatMap(([request, names]) =>
							Array.from(names, (name) => [request, name] as const),
						),
					}
				: {}),
		};
	};
	return {
		root: use(root),
		units: units.map(({ name, mentions, written }) => ({
			name,
			...use([{ ...mentions, body: written.body }]),
		})),
		exports: Array.from(exports).flatMap(([name, local]) => {
			const index = indexes.get(local);
			return index === undefined ? [] : [[name, index] as const];
		}),
	};
}

interface OperationRange {
	readonly from: number;
	readonly to: number;
}

export interface InertReads {
	readonly taken: Array<number>;
	readonly extended: Array<number>;
	hasClass?: true;
	/** The next operation to check, or -1 once evaluation can run code. */
	next: number;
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
	inert?: InertReads,
): Mentions {
	const names = new Set<number>();
	const added: Array<string> = [];
	let directEval = false;
	const reader = new BodyReader(program.body, table);
	const assets = embeds?.get(program.body);
	const hasAssets = embeds !== undefined && embeds.size > 0;
	const sparse = skip === undefined && assets === undefined;
	for (const { from, to } of ranges) {
		let resume = from;
		reader.seek(from - 1);
		while (
			sparse && (inert === undefined || inert.next < 0)
				? reader.nextOf(NAMES_BINDING, to)
				: reader.next() && reader.pc < to
		) {
			if (inert !== undefined && inert.next === reader.pc) {
				const { pc } = reader;
				if (reader.op === HirOp.Class) inert.hasClass = true;
				inert.next = inertStep(reader, to, inert.taken, inert.extended, true);
				if (reader.pc !== pc) reader.seek(pc);
			}
			if (reader.pc < resume) continue;
			const asset = assets?.get(reader.pc);
			if (asset !== undefined) added.push(asset.request.local);
			const next = skip?.get(reader.pc) ?? asset?.end;
			if (next !== undefined) {
				if (inert === undefined || inert.next < 0) reader.seek(next - 1);
				else resume = next;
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
				if (reader.op !== HirOp.PeekNamed) return ANY;
				const name = reader.name(reader.operand);
				const makesObject = MAKE_OBJECTS.has(name);
				if (!makesObject && name !== "for") return ANY;
				const receiver = stack.input(0);
				if (receiver < from || moduleOpAt(reader, receiver) !== HirOp.ReadBinding)
					return ANY;
				const binding = reader.bindingName(reader.operand);
				if (binding === "Symbol" && name === "for" && isBuiltin(binding))
					return Type.symbol;
				return binding === "Object" && makesObject && isBuiltin(binding)
					? Type.object
					: ANY;
			}
			default:
				return ANY;
		}
	}
}

/**
 * The `TypedArrayKind` of the array that an initializer makes with a constructor that
 * `isGlobal` finds unbound, `ENCODER_VIEW` for a `TextEncoder`, or -1. Its callee comes first
 * and the call last.
 */
export function initialView(
	reader: BodyReader,
	from: number,
	to: number,
	isGlobal: (name: string) => boolean,
): number {
	if (from >= to) return -1;
	const call = moduleOpAt(reader, to - 1);
	if (call === HirOp.CallMethod) {
		if (
			moduleOpAt(reader, from + 1) !== HirOp.PeekNamed ||
			!makesView(reader.name(reader.operand))
		)
			return -1;
	} else if (call !== HirOp.Construct) return -1;
	const callee = moduleOpAt(reader, from);
	if (callee !== HirOp.ReadBinding && callee !== HirOp.CalleeBinding) return -1;
	const name = reader.bindingName(reader.operand);
	if (!isGlobal(name)) return -1;
	return name === "TextEncoder" ? ENCODER_VIEW : viewNamed(name);
}

/**
 * Whether an initializer just reads a built-in function that the program can't replace, by its
 * path from a global that `isGlobal` finds or from an empty literal.
 */
export function isLockedInitializer(
	reader: BodyReader,
	from: number,
	to: number,
	isGlobal: (name: string) => boolean,
): boolean {
	if (from >= to) return false;
	if (moduleOpAt(reader, from) !== HirOp.ReadBinding)
		return (
			to === from + 3 &&
			moduleOpAt(reader, from + 2) === HirOp.GetNamed &&
			literalMethodOwner(reader, from + 1, reader.name(reader.operand)) !== undefined
		);
	const global = reader.bindingName(reader.operand);
	if (!isGlobal(global)) return false;
	let path = lockedMemberPath("globalThis", global);
	for (let pc = from + 1; pc < to; pc++) {
		if (moduleOpAt(reader, pc) !== HirOp.GetNamed) return false;
		path = lockedMemberPath(path, reader.name(reader.operand));
	}
	return lockedPathKind(path) === "function";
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
	for (let pc = from; pc < to;) {
		reader.seek(pc);
		pc = inertStep(reader, to, taken, extended, inertClasses);
		if (pc < 0) return false;
	}
	return true;
}

function inertStep(
	reader: BodyReader,
	to: number,
	taken: Array<number>,
	extended: Array<number> | undefined,
	inertClasses: boolean,
): number {
	let { pc } = reader;
	switch (reader.op) {
		case HirOp.ReadBinding:
			taken.push(reader.operand);
			break;
		case HirOp.ObjectField:
			if (moduleOpAt(reader, pc + 1) !== HirOp.ObjectName) return -1;
			pc++;
			break;
		case HirOp.Class: {
			if (!inertClasses) return -1;
			const after = pc + reader.operand;
			if (moduleOpAt(reader, pc + 1) === HirOp.ReadBinding) {
				const parent = reader.operand;
				if (moduleOpAt(reader, pc + 2) !== HirOp.Extends) return -1;
				extended?.push(parent);
				pc += 2;
			}
			if (moduleOpAt(reader, pc + 1) !== HirOp.ClassBody || after >= to) return -1;
			pc++;
			break;
		}
		case HirOp.Static: {
			const end = pc + reader.operand;
			if (moduleOpAt(reader, end) !== HirOp.EndStaticField) return -1;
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
			return -1;
	}
	return pc + 1;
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

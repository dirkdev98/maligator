import { encodeConstant } from "../facts.ts";
import type { ConstantExpression } from "../facts.ts";
import { BINARY_OPERATORS } from "../ir.ts";
import { IMMUTABLE_GLOBALS, isImmutableGlobal } from "../module-names.ts";
import type { ModuleBinding } from "../module-names.ts";
import { ANY, Type } from "../value-types.ts";
import { planOf } from "./closure-plan.ts";
import {
	BodyFlag,
	BodyReader,
	Header,
	HirOp,
	MemberKind,
	OperandKind,
	OPERATIONS,
} from "./hir.ts";
import type { FunctionHir, SealedBody } from "./hir.ts";
import type { EmbedRead, ModuleEmbeds } from "./module-embed.ts";
import { moduleOpAt, ModuleOperands } from "./module-operands.ts";
import type { NameTable } from "./names.ts";

interface Mentions {
	readonly names: Set<string>;
	readonly writes: Set<string>;
	readonly nestedWrites: Set<string>;
	readonly captures?: ReadonlySet<string>;
	readonly directEval: boolean;
}

interface MentionRange {
	readonly from: number;
	readonly to: number;
	readonly start?: number;
	readonly end?: number;
	readonly exported?: boolean;
	/** Names for the value that another name has, whose declarations say nothing by themselves. */
	readonly secondSlots?: ReadonlySet<number>;
}

interface ScannedMentions {
	readonly names: ReadonlySet<string>;
	readonly writes?: ReadonlySet<string>;
	readonly nestedWrites?: ReadonlySet<string>;
	readonly captures?: ReadonlySet<string>;
	readonly directEval: boolean;
	readonly children?: ReadonlyArray<readonly [index: number, position: number]>;
	readonly constructors?: ReadonlyArray<number>;
}

const localsByPosition = new WeakMap<SealedBody, Int32Array>();
// Whole bodies keep their source-relative facts when resident parsing moves a function.
const wholeMentions = new WeakMap<SealedBody, ScannedMentions>();

function positionedLocals(
	body: SealedBody,
	reader: BodyReader,
	from: number,
): Int32Array {
	let slots = localsByPosition.get(body);
	if (slots === undefined) {
		slots = Int32Array.from(
			{ length: reader.header(Header.locals) },
			(_, index) => index,
		);
		slots.sort((left, right) => reader.localPosition(left) - reader.localPosition(right));
		localsByPosition.set(body, slots);
	}
	let low = 0;
	let high = slots.length;
	while (low < high) {
		const middle = (low + high) >>> 1;
		if (reader.localPosition(slots[middle]!) < from) low = middle + 1;
		else high = middle;
	}
	return slots.subarray(low);
}

/** Unit identities retain identifier spellings even when they are unrelated to lexical lookup. */
export function moduleMentions(
	root: FunctionHir,
	table: NameTable,
	range?: MentionRange,
	embeds?: ModuleEmbeds["reads"],
	skip?: ReadonlyMap<number, number>,
	source?: string,
	origin = 0,
): Mentions {
	const names = new Set<string>();
	const writes = new Set<string>();
	const nestedWrites = new Set<string>();
	let captures: ReadonlySet<string> | undefined;
	let directEval = false;
	const pending = [{ written: root, origin }];
	while (pending.length > 0) {
		const { written, origin } = pending.pop()!;
		const own = written === root;
		const within = own ? range : undefined;
		const skipped = own ? skip : undefined;
		const rewritten = embeds?.get(written.body);
		const complete =
			within === undefined && rewritten === undefined && skipped === undefined;
		let facts = complete ? wholeMentions.get(written.body) : undefined;
		if (facts === undefined) {
			facts = scanMentions(written, table, within, rewritten, skipped, source, origin);
			if (complete) wholeMentions.set(written.body, facts);
		}
		directEval ||= facts.directEval;
		for (const name of facts.names) names.add(name);
		if (facts.constructors?.some((at) => identifierKey(source, origin + at)))
			names.add("constructor");
		if (facts.writes !== undefined)
			for (const name of facts.writes) (own ? writes : nestedWrites).add(name);
		if (facts.nestedWrites !== undefined)
			for (const name of facts.nestedWrites) nestedWrites.add(name);
		if (own) captures = facts.captures;
		if (facts.children !== undefined)
			for (const [index, position] of facts.children)
				pending.push({ written: written.functions[index]!, origin: origin + position });
	}
	return { names, writes, nestedWrites, captures, directEval };
}

/** Whether the function at the current operation is ever made, which an unused declaration isn't. */
function isMade(reader: BodyReader): boolean {
	const { pc } = reader;
	const isDeclared = moduleOpAt(reader, pc + 1) === HirOp.DeclareFunction;
	reader.seek(pc);
	return (
		!isDeclared || planOf(reader).steps.some(({ functions }) => functions.includes(pc))
	);
}

function scanMentions(
	written: FunctionHir,
	table: NameTable,
	range: MentionRange | undefined,
	rewritten: ReadonlyMap<number, EmbedRead> | undefined,
	skipped: ReadonlyMap<number, number> | undefined,
	source: string | undefined,
	origin: number,
): ScannedMentions {
	const reader = new BodyReader(written.body, table);
	const whole = range === undefined;
	const complete = whole && rewritten === undefined && skipped === undefined;
	const names = new Set<string>();
	let writes: Set<string> | undefined;
	let nestedWrites: Set<string> | undefined;
	let captures: Set<string> | undefined;
	/** What the next function uses of this one. */
	const linked: Array<string> = [];
	let directEval = false;
	let children: Array<readonly [number, number]> | undefined;
	let constructors: Array<number> | undefined;
	if (complete) {
		for (let index = 0; index < reader.header(Header.names); index++)
			if (reader.isIdentifier(index)) {
				const name = reader.name(index);
				if (!name.startsWith("#")) names.add(name);
			}
	} else if (whole) {
		const index = reader.header(Header.name);
		if (reader.isIdentifier(index)) names.add(reader.name(index));
	} else if (
		range.exported !== undefined &&
		range.start !== undefined &&
		range.end !== undefined
	) {
		for (const slot of positionedLocals(written.body, reader, range.start)) {
			const at = reader.localPosition(slot);
			if (at >= range.end) break;
			if (range.secondSlots?.has(slot)) continue;
			if (reader.isIdentifier(reader.localName(slot)))
				names.add(reader.bindingName(slot));
		}
	}
	if (!whole) reader.seek(range.from - 1);
	let classes: Array<boolean> | undefined;
	let inClass = 0;
	let implicitConstructor = false;
	while (reader.next() && (whole || reader.pc < range.to)) {
		const next = skipped?.get(reader.pc);
		if (next !== undefined) {
			reader.seek(next - 1);
			continue;
		}
		const embed = rewritten?.get(reader.pc);
		if (embed !== undefined) {
			names.add(embed.request.local);
			reader.seek(embed.end - 1);
			continue;
		}
		const { op, operand } = reader;
		if (op === HirOp.EvalCallee) directEval = true;
		if (op === HirOp.Function) {
			if (linked.length > 0) {
				if (isMade(reader)) for (const name of linked) (captures ??= new Set()).add(name);
				linked.length = 0;
			}
			const child = written.functions[operand]!;
			implicitConstructor =
				(child.body[Header.flags]! & BodyFlag.implicitConstructor) !== 0;
			// An implicit constructor has no source spelling for its receiver binding.
			if (!implicitConstructor) (children ??= []).push([operand, reader.position]);
		}
		if (op === HirOp.Class) (classes ??= []).push(false);
		if (op === HirOp.ClassBody && classes !== undefined) {
			classes[classes.length - 1] = true;
			inClass++;
		}
		if (op === HirOp.EndClass && classes?.pop()) inClass--;
		if (
			op === HirOp.Member &&
			(operand & 7) === MemberKind.constructor &&
			!implicitConstructor
		)
			(constructors ??= []).push(reader.position);
		if (op === HirOp.ImportMeta) {
			names.add("import");
			names.add("meta");
		} else if (op === HirOp.NewTarget) {
			names.add("new");
			names.add("target");
		}
		const kind = OPERATIONS[op]!.operand;
		if (kind === OperandKind.binding) {
			const name = reader.bindingName(operand);
			if (op === HirOp.Link) {
				if (whole && operand >= 0 && reader.isOwnLocal(operand)) linked.push(name);
			} else if (!complete) names.add(name);
			if (
				(op === HirOp.WriteBinding ||
					op === HirOp.SetBinding ||
					op === HirOp.UpdateBinding) &&
				reader.isAssigned(operand)
			) {
				if (inClass === 0) (writes ??= new Set()).add(name);
				else (nestedWrites ??= new Set()).add(name);
			}
		} else if (!complete) {
			if (kind === OperandKind.local && reader.isIdentifier(reader.localName(operand)))
				names.add(reader.bindingName(operand));
			else if (
				op === HirOp.String &&
				source !== undefined &&
				reader.isIdentifier(operand) &&
				identifierKey(source, origin + reader.position)
			) {
				const pc = reader.pc;
				if (pc + 1 < reader.header(Header.operations)) {
					const taker = moduleOpAt(reader, pc + 1);
					if (taker === HirOp.DeleteProperty || taker === HirOp.SuperKey)
						names.add(reader.name(operand));
				}
				reader.seek(pc);
			} else if (
				kind === OperandKind.name &&
				reader.isIdentifier(operand) &&
				(op === HirOp.GetNamed ||
					op === HirOp.PeekNamed ||
					op === HirOp.NamedTarget ||
					op === HirOp.SetNamed ||
					op === HirOp.UpdateNamed ||
					op === HirOp.AssignNamed ||
					((op === HirOp.ObjectName || op === HirOp.MemberName) &&
						identifierKey(source, origin + reader.position)) ||
					op === HirOp.PatternName ||
					op === HirOp.LabelName)
			)
				names.add(reader.name(operand));
		}
	}
	return { names, writes, nestedWrites, captures, directEval, children, constructors };
}

function identifierKey(source: string | undefined, at: number): boolean {
	const first = source?.[at];
	return (
		first === undefined ||
		(first !== "'" && first !== '"' && first !== "." && !(first >= "0" && first <= "9"))
	);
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
					return (reader.op === HirOp.CalleeBinding ||
						reader.op === HirOp.EscapedCalleeBinding ||
						reader.op === HirOp.ReadBinding) &&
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

/** Evaluating a literal container reads its values without running the functions it holds. */
export function inertInitializer(
	reader: BodyReader,
	from: number,
	to: number,
	taken: Set<string>,
	extended?: Set<string>,
	inertClasses = true,
): boolean {
	for (let pc = from; pc < to; pc++) {
		reader.seek(pc);
		switch (reader.op) {
			case HirOp.ReadBinding:
				taken.add(reader.bindingName(reader.operand));
				break;
			case HirOp.ObjectField:
				if (moduleOpAt(reader, pc + 1) !== HirOp.ObjectName) return false;
				pc++;
				break;
			case HirOp.Class: {
				if (!inertClasses) return false;
				const after = pc + reader.operand;
				if (moduleOpAt(reader, pc + 1) === HirOp.ReadBinding) {
					const name = reader.bindingName(reader.operand);
					if (moduleOpAt(reader, pc + 2) !== HirOp.Extends) return false;
					extended?.add(name);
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

export interface FirstReadsItem {
	readonly names: ReadonlySet<string>;
	readonly binds: ReadonlyArray<string>;
	readonly hoisted?: boolean;
	readonly inert?: boolean;
	readonly taken?: ReadonlySet<string>;
	readonly extended?: ReadonlySet<string>;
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
		for (const name of item.taken ?? []) taken.add(name);
		if (!item.inert) use(item.names);
		else if (item.extended !== undefined) use(item.extended);
		for (const name of item.binds) {
			if (!read.has(name) && !taken.has(name)) later.add(name);
			if (item.inert) hide(name, item.names);
		}
	}
	return later;
}

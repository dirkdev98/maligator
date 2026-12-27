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
	MemberKind,
	OperandKind,
	OPERATIONS,
} from "./hir.ts";
import type { FunctionHir, SealedBody } from "./hir.ts";
import type { EmbedRead, ModuleEmbeds } from "./module-embed.ts";
import { moduleOpAt, ModuleOperands } from "./module-operands.ts";
import type { NameTable } from "./names.ts";
import { Context } from "./resident.ts";

interface Mentions {
	readonly names: ReadonlySet<string>;
	/** What a whole function and those in it assign. A part of one doesn't tell. */
	readonly writes?: ReadonlySet<string>;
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

const localsByPosition = new WeakMap<SealedBody, Int32Array>();

/**
 * What a whole function mentions, which is the same for each version of the module that has its
 * body. `constructors` are the offsets in it of keys that only its text tells the spelling of.
 */
interface WholeMentions extends Mentions {
	readonly constructors: ReadonlyArray<number>;
}
const wholeMentions = new WeakMap<SealedBody, WholeMentions>();

/**
 * By the number of a name: the last collection that has it. The functions of a module repeat most
 * of their names, and this tells so without a look at the text.
 */
let collected = new Int32Array(1024);
let collections = 0;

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
	const isWhole =
		range === undefined && skip === undefined && !hasRewritten(root, embeds);
	const known = isWhole ? wholeMentions.get(root.body) : undefined;
	if (known !== undefined) return spelled(known, source, origin);
	const found = new FoundMentions(table, source);
	const readsTables = embeds === undefined || embeds.size === 0;
	const own = embeds?.get(root.body);
	if (range === undefined && skip === undefined && own === undefined)
		found.addFunction(root, origin, readsTables);
	else found.addPart(root, origin, range, own, skip, readsTables);
	while (found.pending.length > 0) {
		const { written, origin } = found.pending.pop()!;
		const rewritten = embeds?.get(written.body);
		if (rewritten === undefined) found.addBody(written, origin);
		else found.addPart(written, origin, undefined, rewritten, undefined, false);
	}
	const { names, writes, directEval } = found;
	const constructors = found.constructors.map((at) => at - origin);
	const mentions = { names, writes, directEval, constructors };
	if (isWhole) wholeMentions.set(root.body, mentions);
	return spelled(mentions, source, origin);
}

/** Adds the keys to `mentions` of which `source` tells that they are identifiers. */
function spelled(
	mentions: WholeMentions,
	source: string | undefined,
	origin: number,
): Mentions {
	const { names, constructors } = mentions;
	const isAdded =
		!names.has("constructor") &&
		constructors.some((at) => identifierKey(source, origin + at));
	return isAdded ? { ...mentions, names: new Set(names).add("constructor") } : mentions;
}

/** Whether a function or one in it has a read of an asset, whose name is another one there. */
function hasRewritten(
	root: FunctionHir,
	embeds: ModuleEmbeds["reads"] | undefined,
): boolean {
	if (embeds === undefined || embeds.size === 0) return false;
	const pending = [root];
	for (const { body, functions } of pending) {
		if (embeds.has(body)) return true;
		for (const written of functions) pending.push(written);
	}
	return false;
}

interface ModuleWrites {
	/** The names that the code of the module assigns itself, outside of its classes. */
	readonly writes: Set<string>;
	/** Those that a class or function in that code assigns. */
	readonly nestedWrites: Set<string>;
	readonly directEval: boolean;
}

/**
 * What the code of a module assigns, but for the operations that `skip` leaves out. A function has
 * in its tables what it assigns, so the only operations that this reads are those of the module.
 */
export function moduleWrites(
	program: FunctionHir,
	table: NameTable,
	skip?: ReadonlyMap<number, number>,
): ModuleWrites {
	const writes = new Set<string>();
	const nestedWrites = new Set<string>();
	let directEval = false;
	const pending: Array<FunctionHir> = [];
	const elements = new ClassElements();
	const reader = new BodyReader(program.body, table);
	while (reader.next()) {
		const next = skip?.get(reader.pc);
		if (next !== undefined) {
			reader.seek(next - 1);
			continue;
		}
		const { op, operand } = reader;
		switch (op) {
			case HirOp.Function:
				pending.push(program.functions[operand]!);
				break;
			case HirOp.Class:
			case HirOp.ClassBody:
			case HirOp.EndClass:
				elements.enter(op);
				break;
			case HirOp.WriteBinding:
			case HirOp.SetBinding:
			case HirOp.UpdateBinding:
				if (reader.isAssigned(operand))
					(elements.isInside ? nestedWrites : writes).add(reader.bindingName(operand));
				break;
			case HirOp.EvalCallee:
				directEval = true;
				break;
		}
	}
	while (pending.length > 0) {
		const { body, functions } = pending.pop()!;
		const reader = new BodyReader(body, table);
		directEval ||= (reader.header(Header.flags) & BodyFlag.containsDirectEval) !== 0;
		const locals = reader.header(Header.locals);
		for (let operand = -reader.header(Header.outers); operand < locals; operand++)
			if (reader.isAssigned(operand)) nestedWrites.add(reader.bindingName(operand));
		for (const written of functions) pending.push(written);
	}
	return { writes, nestedWrites, directEval };
}

/**
 * Whether the tables of a function and of those in it have all that they mention. The key of a
 * constructor, `new.target` and `import.meta` are in none, but the text tells where none can be.
 */
function isInTables(
	written: FunctionHir,
	source: string | undefined,
	origin: number,
): boolean {
	const { body, context = Context.importMeta } = written;
	if (source === undefined || (context & Context.importMeta) !== 0) return false;
	const text = source.slice(origin, origin + body[Header.length]!);
	return !(
		text.includes("constructor") ||
		text.includes("target") ||
		text.includes("\\u")
	);
}

/** Collects the mentions of a function or a part of one, and of the functions in it. */
class FoundMentions implements Mentions {
	readonly names = new Set<string>();
	/** Where the keys called `constructor` are. */
	readonly constructors: Array<number> = [];
	writes: Set<string> | undefined;
	directEval = false;
	/** The functions of which the operations are still to be read. */
	readonly pending: Array<{ readonly written: FunctionHir; readonly origin: number }> =
		[];
	readonly #table: NameTable;
	readonly #source: string | undefined;
	readonly #collection = ++collections;

	constructor(table: NameTable, source: string | undefined) {
		this.#table = table;
		this.#source = source;
		if (collected.length < table.size) collected = new Int32Array(2 * table.size);
	}

	/** Adds a function and those in it, now if their tables are enough and that `isAllowed`. */
	addFunction(written: FunctionHir, origin: number, isAllowed: boolean): void {
		if (!isAllowed || !isInTables(written, this.#source, origin)) {
			this.pending.push({ written, origin });
			return;
		}
		const functions = [written];
		while (functions.length > 0) {
			const { body, functions: inner } = functions.pop()!;
			this.#addTables(new BodyReader(body, this.#table));
			for (const written of inner) if (!isImplicit(written)) functions.push(written);
		}
	}

	/** Adds all of a function, whose operations only have to tell what is in no table. */
	addBody(written: FunctionHir, origin: number): void {
		const reader = new BodyReader(written.body, this.#table);
		this.#addTables(reader);
		let hasImplicit = false;
		while (reader.next()) {
			switch (reader.op) {
				case HirOp.Function: {
					const inner = written.functions[reader.operand]!;
					hasImplicit = isImplicit(inner);
					if (!hasImplicit)
						this.pending.push({ written: inner, origin: origin + reader.position });
					break;
				}
				case HirOp.Member:
					if (!hasImplicit && (reader.operand & 7) === MemberKind.constructor)
						this.constructors.push(origin + reader.position);
					break;
				case HirOp.EvalCallee:
					this.directEval = true;
					break;
				case HirOp.ImportMeta:
				case HirOp.NewTarget:
					this.#addMeta(reader.op);
					break;
			}
		}
	}

	/** Adds the operations of `range`, or all but the `skipped` ones and with `rewritten` reads. */
	addPart(
		written: FunctionHir,
		origin: number,
		range: MentionRange | undefined,
		rewritten: ReadonlyMap<number, EmbedRead> | undefined,
		skipped: ReadonlyMap<number, number> | undefined,
		readsTables: boolean,
	): void {
		const reader = new BodyReader(written.body, this.#table);
		const { names } = this;
		if (range === undefined) {
			this.#addWrites(reader);
			const index = reader.header(Header.name);
			if (reader.isIdentifier(index)) this.#add(reader.tableName(index));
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
					this.#add(reader.tableName(reader.localName(slot)));
			}
		}
		if (range !== undefined) reader.seek(range.from - 1);
		let hasImplicit = false;
		while (reader.next() && (range === undefined || reader.pc < range.to)) {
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
			switch (op) {
				case HirOp.Function: {
					const inner = written.functions[operand]!;
					hasImplicit = isImplicit(inner);
					if (!hasImplicit)
						this.addFunction(inner, origin + reader.position, readsTables);
					break;
				}
				case HirOp.Member:
					if (!hasImplicit && (operand & 7) === MemberKind.constructor)
						this.constructors.push(origin + reader.position);
					break;
				// The function that comes next spells the name itself.
				case HirOp.Link:
					break;
				case HirOp.EvalCallee:
					this.directEval = true;
					break;
				case HirOp.ImportMeta:
				case HirOp.NewTarget:
					this.#addMeta(op);
					break;
				case HirOp.String:
					if (
						this.#source !== undefined &&
						reader.isIdentifier(operand) &&
						identifierKey(this.#source, origin + reader.position)
					) {
						const { pc } = reader;
						if (pc + 1 < reader.header(Header.operations)) {
							const taker = moduleOpAt(reader, pc + 1);
							if (taker === HirOp.DeleteProperty || taker === HirOp.SuperKey)
								this.#add(reader.tableName(operand));
						}
						reader.seek(pc);
					}
					break;
				case HirOp.ObjectName:
				case HirOp.MemberName:
					if (
						reader.isIdentifier(operand) &&
						identifierKey(this.#source, origin + reader.position)
					)
						this.#add(reader.tableName(operand));
					break;
				case HirOp.GetNamed:
				case HirOp.PeekNamed:
				case HirOp.NamedTarget:
				case HirOp.SetNamed:
				case HirOp.UpdateNamed:
				case HirOp.AssignNamed:
				case HirOp.PatternName:
				case HirOp.LabelName:
					if (reader.isIdentifier(operand)) this.#add(reader.tableName(operand));
					break;
				default: {
					const kind = OPERATIONS[op]!.operand;
					if (kind === OperandKind.binding)
						this.#add(
							reader.tableName(
								operand < 0 ? reader.outerName(~operand) : reader.localName(operand),
							),
						);
					else if (
						kind === OperandKind.local &&
						reader.isIdentifier(reader.localName(operand))
					)
						this.#add(reader.tableName(reader.localName(operand)));
				}
			}
		}
	}

	#add(name: number): void {
		if (collected[name] === this.#collection) return;
		collected[name] = this.#collection;
		const text = this.#table.text(name);
		if (!text.startsWith("#")) this.names.add(text);
	}

	#addMeta(op: number): void {
		const isImport = op === HirOp.ImportMeta;
		this.names.add(isImport ? "import" : "new").add(isImport ? "meta" : "target");
	}

	#addTables(reader: BodyReader): void {
		const names = reader.header(Header.names);
		for (let index = 0; index < names; index++)
			if (reader.isIdentifier(index)) this.#add(reader.tableName(index));
		this.directEval ||=
			(reader.header(Header.flags) & BodyFlag.containsDirectEval) !== 0;
		this.#addWrites(reader);
	}

	/** A derived constructor also assigns `this`, which no binding of a module is called. */
	#addWrites(reader: BodyReader): void {
		const locals = reader.header(Header.locals);
		for (let operand = -reader.header(Header.outers); operand < locals; operand++)
			if (reader.isAssigned(operand))
				(this.writes ??= new Set()).add(reader.bindingName(operand));
	}
}

/** Whether a function is a constructor whose receiver the source doesn't spell. */
function isImplicit({ body }: FunctionHir): boolean {
	return (body[Header.flags]! & BodyFlag.implicitConstructor) !== 0;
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

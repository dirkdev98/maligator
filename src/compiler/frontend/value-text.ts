import { Header, HirOp, OPERATIONS, popsOf } from "./hir.ts";
import type { BodyReader, Operation } from "./hir.ts";

/** V8 prints what has no short text of its own like this. */
const INTERMEDIATE = "(intermediate value)";
/** Enough to recognize an expression by, and what bounds the work for a long one. */
const TEXT_LENGTH = 240;

/** The text of a value, and the operation that it is the result of. */
interface ValueText {
	readonly text: string;
	readonly op: number;
}

/** A call from its first operation to its last one, and its text. */
interface KnownCall {
	readonly first: number;
	readonly last: number;
	readonly text: string;
}

/** By position in the module: the text of the function of each call. */
type CalledTexts = ReadonlyMap<number, string | undefined>;

/** Going back over more operations than this for a value takes an index of all of them. */
const LONG_WALK = 64;
/** Stands for the start of a value that goes on in the operation before it. */
const NO_START = -1;

/**
 * How V8 names the values of one body in an error, such as `a.b(...).c`. A body has no text of its
 * source, so it is put together from the operations.
 *
 * Calls can be in the arguments and in the function of another one, as deep as the source has them,
 * so what one question found out has to keep the next from going over the same operations.
 */
export class ValueTexts {
	readonly #reader: BodyReader;
	/** Where the body starts in the module. */
	readonly #origin: number;
	/** By operation: the text of the function of a call that has no position for its name. */
	#callees: Map<number, string> | undefined;
	/** By operation: the first one of those that its operands come from. */
	#starts: Int32Array | undefined;

	constructor(reader: BodyReader, origin: number) {
		this.#reader = reader;
		this.#origin = origin;
	}

	/**
	 * The text of the value below the last `depth` ones before the operation that the reader is at.
	 * `called` has those of the calls before that operation.
	 */
	at(depth: number, called: CalledTexts | undefined): string {
		const reader = this.#reader;
		const { pc } = reader;
		// The operation that the value is a result of, with `above` of its results above that one.
		let above = depth;
		let last = pc - 1;
		let steps = 0;
		for (let from = seek(reader, last); above >= from.pushes; from = seek(reader, last)) {
			if (++steps > LONG_WALK) this.#starts ??= startsOf(reader);
			const start = this.#starts === undefined ? NO_START : this.#starts[last]!;
			if (start === NO_START) {
				above += popsOf(from, reader.operand) - from.pushes;
				last--;
			} else {
				above -= from.pushes;
				last = start - 1;
			}
		}
		const text =
			(above === 0 ? this.#pathText(last, called) : undefined) ??
			this.#textUpTo(last, above, called);
		reader.seek(pc);
		return text;
	}

	/** The same for the function of the call that the reader is at, for a call of what it returns. */
	ofCallee(depth: number, called: CalledTexts | undefined): string {
		const text = this.at(depth, called);
		(this.#callees ??= new Map<number, string>()).set(this.#reader.pc, text);
		return text;
	}

	/**
	 * The text of the last result of the operation at `last` if that is a name, `this` or a call with
	 * only properties after it, each with a key that is one operation. Nearly every function that is
	 * called is. This makes no objects, and it never goes back further than one call, however long a
	 * chain of them is.
	 */
	#pathText(last: number, called: CalledTexts | undefined): string | undefined {
		const reader = this.#reader;
		let links = "";
		for (let pc = last; ; pc--) {
			reader.seek(pc);
			const { op, operand } = reader;
			if (
				op === HirOp.ReadBinding ||
				op === HirOp.CalleeBinding ||
				op === HirOp.EscapedCalleeBinding ||
				op === HirOp.EvalCallee
			)
				return cut(reader.bindingName(operand) + links);
			if (op === HirOp.This || op === HirOp.DerivedThis) return cut(`this${links}`);
			if (
				op === HirOp.Construct ||
				op === HirOp.SpreadConstruct ||
				op === HirOp.EndChain ||
				op === HirOp.EndMethodChain
			)
				return cut(INTERMEDIATE + links);
			if (isCall(op)) {
				const callee = this.#calleeOf(called);
				return callee === undefined ? undefined : cut(`${callee}(...)${links}`);
			}
			if (op === HirOp.Chain || op === HirOp.ChainLink) {
				// V8 leaves the `?.` before a call out.
				if (links !== "") links = `${links.startsWith("[") ? "?." : "?"}${links}`;
				continue;
			}
			if (op === HirOp.FastMethodName || op === HirOp.RequireName) continue;
			if (op === HirOp.GetElement || op === HirOp.ElementMethod) {
				const key = keyLink(reader, --pc);
				if (key === undefined) return undefined;
				links = key + links;
				continue;
			}
			if (op !== HirOp.GetNamed && op !== HirOp.PeekNamed) return undefined;
			links = `.${reader.name(operand)}${links}`;
		}
	}

	/** The text of the function of the call that the reader is at, if something asked for it before. */
	#calleeOf(called: CalledTexts | undefined): string | undefined {
		const reader = this.#reader;
		return this.#callees?.get(reader.pc) ?? called?.get(this.#origin + reader.position);
	}

	/** The text of the result of the operation at `last` that has `above` others above it. */
	#textUpTo(last: number, above: number, called: CalledTexts | undefined): string {
		const reader = this.#reader;
		const known: Array<KnownCall> = [];
		// The first of the operations that its operands come from.
		let first = last;
		let steps = 0;
		for (let missing = popsOf(seek(reader, first), reader.operand); missing > 0;) {
			const from = seek(reader, --first);
			if (++steps > LONG_WALK) this.#starts ??= startsOf(reader);
			const start = this.#starts === undefined ? NO_START : this.#starts[first]!;
			const callee =
				start !== NO_START && isCall(reader.op) ? this.#calleeOf(called) : undefined;
			if (callee === undefined)
				missing = Math.max(missing - from.pushes, 0) + popsOf(from, reader.operand);
			else {
				known.push({
					first: start,
					last: first,
					text: linked({ text: callee }, "(...)"),
				});
				missing--;
				first = start;
			}
		}
		reader.seek(first - 1);
		return textUpTo(reader, last, above, known);
	}
}

function startsOf(reader: BodyReader): Int32Array {
	const { pc } = reader;
	const starts = new Int32Array(reader.header(Header.operations));
	/** The start of each value on the stack, as far as it doesn't share its operation with one below. */
	const stack: Array<number> = [];
	reader.seek(-1);
	while (reader.next()) {
		const operation = OPERATIONS[reader.op]!;
		const pops = popsOf(operation, reader.operand);
		const bottom = Math.max(stack.length - pops, 0);
		const start =
			pops === 0 ? reader.pc : stack.length < pops ? NO_START : stack[bottom]!;
		stack.length = bottom;
		starts[reader.pc] = start;
		for (let pushed = 0; pushed < operation.pushes; pushed++)
			stack.push(pushed === 0 ? start : NO_START);
	}
	reader.seek(pc);
	return starts;
}

function seek(reader: BodyReader, pc: number): Operation {
	reader.seek(pc);
	return OPERATIONS[reader.op]!;
}

function isCall(op: number): boolean {
	return (
		op === HirOp.Call ||
		op === HirOp.CallMethod ||
		op === HirOp.EvalCall ||
		op === HirOp.EvalSpreadCall ||
		op === HirOp.SpreadCall ||
		op === HirOp.SpreadMethod ||
		op === HirOp.EndTaggedTemplate ||
		op === HirOp.EndTaggedMethod
	);
}

/** The link for the key at `pc`, if that is a single operation without operands. */
function keyLink(reader: BodyReader, pc: number): string | undefined {
	reader.seek(pc);
	const { op, operand } = reader;
	switch (op) {
		case HirOp.String:
		case HirOp.TemplateString:
			return `.${reader.name(operand)}`;
		case HirOp.PrivateKey:
			return `[${cut(reader.name(operand))}]`;
		case HirOp.ReadBinding:
			return `[${cut(reader.bindingName(operand))}]`;
		case HirOp.SmallInt:
			return `[${operand}]`;
		default:
			return undefined;
	}
}

/**
 * The text of the result of the operation at `last` that has `above` others above it. The reader is
 * before the first operation of that, and `known` has calls in it that need no reading, last first.
 */
function textUpTo(
	reader: BodyReader,
	last: number,
	above: number,
	known: Array<KnownCall>,
): string {
	const values: Array<ValueText> = [];
	const push = (text: string, op = reader.op) => values.push({ text, op });
	const pop = () => values.pop()!;
	const binding = () => reader.bindingName(reader.operand);
	const named = (object: ValueText) => linkText(object, reader.name(reader.operand));
	/** An update keeps its own text when it stores its value. Any other store has the target's. */
	const store = (value: ValueText, target: string) =>
		push(value.op === HirOp.PrefixUpdate ? value.text : target);

	let call = known.pop();
	while (reader.next() && reader.pc <= last) {
		if (call !== undefined && reader.pc === call.first) {
			reader.seek(call.last);
			push(call.text);
			call = known.pop();
			continue;
		}
		const { op, operand } = reader;
		switch (op) {
			case HirOp.SmallInt:
				push(String(operand));
				break;
			case HirOp.Number:
				push(String(reader.constant(operand)));
				break;
			case HirOp.String:
			case HirOp.TemplateString:
				push(`"${reader.name(operand)}"`);
				break;
			case HirOp.ImportLiteral:
				push(`import("${reader.name(operand)}")`);
				break;
			case HirOp.DynamicImport:
			case HirOp.SourceImport:
			case HirOp.DeferImport:
			case HirOp.JsonImport:
				if (operand !== 0) pop();
				push(`import(${cut(pop().text)})`);
				break;
			case HirOp.ImportMeta:
				push(INTERMEDIATE);
				break;
			case HirOp.BigInt:
				push(INTERMEDIATE);
				break;
			case HirOp.RegExpPattern:
				push(reader.name(operand));
				break;
			case HirOp.RegExp:
			case HirOp.RuntimeRegExp:
			case HirOp.SharedRegExp:
			case HirOp.ReceiverRegExp:
				push(`/${pop().text}/${reader.name(operand)}`);
				break;
			case HirOp.Boolean:
				push(operand === 1 ? "true" : "false");
				break;
			case HirOp.Null:
				push("null");
				break;
			case HirOp.Array:
				push("[");
				break;
			case HirOp.ArrayValue:
			case HirOp.ArraySpread:
				push(pop().text);
				break;
			case HirOp.ArrayHoles:
				push(arrayEntry(pop(), ",".repeat(Math.min(operand, TEXT_LENGTH))));
				break;
			case HirOp.EndArrayValue: {
				const value = cut(pop().text);
				const array = pop();
				const element = array.op === HirOp.ArraySpread ? `(...${value})` : value;
				push(arrayEntry(array, `${element},`));
				break;
			}
			case HirOp.EndArray: {
				const { text } = pop();
				push(text.length > TEXT_LENGTH ? cut(text) : `${text.replace(/,$/, "")}]`);
				break;
			}
			case HirOp.Object:
				push("{");
				break;
			case HirOp.ObjectField:
			case HirOp.ObjectName:
				break;
			case HirOp.ObjectKey:
				pop();
				break;
			case HirOp.EndObjectField:
				pop();
				push(linked(pop(), INTERMEDIATE));
				break;
			case HirOp.EndObject:
				push(`${pop().text}}`);
				break;
			case HirOp.Template:
			case HirOp.TaggedTemplate:
			case HirOp.TaggedMethod:
				push("");
				break;
			case HirOp.TemplateText:
			case HirOp.TemplateRaw:
			case HirOp.TemplateInvalid:
			case HirOp.TemplateExpression:
				break;
			case HirOp.EndTemplateExpression: {
				const value = cut(pop().text);
				push(linked(pop(), value));
				break;
			}
			case HirOp.EndTemplate:
				push(pop().text);
				break;
			case HirOp.EndTaggedTemplate:
			case HirOp.EndTaggedMethod: {
				pop();
				const tag = pop();
				if (op === HirOp.EndTaggedMethod) pop();
				push(linked(tag, "(...)"));
				break;
			}
			case HirOp.Undefined:
				push("undefined");
				break;
			case HirOp.ReadBinding:
			case HirOp.PeekBinding:
			case HirOp.ProbeBinding:
			case HirOp.CalleeBinding:
			case HirOp.EvalCallee:
			case HirOp.EscapedCalleeBinding:
			case HirOp.BindingTarget:
				push(binding());
				break;
			case HirOp.DeleteBinding:
				push(`(delete ${pop().text})`);
				break;
			case HirOp.WriteBinding:
				store(pop(), binding());
				break;
			case HirOp.SetBinding:
				store(pop(), pop().text);
				break;
			case HirOp.BindingName:
			case HirOp.EndWith:
				break;
			case HirOp.With:
				pop();
				break;
			case HirOp.GetNamed:
				push(named(pop()));
				break;
			case HirOp.PrivateKey:
				push(reader.name(operand));
				break;
			case HirOp.SuperKey: {
				const key = pop();
				pop();
				push(INTERMEDIATE);
				values.push(key);
				break;
			}
			case HirOp.PeekNamed:
				push(named(values.at(-1)!));
				break;
			case HirOp.NamedTarget:
				break;
			case HirOp.SetNamed:
				store(pop(), named(pop()));
				break;
			case HirOp.GetElement:
			case HirOp.DeleteProperty: {
				const key = pop();
				const text = elementText(pop(), key);
				push(op === HirOp.GetElement ? text : `(delete ${cut(text)})`);
				break;
			}
			case HirOp.PeekElement:
				push(elementText(values.at(-2)!, values.at(-1)!));
				break;
			case HirOp.ElementMethod: {
				const key = pop();
				push(elementText(values.at(-1)!, key));
				break;
			}
			case HirOp.SetElement: {
				const value = pop();
				const key = pop();
				store(value, elementText(pop(), key));
				break;
			}
			case HirOp.PrefixUpdate:
				push(`(${operand === 1 ? "++" : "--"}${cut(pop().text)})`);
				break;
			case HirOp.PostfixUpdate: {
				const text = `(${cut(pop().text)}${operand === 1 ? "++" : "--"})`;
				push(text);
				push(text);
				break;
			}
			case HirOp.UpdateBinding:
			case HirOp.UpdateNamed:
			case HirOp.UpdateElement: {
				const { text } = pop();
				values.length -= OPERATIONS[op]!.pops - 1;
				push(text);
				break;
			}
			case HirOp.CallAssignment:
				pop();
				push(INTERMEDIATE);
				reader.seek(reader.pc + operand);
				break;
			case HirOp.CallUpdate: {
				const target = cut(pop().text);
				const operator = operand & 1 ? "++" : "--";
				push(operand & 2 ? `(${operator}${target})` : `(${target}${operator})`);
				break;
			}
			case HirOp.Call:
			case HirOp.CallMethod:
			case HirOp.SpreadCall:
			case HirOp.EvalCall:
			case HirOp.EvalSpreadCall:
			case HirOp.SpreadMethod: {
				values.length -= operand;
				const callee = pop();
				if (op === HirOp.CallMethod || op === HirOp.SpreadMethod) pop();
				push(linked(callee, "(...)"));
				break;
			}
			case HirOp.AssignNamed: {
				values.length -= 2;
				const target = named(pop());
				push("");
				push(target);
				break;
			}
			case HirOp.AssignElement: {
				values.length -= 2;
				const key = pop();
				const target = elementText(pop(), key);
				push("");
				push(target);
				break;
			}
			case HirOp.Comma: {
				const { text } = pop();
				const list = pop().text;
				if (operand === 0) push(`(${cut(list)} , ${cut(text)})`);
				else
					push(list.length > TEXT_LENGTH ? list : `${list.slice(0, -1)} , ${cut(text)})`);
				break;
			}
			case HirOp.Pattern:
				reader.seek(reader.pc + operand);
				break;
			case HirOp.EndPattern:
				pop();
				push(INTERMEDIATE);
				break;
			// The text of the left operand and the operator waits for that of the right one.
			case HirOp.And:
			case HirOp.Or:
			case HirOp.Coalesce:
				push(leftText(op, pop()));
				break;
			case HirOp.EndLogical: {
				const { text } = pop();
				const left = pop();
				if (operand === 1) push(text);
				else push(`(${left.text} ${cut(text)})`, left.op);
				break;
			}
			case HirOp.Choose:
				break;
			case HirOp.Otherwise:
				pop();
				break;
			case HirOp.EndChoose:
				values.length -= 2;
				push(INTERMEDIATE.repeat(3));
				break;
			case HirOp.Chain:
			case HirOp.ChainLink:
				push(pop().text);
				break;
			case HirOp.EndChain:
				pop();
				push(INTERMEDIATE);
				break;
			case HirOp.EndMethodChain:
				pop();
				pop();
				push("");
				push(INTERMEDIATE);
				break;
			case HirOp.EndDeleteChain:
				pop();
				push(`(delete ${INTERMEDIATE})`);
				break;
			case HirOp.ConstructorText:
				push("");
				break;
			case HirOp.Construct:
				values.length -= operand + 2;
				push(INTERMEDIATE);
				break;
			case HirOp.SpreadArgument:
			case HirOp.SpreadCallText:
			case HirOp.ArrayMethodText:
			case HirOp.FastMethodName:
			case HirOp.RequireName:
				break;
			case HirOp.SpreadConstruct:
				values.length -= operand + 1;
				push(INTERMEDIATE);
				break;
			case HirOp.SuperTarget:
				push("");
				push("");
				break;
			case HirOp.SuperCall:
			case HirOp.InheritedSuperCall:
				values.length -= 3;
				push(`${INTERMEDIATE}(...)`);
				break;
			case HirOp.Link:
				break;
			case HirOp.Function:
				push(INTERMEDIATE);
				break;
			case HirOp.Class:
				push(INTERMEDIATE);
				reader.seek(reader.pc + operand);
				break;
			case HirOp.This:
			case HirOp.DerivedThis:
				push("this");
				break;
			case HirOp.DeleteSuper:
				// It has thrown before anything can call what it gives, so the property isn't kept.
				pop();
				push(`(delete ${INTERMEDIATE})`);
				break;
			case HirOp.NewTarget:
				push(".new.target");
				break;
			case HirOp.Await:
			case HirOp.Yield:
			case HirOp.YieldDelegate:
				pop();
				push(INTERMEDIATE);
				break;
			default:
				push(operatorText(op, pop(), OPERATIONS[op]!.pops === 2 ? pop() : undefined));
		}
	}
	return cut(values.at(-1 - above)!.text);
}

function operatorText(op: number, last: ValueText, first?: ValueText): string {
	const { name, symbol } = OPERATIONS[op]!;
	if (symbol === undefined) throw new Error(`${name} is no part of an expression`);
	const text = cut(last.text);
	if (first !== undefined) return `(${leftText(op, first)} ${text})`;
	if (
		op === HirOp.Neg &&
		((last.op >= HirOp.SmallInt && last.op <= HirOp.Null) ||
			last.op === HirOp.RegExp ||
			last.op === HirOp.RuntimeRegExp ||
			last.op === HirOp.SharedRegExp ||
			last.op === HirOp.ReceiverRegExp)
	)
		return `-${text}`;
	return `(${symbol}${symbol.length > 1 ? " " : ""}${text})`;
}

/** The left operand of the operator `op`, and that. */
function leftText(op: number, left: ValueText): string {
	const text = cut(left.text);
	// V8 merges a chain of one operator into one operation.
	return `${left.op === op ? text.slice(1, -1) : text} ${OPERATIONS[op]!.symbol}`;
}

function elementText(object: ValueText, { text, op }: ValueText): string {
	return op === HirOp.String || op === HirOp.TemplateString
		? linkText(object, text.slice(1, -1))
		: linked(object, `${isOptional(object) ? "?." : ""}[${cut(text)}]`);
}

function linkText(object: ValueText, name: string): string {
	return linked(object, `${isOptional(object) ? "?" : ""}.${name}`);
}

/** Whether the next link of an optional chain, from `object`, is an optional one. */
function isOptional({ op }: ValueText): boolean {
	return op === HirOp.Chain || op === HirOp.ChainLink;
}

function linked({ text }: Pick<ValueText, "text">, link: string): string {
	return text.length < TEXT_LENGTH ? text + link : text;
}

function arrayEntry({ text }: ValueText, entry: string): string {
	// One extra character distinguishes a truncated separator from the array's end.
	return text.length <= TEXT_LENGTH ? text + entry : text;
}

function cut(text: string): string {
	return text.slice(0, TEXT_LENGTH);
}

import { Op } from "../ir.ts";
import {
	beginArrayIteration,
	emitArrayRest,
	emitArrayStep,
	finishArrayIteration,
} from "../iteration-emission.ts";
import type { ArrayIteration } from "../iteration-emission.ts";
import { emitRuntime } from "../ssa.ts";
import type { SsaBuilder } from "../ssa.ts";
import { emitString } from "../string-emission.ts";
import type { ControlFlow } from "./control-flow.ts";
import { arrayEntries } from "./expressions-array.ts";
import { BodyFlag, Header, HirOp, OPERATIONS, PatternBinding, popsOf } from "./hir.ts";
import type { BodyReader, FunctionHir } from "./hir.ts";
import type { Locals } from "./locals.ts";
import type { OuterAnswer } from "./outer-uses.ts";
import { ValueTexts } from "./value-text.ts";

interface BindingPattern {
	readonly next: number;
	readonly value: number;
	readonly at: number;
	readonly nested: boolean;
	readonly text: string | undefined;
	readonly literal: number;
	object?: ObjectPattern;
	array?: ArrayPattern;
}

interface ObjectPattern {
	readonly excluded: Array<number>;
	key: number;
	keyAt: number;
	named: boolean;
}

type ArrayPattern = { index: number; readonly position: number } & (
	| {
			readonly kind: "literal";
			readonly values: ReadonlyArray<number>;
			readonly entries: ReadonlyArray<number>;
	  }
	| { readonly kind: "batch"; readonly tuple: number; store: number }
	| {
			readonly kind: "iterate";
			readonly iteration: ArrayIteration;
			restStore: number;
			restAt: number;
	  }
);

interface PatternContext {
	readonly origin: number;
	readonly locals: Locals;
	readonly flow: ControlFlow;
	readonly fixedBuiltins: boolean;
	readonly answers: ReadonlyArray<OuterAnswer>;
	readonly functions: ReadonlyArray<FunctionHir>;
	/** Whether an object of a `with` can have the name. */
	readonly isDynamic: (operand: number) => boolean;
	readonly nameIterated: (at: number, text: string) => void;
}

const BLIND_UNARY = new Set<HirOp>([
	HirOp.Neg,
	HirOp.ToNumber,
	HirOp.Not,
	HirOp.BitNot,
	HirOp.TypeOf,
	HirOp.Void,
	HirOp.DeleteValue,
]);
/** The other operators on one operand, which run code. */
const DELETES = new Set<HirOp>([
	HirOp.DeleteBinding,
	HirOp.DeleteProperty,
	HirOp.DeleteSuper,
]);

/** Formal inputs have their own order, independent of how many locals each one binds. */
export function patternedFormals(reader: BodyReader): {
	readonly length: number;
	readonly positions: ReadonlyArray<number>;
	readonly bindingEnds: ReadonlyArray<number>;
} {
	const { pc } = reader;
	reader.seek(0);
	const length = reader.operand;
	const positions: Array<number> = [];
	const bindingEnds: Array<number> = [];
	let bound = 0;
	while (reader.next() && reader.op !== HirOp.EndParameters) {
		const pattern = reader.op === HirOp.Pattern;
		let sourceEnd = -1;
		if (pattern) {
			const source = reader.pc + reader.operand;
			for (reader.next(); reader.pc < source; reader.next())
				if ((reader.op as number) === HirOp.InitializeBinding)
					bound = Math.max(bound, reader.operand + 1);
			sourceEnd = source + reader.operand;
			reader.next();
		}
		positions.push(reader.position);
		if (pattern) reader.seek(sourceEnd + 1);
		else {
			reader.next();
			if (reader.op === HirOp.DefaultValue) reader.seek(reader.pc + reader.operand + 1);
			bound = Math.max(bound, reader.operand + 1);
		}
		bindingEnds.push(bound);
	}
	reader.seek(pc);
	return { length, positions, bindingEnds };
}

/** Pattern instructions are in source order. The input region runs before the binding region. */
export class PatternLowering {
	readonly #pending: Array<number> = [];
	readonly #active: Array<BindingPattern> = [];
	readonly #defaults: Array<number> = [];
	readonly #builder: SsaBuilder;
	readonly #reader: BodyReader;
	readonly #stack: Int32Array;
	readonly #origin: number;
	readonly #context: PatternContext;
	#elementLiteral = -1;

	constructor(
		builder: SsaBuilder,
		reader: BodyReader,
		stack: Int32Array,
		context: PatternContext,
	) {
		this.#builder = builder;
		this.#reader = reader;
		this.#stack = stack;
		this.#origin = context.origin;
		this.#context = context;
	}

	lower(height: number, position: number): number {
		const reader = this.#reader;
		const builder = this.#builder;
		const stack = this.#stack;
		switch (reader.op) {
			case HirOp.Pattern: {
				const { pc, operand } = reader;
				this.#pending.push(pc, pc + operand);
				reader.seek(pc + operand);
				break;
			}
			case HirOp.EndPattern: {
				const { pc: next } = reader;
				const input = this.#pending.pop()!;
				const head = this.#pending.pop()!;
				const value = stack[--height]!;
				reader.seek(input);
				let at = this.#origin + reader.position;
				reader.next();
				const sourceOp: number = reader.op;
				const isCatch = sourceOp === HirOp.Caught;
				const fromElement =
					sourceOp === HirOp.PatternElement || sourceOp === HirOp.PatternRest;
				const nested = isCatch || fromElement;
				const literal =
					fromElement && input + 2 === next
						? this.#elementLiteral
						: sourceOp === HirOp.Array && reader.pc + reader.operand === next - 1
							? reader.pc
							: -1;
				const text = isCatch
					? ".catch"
					: sourceOp === HirOp.LoopValue
						? ".for"
						: nested
							? undefined
							: patternText(reader, next - 1);
				reader.seek(head);
				// For literal rest, the new array is at the ellipsis but its target reads at the pattern.
				if (
					sourceOp === HirOp.PatternRest &&
					this.#active.at(-1)?.array?.kind === "literal"
				)
					at = this.#origin + reader.position;
				this.#active.push({ next, value, at, nested, text, literal });
				break;
			}
			case HirOp.PatternSource: {
				const { next, value, array } = this.#active.pop()!;
				const flow = this.#context.flow;
				if (array?.kind === "iterate")
					finishArrayIteration(
						builder,
						flow.protections!,
						array.iteration,
						flow.terminalReturn,
					);
				stack[height++] = value;
				reader.seek(next);
				break;
			}
			case HirOp.ObjectPattern:
				this.#beginObject(position);
				break;
			case HirOp.ArrayPattern:
				this.#beginArray(position, reader.operand);
				break;
			case HirOp.PatternHole: {
				const array = this.#active.at(-1)!.array!;
				array.index++;
				if (array.kind === "iterate")
					emitArrayStep(
						builder,
						this.#context.flow.protections!,
						array.iteration,
						position,
						"iteratorSkip",
					);
				break;
			}
			case HirOp.PatternKey:
			case HirOp.PatternName:
				this.#staticKey(reader.name(reader.operand), position);
				break;
			case HirOp.ComputedPatternKey: {
				const { value, object } = this.#active.at(-1)!;
				object!.key = builder.emit(Op.PropertyKey, position, value, stack[--height]);
				object!.keyAt = position;
				object!.named = false;
				object!.excluded.push(object!.key);
				break;
			}
			case HirOp.PatternElement: {
				const { value, object, array } = this.#active.at(-1)!;
				this.#elementLiteral = -1;
				stack[height++] = array
					? this.#arrayElement(array, position)
					: builder.emit(
							object!.named ? Op.GetNamed : Op.GetElement,
							object!.keyAt,
							value,
							object!.key,
						);
				break;
			}
			case HirOp.PatternRest: {
				const { value, object, array } = this.#active.at(-1)!;
				this.#elementLiteral = -1;
				stack[height++] = array
					? this.#arrayRest(array, position)
					: emitRuntime(builder, "objectRest", position, [value, ...object!.excluded]);
				break;
			}
			case HirOp.DefaultValue: {
				const array = this.#active.at(-1)?.array;
				if (array?.kind === "batch" && array.store > reader.pc) position = array.position;
				const result = builder.newVariable();
				const value = stack[height - 1]!;
				builder.write(result, value);
				const missing = builder.emit(
					Op.StrictEq,
					position,
					value,
					builder.emit(Op.Undefined, position),
				);
				const fill = builder.newBlock();
				const join = builder.newBlock();
				builder.branch(missing, fill, join, position);
				builder.seal(fill);
				builder.switchTo(fill);
				this.#defaults.push(result, join);
				break;
			}
			case HirOp.EndDefault: {
				const array = this.#active.at(-1)?.array;
				if (array?.kind === "batch" && array.store === reader.pc + 1)
					position = array.position;
				const join = this.#defaults.pop()!;
				const result = this.#defaults.pop()!;
				builder.write(result, stack[--height]!);
				builder.jump(join, position);
				builder.seal(join);
				builder.switchTo(join);
				stack[height - 1] = builder.read(result, position);
				break;
			}
		}
		return height;
	}

	storePosition(position: number): number {
		const array = this.#active.at(-1)?.array;
		if (array?.kind === "iterate" && array.restStore === this.#reader.pc)
			return array.restAt;
		return array?.kind === "batch" && array.store === this.#reader.pc
			? array.position
			: position;
	}

	#beginArray(position: number, binding: number): void {
		const pattern = this.#active.at(-1)!;
		const reader = this.#reader;
		const builder = this.#builder;
		const { flow, fixedBuiltins, nameIterated } = this.#context;
		const { pc } = reader;
		if (
			fixedBuiltins &&
			pattern.literal >= 0 &&
			builder.operation(pattern.value) === Op.Array
		) {
			reader.seek(pattern.literal);
			const entries = arrayEntries(reader, true);
			const direct = entries.every((entry) => {
				reader.seek(entry);
				return reader.op === HirOp.ArrayValue;
			});
			reader.seek(pc);
			if (direct) {
				pattern.array = {
					kind: "literal",
					position,
					index: 0,
					entries,
					values: builder.operands(pattern.value),
				};
				return;
			}
		}
		const text =
			pattern.text ??
			(binding === PatternBinding.assign ? undefined : this.#printedLiteral(pattern));
		if (text !== undefined) nameIterated(pattern.at, text);
		const batch = this.#batchShape(binding !== PatternBinding.initialize);
		if (batch !== undefined) {
			const [elisions, count] = batch;
			const tuple = builder.emit(
				Op.Destructure,
				pattern.at,
				pattern.value,
				elisions,
				count,
			);
			pattern.array = { kind: "batch", position, index: 0, tuple, store: -1 };
		} else {
			const iteration = beginArrayIteration(
				builder,
				(flow.protections ??= []),
				pattern.value,
				position,
				pattern.at,
			);
			pattern.array = {
				kind: "iterate",
				position,
				index: 0,
				iteration,
				restStore: -1,
				restAt: -1,
			};
		}
	}

	#printedLiteral(pattern: BindingPattern): string | undefined {
		if (pattern.nested) return undefined;
		const reader = this.#reader;
		const { pc } = reader;
		reader.seek(pattern.next - 1);
		// The `delete` of a chain is right before the end of that.
		if (reader.op === HirOp.EndDeleteChain) reader.seek(pattern.next - 2);
		const { op } = reader;
		const literal =
			(op >= HirOp.SmallInt && op <= HirOp.Null) ||
			op === HirOp.EndObject ||
			op === HirOp.RegExp ||
			op === HirOp.SharedRegExp ||
			op === HirOp.ReceiverRegExp;
		let text: string | undefined;
		if (
			(literal || BLIND_UNARY.has(op as HirOp) || DELETES.has(op as HirOp)) &&
			pattern.at === this.#origin + reader.position
		) {
			reader.seek(pattern.next);
			text = new ValueTexts(reader, this.#origin).at(0, undefined);
		}
		reader.seek(pc);
		return text;
	}

	#batchShape(assignment: boolean): readonly [number, number] | undefined {
		const { flow, locals } = this.#context;
		if (assignment && flow.protections?.some(({ written }) => written)) return undefined;
		const reader = this.#reader;
		const { pc, position } = reader;
		let holes = 0;
		let count = 0;
		let valid = true;
		while (reader.next() && reader.op !== HirOp.PatternSource) {
			if (reader.op === HirOp.PatternHole) {
				if (count >= 31) {
					valid = false;
					break;
				}
				holes |= 1 << count++;
				continue;
			}
			if (reader.op === HirOp.BindingTarget) reader.next();
			if (reader.op !== HirOp.PatternElement) {
				valid = false;
				break;
			}
			reader.next();
			if ((reader.op as number) === HirOp.DefaultValue) {
				const end = reader.pc + reader.operand;
				if (!this.#isBlindDefault(end)) {
					valid = false;
					break;
				}
				reader.seek(end + 1);
			}
			if ((reader.op as number) === HirOp.BindingName) reader.next();
			const store: number = reader.op;
			if (
				(store !== HirOp.InitializeBinding &&
					store !== HirOp.WriteBinding &&
					store !== HirOp.SetBinding) ||
				!locals.canBatchPattern(reader.operand, assignment, position) ||
				this.#context.isDynamic(reader.operand)
			) {
				valid = false;
				break;
			}
			if (store !== HirOp.InitializeBinding) reader.next();
			count++;
		}
		reader.seek(pc);
		return valid ? [holes, count] : undefined;
	}

	#isBlindDefault(end: number): boolean {
		const reader = this.#reader;
		const first = reader.pc + 1;
		// What is left of a `module.require` that became `require` stands behind its read.
		do reader.seek(--end);
		while (reader.op === HirOp.RequireName);
		const { op, operand } = reader;
		if (op === HirOp.Function)
			return (
				(this.#context.functions[operand]!.body[Header.flags]! & BodyFlag.arrow) !== 0
			);
		if (op === HirOp.ReadBinding)
			return operand >= 0
				? this.#context.locals.isPlainInput(operand) && !this.#context.isDynamic(operand)
				: this.#context.answers[~operand]!.kind === "global" &&
						reader.bindingName(operand) === "undefined" &&
						!this.#context.isDynamic(operand);
		if (reader.pc === first) return op >= HirOp.SmallInt && op <= HirOp.Null;
		if (
			reader.pc === first + 1 &&
			(op === HirOp.RegExp || op === HirOp.SharedRegExp || op === HirOp.ReceiverRegExp)
		)
			return true;
		if (reader.pc !== first + 1 || !BLIND_UNARY.has(op as HirOp)) return false;
		reader.seek(first);
		return (
			reader.op >= HirOp.SmallInt && reader.op <= HirOp.Null && reader.op !== HirOp.BigInt
		);
	}

	#arrayElement(array: ArrayPattern, position: number): number {
		const builder = this.#builder;
		const index = array.index++;
		if (array.kind === "iterate")
			return emitArrayStep(
				builder,
				this.#context.flow.protections!,
				array.iteration,
				position,
			);
		const reader = this.#reader;
		const { pc } = reader;
		if (array.kind === "literal") {
			const entry = array.entries[index];
			if (entry !== undefined) {
				reader.seek(entry);
				const end = entry + reader.operand;
				reader.next();
				if (reader.op === HirOp.Array && reader.pc + reader.operand === end - 1)
					this.#elementLiteral = reader.pc;
				reader.seek(pc);
			}
			return array.values[index] ?? builder.emit(Op.Undefined, position);
		}
		reader.next();
		array.store =
			reader.op === HirOp.DefaultValue ? reader.pc + reader.operand + 1 : reader.pc;
		reader.seek(pc);
		return builder.emit(Op.Element, array.position, array.tuple, index);
	}

	#arrayRest(array: ArrayPattern, position: number): number {
		const builder = this.#builder;
		if (array.kind === "iterate") {
			const reader = this.#reader;
			const { pc } = reader;
			reader.next();
			if (reader.op === HirOp.BindingName) reader.next();
			array.restStore = reader.pc;
			array.restAt = position;
			reader.seek(pc);
			return emitArrayRest(
				builder,
				this.#context.flow.protections!,
				array.iteration,
				position,
			);
		}
		if (array.kind !== "literal")
			throw new Error("a batched array pattern cannot have rest");
		const rest = array.values.slice(array.index);
		return builder.emit(Op.Array, position, 0, builder.operandList(rest), rest.length);
	}

	#beginObject(position: number): void {
		const pattern = this.#active.at(-1)!;
		const reader = this.#reader;
		const builder = this.#builder;
		const { pc } = reader;
		reader.seek(pc - 1);
		const start = this.#origin + reader.position;
		reader.seek(pc + 1);
		const key =
			reader.op === HirOp.PatternKey || reader.op === HirOp.PatternName
				? reader.name(reader.operand)
				: undefined;
		const isEmpty = reader.op === HirOp.PatternSource;
		// Reading a written key throws by itself. A computed one runs code before that, and as V8 has
		// it, only one that comes first can do so.
		const isChecked =
			!pattern.nested || isEmpty || (key === undefined && startsWithComputedKey(reader));
		reader.seek(pc);
		if (isChecked) {
			const text = (value: string | undefined) =>
				value === undefined
					? builder.emit(Op.Undefined, position)
					: emitString(builder, value, start);
			emitRuntime(builder, "requireDestructurable", position, [
				pattern.value,
				text(key),
				text(pattern.text),
			]);
		}
		pattern.object = { excluded: [], key: -1, keyAt: position, named: false };
	}

	#staticKey(key: string, position: number): void {
		const builder = this.#builder;
		const object = this.#active.at(-1)!.object!;
		const number = Number(key);
		const isIndex =
			String(number) === key &&
			Number.isInteger(number) &&
			number >= 0 &&
			number < 2 ** 32 - 1;
		const index = isIndex ? builder.number(number, position) : undefined;
		const text = emitString(builder, key, position);
		object.named = !isIndex && key.isWellFormed();
		object.key = object.named ? builder.propertyName(key) : (index ?? text);
		object.keyAt = position;
		object.excluded.push(text);
	}
}

/** Whether the operations from the current one on, the first of a pattern, make a key for it. */
function startsWithComputedKey(reader: BodyReader): boolean {
	for (;;) {
		const { op, operand } = reader;
		if (op === HirOp.ComputedPatternKey) return true;
		// The target of a rest is all else that can come before the first load.
		if (op === HirOp.PatternRest) return false;
		if (op === HirOp.Pattern) {
			reader.seek(reader.pc + operand);
			reader.seek(reader.pc + reader.operand);
		}
		reader.next();
	}
}

/** Where the pattern of an assignment starts, which has its value after it, up to `end`. */
function startOfPattern(reader: BodyReader, end: number): number {
	let at = end;
	for (const op of [HirOp.PatternSource, HirOp.Pattern]) {
		const to = at;
		do reader.seek(--at);
		while (reader.op !== op || at + reader.operand !== to);
	}
	return at;
}

/** The restricted property and call chains the runtime names when destructuring fails. */
export function patternText(reader: BodyReader, last: number): string | undefined {
	const links: Array<string> = [];
	for (let at = last; ; at--) {
		reader.seek(at);
		const { op, operand } = reader;
		// A closure argument's links can sit between the callee and its first value.
		if (op === HirOp.Link || op === HirOp.FastMethodName || op === HirOp.RequireName)
			continue;
		if (
			op === HirOp.ReadBinding ||
			op === HirOp.CalleeBinding ||
			op === HirOp.EscapedCalleeBinding ||
			op === HirOp.EvalCallee ||
			op === HirOp.This ||
			op === HirOp.DerivedThis
		) {
			links.push(op === HirOp.This ? "this" : reader.bindingName(operand));

			return links.reverse().join("");
		}
		if (op === HirOp.GetNamed || op === HirOp.PeekNamed) {
			links.push(`.${reader.name(operand)}`);
			continue;
		}
		if (
			op !== HirOp.Call &&
			op !== HirOp.CallMethod &&
			op !== HirOp.SpreadCall &&
			op !== HirOp.SpreadMethod &&
			op !== HirOp.EvalCall &&
			op !== HirOp.EvalSpreadCall
		)
			return undefined;
		links.push("(...)");
		// A method's receiver is the extra result of its property operation, below the callee.
		for (let missing = operand; missing > 0;) {
			reader.seek(--at);
			if (reader.op === HirOp.EndPattern) {
				at = startOfPattern(reader, at);
				missing--;
				continue;
			}
			const part = OPERATIONS[reader.op]!;
			missing += popsOf(part, reader.operand) - part.pushes;
		}
	}
}

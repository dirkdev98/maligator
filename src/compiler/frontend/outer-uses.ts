import { builtinOf } from "../builtins.ts";
import { isImmutableGlobal } from "../module-names.ts";
import type { ModuleTarget } from "../module-names.ts";
import type { CallerName, DynamicName } from "./eval-context.ts";
import type { OuterLocal } from "./family.ts";
import {
	BodyReader,
	FieldKind,
	Header,
	HirOp,
	OPERATIONS,
	OuterFlag,
	popsOf,
} from "./hir.ts";
import type { FunctionHir } from "./hir.ts";

/** What a name from outside a function stands for. */
export type OuterAnswer = ModuleTarget | OuterLocal | CallerName | DynamicName;

/** Whether the function of `reader` assigns an outer name, itself or in a function in it. */
export function assignsOuter(reader: BodyReader, slot: number): boolean {
	return (reader.outerFlags(slot) & (OuterFlag.assigned | OuterFlag.shared)) !== 0;
}

/**
 * Calls `use` for each outer name of `written`, the function that the current operation makes,
 * with what that name is here and whether the function assigns it.
 */
export function eachLink(
	reader: BodyReader,
	written: FunctionHir,
	use: (operand: number, isAssigned: boolean) => void,
): void {
	const { pc } = reader;
	const inner = new BodyReader(written.body, reader.table);
	const outers = inner.header(Header.outers);
	for (let slot = 0; slot < outers; slot++) {
		reader.seek(pc - outers + slot);
		use(reader.operand, assignsOuter(inner, slot));
	}
	reader.seek(pc);
}

/**
 * Goes on to the operation that takes the last value. Returns how many of the values that it
 * takes come after that one. Nearly no use of an outer name asks: only the ones of a global that
 * is a built-in function, so the operations don't say it and each question looks ahead.
 */
export function seekConsumer(reader: BodyReader): number {
	let above = 0;
	while (reader.next()) {
		const operation = OPERATIONS[reader.op]!;
		const pops = popsOf(operation, reader.operand);
		if (pops > above) return above;
		above += operation.pushes - pops;
	}
	throw new Error("nothing takes a value of the HIR");
}

/**
 * Does what `seekConsumer` does for one reader. The arguments of a call can have calls that ask
 * too, so the first question about a part that an earlier one went over answers all in there.
 */
export class Consumers {
	#from = 0;
	#end = 0;
	/** For each operation of the part: what takes its value, and how many come after that. */
	#found: Int32Array | undefined;

	seek(reader: BodyReader): number {
		const { pc } = reader;
		if (pc < this.#from || pc >= this.#end) {
			const above = seekConsumer(reader);
			this.#from = pc;
			this.#end = reader.pc;
			this.#found = undefined;
			return above;
		}
		const found = (this.#found ??= consumersIn(reader, this.#from, this.#end));
		const at = 2 * (pc - this.#from);
		reader.seek(found[at]! || pc);
		return found[at] === 0 ? seekConsumer(reader) : found[at + 1]!;
	}
}

function consumersIn(reader: BodyReader, from: number, end: number): Int32Array {
	const found = new Int32Array(2 * (end - from));
	const stack: Array<number> = [];
	for (let pc = from; pc <= end; pc++) {
		reader.seek(pc);
		const operation = OPERATIONS[reader.op]!;
		const pops = Math.min(popsOf(operation, reader.operand), stack.length);
		for (let above = 0; above < pops; above++) {
			const at = 2 * (stack.pop()! - from);
			// Of the values of one operation, the last one counts.
			if (found[at] !== 0) continue;
			found[at] = pc;
			found[at + 1] = above;
		}
		for (let pushed = 0; pushed < operation.pushes; pushed++) stack.push(pc);
	}
	return found;
}

/** How many arguments the call has whose `CalleeBinding` is the current operation. */
export function argumentCount(reader: BodyReader, consumers: Consumers): number {
	const { pc } = reader;
	const count = consumers.seek(reader);
	reader.seek(pc);
	return count;
}

/**
 * The built-in function that the program calls as a method of the object that the current
 * operation reads, from the global `owner`: `Math.max(1, 2)`. Nothing then has to read either.
 */
export function methodBuiltin(
	reader: BodyReader,
	consumers: Consumers,
	owner: string,
	spreads?: ReadonlyMap<
		number,
		{ firstSpread: number; arguments: ReadonlyArray<unknown> }
	>,
): number | undefined {
	const { pc } = reader;
	const builtin = calledMethod(reader, consumers, owner, spreads);
	reader.seek(pc);
	return builtin >= 0 ? builtin : undefined;
}

function calledMethod(
	reader: BodyReader,
	consumers: Consumers,
	owner: string,
	spreads:
		| ReadonlyMap<number, { firstSpread: number; arguments: ReadonlyArray<unknown> }>
		| undefined,
): number {
	reader.next();
	if (reader.op === HirOp.Chain) reader.next();
	const { op, operand } = reader;
	if (op !== HirOp.PeekNamed) return -1;
	const name = reader.name(operand);
	// Most methods are no built-in function with any number of arguments.
	if (builtinOf(owner, name, Infinity) < 0) return -1;
	// An optional call takes the method as a value first, to know whether there is one.
	const count = consumers.seek(reader);
	if (reader.op === HirOp.SpreadMethod) {
		const spread = spreads?.get(reader.pc);
		return spread?.firstSpread === -1
			? builtinOf(owner, name, spread.arguments.length)
			: -1;
	}
	const isCall = reader.op === HirOp.CallMethod && reader.operand === count;
	return isCall ? builtinOf(owner, name, count) : -1;
}

/** What evaluating something does before anything could create a global that isn't there. */
const Effect = {
	/** It runs no code of the program. */
	none: 0,
	/** It reads that global first, which throws. */
	throws: 1,
	/** It can run any code. */
	unknown: 2,
} as const;
const EFFECT = 3;
/** Added to the effect of a value that is primitive whatever its operands are. */
const PRIMITIVE = 4;

/**
 * Whether the value that follows can create the global that the current `BindingTarget` is for.
 * If it can't, then the assignment itself notices that nothing declares the name. That needs
 * the answers too: a read of a global can run an accessor, and one of a module's own can't.
 *
 * It walks over the operations of the value with the effect of each operand on a stack, up to
 * the first that can run anything while nothing on the stack throws before that. In code where
 * an object may have a name, `isDynamic`, each use of a name can run something. In the body of a
 * module `targets` has what its locals stand for.
 */
export function canCreateGlobal(
	reader: BodyReader,
	answers: ReadonlyArray<OuterAnswer>,
	isDynamic = false,
	targets?: ReadonlyMap<number, ModuleTarget>,
): boolean {
	const { pc, operand } = reader;
	const effect = valueEffect(reader, operand, answers, isDynamic, targets);
	reader.seek(pc);
	return effect === Effect.unknown;
}

const READS_NAME: ReadonlySet<number> = new Set([
	HirOp.ReadBinding,
	HirOp.PeekBinding,
	HirOp.ProbeBinding,
	HirOp.CalleeBinding,
]);

function valueEffect(
	reader: BodyReader,
	assigned: number,
	answers: ReadonlyArray<OuterAnswer>,
	isDynamic: boolean,
	targets: ReadonlyMap<number, ModuleTarget> | undefined,
): number {
	const stack: Array<number> = [];
	let templateCheck: Map<number, number> | undefined;
	while (reader.next()) {
		if (reader.op === HirOp.Link) continue;
		if (reader.op === HirOp.Template) {
			const end = reader.pc + reader.operand;
			const check = firstTemplateCheck(reader, end);
			if (check !== undefined) (templateCheck ??= new Map()).set(check, end);
		}
		if (reader.op === HirOp.Pattern) {
			if (!stack.some((value) => value & Effect.throws)) return Effect.unknown;
			reader.seek(reader.pc + reader.operand);
			reader.seek(reader.pc + reader.operand);
			stack.push(Effect.unknown);
			continue;
		}
		if (isDynamic && READS_NAME.has(reader.op)) return Effect.unknown;
		const operation = OPERATIONS[reader.op]!;
		const taken = stack.length - popsOf(operation, reader.operand);
		// The assignment takes its target as well.
		if (taken < 0) return stack[0]! & EFFECT;
		const local =
			reader.operand >= 0 && READS_NAME.has(reader.op)
				? targets?.get(reader.operand)
				: undefined;
		let result =
			local === undefined
				? operationEffect(
						reader,
						stack[taken] ?? Effect.none,
						stack.at(-1) ?? Effect.none,
						assigned,
						answers,
					)
				: targetEffect(local.kind);
		if (reader.op === HirOp.CallAssignment) reader.seek(reader.pc + reader.operand);
		const templateEnd = templateCheck?.get(reader.pc);
		if (templateEnd !== undefined) {
			// Converting some substitution can run code, so those after the first say nothing more.
			result = beforeCode(result) | PRIMITIVE;
			reader.seek(templateEnd);
		}
		stack.length = taken + operation.pushes - 1;
		if (result === Effect.unknown && !stack.some((value) => value & Effect.throws))
			return result;
		stack.push(result);
	}
	throw new Error("nothing assigns to a target of the HIR");
}

function firstTemplateCheck(reader: BodyReader, end: number): number | undefined {
	const at = reader.pc;
	let first: number | undefined;
	for (let pc = at + 2; pc < end;) {
		reader.seek(pc);
		const last = pc + reader.operand;
		first ??= last;
		reader.seek(last - 1);
		if (!isSyntacticallyPrimitive(reader)) {
			reader.seek(at);
			return first;
		}
		pc = last + 2;
	}
	reader.seek(at);
	return undefined;
}

function isSyntacticallyPrimitive(reader: BodyReader): boolean {
	const { op, pc } = reader;
	if (op >= HirOp.Add && op <= HirOp.Null) return true;
	if (
		op === HirOp.TemplateString ||
		op === HirOp.EndTemplate ||
		op === HirOp.DeleteBinding ||
		op === HirOp.DeleteProperty ||
		op === HirOp.EndDeleteChain ||
		op === HirOp.UpdateBinding ||
		op === HirOp.UpdateNamed ||
		op === HirOp.UpdateElement
	)
		return true;
	if (op !== HirOp.SetNamed && op !== HirOp.SetElement && op !== HirOp.WriteBinding)
		return false;
	reader.seek(pc - 1);
	if (reader.op === HirOp.BindingName) reader.seek(pc - 2);
	const prefix = reader.op === HirOp.PrefixUpdate;
	reader.seek(pc);
	return prefix;
}

/**
 * The effect of the current operation with that of its operands, of which `first` is the first
 * and `last` the last.
 */
function operationEffect(
	reader: BodyReader,
	first: number,
	last: number,
	assigned: number,
	answers: ReadonlyArray<OuterAnswer>,
): number {
	const { op, operand } = reader;
	const inOrder = (first & EFFECT) === Effect.none ? last & EFFECT : first & EFFECT;
	const arePrimitive = (first & last & PRIMITIVE) !== 0;
	switch (op) {
		case HirOp.SmallInt:
		case HirOp.Number:
		case HirOp.String:
		case HirOp.TemplateString:
		case HirOp.BigInt:
		case HirOp.Boolean:
		case HirOp.Null:
			return PRIMITIVE;
		case HirOp.ReadBinding:
		case HirOp.PeekBinding:
		case HirOp.CalleeBinding:
		case HirOp.EvalCallee:
			return readEffect(reader, assigned, answers);
		case HirOp.ProbeBinding:
			// Reading a global that isn't there throws nothing for `typeof`.
			return operand < 0 && answers[~operand]!.kind === "global"
				? Effect.unknown
				: readEffect(reader, assigned, answers);
		case HirOp.Not:
		case HirOp.TypeOf:
		case HirOp.Void:
		case HirOp.StrictEq:
		case HirOp.StrictNe:
			return inOrder | PRIMITIVE;
		case HirOp.HasProperty:
		case HirOp.InstanceOf:
			return beforeCode(inOrder) | PRIMITIVE;
		case HirOp.Comma:
			return inOrder;
		case HirOp.BindingName:
			return first;
		case HirOp.ConstructorText:
		case HirOp.Function:
		case HirOp.This:
		case HirOp.DerivedThis:
		case HirOp.NewTarget:
		case HirOp.Array:
		case HirOp.Object:
		case HirOp.Template:
		case HirOp.RegExpPattern:
		case HirOp.RegExp:
		case HirOp.RuntimeRegExp:
		case HirOp.SharedRegExp:
		case HirOp.ReceiverRegExp:
			return Effect.none;
		case HirOp.ArrayValue:
		case HirOp.ArraySpread:
		case HirOp.ArrayHoles:
		case HirOp.EndArray:
		case HirOp.ObjectField:
		case HirOp.ObjectName:
		case HirOp.EndObject:
		case HirOp.TemplateText:
		case HirOp.TemplateExpression:
		case HirOp.SpreadArgument:
		case HirOp.SpreadCallText:
		case HirOp.ArrayMethodText:
		case HirOp.FastMethodName:
			return first & EFFECT;
		case HirOp.EndArrayValue:
			return operand === 0 ? inOrder : beforeCode(inOrder);
		case HirOp.ObjectKey:
			return beforeCode(first & EFFECT);
		case HirOp.EndObjectField:
			return operand === FieldKind.spread ? beforeCode(first & EFFECT) : inOrder;
		case HirOp.EndTemplateExpression:
			return inOrder;
		case HirOp.EndTemplate:
			return (first & EFFECT) | PRIMITIVE;
		case HirOp.GetNamed:
		case HirOp.PeekNamed:
		case HirOp.GetElement:
		case HirOp.PeekElement:
		case HirOp.ElementMethod:
		case HirOp.Call:
		case HirOp.CallMethod:
		case HirOp.EvalCall:
		case HirOp.EvalSpreadCall:
		case HirOp.Construct:
		case HirOp.SpreadCall:
		case HirOp.SpreadMethod:
		case HirOp.SpreadConstruct:
			// Code runs before the key or an argument, or right after it.
			return beforeCode(first & EFFECT);
		case HirOp.CallAssignment:
		case HirOp.CallUpdate:
			return first & EFFECT;
		case HirOp.And:
		case HirOp.Or:
		case HirOp.Coalesce:
		case HirOp.Choose:
			return first & EFFECT;
		case HirOp.EndLogical:
			if (operand === 1) return Effect.unknown;
			return branchEffect(first & EFFECT, last & EFFECT);
		case HirOp.Otherwise:
		case HirOp.EndChoose:
			return branchEffect(first & EFFECT, last & EFFECT);
	}
	// Any other operator converts what isn't primitive.
	if (OPERATIONS[op]!.symbol === undefined || op === HirOp.DeleteValue)
		return Effect.unknown;
	return (arePrimitive ? inOrder : beforeCode(inOrder)) | PRIMITIVE;
}

function readEffect(
	reader: BodyReader,
	assigned: number,
	answers: ReadonlyArray<OuterAnswer>,
): number {
	const { operand } = reader;
	if (operand >= 0) return Effect.none;
	const { kind } = answers[~operand]!;
	if (kind !== "global") return targetEffect(kind);
	if (operand === assigned) return Effect.throws;
	return isImmutableGlobal(reader.bindingName(operand)) ? Effect.none : Effect.unknown;
}

/** What a read of a name can do that isn't a global. One of another module can run that. */
function targetEffect(kind: OuterAnswer["kind"]): number {
	switch (kind) {
		case "local":
		case "moduleCell":
		case "constant":
		case "family":
			return Effect.none;
		default:
			return Effect.unknown;
	}
}

function beforeCode(effect: number): number {
	return effect === Effect.throws ? effect : Effect.unknown;
}

/** The effect of something that comes after a test and only sometimes. */
function branchEffect(test: number, value: number): number {
	return test === Effect.none && value !== Effect.none ? Effect.unknown : test;
}

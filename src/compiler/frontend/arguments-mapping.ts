import {
	BodyFlag,
	BodyReader,
	Header,
	HirOp,
	LocalKind,
	OperandKind,
	OPERATIONS,
	popsOf,
} from "./hir.ts";
import type { FunctionHir } from "./hir.ts";
import { fixedName } from "./names.ts";
import type { NameTable } from "./names.ts";
import { eachLink } from "./outer-uses.ts";
import type { OuterAnswer } from "./outer-uses.ts";

const ARGUMENTS = fixedName("arguments");
const ARRAY = fixedName("Array");

/** What the code around a function says of the built-in functions that it uses. */
interface ArgumentBuiltins {
	/** Whether the program can't replace those of a prototype. */
	readonly fixed: boolean;
	/** Whether `Array` is the global one in the code around the function. */
	readonly hasArray: boolean;
}

/** One of the functions whose code can get at the parameters, with how that is nested. */
interface Reached {
	readonly body: FunctionHir["body"];
	readonly isNested: boolean;
	/** Whether `arguments` is still that of the outermost one, as in an arrow function. */
	readonly sharesArguments: boolean;
}

/** Only sloppy code with nothing but names for parameters can have those in `arguments`. */
export function hasSloppyArguments(flags: number): boolean {
	return (flags & UNMAPPED) === 0;
}

const UNMAPPED =
	BodyFlag.strict |
	BodyFlag.parameterPatterns |
	BodyFlag.parameterDefaults |
	BodyFlag.restParameter;

/**
 * Whether the parameters of a function are those that its `arguments` has too, so that a write to
 * one can be seen in the other. Functions in it can decide that, so what was lowered with the
 * answer is only good as long as this gives the same one.
 */
export function mapsParameters(
	written: FunctionHir,
	names: NameTable,
	answers: ReadonlyArray<OuterAnswer>,
	fixedBuiltins: boolean,
): boolean {
	const flags = written.body[Header.flags]!;
	if ((flags & BodyFlag.arguments) === 0 || !hasSloppyArguments(flags)) return false;
	if ((flags & (BodyFlag.containsDirectEval | BodyFlag.containsWith)) !== 0) return true;
	const reader = new BodyReader(written.body, names);
	const array = answers.findIndex((_, slot) => reader.bindingNumber(~slot) === ARRAY);
	return sharesParameters(written, names, {
		fixed: fixedBuiltins,
		hasArray: array < 0 || answers[array]!.kind === "global",
	});
}

/**
 * Whether a write to a parameter of a sloppy function can be seen in its `arguments`, or one to
 * an element of that in a parameter. If neither can, the parameters need no cells for the object
 * to point to, and it holds nothing but the incoming values.
 *
 * What has the object is told by name, so another variable of that name only makes the answer more
 * careful:
 * - The only thing read of `arguments`, or of a variable that starts out as it, is the length,
 *   which no write to a parameter changes.
 * - Otherwise no parameter is written, and it is only read by element or name. With built-ins
 *   that can change, an inherited getter can get hold of the object that way.
 * - Or it goes to `Array.prototype.slice.call`, which fixed built-ins keep the original.
 * - Or it goes to another method through `call` or `apply`. That code can write to it, but no
 *   parameter is read any more by then.
 */
function sharesParameters(
	written: FunctionHir,
	names: NameTable,
	{ fixed, hasArray }: ArgumentBuiltins,
): boolean {
	const own = new BodyReader(written.body, names);
	const count = own.header(Header.parameters);
	if (count === 0) return false;
	const isParameter = (operand: number) => operand >= 0 && operand < count;
	const aliases = new Set([ARGUMENTS]);
	const reached = reachedFrom(written);
	let isWritten = false;
	let isCaptured = false;
	let bindsArray = !hasArray;
	for (const { body, isNested, sharesArguments } of reached) {
		const reader = new BodyReader(body, names);
		for (let slot = 0; slot < reader.header(Header.locals); slot++)
			bindsArray ||= reader.tableName(reader.localName(slot)) === ARRAY;
		let isObject = false;
		let isOwnObject = false;
		let inParameters = false;
		while (reader.next()) {
			const { op, operand } = reader;
			const name = bindingOf(reader);
			if (op === HirOp.InitializeBinding && isObject) {
				// The initializer alone doesn't say how the object will be used.
				if (!isNested && isParameter(operand)) {
					if (isOwnObject) return true;
				} else aliases.add(name);
			}
			// A resource is registered before its name has it.
			const readsObject = op === HirOp.ReadBinding && name === ARGUMENTS;
			const keepsValue = op === HirOp.Using || op === HirOp.AwaitUsing;
			isOwnObject =
				(readsObject &&
					sharesArguments &&
					(operand < 0 || reader.localKind(operand) === LocalKind.arguments)) ||
				(isOwnObject && keepsValue);
			isObject = readsObject || (isObject && keepsValue);
			if (op === HirOp.BeginParameters) inParameters = true;
			else if (op === HirOp.EndParameters) inParameters = false;
			if (isNested) continue;
			if (op === HirOp.Function)
				eachLink(reader, written.functions[operand]!, (outer, isAssigned) => {
					if (!isParameter(outer)) return;
					isCaptured = true;
					isWritten ||= isAssigned;
				});
			if (name < 0 || !isParameter(operand)) continue;
			const isDeclared = op === HirOp.InitializeBinding || op === HirOp.DeclareFunction;
			isWritten ||= (isDeclared && !inParameters) || WRITES.has(op);
		}
	}
	let lastRead = -1;
	let handedOver = Infinity;
	/** The same two in the source, as the name in `let a = f.apply(b, arguments)` is before the call. */
	let lastDeclared = -1;
	let handedOverAt = Infinity;
	for (const { body, isNested, sharesArguments } of reached) {
		const reader = new BodyReader(body, names);
		/** Per value on the stack: the method that it is, by the operation that reads that. */
		const methods: Array<number> = [];
		let deferredFrom = Infinity;
		let deferredUntil = -1;
		let loops = 0;
		let patternEnd = -1;
		let lastHandedOverAt = -1;
		let isCaught = false;
		for (let slot = 0; slot < reader.header(Header.locals); slot++) {
			const name = reader.tableName(reader.localName(slot));
			if (!aliases.has(name) || (name === ARGUMENTS && !sharesArguments)) continue;
			if (isNested && slot < reader.header(Header.parameters)) return true;
			if (name !== ARGUMENTS && FUNCTIONS.has(reader.localKind(slot))) return true;
		}
		while (reader.next()) {
			const { op, operand, pc } = reader;
			if (pc >= deferredUntil) {
				deferredFrom = Infinity;
				if (op === HirOp.Class || op === HirOp.Switch || op === HirOp.Pattern) {
					deferredFrom = pc;
					deferredUntil = pc + operand;
					if (op === HirOp.Pattern) {
						reader.seek(deferredUntil);
						deferredUntil += reader.operand;
						reader.seek(pc);
					}
				}
			}
			// What a `for` starts with counts as in the loop, though its operations come first.
			if (op === HirOp.For && lastHandedOverAt > reader.position) return true;
			if (LOOPS.has(op)) loops++;
			else if (LOOP_ENDS.has(op)) loops--;
			const name = bindingOf(reader);
			if (!isNested && name >= 0 && isParameter(operand)) {
				if (op !== HirOp.InitializeBinding) lastRead = pc;
				else lastDeclared = Math.max(lastDeclared, reader.localPosition(operand));
			}
			if (op === HirOp.Pattern) patternEnd = Math.max(patternEnd, pc + operand);
			const isAlias = aliases.has(name) && (name !== ARGUMENTS || sharesArguments);
			// Of all declarations only `var c`, `let c` and the like are no use of the name, and
			// neither is a function called `arguments`.
			if (isAlias && op === HirOp.InitializeBinding && (isCaught || pc < patternEnd))
				return true;
			if (isAlias && name !== ARGUMENTS && NAMES.has(op)) return true;
			isCaught = op === HirOp.Caught;
			if (isAlias && READS.has(op)) {
				const depth = methods.length;
				switch (useOf(reader, name === ARGUMENTS)) {
					case Use.none:
						break;
					case Use.member:
						if (isWritten || !fixed) return true;
						break;
					case Use.argument: {
						if (isWritten) return true;
						const position = argumentOf(reader, pc, depth);
						const method = methods[position.method] ?? -1;
						const text = method < 0 ? "" : nameAt(reader, method);
						const isFirst = text === "call" && position.index === 0;
						const isSlice =
							isFirst && fixed && !bindsArray && isArraySlice(reader, method);
						if (!isSlice) {
							const handsOver = isFirst || (text === "apply" && position.index === 1);
							if (!handsOver || isNested || loops > 0) return true;
							// Keys, pattern sources and case tests can run before earlier operations
							// in the same class, pattern or switch.
							if (lastRead > deferredFrom) return true;
							lastHandedOverAt = Math.max(lastHandedOverAt, reader.position);
							if (position.call < handedOver) {
								handedOver = position.call;
								handedOverAt = reader.position;
							}
						}
						break;
					}
					default:
						return true;
				}
				reader.seek(pc);
			}
			const { pops, pushes } = effectOf(op, operand);
			methods.length -= Math.min(pops, methods.length);
			for (let each = 0; each < pushes; each++) methods.push(-1);
			// The method is on top of the object that it is of.
			if (op === HirOp.PeekNamed) methods[methods.length - 1] = pc;
		}
	}
	return (
		handedOver < Infinity &&
		(isCaptured || lastRead > handedOver || lastDeclared > handedOverAt)
	);
}

/** What code does with a value. */
const Use = {
	/** Nothing that can tell the object from a copy of the values. */
	none: 0,
	/** It reads a property of it, or one that it is the key of. */
	member: 1,
	/** It hands it to a function. */
	argument: 2,
	other: 3,
} as const;
type Use = (typeof Use)[keyof typeof Use];

const READS: ReadonlySet<number> = new Set([
	HirOp.ReadBinding,
	HirOp.PeekBinding,
	HirOp.ProbeBinding,
	HirOp.CalleeBinding,
	HirOp.BindingTarget,
	HirOp.WriteBinding,
	HirOp.SetBinding,
	HirOp.UpdateBinding,
]);
const WRITES: ReadonlySet<number> = new Set([
	HirOp.WriteBinding,
	HirOp.SetBinding,
	HirOp.UpdateBinding,
	HirOp.RepeatParameter,
]);
const FUNCTIONS: ReadonlySet<number> = new Set([
	LocalKind.function,
	LocalKind.blockFunction,
	LocalKind.self,
]);
/** Operations that name a function or class which is declared beside a variable of that name. */
const NAMES: ReadonlySet<number> = new Set([HirOp.DeclareFunction, HirOp.ClassName]);
const LOOPS: ReadonlySet<number> = new Set([
	HirOp.While,
	HirOp.Do,
	HirOp.For,
	HirOp.ForIn,
	HirOp.ForOf,
	HirOp.ForAwaitOf,
]);
const LOOP_ENDS: ReadonlySet<number> = new Set([
	HirOp.EndWhile,
	HirOp.EndDo,
	HirOp.EndFor,
	HirOp.EndIteration,
]);

/** The function and those in it, outermost first. */
function reachedFrom(written: FunctionHir): ReadonlyArray<Reached> {
	const reached: Array<Reached> = [
		{ body: written.body, isNested: false, sharesArguments: true },
	];
	const waiting = [{ inner: written.functions, sharesArguments: true }];
	for (const { inner, sharesArguments } of waiting)
		for (const { body, functions } of inner) {
			const isArrow = (body[Header.flags]! & BodyFlag.arrow) !== 0;
			const shares = sharesArguments && isArrow;
			reached.push({ body, isNested: true, sharesArguments: shares });
			waiting.push({ inner: functions, sharesArguments: shares });
		}
	return reached;
}

/** The number in the table of the name that the current operation is about, or -1. */
function bindingOf(reader: BodyReader): number {
	const kind = OPERATIONS[reader.op]!.operand;
	if (kind !== OperandKind.binding && kind !== OperandKind.local) return -1;
	const { operand } = reader;
	return reader.tableName(
		operand >= 0 ? reader.localName(operand) : reader.outerName(~operand),
	);
}

function effectOf(op: number, operand: number): { pops: number; pushes: number } {
	const operation = OPERATIONS[op]!;
	return { pops: popsOf(operation, operand), pushes: operation.pushes };
}

/**
 * What happens to the value of the current operation. The reader is then at the operation that
 * says so. `isObject` tells `arguments` from a variable that has it.
 */
function useOf(reader: BodyReader, isObject: boolean): Use {
	const read: number = reader.op;
	if (read !== HirOp.ReadBinding) return Use.other;
	let above = 0;
	while (reader.next()) {
		const { op, operand } = reader;
		const { pops, pushes } = effectOf(op, operand);
		if (pops <= above) {
			above += pushes - pops;
			continue;
		}
		switch (op) {
			case HirOp.Chain:
				above = 0;
				continue;
			case HirOp.Using:
			case HirOp.AwaitUsing:
				continue;
			case HirOp.InitializeBinding:
				return isObject ? Use.none : Use.other;
			case HirOp.GetNamed:
			case HirOp.GetElement: {
				const isLength = op === HirOp.GetNamed && reader.name(operand) === "length";
				return isCalledChain(reader) ? Use.other : isLength ? Use.none : Use.member;
			}
			case HirOp.CallMethod:
			case HirOp.SpreadMethod:
				return above < operand ? Use.argument : Use.other;
			default:
				return Use.other;
		}
	}
	return Use.other;
}

/** Whether the value of the current operation ends a chain that a call takes. */
function isCalledChain(reader: BodyReader): boolean {
	reader.next();
	if (reader.op !== HirOp.EndChain) return false;
	let above = 0;
	while (reader.next()) {
		const { pops, pushes } = effectOf(reader.op, reader.operand);
		if (pops > above) break;
		above += pushes - pops;
	}
	return CALLS.has(reader.op);
}

const CALLS: ReadonlySet<number> = new Set([
	HirOp.Call,
	HirOp.CallMethod,
	HirOp.SpreadCall,
	HirOp.SpreadMethod,
]);

/**
 * Which argument the value of the operation `from` is for the call that the reader is at, and
 * where on the stack its method is. The value went to `depth`.
 */
function argumentOf(
	reader: BodyReader,
	from: number,
	depth: number,
): { readonly index: number; readonly method: number; readonly call: number } {
	const call = reader.pc;
	const count = reader.operand;
	reader.seek(from);
	let above = 0;
	while (reader.next() && reader.pc < call) {
		const { pops, pushes } = effectOf(reader.op, reader.operand);
		above += pushes - pops;
	}
	const index = count - 1 - above;
	return { index, method: depth - index - 1, call };
}

/** The name that the operation at `pc` has for its operand. */
function nameAt(reader: BodyReader, pc: number): string {
	const at = reader.pc;
	reader.seek(pc);
	const text = reader.name(reader.operand);
	reader.seek(at);
	return text;
}

/** Whether the method read at `method` is of `Array.prototype.slice` or `[].slice`, as spelled. */
function isArraySlice(reader: BodyReader, method: number): boolean {
	const at = reader.pc;
	const isNamed = (pc: number, name: string) => {
		reader.seek(pc);
		return reader.op === HirOp.GetNamed && reader.name(reader.operand) === name;
	};
	const isOp = (pc: number, op: number) => {
		reader.seek(pc);
		return reader.op === op;
	};
	const isSlice =
		isNamed(method - 1, "slice") &&
		(isNamed(method - 2, "prototype")
			? isOp(method - 3, HirOp.ReadBinding) && bindingOf(reader) === ARRAY
			: isOp(method - 2, HirOp.EndArray) && isOp(method - 3, HirOp.Array));
	reader.seek(at);
	return isSlice;
}

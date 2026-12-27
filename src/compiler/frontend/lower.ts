import type { PositionName } from "../abi.ts";
import { GlobalRead, NO_SOURCE, Op } from "../ir.ts";
import type { FamilyIr } from "../ir.ts";
import {
	emitModuleNameDelete,
	emitModuleNameRead,
	emitModuleNameWrite,
	emitPlainModuleCall,
	isImmutableGlobal,
	preparePlainModuleCall,
} from "../module-names.ts";
import type { ModuleTarget, RejectName } from "../module-names.ts";
import { runtime, singleArgumentMethodCall } from "../runtime-operations.ts";
import type { RuntimeName } from "../runtime-operations.ts";
import { SsaBuilder } from "../ssa.ts";
import { ControlFlow, UNREAD } from "./control-flow.ts";
import {
	BodyFlag,
	BodyReader,
	Header,
	HirOp,
	isControlFlow,
	LocalKind,
	OPERATIONS,
} from "./hir.ts";
import type { SealedBody } from "./hir.ts";
import type { NameTable } from "./names.ts";
import {
	argumentCount,
	canCreateGlobal,
	methodBuiltin,
	seekConsumer,
} from "./outer-uses.ts";
import { valueText } from "./value-text.ts";

/** What a body doesn't say of the family it becomes, as it depends on the code around it. */
export interface Placement {
	readonly family: string;
	/** The offset in the module that the positions of the body count from. */
	readonly origin: number;
	/** Whether the program can't replace a built-in function in the object that has it. */
	readonly fixedBuiltins: boolean;
	/** Whether the module is a script, whose `var`s and functions `delete` can find. */
	readonly script: boolean;
	/** By outer slot of the body: what its name stands for. See `outerNames`. */
	readonly answers: ReadonlyArray<ModuleTarget>;
	/** Hears of each use of a name that has no lowering, whose SSA then means nothing. */
	readonly reject: RejectName;
}

/** What a body lowers to, in the shapes that the production frontend has. */
export interface LoweredBody {
	readonly ir: FamilyIr;
	/**
	 * By `PositionName`: how V8 names what the operation at each position uses, like the
	 * function of a call. The SSA has no place for it, and an error has to show it.
	 */
	readonly names: Readonly<Record<PositionKind, ReadonlyMap<number, string>>>;
	/** The parts of the source that initialize a class, which a stack trace shows as such. */
	readonly initializers: ReadonlyArray<{
		readonly start: number;
		readonly end: number;
		readonly kind: number;
	}>;
}
type PositionKind = (typeof PositionName)[keyof typeof PositionName];

const NO_NAMES: ReadonlyMap<number, string> = new Map();
const NOTHING_NAMED: LoweredBody["names"] = [NO_NAMES, NO_NAMES, NO_NAMES];
const NO_INITIALIZERS: LoweredBody["initializers"] = [];

/** Per opcode: the SSA operation of one that is nothing else. */
const DIRECT = OPERATIONS.map((operation) => operation?.ssa && Op[operation.ssa]);

/** What the stack has for a `BindingTarget` that nothing has to check at the assignment. */
const UNCHECKED = -1;

/**
 * Turns a sealed body into SSA in one walk over its operations, with the SSA value of each
 * operand on a stack. A local slot is the variable of that number in the builder.
 */
export function lowerBody(
	body: SealedBody,
	names: NameTable,
	{ family, origin, fixedBuiltins, script, answers, reject }: Placement,
): LoweredBody {
	const reader = new BodyReader(body, names);
	const outers = reader.header(Header.outers);
	if (answers.length !== outers)
		throw new Error(`${family}: ${answers.length} answers for ${outers} names`);
	const parameters = reader.header(Header.parameters);
	const strict = (reader.header(Header.flags) & BodyFlag.strict) !== 0;
	const builder = new SsaBuilder({
		name: family,
		kind: "function",
		params: parameters,
		functionName: reader.name(reader.header(Header.name)),
		functionLength: parameters,
		constructible: true,
		fixedBuiltins,
		entry: origin + reader.header(Header.entry),
	});

	/** Per lexical local: whether its declaration is still to come. */
	let dead: Uint8Array | undefined;
	const locals = reader.header(Header.locals);
	for (let slot = 0; slot < locals; slot++) {
		builder.newVariable();
		if (slot < parameters)
			builder.write(
				slot,
				builder.emit(Op.Param, origin + reader.localPosition(slot), slot),
			);
		else if (reader.localKind(slot) === LocalKind.variable)
			builder.write(slot, builder.emit(Op.Undefined, NO_SOURCE));
		else (dead ??= new Uint8Array(locals))[slot] = 1;
	}

	/** By the method that a call is about to use: the operation to use for that instead. */
	let fastCalls: Map<number, RuntimeName> | undefined;
	/**
	 * By the position of a call: the text of its function. Optimization keeps nearly every call,
	 * so putting this off until something asks would save no texts.
	 */
	let called: Map<number, string> | undefined;
	/** What to call for each `UNREAD` on the stack that is the function of a call. */
	let known: Array<number> | undefined;
	const stack = new Int32Array(reader.header(Header.stack));
	let height = 0;
	let control: ControlFlow | undefined;
	while (reader.next()) {
		const { op, operand } = reader;
		const position = origin + reader.position;
		switch (op) {
			case HirOp.SmallInt:
				stack[height++] = builder.number(operand, position);
				break;
			case HirOp.Number:
				stack[height++] = builder.number(reader.constant(operand), position);
				break;
			case HirOp.String:
				stack[height++] = emitString(builder, reader.name(operand), position);
				break;
			case HirOp.BigInt:
				stack[height++] = emitRuntime(builder, "bigintLiteral", position, [
					builder.emit(Op.String, position, builder.propertyName(reader.name(operand))),
				]);
				break;
			case HirOp.Boolean:
				stack[height++] = builder.emit(Op.Boolean, position, operand);
				break;
			case HirOp.Null:
				stack[height++] = builder.emit(Op.Null, position);
				break;
			case HirOp.Undefined:
				stack[height++] = builder.emit(Op.Undefined, position);
				break;
			case HirOp.Void:
				stack[height - 1] = builder.emit(Op.Undefined, position);
				break;
			case HirOp.DeleteValue:
				stack[height - 1] = builder.emit(Op.Boolean, position, 1);
				break;
			case HirOp.HasProperty:
			case HirOp.InstanceOf:
				height--;
				stack[height - 1] = emitRuntime(
					builder,
					op === HirOp.InstanceOf ? "instanceOf" : "hasProperty",
					position,
					[stack[height - 1]!, stack[height]!],
				);
				break;
			case HirOp.ReadBinding:
			case HirOp.ProbeBinding:
			case HirOp.CalleeBinding: {
				if (operand >= 0) {
					stack[height++] = dead?.[operand]
						? emitDeadUse(builder, reader, operand, position)
						: builder.read(operand, position);
					break;
				}
				const target = answers[~operand]!;
				const name = reader.bindingName(operand);
				const isFixedGlobal = target.kind === "global" && fixedBuiltins;
				let callee: number | null | undefined;
				if (op === HirOp.CalleeBinding)
					callee = preparePlainModuleCall(
						builder,
						target,
						name,
						position,
						// Only a built-in function asks for how many there are, further on.
						isFixedGlobal ? argumentCount(reader) : 0,
						fixedBuiltins,
						reject,
					);
				else if (op === HirOp.ReadBinding && isFixedGlobal)
					callee = methodBuiltin(reader, name);
				if (callee === undefined)
					stack[height++] = emitModuleNameRead(
						builder,
						target,
						name,
						position,
						op === HirOp.ProbeBinding ? GlobalRead.typeof : GlobalRead.strict,
						reject,
					);
				else if (callee === null) {
					stack[height++] = builder.emit(Op.Undefined, position);
					seekConsumer(reader);
				} else {
					(known ??= []).push(callee);
					stack[height++] = UNREAD;
				}
				break;
			}
			case HirOp.BindingTarget: {
				let exists = UNCHECKED;
				if (operand < 0 && strict) {
					const name = reader.bindingName(operand);
					if (
						answers[~operand]!.kind === "global" &&
						!isImmutableGlobal(name) &&
						canCreateGlobal(reader, answers)
					)
						exists = emitRuntime(builder, "hasGlobal", position, [
							builder.emit(Op.String, position, builder.propertyName(name)),
						]);
				}
				stack[height++] = exists;
				break;
			}
			case HirOp.DeleteBinding:
				stack[height - 1] =
					operand >= 0
						? builder.emit(Op.Boolean, position, 0)
						: emitModuleNameDelete(
								builder,
								answers[~operand]!,
								reader.bindingName(operand),
								origin + positionBefore(reader, 1),
								position,
								script,
							);
				break;
			case HirOp.InitializeBinding:
				if (dead !== undefined) dead[operand] = 0;
				builder.write(operand, stack[--height]!);
				break;
			case HirOp.WriteBinding:
			case HirOp.SetBinding:
			case HirOp.UpdateBinding: {
				const value = stack[height - 1]!;
				if (operand < 0) {
					const name = reader.bindingName(operand);
					if (op === HirOp.SetBinding && stack[height - 2] !== UNCHECKED)
						emitExistenceCheck(builder, stack[height - 2]!, name, position);
					emitModuleNameWrite(
						builder,
						answers[~operand]!,
						name,
						origin + assignedNamePosition(reader),
						position,
						value,
						strict,
						reject,
					);
				} else if (dead?.[operand]) emitDeadUse(builder, reader, operand, position);
				else if (reader.localKind(operand) === LocalKind.const)
					emitRuntime(builder, "assignConstant", position, []);
				else builder.write(operand, value);
				if (op !== HirOp.WriteBinding) height--;
				if (op === HirOp.SetBinding) stack[height - 1] = value;
				break;
			}
			case HirOp.BindingName:
				break;
			case HirOp.GetNamed:
				stack[height - 1] = builder.emit(
					Op.GetNamed,
					position,
					stack[height - 1],
					builder.propertyName(reader.name(operand)),
				);
				break;
			case HirOp.PeekNamed: {
				if (stack[height - 1] === UNREAD) {
					stack[height++] = UNREAD;
					break;
				}
				const name = reader.name(operand);
				const value = builder.emit(
					Op.GetNamed,
					position,
					stack[height - 1],
					builder.propertyName(name),
				);
				const fastCall = singleArgumentMethodCall(name);
				if (fastCall) (fastCalls ??= new Map()).set(value, fastCall);
				stack[height++] = value;
				break;
			}
			case HirOp.NamedTarget:
				builder.propertyName(reader.name(operand));
				break;
			case HirOp.SetNamed:
			case HirOp.UpdateNamed: {
				const value = stack[--height]!;
				const result = op === HirOp.SetNamed ? value : stack[--height]!;
				builder.emit(
					strict ? Op.SetNamed : Op.SetNamedSloppy,
					position,
					stack[height - 1],
					builder.propertyName(reader.name(operand)),
					value,
				);
				stack[height - 1] = result;
				break;
			}
			case HirOp.PeekElement: {
				const object = stack[height - 2]!;
				let key = stack[height - 1]!;
				// The key is converted once for the read and the write. A number needs none.
				if (builder.operation(key) !== Op.Number)
					key = builder.emit(Op.PropertyKey, position, object, key);
				stack[height - 1] = key;
				stack[height++] = builder.emit(Op.GetElement, position, object, key);
				break;
			}
			case HirOp.ElementMethod:
				stack[height - 1] = builder.emit(
					Op.GetElement,
					position,
					stack[height - 2],
					stack[height - 1],
				);
				break;
			case HirOp.SetElement:
			case HirOp.UpdateElement: {
				const value = stack[--height]!;
				const result = op === HirOp.SetElement ? value : stack[--height]!;
				height--;
				builder.emit(
					strict ? Op.SetElement : Op.SetElementSloppy,
					position,
					stack[height - 1],
					stack[height],
					value,
				);
				stack[height - 1] = result;
				break;
			}
			case HirOp.AssignNamed: {
				const value = stack[--height]!;
				builder.emit(
					strict ? Op.SetNamed : Op.SetNamedSloppy,
					position,
					stack[height - 2],
					builder.propertyName(reader.name(operand)),
					value,
				);
				stack[height - 1] = value;
				break;
			}
			case HirOp.AssignElement: {
				const value = stack[--height]!;
				height--;
				builder.emit(
					strict ? Op.SetElement : Op.SetElementSloppy,
					position,
					stack[height - 2],
					stack[height - 1],
					value,
				);
				stack[height - 1] = value;
				break;
			}
			case HirOp.DeleteProperty:
				height--;
				stack[height - 1] = emitRuntime(builder, "deleteProperty", position, [
					stack[height - 1]!,
					stack[height]!,
					builder.emit(Op.Boolean, position, strict ? 1 : 0),
				]);
				break;
			case HirOp.PrefixUpdate:
			case HirOp.PostfixUpdate: {
				const old = emitRuntime(builder, "toNumeric", position, [stack[--height]!]);
				if (op === HirOp.PostfixUpdate) stack[height++] = old;
				stack[height++] = emitRuntime(builder, "numericUpdate", position, [
					old,
					builder.number(operand === 1 ? 1 : -1, position),
				]);
				break;
			}
			case HirOp.Call: {
				if (stack[height - operand - 1] === UNREAD) {
					height -= operand;
					stack[height - 1] = emitPlainModuleCall(
						builder,
						known!.pop()!,
						position,
						valuesOf(stack, height, operand),
					);
					break;
				}
				called ??= new Map();
				called.set(position, valueText(reader, operand, origin, called));
				height -= operand;
				stack[height - 1] = builder.emit(
					Op.CallValue,
					position,
					stack[height - 1],
					builder.operandList(valuesOf(stack, height, operand)),
					operand,
				);
				break;
			}
			case HirOp.CallMethod: {
				if (stack[height - operand - 2] === UNREAD) {
					height -= operand + 1;
					stack[height - 1] = builder.emit(
						Op.BuiltinCall,
						position,
						known!.pop(),
						builder.operandList(valuesOf(stack, height + 1, operand)),
						operand,
					);
					break;
				}
				called ??= new Map();
				called.set(position, valueText(reader, operand, origin, called));
				height -= operand + 1;
				const receiver = stack[height - 1]!;
				const method = stack[height]!;
				const fastCall = operand === 1 ? fastCalls?.get(method) : undefined;
				if (fastCall) {
					stack[height - 1] = emitRuntime(builder, fastCall, position, [
						method,
						receiver,
						stack[height + 1]!,
					]);
					break;
				}
				// The receiver goes in front of the arguments, where the method was.
				stack[height] = receiver;
				stack[height - 1] = builder.emit(
					Op.CallMethod,
					position,
					method,
					builder.operandList(valuesOf(stack, height, operand + 1)),
					operand + 1,
				);
				break;
			}
			case HirOp.ConstructorText:
				stack[height++] = emitString(
					builder,
					valueText(reader, operand, origin, called),
					position,
				);
				break;
			case HirOp.Construct: {
				const text = stack[--height]!;
				height -= operand;
				stack[height - 1] = emitRuntime(builder, "construct", position, [
					stack[height - 1]!,
					text,
					...valuesOf(stack, height, operand),
				]);
				break;
			}
			case HirOp.Not: {
				const first = reader.pc;
				while (reader.next() && reader.op === HirOp.Not);
				const end = reader.pc;
				if (isControlFlow(reader.op)) {
					control ??= new ControlFlow(builder, reader, origin, stack);
					if (control.negate(end - first)) {
						reader.seek(end - 1);
						break;
					}
				}
				for (let pc = first; pc < end; pc++) {
					reader.seek(pc);
					stack[height - 1] = builder.emit(
						Op.Not,
						origin + reader.position,
						stack[height - 1],
					);
				}
				break;
			}
			case HirOp.Comma:
				height--;
				stack[height - 1] = stack[height]!;
				break;
			case HirOp.Drop:
				height--;
				break;
			case HirOp.Return:
				builder.emit(Op.Return, position, stack[--height]);
				break;
			case HirOp.Throw:
				builder.emit(Op.Throw, position, stack[--height]);
				break;
			default: {
				if (isControlFlow(op)) {
					control ??= new ControlFlow(builder, reader, origin, stack);
					height = control.lower(height);
					break;
				}
				const code = DIRECT[op];
				if (code === undefined) throw new Error(`HIR operation ${op} has no lowering`);
				if (OPERATIONS[op]!.pops === 1)
					stack[height - 1] = builder.emit(code, position, stack[height - 1]);
				else {
					const right = stack[--height]!;
					stack[height - 1] = builder.emit(code, position, stack[height - 1], right);
				}
			}
		}
	}
	if (!builder.terminated)
		builder.emit(Op.Return, NO_SOURCE, builder.emit(Op.Undefined, NO_SOURCE));
	return {
		ir: builder.finish(strict),
		names: called === undefined ? NOTHING_NAMED : [called, NO_NAMES, NO_NAMES],
		initializers: NO_INITIALIZERS,
	};
}

function emitRuntime(
	builder: SsaBuilder,
	name: RuntimeName,
	position: number,
	operands: ReadonlyArray<number>,
): number {
	return builder.emit(
		Op.Runtime,
		position,
		runtime(name),
		builder.operandList(operands),
		operands.length,
	);
}

/** The error for a use of a lexical local whose declaration is still to come. */
function emitDeadUse(
	builder: SsaBuilder,
	reader: BodyReader,
	slot: number,
	position: number,
): number {
	const name = builder.propertyName(reader.name(reader.localName(slot)));
	return emitRuntime(builder, "uninitialized", position, [
		builder.emit(Op.String, position, name),
	]);
}

/** Throws unless `exists`, which says whether the global `name` was there before its new value. */
function emitExistenceCheck(
	builder: SsaBuilder,
	exists: number,
	name: string,
	position: number,
): void {
	const missing = builder.newBlock();
	const join = builder.newBlock();
	builder.branch(exists, join, missing, position);
	builder.seal(missing);
	builder.switchTo(missing);
	emitRuntime(builder, "referenceError", position, [
		builder.emit(Op.String, position, builder.propertyName(`${name} is not defined`)),
	]);
	builder.jump(join, position);
	builder.seal(join);
	builder.switchTo(join);
}

/** Where the operation is that comes `count` before the current one. */
function positionBefore(reader: BodyReader, count: number): number {
	const { pc } = reader;
	reader.seek(pc - count);
	const { position } = reader;
	reader.seek(pc);
	return position;
}

/** Where the name is that the current operation assigns, in the function. */
function assignedNamePosition(reader: BodyReader): number {
	const { pc } = reader;
	reader.seek(pc - 1);
	const { op } = reader;
	reader.seek(pc);
	if (op === HirOp.BindingName) return positionBefore(reader, 1);
	// An update comes right after the operation that reads the name.
	const isUpdate = op === HirOp.PrefixUpdate || op === HirOp.PostfixUpdate;
	return isUpdate ? positionBefore(reader, 2) : reader.position;
}

function emitString(builder: SsaBuilder, text: string, position: number): number {
	if (text.isWellFormed())
		return builder.emit(Op.String, position, builder.propertyName(text));
	const hex = builder.propertyName(codeUnits(text));
	return emitRuntime(builder, "stringCodeUnits", position, [
		builder.emit(Op.String, position, hex),
	]);
}

function valuesOf(stack: Int32Array, from: number, count: number): Array<number> {
	const values: Array<number> = [];
	for (let index = from; index < from + count; index++) values.push(stack[index]!);
	return values;
}

/**
 * The code units of `text` in hexadecimal. Names reach an image as UTF-8, which has no place
 * for an unpaired surrogate.
 */
function codeUnits(text: string): string {
	let hex = "";
	for (let index = 0; index < text.length; index++)
		hex += text.charCodeAt(index).toString(16).padStart(4, "0");
	return hex;
}

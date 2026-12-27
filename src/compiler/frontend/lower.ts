import { GlobalRead, NO_SOURCE, Op } from "../ir.ts";
import type { FamilyIr } from "../ir.ts";
import type { LoweredDeclaration, LoweredFamily } from "../lowered-declaration.ts";
import {
	emitCreatedRequire,
	emitModuleNameDelete,
	emitModuleNameRead,
	emitModuleNameWrite,
	emitPlainModuleCall,
	isImmutableGlobal,
	preparePlainModuleCall,
} from "../module-names.ts";
import type { ModuleTarget, RejectName } from "../module-names.ts";
import { singleArgumentMethodCall } from "../runtime-operations.ts";
import type { RuntimeName } from "../runtime-operations.ts";
import { emitRuntime, SsaBuilder } from "../ssa.ts";
import type { PlannedFunction } from "./closure-plan.ts";
import { ControlFlow, UNREAD } from "./control-flow.ts";
import { emitString } from "./emit.ts";
import {
	BodyFlag,
	BodyReader,
	Header,
	HirOp,
	isControlFlow,
	LocalKind,
	OPERATIONS,
} from "./hir.ts";
import { Locals } from "./locals.ts";
import type { NameTable } from "./names.ts";
import {
	argumentCount,
	canCreateGlobal,
	methodBuiltin,
	seekConsumer,
} from "./outer-uses.ts";
import type { OuterAnswer } from "./outer-uses.ts";
import { tailCalls } from "./tail-calls.ts";
import type { TailCalls } from "./tail-calls.ts";
import { valueText } from "./value-text.ts";

/** What a function doesn't say of what it becomes, as it depends on the code around it. */
export interface Placement {
	/** The name of its own family, which those of the functions in it start with. */
	readonly family: string;
	/** The offset in the module that the positions of the body count from. */
	readonly origin: number;
	/** Whether the module exports it. */
	readonly exported: boolean;
	/** Whether the program can't replace a built-in function in the object that has it. */
	readonly fixedBuiltins: boolean;
	/** Whether the module is a script, whose `var`s and functions `delete` can find. */
	readonly script: boolean;
	/** By outer slot of the body: what its name stands for. See `outerNames`. */
	readonly answers: ReadonlyArray<ModuleTarget>;
	/**
	 * By the offset in the module of a call that makes a `require` function: the file that this
	 * one looks from.
	 */
	readonly createdRequires: ReadonlyMap<number, string>;
	/** Hears of each use of a name that has no lowering, whose SSA then means nothing. */
	readonly reject: RejectName;
}

/** What a function and those in it lower to: a family each, after those that it makes. */
export type LoweredFunction = Pick<LoweredDeclaration, "families" | "names">;

const NO_NAMES: ReadonlyMap<number, string> = new Map();
const NO_INITIALIZERS: LoweredFamily["initializers"] = [];
const NO_SLOTS: ReadonlyArray<number> = [];

/** Per opcode: the SSA operation of one that is nothing else. */
const DIRECT = OPERATIONS.map((operation) => operation?.ssa && Op[operation.ssa]);

/** What the stack has for a `BindingTarget` that nothing has to check at the assignment. */
const UNCHECKED = -1;
/** Stands for a local or a position where there is none. */
const NONE = -1;

/**
 * Turns a function into SSA, with those in it. Code that makes a function waits until that is
 * lowered, as what it takes from the code around it decides what comes next. They wait without
 * calls inside calls, so functions can nest as deep as the parser lets them.
 */
export function lowerFunction(
	root: PlannedFunction,
	names: NameTable,
	placement: Placement,
): LoweredFunction {
	const { family, origin, exported, answers } = placement;
	const outers = root.body[Header.outers]!;
	if (answers.length !== outers)
		throw new Error(`${family}: ${answers.length} answers for ${outers} names`);
	const declaration: Declaration = { names, placement, called: undefined };
	const families = new Map<string, LoweredFamily>();
	let current = new FunctionLowering(declaration, root, { family, origin, answers });
	for (;;) {
		const made = current.run();
		if (made !== undefined) {
			current = made;
			continue;
		}
		const { around } = current;
		families.set(current.family, {
			ir: current.finish(),
			owner: around?.family ?? null,
			exported: around === undefined && exported,
			initializers: NO_INITIALIZERS,
		});
		if (around === undefined) break;
		around.close(current);
		current = around;
	}
	return { families, names: [declaration.called ?? NO_NAMES, NO_NAMES, NO_NAMES] };
}

/** What a function has in common with those in it. */
interface Declaration {
	readonly names: NameTable;
	readonly placement: Placement;
	/**
	 * By the position of a call: the text of its function. Optimization keeps nearly every call,
	 * so putting this off until something asks would save no texts.
	 */
	called: Map<number, string> | undefined;
}

/** What the code that makes a function says of it. */
interface Making {
	readonly family: string;
	readonly origin: number;
	readonly answers: ReadonlyArray<OuterAnswer>;
	/** The name that it gets from what it is assigned to, if it has none itself. */
	readonly name?: string;
	/** The slot of the `const` around it that always is this function. */
	readonly constant?: number;
	readonly around?: FunctionLowering;
}

/** What a function that ends with calls of itself has for those. */
interface Loop {
	readonly tails: TailCalls;
	/** The block that each round starts with. */
	readonly header: number;
	/** The variables that the parameters of the next round go to. */
	readonly parameters: ReadonlyArray<number>;
}

/**
 * Lowers one function in one walk over its operations, with the SSA value of each operand on a
 * stack. The walk stops at each function that the code makes, and goes on once `close` has that.
 */
class FunctionLowering {
	readonly family: string;
	readonly around: FunctionLowering | undefined;
	readonly #declaration: Declaration;
	readonly #written: PlannedFunction;
	readonly #reader: BodyReader;
	readonly #builder: SsaBuilder;
	readonly #locals: Locals;
	/** The offset in the module that the positions of the body count from. */
	readonly #origin: number;
	readonly #answers: ReadonlyArray<OuterAnswer>;
	readonly #strict: boolean;
	readonly #stack: Int32Array;
	#height = 0;
	#control: ControlFlow | undefined;
	/** By the method that a call is about to use: the operation to use for that instead. */
	#fastCalls: Map<number, RuntimeName> | undefined;
	/** What to call for each `UNREAD` on the stack that is the function of a call. */
	#known: Array<number> | undefined;
	/** How many steps of the plan are done. */
	#steps = 0;
	/** The functions of declarations that a step makes, and how many of them are there. */
	#batch: ReadonlyArray<number> | undefined;
	#batched = 0;
	/** The local that functions wait for until its declaration gives it the last one. */
	#tied = NONE;
	/** What a function that calls itself last goes back to, instead of calling itself. */
	#loop: Loop | undefined;
	/** The families of the functions that it has made, and how many of those have no name. */
	#families: Set<string> | undefined;
	#anonymous = 0;

	constructor(
		declaration: Declaration,
		written: PlannedFunction,
		{ family, origin, answers, name = "", constant = NONE, around }: Making,
	) {
		const reader = new BodyReader(written.body, declaration.names);
		const flags = reader.header(Header.flags);
		const parameters = reader.header(Header.parameters);
		const builder = new SsaBuilder({
			name: family,
			kind: around === undefined ? "function" : "closure",
			params: parameters,
			functionName: reader.name(reader.header(Header.name)) || name,
			functionLength: parameters,
			constructible: (flags & BodyFlag.arrow) === 0,
			fixedBuiltins: declaration.placement.fixedBuiltins,
			entry: origin + reader.header(Header.entry),
		});
		this.family = family;
		this.around = around;
		this.#declaration = declaration;
		this.#written = written;
		this.#reader = reader;
		this.#builder = builder;
		this.#locals = new Locals(
			builder,
			reader,
			around === undefined ? undefined : around.#builder,
		);
		this.#origin = origin;
		this.#answers = answers;
		this.#strict = (flags & BodyFlag.strict) !== 0;
		this.#stack = new Int32Array(reader.header(Header.stack));
		this.#start(constant);
	}

	/** Gives the locals their values that have one before any code of the body runs. */
	#start(constant: number): void {
		const reader = this.#reader;
		const builder = this.#builder;
		const locals = this.#locals;
		const { variables: cells } = this.#written.plan;
		const parameters = reader.header(Header.parameters);
		/** Makes the context right before the first of the locals that have a cell in it. */
		const declare = (slot: number) => {
			if (cells[0]?.slot === slot && !locals.hasCell(slot)) locals.enter(cells);
		};
		const last = reader.header(Header.locals) - 1;
		if (last >= 0 && reader.localKind(last) === LocalKind.self)
			locals.initialize(last, builder.emit(Op.Invocation, this.#origin, 1));
		const loop = this.#startLoop(constant);
		const values: Array<number> = [];
		for (let slot = 0; slot < parameters; slot++) {
			declare(this.#parameterSlot(slot));
			const position = this.#origin + reader.localPosition(slot);
			values.push(
				loop === undefined
					? builder.emit(Op.Param, position, slot)
					: builder.read(loop.parameters[slot]!, position),
			);
		}
		for (let slot = 0; slot < parameters; slot++)
			locals.initialize(this.#parameterSlot(slot), values[slot]!);
		for (const slot of hoisted(reader)) {
			const value = builder.emit(Op.Undefined, NO_SOURCE);
			declare(slot);
			locals.initialize(slot, value);
		}
	}

	/**
	 * Has the calls of itself that a function ends with, if any, go on from here with other
	 * parameters. Strict code can do so any number of times. A function has its own name or that of
	 * the `constant` around it, and everything else can call it by a name that changes.
	 */
	#startLoop(constant: number): Loop | undefined {
		const reader = this.#reader;
		const builder = this.#builder;
		const answers = this.#answers;
		const { around } = this;
		const last = reader.header(Header.locals) - 1;
		const hasOwnName = last >= 0 && reader.localKind(last) === LocalKind.self;
		if (!this.#strict || (!hasOwnName && constant === NONE)) return undefined;
		const spellings = [
			hasOwnName ? reader.bindingName(last) : undefined,
			constant === NONE ? undefined : around!.#reader.bindingName(constant),
		];
		const tails = tailCalls(this.#written, this.#declaration.names, {
			isSpelled: (operand) => spellings.includes(reader.bindingName(operand)),
			isSelf: (operand) => {
				if (operand >= 0) return reader.localKind(operand) === LocalKind.self;
				const answer = answers[~operand]!;
				return (
					answer.kind === "local" &&
					answer.locals === around!.#locals &&
					answer.slot === constant
				);
			},
		});
		if (tails === undefined) return undefined;
		const parameters: Array<number> = [];
		for (let slot = 0; slot < reader.header(Header.parameters); slot++) {
			const position = this.#origin + reader.localPosition(slot);
			const variable = builder.newVariable();
			builder.write(variable, builder.emit(Op.Param, position, slot));
			parameters.push(variable);
		}
		const header = builder.enterLoop(this.#origin);
		this.#loop = { tails, header, parameters };
		return this.#loop;
	}

	/** The local of a parameter: that of the last one with the same name, in sloppy code. */
	#parameterSlot(slot: number): number {
		const reader = this.#reader;
		if (this.#strict) return slot;
		let last = reader.header(Header.parameters) - 1;
		while (reader.localName(last) !== reader.localName(slot)) last--;
		return last;
	}

	/**
	 * Goes on up to the end, or until a function has to be there. Returns that one, which `close`
	 * needs before this can go on again.
	 */
	run(): FunctionLowering | undefined {
		const reader = this.#reader;
		const builder = this.#builder;
		const locals = this.#locals;
		const origin = this.#origin;
		const answers = this.#answers;
		const strict = this.#strict;
		const stack = this.#stack;
		const tails = this.#loop?.tails;
		const { fixedBuiltins, script, reject } = this.#declaration.placement;
		if (this.#batch !== undefined) {
			const next = this.#nextOfBatch(this.#batch);
			if (next !== undefined) return next;
		}
		const { steps } = this.#written.plan;
		let nextStep = steps[this.#steps]?.at ?? Infinity;
		let height = this.#height;
		while (reader.next()) {
			const { op, operand } = reader;
			if (reader.position >= nextStep) {
				// The operation has its turn after the step.
				reader.seek(reader.pc - 1);
				const next = this.#step();
				if (next !== undefined) {
					this.#height = height;
					return next;
				}
				nextStep = steps[this.#steps]?.at ?? Infinity;
				continue;
			}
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
					if (tails?.has(reader.pc)) {
						stack[height++] = UNREAD;
						break;
					}
					if (operand >= 0) {
						stack[height++] = locals.read(locals, operand, position);
						break;
					}
					const target = answers[~operand]!;
					if (target.kind === "local") {
						stack[height++] = locals.read(target.locals, target.slot, position);
						break;
					}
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
						(this.#known ??= []).push(callee);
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
				case HirOp.DeleteBinding: {
					const target = operand < 0 ? answers[~operand]! : undefined;
					stack[height - 1] =
						target === undefined || target.kind === "local"
							? builder.emit(Op.Boolean, position, 0)
							: emitModuleNameDelete(
									builder,
									target,
									reader.bindingName(operand),
									origin + positionBefore(reader, 1),
									position,
									script,
								);
					break;
				}
				case HirOp.InitializeBinding: {
					const value = stack[--height]!;
					if (reader.localKind(operand) === LocalKind.variable)
						locals.assign(locals, operand, value, position, strict);
					else locals.initialize(operand, value);
					if (this.#tied === operand) {
						locals.settle(operand);
						this.#tied = NONE;
					}
					break;
				}
				case HirOp.WriteBinding:
				case HirOp.SetBinding:
				case HirOp.UpdateBinding: {
					const value = stack[height - 1]!;
					const target = operand < 0 ? answers[~operand]! : undefined;
					if (target === undefined)
						locals.assign(locals, operand, value, position, strict);
					else if (target.kind === "local")
						locals.assign(target.locals, target.slot, value, position, strict);
					else {
						const name = reader.bindingName(operand);
						if (op === HirOp.SetBinding && stack[height - 2] !== UNCHECKED)
							emitExistenceCheck(builder, stack[height - 2]!, name, position);
						emitModuleNameWrite(
							builder,
							target,
							name,
							origin + assignedNamePosition(reader),
							position,
							value,
							strict,
							reject,
						);
					}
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
					if (fastCall) (this.#fastCalls ??= new Map()).set(value, fastCall);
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
				case HirOp.Call:
				case HirOp.CallMethod: {
					const isMethod = op === HirOp.CallMethod;
					height -= isMethod ? operand + 1 : operand;
					if (tails?.has(reader.pc)) {
						this.#callItself(position, height, operand);
						break;
					}
					const callee = height - 1;
					stack[callee] = this.#requiring(
						stack[callee] === UNREAD
							? this.#knownCall(isMethod, position, height, operand)
							: this.#call(isMethod, position, height, operand),
						position,
					);
					break;
				}
				case HirOp.Link:
					break;
				case HirOp.Function: {
					const { pc } = reader;
					reader.next();
					// The plan says when that of a declaration is made, if it ever is.
					if (reader.op === HirOp.DeclareFunction) break;
					const tied = reader.op === HirOp.InitializeBinding ? reader.operand : NONE;
					if (tied !== NONE && locals.tie(tied)) this.#tied = tied;
					const name = assignsFunction(reader.op)
						? reader.bindingName(reader.operand)
						: undefined;
					const constant =
						tied !== NONE && reader.localKind(tied) === LocalKind.const ? tied : NONE;
					reader.seek(pc);
					this.#height = height;
					return this.#make(pc, name, constant);
				}
				case HirOp.ConstructorText:
					stack[height++] = emitString(builder, this.#textOf(operand), position);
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
						if (this.#controlFlow.negate(end - first)) {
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
					height--;
					if (!tails?.has(reader.pc - 1))
						builder.emit(Op.Return, position, stack[height]);
					break;
				case HirOp.Throw:
					builder.emit(Op.Throw, position, stack[--height]);
					break;
				default: {
					if (isControlFlow(op)) {
						height = this.#controlFlow.lower(height);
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
		return undefined;
	}

	/** Ends the function, after its last operation, and returns its family. */
	finish(): FamilyIr {
		const builder = this.#builder;
		if (this.#steps !== this.#written.plan.steps.length)
			throw new Error(`${this.family}: nothing comes after a step of its plan`);
		if (!builder.terminated)
			builder.emit(Op.Return, NO_SOURCE, builder.emit(Op.Undefined, NO_SOURCE));
		return builder.finish(this.#strict);
	}

	/** Takes a function that `run` asked for, once that is lowered. */
	close(made: FunctionLowering): void {
		const value = this.#locals.close(made.#locals, made.#origin);
		if (this.#batch === undefined) {
			this.#stack[this.#height++] = value;
			return;
		}
		const slot = this.#declaredBy(this.#batch[this.#batched++]!);
		this.#locals.declareFunction(slot, value, this.#strict);
	}

	/** Does the next step of the plan. Returns the first function that has to be there for it. */
	#step(): FunctionLowering | undefined {
		const { cells, functions } = this.#written.plan.steps[this.#steps++]!;
		if (cells.length > 0) this.#locals.enter(cells);
		for (const pc of functions) this.#locals.tie(this.#declaredBy(pc));
		this.#batch = functions;
		this.#batched = 0;
		return this.#nextOfBatch(functions);
	}

	/** The next function that a step needs. Without another one the step is done. */
	#nextOfBatch(functions: ReadonlyArray<number>): FunctionLowering | undefined {
		const next = functions[this.#batched];
		if (next !== undefined) return this.#make(next);
		for (const pc of functions) this.#locals.settle(this.#declaredBy(pc));
		this.#batch = undefined;
		return undefined;
	}

	/** The local of the declaration whose `Function` is the operation at `pc`. */
	#declaredBy(pc: number): number {
		const reader = this.#reader;
		const at = reader.pc;
		reader.seek(pc + 1);
		const slot = reader.operand;
		reader.seek(at);
		return slot;
	}

	/**
	 * Starts with the function of the operation at `pc`, which can get its `name` from here, or
	 * all of what the `constant` in that slot ever is.
	 */
	#make(pc: number, name = "", constant = NONE): FunctionLowering {
		const reader = this.#reader;
		const at = reader.pc;
		reader.seek(pc);
		const written = this.#written.functions[reader.operand]!;
		const origin = this.#origin + reader.position;
		const answers: Array<OuterAnswer> = [];
		// Its links are right before it.
		reader.seek(pc - written.body[Header.outers]!);
		for (; reader.pc < pc; reader.next()) {
			const { operand } = reader;
			answers.push(operand >= 0 ? this.#locals.share(operand) : this.#answers[~operand]!);
		}
		reader.seek(at);
		const family = this.#familyOf(written, name);
		return new FunctionLowering(this.#declaration, written, {
			family,
			origin,
			answers,
			name,
			constant,
			around: this,
		});
	}

	/** A new family for a function in this one. */
	#familyOf({ body }: PlannedFunction, name: string): string {
		const reader = new BodyReader(body, this.#declaration.names);
		const isArrow = (reader.header(Header.flags) & BodyFlag.arrow) !== 0;
		const label =
			reader.name(reader.header(Header.name)) ||
			name ||
			`<${isArrow ? "arrow" : "function"} ${++this.#anonymous}>`;
		const families = (this.#families ??= new Set());
		const first = `${this.family}/${label}`;
		let family = first;
		for (let number = 2; families.has(family); number++) family = `${first}#${number}`;
		families.add(family);
		return family;
	}

	get #controlFlow(): ControlFlow {
		return (this.#control ??= new ControlFlow(
			this.#builder,
			this.#reader,
			this.#locals,
			this.#origin,
			this.#stack,
			this.#loop?.tails,
		));
	}

	/** How V8 names the value below the last `depth` ones. */
	#textOf(depth: number): string {
		return valueText(this.#reader, depth, this.#origin, this.#declaration.called);
	}

	/** Calls a function that nothing had to read, with `count` arguments from `height` on. */
	#knownCall(isMethod: boolean, position: number, height: number, count: number): number {
		const builder = this.#builder;
		const target = this.#known!.pop()!;
		if (!isMethod)
			return emitPlainModuleCall(
				builder,
				target,
				position,
				valuesOf(this.#stack, height, count),
			);
		return builder.emit(
			Op.BuiltinCall,
			position,
			target,
			builder.operandList(valuesOf(this.#stack, height + 1, count)),
			count,
		);
	}

	/** Calls the function below `count` arguments, or the method above its receiver. */
	#call(isMethod: boolean, position: number, height: number, count: number): number {
		const builder = this.#builder;
		const stack = this.#stack;
		const { called = new Map<number, string>() } = this.#declaration;
		this.#declaration.called = called;
		called.set(position, this.#textOf(count));
		if (!isMethod)
			return builder.emit(
				Op.CallValue,
				position,
				stack[height - 1],
				builder.operandList(valuesOf(stack, height, count)),
				count,
			);
		const receiver = stack[height - 1]!;
		const method = stack[height]!;
		const fastCall = count === 1 ? this.#fastCalls?.get(method) : undefined;
		if (fastCall)
			return emitRuntime(builder, fastCall, position, [
				method,
				receiver,
				stack[height + 1]!,
			]);
		// The receiver goes in front of the arguments, where the method was.
		stack[height] = receiver;
		return builder.emit(
			Op.CallMethod,
			position,
			method,
			builder.operandList(valuesOf(stack, height, count + 1)),
			count + 1,
		);
	}

	/** Goes back to the start with `count` arguments from `height` on for the parameters. */
	#callItself(position: number, height: number, count: number): void {
		const builder = this.#builder;
		const { header, parameters } = this.#loop!;
		for (const [index, variable] of parameters.entries())
			builder.write(
				variable,
				index < count
					? this.#stack[height + index]!
					: builder.emit(Op.Undefined, position),
			);
		builder.jump(header, position);
	}

	/** Has the result of a call look for files from the right place, if it is a `require`. */
	#requiring(value: number, position: number): number {
		const base = this.#declaration.placement.createdRequires.get(position);
		return base === undefined
			? value
			: emitCreatedRequire(this.#builder, position, value, base);
	}
}

/** Whether an operation that takes a function gives it its name, if it has none. */
function assignsFunction(op: number): boolean {
	return (
		op === HirOp.InitializeBinding || op === HirOp.WriteBinding || op === HirOp.SetBinding
	);
}

/** The locals besides parameters that have a value from the start: `var`s and then functions. */
function hoisted(reader: BodyReader): ReadonlyArray<number> {
	if (reader.header(Header.parameters) === reader.header(Header.locals)) return NO_SLOTS;
	const variables: Array<number> = [];
	const functions: Array<number> = [];
	for (
		let slot = reader.header(Header.parameters);
		slot < reader.header(Header.locals);
		slot++
	) {
		const kind = reader.localKind(slot);
		if (kind === LocalKind.variable) variables.push(slot);
		else if (kind === LocalKind.function && reader.localScope(slot) === 0)
			functions.push(slot);
	}
	// A function that turned out to be a `var` too has a slot from before that one.
	variables.sort(
		(left, right) => reader.localPosition(left) - reader.localPosition(right),
	);
	return [...variables, ...functions];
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

function valuesOf(stack: Int32Array, from: number, count: number): Array<number> {
	const values: Array<number> = [];
	for (let index = from; index < from + count; index++) values.push(stack[index]!);
	return values;
}

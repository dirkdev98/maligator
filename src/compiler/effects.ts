import { BUILTINS, builtinMayThrow, builtinOperandUse } from "./builtins.ts";
import {
	definesValue,
	isBinary,
	isComparison,
	isGuardedCall,
	keepsBigInt,
	LAST_OP,
	mayThrow,
	namesPrivateField,
	Op,
	STRING_VIEW,
	successors,
} from "./ir.ts";
import type { FamilyIr, Graph } from "./ir.ts";
import {
	Effect,
	HELPER_ROWS,
	Operand,
	primitiveRuntimeEffects,
	runtime,
	runtimeEffects,
	runtimeMayThrow,
	UNKNOWN,
} from "./runtime-operations.ts";
import type { HelperRole } from "./runtime-operations.ts";
import { ANY, PRIMITIVE, Type } from "./value-types.ts";
import { readsKeptString } from "./views.ts";

/** The effects a program can observe. Without them an unread operation need not run. */
export const OBSERVABLE = Effect.throws | Effect.writes | Effect.reenters;

const NONE = 0;
/** Next to the effects of an operation: a conversion of its operands, which `effectsOf` looks at. */
const CONVERTS = 0x80;

/** Next to them: equal operands always give an equal value. `isPure` says what that allows. */
const PURE = 0x100;
const EFFECT_MASK = UNKNOWN | CONVERTS;

/**
 * Per operation, whatever its operands are: its effects with the bits above, and the
 * types of its value. The list is closed, so an operation added later may do anything and give
 * anything. The rows of `Op.Runtime` and `Op.BuiltinCall` tell theirs apart.
 */
const OPERATIONS = (() => {
	const effects = new Uint16Array(LAST_OP + 1).fill(UNKNOWN);
	const kinds = new Uint8Array(LAST_OP + 1).fill(ANY);
	for (const op of [
		Op.Param,
		Op.Phi,
		Op.Number,
		Op.Undefined,
		Op.Boolean,
		Op.Null,
		Op.This,
		Op.Invocation,
		Op.OwnCaptures,
		// Strict equality, `!` and the tests below convert nothing.
		Op.StrictEq,
		Op.StrictNe,
		Op.Not,
		Op.IsEmpty,
		Op.IsNullish,
		Op.TypeofIs,
		Op.Int32Of,
		Op.GuessNumber,
		Op.GuessString,
		// Strings are immutable, so a unit is no state.
		Op.CodeUnit,
		Op.OnlyUnit,
		Op.UnitEq,
		Op.UnitNe,
		// The code of a function is no state either.
		Op.IsCallee,
		Op.IsBuiltin,
		Op.Resuming,
		// The loop moves it on, but that only decides when it polls.
		Op.NextPoll,
		// An object stays where it is.
		Op.Cell,
	])
		effects[op] = NONE;
	for (const op of [
		Op.CaptureRead,
		Op.ClosureRead,
		Op.Element,
		Op.Restore,
		Op.ResumeMode,
		// Where an array has its elements, and how many, is state that a call or a store changes.
		Op.IsView,
		Op.IsCursor,
		Op.ViewBase,
		Op.ViewLength,
		// What a site remembers changes with the reads that miss, and where an object has its
		// fields with a store that adds one.
		Op.SiteShape,
		Op.FieldSlot,
		Op.Fields,
		Op.SiteMethod,
		Op.SiteGetter,
		Op.SiteKept,
		// What may change the method that an object inherits takes it from these.
		Op.MethodHeld,
		Op.HeldMethod,
		Op.MethodHome,
		Op.Layout,
		Op.ProvenRead,
	])
		effects[op] = Effect.reads;
	// It counts, so each goes with the access behind it.
	effects[Op.SiteTurn] = Effect.reads | Effect.writes;
	for (const [op, role] of [
		[Op.String, "string"],
		[Op.TypeOf, "typeof"],
		[Op.FunctionValue, "functionValue"],
		[Op.Captures, "captures"],
		[Op.Closure, "closure"],
		[Op.Array, "array"],
		[Op.Object, "object"],
		[Op.Rest, "array"],
		[Op.Neg, "negate"],
		[Op.BitNot, "unary"],
		[Op.ToNumber, "toNumber"],
		[Op.ToString, "toString"],
		[Op.CaptureStore, "captureStore"],
		[Op.ModuleRead, "moduleRead"],
		[Op.GetNamed, "getNamed"],
		[Op.GetElement, "getElement"],
		[Op.SetGlobal, "setGlobal"],
		[Op.SetNamed, "setNamed"],
		[Op.SetNamedSloppy, "setNamedSloppy"],
		[Op.SetElement, "setElement"],
		[Op.SetElementSloppy, "setElementSloppy"],
	] as const satisfies ReadonlyArray<readonly [number, HelperRole]>) {
		const row = HELPER_ROWS.get(role)!;
		// Lowering ends a protected block by `mayThrow`, and the backends test for an
		// exception by the row.
		if ((row.exception !== "never") !== mayThrow(op))
			throw new Error(`the row of ${role} and its operation disagree about exceptions`);
		effects[op] = row.effects;
		// A vector of captures is no value of the language.
		if (typeof row.returns === "number" && definesValue(op) && op !== Op.Captures)
			kinds[op] = row.returns;
	}
	// An access that finds no element at the base does what the plain one does.
	effects[Op.ViewRead] = effects[Op.GetElement]!;
	effects[Op.ViewWrite] = effects[Op.SetElement]!;
	effects[Op.TryCopyBytes] = Effect.reads | Effect.writes;
	effects[Op.LengthRead] = effects[Op.AccessorRead] = effects[Op.GetNamed]!;
	effects[Op.FieldRead] = effects[Op.KeptRead] = effects[Op.GetNamed]!;
	effects[Op.MethodRead] = effects[Op.GetNamed]!;
	effects[Op.FieldWrite] = effects[Op.SetNamed]!;
	// Assigning an uninitialized binding throws a new ReferenceError.
	effects[Op.ModuleAssign] =
		Effect.reads | Effect.throws | Effect.writes | Effect.collects;
	effects[Op.ModuleInitialize] = Effect.writes;
	// Taking the exception ends it, even where nothing reads the value.
	effects[Op.Exception] = Effect.reads | Effect.writes;
	// Other jobs ran since the suspension, but taking up its state allocates nothing.
	effects[Op.Resume] = Effect.reads | Effect.writes | Effect.reenters;
	effects[Op.Resumed] = Effect.reads | Effect.throws;
	// A block always runs its end. `Return` and `Suspend` call the runtime for theirs.
	for (const op of [Op.Jump, Op.Branch, Op.Check, Op.Throw]) effects[op] = OBSERVABLE;
	const binary = HELPER_ROWS.get("binary")!;
	for (let op = Op.Add; op <= Op.Ne; op++) effects[op] = binary.effects | CONVERTS;
	effects[Op.CountsBelow] = binary.effects;
	for (const op of [Op.Neg, Op.BitNot, Op.ToNumber, Op.ToString])
		effects[op] = effects[op]! | CONVERTS;
	for (let op = Op.Add; op <= Op.StrictNe; op++) effects[op] = effects[op]! | PURE;
	for (const op of [
		Op.Neg,
		Op.BitNot,
		Op.ToNumber,
		Op.ToString,
		Op.Not,
		Op.TypeOf,
		Op.IsEmpty,
		Op.IsNullish,
		Op.TypeofIs,
		// Strings are immutable, so a unit stays valid for its object and key.
		Op.CodeUnit,
		Op.OnlyUnit,
	])
		effects[op] = effects[op]! | PURE;

	for (const [given, ops] of [
		[
			0,
			[
				Op.Phi,
				Op.Runtime,
				Op.Neg,
				Op.BitNot,
				Op.ToNumber,
				Op.Add,
				Op.Sub,
				Op.Mul,
				Op.Div,
				Op.Mod,
				Op.Pow,
				Op.BitAnd,
				Op.BitOr,
				Op.BitXor,
				Op.ShiftLeft,
				Op.ShiftRight,
				Op.ConstantRead,
				Op.MathCall,
				Op.BuiltinCall,
				Op.Call,
				Op.Param,
				Op.Element,
				Op.GuardedCallValue,
				Op.GuardedCallMethod,
				Op.GetNamed,
				Op.GetElement,
				Op.CallMethod,
				Op.ModuleRead,
				Op.CaptureRead,
				Op.ClosureRead,
				Op.ViewRead,
				Op.LengthRead,
				Op.AccessorRead,
				Op.AccessorCall,
				Op.FieldRead,
				Op.KeptRead,
				Op.MethodRead,
				Op.GuessNumber,
				Op.GuessString,
				Op.ProvenRead,
			],
		],
		[Type.object | Type.undefined, [Op.SiteMethod, Op.SiteGetter]],
		[
			Type.number,
			[
				Op.Number,
				Op.Resume,
				Op.ResumeMode,
				Op.CodeUnit,
				Op.OnlyUnit,
				Op.Int32Of,
				Op.ShiftRightUnsigned,
				Op.ViewLength,
				Op.FieldSlot,
				Op.NextPoll,
			],
		],
		[
			Type.boolean,
			[
				Op.Boolean,
				Op.Not,
				Op.Resuming,
				Op.IsEmpty,
				Op.IsNullish,
				Op.Lt,
				Op.Le,
				Op.Gt,
				Op.Ge,
				Op.Eq,
				Op.Ne,
				Op.StrictEq,
				Op.StrictNe,
				Op.UnitEq,
				Op.UnitNe,
				Op.IsCallee,
				Op.IsBuiltin,
				Op.TypeofIs,
				Op.IsView,
				Op.IsCursor,
				Op.CountsBelow,
				Op.TryCopyBytes,
				Op.SiteKept,
			],
		],
		[Type.undefined, [Op.Undefined, Op.ModuleInitialize, Op.ModuleAssign]],
		[Type.null, [Op.Null]],
	] as const)
		for (const op of ops) kinds[op] = given;

	return { effects, kinds };
})();

/**
 * The kinds an operation always gives, which settles most values with one read, or 0
 * when the answer depends on what it reads or names.
 */
export function opcodeResultKinds(op: number): number {
	return OPERATIONS.kinds[op] ?? ANY;
}

/**
 * `mayThrow` for one operation: whether its code may leave an exception pending, also
 * for lack of memory. A runtime operation and a builtin answer by their own row, which
 * `argument` names.
 */
export function opcodeMayThrow(op: number, argument?: number): boolean {
	if (argument !== undefined && op === Op.Runtime) return runtimeMayThrow(argument);
	if (argument !== undefined && op === Op.BuiltinCall) return builtinMayThrow(argument);
	return mayThrow(op);
}

/** What the code of operation `index` may do, whatever its operands are. */
function codeEffects(ir: Pick<FamilyIr, "op" | "a">, index: number): number {
	const op = ir.op[index]!;
	if (op === Op.Runtime) return runtimeEffects(ir.a[index]!);
	return op === Op.BuiltinCall
		? BUILTINS[ir.a[index]!]!.effects
		: OPERATIONS.effects[op]! & UNKNOWN;
}

/**
 * Whether the code of operation `index` may call a helper that collects, on its fast or
 * its slow path. Every value live across one that may is a root there, so the backends
 * keep a root row for exactly these and refuse such a call in any other operation.
 */
export function mayCollect(ir: Pick<FamilyIr, "op" | "a">, index: number): boolean {
	return (codeEffects(ir, index) & Effect.collects) !== 0;
}

/**
 * Whether the code of operation `index` may run code of the program, on its fast or its
 * slow path.
 */
export function mayReenter(ir: Pick<FamilyIr, "op" | "a">, index: number): boolean {
	return (codeEffects(ir, index) & Effect.reenters) !== 0;
}

/**
 * Whether the code of operation `index` may give a handler an exception before it runs any
 * code of the program. Lack of memory doesn't count, unlike for `mayThrow`: that ends the
 * program with a completion no handler takes.
 */
export function mayRaise(ir: Pick<FamilyIr, "op" | "a">, index: number): boolean {
	return (codeEffects(ir, index) & Effect.throws) !== 0;
}

/**
 * Whether operation `index` runs code of the program and the runtime polls for no
 * collection after it, which `pollingReturns` then answers for.
 */
export function callsProgram(ir: Pick<FamilyIr, "op" | "a">, index: number): boolean {
	const op = ir.op[index]!;
	return (
		op === Op.Call ||
		op === Op.CallValue ||
		op === Op.CallMethod ||
		op === Op.AccessorCall ||
		isGuardedCall(op) ||
		// The code without guesses calls the built-in as any other.
		(op === Op.ViewRead && ir.a[index] === STRING_VIEW) ||
		// Calls what the program put in the place of a `Math` method.
		op === Op.MathCall ||
		(op === Op.Runtime && mayReenter(ir, index))
	);
}

/**
 * Whether operation `op` enters a function, after which nothing waits for a poll: the code
 * of the program polls at its entry, and `mal_poc_poll_call` does it for any other callee.
 */
function entersFunction(op: number): boolean {
	return (
		op === Op.Call || op === Op.CallValue || op === Op.CallMethod || isGuardedCall(op)
	);
}

/**
 * Whether operation `index` may allocate more than its code says, such as the text of a
 * concatenation, the digits of a BigInt or whatever a callee makes. A literal or a
 * closure takes no more than a few words per activation, which the stack bounds, and a
 * field that a write adds belongs to an object that somebody made.
 */
function allocatesByData(
	ir: Pick<FamilyIr, "op" | "a" | "b" | "c" | "operands">,
	types: ArrayLike<number>,
	index: number,
): boolean {
	const op = ir.op[index]!;
	// An object can convert to either.
	const mayBe = (value: number, type: number) =>
		(types[value]! & (type | Type.object)) !== 0;
	if (isBinary(op)) {
		if (isComparison(op)) return false;
		const [a, b] = [ir.a[index]!, ir.b[index]!];
		return (
			(mayBe(a, Type.bigint) && (mayBe(b, Type.bigint) || keepsBigInt(ir, index))) ||
			(op === Op.Add && (mayBe(a, Type.string) || mayBe(b, Type.string)))
		);
	}
	switch (op) {
		case Op.Neg:
		case Op.BitNot:
			return mayBe(ir.a[index]!, Type.bigint);
		// The first element of an array makes room for all that its index asks for.
		case Op.SetElement:
		case Op.SetElementSloppy:
		case Op.ViewWrite:
		case Op.ToString:
		case Op.Rest:
			return true;
		case Op.Runtime:
		case Op.BuiltinCall:
			return mayCollect(ir, index);
		// A unit of a string is no text, but a `charCodeAt` of the program can make some.
		case Op.ViewRead:
			return readsKeptString(ir, index);
		default:
			return callsProgram(ir, index);
	}
}

/**
 * The returns, by their index, at which an activation polls for a waiting collection.
 * Entries and loop headers poll already, but a deep recursion that unwinds reaches
 * neither, so the garbage its frames make on the way up would grow with its depth and
 * its data. An activation is only part of such a recursion while it waits for code of
 * the program, and what it called polled for itself, so a return needs a poll where
 * something may have allocated since the last call.
 *
 * Other operations reach such code through the runtime, for a getter or a conversion.
 * The runtime polls when that returns, so the function needs no poll for them. `exitRead`
 * checks which of the two holds per helper.
 */
export function pollingReturns(
	ir: Pick<
		FamilyIr,
		"op" | "a" | "b" | "c" | "length" | "blocks" | "blockStart" | "operands"
	>,
	types: ArrayLike<number>,
): ReadonlySet<number> {
	const returns = new Set<number>();
	/** Per block, from its start: 0 before any call, 1 after one, 2 after an allocation since the last. */
	const since = new Int8Array(ir.blocks).fill(-1);
	since[0] = 0;
	const work = [0];
	for (let block = work.pop(); block !== undefined; block = work.pop()) {
		let state = since[block]!;
		const end = ir.blockStart[block + 1]!;
		for (let index = ir.blockStart[block]!; index < end; index++) {
			if (entersFunction(ir.op[index]!)) state = 1;
			else if (state === 1 && allocatesByData(ir, types, index)) state = 2;
			else if (state === 0 && callsProgram(ir, index)) state = 1;
		}
		if (state === 2 && ir.op[end - 1] === Op.Return) returns.add(end - 1);
		for (const target of successors(ir, block)) {
			if (since[target]! >= state) continue;
			since[target] = state;
			work.push(target);
		}
	}
	return returns;
}

/** What the caller knows about the values and accesses of the family. */
export interface EffectFacts {
	/** Whether converting `value` neither runs code nor throws, which rules out BigInts. */
	isPrimitive(value: number): boolean;
	mayBeString(value: number): boolean;
	/** Whether a named access reaches an own, writable data property for certain. */
	isOwnData?(index: number): boolean;
}

/**
 * The `Effect` bits of operation `index`. `mayThrow`, `mayCollect` and `mayReenter` ask
 * about its code instead, which may take a path that its operands rule out.
 */
export function effectsOf(
	ir: Pick<
		FamilyIr | Graph,
		"op" | "a" | "b" | "c" | "operands" | "constantRefs" | "names"
	>,
	index: number,
	facts: EffectFacts,
): number {
	const op = ir.op[index]!;
	const effects = OPERATIONS.effects[op]! & EFFECT_MASK;
	if (effects === NONE) return NONE;
	const a = ir.a[index]!;
	if ((effects & CONVERTS) !== 0) {
		if (!facts.isPrimitive(a)) return effects & UNKNOWN;
		if (!isBinary(op)) return Effect.collects;
		const b = ir.b[index]!;
		if (!facts.isPrimitive(b)) return effects & UNKNOWN;
		// A concatenation past the string length limit throws a RangeError.
		return op === Op.Add && (facts.mayBeString(a) || facts.mayBeString(b))
			? Effect.throws | Effect.collects
			: Effect.collects;
	}
	if (op === Op.Runtime) {
		const start = ir.b[index]!;
		const primitive = primitiveRuntimeEffects(a);
		if (primitive !== undefined && facts.isPrimitive(ir.operands[start]!))
			return primitive;
		return runtimeEffects(a);
	}
	if (op === Op.BuiltinCall) {
		const builtin = BUILTINS[a]!;
		if (builtin.primitive === undefined) return builtin.effects;
		const start = ir.b[index]!;
		for (let operand = 0; operand < ir.c[index]!; operand++)
			if (
				(builtinOperandUse(a, operand) & Operand.converts) !== 0 &&
				!facts.isPrimitive(ir.operands[start + operand]!)
			)
				return builtin.effects;
		return builtin.primitive.effects;
	}
	if (op === Op.GetNamed || op === Op.SetNamed || op === Op.SetNamedSloppy) {
		// The inline cache of an own data property may still be cold, and filling it allocates.
		const own = (op === Op.GetNamed ? Effect.reads : Effect.writes) | Effect.collects;
		if (facts.isOwnData?.(index) === true) return own;
		// Without the field it throws, rather than ask a prototype or a proxy.
		return namesPrivateField(ir, index) ? own | Effect.throws : effects;
	}
	// An empty cell of a `var` reads as undefined.
	if (op === Op.ModuleRead && ir.c[index]! < 0) return Effect.reads;
	// A constant of the same module is initialized before any code reads it.
	if (op === Op.ConstantRead && ir.constantRefs[a]!.specifier === null) return NONE;
	return effects;
}

/** The operations that `isBrief` holds for whatever their operands are. */
const BRIEF: ReadonlySet<number> = new Set([
	Op.Phi,
	Op.Jump,
	Op.Branch,
	Op.Check,
	// The text of a literal is made once.
	Op.String,
	// These leave for the code without guesses unless they find what a guard did.
	Op.IsCallee,
	Op.MethodRead,
	Op.ViewRead,
	Op.ViewWrite,
	Op.PresentRead,
	Op.LengthRead,
	Op.AccessorRead,
	Op.AccessorCall,
	Op.Fields,
	Op.FieldRead,
	Op.KeptRead,
	Op.FieldWrite,
]);

/**
 * Whether an operation neither runs code of the program, nor makes garbage, nor takes longer
 * for larger operands, given their kinds in code that guesses. Such code can do many of them
 * before it polls.
 */
export function isBrief(
	ir: FamilyIr,
	index: number,
	kindsOf: (value: number) => number,
): boolean {
	const op = ir.op[index]!;
	if (BRIEF.has(op)) return true;
	if (op === Op.PropertyKey) return kindsOf(ir.b[index]!) === Type.number;
	if (op === Op.StrictEq || op === Op.StrictNe) {
		const [left, right] = [ir.a[index]!, ir.b[index]!];
		// Takes as long as both of two texts or BigInts are.
		const compares = kindsOf(left) & kindsOf(right) & (Type.string | Type.bigint);
		return compares === 0 || ir.op[left] === Op.String || ir.op[right] === Op.String;
	}
	// What computes with Numbers alone makes no string or BigInt.
	const computes = isBinary(op) || op === Op.CountsBelow || isUnary(op);
	if (
		computes &&
		kindsOf(ir.a[index]!) === Type.number &&
		(isUnary(op) || kindsOf(ir.b[index]!) === Type.number)
	)
		return true;
	const effects = effectsOf(ir, index, {
		isPrimitive: (value) => (kindsOf(value) & ~PRIMITIVE) === 0,
		mayBeString: (value) => (kindsOf(value) & Type.string) !== 0,
	});
	return (effects & (Effect.reenters | Effect.collects)) === 0;
}

function isUnary(op: number): boolean {
	return op === Op.Neg || op === Op.BitNot || op === Op.ToNumber;
}

/**
 * Whether equal operands always give an equal value, so that an earlier result can
 * stand in for a later one: no fresh object, and nothing it `reads`. A conversion among
 * them may still run code, which `effectsOf` answers at the use.
 */
export function isPure(op: number): boolean {
	return (OPERATIONS.effects[op]! & PURE) !== 0;
}

const CONSTRUCT = runtime("construct");

/** Whether an operation is a `new` without a spread. */
export function isConstruct(ir: FamilyIr, index: number): boolean {
	return ir.op[index] === Op.Runtime && ir.a[index] === CONSTRUCT;
}

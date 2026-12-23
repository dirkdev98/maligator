import { isBinary, isGuardedCall, LAST_OP, Op, RUNTIME } from "./ir.ts";
import type { FamilyIr, Graph, RuntimeName } from "./ir.ts";

/**
 * What an operation may do besides producing its value. Everything that leaves
 * operations out, reuses their values or keeps values alive across them reads this one
 * definition. The bits are independent: an array literal collects and does nothing
 * else, and a closure's write to a binding never collects.
 *
 * `mayThrow`, `mayCollect` and `mayReenter` ask about an operation's code instead, which
 * may take a path that its operands rule out.
 */
export const Effect = {
	/** May end in an exception without running other code first. */
	throws: 1,
	/** Changes a binding, a property or the pending exception. */
	writes: 2,
	/**
	 * May run code outside the operation: a getter, a setter, a proxy trap, a
	 * conversion, a callee or, across a suspension, other jobs. That code can change
	 * every object the program reaches.
	 */
	reenters: 4,
	/**
	 * Its value depends on state that a write can change: a binding, a property, the
	 * pending exception or the words another operation left in the frame. An earlier
	 * value stands in for it only while a fact about that state holds.
	 */
	reads: 8,
	/**
	 * May allocate, which is where the collector may run. No program can tell, so an
	 * unread allocation still need not run, but what is live has to be a root.
	 */
	collects: 16,
} as const;

/** The effects a program can observe. Without them an unread operation need not run. */
export const OBSERVABLE = Effect.throws | Effect.writes | Effect.reenters;

const NONE = 0;
/** What an operation nobody described may do. */
const UNKNOWN = OBSERVABLE | Effect.reads | Effect.collects;
/** In `EFFECTS`: a conversion of its operands, which `effectsOf` looks at. */
const CONVERTS = 0x80;

/**
 * Runtime operations known to run no code of the program. A capture context is no
 * JavaScript object, so only the operations on it can change its slots.
 */
const RUNTIME_EFFECTS: ReadonlyMap<RuntimeName, number> = new Map([
	["newContext", Effect.collects],
	["copyContext", Effect.reads | Effect.collects],
	["rawContext", Effect.reads],
	["initializeContext", Effect.writes],
	// Reading or assigning an uninitialized binding throws a new ReferenceError.
	["readContext", Effect.reads | Effect.throws | Effect.collects],
	["assignContext", Effect.reads | Effect.throws | Effect.writes | Effect.collects],
]);

const runtimeEffects = Uint8Array.from(
	RUNTIME,
	({ name }) => RUNTIME_EFFECTS.get(name) ?? UNKNOWN,
);

/**
 * Per operation, whatever its operands are. The list is closed, so an operation added
 * later may do anything.
 */
const EFFECTS = (() => {
	const effects = new Uint8Array(LAST_OP + 1).fill(UNKNOWN);
	for (const op of [
		Op.Param,
		Op.Phi,
		Op.Number,
		Op.Undefined,
		Op.Boolean,
		Op.Null,
		Op.This,
		Op.Invocation,
		// Strict equality, `!` and the tests below convert nothing.
		Op.StrictEq,
		Op.StrictNe,
		Op.Not,
		Op.IsEmpty,
		Op.IsNullish,
		// Strings are immutable, so a unit is no state.
		Op.CodeUnit,
		Op.UnitEq,
		Op.UnitNe,
		// The code of a function is no state either.
		Op.IsCallee,
		Op.Resuming,
	])
		effects[op] = NONE;
	for (const op of [Op.CaptureRead, Op.Element, Op.Restore, Op.ResumeMode])
		effects[op] = Effect.reads;
	for (const op of [
		// These intern or create their value once, so every later read gets the same one.
		Op.String,
		Op.TypeOf,
		Op.FunctionValue,
		// Allocations nobody has seen yet.
		Op.Captures,
		Op.Closure,
		Op.Array,
		Op.Object,
		Op.Rest,
	])
		effects[op] = Effect.collects;
	effects[Op.CaptureStore] = Effect.writes;
	// Reading or assigning an uninitialized binding throws a new ReferenceError.
	effects[Op.ModuleRead] = Effect.reads | Effect.throws | Effect.collects;
	effects[Op.ModuleAssign] =
		Effect.reads | Effect.throws | Effect.writes | Effect.collects;
	effects[Op.ModuleInitialize] = Effect.writes | Effect.collects;
	// Taking the exception ends it, even where nothing reads the value.
	effects[Op.Exception] = Effect.reads | Effect.writes;
	// Other jobs ran since the suspension, but taking up its state allocates nothing.
	effects[Op.Resume] = Effect.reads | Effect.writes | Effect.reenters;
	effects[Op.Resumed] = Effect.reads | Effect.throws;
	// A block always runs its end. `Return` and `Suspend` call the runtime for theirs.
	for (const op of [Op.Jump, Op.Branch, Op.Check, Op.Throw]) effects[op] = OBSERVABLE;
	for (let op = Op.Add; op <= Op.Ne; op++) effects[op] = UNKNOWN | CONVERTS;
	for (const op of [Op.Neg, Op.BitNot, Op.ToNumber, Op.ToString])
		effects[op] = UNKNOWN | CONVERTS;
	return effects;
})();

/** What the code of operation `index` may do, whatever its operands are. */
function codeEffects(ir: Pick<FamilyIr, "op" | "a">, index: number): number {
	const op = ir.op[index]!;
	return op === Op.Runtime ? runtimeEffects[ir.a[index]!]! : EFFECTS[op]!;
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
 * Whether an activation polls for a waiting collection when it returns. Entries and
 * loop headers poll already, but a deep recursion that unwinds reaches neither, so the
 * garbage its frames make on the way up would grow with its depth and its data. An
 * activation is only part of such a recursion while it waits for code of the program,
 * so what counts is whether it calls any, however little it allocates itself.
 *
 * Other operations reach such code through the runtime, for a getter or a conversion.
 * The runtime polls when that returns, so the function needs no poll for them and its
 * paths without one pay nothing. `exitRead` checks which of the two holds per helper.
 */
export function pollsOnReturn(ir: Pick<FamilyIr, "op" | "a" | "length">): boolean {
	for (let index = 0; index < ir.length; index++) {
		const op = ir.op[index]!;
		if (
			op === Op.Call ||
			op === Op.CallValue ||
			op === Op.CallMethod ||
			isGuardedCall(op) ||
			// Calls what the program put in the place of a `Math` method.
			op === Op.MathCall ||
			(op === Op.Runtime && mayReenter(ir, index))
		)
			return true;
	}
	return false;
}

/** What the caller knows about the values and accesses of the family. */
export interface EffectFacts {
	/** Whether converting `value` neither runs code nor throws, which rules out BigInts. */
	isPrimitive(value: number): boolean;
	mayBeString(value: number): boolean;
	/** Whether a named access reaches an own, writable data property for certain. */
	isOwnData?(index: number): boolean;
}

/** The `Effect` bits of operation `index`. */
export function effectsOf(
	ir: Pick<FamilyIr | Graph, "op" | "a" | "b" | "c" | "constantRefs">,
	index: number,
	facts: EffectFacts,
): number {
	const op = ir.op[index]!;
	const effects = EFFECTS[op]!;
	if (effects === NONE) return NONE;
	const a = ir.a[index]!;
	if ((effects & CONVERTS) !== 0) {
		if (!facts.isPrimitive(a)) return UNKNOWN;
		if (!isBinary(op)) return Effect.collects;
		const b = ir.b[index]!;
		if (!facts.isPrimitive(b)) return UNKNOWN;
		// A concatenation past the string length limit throws a RangeError.
		return op === Op.Add && (facts.mayBeString(a) || facts.mayBeString(b))
			? Effect.throws | Effect.collects
			: Effect.collects;
	}
	if (op === Op.Runtime) return runtimeEffects[a]!;
	// The inline cache of an own data property may still be cold, and filling it allocates.
	if (op === Op.GetNamed)
		return facts.isOwnData?.(index) === true ? Effect.reads | Effect.collects : UNKNOWN;
	if (op === Op.SetNamed || op === Op.SetNamedSloppy)
		return facts.isOwnData?.(index) === true ? Effect.writes | Effect.collects : UNKNOWN;
	// An empty cell of a `var` reads as undefined.
	if (op === Op.ModuleRead && ir.c[index]! < 0) return Effect.reads;
	// A constant of the same module is initialized before any code reads it.
	if (op === Op.ConstantRead && ir.constantRefs[a]!.specifier === null) return NONE;
	return effects;
}

/**
 * Whether equal operands always give an equal value, so that an earlier result can
 * stand in for a later one: no fresh object, and nothing it `reads`.
 */
export function isPure(op: number): boolean {
	return PURE[op] === 1;
}

const PURE = (() => {
	const pure = new Uint8Array(LAST_OP + 1);
	for (let op = Op.Add; op <= Op.StrictNe; op++) pure[op] = 1;
	for (const op of [
		Op.Neg,
		Op.BitNot,
		Op.ToNumber,
		Op.ToString,
		Op.Not,
		Op.TypeOf,
		Op.IsEmpty,
		Op.IsNullish,
		// Strings are immutable, so a unit stays valid for its object and key.
		Op.CodeUnit,
	])
		pure[op] = 1;
	return pure;
})();

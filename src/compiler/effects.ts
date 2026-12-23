import { isBinary, LAST_OP, Op, RUNTIME } from "./ir.ts";
import type { FamilyIr, Graph, RuntimeName } from "./ir.ts";

/**
 * What an operation may do besides producing its value. Everything that leaves
 * operations out, reuses their values or keeps values alive across them reads this one
 * definition. The bits are independent: an array literal collects and does nothing
 * else, and a closure's write to a binding never collects.
 *
 * `mayThrow` and `mayCollect` ask about an operation's code instead, which may take a
 * path that its operands rule out.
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

/**
 * Whether an operation's code may call a helper that collects, on its fast or its slow
 * path. Every value live across one that may is a root there, so the backends keep a
 * root row for exactly these and refuse such a call in any other operation.
 */
export function mayCollect(op: number): boolean {
	return (EFFECTS[op]! & Effect.collects) !== 0;
}

/** Whether an operation's code may run code of the program, on its fast or its slow path. */
export function mayReenter(op: number): boolean {
	return (EFFECTS[op]! & Effect.reenters) !== 0;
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

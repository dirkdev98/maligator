import { isBinary, LAST_OP, Op, RUNTIME } from "./ir.ts";
import type { FamilyIr, Graph, RuntimeName } from "./ir.ts";

/**
 * What an operation may do besides producing its value. Everything that leaves
 * operations out reads this one definition: an unread operation without effects need
 * not run, and an effect ends the facts it can change.
 *
 * `mayThrow` is a different question. It asks whether an operation's code tests for
 * a pending exception, which it may do on a path that its operands rule out.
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
} as const;

const NONE = 0;
/** What an operation nobody described may do. */
const UNKNOWN = Effect.throws | Effect.writes | Effect.reenters;
/** In `EFFECTS`: a conversion of its operands, which `effectsOf` looks at. */
const CONVERTS = 0x80;

/**
 * Runtime operations known to run no code of the program. A capture context is no
 * JavaScript object, so only the operations on it can change its slots.
 */
const RUNTIME_EFFECTS: ReadonlyMap<RuntimeName, number> = new Map([
	["newContext", NONE],
	["copyContext", NONE],
	["rawContext", NONE],
	["initializeContext", Effect.writes],
	// Reading or assigning an uninitialized binding throws a ReferenceError.
	["readContext", Effect.throws],
	["assignContext", Effect.throws | Effect.writes],
]);

const runtimeEffects = Uint8Array.from(
	RUNTIME,
	({ name }) => RUNTIME_EFFECTS.get(name) ?? UNKNOWN,
);

/** Per operation. The list is closed, so an operation added later may do anything. */
const EFFECTS = (() => {
	const effects = new Uint8Array(LAST_OP + 1).fill(UNKNOWN);
	for (const op of [
		Op.Param,
		Op.Phi,
		Op.Number,
		Op.Undefined,
		Op.Boolean,
		Op.Null,
		// Interns its text, so every later read gets the same string.
		Op.String,
		Op.This,
		Op.Invocation,
		// Strict equality, `!`, `typeof` and the tests below convert nothing.
		Op.StrictEq,
		Op.StrictNe,
		Op.Not,
		Op.TypeOf,
		Op.IsEmpty,
		Op.IsNullish,
		Op.CodeUnit,
		Op.UnitEq,
		Op.UnitNe,
		Op.CaptureRead,
		Op.Element,
		Op.Resuming,
		Op.Restore,
		// Allocations nobody has seen yet.
		Op.Captures,
		Op.Closure,
		Op.Array,
		Op.Object,
		Op.Rest,
		Op.FunctionValue,
	])
		effects[op] = NONE;
	effects[Op.CaptureStore] = Effect.writes;
	// Taking the exception ends it, even where nothing reads the value.
	effects[Op.Exception] = Effect.writes;
	for (let op = Op.Add; op <= Op.Ne; op++) effects[op] = CONVERTS;
	for (const op of [Op.Neg, Op.BitNot, Op.ToNumber, Op.ToString]) effects[op] = CONVERTS;
	return effects;
})();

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
	ir: Pick<FamilyIr | Graph, "op" | "a" | "b" | "constantRefs">,
	index: number,
	facts: EffectFacts,
): number {
	const op = ir.op[index]!;
	const effects = EFFECTS[op]!;
	if (effects === NONE) return NONE;
	const a = ir.a[index]!;
	if (effects === CONVERTS) {
		if (!facts.isPrimitive(a)) return UNKNOWN;
		if (!isBinary(op)) return NONE;
		const b = ir.b[index]!;
		if (!facts.isPrimitive(b)) return UNKNOWN;
		// A concatenation past the string length limit throws a RangeError.
		return op === Op.Add && (facts.mayBeString(a) || facts.mayBeString(b))
			? Effect.throws
			: NONE;
	}
	if (op === Op.Runtime) return runtimeEffects[a]!;
	if (op === Op.GetNamed) return facts.isOwnData?.(index) === true ? NONE : UNKNOWN;
	if (op === Op.SetNamed || op === Op.SetNamedSloppy)
		return facts.isOwnData?.(index) === true ? Effect.writes : UNKNOWN;
	// A constant of the same module is initialized before any code reads it.
	if (op === Op.ConstantRead && ir.constantRefs[a]!.specifier === null) return NONE;
	return effects;
}

/**
 * Whether equal operands always give an equal value, so that an earlier result can
 * stand in for a later one: no fresh object, and no state that a write can change.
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

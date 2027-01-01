import { BUILTINS } from "./builtins.ts";
import { isLiteral } from "./fields.ts";
import { isComparison, Op } from "./ir.ts";
import type { FamilyIr, Graph } from "./ir.ts";
import { lockedMemberPath, lockedPathKind } from "./locked-write-policy.ts";
import { NULLISH, Type, TYPEOF_ANSWERS } from "./value-types.ts";

/** A compile-time JavaScript value: a primitive that is no symbol or BigInt. */
export type ConstantValue = number | boolean | undefined | null | string;

/** The value of a constant operation whose column `a` is, or names, `value`. */
export function constantValue(op: number, value: number | string): ConstantValue {
	if (op === Op.Number) return Number(value);
	if (op === Op.String) return String(value);
	if (op === Op.Boolean) return value === 1;
	return op === Op.Null ? null : undefined;
}

/** SameValue: distinguishes -0 from +0 and treats NaN as equal to itself. */
export function sameValue(left: ConstantValue, right: ConstantValue): boolean {
	return Object.is(left, right);
}

/** What `**` gives in a program, whose squares are products. */
function power(base: number, exponent: number): number {
	return exponent === 2 ? base * base : base ** exponent;
}

type MathName = Extract<(typeof BUILTINS)[number], { owner: "Math" }>["name"];

/**
 * By name instead of `Math[name]`: a program that calls whatever `Math` holds can reach
 * every built-in where primordials are mutable, which would link Intl to run-time code.
 */
const FOLDED_MATH: Readonly<
	Partial<Record<MathName, (...numbers: Array<number>) => number>>
> = {
	abs: Math.abs,
	ceil: Math.ceil,
	clz32: Math.clz32,
	floor: Math.floor,
	fround: Math.fround,
	imul: Math.imul,
	max: Math.max,
	min: Math.min,
	pow: power,
	round: Math.round,
	sign: Math.sign,
	sqrt: Math.sqrt,
	trunc: Math.trunc,
};

/**
 * What a `BuiltinCall` gives for compile-time values. Nothing for the functions whose last
 * digits are up to the mathematical library that the program runs with.
 */
export function foldBuiltin(
	builtin: (typeof BUILTINS)[number],
	values: ReadonlyArray<ConstantValue>,
): ConstantValue {
	const [first] = values;
	switch (builtin.name) {
		case "isArray":
			// No constant is an Array.
			return false;
		case "isFinite":
			return Number.isFinite(first);
		case "isInteger":
			return Number.isInteger(first);
		case "isNaN":
			return Number.isNaN(first);
		case "isSafeInteger":
			return Number.isSafeInteger(first);
		case "String":
			return String(first);
		case "defineProperty":
			return undefined;
	}
	return builtin.owner === "Math"
		? FOLDED_MATH[builtin.name]?.(...values.map((value) => Number(value)))
		: undefined;
}

/** What an operation of one compile-time value gives, with columns `b` and `c` as it has them. */
export function foldUnary(
	op: number,
	operand: ConstantValue,
	b = 0,
	c = 0,
): ConstantValue {
	switch (op) {
		case Op.TypeofIs: {
			const given = operand === null ? "object" : typeof operand;
			return (given === TYPEOF_ANSWERS[b]!.answer) === (c === 0);
		}
		case Op.Neg:
			return -Number(operand);
		case Op.Not:
			return !operand;
		case Op.ToNumber:
			return Number(operand);
		case Op.BitNot:
			return ~Number(operand);
		case Op.ToString:
			return String(operand);
		case Op.IsNullish:
			return (operand === null || operand === undefined) === (c === 0);
		default:
			throw new Error(`not a unary operation: ${op}`);
	}
}

/**
 * Applies a binary operator to compile-time values, which are primitives without
 * symbols and BigInts, so no operator runs user code or throws.
 */
export function foldBinary(
	op: number,
	left: ConstantValue,
	right: ConstantValue,
): ConstantValue {
	if (typeof left === "string" || typeof right === "string")
		return foldString(op, left, right);
	if (isComparison(op) && op >= Op.Eq) {
		const strict = left === right;
		switch (op) {
			case Op.StrictEq:
				return strict;
			case Op.StrictNe:
				return !strict;
			case Op.Eq:
				return left == right;
			default:
				return left != right;
		}
	}
	const x = Number(left);
	const y = Number(right);
	switch (op) {
		case Op.Add:
			return x + y;
		case Op.Sub:
			return x - y;
		case Op.Mul:
			return x * y;
		case Op.Div:
			return x / y;
		case Op.Mod:
			return x % y;
		case Op.Pow:
			return power(x, y);
		case Op.BitAnd:
			return x & y;
		case Op.BitOr:
			return x | y;
		case Op.BitXor:
			return x ^ y;
		case Op.ShiftLeft:
			return x << y;
		case Op.ShiftRight:
			return x >> y;
		case Op.ShiftRightUnsigned:
			return x >>> y;
		case Op.Lt:
			return x < y;
		case Op.Le:
			return x <= y;
		case Op.Gt:
			return x > y;
		case Op.Ge:
			return x >= y;
		default:
			throw new Error(`not a binary operation: ${op}`);
	}
}

/**
 * A binary operator with a string operand, applied by the host's own operators:
 * on primitives they are the language's, and only `+` and the relational
 * comparisons treat strings differently from Numbers.
 */
function foldString(
	op: number,
	left: ConstantValue,
	right: ConstantValue,
): ConstantValue {
	const x = left as string;
	const y = right as string;
	switch (op) {
		case Op.Add:
			return x + y;
		case Op.Lt:
			return x < y;
		case Op.Le:
			return x <= y;
		case Op.Gt:
			return x > y;
		case Op.Ge:
			return x >= y;
		case Op.Eq:
			return x == y;
		case Op.Ne:
			return x != y;
		case Op.StrictEq:
			return x === y;
		case Op.StrictNe:
			return x !== y;
		default:
			return foldBinary(op, Number(left), Number(right));
	}
}

/** The kinds that an operand can have where the operation in question reads it. */
type KindsOf = (operand: number) => number;

/** Whether a value of `types` is one of `wanted`, when all of them agree on that. */
function isWithin(types: number, wanted: number): boolean | undefined {
	if ((types & wanted) === 0) return false;
	return (types & ~wanted) === 0 ? true : undefined;
}

/** What a condition of these types is, when their values agree on that. */
export function truthOf(types: number): boolean | undefined {
	if ((types & ~NULLISH) === 0) return false;
	return (types & ~(Type.object | Type.symbol)) === 0 ? true : undefined;
}

function negated(answer: boolean | undefined): boolean | undefined {
	return answer === undefined ? undefined : !answer;
}

/** What a test that can also ask for the opposite gives, when its own answer is settled. */
function answerOf(
	ir: FamilyIr,
	index: number,
	settled: boolean | undefined,
): boolean | undefined {
	return ir.c[index] === 1 ? negated(settled) : settled;
}

/** The `typeof` of a read that always gives the same built-in, which has no effect either. */
export function lockedKind(
	ir: FamilyIr,
	value: number,
): ReturnType<typeof lockedPathKind> {
	return ir.fixedBuiltins ? lockedPathKind(lockedPath(ir, value)) : undefined;
}

function lockedPath(ir: FamilyIr, value: number): string | undefined {
	const op = ir.op[value];
	if (op === Op.Global) return lockedMemberPath("globalThis", ir.names[ir.a[value]!]);
	return op === Op.GetNamed && ir.op[ir.a[value]!] === Op.Global
		? lockedMemberPath(lockedPath(ir, ir.a[value]!), ir.names[ir.b[value]!])
		: undefined;
}

/** Whether `typeof` of a value gives `answer`, when the kinds of the value settle that. */
function answersTypeof(
	ir: FamilyIr,
	value: number,
	answer: string,
	kindsHere: KindsOf,
): boolean | undefined {
	if (isLiteral(ir.op[value]!)) return answer === "object";
	const locked = lockedKind(ir, value);
	if (locked !== undefined) return answer === locked;
	const kinds = kindsHere(value);
	const answers = TYPEOF_ANSWERS.filter(({ types }) => (kinds & types) !== 0);
	if (answers.every((given) => given.answer !== answer)) return false;
	return answers.length === 1 ? true : undefined;
}

/**
 * What a test yields when the kinds of its operands leave one answer, such as an
 * object literal compared with the `undefined` that asks for a default.
 */
export function settledByKinds(
	ir: FamilyIr,
	index: number,
	kindsHere: KindsOf,
): boolean | undefined {
	const op = ir.op[index]!;
	const a = ir.a[index]!;
	switch (op) {
		case Op.IsNullish:
			return answerOf(ir, index, isWithin(kindsHere(a), NULLISH));
		case Op.TypeofIs: {
			const settled = answersTypeof(
				ir,
				a,
				TYPEOF_ANSWERS[ir.b[index]!]!.answer,
				kindsHere,
			);
			return answerOf(ir, index, settled);
		}
		case Op.BuiltinCall: {
			const { name, owner } = BUILTINS[a]!;
			const value = ir.operands[ir.b[index]!]!;
			if (owner === "Number")
				return (kindsHere(value) & Type.number) === 0 ? false : undefined;
			if (name !== "isArray") return undefined;
			const given = ir.op[value]!;
			if (given === Op.Array || given === Op.Rest) return true;
			// No other operation that makes an object of its own makes an Array or a Proxy.
			return given === Op.Object ||
				given === Op.Closure ||
				given === Op.FunctionValue ||
				(kindsHere(value) & Type.object) === 0
				? false
				: undefined;
		}
		case Op.Not:
			return negated(truthOf(kindsHere(a)));
		case Op.Eq:
		case Op.StrictEq:
			return settledEquality(ir, a, ir.b[index]!, op === Op.Eq, kindsHere);
		case Op.Ne:
		case Op.StrictNe:
			return negated(settledEquality(ir, a, ir.b[index]!, op === Op.Ne, kindsHere));
		default:
			return undefined;
	}
}

function settledEquality(
	ir: FamilyIr,
	left: number,
	right: number,
	isLoose: boolean,
	kindsHere: KindsOf,
): boolean | undefined {
	for (const [asked, text] of [
		[left, right],
		[right, left],
	] as const)
		if (ir.op[asked] === Op.TypeOf && ir.op[text] === Op.String)
			return answersTypeof(ir, ir.a[asked]!, ir.names[ir.a[text]!]!, kindsHere);
	const x = kindsHere(left);
	const y = kindsHere(right);
	if (!isLoose) return (x & y) === 0 ? false : undefined;
	// Only `undefined` and `null` never convert the other side.
	if ((x & ~NULLISH) === 0) return isWithin(y, NULLISH);
	return (y & ~NULLISH) === 0 ? isWithin(x, NULLISH) : undefined;
}

/** Puts a constant in the place of an operation. */
export function makeConstant(graph: Graph, at: number, constant: ConstantValue): void {
	if (constant === undefined) {
		graph.op[at] = Op.Undefined;
		graph.a[at] = 0;
	} else if (constant === null) {
		graph.op[at] = Op.Null;
		graph.a[at] = 0;
	} else if (typeof constant === "boolean") {
		graph.op[at] = Op.Boolean;
		graph.a[at] = constant ? 1 : 0;
	} else if (typeof constant === "string") {
		graph.op[at] = Op.String;
		const name = graph.names.indexOf(constant);
		graph.a[at] = name >= 0 ? name : graph.names.push(constant) - 1;
	} else {
		graph.op[at] = Op.Number;
		graph.a[at] = graph.constants.push(constant) - 1;
	}
	graph.b[at] = 0;
	graph.c[at] = 0;
}

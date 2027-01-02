import { hasLoop, isBinary, isBitwise, isComparison, LAST_OP, Op } from "./ir.ts";
import type { FamilyIr } from "./ir.ts";
import { shareOf } from "./limits.ts";
import type { LimitsProfile } from "./limits.ts";
import { kindsByOperation } from "./types.ts";
import { Type } from "./value-types.ts";

/**
 * Estimates the machine code of operations before any is emitted, for limits on how much
 * a pass may add. Each operation counts with the paths it leaves the function's straight
 * line for, since code that rarely runs takes space too.
 *
 * The sizes are means of what the ARM64 target emits for real programs, whatever the
 * target of a build, so every backend and host decides the same.
 */

/** What an operation that leaves code takes on average. */
export const MEAN_BYTES = 88;
/** What an edge takes at most to hand a value to a phi: a load and a store. */
export const MOVE_BYTES = 8;
/** What entering a function and leaving it by a throw take. */
export const FRAME_BYTES = 200;
/** The most a guarded hit adds to the code of a private read, its cold arm included. */
export const GUARDED_READ_BYTES = 148;

const BYTES = new Uint16Array(LAST_OP + 1).fill(64);
for (const [bytes, ops] of [
	[
		0,
		[
			Op.Phi,
			Op.Number,
			Op.Boolean,
			Op.Undefined,
			Op.Null,
			Op.Check,
			// Counted with the branch on it.
			Op.IsCallee,
		],
	],
	[
		8,
		[
			Op.Param,
			Op.This,
			Op.OwnCaptures,
			Op.Jump,
			Op.CaptureRead,
			Op.ClosureRead,
			Op.Element,
			Op.Restore,
			Op.ViewLength,
			Op.LengthRead,
			Op.AccessorRead,
			Op.FieldRead,
			Op.KeptRead,
			Op.MethodHome,
		],
	],
	[
		32,
		[
			Op.String,
			Op.StrictEq,
			Op.StrictNe,
			Op.IsNullish,
			Op.IsEmpty,
			Op.TypeOf,
			Op.TypeofIs,
			Op.Int32Of,
			Op.Throw,
			Op.Captures,
			Op.Exception,
			Op.ViewBase,
			Op.GuessNumber,
			Op.GuessString,
			Op.SiteShape,
			Op.FieldSlot,
			Op.MethodRead,
			Op.NextPoll,
			Op.Cell,
			Op.Layout,
			Op.MethodHeld,
			Op.HeldMethod,
			Op.ProvenRead,
		],
	],
	[64, [Op.BuiltinCall, Op.Fields]],
	[
		96,
		[
			Op.Branch,
			Op.CaptureStore,
			Op.ModuleRead,
			Op.IsView,
			Op.IsCursor,
			Op.ViewRead,
			Op.ViewWrite,
			Op.AccessorCall,
			Op.PresentRead,
			Op.FieldWrite,
			Op.SiteMethod,
			Op.SiteGetter,
			Op.SiteTurn,
			Op.SiteKept,
			// With the poll and the next chunk out of line.
			Op.CountsBelow,
		],
	],
	[
		144,
		[
			Op.GetNamed,
			Op.GuardedCallValue,
			Op.GuardedCallMethod,
			Op.CodeUnit,
			Op.TryCopyBytes,
		],
	],
	[176, [Op.SetNamed, Op.SetNamedSloppy, Op.Not, Op.PresentElement]],
	[560, [Op.GetElement, Op.SetElement, Op.SetElementSloppy, Op.UnitElement]],
] as const)
	for (const op of ops) BYTES[op] = bytes;

/** Whether an operation's code converts its operands unless they are Numbers. */
export function converts(op: number): boolean {
	return (
		(isBinary(op) && op !== Op.StrictEq && op !== Op.StrictNe) ||
		op === Op.Neg ||
		op === Op.BitNot ||
		op === Op.ToNumber
	);
}

/** Whether an operation leaves 32 bits, which a bitwise one takes from it as they are. */
export function givesInteger(op: number): boolean {
	return isBitwise(op) || op === Op.BitNot;
}

const NUMBER_CONVERSION_BYTES = 52;
const BOXED_CONVERSION_BYTES = 76;
const NUMBER_BYTES = BYTES.slice();
for (let op = 0; op <= LAST_OP; op++) {
	if (!converts(op)) continue;
	if (isComparison(op)) {
		BYTES[op] = 72;
		NUMBER_BYTES[op] = 16;
	} else if (givesInteger(op)) {
		const operands = op === Op.BitNot ? 1 : 2;
		BYTES[op] = 8 + BOXED_CONVERSION_BYTES * operands;
		NUMBER_BYTES[op] = 8 + NUMBER_CONVERSION_BYTES * operands;
	} else {
		BYTES[op] = 160;
		NUMBER_BYTES[op] = 48;
	}
}

/**
 * The code of an operation, `numeric` when all its operands are known to be Numbers. Of the
 * operands, `integers` are a number or what an operation leaves that `givesInteger`. That
 * can still be a BigInt, which is so rare that it doesn't count.
 */
export function operationBytes(op: number, numeric: boolean, integers = 0): number {
	const base = (numeric ? NUMBER_BYTES : BYTES)[op]!;
	return integers !== 0 && givesInteger(op)
		? base - (numeric ? NUMBER_CONVERSION_BYTES : BOXED_CONVERSION_BYTES) * integers
		: base;
}

// Knowing that a bitwise operand is an integer can only reduce its estimate.
const MOST_OPERATION_BYTES = BYTES.reduce(
	(most, bytes, op) => Math.max(most, bytes, NUMBER_BYTES[op]!),
	0,
);

/** How many operands of an operation `operationBytes` takes for integers. */
export function integersIn(ir: FamilyIr, index: number): number {
	const op = ir.op[index]!;
	if (!givesInteger(op)) return 0;
	const left = ir.op[ir.a[index]!]!;
	const right = op === Op.BitNot ? Op.Undefined : ir.op[ir.b[index]!]!;
	return (
		Number(left === Op.Number || givesInteger(left)) +
		Number(right === Op.Number || givesInteger(right))
	);
}

/** The code of a family, as far as its operations tell without solving its types. */
export function familyBytes(ir: FamilyIr): number {
	let bytes = knownBytes.get(ir);
	if (bytes === undefined) knownBytes.set(ir, (bytes = sumOfBytes(ir)));
	return bytes;
}

/** Each pass that adds code asks what the ones before it left. */
const knownBytes = new WeakMap<FamilyIr, number>();

function sumOfBytes(ir: FamilyIr): number {
	const isNumber = new Uint8Array(ir.length);
	let bytes = FRAME_BYTES;
	for (let index = 0; index < ir.length; index++) {
		const op = ir.op[index]!;
		const numeric =
			converts(op) &&
			isNumber[ir.a[index]!] === 1 &&
			(!isBinary(op) || isNumber[ir.b[index]!] === 1);
		if ((numeric && !isComparison(op)) || kindsByOperation(ir, index) === Type.number)
			isNumber[index] = 1;
		bytes += operationBytes(op, numeric, integersIn(ir, index));
	}
	return bytes;
}

export interface Growth {
	readonly operations: number;
	readonly bytes: number;
}

/**
 * What copies of other functions, the loops of callbacks and guards in front of runtime
 * calls may add to a family together: a share of it as it was lowered, in operations and
 * in their code, or a few operations of the usual size. All operations count, also those
 * that leave no code, and so does what stays behind a guard.
 */
export function growthLimit(
	ir: FamilyIr,
	{ growth }: Pick<LimitsProfile, "growth">,
	loops = hasLoop(ir),
): Growth {
	const minimum = (loops ? growth.looping : growth.least) * MEAN_BYTES;
	const most = FRAME_BYTES + ir.length * MOST_OPERATION_BYTES;
	// The estimate matters only when its share can exceed the fixed allowance.
	const bytes =
		Math.floor((most * growth.percent) / 100) <= minimum
			? minimum
			: Math.max(minimum, Math.floor((familyBytes(ir) * growth.percent) / 100));
	return { operations: shareOf(growth, ir.length, loops), bytes };
}

/** What is left of `growth` for a pass that may take no more than `most`, found as it asks. */
export function growthWithin(growth: Growth, most: () => Growth): Growth {
	let found: Growth | undefined;
	const limit = () => (found ??= most());
	return {
		get operations() {
			return Math.min(growth.operations, limit().operations);
		},
		get bytes() {
			return Math.min(growth.bytes, limit().bytes);
		},
	};
}

/** What is left for a family without a loop once a copied body gave it one. */
export function growthWithLoop(
	{ operations, bytes }: Growth,
	{ growth }: LimitsProfile,
): Growth {
	const more = growth.looping - growth.least;
	return { operations: operations + more, bytes: bytes + more * MEAN_BYTES };
}

/**
 * What is left of the growth of a family after each `[before, after]` of a pass that adds code.
 * It is found when it is first asked for, since few families have anything to spend it on.
 */
export function growthLeft(
	growth: Growth,
	passes: ReadonlyArray<readonly [before: FamilyIr, after: FamilyIr]>,
): Growth {
	const grown = passes.filter(([before, after]) => before !== after);
	if (grown.length === 0) return growth;
	let operations: number | undefined;
	let bytes: number | undefined;
	return {
		get operations() {
			return (operations ??= grown.reduce(
				(left, [before, after]) =>
					Math.max(0, left - Math.max(0, after.length - before.length)),
				growth.operations,
			));
		},
		get bytes() {
			return (bytes ??= grown.reduce(
				(left, [before, after]) =>
					Math.max(0, left - Math.max(0, familyBytes(after) - familyBytes(before))),
				growth.bytes,
			));
		},
	};
}

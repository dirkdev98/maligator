import { readCopyBody } from "./copies.ts";
import type { CopyableBody } from "./copies.ts";
import { constantValue, foldBinary, foldUnary } from "./folding.ts";
import type { ConstantValue } from "./folding.ts";
import { isConstant, Op } from "./ir.ts";
import type { FamilyIr } from "./ir.ts";
import { runtime } from "./runtime-operations.ts";

const CHAR_CODE_AT = runtime("stringCharCodeAtCall");
const TO_NUMERIC = runtime("toNumeric");
const NUMERIC_UPDATE = runtime("numericUpdate");
const CODE_UNIT = Symbol();

export const UNRESOLVED = Symbol();
export const MAX_PREPARED_ITEMS = 32_768;

export type ViewSequence = ReadonlyArray<ConstantValue>;
type Value = ConstantValue | ViewSequence | typeof UNRESOLVED | typeof CODE_UNIT;

export function isPrimitive(value: Value): value is ConstantValue {
	return typeof value !== "symbol" && (typeof value !== "object" || value === null);
}

export function literal(ir: FamilyIr, index: number): ConstantValue | typeof UNRESOLVED {
	const op = ir.op[index]!;
	const a = ir.a[index]!;
	if (op === Op.String) return ir.names[a]!;
	if (!isConstant(op)) return UNRESOLVED;
	return constantValue(op, op === Op.Number ? ir.constants[a]! : a);
}

export function readCallback(
	body: CopyableBody,
	charge: (units: number) => boolean,
): (args: ReadonlyArray<Value>) => ConstantValue | typeof UNRESOLVED {
	const ir = readCopyBody(body);
	return (args) => evaluate(ir, args, charge);
}

interface Fill {
	readonly root: number;
	readonly block: number;
	readonly exit: number;
	readonly output: Array<ConstantValue>;
}

export function evaluateFill(
	ir: FamilyIr,
	root: number,
	block: number,
	exit: number,
	length: number,
	charge: (units: number) => boolean,
): ViewSequence | undefined {
	if (!charge(length + root)) return undefined;
	const output = new Array<ConstantValue>(length).fill(0);
	return evaluate(ir, [], charge, { root, block, exit, output }) === true
		? output
		: undefined;
}

function evaluate(
	ir: FamilyIr,
	args: ReadonlyArray<Value>,
	charge: (units: number) => boolean,
	fill?: Fill,
): ConstantValue | typeof UNRESOLVED {
	const values = new Array<Value>(ir.length).fill(UNRESOLVED);
	let incoming: ReadonlyArray<Value> = [];
	let block = fill?.block ?? ir.entry;
	let remaining = fill === undefined ? 512 : MAX_PREPARED_ITEMS * 16;
	if (fill !== undefined) {
		for (let index = 0; index < fill.root; index++) values[index] = literal(ir, index);
		values[fill.root] = fill.output;
	}
	while (remaining > 0) {
		const start = ir.blockStart[block]!;
		const end = ir.blockStart[block + 1]!;
		let next = -1;
		for (
			let index = fill?.block === block ? fill.root + 1 : start;
			index < end;
			index++
		) {
			if (--remaining < 0 || !charge(1)) return UNRESOLVED;
			const op = ir.op[index]!;
			const a = ir.a[index]!;
			const b = ir.b[index]!;
			const c = ir.c[index]!;
			const left = values[a]!;
			const right = values[b]!;
			let value: Value;
			if (isConstant(op) || op === Op.String) {
				value = literal(ir, index);
			} else if (op >= Op.Add && op <= Op.StrictNe) {
				if (!isPrimitive(left) || !isPrimitive(right)) return UNRESOLVED;
				const units =
					(typeof left === "string" ? left.length : 16) +
					(typeof right === "string" ? right.length : 16);
				if (units > MAX_PREPARED_ITEMS || (units > 32 && !charge(units)))
					return UNRESOLVED;
				value = foldBinary(op, left, right);
			} else {
				switch (op) {
					case Op.Param:
						value = args[a];
						break;
					case Op.Phi:
						value = incoming[index - start]!;
						break;
					case Op.Neg:
					case Op.Not:
					case Op.BitNot:
					case Op.ToNumber:
					case Op.ToString:
					case Op.IsNullish:
					case Op.TypeofIs:
						if (!isPrimitive(left)) return UNRESOLVED;
						if (typeof left === "string" && left.length > 16 && !charge(left.length))
							return UNRESOLVED;
						value = foldUnary(op, left, b, c);
						break;
					case Op.GetNamed: {
						const name = ir.names[b]!;
						if (name === "length" && (typeof left === "string" || Array.isArray(left)))
							value = left.length;
						else if (name === "charCodeAt" && typeof left === "string") value = CODE_UNIT;
						else return UNRESOLVED;
						break;
					}
					case Op.GetElement: {
						if (
							(typeof left !== "string" && !Array.isArray(left)) ||
							left === fill?.output
						)
							return UNRESOLVED;
						if (typeof right !== "number" && typeof right !== "string") return UNRESOLVED;
						const offset = Number(right);
						if (
							!Number.isInteger(offset) ||
							String(offset) !== String(right) ||
							offset < 0 ||
							offset >= left.length
						)
							return UNRESOLVED;
						value = left[offset] as ConstantValue;
						break;
					}
					case Op.SetElement:
					case Op.SetElementSloppy: {
						const stored = values[c]!;
						if (
							fill === undefined ||
							a !== fill.root ||
							typeof right !== "number" ||
							!Number.isInteger(right) ||
							right < 0 ||
							right >= fill.output.length ||
							!isPrimitive(stored)
						)
							return UNRESOLVED;
						fill.output[right] = stored;
						value = stored;
						break;
					}
					case Op.Runtime: {
						const first = values[ir.operands[b]!]!;
						const second = values[ir.operands[b + 1]!]!;
						if (
							a === CHAR_CODE_AT &&
							c === 3 &&
							first === CODE_UNIT &&
							typeof second === "string"
						) {
							const offset = values[ir.operands[b + 2]!]!;
							if (!isPrimitive(offset)) return UNRESOLVED;
							value = second.charCodeAt(Number(offset));
						} else if (a === TO_NUMERIC && c === 1 && isPrimitive(first)) {
							value = Number(first);
						} else if (
							a === NUMERIC_UPDATE &&
							c === 2 &&
							typeof first === "number" &&
							typeof second === "number"
						) {
							value = first + second;
						} else return UNRESOLVED;
						break;
					}
					case Op.Jump:
						if (!charge(c)) return UNRESOLVED;
						incoming = Array.from(
							ir.operands.subarray(b, b + c),
							(input) => values[input]!,
						);
						next = a;
						break;
					case Op.Branch:
						if (!isPrimitive(left)) return UNRESOLVED;
						next = left ? b : c;
						break;
					case Op.Return:
						return fill === undefined && c === 0 && isPrimitive(left) ? left : UNRESOLVED;
					default:
						return UNRESOLVED;
				}
			}
			if (next >= 0) break;
			if (value! === UNRESOLVED) return UNRESOLVED;
			values[index] = value!;
		}
		if (next < 0) return UNRESOLVED;
		if (fill !== undefined) {
			if (next === fill.exit) return true;
			if (next <= fill.block || next >= fill.exit) return UNRESOLVED;
		}
		block = next;
	}
	return UNRESOLVED;
}

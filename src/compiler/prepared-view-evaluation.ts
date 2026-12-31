import { readCopyBody } from "./copies.ts";
import type { CopyableBody } from "./copies.ts";
import type { ConstantValue } from "./folding.ts";
import { evaluatePrimitive, isPrimitive, literal } from "./initializers/primitive.ts";
import { UNRESOLVED, walkInitialization } from "./initializers/walk.ts";
import { Op } from "./ir.ts";
import type { FamilyIr } from "./ir.ts";
import { runtime } from "./runtime-operations.ts";

const CHAR_CODE_AT = runtime("stringCharCodeAtCall");
const TO_NUMERIC = runtime("toNumeric");
const NUMERIC_UPDATE = runtime("numericUpdate");
const CODE_UNIT = Symbol();

export { isPrimitive, literal, UNRESOLVED };
export const MAX_PREPARED_ITEMS = 32_768;

export type ViewSequence = ReadonlyArray<ConstantValue>;
type Value = ConstantValue | ViewSequence | typeof CODE_UNIT;
type Slot = Value | typeof UNRESOLVED;

export function readCallback(
	body: CopyableBody,
	charge: (units: number) => boolean,
): (args: ReadonlyArray<Slot>) => ConstantValue | typeof UNRESOLVED {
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
	args: ReadonlyArray<Slot>,
	charge: (units: number) => boolean,
	fill?: Fill,
): ConstantValue | typeof UNRESOLVED {
	const values = new Array<Slot>(ir.length).fill(UNRESOLVED);
	let remaining = fill === undefined ? 512 : MAX_PREPARED_ITEMS * 16;
	if (fill !== undefined) {
		for (let index = 0; index < fill.root; index++) values[index] = literal(ir, index);
		values[fill.root] = fill.output;
	}
	const result = walkInitialization<Value>(
		ir,
		{
			values,
			first: fill === undefined ? undefined : { block: fill.block, index: fill.root + 1 },
			charge: (units) => (remaining -= units) >= 0 && charge(units),
			branch: (value) => (isPrimitive(value) ? Boolean(value) : UNRESOLVED),
			take:
				fill === undefined
					? undefined
					: (next) => {
							if (next === fill.exit) return "stop";
							return next <= fill.block || next >= fill.exit ? "reject" : "enter";
						},
			complete: () => true,
		},
		(index): Slot => {
			if (index === -1) return true;
			const op = ir.op[index]!;
			const a = ir.a[index]!;
			const b = ir.b[index]!;
			const c = ir.c[index]!;
			const left = values[a]!;
			const right = values[b]!;
			const constant = literal(ir, index);
			if (constant !== UNRESOLVED) return constant;
			let value: Slot;
			switch (op) {
				case Op.Param:
					value = args[a];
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
					if ((typeof left !== "string" && !Array.isArray(left)) || left === fill?.output)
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
				case Op.Return:
					return fill === undefined && c === 0 && isPrimitive(left) ? left : UNRESOLVED;
				default:
					return evaluatePrimitive(
						op,
						left,
						right,
						b,
						c,
						(units) => units <= MAX_PREPARED_ITEMS && charge(units),
					);
			}
			return value;
		},
	);
	return isPrimitive(result) ? result : UNRESOLVED;
}

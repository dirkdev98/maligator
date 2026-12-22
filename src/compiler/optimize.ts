import { FamilyAnalysis } from "./analysis.ts";
import {
	compact,
	definesValue,
	forEachValueOperand,
	GlobalRead,
	isBinary,
	isComparison,
	isTerminator,
	literalCodeUnit,
	MATH_INTRINSICS,
	mayThrow,
	Op,
	RUNTIME,
	toGraph,
} from "./ir.ts";
import type { FamilyIr } from "./ir.ts";
import { Type } from "./types.ts";

/** A compile-time JavaScript value: a primitive that is no symbol or BigInt. */
export type ConstantValue = number | boolean | undefined | null | string;

export interface OptimizeOptions {
	/** The value of each `constantRefs` entry, when facts resolved it. */
	readonly constants?: ReadonlyArray<ConstantValue>;
}

const TOP = 0;
const CONSTANT = 1;
const BOTTOM = 2;

// Match the native string index limit and Number formatter's buffer.
const MAX_STRING_LENGTH = 0x7fff_ffff;
const MAX_NUMBER_TEXT_LENGTH = 32;

/**
 * Folds and simplifies one family, then fuses the operations that have a combined
 * form. Each pass asks the analysis of its own input, and one that changes nothing
 * leaves that analysis to the next.
 */
export function optimize(ir: FamilyIr, options: OptimizeOptions = {}): FamilyIr {
	let analysis = FamilyAnalysis.begin(ir, "optimize");
	for (const pass of [propagateConstants, fuseMathCalls, fuseCodeUnits])
		analysis = analysis.replace(pass(analysis, options));
	analysis.handOver();
	return analysis.ir;
}

/**
 * Sparse conditional constant propagation followed by dead-code removal, in one
 * forward pass over executable blocks and one backward liveness sweep. A branch on a
 * constant keeps only its taken edge, so `false ? a : 0` folds to 0 and the read of
 * `a` disappears with its block. Folding evaluates the operation with JavaScript's
 * own semantics, so NaN, -0 and coercions of booleans and undefined stay exact.
 */
function propagateConstants(
	analysis: FamilyAnalysis,
	options: OptimizeOptions,
): FamilyIr {
	const { ir, blockOf: block } = analysis;
	const state = new Uint8Array(ir.length);
	const value = new Array<ConstantValue>(ir.length);
	const executable = new Uint8Array(ir.blocks);

	const phisOf = (target: number) => {
		const phis: Array<number> = [];
		for (
			let index = ir.blockStart[target]!;
			index < ir.blockStart[target + 1]!;
			index++
		) {
			if (ir.op[index] !== Op.Phi) break;
			phis.push(index);
		}
		return phis;
	};

	const blockWork: Array<number> = [];
	const valueWork: Array<number> = [];
	const lower = (index: number, nextState: number, nextValue?: ConstantValue) => {
		if (state[index] === BOTTOM) return;
		if (nextState === CONSTANT && state[index] === CONSTANT) {
			if (sameValue(value[index], nextValue)) return;
			nextState = BOTTOM;
		}
		if (nextState === state[index]) return;
		state[index] = nextState;
		value[index] = nextValue;
		valueWork.push(index);
	};
	const reach = (target: number) => {
		if (executable[target] === 1) {
			for (const phi of phisOf(target)) evaluatePhi(phi);
			return;
		}
		executable[target] = 1;
		blockWork.push(target);
	};
	const evaluatePhi = (phi: number) => {
		const { phiStart, phiValues, phiJumps } = analysis.phis;
		let merged = TOP;
		let mergedValue: ConstantValue;
		for (let entry = phiStart[phi]!; entry < phiStart[phi + 1]!; entry++) {
			if (executable[block[phiJumps[entry]!]!] === 0) continue;
			const input = phiValues[entry]!;
			const inputState = state[input]!;
			if (inputState === TOP) continue;
			if (inputState === BOTTOM) {
				merged = BOTTOM;
				break;
			}
			if (merged === TOP) {
				merged = CONSTANT;
				mergedValue = value[input];
			} else if (!sameValue(mergedValue, value[input])) {
				merged = BOTTOM;
				break;
			}
		}
		if (merged !== TOP) lower(phi, merged, mergedValue);
	};
	const evaluate = (index: number) => {
		const op = ir.op[index]!;
		const a = ir.a[index]!;
		switch (op) {
			case Op.Phi:
				evaluatePhi(index);
				return;
			case Op.Number:
				lower(index, CONSTANT, ir.constants[a]);
				return;
			case Op.Boolean:
				lower(index, CONSTANT, a === 1);
				return;
			case Op.Undefined:
				lower(index, CONSTANT, undefined);
				return;
			case Op.String:
				lower(index, CONSTANT, ir.names[a]);
				return;
			case Op.Null:
				lower(index, CONSTANT, null);
				return;
			case Op.ConstantRead: {
				const known = options.constants;
				if (known !== undefined && a < known.length) lower(index, CONSTANT, known[a]);
				else lower(index, BOTTOM);
				return;
			}
			case Op.Neg:
			case Op.Not:
			case Op.ToNumber:
			case Op.ToString:
			case Op.IsNullish:
			case Op.BitNot: {
				const operandState = state[a]!;
				if (operandState === TOP) return;
				if (operandState === BOTTOM) lower(index, BOTTOM);
				else lower(index, CONSTANT, foldUnary(op, value[a]));
				return;
			}
			case Op.Runtime: {
				const name = RUNTIME[a]!.name;
				const first = ir.operands[ir.b[index]!]!;
				if (name === "toNumeric") {
					if (state[first] === CONSTANT) lower(index, CONSTANT, Number(value[first]));
					else if (state[first] === BOTTOM) lower(index, BOTTOM);
				} else if (name === "numericUpdate") {
					const unit = ir.operands[ir.b[index]! + 1]!;
					if (state[first] === TOP || state[unit] === TOP) return;
					if (state[first] === CONSTANT && state[unit] === CONSTANT)
						lower(index, CONSTANT, Number(value[first]) + Number(value[unit]));
					else lower(index, BOTTOM);
				} else if (name === "templatePart") {
					if (state[first] === CONSTANT) {
						const part = value[first];
						lower(index, CONSTANT, typeof part === "number" ? part : String(part));
					} else if (state[first] === BOTTOM) lower(index, BOTTOM);
				} else if (name === "templateLength" || name === "templateConcat") {
					const start = ir.b[index]!;
					const inputs = ir.operands.subarray(start, start + ir.c[index]!);
					if (inputs.some((input) => state[input] === BOTTOM)) lower(index, BOTTOM);
					else if (inputs.every((input) => state[input] === CONSTANT)) {
						if (name === "templateLength") {
							const length =
								Number(value[first]) +
								String(value[inputs[1]!]).length +
								Number(value[inputs[2]!]);
							if (length <= MAX_STRING_LENGTH) lower(index, CONSTANT, length);
							else lower(index, BOTTOM);
						} else {
							const parts = Array.from(inputs, (input) => String(value[input]));
							try {
								lower(index, CONSTANT, parts.join(""));
							} catch (error) {
								// The compiler host may have a lower string limit than the runtime.
								if (!(error instanceof RangeError)) throw error;
								lower(index, BOTTOM);
							}
						}
					}
				} else lower(index, BOTTOM);
				return;
			}
			case Op.Jump:
				reach(ir.a[index]!);
				return;
			case Op.Branch: {
				const condition = state[a]!;
				if (condition === TOP) return;
				if (condition === CONSTANT) {
					reach(value[a] ? ir.b[index]! : ir.c[index]!);
				} else {
					reach(ir.b[index]!);
					reach(ir.c[index]!);
				}
				return;
			}
			case Op.Check:
				reach(ir.b[index]!);
				reach(ir.c[index]!);
				return;
			default:
				if (isBinary(op)) {
					const b = ir.b[index]!;
					if (state[a] === TOP || state[b] === TOP) return;
					if (state[a] === BOTTOM || state[b] === BOTTOM) lower(index, BOTTOM);
					else lower(index, CONSTANT, foldBinary(op, value[a], value[b]));
					return;
				}
				if (definesValue(op)) lower(index, BOTTOM);
		}
	};

	executable[0] = 1;
	blockWork.push(0);
	while (blockWork.length > 0 || valueWork.length > 0) {
		while (blockWork.length > 0) {
			const current = blockWork.pop()!;
			for (
				let index = ir.blockStart[current]!;
				index < ir.blockStart[current + 1]!;
				index++
			)
				evaluate(index);
		}
		while (valueWork.length > 0 && blockWork.length === 0) {
			const changed = valueWork.pop()!;
			const { userStart, users } = analysis.uses;
			for (let use = userStart[changed]!; use < userStart[changed + 1]!; use++) {
				const user = users[use]!;
				if (executable[block[user]!] === 0) continue;
				if (ir.op[user] === Op.Jump) {
					for (const phi of phisOf(ir.a[user]!)) evaluatePhi(phi);
				} else evaluate(user);
			}
		}
	}

	return rewrite(analysis, state, value, executable, phisOf);
}

function rewrite(
	analysis: FamilyAnalysis,
	state: Uint8Array,
	value: ReadonlyArray<ConstantValue>,
	executable: Uint8Array,
	phisOf: (target: number) => Array<number>,
): FamilyIr {
	const { ir, blockOf: block } = analysis;
	const reachable = (index: number) => executable[block[index]!] === 1;
	const typeOf = (index: number) => analysis.types[index]!;

	const primitive = primitiveValues(
		analysis,
		(index) => state[index] === CONSTANT,
		reachable,
	);
	// A numeric substitution needs no prefix check if all preceding parts are bounded.
	const templateLengthBounds = new Map<number, number>();
	for (let index = 0; index < ir.length; index++) {
		if (ir.op[index] !== Op.Runtime || RUNTIME[ir.a[index]!]!.name !== "templateLength")
			continue;
		const start = ir.b[index]!;
		const prefix = ir.operands[start]!;
		const part = ir.operands[start + 1]!;
		const quasi = ir.operands[start + 2]!;
		const prefixBound =
			state[prefix] === CONSTANT
				? Number(value[prefix])
				: templateLengthBounds.get(prefix);
		if (prefixBound === undefined || state[quasi] !== CONSTANT) continue;
		const source =
			ir.op[part] === Op.Runtime && RUNTIME[ir.a[part]!]!.name === "templatePart"
				? ir.operands[ir.b[part]!]!
				: part;
		const partBound =
			state[part] === CONSTANT
				? String(value[part]).length
				: typeOf(source) === Type.number
					? MAX_NUMBER_TEXT_LENGTH
					: MAX_STRING_LENGTH;
		const bound = prefixBound + partBound + Number(value[quasi]);
		if (bound <= MAX_STRING_LENGTH) templateLengthBounds.set(index, bound);
	}
	const hasEffect = (index: number): boolean => {
		const op = ir.op[index]!;
		switch (op) {
			// A `MathCall`'s fallback calls whatever `Math` holds then.
			case Op.MathCall:
			case Op.Call:
			case Op.CallValue:
			case Op.CallMethod:
			case Op.CaptureStore:
			case Op.Destructure:
			case Op.ModuleRead:
			case Op.ModuleInitialize:
			case Op.ModuleAssign:
				return true;
			case Op.Runtime: {
				const name = RUNTIME[ir.a[index]!]!.name;
				if (name === "templateLength")
					return state[index] !== CONSTANT && !templateLengthBounds.has(index);
				return (
					state[index] !== CONSTANT ||
					(name !== "toNumeric" &&
						name !== "numericUpdate" &&
						name !== "templatePart" &&
						name !== "templateConcat")
				);
			}
			case Op.ConstantRead:
				return (
					ir.constantRefs[ir.a[index]!]!.specifier !== null && state[index] !== CONSTANT
				);
			// Taking the exception ends it, even where nothing reads the value.
			case Op.Exception:
				return true;
			// A suspension lets other jobs run before the body continues.
			case Op.Await:
				return true;
			// Each may run a getter, setter or conversion, or throw.
			case Op.Global:
			case Op.SetGlobal:
			case Op.GetNamed:
			case Op.SetNamed:
			case Op.SetNamedSloppy:
			case Op.GetElement:
			case Op.UnitElement:
			case Op.SetElement:
			case Op.SetElementSloppy:
			case Op.PropertyKey:
				return true;
			case Op.Neg:
			case Op.ToNumber:
			case Op.ToString:
			case Op.BitNot:
				return primitive[ir.a[index]!] === 0;
			case Op.StrictEq:
			case Op.StrictNe:
			case Op.TypeOf:
				return false;
			default: {
				if (!isBinary(op)) return false;
				const left = ir.a[index]!;
				const right = ir.b[index]!;
				if (primitive[left] === 0 || primitive[right] === 0) return true;
				// A concatenation past the string length limit throws a RangeError, so it
				// stays even when nothing reads it. A folded one already produced its value.
				return (
					op === Op.Add &&
					state[index] !== CONSTANT &&
					((typeOf(left) | typeOf(right)) & Type.string) !== 0
				);
			}
		}
	};

	const graph = toGraph(ir);
	const forward: Array<number> = Array.from({ length: ir.length }, (_, index) => index);
	const find = (index: number): number => {
		while (forward[index] !== index) index = forward[index]!;
		return index;
	};
	const setConstant = (at: number, constant: ConstantValue) => {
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
			graph.constants.push(constant);
			graph.a[at] = graph.constants.length - 1;
		}
		graph.b[at] = 0;
		graph.c[at] = 0;
	};

	// Known values become constant operations. An effectful operation with a known
	// result keeps running, and its users read a constant placed right after it.
	const foldedPhis: Array<Array<number>> = Array.from({ length: ir.blocks }, () => []);
	const insertedAfter = new Map<number, number>();
	for (let index = 0; index < ir.length; index++) {
		if (!reachable(index) || state[index] !== CONSTANT) continue;
		const op = ir.op[index]!;
		if (
			op === Op.Number ||
			op === Op.Boolean ||
			op === Op.Undefined ||
			op === Op.Null ||
			op === Op.String
		)
			continue;
		if (!hasEffect(index)) {
			setConstant(index, value[index]);
			if (op === Op.Phi) foldedPhis[block[index]!]!.push(index);
			continue;
		}
		graph.op.push(Op.Undefined);
		graph.a.push(0);
		graph.b.push(0);
		graph.c.push(0);
		graph.position.push(ir.position[index]!);
		const constant = graph.op.length - 1;
		forward.push(constant);
		setConstant(constant, value[index]);
		forward[index] = constant;
		insertedAfter.set(index, constant);
	}

	// A phi whose reachable inputs are one value besides itself forwards to it.
	for (let changed = true; changed;) {
		changed = false;
		for (let target = 0; target < ir.blocks; target++) {
			if (executable[target] === 0) continue;
			for (const phi of phisOf(target)) {
				if (graph.op[phi] !== Op.Phi || find(phi) !== phi) continue;
				const { phiStart, phiValues, phiJumps } = analysis.phis;
				const end = phiStart[phi + 1]!;
				let entry = phiStart[phi]!;
				let same = -1;
				for (; entry < end; entry++) {
					if (!reachable(phiJumps[entry]!)) continue;
					const input = find(phiValues[entry]!);
					if (input === phi || input === same) continue;
					if (same !== -1) break;
					same = input;
				}
				if (same !== -1 && entry === end) {
					forward[phi] = same;
					changed = true;
				}
			}
		}
	}

	// Number-only updates use the same arithmetic and loop representation as `x += 1`.
	for (let index = 0; index < ir.length; index++) {
		const op = graph.op[index];
		if (
			(op !== Op.ToNumber && op !== Op.Runtime) ||
			!reachable(index) ||
			find(index) !== index
		)
			continue;
		if (op === Op.ToNumber) {
			if (typeOf(ir.a[index]!) === Type.number) forward[index] = find(ir.a[index]!);
		} else {
			const name = RUNTIME[ir.a[index]!]!.name;
			const input = ir.operands[ir.b[index]!]!;
			if (name === "templatePart") {
				if ((typeOf(input) & ~(Type.number | Type.string)) === 0)
					forward[index] = find(input);
				continue;
			}
			if (name !== "toNumeric" && name !== "numericUpdate") continue;
			if (typeOf(input) !== Type.number) continue;
			if (name === "toNumeric") forward[index] = find(input);
			else {
				graph.op[index] = Op.Add;
				graph.a[index] = input;
				graph.b[index] = ir.operands[ir.b[index]! + 1]!;
				graph.c[index] = 0;
			}
		}
	}

	// A literal that only serves own data-property reads cannot be observed or
	// mutated through another reference. Its fields retain the original SSA values
	// across calls, even if a field's value itself escapes.
	for (let index = 0; index < ir.length; index++) {
		if (!reachable(index) || ir.op[index] !== Op.Object) continue;
		const { userStart, users } = analysis.uses;
		const reads = users.subarray(userStart[index], userStart[index + 1]);
		if (reads.length === 0 || !reads.every((use) => ir.op[use] === Op.GetNamed)) continue;
		const literal = ir.literals[ir.a[index]!]!;
		if (literal.some(({ kind }) => kind !== "data")) continue;
		const fields = new Map<string, number>();
		literal.forEach(({ name }, field) =>
			fields.set(name, ir.operands[ir.b[index]! + field]!),
		);
		if (!reads.every((use) => fields.has(ir.names[ir.b[use]!]!))) continue;
		for (const use of reads) forward[use] = fields.get(ir.names[ir.b[use]!]!)!;
	}

	// Backward liveness from effects and terminators. A jump argument is read only
	// through the phi it feeds, so a dead phi takes its inputs with it.
	const live = new Uint8Array(graph.op.length);
	const work: Array<number> = [];
	const markLive = (index: number) => {
		const resolved = find(index);
		if (live[resolved] === 1) return;
		live[resolved] = 1;
		work.push(resolved);
	};
	for (let index = 0; index < ir.length; index++) {
		if (!reachable(index)) continue;
		const op = ir.op[index]!;
		if (
			isTerminator(op) ||
			(hasEffect(index) &&
				(op !== Op.Runtime || graph.op[index] !== Op.Add) &&
				(find(index) === index || insertedAfter.has(index)))
		) {
			live[index] = 1;
			work.push(index);
		}
	}
	while (work.length > 0) {
		const index = work.pop()!;
		if (index >= ir.length) continue;
		const op = graph.op[index]!;
		if (op === Op.Jump) continue;
		if (op === Op.Phi) {
			const { phiStart, phiValues, phiJumps } = analysis.phis;
			for (let entry = phiStart[index]!; entry < phiStart[index + 1]!; entry++)
				if (reachable(phiJumps[entry]!)) markLive(phiValues[entry]!);
			continue;
		}
		if (op === Op.Branch && state[ir.a[index]!] === CONSTANT) continue;
		forEachValueOperand(graph, index, (operand) => markLive(operand));
	}

	const keptPhi = (phi: number) =>
		graph.op[phi] === Op.Phi && find(phi) === phi && live[phi] === 1;
	for (let target = 0; target < ir.blocks; target++) {
		if (executable[target] === 0) continue;
		const phis = phisOf(target);
		const body: Array<number> = phis.filter(keptPhi);
		let first = ir.blockStart[target]! + phis.length;
		// Taking the pending exception must precede materializing any folded phis.
		if (ir.op[first] === Op.Exception) body.push(first++);
		for (const phi of foldedPhis[target]!) if (live[phi] === 1) body.push(phi);
		for (let index = first; index < ir.blockStart[target + 1]!; index++) {
			const op = ir.op[index]!;
			if (op === Op.Branch && state[ir.a[index]!] === CONSTANT) {
				graph.op[index] = Op.Jump;
				graph.a[index] = value[ir.a[index]!] ? ir.b[index]! : ir.c[index]!;
				graph.b[index] = 0;
				graph.c[index] = 0;
				body.push(index);
			} else if (op === Op.Jump) {
				graph.b[index] = graph.operands.length;
				phisOf(ir.a[index]!).forEach((phi, position) => {
					if (keptPhi(phi))
						graph.operands.push(find(ir.operands[ir.b[index]! + position]!));
				});
				graph.c[index] = graph.operands.length - graph.b[index]!;
				body.push(index);
			} else if (live[index] === 1) {
				body.push(index);
			}
			const constant = insertedAfter.get(index);
			if (constant !== undefined && live[constant] === 1) body.push(constant);
		}
		// A protected block whose operations can no longer throw has no exceptional
		// edge; its handler may become unreachable with it.
		const last = body[body.length - 1]!;
		if (
			graph.op[last] === Op.Check &&
			!body.some((index) => mayThrow(graph.op[index]!))
		) {
			graph.op[last] = Op.Jump;
			graph.a[last] = graph.b[last]!;
			graph.b[last] = graph.operands.length;
			graph.c[last] = 0;
		}
		graph.blocks[target] = body;
	}
	return compact(graph, find);
}

/**
 * Which values are primitives whose coercion neither runs user code nor throws:
 * numbers, booleans, undefined and strings, never a BigInt or a Symbol. A known
 * constant is one, and so is the result of a comparison, `typeof` or conversion to a
 * number. Arithmetic yields one when its operands are, since a BigInt operand gives a
 * BigInt result, and so does a phi when every input that reaches it is one.
 */
function primitiveValues(
	analysis: FamilyAnalysis,
	isKnown: (index: number) => boolean,
	reachable: (index: number) => boolean,
): Uint8Array {
	const { ir } = analysis;
	const primitive = new Uint8Array(ir.length);
	for (let index = 0; index < ir.length; index++) {
		const op = ir.op[index]!;
		primitive[index] =
			isKnown(index) ||
			op === Op.Phi ||
			op === Op.Number ||
			op === Op.Boolean ||
			op === Op.Undefined ||
			op === Op.Null ||
			op === Op.IsNullish ||
			isBinary(op) ||
			op === Op.Neg ||
			op === Op.BitNot ||
			op === Op.Not ||
			op === Op.TypeOf ||
			op === Op.ToNumber ||
			op === Op.String ||
			op === Op.ToString ||
			(op === Op.ConstantRead && ir.constantRefs[ir.a[index]!]!.specifier === null)
				? 1
				: 0;
	}
	for (let changed = true; changed;) {
		changed = false;
		for (let index = 0; index < ir.length; index++) {
			if (primitive[index] === 0 || isKnown(index)) continue;
			const op = ir.op[index]!;
			let operandsPrimitive = true;
			if (op === Op.Phi) {
				if (!reachable(index)) continue;
				const { phiStart, phiValues, phiJumps } = analysis.phis;
				for (let entry = phiStart[index]!; entry < phiStart[index + 1]!; entry++)
					if (reachable(phiJumps[entry]!) && primitive[phiValues[entry]!] === 0) {
						operandsPrimitive = false;
						break;
					}
			} else if (op === Op.Neg || op === Op.BitNot)
				operandsPrimitive = primitive[ir.a[index]!] === 1;
			// `>>>` throws for a BigInt operand, so its result is always a Number.
			else if (isBinary(op) && !isComparison(op) && op !== Op.ShiftRightUnsigned)
				operandsPrimitive =
					primitive[ir.a[index]!] === 1 && primitive[ir.b[index]!] === 1;
			if (!operandsPrimitive) {
				primitive[index] = 0;
				changed = true;
			}
		}
	}
	return primitive;
}

/**
 * Forms a `MathCall` from `Math.name(...args)`: a global read of `Math`, a member
 * read on it and a method call of that member with `Math` as the receiver, all in
 * one block and read by nothing else. Every operation between the global read and
 * the call must be unable to run code or throw, so reading `Math` and the member
 * at the call instead, as the `MathCall` fallback does, is unobservable; JavaScript
 * reads the member before it evaluates the arguments.
 */
function fuseMathCalls(analysis: FamilyAnalysis): FamilyIr {
	const { ir } = analysis;
	const mathName = ir.names.indexOf("Math");
	if (mathName < 0 || !ir.op.includes(Op.CallMethod)) return ir;
	const block = analysis.blockOf;
	const readCount = (value: number) => {
		const { userStart } = analysis.uses;
		return userStart[value + 1]! - userStart[value]!;
	};
	const primitive = primitiveValues(
		analysis,
		// The rewrite before this left every constant as its own operation.
		() => false,
		() => true,
	);
	const pure = (index: number): boolean => {
		const op = ir.op[index]!;
		if (
			op === Op.Number ||
			op === Op.Boolean ||
			op === Op.Undefined ||
			op === Op.Null ||
			op === Op.Not ||
			op === Op.IsNullish ||
			op === Op.TypeOf
		)
			return true;
		if (op === Op.StrictEq || op === Op.StrictNe) return true;
		if (isBinary(op))
			return primitive[ir.a[index]!] === 1 && primitive[ir.b[index]!] === 1;
		if (op === Op.Neg || op === Op.ToNumber || op === Op.BitNot)
			return primitive[ir.a[index]!] === 1;
		return false;
	};

	const fused: Array<{
		global: number;
		member: number;
		call: number;
		intrinsic: number;
	}> = [];
	for (let call = 0; call < ir.length; call++) {
		if (ir.op[call] !== Op.CallMethod) continue;
		const member = ir.a[call]!;
		const global = ir.operands[ir.b[call]!]!;
		if (
			ir.op[member] !== Op.GetNamed ||
			ir.op[global] !== Op.Global ||
			ir.a[global] !== mathName ||
			ir.b[global] !== GlobalRead.strict ||
			ir.a[member] !== global ||
			block[member] !== block[call] ||
			block[global] !== block[call] ||
			readCount(member) !== 1 ||
			readCount(global) !== 2
		)
			continue;
		const name = ir.names[ir.b[member]!];
		const intrinsic = MATH_INTRINSICS.findIndex((entry) => entry.name === name);
		if (intrinsic < 0 || ir.c[call]! - 1 < MATH_INTRINSICS[intrinsic]!.arity) continue;
		let between = true;
		for (let index = global + 1; index < call && between; index++)
			between = index === member || pure(index);
		if (between) fused.push({ global, member, call, intrinsic });
	}
	if (fused.length === 0) return ir;

	const graph = toGraph(ir);
	const removed = new Set<number>();
	for (const { global, member, call, intrinsic } of fused) {
		graph.op[call] = Op.MathCall;
		graph.a[call] = intrinsic;
		graph.b[call] = ir.b[call]! + 1;
		graph.c[call] = ir.c[call]! - 1;
		removed.add(global).add(member);
	}
	for (let index = 0; index < graph.blocks.length; index++)
		graph.blocks[index] = graph.blocks[index]!.filter((op) => !removed.has(op));
	return compact(graph);
}

/**
 * Compares a string's characters by code unit: a `GetElement` that strict equality
 * compares with a one-unit literal, as `text[index] === "*"` does, first reads the
 * unit with `CodeUnit`, its comparisons test that unit, and the read becomes a
 * `UnitElement`. Scanning loops then never look up or compare one-unit strings. A
 * read that is not an in-range string index yields -1, and the read and comparisons
 * run as before, so getters and receivers of any kind keep their semantics. Reads
 * whose receiver cannot be a string or whose key cannot be a Number stay as they are,
 * and so does a comparison after a suspension, which saves the element but no unit.
 */
function fuseCodeUnits(analysis: FamilyAnalysis): FamilyIr {
	const { ir } = analysis;
	if (!ir.op.includes(Op.GetElement)) return ir;
	const awaits = ir.op.includes(Op.Await);
	let suspends: ReturnType<typeof suspensionBetween> | undefined;
	const comparisons = new Map<number, Array<{ index: number; unit: number }>>();
	for (let index = 0; index < ir.length; index++) {
		const op = ir.op[index]!;
		if (op !== Op.StrictEq && op !== Op.StrictNe) continue;
		for (const [read, literal] of [
			[ir.a[index]!, ir.b[index]!],
			[ir.b[index]!, ir.a[index]!],
		] as const) {
			const unit = literalCodeUnit(ir, literal);
			if (
				ir.op[read] !== Op.GetElement ||
				unit === undefined ||
				(analysis.types[ir.a[read]!]! & Type.string) === 0 ||
				(analysis.types[ir.b[read]!]! & Type.number) === 0 ||
				(awaits && (suspends ??= suspensionBetween(analysis))(read, index))
			)
				continue;
			const entry = { index, unit };
			const known = comparisons.get(read);
			if (known === undefined) comparisons.set(read, [entry]);
			else known.push(entry);
			break;
		}
	}
	if (comparisons.size === 0) return ir;

	const block = analysis.blockOf;
	const graph = toGraph(ir);
	for (const [read, uses] of comparisons) {
		const codeUnit = graph.op.push(Op.CodeUnit) - 1;
		graph.a.push(ir.a[read]!);
		graph.b.push(ir.b[read]!);
		graph.c.push(0);
		graph.position.push(ir.position[read]!);
		// The unit is read right before the element, so a checked block still ends
		// at the element, its one operation that may throw.
		const body = graph.blocks[block[read]!]!;
		body.splice(body.indexOf(read), 0, codeUnit);
		graph.op[read] = Op.UnitElement;
		graph.c[read] = codeUnit;
		for (const { index, unit } of uses) {
			graph.op[index] = ir.op[index] === Op.StrictEq ? Op.UnitEq : Op.UnitNe;
			graph.a[index] = codeUnit;
			graph.b[index] = read;
			graph.c[index] = unit;
		}
	}
	return compact(graph);
}

/** Whether a path from `value` to its use at `user` passes a suspension. */
function suspensionBetween(
	analysis: FamilyAnalysis,
): (value: number, user: number) => boolean {
	const { ir, blockOf } = analysis;
	const { predecessorStart, predecessors } = analysis.predecessors;
	const suspended = new Uint8Array(ir.blocks);
	for (let index = 0; index < ir.length; index++)
		if (ir.op[index] === Op.Await) suspended[blockOf[index]!] = 1;
	return (value, user) => {
		const home = blockOf[value]!;
		if (blockOf[user] === home) return false;
		const seen = new Set([blockOf[user]!]);
		for (const block of seen)
			for (let at = predecessorStart[block]!; at < predecessorStart[block + 1]!; at++) {
				const predecessor = predecessors[at]!;
				// An await ends its block, so it follows the value in a shared one.
				if (suspended[predecessor] === 1) return true;
				if (predecessor !== home) seen.add(predecessor);
			}
		return false;
	};
}

/** SameValue: distinguishes -0 from +0 and treats NaN as equal to itself. */
export function sameValue(left: ConstantValue, right: ConstantValue): boolean {
	return Object.is(left, right);
}

export function foldUnary(op: number, operand: ConstantValue): ConstantValue {
	switch (op) {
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
			return operand === null || operand === undefined;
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
			return x ** y;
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

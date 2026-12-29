import { FamilyAnalysis, OptionalRevisits } from "./analysis.ts";
import {
	convertsSilently,
	MAX_STRING_LENGTH,
	reuseAvailableValues,
	Taken,
} from "./available.ts";
import { BUILTINS, builtinOf } from "./builtins.ts";
import { Demands } from "./demand.ts";
import { effectsOf, OBSERVABLE } from "./effects.ts";
import {
	foldBinary,
	foldBuiltin,
	foldTypeofIs,
	foldUnary,
	makeConstant,
	sameValue,
	settledByKinds,
	truthOf,
} from "./folding.ts";
import type { ConstantValue } from "./folding.ts";
import {
	definesValue,
	FamilyFlag,
	familyIr,
	forEachValueOperand,
	GlobalRead,
	hasFamilyFlag,
	hasLiterals,
	isBinary,
	isTerminator,
	lacksFamilyFlag,
	literalCodeUnit,
	mayThrow,
	Op,
	recounted,
	SHORT_LIST,
	toGraph,
} from "./ir.ts";
import type { FamilyIr, Graph } from "./ir.ts";
import { leadPastBranches } from "./known-branches.ts";
import type { FoldedRecords } from "./records.ts";
import { takeFoldedApart, takeLiteralsApart } from "./records.ts";
import { RUNTIME, runtime } from "./runtime-operations.ts";
import { kindsByOperation, kindsIn } from "./types.ts";
import { ANY, Type, TYPEOF_ANSWERS } from "./value-types.ts";

export interface OptimizeOptions {
	/** The value of each `constantRefs` entry, when facts resolved it. */
	readonly constants?: ReadonlyArray<ConstantValue>;
	/** What earlier passes left of the family's; all of it when this is its first. */
	readonly revisits?: OptionalRevisits;
	/**
	 * The bindings that a function which this one makes reads from its vector, once that is
	 * settled. A store that none of those reads goes, so functions that only hold each other
	 * go too.
	 */
	readonly readsOf?: (family: string) => ReadonlySet<string>;
}

const NO_PHIS: ReadonlyArray<number> = [];

const TOP = 0;
const CONSTANT = 1;
const BOTTOM = 2;

/** Sums of longer texts stay: a few that double take more memory than any program has text. */
const MAX_FOLDED_SUM_LENGTH = 2 ** 20;

/**
 * Leads jumps past what they decide, takes private records apart, folds and simplifies one family, then fuses the operations that have a combined
 * form. Each pass asks the analysis of its own input, and one that changes nothing
 * leaves that analysis to the next.
 */
export function optimize(ir: FamilyIr, given: OptimizeOptions = {}): FamilyIr {
	const options = { ...given, revisits: given.revisits ?? OptionalRevisits.of(ir) };
	let analysis = FamilyAnalysis.begin(ir, "optimize", options.revisits);
	for (const pass of [
		leadPastBranches,
		takeLiteralsApart,
		propagateConstants,
		fuseMathCalls,
		fuseCodeUnits,
	])
		analysis = analysis.replace(pass(analysis, options));
	analysis = countEnumerations(analysis, options);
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
export function propagateConstants(
	analysis: FamilyAnalysis,
	options: OptimizeOptions,
): FamilyIr {
	const { ir, blockOf: block } = analysis;
	const state = new Uint8Array(ir.length);
	const value = new Array<ConstantValue>(ir.length);
	const executable = new Uint8Array(ir.blocks);

	const phisOf = (target: number): ReadonlyArray<number> => {
		let index = ir.blockStart[target]!;
		if (ir.op[index] !== Op.Phi) return NO_PHIS;
		const phis: Array<number> = [];
		for (; ir.op[index] === Op.Phi; index++) phis.push(index);
		return phis;
	};

	/** The blocks whose operations were evaluated. */
	const visited = new Uint8Array(ir.blocks);
	/** Where one pass over the blocks in order is. Those that turn out to run after that wait. */
	let next = 0;
	const blockWork: Array<number> = [];
	const valueWork: Array<number> = [];
	const lower = (index: number, nextState: number, nextValue?: ConstantValue) => {
		const before = state[index];
		if (before === BOTTOM) return;
		if (nextState === CONSTANT && before === CONSTANT) {
			if (sameValue(value[index], nextValue)) return;
			nextState = BOTTOM;
		}
		if (nextState === before) return;
		state[index] = nextState;
		value[index] = nextValue;
		// What reads a value comes after it, so nothing has read one that gets its first state
		// on the pass in order, or a phi of a block that is still to come.
		const isRead =
			ir.op[index] === Op.Phi
				? visited[block[index]!] === 1
				: before !== TOP || next === ir.blocks;
		if (isRead) valueWork.push(index);
	};
	// What an operation gives on every path settles what a constant operand would.
	const lowerByKinds = (index: number) => {
		const settled = settledByKinds(ir, index, (operand) =>
			kindsOf(analysis, operand, block[index]!),
		);
		if (settled === undefined) lower(index, BOTTOM);
		else lower(index, CONSTANT, settled);
	};
	const reach = (target: number) => {
		if (executable[target] === 1) return;
		executable[target] = 1;
		if (target < next) blockWork.push(target);
	};
	/**
	 * Lowers a phi by one input, once its jump can run and whenever the input is lowered
	 * after that. What the others gave it is in its state, so nothing looks at them again.
	 */
	const receive = (phi: number, input: number) => {
		if (state[input] !== TOP) lower(phi, state[input]!, value[input]);
	};
	const evaluate = (index: number) => {
		const op = ir.op[index]!;
		const a = ir.a[index]!;
		switch (op) {
			case Op.Phi:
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
			case Op.TypeofIs:
			case Op.BitNot: {
				const operandState = state[a]!;
				if (operandState === TOP) return;
				if (operandState === BOTTOM) lowerByKinds(index);
				else if (op === Op.TypeofIs)
					lower(index, CONSTANT, foldTypeofIs(value[a], ir.b[index]!, ir.c[index]!));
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
			case Op.BuiltinCall: {
				const start = ir.b[index]!;
				const inputs = ir.operands.subarray(start, start + ir.c[index]!);
				if (inputs.some((input) => state[input] === BOTTOM)) lowerByKinds(index);
				else if (inputs.every((input) => state[input] === CONSTANT))
					lower(
						index,
						CONSTANT,
						foldBuiltin(
							BUILTINS[a]!,
							Array.from(inputs, (input) => value[input]),
						),
					);
				return;
			}
			case Op.Jump: {
				const first = ir.b[index]!;
				for (let entry = 0; entry < ir.c[index]!; entry++)
					receive(ir.blockStart[a]! + entry, ir.operands[first + entry]!);
				reach(a);
				return;
			}
			case Op.Branch: {
				if (state[a] === TOP) return;
				const truthy =
					state[a] === CONSTANT
						? Boolean(value[a])
						: truthOf(kindsOf(analysis, a, block[index]!));
				if (truthy !== false) reach(ir.b[index]!);
				if (truthy !== true) reach(ir.c[index]!);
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
					if (state[a] === BOTTOM || state[b] === BOTTOM) lowerByKinds(index);
					else if (op === Op.Add && isLongSum(value[a], value[b])) lower(index, BOTTOM);
					else lower(index, CONSTANT, foldBinary(op, value[a], value[b]));
					return;
				}
				if (definesValue(op)) lower(index, BOTTOM);
		}
	};

	const visit = (current: number) => {
		visited[current] = 1;
		for (
			let index = ir.blockStart[current]!;
			index < ir.blockStart[current + 1]!;
			index++
		)
			evaluate(index);
	};

	executable[0] = 1;
	while (next < ir.blocks) {
		const current = next++;
		if (executable[current] === 1) visit(current);
	}
	while (blockWork.length > 0 || valueWork.length > 0) {
		while (blockWork.length > 0) visit(blockWork.pop()!);
		while (valueWork.length > 0 && blockWork.length === 0) {
			const changed = valueWork.pop()!;
			const { userStart, users } = analysis.uses;
			let isPassed = false;
			for (let use = userStart[changed]!; use < userStart[changed + 1]!; use++) {
				const user = users[use]!;
				if (visited[block[user]!] === 0) continue;
				// A jump that passes much would be gone through again for each of its values.
				if (ir.op[user] === Op.Jump && ir.c[user]! > SHORT_LIST) isPassed = true;
				else evaluate(user);
			}
			if (!isPassed) continue;
			const { takerStart, takers, takerJumps } = analysis.takers;
			for (let entry = takerStart[changed]!; entry < takerStart[changed + 1]!; entry++)
				if (visited[block[takerJumps[entry]!]!] === 1) receive(takers[entry]!, changed);
		}
	}

	return rewrite(analysis, options, state, value, executable, phisOf);
}

function isLongSum(left: ConstantValue, right: ConstantValue): boolean {
	return (
		(typeof left === "string" || typeof right === "string") &&
		String(left).length + String(right).length > MAX_FOLDED_SUM_LENGTH
	);
}

/** Per block that can run: the edge that its branch always takes, a `Taken`. */
function takenEdges(
	analysis: FamilyAnalysis,
	executable: Uint8Array,
	state: Uint8Array,
	value: ReadonlyArray<ConstantValue>,
): Uint8Array {
	const { ir } = analysis;
	const taken = new Uint8Array(ir.blocks);
	for (let target = 0; target < ir.blocks; target++) {
		const last = ir.blockStart[target + 1]! - 1;
		if (ir.op[last] !== Op.Branch || executable[target] === 0) continue;
		const condition = ir.a[last]!;
		const truthy =
			state[condition] === CONSTANT
				? Boolean(value[condition])
				: truthOf(kindsOf(analysis, condition, target));
		if (truthy !== undefined) taken[target] = truthy ? Taken.truthy : Taken.falsy;
	}
	return taken;
}

function rewrite(
	analysis: FamilyAnalysis,
	{ revisits, readsOf }: OptimizeOptions,
	state: Uint8Array,
	value: ReadonlyArray<ConstantValue>,
	executable: Uint8Array,
	phisOf: (target: number) => ReadonlyArray<number>,
): FamilyIr {
	const { ir, blockOf: block } = analysis;
	const reachable = (index: number) => executable[block[index]!] === 1;
	const graph = toGraph(ir);
	const forward: Array<number> = [];
	for (let index = 0; index < ir.length; index++) forward.push(index);
	const taken = takenEdges(analysis, executable, state, value);
	const find = (index: number): number => {
		while (forward[index] !== index) index = forward[index]!;
		return index;
	};
	const isConstant = (index: number) => state[index] === CONSTANT;
	const setConstant = (at: number, constant: ConstantValue) =>
		makeConstant(graph, at, constant);

	// Known values become constant operations. Folding needs constant operands, whose
	// conversions have no effect, so nothing has to keep running for one.
	const foldedPhis = new Map<number, Array<number>>();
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
		setConstant(index, value[index]);
		if (op !== Op.Phi) continue;
		const folded = foldedPhis.get(block[index]!);
		if (folded) folded.push(index);
		else foldedPhis.set(block[index]!, [index]);
	}

	// A phi whose reachable inputs are one value besides itself forwards to it.
	for (let changed = hasFamilyFlag(ir, FamilyFlag.phis); changed;) {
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
		const op = graph.op[index]!;
		if (op >= Op.Eq && op <= Op.StrictNe) {
			if (reachable(index)) testTypeof(graph, index, find);
			continue;
		}
		if (
			(op !== Op.ToNumber && op !== Op.Runtime) ||
			!reachable(index) ||
			find(index) !== index
		)
			continue;
		if (op === Op.ToNumber) {
			// A value that is a Number only here stays boxed, and this is what unboxes it.
			if (analysis.types[ir.a[index]!] === Type.number)
				forward[index] = find(ir.a[index]!);
		} else {
			const name = RUNTIME[ir.a[index]!]!.name;
			if (name !== "templatePart" && name !== "toNumeric" && name !== "numericUpdate")
				continue;
			const input = ir.operands[ir.b[index]!]!;
			const kinds = analysis.kindsIn(input, block[index]!);
			if (name === "templatePart") {
				if ((kinds & ~(Type.number | Type.string)) === 0) forward[index] = find(input);
				continue;
			}
			if (kinds !== Type.number) continue;
			if (name === "toNumeric") forward[index] = find(input);
			else {
				graph.op[index] = Op.Add;
				graph.a[index] = input;
				graph.b[index] = ir.operands[ir.b[index]! + 1]!;
				graph.c[index] = 0;
			}
		}
	}

	const effects = new Uint8Array(ir.length);
	const ownData = reuseAvailableValues({
		analysis,
		graph,
		executable,
		taken,
		effects,
		find,
		replace: (index, by) => {
			forward[index] = by;
		},
	});

	// What kept the object of a record may be in a block that no longer runs.
	const folds = executable.includes(0) || taken.some((edge) => edge !== Taken.either);
	const records =
		folds && hasLiterals(ir)
			? takeFoldedApart(
					analysis,
					graph,
					{ executable, taken, find, isConstant },
					revisits!,
				)
			: undefined;
	const fieldPhis = new Map(records?.phis.map((phi) => [phi.phi, phi]));
	const fieldConstants = records?.constants ?? [];
	for (const value of [...fieldPhis.keys(), ...fieldConstants]) forward[value] = value;
	for (const index of records?.removed ?? []) effects[index] = 0;
	for (const [read, by] of records?.reads ?? []) forward[read] = by;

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
	/** By vector and binding: the stores that wait for a function that reads them. */
	const stores = new Map<number, Map<string, Array<number>>>();
	for (let index = 0; index < ir.length; index++) {
		if (!reachable(index)) continue;
		if (readsOf !== undefined && ir.op[index] === Op.CaptureStore) {
			const vector = find(ir.c[index]!);
			let bindings = stores.get(vector);
			if (bindings === undefined)
				stores.set(vector, (bindings = new Map<string, Array<number>>()));
			const binding = ir.bindings[ir.a[index]!]!;
			const others = bindings.get(binding);
			if (others === undefined) bindings.set(binding, [index]);
			else others.push(index);
			continue;
		}
		if (
			isTerminator(ir.op[index]!) ||
			((effects[index]! & OBSERVABLE) !== 0 && find(index) === index)
		) {
			live[index] = 1;
			work.push(index);
		}
	}
	while (work.length > 0) {
		const index = work.pop()!;
		const op = graph.op[index]!;
		if (op === Op.Jump) continue;
		const field = fieldPhis.get(index);
		if (field !== undefined) {
			field.inputs.forEach((input) => markLive(input));
			continue;
		}
		if (op === Op.Phi) {
			const { phiStart, phiValues, phiJumps } = analysis.phis;
			for (let entry = phiStart[index]!; entry < phiStart[index + 1]!; entry++)
				if (reachable(phiJumps[entry]!)) markLive(phiValues[entry]!);
			continue;
		}
		if (op === Op.Branch && taken[block[index]!] !== Taken.either) continue;
		if (op === Op.Closure && readsOf !== undefined) {
			const bindings = stores.get(find(graph.b[index]!));
			if (bindings !== undefined)
				for (const binding of readsOf(ir.closures[graph.a[index]!]!))
					bindings.get(binding)?.forEach((store) => markLive(store));
		}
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
		for (const phi of foldedPhis.get(target) ?? []) if (live[phi] === 1) body.push(phi);
		for (let index = first; index < ir.blockStart[target + 1]!; index++) {
			const op = ir.op[index]!;
			if (op === Op.Branch && taken[target] !== Taken.either) {
				graph.op[index] = Op.Jump;
				graph.a[index] = taken[target] === Taken.truthy ? ir.b[index]! : ir.c[index]!;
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
	placeFieldPhis(
		analysis,
		graph,
		executable,
		[...fieldPhis.values()].filter(({ phi }) => live[phi] === 1),
	);
	graph.blocks[0]!.unshift(...fieldConstants.filter((value) => live[value] === 1));
	// Small functions often have nothing to fold, and laying one out costs more than a look.
	if (records !== undefined || live.includes(0) || !isUntouched(ir, graph, forward))
		return analysis.layOut(graph, find);
	analysis.found("ownData", Int32Array.from(ownData));
	return ir;
}

/**
 * Whether `graph` still has the operations of `ir`, which it was read from. The inputs of a
 * jump are not looked at: they stay the same if every phi and every value does.
 */
function isUntouched(
	ir: FamilyIr,
	graph: Graph,
	forward: ReadonlyArray<number>,
): boolean {
	for (let index = 0; index < ir.length; index++) {
		const op = ir.op[index]!;
		if (
			graph.op[index] !== op ||
			forward[index] !== index ||
			graph.a[index] !== ir.a[index] ||
			graph.c[index] !== ir.c[index] ||
			graph.position[index] !== ir.position[index] ||
			(graph.b[index] !== ir.b[index] && op !== Op.Jump)
		)
			return false;
	}
	return true;
}

/** Puts the phis of fields in their blocks, with an input for each edge that is left. */
function placeFieldPhis(
	{ ir, predecessors: { predecessorStart, predecessors } }: FamilyAnalysis,
	graph: Graph,
	executable: Uint8Array,
	phis: FoldedRecords["phis"],
): void {
	for (const { phi, block, inputs } of phis) {
		const edges: Array<{ from: number; slot: number }> = [];
		const left: Array<number> = [];
		const first = predecessorStart[block]!;
		for (let at = first; at < predecessorStart[block + 1]!; at++) {
			const from = predecessors[at]!;
			if (executable[from] === 0) continue;
			const branch = ir.blockStart[from + 1]! - 1;
			const isSecond =
				ir.op[branch] !== Op.Jump &&
				(ir.b[branch] !== block || (at > first && predecessors[at - 1] === from));
			// What was a branch may have one way left, which is a jump now.
			const end = graph.blocks[from]!.at(-1)!;
			const isOnly = ir.op[branch] !== Op.Jump && graph.op[end] === Op.Jump;
			if (isOnly && (graph.a[end] !== block || (isSecond && ir.b[branch] === block)))
				continue;
			edges.push({ from, slot: isSecond && !isOnly ? 1 : 0 });
			left.push(inputs[at - first]!);
		}
		graph.edges[block] = edges;
		graph.phiInputs.set(phi, left);
		const body = graph.blocks[block]!;
		const end = body.findIndex((index) => graph.op[index] !== Op.Phi);
		graph.blocks[block] = [...body.slice(0, end), phi, ...body.slice(end)];
	}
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
	if (mathName < 0 || lacksFamilyFlag(ir, FamilyFlag.methodCalls)) return ir;
	const block = analysis.blockOf;
	const readCount = (value: number) => {
		const { userStart } = analysis.uses;
		return userStart[value + 1]! - userStart[value]!;
	};
	/** What is known of the operands of what runs in `home`. */
	const factsIn = (home: number) => ({
		isPrimitive: (value: number) => convertsSilently(analysis, value, home),
		mayBeString: (value: number) => (analysis.kindsIn(value, home) & Type.string) !== 0,
	});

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
		const intrinsic = builtinOf("Math", ir.names[ir.b[member]!]!, ir.c[call]! - 1);
		if (intrinsic < 0) continue;
		let between = true;
		const facts = factsIn(block[call]!);
		for (let index = global + 1; index < call && between; index++)
			between = index === member || (effectsOf(ir, index, facts) & OBSERVABLE) === 0;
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
	return analysis.layOut(
		graph,
		undefined,
		fused.map(({ call }) => call),
	);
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
	if (
		lacksFamilyFlag(ir, FamilyFlag.elementReads) ||
		lacksFamilyFlag(ir, FamilyFlag.strictEquality)
	)
		return ir;
	const awaits = hasFamilyFlag(ir, FamilyFlag.await);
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
				(analysis.kindsIn(ir.a[read]!, analysis.blockOf[read]!) & Type.string) === 0 ||
				(analysis.kindsIn(ir.b[read]!, analysis.blockOf[read]!) & Type.number) === 0 ||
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
	return analysis.layOut(
		graph,
		undefined,
		[...comparisons].flatMap(([read, uses]) => [read, ...uses.map(({ index }) => index)]),
	);
}

const COUNTED_CALL = runtime("countedCall");
const ITERATED_CALL = runtime("iteratedCall");
const GET_ITERATOR = runtime("getIterator");

/**
 * Lets `Object.keys(value)` and `Object.values(value)` count when nothing asks more of
 * the array than its length, and a loop over `Object.keys(value)` do without an array of
 * its own. The reads of `Object`, its member and the length stay where they are, so the
 * call can still be of any function and return anything.
 */
function countEnumerations(
	analysis: FamilyAnalysis,
	{ revisits }: { readonly revisits: OptionalRevisits },
): FamilyAnalysis {
	const { ir } = analysis;
	const { names } = ir;
	const object = names.indexOf("Object");
	if (
		object < 0 ||
		!(names.includes("keys") || names.includes("values")) ||
		lacksFamilyFlag(ir, FamilyFlag.methodCalls)
	)
		return analysis;
	// Code that runs between the call and the iterator could change what iterating does.
	const iteratedAtOnce = (call: number) =>
		ir.op[call + 1] === Op.Runtime &&
		ir.a[call + 1] === GET_ITERATOR &&
		ir.operands[ir.b[call + 1]!] === call &&
		analysis.uses.userStart[call + 1]! - analysis.uses.userStart[call]! === 1;
	const demands = new Demands(analysis, revisits);
	const changed: Array<readonly [call: number, operation: number]> = [];
	for (let call = 0; call < ir.length; call++) {
		if (ir.op[call] !== Op.CallMethod || ir.c[call] !== 2) continue;
		const member = ir.a[call]!;
		const receiver = ir.operands[ir.b[call]!]!;
		if (
			ir.op[member] !== Op.GetNamed ||
			ir.op[receiver] !== Op.Global ||
			ir.a[receiver] !== object ||
			ir.a[member] !== receiver
		)
			continue;
		const name = names[ir.b[member]!];
		if (name !== "keys" && name !== "values") continue;
		if (name === "keys" && iteratedAtOnce(call)) {
			changed.push([call, ITERATED_CALL]);
			continue;
		}
		if (!names.includes("length")) continue;
		const demanded = demands.of(call);
		if (demanded?.length === 1 && demanded[0] === "length")
			changed.push([call, COUNTED_CALL]);
	}
	if (changed.length === 0) return analysis;
	const op = ir.op.slice();
	const a = ir.a.slice();
	const b = ir.b.slice();
	const c = ir.c.slice();
	const operands = [...ir.operands];
	for (const [call, operation] of changed) {
		const start = ir.b[call]!;
		op[call] = Op.Runtime;
		a[call] = operation;
		b[call] = operands.length;
		c[call] = 3;
		operands.push(ir.a[call]!, ir.operands[start]!, ir.operands[start + 1]!);
	}
	const calls = changed.map(([call]) => call);
	const counted = familyIr(
		ir,
		{ ...ir, op, a, b, c, operands: Int32Array.from(operands) },
		recounted(ir, op, a, calls),
	);
	// Each call passes the same reads in the same order, now in one list.
	return analysis.replace(counted, "values", calls);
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

/**
 * The kinds of a value in `block` as far as its operation and the branches on the way there
 * tell, without the solve that a phi needs.
 */
function kindsOf(analysis: FamilyAnalysis, value: number, block: number): number {
	return kindsIn(analysis, value, kindsByOperation(analysis.ir, value) ?? ANY, block);
}

/** Makes comparison `index` a test of what a value is, if it compares `typeof` of one. */
function testTypeof(graph: Graph, index: number, find: (value: number) => number): void {
	const left = find(graph.a[index]!);
	const right = find(graph.b[index]!);
	const [asked, text] = graph.op[left] === Op.TypeOf ? [left, right] : [right, left];
	if (graph.op[asked] !== Op.TypeOf || graph.op[text] !== Op.String) return;
	const name = graph.names[graph.a[text]!];
	const answer = TYPEOF_ANSWERS.findIndex((entry) => entry.answer === name);
	// A comparison with any other string is folded.
	if (answer < 0) return;
	const op = graph.op[index];
	graph.op[index] = Op.TypeofIs;
	graph.a[index] = graph.a[asked]!;
	graph.b[index] = answer;
	graph.c[index] = op === Op.Ne || op === Op.StrictNe ? 1 : 0;
}

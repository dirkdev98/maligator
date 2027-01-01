import { FamilyAnalysis, OptionalRevisits } from "./analysis.ts";
import {
	convertsSilently,
	MAX_STRING_LENGTH,
	reuseAvailableValues,
	Taken,
} from "./available.ts";
import { projectBuiltinResults } from "./builtin-results.ts";
import { BUILTINS, builtinOf } from "./builtins.ts";
import { takeClosureReadsApart } from "./capture-vectors.ts";
import { Demands } from "./demand.ts";
import { effectsOf, OBSERVABLE } from "./effects.ts";
import {
	foldBinary,
	foldBuiltin,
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
	isArrayIndex,
	isConstant,
	isBinary,
	keepsBigInt,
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
import { moduleConstantAt } from "./module-data.ts";
import type { FoldedRecords } from "./records.ts";
import { takeFoldedApart, takeLiteralsApart } from "./records.ts";
import { runtime } from "./runtime-operations.ts";
import { suspensionBetween } from "./suspend.ts";
import { kindsAtMost, kindsIn } from "./types.ts";
import { Type, TYPEOF_ANSWERS } from "./value-types.ts";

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

const TO_NUMERIC = runtime("toNumeric");
const NUMERIC_UPDATE = runtime("numericUpdate");
const TABLE_ELEMENT = runtime("tableElement");
const TEMPLATE_PART = runtime("templatePart");
const TEMPLATE_LENGTH = runtime("templateLength");
const TEMPLATE_CONCAT = runtime("templateConcat");
const SLOPPY_THIS = runtime("sloppyThis");
const REQUIRE_THIS = runtime("requireThis");

/** Per access by a key: the same access by a name. */
const NAMED_ACCESS: ReadonlyMap<number, number> = new Map([
	[Op.GetElement, Op.GetNamed],
	[Op.SetElement, Op.SetNamed],
	[Op.SetElementSloppy, Op.SetNamedSloppy],
]);

const NO_PHIS: ReadonlyArray<number> = [];

const TOP = 0;
const CONSTANT = 1;
const BOTTOM = 2;

/** Sums of longer texts stay: a few that double take more memory than any program has text. */
const MAX_FOLDED_SUM_LENGTH = 2 ** 20;

/**
 * Leads jumps past what they decide, takes private records apart, folds and simplifies one
 * family, then fuses the operations that have a combined form. Each pass asks the analysis
 * of its own input, and one that changes nothing leaves that analysis to the next.
 */
export function optimize(ir: FamilyIr, given: OptimizeOptions = {}): FamilyIr {
	const options = { ...given, revisits: given.revisits ?? OptionalRevisits.of(ir) };
	return optimizeAnalyzed(
		FamilyAnalysis.begin(ir, "optimize", options.revisits),
		options,
	);
}

/** Continues in the optimizer's current analysis when a preceding edit already opened it. */
export function optimizeAnalyzed(
	analysis: FamilyAnalysis,
	options: OptimizeOptions & { readonly revisits: OptionalRevisits },
): FamilyIr {
	analysis = analysis.replace(leadPastBranches(analysis));
	analysis = analysis.replace(takeClosureReadsApart(analysis));
	for (;;) {
		const before = analysis.ir;
		analysis = takeLiteralsApart(analysis, options);
		if (analysis.ir === before || options.revisits.left === 0) break;
		const exposed = takeClosureReadsApart(analysis);
		if (exposed === analysis.ir) break;
		options.revisits.spend();
		analysis = analysis.replace(exposed);
	}
	for (const pass of [propagateConstants, fuseMathCalls, fuseCodeUnits])
		analysis = analysis.replace(pass(analysis, options));
	analysis = countEnumerations(analysis, options);
	analysis = projectBuiltinResults(analysis, options.revisits);
	analysis.handOver();
	return analysis.ir;
}

/**
 * Folds and simplifies one family that has conversions of what could be anything, for a pass
 * that made some of those values Numbers.
 */
export function simplifyConversions(ir: FamilyIr, revisits: OptionalRevisits): FamilyIr {
	if (!ir.op.some((_, index) => keepsBigInt(ir, index))) return ir;
	const analysis = FamilyAnalysis.begin(ir, "optimize", revisits);
	const next = analysis.replace(propagateConstants(analysis, { revisits }));
	next.handOver();
	return next.ir;
}

/** Leads the jumps of one family past what they decide, for the answers of copied bodies. */
export function simplifyJumps(ir: FamilyIr, revisits: OptionalRevisits): FamilyIr {
	if (lacksFamilyFlag(ir, FamilyFlag.phis)) return ir;
	const analysis = FamilyAnalysis.begin(ir, "optimize", revisits);
	const next = analysis.replace(leadPastBranches(analysis));
	next.handOver();
	return next.ir;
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
				else lower(index, CONSTANT, foldUnary(op, value[a], ir.b[index], ir.c[index]));
				return;
			}
			case Op.Runtime: {
				const first = ir.operands[ir.b[index]!]!;
				if (a === TO_NUMERIC) {
					if (state[first] === CONSTANT) lower(index, CONSTANT, Number(value[first]));
					else if (state[first] === BOTTOM) lower(index, BOTTOM);
				} else if (a === NUMERIC_UPDATE) {
					const unit = ir.operands[ir.b[index]! + 1]!;
					if (state[first] === TOP || state[unit] === TOP) return;
					if (state[first] === CONSTANT && state[unit] === CONSTANT)
						lower(index, CONSTANT, Number(value[first]) + Number(value[unit]));
					else lower(index, BOTTOM);
				} else if (a === TABLE_ELEMENT) {
					const key = ir.operands[ir.b[index]! + 1]!;
					if (state[first] === TOP || state[key] === TOP) return;
					const found =
						state[key] === CONSTANT && state[first] === CONSTANT
							? moduleConstantAt(String(value[first]), value[key])
							: undefined;
					if (found === undefined) lower(index, BOTTOM);
					else lower(index, CONSTANT, found.value);
				} else if (a === TEMPLATE_PART) {
					if (state[first] === CONSTANT) {
						const part = value[first];
						lower(index, CONSTANT, typeof part === "number" ? part : String(part));
					} else if (state[first] === BOTTOM) lower(index, BOTTOM);
				} else if (a === TEMPLATE_LENGTH || a === TEMPLATE_CONCAT) {
					const start = ir.b[index]!;
					const inputs = ir.operands.subarray(start, start + ir.c[index]!);
					if (inputs.some((input) => state[input] === BOTTOM)) lower(index, BOTTOM);
					else if (inputs.every((input) => state[input] === CONSTANT)) {
						if (a === TEMPLATE_LENGTH) {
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
				else if (inputs.every((input) => state[input] === CONSTANT)) {
					const folded = foldBuiltin(
						BUILTINS[a]!,
						Array.from(inputs, (input) => value[input]),
					);
					lower(index, folded === undefined ? BOTTOM : CONSTANT, folded);
				}
				return;
			}
			case Op.IsBuiltin:
				lowerByKinds(index);
				return;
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

	return new Rewriting(analysis, state, value, executable, phisOf).run(options);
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

/** Rewrites a family by what propagation found of its values, and leaves out what is dead. */
class Rewriting {
	readonly #analysis: FamilyAnalysis;
	readonly #graph: Graph;
	readonly #blockOf: Int32Array;
	/** Per value and block, as propagation left them. */
	readonly #state: Uint8Array;
	readonly #value: ReadonlyArray<ConstantValue>;
	readonly #executable: Uint8Array;
	readonly #phisOf: (target: number) => ReadonlyArray<number>;
	readonly #taken: Uint8Array;
	/** Zero keeps the original value. Other entries hold one more than its replacement. */
	readonly #forward: Int32Array;

	constructor(
		analysis: FamilyAnalysis,
		state: Uint8Array,
		value: ReadonlyArray<ConstantValue>,
		executable: Uint8Array,
		phisOf: (target: number) => ReadonlyArray<number>,
	) {
		this.#analysis = analysis;
		this.#graph = toGraph(analysis.ir, executable);
		this.#blockOf = analysis.blockOf;
		this.#state = state;
		this.#value = value;
		this.#executable = executable;
		this.#phisOf = phisOf;
		this.#taken = takenEdges(analysis, executable, state, value);
		this.#forward = new Int32Array(analysis.ir.length);
	}

	run({ revisits, readsOf }: OptimizeOptions): FamilyIr {
		const analysis = this.#analysis;
		const { ir } = analysis;
		const graph = this.#graph;
		const executable = this.#executable;
		const taken = this.#taken;
		const forward = this.#forward;
		const find = (index: number) => this.#find(index);
		const foldedPhis = this.#foldConstants();
		this.#forwardPhis();
		this.#simplify();

		const effects = new Uint8Array(ir.length);
		const ownData = reuseAvailableValues({
			analysis,
			graph,
			executable,
			taken,
			effects,
			find,
			replace: (index, by) => this.#replace(index, by),
		});

		// What kept the object of a record may be in a block that no longer runs.
		const folds = executable.includes(0) || taken.some((edge) => edge !== Taken.either);
		const isConstant = (index: number) => this.#state[index] === CONSTANT;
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
		for (const index of records?.removed ?? []) effects[index] = 0;
		for (const [read, by] of records?.reads ?? []) this.#replace(read, by);

		const live = this.#findLive(effects, fieldPhis, readsOf);
		for (let target = 0; target < ir.blocks; target++)
			if (executable[target] !== 0)
				this.#keepLive(target, live, foldedPhis.get(target) ?? NO_PHIS);
		if (fieldPhis.size > 0)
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

	#replace(index: number, by: number): void {
		this.#forward[index] = by === index ? 0 : by + 1;
	}

	#find(index: number): number {
		const forward = this.#forward;
		// Record folding can add values that never had an entry in this table.
		for (let next = forward[index] ?? 0; next !== 0; next = forward[index] ?? 0)
			index = next - 1;
		return index;
	}

	#isReachable(index: number): boolean {
		return this.#executable[this.#blockOf[index]!] === 1;
	}

	/**
	 * Known values become constant operations. Folding needs constant operands, whose
	 * conversions have no effect, so nothing has to keep running for one. Returns the phis
	 * among them, by block.
	 */
	#foldConstants(): ReadonlyMap<number, ReadonlyArray<number>> {
		const { ir, blockOf } = this.#analysis;
		const foldedPhis = new Map<number, Array<number>>();
		for (let index = 0; index < ir.length; index++) {
			if (this.#state[index] !== CONSTANT || !this.#isReachable(index)) continue;
			const op = ir.op[index]!;
			if (
				op === Op.Number ||
				op === Op.Boolean ||
				op === Op.Undefined ||
				op === Op.Null ||
				op === Op.String
			)
				continue;
			makeConstant(this.#graph, index, this.#value[index]);
			if (op !== Op.Phi) continue;
			const folded = foldedPhis.get(blockOf[index]!);
			if (folded) folded.push(index);
			else foldedPhis.set(blockOf[index]!, [index]);
		}
		return foldedPhis;
	}

	/** A phi whose reachable inputs are one value besides itself forwards to it. */
	#forwardPhis(): void {
		const { ir } = this.#analysis;
		for (let changed = hasFamilyFlag(ir, FamilyFlag.phis); changed;) {
			changed = false;
			for (let target = 0; target < ir.blocks; target++) {
				if (this.#executable[target] === 0) continue;
				for (const phi of this.#phisOf(target)) {
					if (this.#graph.op[phi] !== Op.Phi || this.#find(phi) !== phi) continue;
					const same = this.#onlyInput(phi);
					if (same < 0) continue;
					this.#replace(phi, same);
					changed = true;
				}
			}
		}
	}

	/** The one value besides itself that a phi can be, or -1. */
	#onlyInput(phi: number): number {
		const { phiStart, phiValues, phiJumps } = this.#analysis.phis;
		let same = -1;
		for (let entry = phiStart[phi]!; entry < phiStart[phi + 1]!; entry++) {
			if (!this.#isReachable(phiJumps[entry]!)) continue;
			const input = this.#find(phiValues[entry]!);
			if (input === phi || input === same) continue;
			if (same !== -1) return -1;
			same = input;
		}
		return same;
	}

	/**
	 * Leaves out conversions of what is a Number already, has comparisons ask for a kind, and
	 * gives an access by a key that turned out to be a name the site of a named one. A constant
	 * goes on the right of what works both ways, where the rest of the compiler looks for it.
	 */
	#simplify(): void {
		const analysis = this.#analysis;
		const { ir } = analysis;
		const graph = this.#graph;
		const find = (index: number) => this.#find(index);
		for (let index = 0; index < ir.length; index++) {
			const op = graph.op[index]!;
			if (op >= Op.Eq && op <= Op.StrictNe) {
				if (this.#isReachable(index)) testKind(graph, index, find);
				continue;
			}
			if (op === Op.Mul || op === Op.BitAnd || op === Op.BitOr || op === Op.BitXor) {
				const [a, b] = [ir.a[index]!, ir.b[index]!];
				if (
					this.#isReachable(index) &&
					isConstant(graph.op[find(a)]!) &&
					!isConstant(graph.op[find(b)]!)
				) {
					graph.a[index] = b;
					graph.b[index] = a;
				}
				continue;
			}
			if (op === Op.PropertyKey) {
				if (this.#isReachable(index) && graph.op[find(ir.b[index]!)] === Op.String)
					this.#replace(index, find(ir.b[index]!));
				continue;
			}
			const named = NAMED_ACCESS.get(op);
			if (named !== undefined) {
				const key = find(ir.b[index]!);
				if (
					this.#isReachable(index) &&
					graph.op[key] === Op.String &&
					!isArrayIndex(graph.names[graph.a[key]!]!)
				) {
					graph.op[index] = named;
					graph.b[index] = graph.a[key]!;
				}
				continue;
			}
			if (
				(op !== Op.ToNumber && op !== Op.Runtime) ||
				!this.#isReachable(index) ||
				find(index) !== index
			)
				continue;
			if (op === Op.Runtime) this.#simplifyConversion(index);
			// A value that is a Number only here stays boxed, and this is what unboxes it.
			else if (analysis.types[ir.a[index]!] === Type.number)
				this.#replace(index, find(ir.a[index]!));
		}
	}

	#simplifyConversion(index: number): void {
		const { ir, blockOf } = this.#analysis;
		const code = ir.a[index]!;
		if (
			code !== TEMPLATE_PART &&
			code !== TO_NUMERIC &&
			code !== NUMERIC_UPDATE &&
			code !== SLOPPY_THIS &&
			code !== REQUIRE_THIS
		)
			return;
		const first = ir.b[index]!;
		const input = ir.operands[first]!;
		const kinds = this.#analysis.kindsIn(input, blockOf[index]!);
		if (code === SLOPPY_THIS || code === REQUIRE_THIS) {
			// What a `new` or a `super()` made, or an object that a method is called on.
			if (kinds === Type.object) this.#replace(index, this.#find(input));
			return;
		}
		if (code === TEMPLATE_PART) {
			if ((kinds & ~(Type.number | Type.string)) === 0)
				this.#replace(index, this.#find(input));
			return;
		}
		if (kinds !== Type.number) return;
		if (code === TO_NUMERIC) {
			this.#replace(index, this.#find(input));
			return;
		}
		// Number-only updates use the same arithmetic and loop representation as `x += 1`.
		const graph = this.#graph;
		graph.op[index] = Op.Add;
		graph.a[index] = input;
		graph.b[index] = ir.operands[first + 1]!;
		graph.c[index] = 0;
	}

	/** Every operand in straight-line code has been defined before its use. */
	#straightLineLive(effects: Uint8Array): Uint8Array {
		const { ir } = this.#analysis;
		const graph = this.#graph;
		const live = new Uint8Array(ir.length);
		const mark = (value: number) => {
			live[this.#find(value)] = 1;
		};
		for (let index = ir.length - 1; index >= 0; index--) {
			if (
				live[index] === 0 &&
				!isTerminator(ir.op[index]!) &&
				((effects[index]! & OBSERVABLE) === 0 || this.#forward[index] !== 0)
			)
				continue;
			live[index] = 1;
			forEachValueOperand(graph, index, mark);
		}
		return live;
	}

	/**
	 * Backward liveness from effects and terminators. A jump argument is read only
	 * through the phi it feeds, so a dead phi takes its inputs with it.
	 */
	#findLive(
		effects: Uint8Array,
		fieldPhis: ReadonlyMap<number, FoldedRecords["phis"][number]>,
		readsOf: OptimizeOptions["readsOf"],
	): Uint8Array {
		const { ir, blockOf } = this.#analysis;
		const graph = this.#graph;
		if (
			ir.blocks === 1 &&
			graph.op.length === ir.length &&
			lacksFamilyFlag(ir, FamilyFlag.captureStores)
		)
			return this.#straightLineLive(effects);
		const live = new Uint8Array(graph.op.length);
		const work: Array<number> = [];
		const markLive = (index: number) => {
			const resolved = this.#find(index);
			if (live[resolved] === 1) return;
			live[resolved] = 1;
			work.push(resolved);
		};
		/** By vector and binding: the stores that wait for a function that reads them. */
		const stores = new Map<number, Map<string, Array<number>>>();
		for (let index = 0; index < ir.length; index++) {
			if (!this.#isReachable(index)) continue;
			// A vector's stores are reachable through closures over it, including when
			// the stored value is another closure over the same vector.
			if (ir.op[index] === Op.CaptureStore) {
				if (readsOf === undefined) continue;
				const vector = this.#find(ir.c[index]!);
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
				((effects[index]! & OBSERVABLE) !== 0 && this.#find(index) === index)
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
				const { phiStart, phiValues, phiJumps } = this.#analysis.phis;
				for (let entry = phiStart[index]!; entry < phiStart[index + 1]!; entry++)
					if (this.#isReachable(phiJumps[entry]!)) markLive(phiValues[entry]!);
				continue;
			}
			if (op === Op.Branch && this.#taken[blockOf[index]!] !== Taken.either) continue;
			if (op === Op.Closure && readsOf !== undefined) {
				const bindings = stores.get(this.#find(graph.b[index]!));
				if (bindings !== undefined)
					for (const binding of readsOf(ir.closures[graph.a[index]!]!))
						bindings.get(binding)?.forEach((store) => markLive(store));
			}
			if (op === Op.Captures && readsOf === undefined) {
				const { userStart, users } = this.#analysis.uses;
				for (let at = userStart[index]!; at < userStart[index + 1]!; at++) {
					const store = users[at]!;
					if (
						ir.op[store] === Op.CaptureStore &&
						ir.c[store] === index &&
						this.#isReachable(store)
					)
						markLive(store);
				}
			}
			forEachValueOperand(graph, index, markLive);
		}
		return live;
	}

	/** Gives a block the operations that are live, and the way out that it has left. */
	#keepLive(target: number, live: Uint8Array, foldedPhis: ReadonlyArray<number>): void {
		const { ir } = this.#analysis;
		const graph = this.#graph;
		const phis = this.#phisOf(target);
		const body = graph.blocks[target]!;
		for (const phi of phis) if (this.#isKept(phi, live)) body.push(phi);
		let first = ir.blockStart[target]! + phis.length;
		// Taking the pending exception must precede materializing any folded phis.
		if (ir.op[first] === Op.Exception) body.push(first++);
		for (const phi of foldedPhis) if (live[phi] === 1) body.push(phi);
		for (let index = first; index < ir.blockStart[target + 1]!; index++) {
			const op = ir.op[index]!;
			if (op === Op.Branch && this.#taken[target] !== Taken.either) {
				graph.op[index] = Op.Jump;
				graph.a[index] =
					this.#taken[target] === Taken.truthy ? ir.b[index]! : ir.c[index]!;
				graph.b[index] = 0;
				graph.c[index] = 0;
				body.push(index);
			} else if (op === Op.Jump) {
				this.#passLive(index, live);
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
	}

	/** Has a jump pass only what the phis that are left take. */
	#passLive(jump: number, live: Uint8Array): void {
		const { ir } = this.#analysis;
		if (ir.c[jump] === 0) return;
		const phis = this.#phisOf(ir.a[jump]!);
		// Layout forwards the surviving values. A new list is needed only if a phi goes away.
		const firstRemoved = phis.findIndex((phi) => !this.#isKept(phi, live));
		if (firstRemoved < 0) return;
		const graph = this.#graph;
		const passed = ir.b[jump]!;
		graph.b[jump] = graph.operands.length;
		for (let at = 0; at < firstRemoved; at++)
			graph.operands.push(ir.operands[passed + at]!);
		for (let at = firstRemoved + 1; at < phis.length; at++)
			if (this.#isKept(phis[at]!, live)) graph.operands.push(ir.operands[passed + at]!);
		graph.c[jump] = graph.operands.length - graph.b[jump];
	}

	#isKept(phi: number, live: Uint8Array): boolean {
		return this.#graph.op[phi] === Op.Phi && this.#find(phi) === phi && live[phi] === 1;
	}
}

/**
 * Whether `graph` still has the operations of `ir`, which it was read from. The inputs of a
 * jump are not looked at: they stay the same if every phi and every value does.
 */
function isUntouched(ir: FamilyIr, graph: Graph, forward: Int32Array): boolean {
	for (let index = 0; index < ir.length; index++) {
		const op = ir.op[index]!;
		if (
			graph.op[index] !== op ||
			forward[index] !== 0 ||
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
 * its own. Locked indexed reads can also share the snapshot. The reads of
 * `Object`, its member and the result stay where they are on the ordinary path.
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
	const lockedIndexed = (call: number) => {
		if (!ir.fixedBuiltins) return false;
		let indexed = false;
		const { userStart, users } = analysis.uses;
		for (let use = userStart[call]!; use < userStart[call + 1]!; use++) {
			const user = users[use]!;
			if (ir.a[user] !== call) return false;
			if (ir.op[user] === Op.GetNamed && names[ir.b[user]!] === "length") continue;
			if (ir.op[user] !== Op.GetElement) return false;
			const key = ir.b[user]!;
			if (key === call) return false;
			const kinds = analysis.kindsIn(key, analysis.blockOf[user]!);
			if ((kinds & ~(Type.number | Type.bigint)) !== 0) return false;
			indexed = true;
		}
		return indexed;
	};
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
		// In locked realms the intrinsic Array prototype chain has no indexed
		// interceptors. A numeric key cannot expose the borrowed list as a receiver.
		if (name === "keys" && (iteratedAtOnce(call) || lockedIndexed(call))) {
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

/**
 * Whether the answer of a test is known, or that of a branch on some way there. Function bodies
 * that were copied into a family leave these: what the call passes settles a test of its
 * callee, and a constant that the callee returns settles one of its caller. So does what a
 * callee makes of its `this`, which is the same where that is an object.
 */
export function hasKnownAnswer(ir: FamilyIr): boolean {
	const kindsHere = (value: number) => kindsAtMost(ir, value);
	/** Per phi: whether a jump before it brings a constant. */
	const mayBeConstant = new Uint8Array(ir.length);
	for (let index = 0; index < ir.length; index++) {
		const op = ir.op[index]!;
		if (TESTS.has(op)) {
			if (settledByKinds(ir, index, kindsHere) !== undefined) return true;
		} else if (op === Op.Jump) {
			const phis = ir.blockStart[ir.a[index]!]!;
			const start = ir.b[index]!;
			for (let at = 0; at < ir.c[index]!; at++)
				if (isConstant(ir.op[ir.operands[start + at]!]!)) mayBeConstant[phis + at] = 1;
		} else if (op === Op.Branch && mayBeConstant[ir.a[index]!] === 1) return true;
		else if (
			op === Op.Runtime &&
			ir.a[index] === SLOPPY_THIS &&
			kindsHere(ir.operands[ir.b[index]!]!) === Type.object
		)
			return true;
	}
	return false;
}

const TESTS: ReadonlySet<number> = new Set([
	Op.Eq,
	Op.Ne,
	Op.StrictEq,
	Op.StrictNe,
	Op.IsNullish,
	Op.TypeofIs,
	Op.Not,
	Op.IsBuiltin,
]);

/**
 * The kinds of a value in `block` as far as its operation and the branches on the way there
 * tell, without the solve that a phi needs.
 */
function kindsOf(analysis: FamilyAnalysis, value: number, block: number): number {
	return kindsIn(analysis, value, kindsAtMost(analysis.ir, value), block);
}

/**
 * Makes comparison `index` a test of what a value is, if it compares `typeof` of one or
 * loosely compares with `null` or `undefined`, which converts nothing.
 */
function testKind(graph: Graph, index: number, find: (value: number) => number): void {
	const left = find(graph.a[index]!);
	const right = find(graph.b[index]!);
	const isNullish = (value: number) =>
		graph.op[value] === Op.Null || graph.op[value] === Op.Undefined;
	const isLoose = graph.op[index] === Op.Eq || graph.op[index] === Op.Ne;
	if (isLoose && (isNullish(left) || isNullish(right))) {
		graph.c[index] = graph.op[index] === Op.Ne ? 1 : 0;
		graph.op[index] = Op.IsNullish;
		graph.a[index] = isNullish(right) ? left : right;
		graph.b[index] = 0;
		return;
	}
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

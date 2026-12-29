import { FamilyAnalysis } from "./analysis.ts";
import type { Growth } from "./code-size.ts";
import { dominates } from "./dominators.ts";
import { effectsOf } from "./effects.ts";
import type { EffectFacts } from "./effects.ts";
import {
	FamilyFlag,
	forEachValueOperand,
	hasFamilyFlag,
	hasLoop,
	isBinary,
	lacksFamilyFlag,
	Op,
	OPERAND_SHAPE,
	OperandColumn,
	toGraph,
} from "./ir.ts";
import type { FamilyIr, Graph } from "./ir.ts";
import { readReaching } from "./reaching-values.ts";
import { Effect, primitiveRuntimeEffects } from "./runtime-operations.ts";
import { Relation } from "./types.ts";
import { PRIMITIVE, Type, TYPEOF_ANSWERS } from "./value-types.ts";
import { expectedView } from "./views.ts";

/**
 * A fast version of small inner loops over typed arrays. One guard before the loop asks
 * what every access in it would ask again: whether each receiver is a typed array of the
 * kind its `new` names, with memory. Where it holds, the loop runs as a copy whose
 * accesses read and write at an address that was looked up once. Where it doesn't, the
 * loop runs as it was.
 *
 * What the guard found holds until code of the program or a built-in function runs, so
 * only a loop in which nothing can is copied. The types that decide this are the
 * guessed ones: code that guesses leaves for the version without guesses where a guess
 * fails, and that version trusts no base (see `Op.ViewRead`). So an iteration that
 * goes wrong in the middle goes on there, after what already ran.
 */

const TYPEOF_NUMBER = TYPEOF_ANSWERS.findIndex(({ answer }) => answer === "number");

interface Receiver {
	readonly value: number;
	readonly kind: number;
	/** The reads of its `length` in the loop. */
	readonly lengths: Array<number>;
}

interface Access {
	readonly receiver: Receiver;
	/** The Number that names the element. */
	readonly key: number;
	/**
	 * The value that a branch on the way found the key below, when the key is an index: a
	 * read of a receiver's length in the loop, or a Number from outside it. The guard
	 * finds it at most the length of this receiver. Or -1, and the access compares.
	 */
	readonly limit: number;
}

interface Version {
	readonly header: number;
	readonly blocks: ReadonlyArray<number>;
	/** The one block outside the loop that jumps to its header. */
	readonly entering: number;
	readonly receivers: ReadonlyArray<Receiver>;
	readonly accesses: ReadonlyMap<number, Access>;
	/** Values from before the loop that the guard finds to be Numbers, which the copy counts on. */
	readonly numbers: ReadonlyArray<number>;
	/** Whether the copy only runs no code if what follows from `numbers` are Numbers too. */
	readonly assumes: boolean;
}

function isLengthRead(ir: FamilyIr, index: number): boolean {
	return ir.op[index] === Op.GetNamed && ir.names[ir.b[index]!] === "length";
}

/** Loops of one family that get a version. Each is searched for in all of the family. */
const MAX_VERSIONS = 4;
/** Values that one guard asks to be Numbers. */
const MAX_NUMBERS = 4;

/** Operations that run no code of the program and call no built-in function, given primitives. */
function isQuietOperation(op: number): boolean {
	switch (op) {
		case Op.Number:
		case Op.Undefined:
		case Op.Boolean:
		case Op.Null:
		case Op.String:
		case Op.Neg:
		case Op.Not:
		case Op.ToNumber:
		case Op.BitNot:
		case Op.TypeOf:
		case Op.IsEmpty:
		case Op.IsNullish:
		case Op.TypeofIs:
		case Op.Int32Of:
		case Op.GuessNumber:
		case Op.CaptureRead:
		case Op.Runtime:
			return true;
		default:
			return isBinary(op);
	}
}

/** Whether an operation that isn't quiet for its operands as they are is so once they are Numbers. */
function isQuietForNumbers(op: number, a: number): boolean {
	if (op === Op.Runtime)
		return (
			((primitiveRuntimeEffects(a) ?? Effect.reenters) &
				(Effect.reenters | Effect.writes)) ===
			0
		);
	return op === Op.Neg || op === Op.ToNumber || op === Op.BitNot || isBinary(op);
}

/** What the types say about the operands of an operation, for `effectsOf`. */
function factsOf(types: Uint8Array): EffectFacts {
	return {
		isPrimitive: (value) => (types[value]! & ~PRIMITIVE) === 0,
		mayBeString: (value) => (types[value]! & Type.string) !== 0,
	};
}

/** Whether an operation that is no access to an element can run code of the program. */
function isQuiet(ir: FamilyIr, index: number, facts: EffectFacts): boolean {
	const op = ir.op[index]!;
	return (
		op === Op.Phi ||
		op === Op.Jump ||
		op === Op.Branch ||
		(isQuietOperation(op) &&
			(effectsOf(ir, index, facts) & (Effect.reenters | Effect.writes)) === 0)
	);
}

/**
 * Whether no loop with an access at a base can run code, by the types of the family as it
 * is now. A copy that was made on the assumption that some values come out as Numbers is
 * only kept if they did.
 */
function staysQuiet(analysis: FamilyAnalysis): boolean {
	const { ir } = analysis;
	const loops = analysis.loops;
	if (loops === undefined) return false;
	const { innermost } = loops;
	const fast = new Set<number>();
	for (let block = 0; block < ir.blocks; block++)
		for (let index = ir.blockStart[block]!; index < ir.blockStart[block + 1]!; index++) {
			const op = ir.op[index];
			if (op !== Op.ViewRead && op !== Op.ViewWrite && op !== Op.LengthRead) continue;
			if (innermost[block] === 0) return false;
			fast.add(innermost[block]!);
		}
	const types = analysis.speculativeTypes;
	const facts = factsOf(types);
	for (let block = 0; block < ir.blocks; block++) {
		if (!fast.has(innermost[block]!)) continue;
		for (let index = ir.blockStart[block]!; index < ir.blockStart[block + 1]!; index++) {
			const op = ir.op[index];
			if (op === Op.ViewRead || op === Op.ViewWrite || op === Op.LengthRead) continue;
			if (
				op === Op.PropertyKey
					? types[ir.b[index]!] !== Type.number
					: !isQuiet(ir, index, facts)
			)
				return false;
		}
	}
	return true;
}

/**
 * The inner loops that get a version, in the order of their headers. A loop qualifies
 * when one block enters it, nothing in it can run other code, and every access to an
 * element in it is to a typed array from outside the loop whose kind is known.
 */
function chooseLoops(
	analysis: FamilyAnalysis,
	growth: Growth,
	guesses: boolean,
): Array<Version> {
	const { ir, blockOf, dominators } = analysis;
	const loops = analysis.loops;
	if (loops === undefined) return [];
	const { innermost, start, end } = loops;
	const { predecessorStart, predecessors } = analysis.predecessors;
	const members = new Map<number, Array<number>>();
	for (let block = 0; block < ir.blocks; block++) {
		const header = innermost[block]! - 1;
		if (header < 0 || end[header]! - start[header]! !== 1) continue;
		const blocks = members.get(header);
		if (blocks === undefined) members.set(header, [block]);
		else blocks.push(block);
	}
	if (members.size === 0) return [];
	const types = analysis.speculativeTypes;
	const facts = factsOf(types);
	const isNumber = (value: number) => types[value] === Type.number;
	const integerOf = (value: number): number | undefined => {
		if (ir.op[value] !== Op.Number) return undefined;
		const constant = ir.constants[ir.a[value]!]!;
		return Number.isInteger(constant) ? constant : undefined;
	};
	/** Whether `value` counts up from integers that aren't negative, so it stays such an integer. */
	const countsUp = (value: number): boolean => {
		if (ir.op[value] !== Op.Phi) return false;
		const { phiStart, phiValues } = analysis.phis;
		for (let entry = phiStart[value]!; entry < phiStart[value + 1]!; entry++) {
			const input = phiValues[entry]!;
			if (input === value || (integerOf(input) ?? -1) >= 0) continue;
			if (ir.op[input] !== Op.Add) return false;
			const [left, right] = [ir.a[input]!, ir.b[input]!];
			const step = left === value ? right : right === value ? left : -1;
			if (step < 0 || (integerOf(step) ?? -1) < 0) return false;
		}
		return true;
	};
	/**
	 * The value that a branch which every way to `block` took found `key` below, or -1. One
	 * that is the length of `receiver` needs no look by the guard, so it comes first.
	 */
	const limitOf = (
		key: number,
		block: number,
		receiver: number,
		isInside: (value: number) => boolean,
		isGuessed: (value: number) => boolean,
	): number => {
		const counter = ir.op[key] === Op.PropertyKey ? ir.b[key]! : key;
		if (!countsUp(counter)) return -1;
		const { factStart, factBlocks, factRelations, factOthers } = analysis.proofs;
		let found = -1;
		for (let fact = factStart[counter]!; fact < factStart[counter + 1]!; fact++) {
			const limit = factOthers[fact]!;
			if (
				factRelations[fact] !== Relation.less ||
				!dominates(dominators, factBlocks[fact]!, block)
			)
				continue;
			if (isInside(limit)) {
				if (!isLengthRead(ir, limit) || expectedView(ir, ir.a[limit]!) < 0) continue;
				if (ir.a[limit] === receiver) return limit;
			} else if (!isNumber(limit) && !isGuessed(limit)) continue;
			if (found < 0) found = limit;
		}
		return found;
	};

	const chosen: Array<Version> = [];
	let left = growth.operations;
	for (const [header, blocks] of members) {
		if (chosen.length === MAX_VERSIONS) break;
		let size = 0;
		for (const block of blocks) size += ir.blockStart[block + 1]! - ir.blockStart[block]!;
		if (size > left) continue;
		let entering = -1;
		let entries = 0;
		for (let at = predecessorStart[header]!; at < predecessorStart[header + 1]!; at++) {
			const from = predecessors[at]!;
			if (innermost[from] === header + 1) continue;
			entering = from;
			entries++;
		}
		if (entries !== 1 || ir.op[ir.blockStart[entering + 1]! - 1] !== Op.Jump) continue;
		const receivers = new Map<number, Receiver>();
		const accesses = new Map<number, Access>();
		const isInside = (value: number) => innermost[blockOf[value]!] === header + 1;
		const receiverOf = (value: number): Receiver | undefined => {
			const known = receivers.get(value);
			if (known !== undefined) return known;
			if (isInside(value)) return undefined;
			const kind = expectedView(ir, value);
			if (kind < 0) return undefined;
			const receiver: Receiver = { value, kind, lengths: [] };
			receivers.set(value, receiver);
			return receiver;
		};
		const numbers = new Set<number>();
		let assumes = false;
		/**
		 * Whether a value is a Number, or with `guesses` may be found to be one: by the guard
		 * if it is from before the loop, and else by the types of the copy.
		 */
		const asNumber = (value: number): boolean => {
			if (isNumber(value)) return true;
			if (!guesses || (types[value]! & Type.number) === 0) return false;
			assumes = true;
			if (!isInside(value)) numbers.add(value);
			// What the loop starts a variable with decides what it can hold.
			else if (ir.op[value] === Op.Phi && blockOf[value] === header) {
				const jump = ir.blockStart[entering + 1]! - 1;
				return asNumber(ir.operands[ir.b[jump]! + value - ir.blockStart[header]!]!);
			}
			return true;
		};
		let fits = true;
		let elements = 0;
		for (const block of blocks) {
			for (
				let index = ir.blockStart[block]!;
				fits && index < ir.blockStart[block + 1]!;
				index++
			) {
				const op = ir.op[index]!;
				const [a, b, c] = [ir.a[index]!, ir.b[index]!, ir.c[index]!];
				if (op === Op.GetElement || op === Op.SetElement) {
					const receiver = receiverOf(a);
					// The key of a read-modify-write was converted for this receiver.
					const key = ir.op[b] === Op.PropertyKey && ir.a[b] === a ? ir.b[b]! : b;
					fits =
						receiver !== undefined &&
						asNumber(key) &&
						(op === Op.GetElement || asNumber(c));
					if (!fits) break;
					const limit = limitOf(b, block, a, isInside, (value) => numbers.has(value));
					accesses.set(index, { receiver: receiver!, key, limit });
					elements++;
				} else if (isLengthRead(ir, index)) {
					const receiver = receiverOf(a);
					fits = receiver !== undefined;
					receiver?.lengths.push(index);
				} else if (op === Op.PropertyKey)
					// Converting a Number for an object runs no code.
					fits = receiverOf(a) !== undefined && asNumber(b);
				else if (!isQuiet(ir, index, facts)) {
					fits = isQuietForNumbers(op, a);
					forEachValueOperand(ir, index, (value) => {
						fits &&= asNumber(value);
					});
				}
			}
			if (!fits) break;
		}
		if (!fits || elements === 0 || numbers.size > MAX_NUMBERS) continue;
		// A test and what it found per receiver and Number, and a comparison per limit.
		const guards = 4 * receivers.size + 3 * numbers.size + 2 * accesses.size + 2;
		if (size + guards > left) continue;
		left -= size + guards;
		chosen.push({
			header,
			blocks,
			entering,
			receivers: [...receivers.values()],
			accesses,
			numbers: [...numbers],
			assumes,
		});
	}
	return chosen;
}

/**
 * Gives the loops that qualify a fast version. `growth` is what the family may still
 * grow by, and a copy takes as many operations as its loop has.
 */
export function versionLoops(ir: FamilyIr, growth: Growth): FamilyIr {
	if (
		!hasLoop(ir) ||
		ir.async === true ||
		ir.generator === true ||
		hasFamilyFlag(ir, FamilyFlag.await) ||
		hasFamilyFlag(ir, FamilyFlag.suspend) ||
		// Only a `new` says what kind of typed array a value is expected to be.
		lacksFamilyFlag(ir, FamilyFlag.constructions) ||
		(lacksFamilyFlag(ir, FamilyFlag.elementReads) &&
			lacksFamilyFlag(ir, FamilyFlag.elementWrites))
	)
		return ir;
	let view = 0;
	while (view < ir.length && expectedView(ir, view) < 0) view++;
	if (view === ir.length) return ir;
	// A copy that assumes Numbers is checked against the types of the family it is in. If
	// one doesn't hold, the loops that assume nothing get their versions alone.
	for (const guesses of [true, false]) {
		const analysis = FamilyAnalysis.begin(ir, "optimize");
		const chosen = chooseLoops(analysis, growth, guesses);
		if (chosen.length === 0) {
			analysis.handOver();
			return ir;
		}
		const graph = toGraph(ir);
		const copies = new Copies(ir, graph, chosen);
		copies.make();
		const find = readReaching(graph, copies.definitions, (message) => {
			throw new Error(`${ir.name}: ${message}`);
		});
		const versioned = analysis.layOut(graph, find);
		const next = analysis.replace(versioned);
		if (chosen.every(({ assumes }) => !assumes) || staysQuiet(next)) {
			next.handOver();
			return versioned;
		}
		next.finish();
	}
	return ir;
}

/** Writes the copies of loops into the graph of their family. */
class Copies {
	readonly #ir: FamilyIr;
	readonly #graph: Graph;
	readonly #versions: ReadonlyArray<Version>;
	/** Per value of a loop with a version: the value that the copy has for it. */
	readonly #copyOf: Int32Array;
	/** Per value: the version whose loop defines it, or -1. */
	readonly #owner: Int32Array;
	/**
	 * Per value of a loop with a version: the blocks of the copy, which end with the
	 * copy's value in its place. Code after the loop reads whichever of the two ran.
	 */
	readonly definitions = new Map<number, Map<number, number>>();

	constructor(ir: FamilyIr, graph: Graph, versions: ReadonlyArray<Version>) {
		this.#ir = ir;
		this.#graph = graph;
		this.#versions = versions;
		this.#copyOf = new Int32Array(ir.length).fill(-1);
		this.#owner = new Int32Array(ir.length).fill(-1);
	}

	#add(op: number, a: number, b: number, c: number, position: number): number {
		const graph = this.#graph;
		graph.a.push(a);
		graph.b.push(b);
		graph.c.push(c);
		graph.position.push(position);
		return graph.op.push(op) - 1;
	}

	#block(): number {
		this.#graph.edges.push([]);
		return this.#graph.blocks.push([]) - 1;
	}

	#list(values: ReadonlyArray<number>): number {
		const { operands } = this.#graph;
		const first = operands.length;
		for (const value of values) operands.push(value);
		return first;
	}

	/** Copies every loop and puts its guard on the way in. */
	make(): void {
		for (const [number, version] of this.#versions.entries()) this.#copy(number, version);
	}

	#copy(
		number: number,
		{ header, blocks, entering, receivers, accesses, numbers }: Version,
	) {
		const ir = this.#ir;
		const graph = this.#graph;
		const copyOf = this.#copyOf;
		const owner = this.#owner;
		const last = graph.blocks[entering]!.pop()!;
		const position = ir.position[last]!;
		const copied = new Map<number, number>();
		for (const block of blocks) copied.set(block, this.#block());

		// What the guard finds of each receiver, in the block after its test.
		const bases = new Map<Receiver, number>();
		const lengths = new Map<Receiver, number>();
		const found = new Map<Receiver, Array<number>>();
		const byValue = new Map<number, Receiver>();
		for (const receiver of receivers) {
			byValue.set(receiver.value, receiver);
			const base = this.#add(Op.ViewBase, receiver.value, 0, 0, position);
			const length = this.#add(Op.ViewLength, receiver.value, 0, 0, position);
			bases.set(receiver, base);
			lengths.set(receiver, length);
			found.set(receiver, [base, length]);
		}
		// What stands for a value in the copy once the guard found it to be a Number: its
		// conversion, which does nothing to a Number and is one for the types.
		const converted = new Map<number, number>();
		for (const value of numbers)
			converted.set(value, this.#add(Op.ToNumber, value, 0, 0, position));
		const fromBefore = (value: number) => converted.get(value) ?? value;
		// Per receiver and limit that isn't its own length: the limit as the guard reads it.
		const limits = new Map<Receiver, Set<number>>();
		for (const { receiver, limit } of accesses.values()) {
			if (limit < 0) continue;
			// A length that the loop reads is what the guard found for its receiver.
			const read = isLengthRead(ir, limit) ? byValue.get(ir.a[limit]!) : undefined;
			const inLoop = read?.lengths.includes(limit) === true;
			if (inLoop && read === receiver) continue;
			const value = inLoop ? lengths.get(read)! : fromBefore(limit);
			const known = limits.get(receiver);
			if (known === undefined) limits.set(receiver, new Set([value]));
			else known.add(value);
		}

		for (const block of blocks) {
			const body = graph.blocks[copied.get(block)!]!;
			for (
				let index = ir.blockStart[block]!;
				index < ir.blockStart[block + 1]!;
				index++
			) {
				owner[index] = number;
				copyOf[index] = this.#add(
					ir.op[index]!,
					ir.a[index]!,
					ir.b[index]!,
					ir.c[index]!,
					ir.position[index]!,
				);
				body.push(copyOf[index]!);
				if (index === ir.blockStart[block + 1]! - 1) continue;
				const others = new Map<number, number>();
				for (const copy of copied.values()) others.set(copy, copyOf[index]!);
				this.definitions.set(index, others);
			}
		}
		const inCopy = (value: number) =>
			owner[value] === number ? copyOf[value]! : fromBefore(value);
		const target = (block: number) => copied.get(block) ?? block;
		for (const block of blocks) {
			for (
				let index = ir.blockStart[block]!;
				index < ir.blockStart[block + 1]!;
				index++
			) {
				const copy = copyOf[index]!;
				const op = ir.op[index]!;
				const access = accesses.get(index);
				if (access !== undefined) {
					const { receiver, key, limit } = access;
					const operands = [receiver.value, inCopy(key)];
					if (op === Op.SetElement) operands.push(inCopy(ir.c[index]!));
					operands.push(bases.get(receiver)!);
					if (limit < 0) operands.push(lengths.get(receiver)!);
					graph.op[copy] = op === Op.SetElement ? Op.ViewWrite : Op.ViewRead;
					graph.a[copy] = receiver.kind;
					graph.b[copy] = this.#list(operands);
					graph.c[copy] = operands.length;
					continue;
				}
				if (isLengthRead(ir, index)) {
					graph.op[copy] = Op.LengthRead;
					graph.c[copy] = lengths.get(byValue.get(ir.a[index]!)!)!;
					continue;
				}
				const shape = OPERAND_SHAPE[op]!;
				if ((shape & OperandColumn.a) !== 0) graph.a[copy] = inCopy(ir.a[index]!);
				if ((shape & OperandColumn.b) !== 0) graph.b[copy] = inCopy(ir.b[index]!);
				if ((shape & OperandColumn.c) !== 0) graph.c[copy] = inCopy(ir.c[index]!);
				if ((shape & OperandColumn.list) !== 0) {
					const first = ir.b[index]!;
					const passed: Array<number> = [];
					for (let entry = 0; entry < ir.c[index]!; entry++)
						passed.push(inCopy(ir.operands[first + entry]!));
					graph.b[copy] = this.#list(passed);
				}
				if (op === Op.Jump) graph.a[copy] = target(ir.a[index]!);
				else if (op === Op.Branch) {
					graph.b[copy] = target(ir.b[index]!);
					graph.c[copy] = target(ir.c[index]!);
				}
			}
		}

		// The jump into the loop goes on from a block of its own, where a guard that fails leads.
		const ordinary = this.#block();
		graph.blocks[ordinary]!.push(last);
		// Each test ends a block, which starts with what the tests before it found.
		let body = graph.blocks[entering]!;
		const test = (asked: number) => {
			const next = this.#block();
			body.push(asked, this.#add(Op.Branch, asked, next, ordinary, position));
			body = graph.blocks[next]!;
		};
		for (const receiver of receivers) {
			const { value, kind, lengths: reads } = receiver;
			test(this.#add(Op.IsView, value, kind, reads.length > 0 ? 1 : 0, position));
			body.push(...found.get(receiver)!);
		}
		for (const [value, number] of converted) {
			test(this.#add(Op.TypeofIs, value, TYPEOF_NUMBER, 0, position));
			body.push(number);
		}
		// Only a Number compares without running code, whatever version this is.
		const tested = new Set<number>([...lengths.values(), ...converted.values()]);
		for (const [receiver, values] of limits)
			for (const limit of values) {
				if (!tested.has(limit) && ir.op[limit] !== Op.Number) {
					test(this.#add(Op.TypeofIs, limit, TYPEOF_NUMBER, 0, position));
					tested.add(limit);
				}
				test(this.#add(Op.Le, limit, lengths.get(receiver)!, 0, position));
			}
		const passed: Array<number> = [];
		for (let entry = 0; entry < ir.c[last]!; entry++)
			passed.push(fromBefore(ir.operands[ir.b[last]! + entry]!));
		body.push(
			this.#add(
				Op.Jump,
				copied.get(header)!,
				this.#list(passed),
				passed.length,
				position,
			),
		);
	}
}

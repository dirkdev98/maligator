import type { FamilyAnalysis } from "./analysis.ts";
import { MEAN_BYTES, operationBytes } from "./code-size.ts";
import {
	constantValue,
	foldBinary,
	foldTypeofIs,
	foldUnary,
	makeConstant,
	settledByKinds,
	truthOf,
} from "./folding.ts";
import type { ConstantValue } from "./folding.ts";
import {
	FamilyFlag,
	forEachValueOperand,
	hasLoop,
	isBinary,
	isComparison,
	isConstant,
	lacksFamilyFlag,
	Op,
	toGraph,
} from "./ir.ts";
import type { FamilyIr, Graph } from "./ir.ts";
import { readReaching } from "./reaching-values.ts";
import { kindsByOperation } from "./types.ts";
import { ANY, Type } from "./value-types.ts";

/** What the operations that one jump gets copies of may take together. */
const MAX_COPIED_BYTES = 6 * MEAN_BYTES;
/** How many blocks one jump may lead past. */
const MAX_PASSED_BLOCKS = 8;

/** What a jump may get a copy of, besides constants and binary operations. */
const COPYABLE: ReadonlySet<number> = new Set<number>([
	Op.BitNot,
	Op.CaptureRead,
	Op.ConstantRead,
	Op.GetNamed,
	Op.IsEmpty,
	Op.IsNullish,
	Op.Neg,
	Op.Not,
	Op.SetNamed,
	Op.SetNamedSloppy,
	Op.String,
	Op.ToNumber,
	Op.ToString,
	Op.TypeOf,
	Op.TypeofIs,
]);

/**
 * Leads a jump past the branches that it decides, by what it gives a phi there: how a
 * protected block ended, or the answer of a copied body. It then goes straight to where the
 * last of them leads, with its own copies of the operations on the way.
 *
 * The blocks on the way stay for whatever else enters them. So a value that one defines has
 * another definition where the jump is, and what both reach reads a phi of them.
 */
export function leadPastBranches(analysis: FamilyAnalysis): FamilyIr {
	const { ir } = analysis;
	if (lacksFamilyFlag(ir, FamilyFlag.phis) || (ir.kind === "module" && !hasLoop(ir)))
		return ir;
	const { op, a, blockStart } = ir;
	let headers: Uint8Array | undefined;
	let graph: Graph | undefined;
	const definitions = new Map<number, Map<number, number>>();
	for (let block = 0; block < ir.blocks; block++) {
		const jump = blockStart[block + 1]! - 1;
		if (op[jump] !== Op.Jump) continue;
		const first = blockStart[a[jump]!]!;
		if (op[first] !== Op.Phi) continue;
		const last = blockStart[a[jump]! + 1]! - 1;
		if (op[last] === Op.Branch ? a[last]! < first : op[last] !== Op.Jump) continue;
		if (!passesKnown(ir, jump)) continue;
		headers ??= loopHeaders(ir);
		const path = new Path(ir);
		const way = path.follow(jump, headers);
		if (way === undefined) continue;
		graph ??= toGraph(ir);
		path.take(way, block, jump, graph);
		for (const passed of way.blocks)
			for (
				let value = blockStart[passed]!;
				value < blockStart[passed + 1]! - 1;
				value++
			) {
				let others = definitions.get(value);
				if (others === undefined)
					definitions.set(value, (others = new Map<number, number>()));
				others.set(block, path.standIn(value));
			}
	}
	if (graph === undefined) return ir;
	const find = readReaching(graph, definitions, (message) => {
		throw new Error(`${ir.name}: ${message}`);
	});
	return analysis.layOut(graph, find);
}

/** Whether a jump gives a phi something that can decide a branch. */
function passesKnown(ir: FamilyIr, jump: number): boolean {
	const { op, b, c, operands } = ir;
	for (let input = b[jump]!; input < b[jump]! + c[jump]!; input++) {
		const value = operands[input]!;
		if (op[value] !== Op.Phi && kindsByOperation(ir, value) !== undefined) return true;
	}
	return false;
}

/** The blocks that start a loop. A jump past one would give its loop another start. */
function loopHeaders(ir: FamilyIr): Uint8Array {
	const headers = new Uint8Array(ir.blocks);
	for (let block = 0; block < ir.blocks; block++) {
		const last = ir.blockStart[block + 1]! - 1;
		const op = ir.op[last];
		if (op === Op.Jump) {
			if (ir.a[last]! <= block) headers[ir.a[last]!] = 1;
		} else if (op === Op.Branch || op === Op.Check) {
			if (ir.b[last]! <= block) headers[ir.b[last]!] = 1;
			if (ir.c[last]! <= block) headers[ir.c[last]!] = 1;
		}
	}
	return headers;
}

/** Where a jump can go straight to. */
interface Way {
	readonly target: number;
	/** The jump that leads there, whose inputs its phis get. A branch leads to no phis. */
	readonly from: number | undefined;
	/** The blocks that it passes. */
	readonly blocks: ReadonlyArray<number>;
	/** How many operations of the path are in those. */
	readonly operations: number;
}

/** What a jump finds in the blocks that it goes through. */
class Path {
	readonly #ir: FamilyIr;
	/** What a phi gets on this path, and the copy of any other operation. */
	readonly #standIns = new Map<number, number>();
	/** The operations before the last instruction of each block, without the phis. */
	readonly #operations: Array<number> = [];
	/** The tests among those that have one answer on this path. */
	readonly #answers = new Map<number, boolean>();
	#bytes = 0;

	constructor(ir: FamilyIr) {
		this.#ir = ir;
	}

	/** What is in the place of a value where the jump is. */
	standIn(value: number): number {
		for (let by = this.#standIns.get(value); by !== undefined;) {
			value = by;
			by = this.#standIns.get(value);
		}
		return value;
	}

	/** How far `jump` leads past branches that it decides, if it does. */
	follow(jump: number, headers: Uint8Array): Way | undefined {
		const { op, a, b, c, blockStart, operands } = this.#ir;
		const blocks: Array<number> = [];
		let way: Way | undefined;
		let from = jump;
		let target = a[jump]!;
		while (blocks.length < MAX_PASSED_BLOCKS && headers[target] === 0) {
			const last = blockStart[target + 1]! - 1;
			if (op[last] !== Op.Branch && op[last] !== Op.Jump) break;
			let index = blockStart[target]!;
			for (let input = b[from]!; op[index] === Op.Phi; index++)
				this.#standIns.set(index, operands[input++]!);
			while (index < last && this.#pass(index)) index++;
			if (index < last) break;
			blocks.push(target);
			from = last;
			if (op[last] === Op.Branch) {
				const answer = this.#truth(a[last]!);
				if (answer === undefined) break;
				target = answer ? b[last]! : c[last]!;
				way = this.#wayTo(target, undefined, blocks);
			} else {
				target = a[last]!;
				// An empty block costs nothing to leave out.
				if (way?.operations === this.#operations.length)
					way = this.#wayTo(target, last, blocks);
			}
		}
		return way;
	}

	#wayTo(target: number, from: number | undefined, blocks: ReadonlyArray<number>): Way {
		return { target, from, blocks: blocks.slice(), operations: this.#operations.length };
	}

	/** Makes `jump`, which ends `block`, go `way`. */
	take({ target, from, operations }: Way, block: number, jump: number, graph: Graph) {
		const { b, c, operands } = this.#ir;
		const body = graph.blocks[block]!;
		body.pop();
		for (const index of this.#operations.slice(0, operations))
			body.push(this.#copy(index, graph));
		body.push(jump);
		graph.a[jump] = target;
		graph.b[jump] = graph.operands.length;
		const inputs =
			from === undefined ? [] : operands.subarray(b[from], b[from]! + c[from]!);
		graph.c[jump] = inputs.length;
		for (const input of inputs) graph.operands.push(this.standIn(input));
	}

	/** Adds an operation to the path, unless a copy would be too much or do something else. */
	#pass(index: number): boolean {
		const { op, a, b } = this.#ir;
		const code = op[index]!;
		if (!isConstant(code)) {
			const answer = this.#answer(index);
			if (answer !== undefined) this.#answers.set(index, answer);
			else {
				if (!isBinary(code) && !COPYABLE.has(code)) return false;
				const isNumeric =
					this.#kinds(a[index]!) === Type.number &&
					(!isBinary(code) || this.#kinds(b[index]!) === Type.number);
				this.#bytes += operationBytes(code, isNumeric);
				if (this.#bytes > MAX_COPIED_BYTES) return false;
			}
		}
		this.#operations.push(index);
		return true;
	}

	#answer(index: number): boolean | undefined {
		const { op, a, b, c } = this.#ir;
		const code = op[index]!;
		const left = this.#constant(a[index]!);
		if (left !== undefined) {
			if (code === Op.TypeofIs) return foldTypeofIs(left.value, b[index]!, c[index]!);
			if (code === Op.Not || code === Op.IsNullish)
				return Boolean(foldUnary(code, left.value));
			const right = isComparison(code) ? this.#constant(b[index]!) : undefined;
			if (right !== undefined) return Boolean(foldBinary(code, left.value, right.value));
		}
		return settledByKinds(this.#ir, index, (operand) => this.#kinds(operand));
	}

	#truth(value: number): boolean | undefined {
		const constant = this.#constant(value);
		return constant === undefined ? truthOf(this.#kinds(value)) : Boolean(constant.value);
	}

	#constant(value: number): { readonly value: ConstantValue } | undefined {
		const { op, a, constants, names } = this.#ir;
		const by = this.standIn(value);
		const answer = this.#answers.get(by);
		if (answer !== undefined) return { value: answer };
		const code = op[by]!;
		if (!isConstant(code) && code !== Op.String) return undefined;
		const entry = a[by]!;
		return {
			value: constantValue(
				code,
				code === Op.Number
					? constants[entry]!
					: code === Op.String
						? names[entry]!
						: entry,
			),
		};
	}

	#kinds(value: number): number {
		const by = this.standIn(value);
		return this.#answers.has(by) ? Type.boolean : (kindsByOperation(this.#ir, by) ?? ANY);
	}

	#copy(index: number, graph: Graph): number {
		const copy = graph.op.push(this.#ir.op[index]!) - 1;
		graph.a.push(this.#ir.a[index]!);
		graph.b.push(this.#ir.b[index]!);
		graph.c.push(this.#ir.c[index]!);
		graph.position.push(this.#ir.position[index]!);
		const answer = this.#answers.get(index);
		if (answer !== undefined) makeConstant(graph, copy, answer);
		else
			forEachValueOperand(graph, copy, (value, slot) => {
				if (typeof slot === "string") graph[slot][copy] = this.standIn(value);
			});
		this.#standIns.set(index, copy);
		return copy;
	}
}

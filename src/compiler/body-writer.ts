import type { FamilyAnalysis } from "./analysis.ts";
import { placeBody } from "./copies.ts";
import type { Returned } from "./copies.ts";
import { dominates } from "./dominators.ts";
import {
	FamilyFlag,
	hasFamilyFlag,
	isConstant,
	lacksFamilyFlag,
	mayThrow,
	NO_SOURCE,
	Op,
	PLACED_POSITIONS,
} from "./ir.ts";
import type { FamilyIr, Forwarding, Graph } from "./ir.ts";
import { RUNTIME } from "./runtime-operations.ts";
import type { RuntimeName } from "./runtime-operations.ts";

/**
 * Puts the body of one function of a declaration in another one, in place of a call. The
 * body reads what it captures from where the caller has it, may call other functions and
 * catch what they throw, and what it throws itself reaches the handler around the call.
 */

/** Where an operation of a placed body came from. */
export interface PlacedPosition {
	/** The function that it is from. */
	readonly family: string;
	/** Its source offset there. */
	readonly offset: number;
	/** The position of the call that the body took the place of. */
	readonly call: number;
}

/**
 * What the positions from `PLACED_POSITIONS` on stand for, in order. Each placed body has its
 * own, so that a trace names the call that ran it when a function has two.
 */
export type PlacedPositions = ReadonlyArray<PlacedPosition>;

/** A function with the bodies that were placed in it. */
export interface WithBodies {
	readonly ir: FamilyIr;
	readonly placed: PlacedPositions;
}

/** Runtime operations that belong to the activation they are in. */
const ACTIVATION: ReadonlySet<RuntimeName> = new Set([
	"argumentsObject",
	"directEval",
	"evalDeclarations",
	"publishSourceBuiltin",
	"superConstruct",
	"superConstructIterable",
	"superConstructSpread",
]);

/**
 * Whether a body means the same without an activation of its own. The functions that it makes
 * would get a second maker, whose vector may hold other bindings.
 */
export function canPlace(ir: FamilyIr): boolean {
	if (
		ir.async ||
		ir.generator ||
		ir.classConstructor !== undefined ||
		hasFamilyFlag(ir, FamilyFlag.rest) ||
		hasFamilyFlag(ir, FamilyFlag.invocation) ||
		hasFamilyFlag(ir, FamilyFlag.captures)
	)
		return false;
	if (lacksFamilyFlag(ir, FamilyFlag.runtime)) return true;
	for (let index = 0; index < ir.length; index++)
		if (ir.op[index] === Op.Runtime && ACTIVATION.has(RUNTIME[ir.a[index]!]!.name))
			return false;
	return true;
}

/** The bindings that a function reads from the vector it is made with. */
export function readBindings(ir: FamilyIr): ReadonlySet<string> {
	const read = new Set<string>();
	if (lacksFamilyFlag(ir, FamilyFlag.captureReads)) return read;
	for (let index = 0; index < ir.length; index++)
		if (ir.op[index] === Op.CaptureRead) read.add(ir.bindings[ir.a[index]!]!);
	return read;
}

/**
 * The values that a function gets with `vector` from the family that makes it, for a call in
 * that family, or undefined when one of them isn't there yet or can still change.
 */
export function capturedBy(
	callee: FamilyIr,
	vector: number,
	call: number,
	{ sources, blockOf, dominators }: FamilyAnalysis,
): ReadonlyMap<string, number> | undefined {
	const captured = new Map<string, number>();
	for (const binding of readBindings(callee)) {
		const write = sources.captureAt(vector, binding);
		if (write === undefined) return undefined;
		const { site } = write;
		const isBefore =
			blockOf[site] === blockOf[call]
				? site < call
				: dominates(dominators, blockOf[site]!, blockOf[call]!);
		if (!isBefore) return undefined;
		captured.set(binding, write.value);
	}
	return captured;
}

/** What a placed body takes from the call. */
interface Given {
	readonly receiver: number;
	readonly argument: (at: number) => number;
	readonly captured: (binding: string) => number;
	/** The position of the call. */
	readonly call: number;
}

/** Adds the operations of placed bodies to the graph of their caller. */
export class BodyWriter {
	readonly graph: Graph;
	readonly forward: Forwarding;
	readonly placed: Array<PlacedPosition> = [];
	/** Per handler, the block that goes on with a value however it was thrown. */
	readonly #caught = new Map<number, number>();

	constructor(graph: Graph, forward: Forwarding) {
		this.graph = graph;
		this.forward = forward;
	}

	/** Puts a body at the end of `block`. Returns the places where it ends. */
	place(callee: WithBodies, block: Array<number>, given: Given): Array<Returned> {
		const known = new Map<number, number>();
		return placeBody(this.graph, callee.ir, block, {
			receiver: given.receiver,
			argument: given.argument,
			captured: given.captured,
			position: (at) => this.#report(callee, at, given.call, known),
			newBlock: () => this.newBlock(),
			operation: (op, at) => this.operation(op, at),
			forward: this.forward,
		});
	}

	/** The position here of an operation of `callee`, which names the call that it runs for. */
	#report(
		callee: WithBodies,
		at: number,
		call: number,
		known: Map<number, number>,
	): number {
		if (at === NO_SOURCE) return at;
		let position = known.get(at);
		if (position !== undefined) return position;
		const inner =
			at < PLACED_POSITIONS ? undefined : callee.placed[at - PLACED_POSITIONS];
		const from =
			inner === undefined
				? { family: callee.ir.name, offset: at, call }
				: { ...inner, call: this.#report(callee, inner.call, call, known) };
		position = PLACED_POSITIONS + this.placed.push(from) - 1;
		known.set(at, position);
		return position;
	}

	/** Has everything that may throw in the blocks from `first` on, and in `body`, reach `handler`. */
	protect(body: Array<number>, first: number, handler: number, position: number): void {
		const { blocks } = this.graph;
		const end = blocks.length;
		this.#protect(body, handler, position);
		for (let at = first; at < end; at++) this.#protect(blocks[at]!, handler, position);
	}

	/** Ends a block after each operation that may throw, for the handler around the call. */
	#protect(body: Array<number>, handler: number, call: number): void {
		const { op, a, blocks, position } = this.graph;
		let from = body;
		for (let at = 0; at < from.length; at++) {
			const index = from[at]!;
			if (op[index] === Op.Throw) {
				from[at] = this.#throws(handler, position[index]!, a[index]!);
				return;
			}
			if (!mayThrow(op[index]!)) continue;
			let end = at + 1;
			while (isConstant(op[from[end]!]!)) end++;
			if (op[from[end]!] === Op.Check) return;
			const next = this.newBlock();
			const rest = blocks[next]!;
			rest.push(...from.splice(at + 1));
			from.push(this.operation(Op.Check, call, 0, next, handler));
			from = rest;
			at = -1;
		}
	}

	/** The jump that a `throw` of `value` becomes when `handler` surrounds the call. */
	#throws(handler: number, position: number, value: number): number {
		const { a, b, blocks, c, op, operands } = this.graph;
		const first = blocks[handler]![0]!;
		if (op[first] !== Op.Jump) return this.jump(this.#takes(handler), position, [value]);
		// The values that differ per place the handler is entered from come through a block
		// that only passes them on.
		const start = b[first]!;
		const passed = operands.slice(start, start + c[first]!);
		return this.jump(this.#takes(a[first]!), position, [value, ...passed]);
	}

	/**
	 * Where a handler goes on with what it caught, followed by the values its own phis
	 * give. A handler starts by taking the exception that a failed operation left, and a
	 * `throw` in a placed body leaves none: it passes its value, as one in the function itself
	 * does.
	 */
	#takes(handler: number): number {
		const known = this.#caught.get(handler);
		if (known !== undefined) return known;
		const { blocks, op, position } = this.graph;
		const target = this.newBlock();
		const body = blocks[handler]!;
		const at = body.findIndex((index) => op[index] === Op.Exception);
		const exception = body[at]!;
		const phis = body.slice(0, at);
		const entered = phis.map((phi) => this.operation(Op.Phi, position[phi]!));
		const taken = this.operation(Op.Exception, position[exception]!);
		op[exception] = Op.Phi;
		blocks[target] = [exception, ...phis, ...body.slice(at + 1)];
		blocks[handler] = [
			...entered,
			taken,
			this.jump(target, position[exception]!, [taken, ...entered]),
		];
		this.#caught.set(handler, target);
		return target;
	}

	newBlock(): number {
		this.graph.edges.push([]);
		return this.graph.blocks.push([]) - 1;
	}

	operation(op: number, position: number, a = 0, b = 0, c = 0): number {
		const graph = this.graph;
		graph.a.push(a);
		graph.b.push(b);
		graph.c.push(c);
		graph.position.push(position);
		return graph.op.push(op) - 1;
	}

	jump(target: number, position: number, values: ReadonlyArray<number>): number {
		const first = this.graph.operands.length;
		this.graph.operands.push(...values);
		return this.operation(Op.Jump, position, target, first, values.length);
	}
}

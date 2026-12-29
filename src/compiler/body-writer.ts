import type { FamilyAnalysis } from "./analysis.ts";
import { placeBody } from "./copies.ts";
import type { Returned } from "./copies.ts";
import { dominates } from "./dominators.ts";
import { GraphWriter } from "./graph-writer.ts";
import {
	FamilyFlag,
	hasFamilyFlag,
	lacksFamilyFlag,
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
export class BodyWriter extends GraphWriter {
	readonly forward: Forwarding;
	readonly placed: Array<PlacedPosition> = [];

	constructor(graph: Graph, forward: Forwarding) {
		super(graph);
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
}

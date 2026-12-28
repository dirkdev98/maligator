import { FamilyAnalysis } from "./analysis.ts";
import { homeOf } from "./available.ts";
import { dominates } from "./dominators.ts";
import {
	countOf,
	FamilyFlag,
	familyIr,
	hasFamilyFlag,
	lacksFamilyFlag,
	Op,
	toGraph,
	visitClosures,
} from "./ir.ts";
import type { FamilyIr } from "./ir.ts";
import { isInLoopOf } from "./loops.ts";

/** How many vectors that were there before are tried for a closure. */
const MAX_TRIED = 8;

/** A vector with what it holds: the value of each binding, by index into `bindings`. */
interface Vector {
	readonly made: number;
	readonly values: Map<number, number>;
}

/**
 * Lets a closure use the vector of one that was made before, if that holds the same
 * bindings. It gets slots for those that it lacks. The functions of a scope then share one,
 * also when they use each other.
 *
 * Both have to be made in the same round of a loop, or outside of the loop that the later
 * one is in, for values that it doesn't change. A vector doesn't survive a suspension, so
 * the functions of a coroutine only share one where none can come between them.
 */
export function shareVectors(ir: FamilyIr): FamilyIr {
	if (ir.vectors.length < 2 || countOf(ir, FamilyFlag.captureStores) < 2) return ir;
	const vectors = new Map<number, Vector>();
	for (let index = 0; index < ir.length; index++)
		if (ir.op[index] === Op.CaptureStore) {
			const made = ir.c[index]!;
			let vector = vectors.get(made);
			if (!vector) vectors.set(made, (vector = { made, values: new Map() }));
			vector.values.set(ir.a[index]!, ir.b[index]!);
		}
	if (vectors.size < 2) return ir;
	const analysis = FamilyAnalysis.begin(ir, "optimize");
	const { blockOf, dominators, loops } = analysis;
	const stretches = hasFamilyFlag(ir, FamilyFlag.await)
		? stretchesOf(analysis)
		: undefined;
	const isAround = (home: Vector, later: Vector): boolean => {
		const block = homeOf(analysis, home.made, blockOf[home.made]!);
		const at = blockOf[later.made]!;
		return (
			block !== -1 &&
			stretches?.[block] === stretches?.[at] &&
			dominates(dominators, block, at) &&
			isInLoopOf(loops, at, block)
		);
	};
	const holds = (home: Vector, later: Vector): boolean => {
		const block = blockOf[home.made]!;
		for (const [binding, value] of later.values) {
			const known = home.values.get(binding);
			// A value from a loop around both is new whenever the vector is.
			if (
				known === undefined ? !isInLoopOf(loops, block, blockOf[value]!) : known !== value
			)
				return false;
		}
		return true;
	};
	const kept: Array<Vector> = [];
	const homes = new Map<number, Vector>();
	for (const later of [...vectors.values()].sort((one, other) => one.made - other.made)) {
		const home = kept.findLast(
			(vector, index) =>
				index >= kept.length - MAX_TRIED &&
				isAround(vector, later) &&
				holds(vector, later),
		);
		if (home === undefined) {
			kept.push(later);
			continue;
		}
		homes.set(later.made, home);
		for (const [binding, value] of later.values) home.values.set(binding, value);
	}
	if (homes.size === 0) {
		analysis.handOver();
		return ir;
	}

	const graph = toGraph(ir);
	const stored = new Map<number, Map<number, number>>();
	for (const body of graph.blocks) {
		const left = body.filter((index) => {
			if (homes.has(index)) return false;
			if (ir.op[index] !== Op.CaptureStore) return true;
			const made = homes.get(ir.c[index]!)?.made ?? ir.c[index]!;
			let stores = stored.get(made);
			if (!stores) stored.set(made, (stores = new Map<number, number>()));
			const before = stores.get(ir.a[index]!);
			if (
				before !== undefined &&
				dominates(dominators, blockOf[before]!, blockOf[index]!)
			)
				return false;
			stores.set(ir.a[index]!, index);
			return true;
		});
		body.splice(0, body.length, ...left);
	}
	const grown = new Set(homes.values());
	for (const { made, values } of grown)
		graph.a[made] =
			graph.vectors.push([...values.keys()].map((binding) => ir.bindings[binding]!)) - 1;
	const shared = analysis.layOut(
		graph,
		(value) => homes.get(value)?.made ?? value,
		[...grown].map(({ made }) => made),
	);
	analysis.replace(shared).handOver();
	return shared;
}

/**
 * Per block, the first one of the stretch that it is in. One path leads from a block to each
 * other that it dominates in its stretch, and no suspension is on it.
 */
export function stretchesOf({
	ir,
	blockOf,
	predecessors: edges,
}: FamilyAnalysis): Int32Array {
	const { predecessorStart, predecessors } = edges;
	const suspends = new Uint8Array(ir.blocks);
	for (let index = 0; index < ir.length; index++)
		if (ir.op[index] === Op.Await) suspends[blockOf[index]!] = 1;
	const stretches = new Int32Array(ir.blocks);
	for (let block = 0; block < ir.blocks; block++) {
		const entry = predecessorStart[block]!;
		const before =
			predecessorStart[block + 1]! - entry === 1 ? predecessors[entry]! : block;
		stretches[block] =
			before < block && suspends[before] === 0 ? stretches[before]! : block;
	}
	return stretches;
}

/**
 * Leaves the vectors of `owner` with a slot for what the closures over them still read, and
 * points those reads at the slots.
 */
export function layOutVectors(owner: string, families: Map<string, FamilyIr>): void {
	const ir = families.get(owner)!;
	if (ir.vectors.length === 0) return;
	const read = ir.vectors.map(() => new Set<string>());
	const vectorOf = new Map<string, number>();
	visitClosures(ir, (index) => {
		const name = ir.closures[ir.a[index]!]!;
		const vector = ir.a[ir.b[index]!]!;
		if ((vectorOf.get(name) ?? vector) !== vector)
			throw new Error(`${name} is made over different vectors`);
		vectorOf.set(name, vector);
		const closure = families.get(name)!;
		if (lacksFamilyFlag(closure, FamilyFlag.captureReads)) return;
		for (let at = 0; at < closure.length; at++)
			if (closure.op[at] === Op.CaptureRead)
				read[vector]!.add(closure.bindings[closure.a[at]!]!);
	});
	const vectors = ir.vectors.map((bindings, vector) =>
		bindings.filter((binding) => read[vector]!.has(binding)),
	);
	replace(families, ir, familyIr(ir, { ...ir, vectors }, ir));
	for (const [name, vector] of vectorOf) {
		const closure = families.get(name)!;
		if (lacksFamilyFlag(closure, FamilyFlag.captureReads)) continue;
		const b = closure.b.slice();
		for (let index = 0; index < closure.length; index++) {
			if (closure.op[index] !== Op.CaptureRead) continue;
			const binding = closure.bindings[closure.a[index]!]!;
			b[index] = vectors[vector]!.indexOf(binding);
			if (b[index] === -1) throw new Error(`${name}: ${owner} gives it no ${binding}`);
		}
		replace(families, closure, familyIr(closure, { ...closure, b }, closure));
	}
}

function replace(families: Map<string, FamilyIr>, from: FamilyIr, to: FamilyIr): void {
	// A slot only says where the value of a binding is, so no operation gives another one.
	FamilyAnalysis.revise(from, to, "values", []);
	families.set(to.name, to);
}

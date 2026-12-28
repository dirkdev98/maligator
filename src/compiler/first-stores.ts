import { FamilyAnalysis } from "./analysis.ts";
import { effectsOf } from "./effects.ts";
import type { EffectFacts } from "./effects.ts";
import {
	FamilyFlag,
	forEachValueOperand,
	isConstant,
	lacksFamilyFlag,
	Op,
	toGraph,
} from "./ir.ts";
import type { FamilyIr } from "./ir.ts";
import { Effect, runtime } from "./runtime-operations.ts";
import { definesConstantName } from "./sites.ts";

const NEW_RECEIVER = runtime("newReceiver");

/** Stores of the longest run that machine code does at once. A constructor learns no more slots. */
const MAX_STORES = 16;

/** The stores that give the receiver of a copied constructor its first fields. */
export interface FirstStores {
	/** The definitions of class fields, then the assignments. The sites of each follow one another. */
	readonly defined: ReadonlyArray<number>;
	readonly assigned: ReadonlyArray<number>;
	/** The value that each field ends up with, in the order that the object gets them. */
	readonly fields: ReadonlyArray<number>;
	readonly last: number;
}

/** What a store puts under which constant name of `receiver`, or undefined for anything else. */
function storeInto(ir: FamilyIr, receiver: number, index: number) {
	const op = ir.op[index]!;
	const isDefined = op === Op.Runtime && definesConstantName(ir, index);
	if (!isDefined && op !== Op.SetNamed && op !== Op.SetNamedSloppy) return undefined;
	const start = ir.b[index]!;
	const object = isDefined ? ir.operands[start]! : ir.a[index]!;
	const value = isDefined ? ir.operands[start + 2]! : ir.c[index]!;
	if (object !== receiver || value === receiver) return undefined;
	const name = isDefined ? ir.a[ir.operands[start + 1]!]! : start;
	return { name: ir.names[name]!, value, isDefined };
}

/**
 * The stores into `receiver` that follow it with nothing but constants between them. Nothing
 * else sees the object until the last of them, and their values were there before it.
 */
export function firstStoresOf(
	ir: FamilyIr,
	receiver: number,
	predecessorStart: ArrayLike<number>,
): FirstStores | undefined {
	const defined: Array<number> = [];
	const assigned: Array<number> = [];
	const fields = new Map<string, number>();
	for (let index = receiver + 1; defined.length + assigned.length < MAX_STORES;) {
		const op = ir.op[index]!;
		if (op === Op.Check) {
			const next = ir.b[index]!;
			if (predecessorStart[next + 1]! - predecessorStart[next]! > 1) break;
			index = ir.blockStart[next]!;
			continue;
		}
		if (!isConstant(op)) {
			const store = storeInto(ir, receiver, index);
			if (store === undefined || (store.isDefined && assigned.length > 0)) break;
			(store.isDefined ? defined : assigned).push(index);
			fields.set(store.name, store.value);
		}
		index++;
	}
	const last = assigned.at(-1) ?? defined.at(-1);
	return last === undefined
		? undefined
		: { defined, assigned, fields: [...fields.values()], last };
}

/**
 * Moves what a copied constructor makes for its fields, such as an array or a string, ahead
 * of the receiver, so that its first stores follow one another. A program can't tell when
 * something nobody has seen yet was allocated, not even from a setter.
 */
export function gatherFirstStores(ir: FamilyIr): FamilyIr {
	if (lacksFamilyFlag(ir, FamilyFlag.receivers)) return ir;
	const facts: EffectFacts = {
		isPrimitive: (value) => isConstant(ir.op[value]!) || ir.op[value] === Op.String,
		mayBeString: () => true,
	};
	const moved = new Map<number, ReadonlyArray<number>>();
	for (let receiver = 0; receiver < ir.length; receiver++) {
		if (ir.op[receiver] !== Op.Runtime || ir.a[receiver] !== NEW_RECEIVER) continue;
		const ahead: Array<number> = [];
		let gathered = 0;
		for (let index = receiver + 1; ; index++) {
			if (storeInto(ir, receiver, index) !== undefined) {
				gathered = ahead.length;
				continue;
			}
			if ((effectsOf(ir, index, facts) & ~Effect.collects) !== 0) break;
			let isFree = true;
			forEachValueOperand(ir, index, (value) => (isFree &&= value !== receiver));
			if (!isFree) break;
			ahead.push(index);
		}
		if (ahead.slice(0, gathered).some((index) => !isConstant(ir.op[index]!)))
			moved.set(receiver, ahead.slice(0, gathered));
	}
	if (moved.size === 0) return ir;
	const analysis = FamilyAnalysis.begin(ir, "optimize");
	const graph = toGraph(ir);
	const leaving = new Set([...moved.values()].flat());
	for (const [at, block] of graph.blocks.entries())
		if (block.some((index) => moved.has(index)))
			graph.blocks[at] = block
				.filter((index) => !leaving.has(index))
				.flatMap((index) => [...(moved.get(index) ?? []), index]);
	const gathered = analysis.layOut(graph, undefined, []);
	analysis.replace(gathered).handOver();
	return gathered;
}

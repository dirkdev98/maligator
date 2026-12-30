import { FamilyAnalysis } from "./analysis.ts";
import { convertsSilently } from "./available.ts";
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
import { COPY_NAMES, definesConstantName, isObjectCopy } from "./sites.ts";
import { Type } from "./value-types.ts";

const NEW_RECEIVER = runtime("newReceiver");

/** Stores of the longest run that machine code does at once. */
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
 * something nobody has seen yet was allocated, not even from a setter. The copy that an
 * object literal starts with takes what the literal goes on with in the same way, as far as
 * that is the same whatever the copy runs.
 */
export function gatherFirstStores(ir: FamilyIr): FamilyIr {
	if (
		lacksFamilyFlag(ir, FamilyFlag.receivers) &&
		lacksFamilyFlag(ir, FamilyFlag.allocations)
	)
		return ir;
	const facts: EffectFacts = {
		isPrimitive: (value) => isConstant(ir.op[value]!) || ir.op[value] === Op.String,
		mayBeString: () => true,
	};
	const moved = new Map<number, ReadonlyArray<number>>();
	const copies: Array<number> = [];
	for (let receiver = 0; receiver < ir.length; receiver++) {
		if (ir.op[receiver] !== Op.Runtime) continue;
		if (isObjectCopy(ir, receiver) && ir.c[receiver]! > COPY_NAMES) copies.push(receiver);
		if (ir.a[receiver] !== NEW_RECEIVER) continue;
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
	if (moved.size === 0 && copies.length === 0) return ir;
	const analysis = FamilyAnalysis.begin(ir, "optimize");
	const leaving = new Set([...moved.values()].flat());
	const graph = toGraph(ir);
	const changed = copies.filter((copy) => {
		const start = graph.operands.length;
		const operands = takeDefinitions(analysis, copy, moved, leaving);
		if (operands === undefined) return false;
		graph.b[copy] = start;
		graph.operands.push(...operands);
		return true;
	});
	if (leaving.size === 0) {
		analysis.handOver();
		return ir;
	}
	for (const [at, block] of graph.blocks.entries())
		if (block.some((index) => leaving.has(index)))
			graph.blocks[at] = block
				.filter((index) => !leaving.has(index))
				.flatMap((index) => [...(moved.get(index) ?? []), index]);
	const gathered = analysis.layOut(graph, undefined, changed);
	analysis.replace(gathered).handOver();
	return gathered;
}

/**
 * The operands of an object copy with the values that it can define itself, or undefined
 * without any. What makes those `moved` ahead of it, and their definitions go. Nothing else
 * sees the object before the literal is complete, and the copy has all of the names in
 * order already, so it doesn't matter which of them get their value first.
 */
function takeDefinitions(
	analysis: FamilyAnalysis,
	copy: number,
	moved: Map<number, ReadonlyArray<number>>,
	leaving: Set<number>,
): ReadonlyArray<number> | undefined {
	const { ir, blockOf } = analysis;
	const block = blockOf[copy]!;
	const facts: EffectFacts = {
		isPrimitive: (value) => convertsSilently(analysis, value, block),
		mayBeString: (value) => (analysis.kindsIn(value, block) & Type.string) !== 0,
	};
	const start = ir.b[copy]!;
	const operands = Array.from(ir.operands.subarray(start, start + ir.c[copy]!));
	const places = new Map<string, number>();
	for (let at = COPY_NAMES; at < operands.length; at += 2)
		places.set(ir.names[ir.a[operands[at]!]!]!, at + 1);
	/** What follows the copy: whether it can be made ahead of it. */
	const isFree = new Map([[copy, false]]);
	const ahead = new Set<number>();
	const need = (value: number) => {
		if (isFree.get(value) !== true || ahead.has(value)) return;
		ahead.add(value);
		forEachValueOperand(ir, value, need);
	};
	const before = leaving.size;
	for (let index = copy + 1; places.size > 0 && blockOf[index] === block; index++) {
		const op = ir.op[index]!;
		// What is made before a suspension has to outlive it.
		if (op === Op.Await || op === Op.Suspend) break;
		const store = storeInto(ir, copy, index);
		if (store?.isDefined === true) {
			const place = places.get(store.name);
			// The last definition of a name counts, so only the first one can go.
			places.delete(store.name);
			const isChecked = ir.op[index + 1] === Op.Check;
			if (place === undefined || isChecked || isFree.get(store.value) === false) continue;
			operands[place] = store.value;
			need(store.value);
			leaving.add(index);
			continue;
		}
		let free =
			!leaving.has(index) &&
			op !== Op.Captures &&
			(effectsOf(ir, index, facts) & ~Effect.collects) === 0;
		let isUsed = false;
		forEachValueOperand(ir, index, (value) => {
			isUsed ||= value === copy;
			free &&= isFree.get(value) !== false;
		});
		if (isUsed) break;
		isFree.set(index, free);
	}
	if (leaving.size === before) return undefined;
	for (const index of ahead) leaving.add(index);
	moved.set(
		copy,
		[...ahead].sort((one, other) => one - other),
	);
	return operands;
}

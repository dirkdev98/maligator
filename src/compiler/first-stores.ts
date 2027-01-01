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
import {
	COPY_NAMES,
	definesConstantName,
	inheritedBy,
	isObjectCopy,
	namesKeptBy,
} from "./sites.ts";
import { Type } from "./value-types.ts";

const NEW_RECEIVER = runtime("newReceiver");
const KEEP_SLOTS = runtime("keepSlots");

/** Stores of the longest run that machine code does at once. */
const MAX_STORES = 16;

/** The stores that give the object of a constructor its first fields. */
export interface FirstStores {
	/** The definitions of class fields, then the assignments. The sites of each follow one another. */
	readonly defined: ReadonlyArray<number>;
	readonly assigned: ReadonlyArray<number>;
	/** The value that each field ends up with by its name, in the order that the object gets them. */
	readonly fields: ReadonlyMap<string, number>;
	readonly last: number;
}

/** Whether an operation answers or gets an object that has no fields of this constructor yet. */
const startsObject = (ir: FamilyIr, index: number): boolean =>
	ir.op[index] === Op.Runtime &&
	(ir.a[index] === NEW_RECEIVER || ir.a[index] === KEEP_SLOTS);

/** Whether a value is that object. */
function isObjectOf(ir: FamilyIr, start: number, value: number): boolean {
	if (ir.a[start] === NEW_RECEIVER) return value === start;
	const object = ir.operands[ir.b[start]!]!;
	const from = ir.op[value] === Op.Cell ? ir.a[value]! : value;
	return from === object || (ir.op[from] === Op.This && ir.op[object] === Op.This);
}

/**
 * What a store puts under which constant name of the object from `start`, or undefined for
 * anything else.
 */
function storeInto(ir: FamilyIr, start: number, index: number) {
	const op = ir.op[index]!;
	const isDefined = op === Op.Runtime && definesConstantName(ir, index);
	if (!isDefined && op !== Op.SetNamed && op !== Op.SetNamedSloppy) return undefined;
	const at = ir.b[index]!;
	const object = isDefined ? ir.operands[at]! : ir.a[index]!;
	const value = isDefined ? ir.operands[at + 2]! : ir.c[index]!;
	if (!isObjectOf(ir, start, object) || isObjectOf(ir, start, value)) return undefined;
	const name = isDefined ? ir.a[ir.operands[at + 1]!]! : at;
	return { name: ir.names[name]!, value, isDefined };
}

/**
 * The stores into the object from `start` that follow it with nothing but constants between
 * them. Nothing else sees the object until the last of them, and their values were there before
 * it. An object that keeps slots gets these only for names of its own constructor.
 */
export function firstStoresOf(
	ir: FamilyIr,
	start: number,
	predecessorStart: ArrayLike<number>,
): FirstStores | undefined {
	if (!startsObject(ir, start)) return undefined;
	const defined: Array<number> = [];
	const assigned: Array<number> = [];
	const fields = new Map<string, number>();
	const own =
		ir.a[start] === KEEP_SLOTS
			? new Set(namesKeptBy(ir, start).slice(inheritedBy(ir, start)))
			: undefined;
	for (let index = start + 1; defined.length + assigned.length < MAX_STORES;) {
		const op = ir.op[index]!;
		if (op === Op.Check || op === Op.Jump) {
			const next = op === Op.Check ? ir.b[index]! : ir.a[index]!;
			if (predecessorStart[next + 1]! - predecessorStart[next]! > 1) break;
			index = ir.blockStart[next]!;
			continue;
		}
		if (!isConstant(op)) {
			const store = storeInto(ir, start, index);
			if (store === undefined || (store.isDefined && assigned.length > 0)) break;
			if (own?.has(store.name) === false) break;
			(store.isDefined ? defined : assigned).push(index);
			fields.set(store.name, store.value);
		}
		index++;
	}
	const last = assigned.at(-1) ?? defined.at(-1);
	return last === undefined ? undefined : { defined, assigned, fields, last };
}

/**
 * Moves what a constructor makes for its fields, such as an array or a string, ahead of where
 * its object is new, so that its first stores follow one another. A program can't tell when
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
	let analysis: FamilyAnalysis | undefined;
	let block = 0;
	const facts: EffectFacts = {
		isPrimitive(value) {
			if (isConstant(ir.op[value]!) || ir.op[value] === Op.String) return true;
			analysis ??= FamilyAnalysis.begin(ir, "optimize");
			return convertsSilently(analysis, value, block);
		},
		mayBeString: () => true,
	};
	const moved = new Map<number, ReadonlyArray<number>>();
	const copies: Array<number> = [];
	for (let start = 0; start < ir.length; start++) {
		if (ir.op[start] !== Op.Runtime) continue;
		if (isObjectCopy(ir, start) && ir.c[start]! > COPY_NAMES) copies.push(start);
		if (!startsObject(ir, start)) continue;
		const ahead: Array<number> = [];
		let gathered = 0;
		while (ir.blockStart[block + 1]! <= start) block++;
		for (let index = start + 1; ; index++) {
			if (storeInto(ir, start, index) !== undefined) {
				gathered = ahead.length;
				continue;
			}
			if ((effectsOf(ir, index, facts) & ~Effect.collects) !== 0) break;
			let isFree = true;
			forEachValueOperand(
				ir,
				index,
				(value) => (isFree &&= !isObjectOf(ir, start, value)),
			);
			if (!isFree) break;
			ahead.push(index);
		}
		if (ahead.slice(0, gathered).some((index) => !isConstant(ir.op[index]!)))
			moved.set(start, ahead.slice(0, gathered));
	}
	if (moved.size === 0 && copies.length === 0) {
		analysis?.handOver();
		return ir;
	}
	analysis ??= FamilyAnalysis.begin(ir, "optimize");
	const leaving = new Set([...moved.values()].flat());
	const graph = toGraph(ir);
	const changed = copies.filter((copy) => {
		const start = graph.operands.length;
		const operands = takeDefinitions(analysis!, copy, moved, leaving);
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

import type { FamilyAnalysis } from "./analysis.ts";
import { STRING_BUILTINS } from "./builtins.ts";
import { dominates } from "./dominators.ts";
import { effectsOf, isPure } from "./effects.ts";
import type { EffectFacts } from "./effects.ts";
import { MODULE_BODY } from "./graph.ts";
import {
	cellSlot,
	equalityImmediate,
	FamilyFlag,
	hasFamilyFlag,
	hasLiterals,
	isBinary,
	keepsBigInt,
	isComparison,
	isConstant,
	isFilledCell,
	isSettledCell,
	mayThrow,
	namesPrivateField,
	Op,
	receiverOf,
	toGraph,
} from "./ir.ts";
import type { Graph } from "./ir.ts";
import { lockedKind } from "./locked-paths.ts";
import { Effect, RUNTIME, runtime } from "./runtime-operations.ts";
import { kindsByOperation, kindsIn } from "./types.ts";
import { onlyRefusesNullish } from "./value-answers.ts";
import { NULLISH, PRIMITIVE, Type } from "./value-types.ts";

/** Which edge of its final `Branch` a block always takes. */
export const Taken = { either: 0, truthy: 1, falsy: 2 } as const;

/** A family in the middle of a rewrite, which the walk continues. */
export interface Rewriting {
	readonly analysis: FamilyAnalysis;
	/** The operations as rewritten so far, under their indices in the analyzed family. */
	readonly graph: Graph;
	/** The blocks that can run. The walk clears those a known branch cuts off. */
	readonly executable: Uint8Array;
	/** Per block, a `Taken`. The walk adds the branches a dominating one answers. */
	readonly taken: Uint8Array;
	/** Per operation, its `Effect` bits, which the walk fills in. */
	readonly effects: Uint8Array;
	/** What an operation's value was replaced by, or the operation itself. */
	readonly find: (value: number) => number;
	replace(value: number, by: number): void;
}

/**
 * The block from which on the value of operation `index` in `block` can be read, or -1 if
 * there is none. A handler does not get the value of the operation that ends a checked
 * block, so that one's home is the block the check continues in.
 */
export function homeOf(analysis: FamilyAnalysis, index: number, block: number): number {
	const { ir } = analysis;
	const last = ir.blockStart[block + 1]! - 1;
	if (ir.op[last] !== Op.Check || !mayThrow(ir.op[index]!)) return block;
	const { predecessorStart } = analysis.predecessors;
	const next = ir.b[last]!;
	return predecessorStart[next + 1]! - predecessorStart[next]! === 1 ? next : -1;
}

/**
 * Whether converting `value` in `block` neither runs code nor throws. Most operations decide
 * that alone, so a function whose conversions read only those needs no solve.
 */
export function convertsSilently(
	analysis: FamilyAnalysis,
	value: number,
	block: number,
): boolean {
	const kinds = kindsByOperation(analysis.ir, value) ?? analysis.types[value]!;
	return (
		(kinds & ~PRIMITIVE) === 0 ||
		(kindsIn(analysis, value, kinds, block) & ~PRIMITIVE) === 0
	);
}

// Match the native string index limit and Number formatter's buffer.
export const MAX_STRING_LENGTH = 0x7fff_ffff;
const MAX_NUMBER_TEXT_LENGTH = 32;
const TEMPLATE_LENGTH = runtime("templateLength");
const TEMPLATE_PART = runtime("templatePart");

/**
 * The lengths of template prefixes that can't get past the limit, which then need no check. A
 * numeric substitution needs none if all parts before it are bounded.
 */
function boundedTemplates(analysis: FamilyAnalysis, graph: Graph): ReadonlySet<number> {
	const { ir, blockOf } = analysis;
	const bounds = new Map<number, number>();
	const textOf = (value: number): string | undefined => {
		const a = graph.a[value]!;
		switch (graph.op[value]) {
			case Op.Number:
				return String(graph.constants[a]);
			case Op.String:
				return graph.names[a];
			case Op.Boolean:
				return String(a === 1);
			case Op.Undefined:
				return "undefined";
			case Op.Null:
				return "null";
		}
		return undefined;
	};
	const numberOf = (value: number) =>
		graph.op[value] === Op.Number ? graph.constants[graph.a[value]!] : undefined;
	const searched = hasFamilyFlag(ir, FamilyFlag.runtime) ? ir.length : 0;
	for (let index = 0; index < searched; index++) {
		if (graph.op[index] !== Op.Runtime || graph.a[index] !== TEMPLATE_LENGTH) continue;
		const start = graph.b[index]!;
		const prefix = graph.operands[start]!;
		const part = graph.operands[start + 1]!;
		const quasi = numberOf(graph.operands[start + 2]!);
		const before = numberOf(prefix) ?? bounds.get(prefix);
		if (before === undefined || quasi === undefined) continue;
		const source =
			ir.op[part] === Op.Runtime && ir.a[part] === TEMPLATE_PART
				? ir.operands[ir.b[part]!]!
				: part;
		const added =
			textOf(part)?.length ??
			(analysis.kindsIn(source, blockOf[index]!) === Type.number
				? MAX_NUMBER_TEXT_LENGTH
				: MAX_STRING_LENGTH);
		const bound = before + added + quasi;
		if (bound <= MAX_STRING_LENGTH) bounds.set(index, bound);
	}
	return new Set(bounds.keys());
}

/**
 * What each operation of `graph` does, by the kinds that its operands have where it is. They
 * are those of the revision, which rewriting an operand to the same value leaves right.
 */
function effectsWhere(
	analysis: FamilyAnalysis,
	graph: Graph,
): (index: number, isOwnData: boolean) => number {
	const { ir, blockOf } = analysis;
	const bounded = boundedTemplates(analysis, graph);
	let block = 0;
	const facts: EffectFacts = {
		isPrimitive: (value) =>
			isConstant(graph.op[value]!) ||
			graph.op[value] === Op.String ||
			convertsSilently(analysis, value, block),
		mayBeString: (value) => (analysis.kindsIn(value, block) & Type.string) !== 0,
	};
	const ownDataFacts: EffectFacts = { ...facts, isOwnData: () => true };
	const refusesNothing = (index: number) =>
		onlyRefusesNullish(ir, index) &&
		(analysis.kindsIn(ir.operands[ir.b[index]!]!, block) & NULLISH) === 0;
	// Reading one doesn't depend on what ran before it either.
	const readsLocked = (index: number) =>
		(graph.op[index] === Op.GetNamed || graph.op[index] === Op.Global) &&
		lockedKind(graph, index) !== undefined;
	const readsStringMethod = (index: number) =>
		graph.op[index] === Op.GetNamed &&
		graph.fixedBuiltins === true &&
		STRING_BUILTINS.has(graph.names[graph.b[index]!]!) &&
		analysis.kindsIn(graph.a[index]!, block) === Type.string;
	return (index, isOwnData) => {
		block = blockOf[index]!;
		if (
			bounded.has(index) ||
			refusesNothing(index) ||
			readsLocked(index) ||
			readsStringMethod(index)
		)
			return 0;
		return effectsOf(graph, index, isOwnData ? ownDataFacts : facts);
	};
}

/** Kinds of key besides the operation codes, which key the values of operations. */
const Key = {
	/** a: a value that equals no other. */
	unique: 0,
	/** a: the key of a condition. Whether it is truthy. */
	truth: 240,
	/** a: an object, b: a name. That the object has an own, writable data property. */
	layout: 241,
	/** a: an object, b: a name. The value of that property. */
	slot: 242,
	/** a: an object, b: a private name. That the object has it. */
	private: 243,
	/** a: an object, b: a private name. What the field of that name holds. */
	field: 244,
	/** a, b: operands. What `++` or `--` makes of the first. */
	update: 245,
	/** a: a name. The private name that is a constant. */
	privateName: 246,
} as const;

const LOAD_PRIVATE = runtime("loadPrivate");
const REQUIRE_PRIVATE = runtime("requirePrivate");
/** The runtime operations after which their first operand has the private name in the second. */
const GIVES_PRIVATE = new Uint8Array(RUNTIME.length);
for (const name of [
	"definePrivate",
	"loadPrivate",
	"requirePrivate",
	"storePrivate",
] as const)
	GIVES_PRIVATE[runtime(name)] = 1;
/**
 * The runtime operations whose writes leave every fact standing: the walk follows a
 * private field itself, and keeps no fact about a slot of a context.
 */
const WRITES_APART = Uint8Array.from(GIVES_PRIVATE);
for (const name of ["initializeContext", "assignContext"] as const)
	WRITES_APART[runtime(name)] = 1;

type MemoryObserver = (op: number, a: number) => void;

let observer: MemoryObserver | undefined;

/**
 * Diagnostic mode: tells, from now on, the operation code and first field of every operation
 * after which the walk no longer trusts what it read of objects and bindings.
 */
export function observeForgottenMemory(observe: MemoryObserver | undefined): void {
	observer = observe;
}

// What a `truth` fact holds instead of a value.
const TRUTHY = -1;
const FALSY = -2;

/** How many facts about one key a lookup tries, which bounds a wide switch. */
const MAX_TRIED = 16;

/**
 * How many objects entering a phi may be asked for a name, per operation of the family.
 * Many names read after many joins multiply however few facts are passed on; with this
 * limit the walk stays linear, and small objects never get near it.
 */
const JOIN_LOOKUPS = 4;

/**
 * Pure operations that call a helper where their operands do not rule it out. Their
 * results are kept across calls; the others take a few instructions, less than
 * saving a value around a call.
 */
function callsHelper(op: number): boolean {
	return (
		op === Op.TypeOf || op === Op.ToString || op === Op.StrictEq || op === Op.StrictNe
	);
}

function accessesName(op: number): boolean {
	return op === Op.GetNamed || op === Op.SetNamed || op === Op.SetNamedSloppy;
}

/**
 * One forward walk that leaves out what is known already. It visits every block
 * after the blocks that dominate it and keeps one table of facts, each holding from
 * its home block down. A fact ends in one of three ways:
 *
 * - A pure expression over SSA values never changes, and neither does what a branch
 *   proved for the blocks its edge dominates. A cheap one is still computed again
 *   once other code ran, rather than kept across the call.
 * - A capture slot never changes either, but its fact stays in its block: a read is
 *   two loads, cheaper than a register held across blocks.
 * - The value of a module cell ends like that of a property, unless the cell is settled.
 * - An own data property ends with its layout at the first operation that may run
 *   other code, or that writes for the runtime without running any: which object such
 *   a write reaches is not followed. A proven write to the same name through any
 *   reference ends only its value, since the reference may be the same object.
 * - A private field ends like such a value, but a private name never leaves an object
 *   that has it.
 *
 * Every change takes the next tick. A block whose predecessors ended with different
 * ticks, or that a later block enters again, counts as a change of its own, so a fact
 * holds exactly when nothing newer changed what it says.
 *
 * What a branch proved comes from `Proofs`, which knows a test by its operation. The walk adds
 * that tests of equal values have equal answers, and that a test may be the negation of another.
 *
 * Returns the named accesses that reach an own, writable data property for certain, in order.
 */
export function reuseAvailableValues(rewriting: Rewriting): ReadonlyArray<number> {
	const { analysis, graph, executable, taken, effects, find } = rewriting;
	const { ir, scratch, predecessors: edges } = analysis;
	const { predecessorStart, predecessors } = edges;
	const { conditions } = analysis.proofs;
	const effectsAt = effectsWhere(analysis, graph);
	const ownData: Array<number> = [];

	// Keys, interned so that equal ones share a number. Zero means none.
	let size = 64;
	while (size < ir.length) size *= 2;
	const buckets = scratch.int32(size);
	const keyKind = [0];
	const keyA = [0];
	const keyB = [0];
	const nextKey = [0];
	const newest = [0];
	const intern = (kind: number, a: number, b: number): number => {
		const hash = Math.imul(Math.imul(a, 0x9e3779b1) ^ (b * 31 + kind), 0x85ebca6b);
		const bucket = (hash ^ (hash >>> 15)) & (size - 1);
		for (let key = buckets[bucket]!; key !== 0; key = nextKey[key]!)
			if (keyA[key] === a && keyB[key] === b && keyKind[key] === kind) return key;
		const key = keyKind.push(kind) - 1;
		keyA.push(a);
		keyB.push(b);
		nextKey.push(buckets[bucket]!);
		newest.push(0);
		buckets[bucket] = key;
		return key;
	};
	const valueKey = scratch.int32(ir.length);
	let numbers: Map<number, number> | undefined;
	/** The key of a value, equal for values that are always the same. */
	const keyOf = (operand: number): number => {
		const value = find(operand);
		if (valueKey[value] !== 0) return valueKey[value]!;
		const op = graph.op[value]!;
		let key: number;
		if (op === Op.Number) {
			// A `Map` keeps NaN but not the sign of zero.
			const constant = graph.constants[graph.a[value]!]!;
			const zero = Object.is(constant, -0) ? 1 : 0;
			let row = (numbers ??= new Map<number, number>()).get(constant);
			if (row === undefined) numbers.set(constant, (row = numbers.size));
			key = intern(op, row, zero);
		} else if (
			op === Op.Undefined ||
			op === Op.Null ||
			op === Op.Boolean ||
			op === Op.String ||
			op === Op.This ||
			op === Op.Invocation ||
			op === Op.CaptureRead
		)
			key = intern(op, graph.a[value]!, 0);
		else if (op === Op.ClosureRead)
			key = intern(op, keyOf(graph.a[value]!), graph.b[value]!);
		else key = intern(Key.unique, value, 0);
		valueKey[value] = key;
		return key;
	};

	let tick = 0;
	/** When the last operation ran that may have changed any object. */
	let memory = 0;
	const memoryAfter = scratch.int32(ir.blocks);
	/**
	 * Per name, when a proven write last changed a property of that name. A block comes
	 * after everything on the paths to it, so one table covers them all; a write in a
	 * sibling arm only makes it more careful.
	 */
	let written: Array<number> = [];

	/** When the family last stored in the vector of a closure, which a `ClosureRead` can be of. */
	let published = 0;
	/** Per slot, when the family last wrote to a module cell with it, whatever the module. */
	let assigned: Map<number, number> | undefined;

	const factValue = [0, 0];
	const factHome = [0, 0];
	// Fact 1 is from before the first tick, so it never holds: it answers with no.
	const REFUSED = 1;
	const factSince = [0, -1];
	const olderFact = [0, 0];
	const record = (key: number, value: number, home: number, since: number) => {
		factValue.push(value);
		factHome.push(home);
		factSince.push(since);
		olderFact.push(newest[key]!);
		newest[key] = factValue.length - 1;
	};
	const learn = (key: number, value: number, home: number) => {
		if (home >= 0) record(key, value, home, tick);
	};
	/** The newest fact about `key` that holds in `block`, given when it last changed. */
	const known = (key: number, block: number, changed: number): number => {
		let fact = newest[key]!;
		for (let tried = 0; fact !== 0 && tried < MAX_TRIED; tried++) {
			if (factSince[fact]! < changed) return 0;
			const home = factHome[fact]!;
			if (home === block || dominates(analysis.dominators, home, block)) return fact;
			fact = olderFact[fact]!;
		}
		return 0;
	};
	/** The key for the truth of `condition`, and whether it states the opposite. */
	let opposite = false;
	const truthKey = (condition: number): number => {
		opposite = false;
		let value = find(condition);
		while (graph.op[value] === Op.Not) {
			opposite = !opposite;
			value = find(graph.a[value]!);
		}
		let key = keyOf(value);
		const kind = keyKind[key];
		// Only the equalities have a negation that is exact for NaN.
		if (kind === Op.StrictNe || kind === Op.Ne) {
			opposite = !opposite;
			key = intern(kind === Op.Ne ? Op.Eq : Op.StrictEq, keyA[key]!, keyB[key]!);
		} else if ((kind === Op.TypeofIs || kind === Op.IsNullish) && keyB[key]! % 2 === 1) {
			opposite = !opposite;
			key = intern(kind, keyA[key]!, keyB[key]! - 1);
		}
		return intern(Key.truth, key, 0);
	};
	/** Has the answer hold that the only way into `block` gave a test, unless it was known. */
	const learnCondition = (block: number) => {
		const condition = conditions[block] ?? -1;
		if (condition < 0) return;
		if (taken[predecessors[predecessorStart[block]!]!] !== Taken.either) return;
		const key = truthKey(condition >> 1);
		learn(key, (condition & 1) === Number(opposite) ? FALSY : TRUTHY, block);
	};
	const truthOf = (condition: number, block: number): boolean | undefined => {
		const value = find(condition);
		if (graph.op[value] === Op.Boolean) return graph.a[value] === 1;
		const fact = known(truthKey(value), block, 0);
		return fact === 0 ? undefined : (factValue[fact] === TRUTHY) !== opposite;
	};

	/**
	 * When each object got its value whose layout can be known: one that a literal made,
	 * or a phi that only such objects enter.
	 */
	let described: Map<number, number> | undefined;
	/** The names the family reads or writes. No fact is kept about another one. */
	let nameKeys: Map<string, number> | undefined;
	const collectNames = (): Map<string, number> => {
		const keys = new Map<string, number>();
		for (let index = 0; index < ir.length; index++) {
			if (!accessesName(graph.op[index]!)) continue;
			const name = graph.names[graph.b[index]!]!;
			if (!keys.has(name)) keys.set(name, keys.size);
		}
		written = Array.from(keys, () => 0);
		return keys;
	};
	const learnLiteral = (object: number, block: number) => {
		const { userStart, users } = analysis.uses;
		let accessed = false;
		for (let use = userStart[object]!; use < userStart[object + 1]! && !accessed; use++) {
			const user = ir.op[users[use]!]!;
			accessed = accessesName(user) || user === Op.Jump;
		}
		const literal = graph.literals[graph.a[object]!]!;
		if (!accessed || !literal.every(({ kind }) => kind === "data")) return;
		const names = (nameKeys ??= collectNames());
		(described ??= new Map()).set(object, tick);
		const home = homeOf(analysis, object, block);
		literal.forEach(({ name: text }, field) => {
			const name = names.get(text);
			if (name === undefined) return;
			learn(intern(Key.layout, object, name), object, home);
			learn(
				intern(Key.slot, object, name),
				find(graph.operands[graph.b[object]! + field]!),
				home,
			);
		});
	};
	/**
	 * A phi has the properties that every object entering it has at that edge. Passing
	 * them all on would cost fields times joins, so the walk only notes that the phi may
	 * have some, and an access asks for the one it needs.
	 */
	const describePhi = (phi: number, block: number) => {
		const { phiStart, phiValues, phiJumps } = analysis.phis;
		for (let entry = phiStart[phi]!; entry < phiStart[phi + 1]!; entry++) {
			const from = analysis.blockOf[phiJumps[entry]!]!;
			if (executable[from] === 0) continue;
			if (from >= block || !described!.has(find(phiValues[entry]!))) return;
		}
		described!.set(phi, tick);
	};
	let lookups = ir.length * JOIN_LOOKUPS;
	/**
	 * Answers whether a phi has `name`, after the phis that enter it. A chain of those
	 * can be as long as the function, hence no recursion.
	 */
	const provePhi = (outermost: number, name: number) => {
		const { blockOf } = analysis;
		const { phiStart, phiValues, phiJumps } = analysis.phis;
		const asked = [outermost];
		newest[intern(Key.layout, outermost, name)] = REFUSED;
		for (let next = 0; next < asked.length; next++) {
			const phi = asked[next]!;
			for (let entry = phiStart[phi]!; entry < phiStart[phi + 1]!; entry++) {
				if (executable[blockOf[phiJumps[entry]!]!] === 0) continue;
				if (--lookups < 0) return;
				const object = find(phiValues[entry]!);
				if (graph.op[object] !== Op.Phi) continue;
				const key = intern(Key.layout, object, name);
				if (newest[key] !== 0) continue;
				newest[key] = REFUSED;
				asked.push(object);
			}
		}
		// Every object that enters a described phi comes before it.
		asked.sort((left, right) => left - right);
		for (let next = 0; next < asked.length; next++) {
			const phi = asked[next]!;
			let every = true;
			for (let entry = phiStart[phi]!; every && entry < phiStart[phi + 1]!; entry++) {
				const from = blockOf[phiJumps[entry]!]!;
				if (executable[from] === 0) continue;
				const key = intern(Key.layout, find(phiValues[entry]!), name);
				every = known(key, from, memoryAfter[from]!) !== 0;
			}
			if (every)
				record(intern(Key.layout, phi, name), phi, blockOf[phi]!, described!.get(phi)!);
		}
	};

	const access = (index: number, block: number): boolean => {
		const object = find(receiverOf(graph, graph.a[index]!));
		if (described?.has(object) !== true) return false;
		const name = nameKeys!.get(graph.names[graph.b[index]!]!)!;
		const layout = intern(Key.layout, object, name);
		if (newest[layout] === 0 && graph.op[object] === Op.Phi) provePhi(object, name);
		if (known(layout, block, memory) === 0) return false;
		const slot = intern(Key.slot, object, name);
		if (graph.op[index] === Op.GetNamed) {
			const changed = Math.max(memory, written[name]!);
			const fact = known(slot, block, changed);
			if (fact !== 0) rewriting.replace(index, factValue[fact]!);
			else learn(slot, index, homeOf(analysis, index, block));
		} else {
			written[name] = ++tick;
			learn(slot, find(graph.c[index]!), homeOf(analysis, index, block));
		}
		return true;
	};

	/** Per key of a private name, when the family last stored a field of that name. */
	let stored: Map<number, number> | undefined;
	/**
	 * When it last stored any private field, and one whose name can be the same as that of
	 * another key. Two constant names are different, and of the others only two captured bindings
	 * of the family itself: a copied body brings along what its own function captured.
	 */
	let storedLast = 0;
	let storedUnclear = 0;
	/** Whether operation `index` on a private name does nothing that isn't known already. */
	const accessPrivate = (index: number, block: number): boolean => {
		const op = graph.op[index]!;
		const isConstant = op !== Op.Runtime;
		const start = graph.b[index]!;
		const object = keyOf(isConstant ? graph.a[index]! : graph.operands[start]!);
		const name = isConstant
			? intern(
					Key.privateName,
					(nameKeys ??= collectNames()).get(graph.names[start]!)!,
					0,
				)
			: keyOf(graph.operands[start + 1]!);
		const isOwn = isConstant || keyKind[name] === Op.CaptureRead;
		const home = homeOf(analysis, index, block);
		const has = intern(Key.private, object, name);
		const had = known(has, block, 0) !== 0;
		if (!had) learn(has, index, home);
		if (!isConstant && graph.a[index] === REQUIRE_PRIVATE) return had;
		const field = intern(Key.field, object, name);
		if (isConstant ? op === Op.GetNamed : graph.a[index] === LOAD_PRIVATE) {
			const changed = isOwn
				? Math.max(storedUnclear, stored?.get(name) ?? 0)
				: storedLast;
			const fact = known(field, block, Math.max(memory, changed));
			if (fact === 0) {
				learn(field, index, home);
				return false;
			}
			rewriting.replace(index, factValue[fact]!);
			return true;
		}
		storedLast = ++tick;
		if (isOwn) (stored ??= new Map()).set(name, tick);
		else storedUnclear = tick;
		learn(field, find(isConstant ? graph.c[index]! : graph.operands[start + 2]!), home);
		return false;
	};

	/** Whether module-level code runs between two operations of the family. */
	let interleaves: boolean | undefined;
	const cellKey = (cell: number) => cellSlot(cell) * 2 + Number(isSettledCell(cell));
	const readCell = (index: number, block: number): boolean => {
		const cell = graph.c[index]!;
		const key = intern(Op.ModuleRead, graph.a[index]!, cellKey(cell));
		const settled =
			isSettledCell(cell) &&
			(cell >= 0 ||
				isFilledCell(cell) ||
				!(interleaves ??=
					ir.name === MODULE_BODY ||
					hasFamilyFlag(ir, FamilyFlag.await) ||
					hasFamilyFlag(ir, FamilyFlag.suspend)));
		const fact = known(
			key,
			block,
			settled ? 0 : Math.max(memory, assigned?.get(cellSlot(cell)) ?? 0),
		);
		if (fact !== 0) rewriting.replace(index, factValue[fact]!);
		else learn(key, index, homeOf(analysis, index, block));
		return fact !== 0;
	};
	const writeCell = (index: number, block: number) => {
		const start = graph.b[index]!;
		const signed = graph.constants[graph.a[graph.operands[start]!]!]!;
		(assigned ??= new Map()).set(cellSlot(signed), ++tick);
		const value = find(graph.operands[start + graph.c[index]! - 1]!);
		const home = homeOf(analysis, index, block);
		for (const settled of [0, 1])
			learn(
				intern(Op.ModuleRead, graph.a[index]!, cellSlot(signed) * 2 + settled),
				value,
				home,
			);
	};

	const compute = (index: number, block: number) => {
		const op = graph.op[index]!;
		let a = keyOf(graph.a[index]!);
		let b =
			isBinary(op) || op === Op.CodeUnit || op === Op.OnlyUnit
				? keyOf(graph.b[index]!)
				: 0;
		if (op === Op.TypeofIs || op === Op.IsNullish || op === Op.Int32Of)
			b = graph.b[index]! * 2 + graph.c[index]!;
		// Each conversion does something else with a BigInt.
		if (op === Op.ToNumber) b = graph.b[index]!;
		if (b < a && op >= Op.Eq && op <= Op.StrictNe) [a, b] = [b, a];
		const isUpdate = op === Op.Add && keepsBigInt(graph, index);
		const key = intern(isUpdate ? Key.update : op, a, b);
		valueKey[index] = key;
		if (
			isComparison(op) ||
			op === Op.Not ||
			op === Op.IsNullish ||
			op === Op.IsEmpty ||
			op === Op.TypeofIs
		) {
			const truth = truthOf(index, block);
			if (truth !== undefined) {
				graph.op[index] = Op.Boolean;
				graph.a[index] = Number(truth);
				graph.b[index] = 0;
				graph.c[index] = 0;
				valueKey[index] = 0;
				return;
			}
		}
		if (isImmediateTest(index)) return;
		const fact = known(key, block, callsHelper(op) ? 0 : memory);
		// An error path that repeats the `typeof` of a check makes its own text, as the
		// check asks for the kind alone.
		const isApart =
			fact !== 0 &&
			op === Op.TypeOf &&
			factHome[fact] !== block &&
			!isTextRead(factValue[fact]!);
		if (fact !== 0 && !isApart) rewriting.replace(index, factValue[fact]!);
		else learn(key, index, homeOf(analysis, index, block));
	};
	/** Whether something still reads the text of a `typeof` once its comparisons ask for a kind. */
	const isTextRead = (value: number): boolean => {
		const { userStart, users } = analysis.uses;
		for (let at = userStart[value]!; at < userStart[value + 1]!; at++)
			if (graph.op[users[at]!] === ir.op[users[at]!]) return true;
		return false;
	};
	/**
	 * A comparison with null, undefined or a boolean is one compare that its branch
	 * absorbs. Keeping its result for a second reader would cost more than repeating it.
	 */
	const isImmediateTest = (index: number): boolean =>
		isComparison(graph.op[index]!) &&
		(equalityImmediate(graph.op[find(graph.a[index]!)]!, true) ||
			equalityImmediate(graph.op[find(graph.b[index]!)]!, true));

	/** Whether the edge from `from` into `block` can still be taken. */
	const enters = (from: number, block: number): boolean => {
		if (executable[from] === 0) return false;
		if (taken[from] === Taken.either) return true;
		const last = ir.blockStart[from + 1]! - 1;
		return (taken[from] === Taken.truthy ? ir.b[last] : ir.c[last]) === block;
	};
	let cut = false;
	/** Sets the state at the start of `block`, or returns false when nothing enters it. */
	const enter = (block: number): boolean => {
		let first = -1;
		let same = true;
		let again = false;
		for (let at = predecessorStart[block]!; at < predecessorStart[block + 1]!; at++) {
			const from = predecessors[at]!;
			if (!enters(from, block)) continue;
			if (from >= block) {
				// A loop that only itself enters is dead with its header.
				again ||= first >= 0 || !cut || !dominates(analysis.dominators, block, from);
				continue;
			}
			if (first < 0) first = from;
			else if (memoryAfter[from] !== memoryAfter[first]) same = false;
		}
		if (first < 0 && !again && block > 0) return false;
		memory = first < 0 || again || !same ? ++tick : memoryAfter[first]!;
		return true;
	};
	/** After a branch lost an edge, a phi may have one value left. */
	const collapsePhi = (phi: number) => {
		const { phiStart, phiValues, phiJumps } = analysis.phis;
		let same = -1;
		for (let entry = phiStart[phi]!; entry < phiStart[phi + 1]!; entry++) {
			const from = analysis.blockOf[phiJumps[entry]!]!;
			if (executable[from] === 0) continue;
			const input = find(phiValues[entry]!);
			if (input === phi || input === same) continue;
			if (same !== -1) return;
			same = input;
		}
		if (same !== -1) rewriting.replace(phi, same);
	};

	for (let block = 0; block < ir.blocks; block++) {
		if (executable[block] === 0) continue;
		if (!enter(block)) {
			executable[block] = 0;
			continue;
		}
		learnCondition(block);
		const last = ir.blockStart[block + 1]! - 1;
		for (let index = ir.blockStart[block]!; index < last; index++) {
			if (find(index) !== index) continue;
			const op = graph.op[index]!;
			if (op === Op.Phi) {
				if (cut) collapsePhi(index);
				if (described !== undefined && find(index) === index) describePhi(index, block);
				continue;
			}
			let own = false;
			if (op === Op.CaptureRead) {
				const key = keyOf(index);
				const fact = newest[key]!;
				if (fact !== 0 && factHome[fact] === block) {
					rewriting.replace(index, factValue[fact]!);
					continue;
				}
				learn(key, index, block);
			} else if (op === Op.ClosureRead) {
				const key = keyOf(index);
				const fact = known(key, block, Math.max(memory, published));
				if (fact !== 0) {
					rewriting.replace(index, factValue[fact]!);
					continue;
				}
				learn(key, index, homeOf(analysis, index, block));
			} else if (op === Op.CaptureStore) published = ++tick;
			else if (op === Op.ModuleRead) {
				if (readCell(index, block)) continue;
			} else if (op === Op.ModuleInitialize || op === Op.ModuleAssign)
				writeCell(index, block);
			else if (
				op === Op.Runtime
					? GIVES_PRIVATE[graph.a[index]!] === 1
					: namesPrivateField(graph, index)
			) {
				if (accessPrivate(index, block)) {
					effects[index] = 0;
					continue;
				}
			} else if (accessesName(op)) {
				own = access(index, block);
				if (own) ownData.push(index);
			}
			const found = effectsAt(index, own);
			effects[index] = found;
			if (
				(found & Effect.reenters) !== 0 ||
				(op === Op.Runtime &&
					(found & Effect.writes) !== 0 &&
					WRITES_APART[graph.a[index]!] === 0)
			) {
				memory = ++tick;
				observer?.(op, graph.a[index]!);
			} else if (isPure(op)) compute(index, block);
			else if (op === Op.Object) learnLiteral(index, block);
		}
		if (ir.op[last] === Op.Branch && taken[block] === Taken.either) {
			const truth = truthOf(graph.a[last]!, block);
			if (truth !== undefined) {
				taken[block] = truth ? Taken.truthy : Taken.falsy;
				cut = true;
			}
		}
		memoryAfter[block] = memory;
	}
	return ownData;
}

/**
 * The accesses that `reuseAvailableValues` finds in a family as it is. The walk follows a value
 * through what it would have replaced, so it needs a graph to write in, which nobody else sees.
 */
export function findOwnData(analysis: FamilyAnalysis): Int32Array {
	const { ir } = analysis;
	if (!hasLiterals(ir) || !ir.op.some(accessesName)) return new Int32Array();
	const forward = Array.from(ir.op, (_, index) => index);
	return Int32Array.from(
		reuseAvailableValues({
			analysis,
			graph: toGraph(ir),
			executable: new Uint8Array(ir.blocks).fill(1),
			taken: new Uint8Array(ir.blocks),
			effects: new Uint8Array(ir.length),
			find(value) {
				while (forward[value] !== value) value = forward[value]!;
				return value;
			},
			replace(value, by) {
				forward[value] = by;
			},
		}),
	);
}

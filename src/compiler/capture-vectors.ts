import { FamilyAnalysis, OptionalRevisits } from "./analysis.ts";
import { homeOf } from "./available.ts";
import { dominates } from "./dominators.ts";
import { mayRaise, mayReenter } from "./effects.ts";
import {
	captureKindMask,
	ClosureCall,
	countOf,
	contextReadKinds,
	CONTEXT_FIXED_SYMBOL,
	FamilyFlag,
	familyIr,
	hasFamilyFlag,
	isTerminator,
	lacksFamilyFlag,
	Op,
	READ_CONTEXT,
	successors,
	toGraph,
	visitClosures,
} from "./ir.ts";
import type { FamilyIr } from "./ir.ts";
import { CONTEXT_KIND_WORK } from "./limits.ts";
import { isLockedFunction } from "./locked-paths.ts";
import { isInLoopOf } from "./loops.ts";
import { assignOwnedText } from "./owned-context-text.ts";
import type { OwnedTextEdits } from "./owned-context-text.ts";
import { Operand, operandUse, runtime } from "./runtime-operations.ts";
import { kindsByOperation, kindsIn, registeredSymbolName } from "./types.ts";
import { DeclarationCaptures } from "./value-answers.ts";
import type { CaptureWrite, ContextWrite, ValueSources } from "./value-answers.ts";
import { ANY, Type } from "./value-types.ts";

type StoredValue = { readonly ir: FamilyIr; readonly value: number };
type KindsObserver = (
	place: "copy" | "cell",
	kinds: number,
	stores: ReadonlyArray<StoredValue>,
	reason?: string,
) => void;

let observeKinds: KindsObserver | undefined;

export function observeCaptureKinds(observe: KindsObserver | undefined): void {
	observeKinds = observe;
}

/** How many vectors that were there before are tried for a closure. */
const MAX_TRIED = 8;

/** A captured value available at an operation in the activation that owns its vector. */
export function capturedValueAt(
	analysis: FamilyAnalysis,
	vector: number,
	binding: string,
	use: number,
): number | undefined {
	const write = analysis.sources.captureAt(vector, binding);
	if (write === undefined) return undefined;
	const { blockOf } = analysis;
	const home = blockOf[write.site]!;
	const block = blockOf[use]!;
	return (home === block ? write.site < use : dominates(analysis.dominators, home, block))
		? write.value
		: undefined;
}

/**
 * Resolves a copied body's captures from the vector in this activation. A mutable
 * binding keeps using its context cell, which is the value the vector held.
 */
export function takeClosureReadsApart(analysis: FamilyAnalysis): FamilyIr {
	const { ir } = analysis;
	if (
		lacksFamilyFlag(ir, FamilyFlag.closures) ||
		lacksFamilyFlag(ir, FamilyFlag.captureStores)
	)
		return ir;
	let forwarded: Map<number, number> | undefined;
	for (
		let index = ir.op.indexOf(Op.ClosureRead);
		index >= 0;
		index = ir.op.indexOf(Op.ClosureRead, index + 1)
	) {
		const closure = ir.a[index]!;
		if (ir.op[closure] !== Op.Closure) continue;
		const vector = ir.b[closure]!;
		const binding = ir.vectors[ir.a[vector]!]![ir.b[index]!];
		if (binding === undefined) continue;
		const value = capturedValueAt(analysis, vector, binding, index);
		if (value === undefined) continue;
		const resolved = (forwarded ??= new Map<number, number>());
		resolved.set(index, resolved.get(value) ?? value);
	}
	if (forwarded === undefined) return ir;
	const reads = forwarded;
	const graph = toGraph(ir);
	for (const [block, operations] of graph.blocks.entries())
		graph.blocks[block] = operations.filter((index) => !reads.has(index));
	return analysis.layOut(graph, (index) => reads.get(index) ?? index);
}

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
 * Leaves slots for the surviving reads and gives them the union of what the maker stores.
 * Callers visit makers before their children so a store can use the kinds of its own captures.
 */
export function layOutVectors(owner: string, families: Map<string, FamilyIr>): void {
	const ir = families.get(owner)!;
	if (ir.vectors.length === 0) return;
	const read = ir.vectors.map(() => new Set<string>());
	const vectorOf = new Map<string, number>();
	let calls = ir.c;
	visitClosures(ir, (index) => {
		const name = ir.closures[ir.a[index]!]!;
		const vector = ir.a[ir.b[index]!]!;
		if ((vectorOf.get(name) ?? vector) !== vector)
			throw new Error(`${name} is made over different vectors`);
		vectorOf.set(name, vector);
		const closure = families.get(name)!;
		// Invocation operands include the callee observed by sloppy arguments.
		const mode =
			closure.async ||
			closure.generator ||
			closure.classConstructor !== undefined ||
			hasFamilyFlag(closure, FamilyFlag.invocation)
				? ClosureCall.functionObject
				: ClosureCall.environment;
		if (calls[index] !== mode) {
			if (calls === ir.c) calls = calls.slice();
			calls[index] = mode;
		}
		if (lacksFamilyFlag(closure, FamilyFlag.captureReads)) return;
		for (let at = 0; at < closure.length; at++)
			if (closure.op[at] === Op.CaptureRead)
				read[vector]!.add(closure.bindings[closure.a[at]!]!);
	});
	let trimmed = false;
	const vectors = ir.vectors.map((bindings, vector) => {
		if (bindings.length === read[vector]!.size) return bindings;
		trimmed = true;
		return bindings.filter((binding) => read[vector]!.has(binding));
	});
	const kinds = storedKinds(ir, read);
	if (trimmed || calls !== ir.c)
		replace(families, ir, familyIr(ir, { ...ir, vectors, c: calls }, ir));
	for (const [name, vector] of vectorOf) {
		const closure = families.get(name)!;
		if (lacksFamilyFlag(closure, FamilyFlag.captureReads)) continue;
		let b = closure.b;
		let c = closure.c;
		const changed: Array<number> = [];
		for (let index = 0; index < closure.length; index++) {
			if (closure.op[index] !== Op.CaptureRead) continue;
			const binding = closure.bindings[closure.a[index]!]!;
			const slot = vectors[vector]!.indexOf(binding);
			if (slot === -1) throw new Error(`${name}: ${owner} gives it no ${binding}`);
			if (b[index] !== slot) {
				if (b === closure.b) b = b.slice();
				b[index] = slot;
			}
			const stored = kinds[vector]?.get(binding) ?? 0;
			const excluded = captureKindMask(stored & ANY, (stored & UNLOCKED) === 0);
			if (excluded !== c[index]) {
				if (c === closure.c) c = c.slice();
				c[index] = excluded;
				changed.push(index);
			}
		}
		if (b !== closure.b || c !== closure.c)
			replace(
				families,
				closure,
				familyIr(closure, { ...closure, b, c }, closure),
				changed,
			);
	}
}

/** Next to the kinds of a variable: something else than a locked built-in function. */
const UNLOCKED = ANY + 1;

function storedKinds(
	ir: FamilyIr,
	read: ReadonlyArray<ReadonlySet<string>>,
): Array<Map<string, number> | undefined> {
	const kinds: Array<Map<string, number> | undefined> = [];
	if (lacksFamilyFlag(ir, FamilyFlag.captureStores)) return kinds;
	const branches = countOf(ir, FamilyFlag.branches) !== 0;
	let analysis: FamilyAnalysis | undefined;
	try {
		for (let site = 0; site < ir.length; site++) {
			if (ir.op[site] !== Op.CaptureStore) continue;
			const vector = ir.a[ir.c[site]!]!;
			const binding = ir.bindings[ir.a[site]!]!;
			if (!read[vector]!.has(binding)) continue;
			const row = (kinds[vector] ??= new Map<string, number>());
			const before = row.get(binding) ?? 0;
			if (before === (ANY | UNLOCKED)) continue;
			const value = ir.b[site]!;
			let stored = kindsByOperation(ir, value);
			if (stored === undefined || (branches && (stored & (stored - 1)) !== 0)) {
				analysis ??= FamilyAnalysis.begin(ir, "calls");
				stored = storeKindsAt(analysis, site, value, stored);
			}
			row.set(binding, before | stored | (isLockedFunction(ir, value) ? 0 : UNLOCKED));
		}
	} finally {
		analysis?.handOver();
	}
	return kinds;
}

function storeKindsAt(
	analysis: FamilyAnalysis,
	site: number,
	value: number,
	kinds: number | undefined,
): number {
	if (kinds === undefined) return analysis.kindsIn(value, analysis.blockOf[site]!);
	const { factStart } = analysis.proofs;
	return factStart[value] === factStart[value + 1]
		? kinds
		: kindsIn(analysis, value, kinds, analysis.blockOf[site]!);
}

function replace(
	families: Map<string, FamilyIr>,
	from: FamilyIr,
	to: FamilyIr,
	changed: ReadonlyArray<number> = [],
): void {
	FamilyAnalysis.revise(from, to, "values", changed);
	families.set(to.name, to);
}

interface ContextFamily {
	readonly name: string;
	readonly owner: string | null;
	readonly ir: FamilyIr;
}

interface Cell {
	readonly owner: ContextFamily;
	kinds: number;
	ambiguousWrite: boolean;
	readonly stores: Array<readonly [ContextFamily, ContextWrite]>;
}

interface ContextCells {
	readonly ownershipClosed: boolean;
	readonly reads: ReadonlyMap<ContextFamily, ReadonlyMap<number, ReadonlyArray<Cell>>>;
	readonly omitted: ReadonlyMap<ContextFamily, ReadonlyMap<number, string>> | undefined;
}

type ContextBailout = "quota" | "direct eval" | "mapped arguments" | "unknown write";

function contextFamilies(
	families: ReadonlyMap<string, FamilyIr>,
	reachable: ReadonlyArray<string>,
	ownerOf: (family: string) => string | null,
): Map<string, ContextFamily> {
	return new Map(
		reachable.map((name) => [
			name,
			{ name, owner: ownerOf(name), ir: families.get(name)! },
		]),
	);
}

function contextSources(body: ContextFamily): ValueSources {
	return FamilyAnalysis.answer(body.ir, "calls", "sources");
}

/** Publishes what successful cell reads can return, across all copies and assignments. */
export function layOutContextKinds(
	families: Map<string, FamilyIr>,
	reachable: ReadonlyArray<string>,
	ownerOf: (family: string) => string | null,
	ownedText?: Map<string, OwnedTextEdits>,
): boolean {
	if (!reachable.some((name) => countOf(families.get(name)!, FamilyFlag.contextReads)))
		return false;
	const bodies = contextFamilies(families, reachable, ownerOf);
	const quota = new OptionalRevisits(CONTEXT_KIND_WORK);
	const input = contextCells(bodies, quota);
	if (typeof input === "string") {
		if (observeKinds !== undefined) observeCells(bodies, input);
		return false;
	}
	const { reads } = input;
	// Ownership uses the complete access set and needs no facts about the values it stores.
	if (ownedText !== undefined && input.ownershipClosed) {
		const edits = assignOwnedText(reads);
		const copyContext = runtime("copyContext");
		if (
			edits.size !== 0 &&
			![...bodies.values()].some(({ ir }) =>
				ir.op.some((op, site) => op === Op.Runtime && ir.a[site] === copyContext),
			)
		) {
			for (const [family, edit] of edits) ownedText.set(family, edit);
		}
	}
	const complete = solveCells(reads, quota);
	if (observeKinds !== undefined) observeCells(bodies, complete ? input : "quota");
	if (!complete) return false;
	let published = false;
	for (const [body, sites] of reads) {
		const contextKinds = readCellKinds(sites, false);
		if (contextKinds.size === 0) continue;
		const { ir } = body;
		replace(families, ir, familyIr({ ...ir, contextKinds }, ir, ir), [
			...contextKinds.keys(),
		]);
		published = true;
	}
	return published;
}

function contextCells(
	bodies: ReadonlyMap<string, ContextFamily>,
	quota?: OptionalRevisits,
): ContextCells | ContextBailout {
	const contexts = new DeclarationCaptures(bodies, contextSources);
	const accesses = [...bodies.values()].filter(
		({ ir }) => countOf(ir, FamilyFlag.contextAccesses) !== 0,
	);
	let scan = 0;
	// The binding index scans one operation at a time and reads its context operands directly.
	for (const { ir } of accesses) scan += ir.length;
	if (quota?.spend(scan) === false) return "quota";
	// The frontend only hands contexts to its binding operations, direct eval and mapped
	// arguments. A write with an unknown root could reach any of the declaration's contexts.
	const cells = new Map<string, Cell>();
	const key = (body: ContextFamily, site: number, slot: number) =>
		JSON.stringify([body.name, site, slot]);
	for (const body of accesses) {
		const answer = contextSources(body);
		if (answer.evaluates) return "direct eval";
		if (answer.mappedArguments.length !== 0) return "mapped arguments";
		for (const write of answer.contextWrites) {
			const roots = contexts.contexts(body, write.object);
			if (roots === undefined || !Number.isSafeInteger(write.slot))
				return "unknown write";
			if (quota?.spend(roots.length) === false) return "quota";
			for (const { body: root, site } of roots) {
				const name = key(root, site, write.slot);
				let cell = cells.get(name);
				if (cell === undefined)
					cells.set(
						name,
						(cell = { owner: root, kinds: 0, ambiguousWrite: false, stores: [] }),
					);
				cell.ambiguousWrite ||= roots.length !== 1;
				cell.stores.push([body, write]);
			}
		}
	}
	let ownershipClosed = true;
	const reads = new Map<ContextFamily, Map<number, ReadonlyArray<Cell>>>();
	const omitted =
		observeKinds === undefined
			? undefined
			: new Map<ContextFamily, Map<number, string>>();
	for (const body of accesses) {
		const { ir } = body;
		const found = new Map<number, ReadonlyArray<Cell>>();
		const skipped = omitted === undefined ? undefined : new Map<number, string>();
		for (const [slot, site] of contextSources(body).contextReads) {
			// A raw read also returns the empty marker which the TDZ test consumes.
			if (ir.a[site] !== READ_CONTEXT) {
				ownershipClosed = false;
				skipped?.set(site, "raw read");
				continue;
			}
			const roots = contexts.contexts(body, ir.operands[ir.b[site]!]!);
			if (roots === undefined || !Number.isSafeInteger(slot)) {
				ownershipClosed = false;
				skipped?.set(site, "unknown read");
				continue;
			}
			if (quota?.spend(roots.length) === false) return "quota";
			const possible = roots.map(({ body, site }) => cells.get(key(body, site, slot)));
			if (possible.every((cell) => cell !== undefined)) found.set(site, possible);
			else {
				ownershipClosed = false;
				skipped?.set(site, "no store");
			}
		}
		if (found.size !== 0) reads.set(body, found);
		if (skipped?.size) omitted!.set(body, skipped);
	}
	return { reads, omitted, ownershipClosed };
}

function observeCells(
	bodies: ReadonlyMap<string, ContextFamily>,
	input: ContextCells | ContextBailout,
): void {
	for (const body of bodies.values())
		for (const [, site] of contextSources(body).contextReads) {
			const { ir } = body;
			const cells =
				typeof input === "string" ? undefined : input.reads.get(body)?.get(site);
			const stores: Array<StoredValue> = [];
			let kinds = 0;
			for (const cell of cells ?? []) {
				kinds |= cell.kinds;
				for (const [maker, write] of cell.stores)
					stores.push({ ir: maker.ir, value: write.value });
			}
			const reason =
				ir.a[site] !== READ_CONTEXT
					? "raw read"
					: typeof input === "string"
						? input
						: input.omitted?.get(body)?.get(site);
			observeKinds!("cell", kinds || ANY, stores, reason);
		}
}

function holdsFixedSymbol(cells: ReadonlyArray<Cell>): boolean {
	let name: string | undefined;
	for (const cell of cells)
		for (const [body, { value, assigned }] of cell.stores) {
			const { ir } = body;
			if (!assigned && ir.op[value] === Op.Undefined) continue;
			const stored = registeredSymbolName(ir, value);
			if (stored === undefined || (name !== undefined && name !== stored)) return false;
			name = stored;
		}
	return name !== undefined;
}

function readCellKinds(
	reads: ReadonlyMap<number, ReadonlyArray<Cell>>,
	solving: boolean,
): Map<number, number> {
	const known = new Map<number, number>();
	for (const [site, possible] of reads) {
		let kinds = 0;
		for (const cell of possible) kinds |= cell.kinds;
		if (solving) known.set(site, kinds);
		else if (kinds !== ANY && kinds !== 0)
			known.set(
				site,
				(kinds & ~Type.undefined) === Type.symbol && holdsFixedSymbol(possible)
					? kinds | CONTEXT_FIXED_SYMBOL
					: kinds,
			);
	}
	return known;
}

/** Cycles widen together. No provisional answer reaches a family or its cache. */
function solveCells(reads: ContextCells["reads"], quota: OptionalRevisits): boolean {
	const cells = new Set<Cell>();
	for (const sites of reads.values())
		for (const possible of sites.values()) for (const cell of possible) cells.add(cell);
	const work = new Map<ContextFamily, Array<readonly [Cell, ContextWrite]>>();
	for (const cell of cells)
		for (const [body, store] of cell.stores) {
			const writes = work.get(body);
			if (writes === undefined) work.set(body, [[cell, store]]);
			else writes.push([cell, store]);
		}
	for (;;) {
		let changed = false;
		for (const [body, stores] of work) {
			if (!quota.spend(stores.length)) return false;
			const { ir } = body;
			const sites = reads.get(body);
			const contextKinds = sites === undefined ? undefined : readCellKinds(sites, true);
			let solving = ir;
			let analysis: FamilyAnalysis | undefined;
			try {
				for (const [cell, { site, value }] of stores) {
					if (cell.kinds === ANY) continue;
					let kinds = contextKinds?.get(value) ?? kindsByOperation(ir, value);
					if (
						kinds === undefined ||
						(countOf(ir, FamilyFlag.branches) !== 0 && (kinds & (kinds - 1)) !== 0)
					) {
						if (analysis === undefined) {
							if (!quota.spend(ir.length + ir.operands.length)) return false;
							if (contextKinds !== undefined)
								solving = familyIr({ ...ir, contextKinds }, ir, ir);
							analysis = FamilyAnalysis.begin(solving, "calls", quota);
						}
						kinds = storeKindsAt(analysis, site, value, kinds);
						if (quota.left === 0) return false;
					}
					const widened = cell.kinds | kinds;
					changed ||= widened !== cell.kinds;
					cell.kinds = widened;
				}
			} finally {
				if (solving === ir) analysis?.handOver();
				else analysis?.finish();
			}
		}
		if (changed) continue;
		// With no initialized value, the compiler leaves the read unrestricted. Widen
		// any downstream answers before handing the result to ordinary type inference.
		for (const stores of work.values())
			for (const [cell] of stores)
				if (cell.kinds === 0) {
					cell.kinds = ANY;
					changed = true;
				}
		if (!changed) return true;
	}
}

/** Recomputes the kinds at stores in the final declaration and checks the published reads. */
export function checkCaptureKinds(
	families: ReadonlyMap<string, FamilyIr>,
	reachable: ReadonlyArray<string>,
	ownerOf: (family: string) => string | null,
): void {
	checkCopies(families, reachable, true);
	if (!reachable.some((family) => families.get(family)!.contextKinds !== undefined))
		return;
	const bodies = contextFamilies(families, reachable, ownerOf);
	const input = contextCells(bodies);
	if (typeof input === "string") throw new Error(`Invalid context kinds: ${input}`);
	const callers = new Map<ContextFamily, Array<readonly [number, ContextWrite]>>();
	for (const [reader, reads] of input.reads)
		for (const [site, facts] of reader.ir.contextKinds ?? []) {
			const cells = reads.get(site);
			if (cells === undefined)
				throw new Error(`${reader.name}: context read v${site} has no known stores`);
			if ((facts & CONTEXT_FIXED_SYMBOL) !== 0 && !holdsFixedSymbol(cells))
				throw new Error(`${reader.name}: context read v${site} has no fixed symbol`);
			const kinds = contextReadKinds(facts);
			for (const cell of cells)
				for (const [body, store] of cell.stores) {
					const promised = callers.get(body);
					if (promised === undefined) callers.set(body, [[kinds, store]]);
					else promised.push([kinds, store]);
				}
		}
	for (const body of bodies.values())
		if (body.ir.contextKinds !== undefined && !input.reads.has(body))
			throw new Error(`${body.name}: context kinds with no known reads`);
	for (const [body, stores] of callers) {
		const { ir } = body;
		const analysis = FamilyAnalysis.begin(familyIr(ir, ir, ir), "calls");
		try {
			for (const [kinds, { site, value }] of stores)
				checkStoredKinds(analysis, site, value, kinds);
		} finally {
			analysis.finish();
		}
	}
}

export function observeCopyKinds(
	families: ReadonlyMap<string, FamilyIr>,
	reachable: ReadonlyArray<string>,
): void {
	if (observeKinds !== undefined) checkCopies(families, reachable, false);
}

function checkCopies(
	families: ReadonlyMap<string, FamilyIr>,
	reachable: ReadonlyArray<string>,
	check: boolean,
): void {
	for (const owner of reachable) {
		const ir = families.get(owner)!;
		if (ir.vectors.length === 0) continue;
		const sources = FamilyAnalysis.answer(ir, "calls", "sources");
		const children = new Set<string>();
		let analysis: FamilyAnalysis | undefined;
		try {
			visitClosures(ir, (closure) => {
				const name = ir.closures[ir.a[closure]!]!;
				const vector = ir.b[closure]!;
				const child = families.get(name)!;
				const read = FamilyAnalysis.answer(child, "calls", "sources").captureReads;
				const first = !children.has(name);
				children.add(name);
				for (const site of read) {
					const binding = child.bindings[child.a[site]!]!;
					const stores = sources
						.captures(binding)
						.filter((store) => store.vector === vector);
					const kinds = ANY & ~child.c[site]!;
					if (observeKinds !== undefined && !check && first)
						observeKinds(
							"copy",
							kinds,
							sources.captures(binding).map(({ value }) => ({ ir, value })),
							stores.length === 0 ? "no store" : undefined,
						);
					if (!check) continue;
					if (
						stores.length === 0 ||
						ir.vectors[ir.a[vector]!]![child.b[site]!] !== binding
					)
						throw new Error(`${name}: capture read v${site} has no store to its slot`);
					if (kinds !== ANY) {
						analysis ??= FamilyAnalysis.begin(familyIr(ir, ir, ir), "calls");
						for (const store of stores)
							checkStoredKinds(analysis, store.site, store.value, kinds);
						checkCaptureOrder(analysis, closure, stores, families);
					}
				}
			});
		} finally {
			analysis?.finish();
		}
	}
}

function checkStoredKinds(
	analysis: FamilyAnalysis,
	site: number,
	value: number,
	kinds: number,
): void {
	if ((analysis.kindsIn(value, analysis.blockOf[site]!) & ~kinds) !== 0)
		throw new Error(
			`${analysis.ir.name}: store v${site} exceeds published capture kinds`,
		);
}

/**
 * Tied bindings can be stored after closure creation, but must be filled before it
 * can be called or published. A second capture delays publication until its reader
 * can be exposed, including when a group of closures captures each other.
 */
function checkCaptureOrder(
	analysis: FamilyAnalysis,
	closure: number,
	stores: ReadonlyArray<CaptureWrite>,
	families: ReadonlyMap<string, FamilyIr>,
): void {
	const { ir, blockOf, dominators } = analysis;
	const filled = (use: number) =>
		stores.some(({ site }) =>
			blockOf[site] === blockOf[use]
				? site < use
				: dominates(dominators, blockOf[site]!, blockOf[use]!),
		);
	if (filled(closure)) return;
	const { userStart, users } = analysis.uses;
	const pending = new Set([closure]);
	for (const value of pending)
		for (let at = userStart[value]!; at < userStart[value + 1]!; at++) {
			const user = users[at]!;
			if (filled(user)) continue;
			switch (ir.op[user]) {
				case Op.Jump: {
					const { takers, takerStart } = analysis.takers;
					for (let from = takerStart[value]!; from < takerStart[value + 1]!; from++)
						pending.add(takers[from]!);
					break;
				}
				case Op.CaptureStore: {
					const captured = ir.bindings[ir.a[user]!]!;
					visitClosures(ir, (site) => {
						if (ir.b[site] !== ir.c[user]) return;
						const child = families.get(ir.closures[ir.a[site]!]!)!;
						const sources = FamilyAnalysis.answer(child, "calls", "sources");
						if (
							sources.captureReads.some(
								(read) => child.bindings[child.a[read]!] === captured,
							)
						)
							pending.add(site);
					});
					break;
				}
				case Op.ModuleInitialize:
				case Op.ModuleAssign:
					checkPublication(analysis, user, closure, filled);
					break;
				case Op.GetNamed:
					// A function that can construct has `prototype` as data of its own, so
					// reading it runs no code. The object leads back to the closure through
					// `constructor`, so whoever gets it can call the closure.
					if (
						ir.op[value] === Op.Closure &&
						ir.names[ir.b[user]!] === "prototype" &&
						families.get(ir.closures[ir.a[value]!]!)!.constructible
					) {
						pending.add(user);
						break;
					}
					throw new Error(
						`${ir.name}: property ${ir.names[ir.b[user]!]} of closure v${closure} read at v${user} before its capture store`,
					);
				case Op.TypeOf:
				case Op.TypeofIs:
				case Op.Not:
				case Op.StrictEq:
				case Op.StrictNe:
				case Op.IsNullish:
				case Op.IsEmpty:
					break;
				case Op.Runtime: {
					// One that runs no program code shows the closure to none, as linking a
					// class to its parent does. One that returns it gives the closure again,
					// and one that keeps it, as writing a class to the context that holds its
					// own name does, leaves it where the code that runs next can find it.
					const uses = mayReenter(ir, user) ? Operand.calls : usesOf(ir, user, value);
					if ((uses & Operand.calls) !== 0) throw exposed(ir, closure, user);
					if ((uses & Operand.returns) !== 0) pending.add(user);
					if ((uses & Operand.keeps) !== 0)
						checkPublication(analysis, user, closure, filled);
					break;
				}
				default:
					throw exposed(ir, closure, user);
			}
		}
}

function exposed(ir: FamilyIr, closure: number, user: number): Error {
	return new Error(
		`${ir.name}: closure v${closure} can be exposed at v${user} (operation ${ir.op[user]}) before its capture store`,
	);
}

/** What a runtime operation does with `value` in the places where it is an operand. */
function usesOf(ir: FamilyIr, user: number, value: number): number {
	const start = ir.b[user]!;
	let uses = 0;
	for (let at = 0; at < ir.c[user]!; at++)
		if (ir.operands[start + at] === value) uses |= operandUse(ir.a[user]!, at);
	return uses;
}

/**
 * What holds a closure after `user`, a module cell or whatever kept it, becomes observable
 * when the maker leaves or runs more JavaScript. An exception leaves the maker too, unless a
 * handler takes it, and what the handler does then counts like any other path. Where `user`
 * itself fails, it is taken to have kept nothing.
 */
function checkPublication(
	{ ir, blockOf }: FamilyAnalysis,
	user: number,
	closure: number,
	filled: (site: number) => boolean,
): void {
	const pending = new Set([user + 1]);
	for (const first of pending) {
		const block = blockOf[first]!;
		const end = ir.blockStart[block + 1]!;
		const handler = ir.op[end - 1] === Op.Check ? ir.c[end - 1]! : undefined;
		let raised = -1;
		let site = first;
		for (; site < end && !filled(site); site++) {
			const op = ir.op[site]!;
			if (isTerminator(op)) {
				if (op === Op.Return || op === Op.Throw || op === Op.Suspend)
					throw readable(ir, closure, site);
			} else if (op === Op.Await || mayReenter(ir, site))
				throw readable(ir, closure, site);
			else if (raised === -1 && mayRaise(ir, site)) raised = site;
		}
		if (raised !== -1) {
			if (handler === undefined) throw readable(ir, closure, raised);
			pending.add(ir.blockStart[handler]!);
		}
		if (site === end)
			for (const next of successors(ir, block))
				if (next !== handler) pending.add(ir.blockStart[next]!);
	}
}

function readable(ir: FamilyIr, closure: number, site: number): Error {
	return new Error(
		`${ir.name}: closure v${closure} can be read at v${site} before its capture store`,
	);
}

import type {
	NativeFunctionPlan,
	ProgramImage,
	VmSemanticProtectorFact,
} from "./program-image.ts";
import {
	createNativeFunctionRenderer,
	nativeBodyEntryShapeKey,
} from "./render-native-c.ts";
import type {
	CompiledFunction,
	NativeBodyEntryShape,
	NativeDirectClosureEnvironment,
	NativeFramePositions,
	NativeRelocatableEmission,
} from "./render-native-c.ts";
import { nativeFastTryAbiKey } from "./render-native-fast-entry.ts";
import type { NativeFastTryAbi } from "./render-native-fast-entry.ts";
import type { NativeSplitPolicy } from "./split-native-function.ts";

/** What a render may read about the other functions' emitted code. */
export interface NativeCompilationAvailability {
	directCompiledTargets: Set<number>;
	/** Functions whose canonical body exports a frameless fast path. */
	fastTryTargets: ReadonlyMap<number, NativeFastTryAbi>;
	/** Conventions of direct targets whose canonical body has a body entry. */
	bodyEntryTargets: Map<number, NativeBodyEntryShape>;
	/** Closures, by creator, whose creator and every caller run native code that enters them without an object. */
	directClosures: Map<string, NativeDirectClosureEnvironment>;
	directCompiledEntries: Map<
		string,
		ProgramImage["native"]["functions"][number]["directEntries"][number] & {
			readonly leaf?: true;
			readonly sortMayDecline?: true;
		}
	>;
}

/** The availability one function's render can read, besides its fast-try lookups. */
export interface NativeRenderReferences {
	readonly targets: ReadonlyArray<number>;
	readonly entries: ReadonlyArray<string>;
	readonly sortEntries: ReadonlySet<string> | undefined;
	/** Direct closure sites the function creates, loads or calls. */
	readonly closures: ReadonlyArray<string> | undefined;
}

/**
 * Frozen inputs that every render job of one emission reads by function index. Plans
 * carry validated storage; a job reads no other image state, so a helper that holds a
 * structured clone of these tables renders the same code.
 */
export interface NativeRenderTables {
	readonly plans: ReadonlyArray<NativeFunctionPlan | undefined>;
	readonly framePositions: ReadonlyArray<NativeFramePositions | false | undefined>;
	readonly references: ReadonlyArray<NativeRenderReferences | undefined>;
	/** Functions whose fast path callers may enter, once a finished render proves it. */
	readonly candidateTargets: ReadonlySet<number>;
	readonly suffix: string;
	readonly linkage: "static" | "external";
	/** Index-stable emission names each function by its stem. */
	readonly relocatable:
		| (Omit<NativeRelocatableEmission, "symbolStem" | "symbolStems"> & {
				readonly symbolStems: ReadonlyArray<string>;
		  })
		| undefined;
	readonly semanticProtectors: ReadonlyArray<VmSemanticProtectorFact>;
	readonly strictCompiledTargets: ReadonlySet<number>;
	readonly stringConstants: ReadonlyArray<ReadonlyArray<number>>;
	readonly callbackEntries: ReadonlySet<string>;
	readonly sortKernelEntries: ReadonlySet<string>;
	readonly reductionEntries: ReadonlySet<string>;
	/** Code units one function's definition may take beside the C header. */
	readonly sourceBudget: number | undefined;
	readonly splitPolicy: NativeSplitPolicy | undefined;
	readonly moduleWrappers: ReadonlySet<number>;
	readonly seededPropertySites: ReadonlyMap<number, ReadonlySet<number>>;
	readonly elidableClosureTargets: ReadonlySet<number>;
}

/** Fast-try targets a render looked up, with the result kind it required of each. */
export type NativeFastTryReads = ReadonlyMap<number, "all" | "undefined">;

/** Everything one render produces, as data the owner accepts in callee-first order. */
export interface NativeRenderResult {
	readonly functionIndex: number;
	/**
	 * Code fragments with their declarations and source mappings; null when the
	 * renderer declines the function, which the owner reports in function-index order.
	 */
	readonly raw: CompiledFunction | null;
	/** `raw` fitted to the size budget and the excluded symbols. */
	readonly emitted: CompiledFunction | null;
	/** Positive and negative availability reads; the render holds while they recur. */
	readonly reads: string;
	readonly lookups: NativeFastTryReads | undefined;
	/** The fast path this render proves for its callers, if it is a candidate target. */
	readonly proof: NativeFastTryAbi | undefined;
}

export type NativeRenderJob = (
	functionIndex: number,
	availability: NativeCompilationAvailability,
) => NativeRenderResult;

/**
 * Runs render jobs for one emission attempt, fitting each render to its excluded
 * symbols. A later attempt passes the earlier renderer to keep its body analyses.
 */
export function createNativeRenderJob(
	tables: NativeRenderTables,
	excludedSymbols: ReadonlySet<string> | undefined,
	renderer = createNativeRenderer(tables),
): NativeRenderJob {
	return (functionIndex, availability) => {
		const { raw, lookups } = renderer(functionIndex, availability);
		const emitted = fitNativeRender(tables, raw, excludedSymbols);
		return {
			functionIndex,
			raw,
			emitted,
			reads: nativeRenderReads(tables, functionIndex, availability, lookups),
			lookups,
			proof:
				emitted?.trySymbol !== undefined && tables.candidateTargets.has(functionIndex)
					? emitted.tryAbi
					: undefined,
		};
	};
}

export type NativeRenderer = (
	functionIndex: number,
	availability: NativeCompilationAvailability,
) => {
	readonly raw: CompiledFunction | null;
	readonly lookups: NativeFastTryReads | undefined;
};

/**
 * Renders one function against an availability view and reports the fast-try targets it
 * looked up. A renderer caches body analyses by function, so owner and helpers each
 * create their own.
 */
export function createNativeRenderer(tables: NativeRenderTables): NativeRenderer {
	let lookups: Map<number, "all" | "undefined"> | undefined;
	const renderFunction = createNativeFunctionRenderer(
		(_caller, target, resultKind) => {
			lookups ??= new Map();
			if (resultKind === undefined || !lookups.has(target))
				lookups.set(target, resultKind ?? "all");
		},
		tables.moduleWrappers,
		tables.seededPropertySites,
		tables.elidableClosureTargets,
	);
	return (functionIndex, availability) => {
		lookups = undefined;
		const raw = renderFunction(
			tables.plans[functionIndex]!,
			functionIndex,
			tables.suffix,
			tables.framePositions[functionIndex]!,
			tables.linkage,
			availability.directCompiledTargets,
			tables.semanticProtectors,
			availability.directCompiledEntries,
			tables.relocatable === undefined
				? false
				: {
						symbolStem: tables.relocatable.symbolStems[functionIndex]!,
						...tables.relocatable,
					},
			tables.strictCompiledTargets,
			tables.stringConstants,
			tables.callbackEntries,
			tables.sourceBudget,
			tables.splitPolicy,
			tables.sortKernelEntries,
			tables.reductionEntries,
			availability.fastTryTargets,
			availability.directClosures,
			availability.bodyEntryTargets,
		);
		return { raw, lookups };
	};
}

/** Drops a render, or its typed siblings, that exceed the size budget or are excluded. */
export function fitNativeRender(
	tables: Pick<NativeRenderTables, "sourceBudget">,
	emitted: CompiledFunction | null,
	excludedSymbols: ReadonlySet<string> | undefined,
): CompiledFunction | null {
	const budget = tables.sourceBudget;
	const fits = (source: string) => budget === undefined || source.length <= budget;
	if (
		emitted === null ||
		!fits(emitted.source) ||
		excludedSymbols?.has(emitted.symbol) === true
	)
		return null;
	// Typed siblings have independent budgets so they cannot evict the canonical ABI.
	const directEntries = emitted.directEntries.filter(
		(entry) => fits(entry.source) && excludedSymbols?.has(entry.symbol) !== true,
	);
	return directEntries.length === emitted.directEntries.length
		? emitted
		: { ...emitted, directEntries };
}

/**
 * Encodes every availability fact a render of `functionIndex` can read: whether it is
 * itself a direct target, each referenced target's entry and body shape, each entry's
 * presence, leaf and sort declination, each closure site, and the fast path of every
 * target its last render looked up. Equal keys mean an equal render.
 */
export function nativeRenderReads(
	tables: Pick<NativeRenderTables, "references">,
	functionIndex: number,
	availability: NativeCompilationAvailability,
	lookups: NativeFastTryReads | undefined,
): string {
	const referenced = tables.references[functionIndex]!;
	// A body entry is emitted only for a function some known-target call enters.
	let key = availability.directCompiledTargets.has(functionIndex) ? "T" : "F";
	for (const target of referenced.targets) {
		const shape = availability.bodyEntryTargets.get(target);
		key += availability.directCompiledTargets.has(target)
			? shape === undefined
				? "1"
				: `B${nativeBodyEntryShapeKey(shape)}:`
			: "0";
	}
	for (const entry of referenced.entries) {
		const current = availability.directCompiledEntries.get(entry);
		if (current === undefined) key += "0";
		else if (referenced.sortEntries?.has(entry)) {
			key += current.sortMayDecline ? "3" : current.leaf ? "2" : "1";
		} else key += "1";
	}
	for (const closure of referenced.closures ?? [])
		key += availability.directClosures.has(closure) ? "1" : "0";
	key += ":";
	for (const [target, requirement] of lookups ?? []) {
		const abi = availability.fastTryTargets.get(target);
		key += nativeFastTryAbiKey(
			requirement === "all" || abi?.result.kind === requirement ? abi : undefined,
		);
	}
	return key;
}

/**
 * Runs the first pass's render jobs ahead of acceptance. A job at callee-first position
 * `p` may read only fast-path proofs proposed at earlier positions; the owner then accepts
 * results in callee-first order and reruns any job whose recorded reads differ from the
 * committed availability, so a schedule changes cost and never output.
 */
export interface NativeRenderSchedule {
	speculate(
		input: NativeRenderSpeculation,
	): ReadonlyArray<NativeRenderResult | undefined>;
	/** Called once per emission attempt with the owner's acceptance counts. */
	accepted?(counts: NativeRenderAcceptance): void;
}

export interface NativeRenderSpeculation {
	/** Function indices to render, in callee-first order; results align with it. */
	readonly order: ReadonlyArray<number>;
	/** The first pass's availability, without fast-path proofs. */
	readonly availability: NativeCompilationAvailability;
	readonly tables: NativeRenderTables;
	readonly excludedSymbols: ReadonlySet<string> | undefined;
	/** The owner's own job runner. */
	readonly job: NativeRenderJob;
}

export interface NativeRenderAcceptance {
	readonly speculated: number;
	/** Speculative results whose reads no longer held at acceptance. */
	readonly reruns: number;
}

/**
 * The proofs proposed at callee-first positions before `position`, the view a first-pass
 * job may read whatever order jobs run in.
 */
export class EarlierNativeProofs implements ReadonlyMap<number, NativeFastTryAbi> {
	readonly #proposals: ReadonlyMap<number, NativeFastTryAbi>;
	readonly #positions: ReadonlyMap<number, number>;
	readonly #position: number;

	constructor(
		proposals: ReadonlyMap<number, NativeFastTryAbi>,
		positions: ReadonlyMap<number, number>,
		position: number,
	) {
		this.#proposals = proposals;
		this.#positions = positions;
		this.#position = position;
	}

	#visible(target: number): boolean {
		return (this.#positions.get(target) ?? Infinity) < this.#position;
	}

	get(target: number): NativeFastTryAbi | undefined {
		return this.#visible(target) ? this.#proposals.get(target) : undefined;
	}

	has(target: number): boolean {
		return this.#visible(target) && this.#proposals.has(target);
	}

	get size(): number {
		let size = 0;
		for (const target of this.#proposals.keys()) if (this.#visible(target)) size++;
		return size;
	}

	*entries(): MapIterator<[number, NativeFastTryAbi]> {
		for (const entry of this.#proposals) if (this.#visible(entry[0])) yield entry;
	}

	*keys(): MapIterator<number> {
		for (const [target] of this.entries()) yield target;
	}

	*values(): MapIterator<NativeFastTryAbi> {
		for (const [, abi] of this.entries()) yield abi;
	}

	[Symbol.iterator](): MapIterator<[number, NativeFastTryAbi]> {
		return this.entries();
	}

	forEach(
		callback: (
			value: NativeFastTryAbi,
			key: number,
			map: ReadonlyMap<number, NativeFastTryAbi>,
		) => void,
		thisArg?: unknown,
	): void {
		for (const [target, abi] of this.entries()) callback.call(thisArg, abi, target, this);
	}
}

/**
 * Speculates jobs one at a time in the order `permutation` gives over callee-first
 * positions, each against the proofs already proposed at earlier positions. Tests use it
 * to prove that acceptance, not execution order, decides the output.
 */
export function permutedNativeRenderSchedule(
	permutation: (count: number) => ReadonlyArray<number>,
	accepted?: (counts: NativeRenderAcceptance) => void,
): NativeRenderSchedule {
	return {
		speculate({ order, availability, job }) {
			const positions = new Map(
				order.map((functionIndex, position) => [functionIndex, position]),
			);
			const proposals = new Map<number, NativeFastTryAbi>();
			const results: Array<NativeRenderResult | undefined> = [];
			for (const position of permutation(order.length)) {
				const result = job(order[position]!, {
					...availability,
					fastTryTargets: new EarlierNativeProofs(proposals, positions, position),
				});
				results[position] = result;
				if (result.proof !== undefined) proposals.set(result.functionIndex, result.proof);
			}
			return results;
		},
		...(accepted === undefined ? {} : { accepted }),
	};
}

/** Callee-first positions last to first, so every job runs before the proofs it reads. */
export function reversedNativeRenderSchedule(
	accepted?: (counts: NativeRenderAcceptance) => void,
): NativeRenderSchedule {
	return permutedNativeRenderSchedule(
		(count) => Array.from({ length: count }, (_, index) => count - 1 - index),
		accepted,
	);
}

/** A seeded Fisher-Yates permutation of the callee-first positions. */
export function shuffledNativeRenderSchedule(
	seed: number,
	accepted?: (counts: NativeRenderAcceptance) => void,
): NativeRenderSchedule {
	return permutedNativeRenderSchedule((count) => {
		const positions = Array.from({ length: count }, (_, index) => index);
		let state = seed >>> 0 || 1;
		for (let index = count - 1; index > 0; index--) {
			state ^= state << 13;
			state ^= state >>> 17;
			state ^= state << 5;
			state >>>= 0;
			const other = state % (index + 1);
			[positions[index], positions[other]] = [positions[other]!, positions[index]!];
		}
		return positions;
	}, accepted);
}

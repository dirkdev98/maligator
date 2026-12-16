import type { CoreAnalysisManager } from "./core-analysis-manager.ts";
import type { CoreCallFrequencies } from "./core-call-frequency.ts";
import type { CoreFactoryProjection } from "./core-factory-projections.ts";
import type { CoreGeneratorFusion } from "./core-generator-fusion.ts";
import { CORE_CONTROL_FLOW_BUNDLE_ANALYSIS } from "./core-ir-control-flow.ts";
import type { CoreFunctionId, CoreInstructionId } from "./core-ir.ts";
import type { CoreIterableFusion } from "./core-iterable-fusion.ts";
import { coreOptimizationPolicy } from "./core-optimization-policy.ts";
import type {
	CoreTransformBudgetPhase,
	CoreTransformCallerBudgetKind,
	CoreTransformCallerFeatures,
	CoreTransformDiscoveryFeatures,
	CoreTransformPriority,
} from "./core-optimization-policy.ts";
import type { CoreReadAccessorRegionPlan } from "./core-read-accessor-expansion.ts";
import type { CoreFunctionStore, CoreProgram } from "./core-store.ts";

export type CoreTransformKind =
	| "generator-fusion"
	| "iterable-fusion"
	| "factory-projection"
	| "static-argument-specialization"
	| "callback-specialization"
	| "synchronous-callback-inline"
	| "finite-dispatch"
	| "inline"
	| "guarded-inline"
	| "read-accessor"
	| "guarded-read-accessor"
	| "array-iteration-inline"
	| "direct-entry"
	| "guarded-direct-call"
	| "stack-object-plan"
	| "dense-array-plan"
	| "numeric-fusion"
	| "string-split-projection"
	| "string-span"
	| "regexp-exec-projection"
	| "regexp-iterator-projection"
	| "string-method-chain"
	| "builtin-collection-call-chain"
	| "array-values-iterator-cursor"
	| "string-iterator-cursor"
	| "typed-array-iterator-cursor"
	| "map-iterator-cursor"
	| "set-iterator-cursor"
	| "iterator-result-virtualization"
	| "iterator-entry-pair-virtualization"
	| "fresh-array-length"
	| "indexed-length-loop"
	| "function-call-chain"
	| "string-split-cursor";

export type CoreTransformDeclineReason =
	| "expansion-limit"
	| "generated-code-cost"
	| "compiler-work-cost"
	| "unsupported-graph"
	| "recursive"
	| "overlap"
	| "stale-anchor"
	| "representation"
	| "target-support"
	| "unreferenced-entry";

export interface CoreTransformCandidate {
	readonly kind: CoreTransformKind;
	readonly caller: CoreFunctionId;
	readonly site: CoreInstructionId;
	readonly revision: number;
	readonly priorityClass: number;
	readonly priorityScore: number;
	readonly targets: ReadonlyArray<CoreFunctionId>;
	readonly targetSetKind?: "closed" | "open-hints";
	readonly constructReturnsObject?: true;
	readonly loopFrequency?: number;
	readonly readAccessorRegion?: CoreReadAccessorRegionPlan;
	readonly factoryProjection?: CoreFactoryProjection;
	readonly generatorFusion?: CoreGeneratorFusion;
	readonly iterableFusion?: CoreIterableFusion;
	readonly readAccessorLoopEligible?: true;
	readonly generatedCodeCost: number;
	readonly compilerWorkCost: number;
	readonly expansive: boolean;
	readonly unsupportedReason?: CoreTransformDeclineReason;
	/**
	 * An exact inline into a callback clone completes the specialization the clone
	 * was made for, so it draws on a program allowance of its own.
	 */
	readonly cloneSpecialization?: true;
}

export interface CoreTransformDiscoveryCost {
	readonly caller: CoreFunctionId;
	// A lower bound for admission; discovery itself does not consume generated code.
	readonly generatedCodeCost: number;
	readonly compilerWorkCost: number;
}

export interface CoreTransformDiscoveryOpportunity extends Omit<
	CoreTransformDiscoveryFeatures,
	"frequency" | "hasFrequency"
> {
	readonly caller: CoreFunctionId;
	/** Estimated entries of a scanned function; absent elsewhere and without an estimate. */
	readonly frequency?: number;
}

export interface CoreTransformBudgetLimits {
	readonly perSiteExpansions: number;
	readonly perCallerExpansions: number;
	readonly perCallerGeneratedCode: number;
	readonly perCallerCompilerWork: number;
	readonly programGeneratedCode: number;
	readonly programCompilerWork: number;
}

const CALLER_BUDGET_CEILINGS = {
	perCallerExpansions: 256,
	perCallerGeneratedCode: 4_096,
	perCallerCompilerWork: 16_384,
	specializationExpansions: 64,
} satisfies Readonly<Record<CoreTransformCallerBudgetKind, number>>;

export function clampCoreOptimizationLimit(value: number, ceiling: number): number {
	return Number.isFinite(value) ? Math.min(ceiling, Math.max(0, Math.trunc(value))) : 0;
}

export function coreProgramTransformBudgets(
	phase: CoreTransformBudgetPhase,
	liveInstructions: number,
): CoreTransformBudgetLimits {
	const read = (budget: keyof CoreTransformBudgetLimits, ceiling: number) =>
		clampCoreOptimizationLimit(
			coreOptimizationPolicy.transformBudget({ phase, budget, liveInstructions }),
			ceiling,
		);
	const programCeiling = Math.max(1_048_576, 16 * liveInstructions);
	return Object.freeze({
		perSiteExpansions: read("perSiteExpansions", 16),
		perCallerExpansions: read(
			"perCallerExpansions",
			CALLER_BUDGET_CEILINGS.perCallerExpansions,
		),
		perCallerGeneratedCode: read(
			"perCallerGeneratedCode",
			CALLER_BUDGET_CEILINGS.perCallerGeneratedCode,
		),
		perCallerCompilerWork: read(
			"perCallerCompilerWork",
			CALLER_BUDGET_CEILINGS.perCallerCompilerWork,
		),
		programGeneratedCode: read("programGeneratedCode", programCeiling),
		programCompilerWork: read("programCompilerWork", programCeiling),
	});
}

export function coreSpecializationExpansionsPerFunction(
	liveInstructions: number,
): number {
	return clampCoreOptimizationLimit(
		coreOptimizationPolicy.specializationExpansionsPerFunction({ liveInstructions }),
		CALLER_BUDGET_CEILINGS.specializationExpansions,
	);
}

export interface CoreTransformBudgetStatistics {
	readonly considered: number;
	readonly applied: number;
	readonly declined: number;
	readonly appliedByKind: Readonly<Record<CoreTransformKind, number>>;
	readonly declinedByReason: Readonly<Record<CoreTransformDeclineReason, number>>;
	readonly generatedCodeConsumed: number;
	readonly compilerWorkConsumed: number;
}

interface CallerConsumption {
	expansions: number;
	generatedCode: number;
	compilerWork: number;
}

interface CallerBudgetContext {
	readonly program: CoreProgram;
	readonly analyses: CoreAnalysisManager;
	readonly liveInstructions: number;
}

interface RankedCandidate extends CoreTransformPriority {
	readonly caller: CoreFunctionId;
	readonly candidate: CoreTransformCandidate;
}

function clampPriority(value: number): number {
	return Number.isFinite(value) ? value : 0;
}

function transformKindCounts(): Record<CoreTransformKind, number> {
	return {
		"generator-fusion": 0,
		"iterable-fusion": 0,
		"factory-projection": 0,
		"static-argument-specialization": 0,
		"callback-specialization": 0,
		"synchronous-callback-inline": 0,
		"finite-dispatch": 0,
		inline: 0,
		"guarded-inline": 0,
		"read-accessor": 0,
		"guarded-read-accessor": 0,
		"array-iteration-inline": 0,
		"direct-entry": 0,
		"guarded-direct-call": 0,
		"stack-object-plan": 0,
		"dense-array-plan": 0,
		"numeric-fusion": 0,
		"string-split-projection": 0,
		"string-span": 0,
		"regexp-exec-projection": 0,
		"regexp-iterator-projection": 0,
		"string-method-chain": 0,
		"builtin-collection-call-chain": 0,
		"array-values-iterator-cursor": 0,
		"string-iterator-cursor": 0,
		"typed-array-iterator-cursor": 0,
		"map-iterator-cursor": 0,
		"set-iterator-cursor": 0,
		"iterator-result-virtualization": 0,
		"iterator-entry-pair-virtualization": 0,
		"fresh-array-length": 0,
		"indexed-length-loop": 0,
		"function-call-chain": 0,
		"string-split-cursor": 0,
	};
}

function declineReasonCounts(): Record<CoreTransformDeclineReason, number> {
	return {
		"expansion-limit": 0,
		"generated-code-cost": 0,
		"compiler-work-cost": 0,
		"unsupported-graph": 0,
		recursive: 0,
		overlap: 0,
		"stale-anchor": 0,
		representation: 0,
		"target-support": 0,
		"unreferenced-entry": 0,
	};
}

function candidatePrecedes(
	leftRank: RankedCandidate,
	rightRank: RankedCandidate,
): boolean {
	if (leftRank.priorityClass !== rightRank.priorityClass)
		return leftRank.priorityClass < rightRank.priorityClass;
	if (leftRank.priorityScore !== rightRank.priorityScore)
		return leftRank.priorityScore < rightRank.priorityScore;
	const { candidate: left } = leftRank;
	const { candidate: right } = rightRank;
	if (left.caller !== right.caller) return left.caller < right.caller;
	if (left.site !== right.site) return left.site < right.site;
	if (left.kind !== right.kind) return left.kind < right.kind;
	const count = Math.min(left.targets.length, right.targets.length);
	for (let index = 0; index < count; index++) {
		if (left.targets[index] !== right.targets[index])
			return left.targets[index]! < right.targets[index]!;
	}
	return left.targets.length < right.targets.length;
}

function roundRobinByCaller<Value extends { readonly caller: CoreFunctionId }>(
	values: ReadonlyArray<Value>,
): Array<Value> {
	const groups = new Map<CoreFunctionId, Array<Value>>();
	for (const value of values) {
		const group = groups.get(value.caller);
		if (group === undefined) groups.set(value.caller, [value]);
		else group.push(value);
	}
	const ordered: Array<Value> = [];
	let active = [...groups.values()];
	for (let index = 0; active.length > 0; index++) {
		const next: Array<Array<Value>> = [];
		for (const group of active) {
			ordered.push(group[index]!);
			if (group.length > index + 1) next.push(group);
		}
		active = next;
	}
	return ordered;
}

// A direct entry copies its target as a whole; its site names a call in another function.
function hasCallerSite(candidate: CoreTransformCandidate): boolean {
	return candidate.kind !== "direct-entry";
}

function sameCandidateIdentity(
	left: CoreTransformCandidate,
	right: CoreTransformCandidate,
): boolean {
	return (
		left.kind === right.kind &&
		(left.kind !== "finite-dispatch" || left.targetSetKind === right.targetSetKind) &&
		left.revision === right.revision &&
		left.targets.length === right.targets.length &&
		left.targets.every((target, index) => target === right.targets[index])
	);
}

function pushCandidate(heap: Array<RankedCandidate>, candidate: RankedCandidate): void {
	let index = heap.length;
	heap.push(candidate);
	while (index > 0) {
		const parent = Math.floor((index - 1) / 2);
		if (!candidatePrecedes(candidate, heap[parent]!)) break;
		heap[index] = heap[parent]!;
		index = parent;
	}
	heap[index] = candidate;
}

function popCandidate(heap: Array<RankedCandidate>): RankedCandidate | undefined {
	const first = heap[0];
	const last = heap.pop();
	if (first === undefined || last === undefined || heap.length === 0) return first;
	let index = 0;
	while (true) {
		const left = index * 2 + 1;
		if (left >= heap.length) break;
		const right = left + 1;
		const child =
			right < heap.length && candidatePrecedes(heap[right]!, heap[left]!) ? right : left;
		if (!candidatePrecedes(heap[child]!, last)) break;
		heap[index] = heap[child]!;
		index = child;
	}
	heap[index] = last;
	return first;
}

// Source providers may spend at most half of each program budget. Application
// callers can use any capacity the providers leave available.
const PROVIDER_BUDGET_DIVISOR = 2;

export class CoreTransformCandidateService {
	readonly #limits: CoreTransformBudgetLimits;
	readonly #fairScheduling: boolean;
	readonly #callerBudgetContext: CallerBudgetContext | undefined;
	readonly #callerFeatures = new WeakMap<
		CoreFunctionStore,
		{
			readonly bodyVersion: number;
			readonly cfgVersion: number;
			readonly features: CoreTransformCallerFeatures;
		}
	>();
	#phase: CoreTransformBudgetPhase = "cross-call";
	#callFrequencies: CoreCallFrequencies | undefined;
	#estimate: CoreCallFrequencies | undefined;
	readonly #known = new Map<
		CoreFunctionId,
		Map<CoreInstructionId, Array<CoreTransformCandidate>>
	>();
	readonly #queue: Array<RankedCandidate> = [];
	#fairQueue: Array<RankedCandidate> = [];
	#fairCursor = 0;
	readonly #appliedByKind = transformKindCounts();
	readonly #declinedByReason = declineReasonCounts();
	readonly #retirableEntries = new WeakSet<CoreTransformCandidate>();
	readonly #siteExpansions = new Map<CoreFunctionId, Map<CoreInstructionId, number>>();
	readonly #caller = new Map<CoreFunctionId, CallerConsumption>();
	#considered = 0;
	#applied = 0;
	#declined = 0;
	#generatedCode = 0;
	#cloneGeneratedCode = 0;
	#compilerWork = 0;
	#isProviderCaller: ((caller: CoreFunctionId) => boolean) | undefined;
	#providerGeneratedCode = 0;
	#providerCloneGeneratedCode = 0;
	#providerCompilerWork = 0;

	constructor(
		limits: CoreTransformBudgetLimits = coreProgramTransformBudgets("cross-call", 0),
		fairScheduling = true,
		callerBudgetContext?: CallerBudgetContext,
	) {
		this.#limits = limits;
		this.#fairScheduling = fairScheduling;
		this.#callerBudgetContext = callerBudgetContext;
	}

	reserveApplicationBudget(
		isProviderCaller: ((caller: CoreFunctionId) => boolean) | undefined,
	): void {
		this.#isProviderCaller = isProviderCaller;
	}

	orderDiscovery<Opportunity extends CoreTransformDiscoveryOpportunity>(
		opportunities: ReadonlyArray<Opportunity>,
	): ReadonlyArray<Opportunity> {
		const ranked = opportunities.map((opportunity) => {
			const { kind, loopDepth, priorityScore, generatedCodeCost, compilerWorkCost } =
				opportunity;
			const priority = clampPriority(
				coreOptimizationPolicy.transformDiscoveryPriority({
					kind,
					loopDepth,
					priorityScore,
					generatedCodeCost,
					compilerWorkCost,
					frequency: opportunity.frequency ?? 0,
					hasFrequency: opportunity.frequency !== undefined,
				}),
			);
			return { opportunity, priority };
		});
		ranked.sort((left, right) => left.priority - right.priority);
		const ordered = ranked.map(({ opportunity }) => opportunity);
		return this.#fairScheduling ? roundRobinByCaller(ordered) : ordered;
	}

	/** Ranks this phase's later offers by estimated site frequency, across callers. */
	useCallFrequencies(frequencies: CoreCallFrequencies): void {
		if (this.#queue.length !== 0 || this.#fairCursor < this.#fairQueue.length)
			throw new Error("Cannot change Core transform ranking with pending candidates");
		this.#callFrequencies = frequencies;
		this.#estimate = frequencies;
	}

	/**
	 * The estimate an earlier phase ranked by, kept for later phases that weigh their
	 * own work by it without ranking offers.
	 */
	callFrequencies(): CoreCallFrequencies | undefined {
		return this.#estimate;
	}

	offer(candidate: CoreTransformCandidate): boolean {
		if (!this.consider(candidate)) return false;
		// Inlining can leave an editor open until the queue drains.
		this.#readCallerFeatures(candidate.caller);
		const siteFrequency =
			hasCallerSite(candidate) && this.#callFrequencies !== undefined
				? this.#callFrequencies.site(candidate.caller, candidate.site)
				: undefined;
		const rank = coreOptimizationPolicy.transformCandidatePriority({
			kind: candidate.kind,
			priorityClass: candidate.priorityClass,
			priorityScore: candidate.priorityScore,
			generatedCodeCost: candidate.generatedCodeCost,
			compilerWorkCost: candidate.compilerWorkCost,
			expansive: candidate.expansive,
			targetCount: candidate.targets.length,
			targetSetClosed:
				candidate.targets.length > 0 && candidate.targetSetKind !== "open-hints",
			cloneSpecialization: candidate.cloneSpecialization === true,
			loopFrequency: candidate.loopFrequency ?? 0,
			hasLoopFrequency: candidate.loopFrequency !== undefined,
			siteFrequency: siteFrequency ?? 0,
			hasSiteFrequency: siteFrequency !== undefined,
		});
		pushCandidate(this.#queue, {
			caller: candidate.caller,
			candidate,
			priorityClass: clampPriority(rank.priorityClass),
			priorityScore: clampPriority(rank.priorityScore),
		});
		return true;
	}

	/**
	 * Count a candidate whose caller applies or declines it immediately instead of
	 * queueing it; a zero-cost candidate is admitted even after the budget is spent.
	 */
	consider(candidate: CoreTransformCandidate): boolean {
		const caller =
			this.#known.get(candidate.caller) ??
			new Map<CoreInstructionId, Array<CoreTransformCandidate>>();
		const known = caller.get(candidate.site) ?? [];
		if (known.some((prior) => sameCandidateIdentity(prior, candidate))) return false;
		known.push(candidate);
		caller.set(candidate.site, known);
		this.#known.set(candidate.caller, caller);
		this.#considered++;
		return true;
	}

	next(): CoreTransformCandidate | undefined {
		if (
			!this.#fairScheduling ||
			coreOptimizationPolicy.transformSchedule({
				phase: this.#phase,
				hasCallFrequencies: this.#callFrequencies !== undefined,
			}) === "priority"
		)
			return popCandidate(this.#queue)?.candidate;
		if (this.#fairCursor < this.#fairQueue.length && this.#queue.length === 0)
			return this.#fairQueue[this.#fairCursor++]!.candidate;
		const candidates = this.#fairQueue.slice(this.#fairCursor);
		for (
			let candidate = popCandidate(this.#queue);
			candidate !== undefined;
			candidate = popCandidate(this.#queue)
		)
			candidates.push(candidate);
		if (this.#fairCursor < this.#fairQueue.length)
			candidates.sort((left, right) =>
				candidatePrecedes(left, right) ? -1 : candidatePrecedes(right, left) ? 1 : 0,
			);
		this.#fairQueue = roundRobinByCaller(candidates);
		this.#fairCursor = 0;
		const next = this.#fairQueue[0];
		if (next !== undefined) this.#fairCursor = 1;
		return next?.candidate;
	}

	beginPhase(phase: CoreTransformBudgetPhase = this.#phase): void {
		if (this.#queue.length !== 0 || this.#fairCursor < this.#fairQueue.length) {
			throw new Error("Cannot begin a Core transform phase with pending candidates");
		}
		this.#known.clear();
		if (phase !== this.#phase) this.#callFrequencies = undefined;
		this.#phase = phase;
	}

	#readCallerFeatures(caller: CoreFunctionId): CoreTransformCallerFeatures | undefined {
		const context = this.#callerBudgetContext;
		if (context === undefined) return undefined;
		const fn = context.program.function(caller);
		const bodyVersion = fn.version("body");
		const cfgVersion = fn.version("cfg");
		const known = this.#callerFeatures.get(fn);
		if (known?.bodyVersion === bodyVersion && known.cfgVersion === cfgVersion)
			return known.features;
		const cfg = context.analyses
			.get(CORE_CONTROL_FLOW_BUNDLE_ANALYSIS, { scope: "function", function: caller })
			.ordinary();
		const features: CoreTransformCallerFeatures = {
			callerInstructions: fn.liveStorageCounts().instructions,
			deepestLoopDepth: cfg.loops.reduce((depth, loop) => Math.max(depth, loop.depth), 0),
			hasLoops: cfg.loops.length > 0 || cfg.irreducibleCycles.length > 0,
			liveInstructions: context.liveInstructions,
		};
		this.#callerFeatures.set(fn, { bodyVersion, cfgVersion, features });
		return features;
	}

	#callerLimit(
		features: CoreTransformCallerFeatures | undefined,
		budget: CoreTransformCallerBudgetKind,
		baseLimit: number,
	): number {
		if (features === undefined) return baseLimit;
		return clampCoreOptimizationLimit(
			coreOptimizationPolicy.callerTransformBudget({
				...features,
				phase: this.#phase,
				budget,
				baseLimit,
			}),
			Math.max(baseLimit, CALLER_BUDGET_CEILINGS[budget]),
		);
	}

	specializationExpansionLimit(caller: CoreFunctionId, baseLimit: number): number {
		return this.#callerLimit(
			this.#readCallerFeatures(caller),
			"specializationExpansions",
			baseLimit,
		);
	}

	#activeLimits(limits?: CoreTransformBudgetLimits): CoreTransformBudgetLimits {
		if (limits === undefined) return this.#limits;
		return {
			perSiteExpansions: Math.min(
				this.#limits.perSiteExpansions,
				limits.perSiteExpansions,
			),
			perCallerExpansions: Math.min(
				this.#limits.perCallerExpansions,
				limits.perCallerExpansions,
			),
			perCallerGeneratedCode: Math.min(
				this.#limits.perCallerGeneratedCode,
				limits.perCallerGeneratedCode,
			),
			perCallerCompilerWork: Math.min(
				this.#limits.perCallerCompilerWork,
				limits.perCallerCompilerWork,
			),
			programGeneratedCode: Math.min(
				this.#limits.programGeneratedCode,
				limits.programGeneratedCode,
			),
			programCompilerWork: Math.min(
				this.#limits.programCompilerWork,
				limits.programCompilerWork,
			),
		};
	}

	programBudgetExhaustionReason(
		limits?: CoreTransformBudgetLimits,
	): CoreTransformDeclineReason | undefined {
		const active = this.#activeLimits(limits);
		if (this.#generatedCode >= active.programGeneratedCode) {
			return "generated-code-cost";
		}
		if (this.#compilerWork >= active.programCompilerWork) {
			return "compiler-work-cost";
		}
		return undefined;
	}

	discardPending(reason: CoreTransformDeclineReason): number {
		let discarded = 0;
		while (this.next() !== undefined) {
			this.recordDeclined(reason);
			discarded++;
		}
		return discarded;
	}

	admit(
		candidate: CoreTransformCandidate,
		limits?: CoreTransformBudgetLimits,
	): CoreTransformDeclineReason | undefined {
		if (candidate.unsupportedReason !== undefined) return candidate.unsupportedReason;
		const active = this.#activeLimits(limits);
		const provider = this.#isProviderCaller?.(candidate.caller);
		const clone = candidate.cloneSpecialization === true;
		const providerGeneratedCode = clone
			? this.#providerCloneGeneratedCode
			: this.#providerGeneratedCode;
		const features = this.#readCallerFeatures(candidate.caller);
		const caller = this.#caller.get(candidate.caller) ?? {
			expansions: 0,
			generatedCode: 0,
			compilerWork: 0,
		};
		if (candidate.expansive) {
			const siteExpansions = this.#siteExpansions.get(candidate.caller);
			if (
				(hasCallerSite(candidate) &&
					(siteExpansions?.get(candidate.site) ?? 0) >= active.perSiteExpansions) ||
				caller.expansions >=
					this.#callerLimit(features, "perCallerExpansions", active.perCallerExpansions)
			)
				return "expansion-limit";
		}
		if (
			caller.generatedCode + candidate.generatedCodeCost >
				this.#callerLimit(
					features,
					"perCallerGeneratedCode",
					active.perCallerGeneratedCode,
				) ||
			(clone ? this.#cloneGeneratedCode : this.#generatedCode) +
				candidate.generatedCodeCost >
				active.programGeneratedCode ||
			(provider &&
				providerGeneratedCode + candidate.generatedCodeCost >
					Math.floor(active.programGeneratedCode / PROVIDER_BUDGET_DIVISOR))
		)
			return "generated-code-cost";
		if (
			caller.compilerWork + candidate.compilerWorkCost >
				this.#callerLimit(
					features,
					"perCallerCompilerWork",
					active.perCallerCompilerWork,
				) ||
			this.#compilerWork + candidate.compilerWorkCost > active.programCompilerWork ||
			(provider &&
				this.#providerCompilerWork + candidate.compilerWorkCost >
					Math.floor(active.programCompilerWork / PROVIDER_BUDGET_DIVISOR))
		)
			return "compiler-work-cost";
		return undefined;
	}

	admitDiscovery(
		cost: CoreTransformDiscoveryCost,
	): CoreTransformDeclineReason | undefined {
		return this.#admitDiscovery(cost, true);
	}

	/**
	 * Admits a scan of `cost.caller` for local specializations. The scan is charged to the
	 * program alone, so the caller's own budgets pay only for what the scan finds: a caller
	 * that earlier transforms partly spent still gets the specializations that fit, in
	 * priority order, instead of none.
	 */
	admitScan(cost: CoreTransformDiscoveryCost): CoreTransformDeclineReason | undefined {
		return this.#admitDiscovery(cost, false);
	}

	#admitDiscovery(
		cost: CoreTransformDiscoveryCost,
		chargesCaller: boolean,
	): CoreTransformDeclineReason | undefined {
		const active = this.#limits;
		const provider = this.#isProviderCaller?.(cost.caller);
		const caller = this.#caller.get(cost.caller);
		const features = this.#readCallerFeatures(cost.caller);
		if (
			(caller?.generatedCode ?? 0) + cost.generatedCodeCost >
				this.#callerLimit(
					features,
					"perCallerGeneratedCode",
					active.perCallerGeneratedCode,
				) ||
			this.#generatedCode + cost.generatedCodeCost > active.programGeneratedCode ||
			(provider &&
				this.#providerGeneratedCode + cost.generatedCodeCost >
					Math.floor(active.programGeneratedCode / PROVIDER_BUDGET_DIVISOR))
		)
			return "generated-code-cost";
		const spent = caller?.compilerWork ?? 0;
		const callerLimit = this.#callerLimit(
			features,
			"perCallerCompilerWork",
			active.perCallerCompilerWork,
		);
		// An uncharged scan still skips a function too large for an unspent caller budget,
		// and a caller with no work left to apply what it would find.
		const callerFits = chargesCaller
			? spent + cost.compilerWorkCost <= callerLimit
			: cost.compilerWorkCost <= callerLimit && spent < callerLimit;
		if (
			!callerFits ||
			this.#compilerWork + cost.compilerWorkCost > active.programCompilerWork ||
			(provider &&
				this.#providerCompilerWork + cost.compilerWorkCost >
					Math.floor(active.programCompilerWork / PROVIDER_BUDGET_DIVISOR))
		)
			return "compiler-work-cost";
		return undefined;
	}

	recordScan(cost: CoreTransformDiscoveryCost): void {
		this.#compilerWork += cost.compilerWorkCost;
		if (this.#isProviderCaller?.(cost.caller))
			this.#providerCompilerWork += cost.compilerWorkCost;
	}

	recordDiscovery(cost: CoreTransformDiscoveryCost): void {
		const caller = this.#caller.get(cost.caller) ?? {
			expansions: 0,
			generatedCode: 0,
			compilerWork: 0,
		};
		caller.compilerWork += cost.compilerWorkCost;
		this.#caller.set(cost.caller, caller);
		this.recordScan(cost);
	}

	recordApplied(candidate: CoreTransformCandidate): void {
		const caller = this.#caller.get(candidate.caller) ?? {
			expansions: 0,
			generatedCode: 0,
			compilerWork: 0,
		};
		if (candidate.expansive) caller.expansions++;
		if (candidate.expansive && hasCallerSite(candidate)) {
			const siteExpansions =
				this.#siteExpansions.get(candidate.caller) ??
				new Map<CoreInstructionId, number>();
			siteExpansions.set(candidate.site, (siteExpansions.get(candidate.site) ?? 0) + 1);
			this.#siteExpansions.set(candidate.caller, siteExpansions);
		}
		caller.generatedCode += candidate.generatedCodeCost;
		caller.compilerWork += candidate.compilerWorkCost;
		this.#caller.set(candidate.caller, caller);
		if (candidate.cloneSpecialization === true)
			this.#cloneGeneratedCode += candidate.generatedCodeCost;
		else this.#generatedCode += candidate.generatedCodeCost;
		this.#compilerWork += candidate.compilerWorkCost;
		if (this.#isProviderCaller?.(candidate.caller)) {
			if (candidate.cloneSpecialization === true)
				this.#providerCloneGeneratedCode += candidate.generatedCodeCost;
			else this.#providerGeneratedCode += candidate.generatedCodeCost;
			this.#providerCompilerWork += candidate.compilerWorkCost;
		}
		this.#applied++;
		this.#appliedByKind[candidate.kind]++;
		if (
			candidate.kind === "direct-entry" &&
			!candidate.expansive &&
			!candidate.cloneSpecialization
		)
			this.#retirableEntries.add(candidate);
	}

	// Return spent proof work for discovery accounting; only generated-code capacity is released.
	recordRetiredEntry(candidate: CoreTransformCandidate): number {
		if (!this.#retirableEntries.delete(candidate))
			throw new RangeError("Native entry was not provisionally admitted");
		this.#caller.get(candidate.caller)!.generatedCode -= candidate.generatedCodeCost;
		this.#generatedCode -= candidate.generatedCodeCost;
		if (this.#isProviderCaller?.(candidate.caller))
			this.#providerGeneratedCode -= candidate.generatedCodeCost;
		this.#applied--;
		this.#appliedByKind[candidate.kind]--;
		this.recordDeclined("unreferenced-entry");
		return candidate.compilerWorkCost;
	}

	recordDeclined(reason: CoreTransformDeclineReason): void {
		this.#declined++;
		this.#declinedByReason[reason]++;
	}

	statistics(): CoreTransformBudgetStatistics {
		return Object.freeze({
			considered: this.#considered,
			applied: this.#applied,
			declined: this.#declined,
			appliedByKind: Object.freeze({ ...this.#appliedByKind }),
			declinedByReason: Object.freeze({ ...this.#declinedByReason }),
			generatedCodeConsumed: this.#generatedCode + this.#cloneGeneratedCode,
			compilerWorkConsumed: this.#compilerWork,
		});
	}

	statisticsSince(
		baseline: CoreTransformBudgetStatistics,
	): CoreTransformBudgetStatistics {
		const subtractCounts = <Key extends string>(
			current: Readonly<Record<Key, number>>,
			prior: Readonly<Record<Key, number>>,
		): Readonly<Record<Key, number>> =>
			Object.freeze(
				Object.fromEntries(
					Object.entries(current).map(([key, value]) => [
						key,
						(value as number) - (prior[key as Key] ?? 0),
					]),
				) as Record<Key, number>,
			);
		const current = this.statistics();
		return Object.freeze({
			considered: current.considered - baseline.considered,
			applied: current.applied - baseline.applied,
			declined: current.declined - baseline.declined,
			appliedByKind: subtractCounts(current.appliedByKind, baseline.appliedByKind),
			declinedByReason: subtractCounts(
				current.declinedByReason,
				baseline.declinedByReason,
			),
			generatedCodeConsumed:
				current.generatedCodeConsumed - baseline.generatedCodeConsumed,
			compilerWorkConsumed: current.compilerWorkConsumed - baseline.compilerWorkConsumed,
		});
	}
}

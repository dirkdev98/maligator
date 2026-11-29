import type { CoreFactoryProjection } from "./core-factory-projections.ts";
import type { CoreGeneratorFusion } from "./core-generator-fusion.ts";
import type { CoreFunctionId, CoreInstructionId } from "./core-ir.ts";
import type { CoreReadAccessorRegionPlan } from "./core-read-accessor-expansion.ts";

export type CoreTransformKind =
	| "generator-fusion"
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
	readonly readAccessorRegion?: CoreReadAccessorRegionPlan;
	readonly factoryProjection?: CoreFactoryProjection;
	readonly generatorFusion?: CoreGeneratorFusion;
	readonly readAccessorLoopEligible?: true;
	/** The call ran in the recorded run, so its inline may copy the callee's loops. */
	readonly copiesLoops?: true;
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

export interface CoreTransformBudgetLimits {
	readonly perSiteExpansions: number;
	readonly perCallerExpansions: number;
	readonly perCallerGeneratedCode: number;
	readonly perCallerCompilerWork: number;
	readonly programGeneratedCode: number;
	readonly programCompilerWork: number;
}

export const DEFAULT_CORE_TRANSFORM_BUDGETS: CoreTransformBudgetLimits = Object.freeze({
	perSiteExpansions: 1,
	perCallerExpansions: 64,
	perCallerGeneratedCode: 192,
	perCallerCompilerWork: 768,
	programGeneratedCode: 1_024,
	programCompilerWork: 16_384,
});

export const DEFAULT_CORE_SPECIALIZATION_BUDGETS: CoreTransformBudgetLimits =
	Object.freeze({
		perSiteExpansions: 1,
		perCallerExpansions: 64,
		perCallerGeneratedCode: 512,
		perCallerCompilerWork: 2_048,
		programGeneratedCode: 4_096,
		programCompilerWork: 32_768,
	});

export function coreProgramTransformBudgets(
	limits: CoreTransformBudgetLimits,
	liveInstructions: number,
): CoreTransformBudgetLimits {
	// Keep optimization density stable as reachable code grows, without inflating individual bodies.
	const scale = Math.max(1, liveInstructions / 32_768);
	return Object.freeze({
		...limits,
		programGeneratedCode: Math.ceil(limits.programGeneratedCode * scale),
		programCompilerWork: Math.ceil(limits.programCompilerWork * scale),
	});
}

export const CORE_SPECIALIZATION_EXPANSIONS_PER_FUNCTION = 4;

/**
 * The retired instructions a candidate would have saved over a recorded
 * development run: 0 when the work it removes never ran, undefined when unknown.
 */
export type CoreTransformRecordedSaving = (
	candidate: CoreTransformCandidate,
) => number | undefined;

/** Applied transforms by whether their work ran, while candidates are ordered by it. */
export interface CoreTransformSiteCountApplications {
	readonly ran: number;
	readonly unknown: number;
	readonly neverRan: number;
}

const UNKNOWN_HEAT = 0;
const NEVER_RAN_HEAT = -1;

/**
 * Work that ran comes first, by recorded saving; unknown work next; work that never
 * ran last. Code only breaks ties, through the static order: dividing the saving by
 * the generated code buys many small inlines over the callback and construct inlines
 * that save more per execution, which made a self-compile slower.
 */
function recordedHeat(saving: number | undefined): number {
	if (saving === undefined) return UNKNOWN_HEAT;
	if (saving <= 0) return NEVER_RAN_HEAT;
	return saving;
}

/**
 * A stable order by priority class, then by heat, so the static order breaks
 * ties. Heat never crosses a class: classes rank transform families by cost and
 * risk, which a recorded saving doesn't capture. Nor does it move the transforms
 * inside a target ahead of a candidate that copies the target: inlining into the
 * target first can take it past the inliner's limits, so the copy then fails.
 */
function orderWithinClassesByHeat(
	candidates: ReadonlyArray<CoreTransformCandidate>,
	heat: (candidate: CoreTransformCandidate) => number,
): Array<CoreTransformCandidate> {
	return candidates
		.map((candidate, index) => ({ candidate, index, heat: heat(candidate) }))
		.sort(
			(left, right) =>
				left.candidate.priorityClass - right.candidate.priorityClass ||
				right.heat - left.heat ||
				left.index - right.index,
		)
		.map(({ candidate }) => candidate);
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

function transformKindCounts(): Record<CoreTransformKind, number> {
	return {
		"generator-fusion": 0,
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
	left: CoreTransformCandidate,
	right: CoreTransformCandidate,
): boolean {
	if (left.priorityClass !== right.priorityClass)
		return left.priorityClass < right.priorityClass;
	if (left.priorityScore !== right.priorityScore)
		return left.priorityScore < right.priorityScore;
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
		left.targetSetKind === right.targetSetKind &&
		left.revision === right.revision &&
		left.targets.length === right.targets.length &&
		left.targets.every((target, index) => target === right.targets[index])
	);
}

function pushCandidate(
	heap: Array<CoreTransformCandidate>,
	candidate: CoreTransformCandidate,
): void {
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

function popCandidate(
	heap: Array<CoreTransformCandidate>,
): CoreTransformCandidate | undefined {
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

export class CoreTransformCandidateService {
	readonly #limits: CoreTransformBudgetLimits;
	readonly #fairScheduling: boolean;
	readonly #known = new Map<
		CoreFunctionId,
		Map<CoreInstructionId, Array<CoreTransformCandidate>>
	>();
	readonly #queue: Array<CoreTransformCandidate> = [];
	#fairQueue: Array<CoreTransformCandidate> = [];
	#fairCursor = 0;
	readonly #appliedByKind = transformKindCounts();
	readonly #declinedByReason = declineReasonCounts();
	readonly #retirableEntries = new WeakSet<CoreTransformCandidate>();
	readonly #siteExpansions = new Map<CoreFunctionId, Map<CoreInstructionId, number>>();
	readonly #caller = new Map<CoreFunctionId, CallerConsumption>();
	#recordedSaving: CoreTransformRecordedSaving | undefined;
	// Read when a candidate is offered, while its site is still in its caller.
	readonly #heat = new WeakMap<CoreTransformCandidate, number>();
	readonly #siteCountApplications = { ran: 0, unknown: 0, neverRan: 0 };
	#considered = 0;
	#applied = 0;
	#declined = 0;
	#generatedCode = 0;
	#cloneGeneratedCode = 0;
	#compilerWork = 0;

	constructor(
		limits: CoreTransformBudgetLimits = DEFAULT_CORE_TRANSFORM_BUDGETS,
		fairScheduling = true,
	) {
		this.#limits = limits;
		this.#fairScheduling = fairScheduling;
	}

	orderDiscovery<Opportunity extends { readonly caller: CoreFunctionId }>(
		opportunities: ReadonlyArray<Opportunity>,
	): ReadonlyArray<Opportunity> {
		return this.#fairScheduling ? roundRobinByCaller(opportunities) : opportunities;
	}

	/**
	 * Order queued candidates within each priority class by what they would have
	 * saved in a recorded run, until called again without an estimate. Applies to
	 * the fair schedule, from the next candidate offered on.
	 */
	orderByRecordedSaving(saving: CoreTransformRecordedSaving | undefined): void {
		this.#recordedSaving = saving;
	}

	siteCountApplications(): CoreTransformSiteCountApplications {
		return Object.freeze({ ...this.#siteCountApplications });
	}

	offer(candidate: CoreTransformCandidate): boolean {
		if (!this.consider(candidate)) return false;
		if (this.#recordedSaving !== undefined)
			this.#heat.set(
				candidate,
				recordedHeat(
					hasCallerSite(candidate) ? this.#recordedSaving(candidate) : undefined,
				),
			);
		pushCandidate(this.#queue, candidate);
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
		if (!this.#fairScheduling) return popCandidate(this.#queue);
		if (this.#fairCursor < this.#fairQueue.length && this.#queue.length === 0)
			return this.#fairQueue[this.#fairCursor++];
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
		if (this.#recordedSaving !== undefined)
			this.#fairQueue = orderWithinClassesByHeat(
				this.#fairQueue,
				(candidate) => this.#heat.get(candidate) ?? UNKNOWN_HEAT,
			);
		this.#fairCursor = 0;
		const next = this.#fairQueue[0];
		if (next !== undefined) this.#fairCursor = 1;
		return next;
	}

	beginPhase(): void {
		if (this.#queue.length !== 0 || this.#fairCursor < this.#fairQueue.length) {
			throw new Error("Cannot begin a Core transform phase with pending candidates");
		}
		this.#known.clear();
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
				caller.expansions >= active.perCallerExpansions
			)
				return "expansion-limit";
		}
		if (
			caller.generatedCode + candidate.generatedCodeCost >
				active.perCallerGeneratedCode ||
			(candidate.cloneSpecialization === true
				? this.#cloneGeneratedCode
				: this.#generatedCode) +
				candidate.generatedCodeCost >
				active.programGeneratedCode
		)
			return "generated-code-cost";
		if (
			caller.compilerWork + candidate.compilerWorkCost > active.perCallerCompilerWork ||
			this.#compilerWork + candidate.compilerWorkCost > active.programCompilerWork
		)
			return "compiler-work-cost";
		return undefined;
	}

	admitDiscovery(
		cost: CoreTransformDiscoveryCost,
	): CoreTransformDeclineReason | undefined {
		const active = this.#limits;
		const caller = this.#caller.get(cost.caller);
		if (
			(caller?.generatedCode ?? 0) + cost.generatedCodeCost >
				active.perCallerGeneratedCode ||
			this.#generatedCode + cost.generatedCodeCost > active.programGeneratedCode
		)
			return "generated-code-cost";
		if (
			(caller?.compilerWork ?? 0) + cost.compilerWorkCost >
				active.perCallerCompilerWork ||
			this.#compilerWork + cost.compilerWorkCost > active.programCompilerWork
		)
			return "compiler-work-cost";
		return undefined;
	}

	recordDiscovery(cost: CoreTransformDiscoveryCost): void {
		const caller = this.#caller.get(cost.caller) ?? {
			expansions: 0,
			generatedCode: 0,
			compilerWork: 0,
		};
		caller.compilerWork += cost.compilerWorkCost;
		this.#caller.set(cost.caller, caller);
		this.#compilerWork += cost.compilerWorkCost;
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
		this.#applied++;
		this.#appliedByKind[candidate.kind]++;
		const heat =
			this.#recordedSaving === undefined ? undefined : this.#heat.get(candidate);
		if (heat !== undefined) {
			if (heat === NEVER_RAN_HEAT) this.#siteCountApplications.neverRan++;
			else if (heat === UNKNOWN_HEAT) this.#siteCountApplications.unknown++;
			else this.#siteCountApplications.ran++;
		}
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

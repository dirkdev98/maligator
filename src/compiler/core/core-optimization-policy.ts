import type { CoreTransformKind } from "./core-transform-candidates.ts";

export type CoreTransformBudgetPhase = "cross-call" | "specialization";

export type CoreTransformBudgetKind =
	| "perSiteExpansions"
	| "perCallerExpansions"
	| "perCallerGeneratedCode"
	| "perCallerCompilerWork"
	| "programGeneratedCode"
	| "programCompilerWork";

export interface CoreProgramSizeFeatures {
	readonly liveInstructions: number;
}

export interface CoreTransformBudgetFeatures extends CoreProgramSizeFeatures {
	readonly phase: CoreTransformBudgetPhase;
	readonly budget: CoreTransformBudgetKind;
}

export type CoreTransformCallerBudgetKind =
	| "perCallerExpansions"
	| "perCallerGeneratedCode"
	| "perCallerCompilerWork"
	| "specializationExpansions";

export interface CoreTransformCallerFeatures extends CoreProgramSizeFeatures {
	readonly callerInstructions: number;
	readonly deepestLoopDepth: number;
	readonly hasLoops: boolean;
}

export interface CoreTransformCallerBudgetFeatures extends CoreTransformCallerFeatures {
	readonly phase: CoreTransformBudgetPhase;
	readonly budget: CoreTransformCallerBudgetKind;
	// Shared and phase-specific limits have already been combined.
	readonly baseLimit: number;
}

export interface CoreTransformPriority {
	readonly priorityClass: number;
	readonly priorityScore: number;
}

export interface CoreTransformCandidateFeatures extends CoreTransformPriority {
	readonly kind: CoreTransformKind;
	readonly generatedCodeCost: number;
	readonly compilerWorkCost: number;
	readonly expansive: boolean;
	readonly targetCount: number;
	readonly targetSetClosed: boolean;
	readonly cloneSpecialization: boolean;
	readonly loopFrequency: number;
	readonly hasLoopFrequency: boolean;
	/** Static estimate of the site's executions per program run, across callers. */
	readonly siteFrequency: number;
	readonly hasSiteFrequency: boolean;
}

/**
 * `fair` hands out every caller's best pending candidate before any caller's next
 * one; `priority` follows the candidate ranking alone, across callers.
 */
export type CoreTransformSchedule = "fair" | "priority";

export interface CoreTransformScheduleFeatures {
	readonly phase: CoreTransformBudgetPhase;
	readonly hasCallFrequencies: boolean;
}

export interface CoreTransformDiscoveryFeatures {
	readonly kind: "local" | "direct-entry" | "guarded-call" | "exact-call";
	// A function-wide scan uses its deepest loop because discovery finds the anchors.
	readonly loopDepth: number;
	readonly priorityScore: number;
	readonly generatedCodeCost: number;
	readonly compilerWorkCost: number;
	/** Static estimate of the scanned function's entries per program run. */
	readonly frequency: number;
	readonly hasFrequency: boolean;
}

export interface CoreInlineBodyScanFeatures {
	readonly callbackConsumer: boolean;
	readonly moved: boolean;
	readonly arrayIteration: boolean;
	readonly construct: boolean;
}

export interface CoreInlineBodyFeatures extends CoreInlineBodyScanFeatures {
	readonly sameScopeChain: boolean;
	readonly readsClosure: boolean;
	readonly blocks: number;
	readonly instructions: number;
	readonly hasLoops: boolean;
	readonly hasHandler: boolean;
}

export interface CoreFastEntryScanFeatures {
	readonly instructions: number;
	readonly reachableInstructions: number;
	readonly exported: boolean;
	readonly hasDirectEntry: boolean;
}

export interface CoreFastEntryFeatures extends CoreFastEntryScanFeatures {
	readonly graphInstructions: number;
	readonly rejectedInstructions: number;
	readonly hasCycles: boolean;
}

export type CoreCallbackCloneBudgetKind = "generatedCode" | "compilerWork";

export interface CoreCallbackCloneBudgetFeatures extends CoreProgramSizeFeatures {
	readonly budget: CoreCallbackCloneBudgetKind;
	readonly maximumVariants: number;
	readonly maximumInstructions: number;
}

export interface CoreCallbackCloneRoundFeatures extends CoreProgramSizeFeatures {
	readonly wave: number;
	readonly round: number;
	readonly rounds: number;
	readonly budget: CoreCallbackCloneBudgetKind;
	readonly total: number;
	readonly consumed: number;
}

export interface CoreLoopWeightFeatures {
	readonly depth: number;
}

export interface CoreDirectEntryLoopWeightFeatures extends CoreLoopWeightFeatures {
	readonly irreducible: boolean;
}

export interface CoreDirectEntryCallFeatures {
	readonly loopWeight: number;
	readonly numericSortCallback: boolean;
}

export interface CoreCallbackEntryCallerFeatures {
	readonly callbackTarget: boolean;
}

export interface CoreArrayIterationExposureFeatures {
	readonly callFrequency: number;
	readonly callbackInstructions: number;
	readonly locallyCreated: boolean;
	readonly flatSingleton: boolean;
}

export interface CoreHeldCallbackExposureFeatures {
	readonly callbacks: number;
	readonly specializingClone: boolean;
}

const crossCallBudgets = Object.freeze({
	perSiteExpansions: 1,
	perCallerExpansions: 64,
	perCallerGeneratedCode: 192,
	perCallerCompilerWork: 768,
	programGeneratedCode: 1_024,
	programCompilerWork: 16_384,
}) satisfies Readonly<Record<CoreTransformBudgetKind, number>>;

const specializationBudgets = Object.freeze({
	perSiteExpansions: 1,
	perCallerExpansions: 64,
	perCallerGeneratedCode: 512,
	perCallerCompilerWork: 2_048,
	programGeneratedCode: 4_096,
	programCompilerWork: 32_768,
}) satisfies Readonly<Record<CoreTransformBudgetKind, number>>;

/** Replaceable as a whole. Decisions are pure and deterministic, and callers clamp numeric results. */
export const coreOptimizationPolicy = Object.freeze({
	inlineBodyBlockLimit({
		callbackConsumer,
		moved,
		arrayIteration,
	}: CoreInlineBodyScanFeatures): number {
		return callbackConsumer || moved || arrayIteration ? 64 : 16;
	},

	inlineBodyInstructionLimit({
		callbackConsumer,
		moved,
		arrayIteration,
	}: CoreInlineBodyScanFeatures): number {
		return callbackConsumer || moved || arrayIteration ? 128 : 48;
	},

	inlineBody(features: CoreInlineBodyFeatures): boolean {
		// A small closure can expose captured operands to its caller. Other loop
		// bodies keep their native entry and its argument and result specializations.
		return (
			!features.hasLoops ||
			features.callbackConsumer ||
			features.moved ||
			features.sameScopeChain ||
			(features.readsClosure && features.blocks <= 8 && features.instructions <= 16)
		);
	},

	fastEntryScan(features: CoreFastEntryScanFeatures): boolean {
		return features.reachableInstructions <= 256;
	},

	fastEntry(features: CoreFastEntryFeatures): boolean {
		return features.graphInstructions <= 64;
	},

	transformBudget({
		phase,
		budget,
		liveInstructions,
	}: CoreTransformBudgetFeatures): number {
		const base = (phase === "cross-call" ? crossCallBudgets : specializationBudgets)[
			budget
		];
		if (budget === "programGeneratedCode" || budget === "programCompilerWork") {
			// Preserve optimization density without inflating individual bodies.
			return Math.ceil(base * Math.max(1, liveInstructions / 32_768));
		}
		return base;
	},

	callerTransformBudget({ baseLimit }: CoreTransformCallerBudgetFeatures): number {
		return baseLimit;
	},

	// Lower classes precede higher ones, then lower scores break ties within each class.
	transformCandidatePriority({
		kind,
		priorityClass,
		priorityScore,
		generatedCodeCost,
		loopFrequency,
		hasLoopFrequency,
		siteFrequency,
		hasSiteFrequency,
	}: CoreTransformCandidateFeatures): CoreTransformPriority {
		// Every array callback carries the same 32-unit iteration wrapper. Dividing by total
		// cost ranks compact callbacks by size alone, so the smallest exhaust a caller's
		// budget first; dividing by the larger of wrapper and body ranks them by benefit.
		const score =
			kind === "array-iteration-inline" && priorityClass === 2 && loopFrequency > 1
				? (priorityScore * generatedCodeCost) / Math.max(32, generatedCodeCost - 32)
				: priorityScore;
		// Scores count savings per execution of the site's loops; the estimate replaces
		// that loop weight with executions across the whole program, so a site in a hot
		// caller outranks one in a loop of code that rarely runs.
		return {
			priorityClass,
			priorityScore: hasSiteFrequency
				? (score * siteFrequency) / (hasLoopFrequency ? Math.max(1, loopFrequency) : 1)
				: score,
		};
	},

	transformSchedule({
		phase,
		hasCallFrequencies,
	}: CoreTransformScheduleFeatures): CoreTransformSchedule {
		// Fair rounds spend a cross-call budget on one offer per caller, hot or cold, before
		// any caller's second; with estimated frequencies the ranking already weighs callers.
		return phase === "cross-call" && hasCallFrequencies ? "priority" : "fair";
	},

	// Lower priorities are discovered first, each caller's first opportunity before any
	// caller's second. The estimate tells hot functions apart only roughly: many hot
	// functions are among those it rates at one entry, and a loop entered once can
	// outweigh a function entered often. So an estimated hot function weighs at most
	// what one more loop level would.
	transformDiscoveryPriority({
		priorityScore,
		frequency,
		hasFrequency,
	}: CoreTransformDiscoveryFeatures): number {
		return hasFrequency
			? priorityScore * (1 + Math.min(3, Math.log(Math.max(1, frequency)) / Math.log(4)))
			: priorityScore;
	},

	specializationExpansionsPerFunction(_features: CoreProgramSizeFeatures): number {
		return 4;
	},

	callbackCloneBudget(features: CoreCallbackCloneBudgetFeatures): number {
		const code = features.maximumVariants * features.maximumInstructions;
		return features.budget === "generatedCode" ? code : 2 * code;
	},

	callbackCloneRounds(_features: CoreProgramSizeFeatures): number {
		return 3;
	},

	callbackCloneRoundBudget({
		round,
		rounds,
		total,
		consumed,
	}: CoreCallbackCloneRoundFeatures): number {
		return Math.ceil(total * ((round + 1) / rounds)) - consumed;
	},

	generatedCodeLoopFrequency({ depth }: CoreLoopWeightFeatures): number {
		return 4 ** Math.min(3, depth);
	},

	localRegionLoopWeight({ depth }: CoreLoopWeightFeatures): number {
		return 4 ** Math.min(3, depth);
	},

	parameterEntryLoopWeight({ depth }: CoreLoopWeightFeatures): number {
		return 4 ** Math.min(3, depth);
	},

	directEntryLoopWeight({
		depth,
		irreducible,
	}: CoreDirectEntryLoopWeightFeatures): number {
		return irreducible ? 4 : depth > 1 ? 8 : 4;
	},

	directEntryCallMultiplier({
		numericSortCallback,
	}: CoreDirectEntryCallFeatures): number {
		return numericSortCallback ? 4 : 1;
	},

	callbackEntryLoopWeight({ depth }: CoreLoopWeightFeatures): number {
		return depth > 1 ? 8 : 4;
	},

	callbackEntryCallerWeight({ callbackTarget }: CoreCallbackEntryCallerFeatures): number {
		return callbackTarget ? 4 : 1;
	},

	// One loop level runs its body about twice per entry once its header's two-way
	// branch takes half the flow; deeper nests rarely multiply further.
	callFrequencyLoopMultiplier({ depth }: CoreLoopWeightFeatures): number {
		return depth <= 3 ? 4 : 1;
	},

	// A branch from which every path throws is an error path.
	callFrequencyThrowWeight(): number {
		return 1 / 16;
	},

	arrayIterationCallbackExposure(_features: CoreArrayIterationExposureFeatures): number {
		return 8;
	},

	heldCallbackExposure(_features: CoreHeldCallbackExposureFeatures): number {
		return 4;
	},
});

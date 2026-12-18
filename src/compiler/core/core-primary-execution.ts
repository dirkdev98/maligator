import type { CoreFunctionRecord } from "./core-function-record.ts";
import type { CoreFunctionId } from "./core-ir.ts";
import type { CorePrimaryFallback } from "./core-primary-reads.ts";

export type CorePrimaryFallbackStage = "dispatch" | "validation" | "publication";

export interface CorePrimaryBlocker {
	readonly stage: CorePrimaryFallbackStage;
	readonly reason: CorePrimaryFallback;
}

export interface CorePrimarySessionMeasurement {
	readonly ordinal: number;
	readonly function: CoreFunctionId;
	readonly dispatchedAfter: number;
	readonly dispatchNs: number;
	readonly recordsNs: number;
	readonly rebuildNs: number;
	readonly stageNs: number;
	readonly relocateNs: number;
	readonly runNs: number;
	readonly projectionNs: number;
	readonly validationNs: number;
	/** The part of `validationNs` the join spent recomputing proof parts. */
	readonly recheckNs: number;
	readonly rechecks: number;
	readonly commitNs: number;
	readonly retryNs: number;
	readonly totalNs: number;
	readonly outcome: "serial" | "committed" | "discarded" | "retried";
	readonly fallbackStage?: CorePrimaryFallbackStage;
	readonly fallbackReasons: ReadonlyArray<CorePrimaryFallback>;
	readonly fallbackDetail?: string;
	readonly projectedReads: Readonly<Record<string, number>>;
	readonly ownerOperations: Readonly<Record<string, number>>;
	readonly retryOwnerOperations: Readonly<Record<string, number>>;
	readonly stagedOperations: Readonly<Record<string, number>>;
	/**
	 * With `diagnose`, every blocker the attempt hit, in order. Incomplete when a blocker
	 * stopped the attempt, so later ones stayed unknown.
	 */
	readonly blockers?: ReadonlyArray<CorePrimaryBlocker>;
	readonly blockersComplete?: boolean;
}

export interface CorePrimaryExecutionOptions {
	readonly mode: "serial" | "inline" | "ahead";
	/** Dispatch ordinal k after k - lookahead commits. Dispatch the prefix before turn zero. */
	readonly lookahead?: number;
	/** Discard every nth successful private attempt to exercise serial recovery. */
	readonly discardEvery?: number;
	/**
	 * Step past each blocker an attempt can survive privately and record them all, then
	 * rerun every blocked session at its serial turn.
	 */
	readonly diagnose?: boolean;
	readonly roundTripRecord?: (record: CoreFunctionRecord) => CoreFunctionRecord;
	readonly verifyRoundTrip?: (
		input: CoreFunctionRecord,
		rebuilt: CoreFunctionRecord,
	) => void;
	/** A monotonic clock in nanoseconds supplied by the compiler host. */
	readonly now?: () => number;
	readonly onSession?: (measurement: CorePrimarySessionMeasurement) => void;
	readonly onLoop?: (totalNs: number) => void;
}

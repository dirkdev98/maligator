import type { CoreFunctionRecord } from "./core-function-record.ts";
import type { CoreFunctionId } from "./core-ir.ts";
import type { CorePrimaryFallback } from "./core-primary-reads.ts";

export type CorePrimaryFallbackStage = "dispatch" | "validation" | "publication";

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
}

export interface CorePrimaryExecutionOptions {
	readonly mode: "serial" | "inline" | "ahead";
	/** Dispatch ordinal k after k - lookahead commits. Dispatch the prefix before turn zero. */
	readonly lookahead?: number;
	/** Discard every nth successful private attempt to exercise serial recovery. */
	readonly discardEvery?: number;
	readonly verifyRoundTrip?: (
		input: CoreFunctionRecord,
		rebuilt: CoreFunctionRecord,
	) => void;
	/** A monotonic clock in nanoseconds supplied by the compiler host. */
	readonly now?: () => number;
	readonly onSession?: (measurement: CorePrimarySessionMeasurement) => void;
	readonly onLoop?: (totalNs: number) => void;
}

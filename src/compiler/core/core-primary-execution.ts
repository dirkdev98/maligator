import type { CoreFunctionRecord } from "./core-function-record.ts";
import type { CoreFunctionId } from "./core-ir.ts";

export interface CorePrimarySessionMeasurement {
	readonly ordinal: number;
	readonly function: CoreFunctionId;
	readonly recordsNs: number;
	readonly rebuildNs: number;
	readonly runNs: number;
	readonly commitNs: number;
	readonly retryNs: number;
	readonly totalNs: number;
	readonly outcome: "serial" | "committed" | "discarded" | "owner-pass";
	readonly ownerOperations: Readonly<Record<string, number>>;
}

export interface CorePrimaryExecutionOptions {
	readonly mode: "serial" | "inline";
	/** Select every nth ordinal for discard if the attempt performs no owner operations. */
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

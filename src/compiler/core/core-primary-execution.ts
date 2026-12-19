import type { CoreFunctionRecord } from "./core-function-record.ts";
import type { CoreFunctionId } from "./core-ir.ts";
import type { CorePrimaryAttemptData } from "./core-primary-attempt-record.ts";
import type {
	CorePrimaryHelperMessage,
	CorePrimaryHelperResult,
} from "./core-primary-helper.ts";
import type {
	CorePrimaryFallback,
	CorePrimaryUncacheable,
} from "./core-primary-reads.ts";

export type CorePrimaryFallbackStage = "dispatch" | "validation" | "publication";

export interface CorePrimaryBlocker {
	readonly stage: CorePrimaryFallbackStage;
	readonly reason: CorePrimaryFallback;
}

/** What the experimental one-helper route did with a session, and the owner's share. */
export interface CorePrimaryHelperMeasurement {
	readonly result: CorePrimaryHelperResult["kind"];
	readonly reason?: string;
	readonly detail?: string;
	/** Whether the helper's result changed the function. */
	readonly edited: boolean;
	/** Helper time from receipt to answer, including its working copy. */
	readonly helperNs: number;
	/** Owner time posting the setup and helper time building its replica, on the first answer. */
	readonly setup?: { readonly ownerNs: number; readonly helperNs: number };
	/** Owner time to snapshot the record and collect the owner state that changed. */
	readonly packNs: number;
	/** Owner time cloning and posting the attempt message. */
	readonly postNs: number;
	/** Owner time blocked until the helper answered. */
	readonly waitNs: number;
	/** Owner time receiving and cloning the answer, without the wait. */
	readonly receiveNs: number;
	/** Owner time to rebuild the function store and staged writes from the answer. */
	readonly rebuildNs: number;
	/** Owner time verifying the rebuilt result. */
	readonly verifyNs: number;
}

/** What the attempt round trip did with a finished attempt at its join. */
export interface CorePrimaryAttemptRecordMeasurement {
	/**
	 * `restored`: the decoded attempt committed. `rejected`: its decoded reads or input no
	 * longer held, so the session reran. `uncacheable`: it had no data form and settled
	 * through its closures.
	 */
	readonly outcome: "restored" | "rejected" | "uncacheable";
	/** The first prerequisite without a data form, when uncacheable. */
	readonly reason?: CorePrimaryUncacheable;
	readonly key?: string;
	readonly bytes: number;
	readonly reads: number;
	readonly operations: number;
	readonly encodeNs: number;
	readonly decodeNs: number;
	/** Rebuilding the store, staged writes and reads from the decoded data. */
	readonly restoreNs: number;
	/** Checking the decoded reads and the attempt's closures against each other. */
	readonly crossCheckNs: number;
	/** The decoded reads rejected an answer the closures still accepted. */
	readonly stricter?: boolean;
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
	readonly helper?: CorePrimaryHelperMeasurement;
	readonly attemptRecord?: CorePrimaryAttemptRecordMeasurement;
}

/**
 * Transport for the experimental one-helper route. The driver supplies it, so Core loads
 * no host thread API. Messages arrive in order, and the helper answers attempts in order.
 */
export interface CorePrimaryHelperExecutor {
	post(message: CorePrimaryHelperMessage): void;
	/** Blocks until the helper's next answer arrives; `waitNs` is the blocked time on `now`. */
	receive(now: () => number): {
		readonly result: CorePrimaryHelperResult;
		readonly waitNs: number;
	};
}

/**
 * The bytes form of finished primary attempts. The driver supplies it, so Core loads no
 * codec: the codec's text encoding is a host API the wasm32-wasip1 compiler lacks.
 */
export interface CorePrimaryAttemptCodec {
	/** The attempt's bytes, or which of its parts has no encoding. */
	encode(data: CorePrimaryAttemptData): Uint8Array | { readonly unencodable: string };
	/** Decodes `encode`'s bytes; malformed bytes throw. */
	decode(bytes: Uint8Array): CorePrimaryAttemptData;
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
	/**
	 * Experimental: commit each finished private attempt from bytes. The join encodes the
	 * attempt's data form with this codec, decodes it, checks the decoded reads at the
	 * serial position and publishes the decoded result and writes through the ordinary
	 * commit. An attempt without a data form or bytes settles through its closures.
	 */
	readonly roundTripAttempts?: CorePrimaryAttemptCodec;
	/** A monotonic clock in nanoseconds supplied by the compiler host. */
	readonly now?: () => number;
	readonly onSession?: (measurement: CorePrimarySessionMeasurement) => void;
	/**
	 * Experimental: send run-ahead attempts to one helper, which takes the attempts that
	 * read nothing of the program beyond their own function, tables and descriptions and
	 * refuses the rest; refused attempts run on the owner at their turn.
	 */
	readonly helper?: CorePrimaryHelperExecutor;
	readonly onLoop?: (totalNs: number) => void;
}

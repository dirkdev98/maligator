import type { CoreCapturedKindReadData } from "./core-ir-value-kinds.ts";
import type { CoreFunctionId } from "./core-ir.ts";
import type { CorePrimaryTableRelocation } from "./core-primary-program-writes.ts";
import type { CoreFunctionVersions } from "./core-store.ts";

export type CorePrimaryReadKind =
	| "captured-kind"
	| "cross-function"
	| "global-slot-writer"
	| "private-name"
	| "program-data"
	| "program-flow"
	| "program-functions"
	| "static-cell"
	| "static-cell-budget"
	| "static-cell-function"
	| "static-cell-revision"
	| "static-cell-witness"
	| "witness";

export type CorePrimaryFallback =
	| CorePrimaryReadKind
	| "forced-discard"
	| "function-input"
	| "helper-replica"
	| "instrumentation"
	| "invalid-record"
	| "numeric-id"
	| "program-write"
	| "static-cell-replay"
	| "static-cell-scan"
	| "static-cell-walk"
	| "table-lookup"
	| "unprojected-capture-slots";

/**
 * A read's observed answer as data, which the owner checks against its committed state
 * without the closure that recorded it. Each form rejects whenever that closure would: a
 * looser form would accept a stale answer. Witnesses are named by their per-process serial.
 */
export type CorePrimaryReadData =
	| { readonly type: "data-epoch"; readonly epoch: number }
	| { readonly type: "global-count"; readonly count: number }
	| { readonly type: "flow-revision"; readonly revision: number }
	| { readonly type: "function-capacity"; readonly capacity: number }
	| {
			readonly type: "function-present";
			readonly fn: CoreFunctionId;
			readonly present: boolean;
	  }
	| {
			readonly type: "function-versions";
			readonly fn: CoreFunctionId;
			readonly generation: number;
			readonly versions: CoreFunctionVersions;
	  }
	| {
			readonly type: "witness-revision";
			readonly fn: CoreFunctionId;
			readonly witness: number | null;
			readonly revision: number | null;
	  }
	| {
			readonly type: "exclusion";
			readonly fn: CoreFunctionId;
			readonly value: number;
			readonly excluded: boolean;
	  }
	| ({ readonly type: "captured-kind" } & CoreCapturedKindReadData)
	| { readonly type: "private-name"; readonly slot: number; readonly valid: boolean }
	| {
			readonly type: "global-slot-writer";
			readonly fn: CoreFunctionId;
			readonly slot: number;
			readonly assigned: boolean;
	  };

export interface CorePrimaryReadRecord {
	readonly kind: CorePrimaryReadKind;
	readonly key: string;
	readonly data: CorePrimaryReadData;
}

/**
 * Why an attempt has no exact data form: a read whose site records no data answer, an
 * effect that holds owner objects, or a result the codec cannot carry.
 */
export type CorePrimaryUncacheable =
	| CorePrimaryReadKind
	| "static-cell-attempt"
	| "witness-fork"
	| "own-witness"
	| "unencodable";

export class CorePrimaryOwnerOnly extends Error {
	readonly reason: CorePrimaryFallback;

	constructor(reason: CorePrimaryFallback, key: string) {
		super(`Core primary owner read ${reason} (${key})`);
		this.reason = reason;
	}
}

/**
 * Work an attempt derived privately from projected state. The join revalidates it after
 * every earlier turn has published, then replays it right after the function publishes,
 * so the shared state ends exactly where the serial turn would have left it.
 */
export interface CorePrimaryReadEffect {
	validate(): CorePrimaryFallback | undefined;
	/**
	 * Owner work that settles, against the committed state, what `validate` could only
	 * flag as changed. It runs once every effect validated, and only while nothing else
	 * failed, unless the attempt diagnoses.
	 */
	recheck?(): CorePrimaryFallback | undefined;
	/**
	 * Rewrites staged table IDs to their committed numbers before publication changes any
	 * owner state, so a failure leaves nothing half published.
	 */
	relocate?(relocation: CorePrimaryTableRelocation): void;
	/** Whether nothing the validation checked has changed since. */
	isCurrent(): boolean;
	publish(): void;
}

/**
 * The exclusion witness a join replay rebuilt for another function: a fork of `base`,
 * that function's committed witness at the join, extended as serial would extend it.
 */
export interface CorePrimaryWitnessReplay {
	readonly store: object;
	readonly base: object | undefined;
	readonly baseRevision: number | undefined;
	readonly witness: object;
	/** Whether serial would leave `witness` installed, rather than `base`. */
	readonly install: boolean;
}

export interface CorePrimaryReadsOptions {
	/** A monotonic clock in nanoseconds for projection costs. */
	readonly now?: () => number;
	/** Earlier turns may still publish between this attempt's dispatch and its join. */
	readonly pending?: boolean;
	/** Record each blocker an attempt can continue past instead of stopping at the first. */
	readonly diagnose?: boolean;
	/** Keep each read's data form next to its closure, for the attempt's data form. */
	readonly journal?: boolean;
}

export class CorePrimaryReads {
	#nextScope = 0;
	#validated = false;
	#projecting = false;
	readonly #now: (() => number) | undefined;
	readonly #effects = new Map<
		string,
		{ value: unknown; effect: CorePrimaryReadEffect }
	>();
	readonly #blockers: Array<CorePrimaryFallback> = [];
	readonly #journal: Array<CorePrimaryReadRecord> | undefined;
	#uncacheable:
		| { readonly reason: CorePrimaryUncacheable; readonly key: string }
		| undefined;
	// Effects the session used outside static-cell proofs.
	readonly #sessionEffects = new Set<string>();
	#cellProofDepth = 0;
	readonly #replayable: Array<CoreFunctionId> = [];
	readonly #witnessReplays = new Map<CoreFunctionId, CorePrimaryWitnessReplay>();
	readonly pending: boolean;
	readonly diagnose: boolean;
	projectionNs = 0;
	ownerNs = 0;
	/** Owner time the join spent in effect rechecks; validation cost includes it. */
	recheckNs = 0;
	/** Proof parts the join had to recompute on the committed state. */
	rechecks = 0;
	/** What the join's recheck changed in the attempt's owner operation counts. */
	readonly operationCorrections = new Map<string, number>();

	constructor(options: CorePrimaryReadsOptions = {}) {
		this.#now = options.now;
		this.pending = options.pending === true;
		this.diagnose = options.diagnose === true;
		if (options.journal === true) this.#journal = [];
	}

	project<Result>(read: () => Result): Result {
		if (this.#projecting) return read();
		const start = this.#now?.();
		this.#projecting = true;
		try {
			return read();
		} finally {
			this.#projecting = false;
			if (start !== undefined) this.projectionNs += this.#now!() - start;
		}
	}

	/**
	 * Runs work the owner does on the attempt's behalf, such as bringing a shared index up
	 * to the committed state at dispatch. It is serial work, so it counts as dispatch cost
	 * rather than as private execution or projection.
	 */
	owner<Result>(work: () => Result): Result {
		const start = this.#now?.();
		const projecting = this.#projecting;
		this.#projecting = true;
		try {
			return work();
		} finally {
			this.#projecting = projecting;
			if (start !== undefined) this.ownerNs += this.#now!() - start;
		}
	}

	readonly #reads = new Map<CorePrimaryReadKind, Map<string, () => boolean>>();

	scope(): number {
		return this.#nextScope++;
	}

	has(kind: CorePrimaryReadKind, key: string): boolean {
		return this.#reads.get(kind)?.has(key) ?? false;
	}

	/** Whether read sites should pass the data form of their answers to `record`. */
	get journals(): boolean {
		return this.#journal !== undefined;
	}

	/**
	 * Records a read the join must recheck. A journaling attempt keeps `data` too; a read
	 * without it leaves the attempt without a data form, since a missing record must not
	 * certify that the answer still holds.
	 */
	record(
		kind: CorePrimaryReadKind,
		key: string,
		isCurrent: () => boolean,
		data?: CorePrimaryReadData,
	): void {
		let reads = this.#reads.get(kind);
		if (reads === undefined)
			this.#reads.set(kind, (reads = new Map<string, () => boolean>()));
		if (reads.has(key)) return;
		reads.set(key, isCurrent);
		if (this.#journal === undefined) return;
		if (data === undefined) this.uncacheable(kind, key);
		else this.#journal.push({ kind, key, data });
	}

	/** The data form of every read, in recording order, while the attempt journals. */
	get journal(): ReadonlyArray<CorePrimaryReadRecord> | undefined {
		return this.#journal;
	}

	/** Marks the attempt as having no exact data form; the first reason stays. */
	uncacheable(reason: CorePrimaryUncacheable, key: string): void {
		this.#uncacheable ??= { reason, key };
	}

	/** The first prerequisite that left the attempt without a data form. */
	get uncacheableBy():
		| { readonly reason: CorePrimaryUncacheable; readonly key: string }
		| undefined {
		return this.#uncacheable;
	}

	/**
	 * The kinds whose recorded closures no longer hold, without settling the attempt's
	 * validation. It cross-checks a data form's verdict against the closures'.
	 */
	staleReadKinds(): ReadonlyArray<CorePrimaryReadKind> {
		const stale: Array<CorePrimaryReadKind> = [];
		for (const [kind, reads] of this.#reads)
			for (const isCurrent of reads.values())
				if (!isCurrent()) {
					stale.push(kind);
					break;
				}
		return stale;
	}

	/**
	 * Runs a static-cell proof. Its reads of other functions get their own fallback kinds,
	 * so the diagnosis can tell conflicts a proof-level recheck could resolve from those
	 * the session's own analysis causes.
	 */
	withinCellProof<Result>(proof: () => Result): Result {
		this.#cellProofDepth++;
		try {
			return proof();
		} finally {
			this.#cellProofDepth--;
		}
	}

	get inCellProof(): boolean {
		return this.#cellProofDepth > 0;
	}

	/**
	 * Runs a static-cell proof's read of function `fn`, which the join can replay on the
	 * committed function. Reads of `fn` itself inside it record no dependency, and an
	 * exclusion witness it forks for `fn` defers to that replay.
	 */
	withinReplayable<Result>(fn: CoreFunctionId, read: () => Result): Result {
		this.#replayable.push(fn);
		try {
			return read();
		} finally {
			this.#replayable.pop();
		}
	}

	/** The function the innermost replayable read covers. */
	get replayable(): CoreFunctionId | undefined {
		return this.#replayable.at(-1);
	}

	replayWitness(fn: CoreFunctionId, replay: CorePrimaryWitnessReplay): void {
		this.#witnessReplays.set(fn, replay);
	}

	/** The witness a join replay rebuilt for `fn`, which publication installs instead. */
	witnessReplay(fn: CoreFunctionId): CorePrimaryWitnessReplay | undefined {
		return this.#witnessReplays.get(fn);
	}

	correctOperation(kind: string, delta: number): void {
		if (delta !== 0)
			this.operationCorrections.set(
				kind,
				(this.operationCorrections.get(kind) ?? 0) + delta,
			);
	}

	/** Whether the session used effect `key` outside static-cell proofs. */
	usedInSession(key: string): boolean {
		return this.#sessionEffects.has(key);
	}

	/**
	 * The attempt-private state named `key`, created with its join effect on first use. The
	 * effect holds owner objects, so a journaling attempt that creates one has no data form.
	 */
	effect<Value>(
		key: string,
		uncacheable: CorePrimaryUncacheable,
		create: () => { readonly value: Value; readonly effect: CorePrimaryReadEffect },
	): Value {
		if (this.#cellProofDepth === 0) this.#sessionEffects.add(key);
		let entry = this.#effects.get(key);
		if (entry === undefined) {
			this.#effects.set(key, (entry = create()));
			if (this.#journal !== undefined) this.uncacheable(uncacheable, key);
		}
		return entry.value as Value;
	}

	/** Whether the attempt created any join effect. */
	get hasEffects(): boolean {
		return this.#effects.size > 0;
	}

	peek<Value>(key: string): Value | undefined {
		return this.#effects.get(key)?.value as Value | undefined;
	}

	/**
	 * Stops the attempt at a read only the owner can answer. A diagnostic attempt records a
	 * blocker it can safely step past and continues; the join then reruns the session.
	 */
	block(reason: CorePrimaryFallback, key: string, terminal = false): void {
		if (!this.diagnose || terminal) {
			if (this.diagnose && !this.#blockers.includes(reason)) this.#blockers.push(reason);
			throw new CorePrimaryOwnerOnly(reason, key);
		}
		if (!this.#blockers.includes(reason)) this.#blockers.push(reason);
	}

	/** Distinct blockers a diagnostic attempt stepped past, in the order it first hit them. */
	get blockers(): ReadonlyArray<CorePrimaryFallback> {
		return this.#blockers;
	}

	validate(): ReadonlyArray<CorePrimaryFallback> {
		// Projected proof readers may share one recheck. A retry gets a fresh read set.
		if (this.#validated) return ["function-input"];
		this.#validated = true;
		const stale: Array<CorePrimaryFallback> = [];
		for (const [kind, reads] of this.#reads) {
			let changed = false;
			for (const isCurrent of reads.values()) if (!isCurrent()) changed = true;
			if (changed) stale.push(kind);
		}
		for (const { effect } of this.#effects.values()) {
			const failure = effect.validate();
			if (failure !== undefined && !stale.includes(failure)) stale.push(failure);
		}
		if (stale.length > 0 && !this.diagnose) return stale;
		const start = this.#now?.();
		for (const { effect } of this.#effects.values()) {
			const failure = effect.recheck?.();
			if (failure !== undefined && !stale.includes(failure)) stale.push(failure);
		}
		if (start !== undefined) this.recheckNs += this.#now!() - start;
		return stale;
	}

	relocateEffects(relocation: CorePrimaryTableRelocation): void {
		for (const { effect } of this.#effects.values()) effect.relocate?.(relocation);
	}

	effectsAreCurrent(): boolean {
		for (const { effect } of this.#effects.values())
			if (!effect.isCurrent()) return false;
		return true;
	}

	publishEffects(): void {
		for (const { effect } of this.#effects.values()) effect.publish();
	}

	counts(): Readonly<Record<string, number>> {
		return Object.fromEntries(
			[...this.#reads].map(([kind, reads]) => [kind, reads.size]),
		);
	}
}

import type { CorePrimaryTableRelocation } from "./core-primary-program-writes.ts";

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
	| "instrumentation"
	| "invalid-record"
	| "numeric-id"
	| "program-write"
	| "static-cell-scan"
	| "table-lookup"
	| "unprojected-capture-slots";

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
	 * Rewrites staged table IDs to their committed numbers before publication changes any
	 * owner state, so a failure leaves nothing half published.
	 */
	relocate?(relocation: CorePrimaryTableRelocation): void;
	/** Whether nothing the validation checked has changed since. */
	isCurrent(): boolean;
	publish(): void;
}

export interface CorePrimaryReadsOptions {
	/** A monotonic clock in nanoseconds for projection costs. */
	readonly now?: () => number;
	/** Earlier turns may still publish between this attempt's dispatch and its join. */
	readonly pending?: boolean;
	/** Record each blocker an attempt can continue past instead of stopping at the first. */
	readonly diagnose?: boolean;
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
	// Effects the session used outside static-cell proofs.
	readonly #sessionEffects = new Set<string>();
	#cellProofDepth = 0;
	readonly pending: boolean;
	readonly diagnose: boolean;
	projectionNs = 0;
	ownerNs = 0;

	constructor(options: CorePrimaryReadsOptions = {}) {
		this.#now = options.now;
		this.pending = options.pending === true;
		this.diagnose = options.diagnose === true;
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

	record(kind: CorePrimaryReadKind, key: string, isCurrent: () => boolean): void {
		let reads = this.#reads.get(kind);
		if (reads === undefined)
			this.#reads.set(kind, (reads = new Map<string, () => boolean>()));
		if (!reads.has(key)) reads.set(key, isCurrent);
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

	/** Whether the session used effect `key` outside static-cell proofs. */
	usedInSession(key: string): boolean {
		return this.#sessionEffects.has(key);
	}

	/** The attempt-private state named `key`, created with its join effect on first use. */
	effect<Value>(
		key: string,
		create: () => { readonly value: Value; readonly effect: CorePrimaryReadEffect },
	): Value {
		if (this.#cellProofDepth === 0) this.#sessionEffects.add(key);
		let entry = this.#effects.get(key);
		if (entry === undefined) this.#effects.set(key, (entry = create()));
		return entry.value as Value;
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

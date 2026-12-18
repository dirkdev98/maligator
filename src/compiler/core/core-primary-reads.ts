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
	| "static-cell-revision"
	| "witness";

export type CorePrimaryFallback =
	| CorePrimaryReadKind
	| "cross-function-witness"
	| "forced-discard"
	| "function-input"
	| "instrumentation"
	| "invalid-record"
	| "numeric-id"
	| "program-write"
	| "static-cell-local-edit"
	| "static-cell-memo-miss"
	| "static-cell-refresh"
	| "table-lookup"
	| "unprojected-capture-slots";

export class CorePrimaryOwnerOnly extends Error {
	readonly reason: CorePrimaryFallback;

	constructor(reason: CorePrimaryFallback, key: string) {
		super(`Core primary owner read ${reason} (${key})`);
		this.reason = reason;
	}
}

export class CorePrimaryReads {
	#nextScope = 0;
	#validated = false;
	readonly #now: (() => number) | undefined;
	projectionNs = 0;

	constructor(now?: () => number) {
		this.#now = now;
	}

	project<Result>(read: () => Result): Result {
		const start = this.#now?.();
		try {
			return read();
		} finally {
			if (start !== undefined) this.projectionNs += this.#now!() - start;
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

	validate(): ReadonlyArray<CorePrimaryFallback> {
		// Projected proof readers may share one recheck. A retry gets a fresh read set.
		if (this.#validated) return ["function-input"];
		this.#validated = true;
		const stale: Array<CorePrimaryReadKind> = [];
		for (const [kind, reads] of this.#reads) {
			let changed = false;
			for (const isCurrent of reads.values()) if (!isCurrent()) changed = true;
			if (changed) stale.push(kind);
		}
		return stale;
	}

	counts(): Readonly<Record<string, number>> {
		return Object.fromEntries(
			[...this.#reads].map(([kind, reads]) => [kind, reads.size]),
		);
	}
}

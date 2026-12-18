import type { CoreFunctionId } from "./core-ir.ts";
import type { CoreOptimizationPhase } from "./core-optimization-report.ts";
import type { CorePrimaryProbeRecord } from "./core-primary-probe.ts";
import type { CoreProgram } from "./core-store.ts";

/** The five phases of a primary session, in execution order. */
export const CORE_PRIMARY_PHASES: ReadonlyArray<CoreOptimizationPhase> = Object.freeze([
	"post-barrier-local-optimization",
	"advanced-cfg-optimization",
	"proof-and-representation-optimization",
	"memory-and-provenance-optimization",
	"late-local-cleanup",
]);

/** Each shared visit budget of the static-cell index refuses new work at this count. */
export const CORE_STATIC_CELL_BUDGET = 65536;

export type CorePrimaryTraceHost = "node" | "maligator";

export interface CorePrimaryTraceOptions {
	readonly host: CorePrimaryTraceHost;
	/** Names the clock in the header. */
	readonly clock: string;
	/** Monotonic nanoseconds. The driver supplies it so Core needs no host clock API. */
	readonly now: () => number;
	/**
	 * Measure per session which consults of its function other sessions could answer
	 * differently from its pre-session state (`CorePrimaryStaleProbe`). It proves every
	 * closed cell the function touches again at both session boundaries, outside the
	 * session's clock; the compile's output stays that of an untraced compile.
	 */
	readonly probe?: boolean;
	/** Keep only the owner-operation counts needed by an inline attempt. */
	readonly ownerOperationsOnly?: boolean;
}

/** Hooks the optimizer installs when the trace asks for the stale-answer probe. */
export interface CorePrimarySessionProbe {
	begin(functionId: CoreFunctionId): void;
	end(functionId: CoreFunctionId): CorePrimaryProbeRecord;
}

/**
 * Events that would keep a session on the owner of a worker design. Appends to shared
 * program tables stay apart from other shared writes because an ordered commit can remap
 * them.
 */
export type CorePrimarySerialReason =
	| "shared-static-cell-query"
	| "read-of-committed-function"
	| "read-of-later-function"
	| "shared-write"
	| "shared-append"
	| "budget-charge";

export type CoreStaticCellQueryResult =
	| "memo-hit"
	| "proved"
	| "absent"
	| "tdz-reject"
	| "denied-proof-budget"
	| "denied-precheck-budget";

/** What `CoreStaticCellIndex` observed for one query past its local rejection. */
export interface CoreStaticCellQueryObservation {
	readonly op: "cell" | "property";
	readonly key: string;
	readonly requested: string | undefined;
	readonly result: CoreStaticCellQueryResult;
	readonly answer: Exclude<CoreStaticCellQueryResult, "memo-hit">;
	readonly writers: ReadonlyArray<CoreFunctionId>;
	/** Functions whose loads of the cell its TDZ precheck and read-only proof scan. */
	readonly readers: ReadonlyArray<CoreFunctionId>;
	readonly analyzed: ReadonlyArray<CoreFunctionId>;
	readonly revision: number;
	readonly dataVersion: number;
	readonly proof: readonly [number, number];
	readonly precheck: readonly [number, number];
	readonly precheckRefused: boolean;
	readonly memo: {
		readonly facts: number;
		readonly prechecks: number;
		readonly properties: number;
	};
}

export interface CoreStaticCellRefreshObservation {
	readonly dirty: ReadonlyArray<CoreFunctionId>;
	readonly dataChanged: boolean;
	readonly cleared: {
		readonly facts: number;
		readonly prechecks: number;
		readonly properties: number;
	};
	readonly rescanned: number;
}

interface SerialEvent {
	readonly phase: string | null;
	readonly pass: string | null;
	readonly atNs: number;
}

interface StorageSize {
	readonly instructions: number;
	readonly blocks: number;
	readonly values: number;
	readonly operands: number;
}

const READ_DIRECT = 1;
const READ_CELL = 2;

class PrimarySession {
	readonly ordinal: number;
	readonly function: CoreFunctionId;
	readonly startedAt: number;
	readonly before: StorageSize;
	readonly phaseNs = [0, 0, 0, 0, 0];
	readonly reads: Array<CoreFunctionId> = [];
	readonly readVia: Array<number> = [];
	readonly readSources: Array<string | null> = [];
	readonly sharedWrites = new Map<string, number>();
	readonly publishedVersions = new Set<string>();
	readonly programReads = new Set<string>();
	readonly serial = new Map<CorePrimarySerialReason, SerialEvent>();
	first: (SerialEvent & { readonly reason: CorePrimarySerialReason }) | undefined;
	publishedRevisions = 0;
	publishedMask = 0;
	consultsCapturedKinds = false;
	consultsValueKinds = false;
	changeSets = 0;
	edits = 0;
	local = 0;
	memoHit = 0;
	shared = 0;
	denied = 0;
	sharedNs = 0;
	localLimitHits = 0;

	constructor(
		ordinal: number,
		functionId: CoreFunctionId,
		startedAt: number,
		before: StorageSize,
	) {
		this.ordinal = ordinal;
		this.function = functionId;
		this.startedAt = startedAt;
		this.before = before;
	}
}

interface BudgetState {
	visits: number;
	refusals: number;
	firstBind: { session: number | null; seq: number } | null;
	firstDenial: { session: number | null; seq: number } | null;
}

function storageSize(program: CoreProgram, functionId: CoreFunctionId): StorageSize {
	const counts = program.function(functionId).liveStorageCounts();
	return {
		instructions: counts.instructions,
		blocks: counts.blocks,
		values: counts.values,
		operands: counts.operands,
	};
}

/**
 * Opt-in record of the primary optimization loop: per-session phase times, the other
 * functions and shared program state each session touched, and every static-cell index
 * query past its local rejection with the shared visit budgets before and after.
 *
 * The trace attaches to the program only while the primary loop runs. Core consults it
 * through `CoreProgram.primaryTrace` at session, pass, query and mutation boundaries, so
 * a compilation without a trace pays one `undefined` check at each.
 */
export class CorePrimaryTrace {
	readonly host: CorePrimaryTraceHost;
	readonly clock: string;
	readonly probesStaleAnswers: boolean;
	readonly #now: () => number;
	#probe: CorePrimarySessionProbe | undefined;
	readonly #ownerOperationsOnly: boolean;
	#ownerOperations: Map<string, number> | undefined;
	#ownerFunction: CoreFunctionId | undefined;
	#ownerDescriptions = 0;
	// Probe work is not session work: its lookups, reads and interned descriptions go unrecorded.
	#probing = 0;
	readonly #events: Array<object> = [];
	#program: CoreProgram | undefined;
	#ordinals: Int32Array = new Int32Array(0);
	#createdBy = new Map<CoreFunctionId, number>();
	#readStamp: Int32Array = new Int32Array(0);
	#readIndex: Int32Array = new Int32Array(0);
	#functions = 0;
	#sessions: Array<PrimarySession> = [];
	#session: PrimarySession | undefined;
	#phase = -1;
	#pass: string | null = null;
	#analysis: string | null = null;
	#sharedDepth = 0;
	#lookups = 0;
	#querySeq = 0;
	#descriptions = 0;
	#optimizerStartedAt = 0;
	#loopStartedAt = 0;
	#loopEndedAt = 0;
	#optimizerEndedAt = 0;
	#localLimitHits = 0;
	#names: Array<string | null> = [];
	readonly #budgets: Record<"proof" | "precheck", BudgetState> = {
		proof: { visits: 0, refusals: 0, firstBind: null, firstDenial: null },
		precheck: { visits: 0, refusals: 0, firstBind: null, firstDenial: null },
	};

	constructor(options: CorePrimaryTraceOptions) {
		this.host = options.host;
		this.clock = options.clock;
		this.probesStaleAnswers = options.probe === true;
		this.#ownerOperationsOnly = options.ownerOperationsOnly === true;
		this.#now = options.now;
	}

	optimizerStarted(): void {
		this.#optimizerStartedAt = this.#now();
	}

	optimizerFinished(program: CoreProgram): void {
		this.#optimizerEndedAt = this.#now();
		this.#names = this.#sessions.map((session) => {
			const index = program.function(session.function).metadata.nameStringIndex;
			const name =
				index >= 0 && index < program.stringConstants.length
					? program.stringConstantText(index)
					: "";
			return name === "" ? null : name;
		});
	}

	beginLoop(
		program: CoreProgram,
		functions: ReadonlyArray<CoreFunctionId>,
		probe?: CorePrimarySessionProbe,
	): void {
		if (this.#program !== undefined) throw new Error("Core primary trace already runs");
		if (this.probesStaleAnswers !== (probe !== undefined))
			throw new Error("Core primary trace probe does not match its options");
		this.#program = program;
		this.#probe = probe;
		this.#functions = functions.length;
		if (this.#ownerOperationsOnly) {
			program._attachPrimaryTrace(this);
			return;
		}
		const capacity = program.functionCapacity;
		this.#ordinals = new Int32Array(capacity).fill(-1);
		for (let ordinal = 0; ordinal < functions.length; ordinal++)
			this.#ordinals[functions[ordinal]!] = ordinal;
		this.#readStamp = new Int32Array(capacity).fill(-1);
		this.#readIndex = new Int32Array(capacity);
		this.#descriptions = program.staticDescriptionCount;
		program._attachPrimaryTrace(this);
		this.#loopStartedAt = this.#now();
	}

	endLoop(): void {
		this.#loopEndedAt = this.#now();
		this.#program?._attachPrimaryTrace(undefined);
	}

	beginOwnerOperations(functionId: CoreFunctionId): void {
		this.#ownerOperations = new Map();
		this.#ownerFunction = functionId;
		this.#ownerDescriptions = this.#program!.staticDescriptionCount;
	}

	endOwnerOperations(): ReadonlyMap<string, number> {
		this.ownerOperation(
			"append:static-descriptions",
			this.#program!.staticDescriptionCount - this.#ownerDescriptions,
		);
		const operations = this.#ownerOperations!;
		this.#ownerOperations = undefined;
		this.#ownerFunction = undefined;
		return operations;
	}

	ownerOperation(kind: string, count = 1): void {
		const operations = this.#ownerOperations;
		if (operations !== undefined && count !== 0)
			operations.set(kind, (operations.get(kind) ?? 0) + count);
	}

	beginSession(functionId: CoreFunctionId): void {
		const program = this.#program!;
		const probe = this.#probe;
		if (probe !== undefined) this.#probed(() => probe.begin(functionId));
		const ordinal = this.#sessions.length;
		this.#session = new PrimarySession(
			ordinal,
			functionId,
			this.#now(),
			storageSize(program, functionId),
		);
		this.#sessions.push(this.#session);
	}

	endSession(): void {
		const session = this.#session!;
		const program = this.#program!;
		const endedAt = this.#now();
		const after = storageSize(program, session.function);
		const probe = this.#probe;
		const probed =
			probe === undefined ? undefined : this.#probed(() => probe.end(session.function));
		const reads = session.reads.map((functionId, index) => {
			const via = session.readVia[index]!;
			return {
				function: functionId,
				ordinal: this.#ordinal(functionId),
				via: via === READ_CELL ? "cell" : via === READ_DIRECT ? "direct" : "both",
				source: session.readSources[index]!,
			};
		});
		const sharedWrites = [...session.sharedWrites.keys()];
		const serial: Record<string, SerialEvent> = {};
		for (const [reason, event] of session.serial) serial[reason] = event;
		this.#events.push({
			kind: "session",
			ordinal: session.ordinal,
			function: session.function,
			name: null,
			size: { before: session.before, after },
			phaseNs: session.phaseNs,
			totalNs: endedAt - session.startedAt,
			changeSets: session.changeSets,
			edits: session.edits,
			reads,
			programReads: [...session.programReads],
			sharedWrites,
			sharedWriteCounts: Object.fromEntries(session.sharedWrites),
			published: {
				revisions: session.publishedRevisions,
				mask: session.publishedMask,
				versions: [...session.publishedVersions],
			},
			queries: {
				local: session.local,
				memoHit: session.memoHit,
				shared: session.shared,
				denied: session.denied,
			},
			sharedNs: session.sharedNs,
			localLimitHits: session.localLimitHits,
			firstSerial: session.first ?? null,
			serial,
			...(probed === undefined
				? {}
				: {
						probe: {
							changedCells: probed.changedCells,
							changedCapturedKinds: probed.changedCapturedKinds,
							consultsCapturedKinds: session.consultsCapturedKinds,
							loadedCapturedCells: session.consultsCapturedKinds
								? probed.loadedCapturedCells
								: [],
							changedLexicalSlots: probed.changedLexicalSlots,
							consultsValueKinds: session.consultsValueKinds,
							lexicalSlots: session.consultsValueKinds ? probed.lexicalSlots : [],
							declared: probed.declared,
							declaredOrdinals: probed.declared.map((functionId) =>
								this.#ordinal(functionId),
							),
						},
					}),
		});
		this.#session = undefined;
		this.#phase = -1;
		this.#pass = null;
	}

	/** Runs one session phase under the trace's clock. */
	phase<Result>(phase: CoreOptimizationPhase, run: () => Result): Result {
		const session = this.#session!;
		const index = CORE_PRIMARY_PHASES.indexOf(phase);
		if (index < 0) throw new Error(`Core phase ${phase} is not a primary phase`);
		this.#phase = index;
		this.#pass = null;
		const startedAt = this.#now();
		try {
			return run();
		} finally {
			session.phaseNs[index] = session.phaseNs[index]! + this.#now() - startedAt;
			this.#observeDescriptions();
			this.#pass = null;
		}
	}

	/** Attributes later events to `name`, or to no pass once a component ends. */
	pass(name: string | null): void {
		if (this.#session === undefined) return;
		this.#observeDescriptions();
		this.#pass = name;
	}

	changeSet(edits: number): void {
		const session = this.#session;
		if (session === undefined) return;
		session.changeSets++;
		session.edits += edits;
	}

	/** Records a lookup of another function's store, analysis or body. */
	read(functionId: CoreFunctionId): void {
		if (
			this.#ownerFunction !== undefined &&
			functionId !== this.#ownerFunction &&
			this.#sharedDepth === 0 &&
			this.#analysis !== "captured-cell-kinds"
		)
			this.ownerOperation("cross-function-read");
		if (this.#ownerOperationsOnly || this.#probing > 0) return;
		this.#lookups++;
		const session = this.#session;
		if (session === undefined || functionId === session.function) return;
		if (functionId >= this.#readStamp.length) this.#growReadMarks(functionId + 1);
		const via = this.#sharedDepth > 0 ? READ_CELL : READ_DIRECT;
		if (this.#readStamp[functionId] === session.ordinal) {
			const index = this.#readIndex[functionId]!;
			session.readVia[index] = session.readVia[index]! | via;
			return;
		}
		const creator = this.#createdBy.get(functionId);
		if (creator === session.ordinal) return;
		this.#readStamp[functionId] = session.ordinal;
		this.#readIndex[functionId] = session.reads.length;
		session.reads.push(functionId);
		session.readVia.push(via);
		session.readSources.push(
			this.#analysis === null
				? this.#pass === null
					? null
					: `pass:${this.#pass}`
				: `analysis:${this.#analysis}`,
		);
		const ordinal = creator ?? this.#ordinal(functionId);
		this.#serial(
			session,
			ordinal !== null && ordinal > session.ordinal
				? "read-of-later-function"
				: "read-of-committed-function",
		);
	}

	/** Starts attributing reads to analysis `key`; returns the analysis it interrupts. */
	enterAnalysis(key: string): string | null {
		const outer = this.#analysis;
		this.#analysis = key;
		if (key === "captured-cell-kinds")
			this.ownerOperation("shared-proof:captured-cell-kinds");
		if (this.#probing === 0 && this.#session !== undefined) {
			if (key === "captured-cell-kinds") this.#session.consultsCapturedKinds = true;
			else if (key === "local-value-kinds") this.#session.consultsValueKinds = true;
		}
		return outer;
	}

	leaveAnalysis(outer: string | null): void {
		this.#analysis = outer;
	}

	readFunctionIds(): void {
		if (this.#sharedDepth === 0 && this.#analysis !== "captured-cell-kinds")
			this.ownerOperation("program-function-ids");
		if (this.#probing === 0) this.#session?.programReads.add("function-ids");
	}

	functionCreated(functionId: CoreFunctionId): void {
		this.ownerOperation("new-function");
		const session = this.#session;
		if (session === undefined) return;
		this.#createdBy.set(functionId, session.ordinal);
		this.#write(session, "new-function", "shared-write");
	}

	/** A commit appended a program-flow revision for `functionId` with `mask`. */
	functionChanged(functionId: CoreFunctionId, mask: number, staged = false): void {
		if (!staged) this.ownerOperation("function-journal");
		const session = this.#session;
		if (session === undefined) return;
		if (
			functionId === session.function ||
			this.#createdBy.get(functionId) === session.ordinal
		) {
			// The session's own commit; an ordered join publishes it like the serial loop.
			session.publishedRevisions++;
			session.publishedMask |= mask;
		} else this.#write(session, `edit-other-function:${functionId}`, "shared-write");
	}

	programVersionsBumped(domains: Iterable<string>, staged = false): void {
		const session = this.#session;
		if (session === undefined && this.#ownerOperations === undefined) return;
		for (const domain of domains) {
			session?.publishedVersions.add(domain);
			if (!staged) this.ownerOperation(`version:${domain}`);
		}
	}

	programDataReplaced(): void {
		this.ownerOperation("program-data");
		const session = this.#session;
		if (session !== undefined) this.#write(session, "program-data", "shared-write");
	}

	appended(table: string): void {
		if (this.#ownerOperations !== undefined) this.ownerOperation(`append:${table}`);
		const session = this.#session;
		if (session !== undefined) this.#write(session, `append:${table}`, "shared-append");
	}

	localLimitHit(): void {
		if (this.#probing > 0) return;
		this.#localLimitHits++;
		if (this.#session !== undefined) this.#session.localLimitHits++;
	}

	localQuery(): void {
		if (this.#session !== undefined && this.#probing === 0) this.#session.local++;
	}

	/** Starts shared static-cell work; returns its start time for `leaveShared`. */
	enterShared(): number {
		const session = this.#session;
		if (session !== undefined) this.#serial(session, "shared-static-cell-query");
		this.#sharedDepth++;
		return this.#now();
	}

	#leaveShared(startedAt: number): number {
		const elapsed = this.#now() - startedAt;
		this.#sharedDepth--;
		if (this.#sharedDepth === 0 && this.#session !== undefined)
			this.#session.sharedNs += elapsed;
		return elapsed;
	}

	/** Ends a query begun with `enterShared`. */
	query(startedAt: number, observation: CoreStaticCellQueryObservation): void {
		const depth = this.#sharedDepth - 1;
		const ns = this.#leaveShared(startedAt);
		if (this.#ownerOperations !== undefined) {
			this.ownerOperation("static-cell-query");
			this.ownerOperation(`static-cell-result:${observation.result}`);
			// The outer observation already includes work charged by nested queries.
			if (depth === 0) {
				this.ownerOperation(
					"static-cell-proof-visits",
					observation.proof[1] - observation.proof[0],
				);
				this.ownerOperation(
					"static-cell-precheck-visits",
					observation.precheck[1] - observation.precheck[0],
				);
				this.ownerOperation(
					"static-cell-memo:facts",
					Math.max(0, observation.memo.facts),
				);
				this.ownerOperation(
					"static-cell-memo:prechecks",
					Math.max(0, observation.memo.prechecks),
				);
				this.ownerOperation(
					"static-cell-memo:property-groups",
					Math.max(0, observation.memo.properties),
				);
			}
		}
		if (this.#ownerOperationsOnly) return;
		const session = this.#session;
		const seq = this.#querySeq++;
		const sessionOrdinal = session?.ordinal ?? null;
		if (session !== undefined) {
			if (observation.result === "memo-hit") session.memoHit++;
			else if (observation.answer.startsWith("denied-")) session.denied++;
			else session.shared++;
			if (
				observation.proof[1] !== observation.proof[0] ||
				observation.precheck[1] !== observation.precheck[0]
			)
				this.#serial(session, "budget-charge");
		}
		this.#budget(
			"proof",
			observation.proof,
			observation.answer === "denied-proof-budget",
			sessionOrdinal,
			seq,
		);
		this.#budget(
			"precheck",
			observation.precheck,
			observation.precheckRefused,
			sessionOrdinal,
			seq,
		);
		if (observation.precheckRefused) this.#budgets.precheck.refusals++;
		if (observation.proof[0] >= CORE_STATIC_CELL_BUDGET) this.#budgets.proof.refusals++;
		this.#events.push({
			kind: "query",
			session: sessionOrdinal,
			seq,
			depth,
			phase: this.#phaseName(),
			pass: this.#pass,
			op: observation.op,
			key: observation.key,
			requested: observation.requested ?? null,
			result: observation.result,
			answer: observation.answer,
			writers: observation.writers,
			writerOrdinals: observation.writers.map((writer) => this.#ordinal(writer)),
			readers: observation.readers.length,
			readerIds: observation.readers,
			readerOrdinals: observation.readers.map((reader) => this.#ordinal(reader)),
			analyzed: observation.analyzed,
			revision: observation.revision,
			dataVersion: observation.dataVersion,
			visits: { proof: observation.proof, precheck: observation.precheck },
			memo: observation.memo,
			ns,
		});
	}

	/** Ends a refresh begun with `enterShared` that rescanned or cleared the index. */
	refresh(startedAt: number, observation: CoreStaticCellRefreshObservation): void {
		const ns = this.#leaveShared(startedAt);
		this.ownerOperation("static-cell-refresh");
		this.ownerOperation(
			"static-cell-memo-cleared",
			observation.cleared.facts +
				observation.cleared.prechecks +
				observation.cleared.properties,
		);
		if (this.#ownerOperationsOnly) return;
		this.#events.push({
			kind: "refresh",
			session: this.#session?.ordinal ?? null,
			phase: this.#phaseName(),
			pass: this.#pass,
			dirty: observation.dirty,
			dataChanged: observation.dataChanged,
			cleared: observation.cleared,
			rescanned: observation.rescanned,
			ns,
		});
	}

	/** The NDJSON lines of the finished trace, without separators. */
	lines(): Array<string> {
		const header = {
			kind: "header",
			schema: 1,
			host: this.host,
			functions: this.#functions,
			phases: CORE_PRIMARY_PHASES,
			clock: this.clock,
		};
		const loop = {
			kind: "loop",
			beforeNs: this.#loopStartedAt - this.#optimizerStartedAt,
			primaryNs: this.#loopEndedAt - this.#loopStartedAt,
			afterNs: this.#optimizerEndedAt - this.#loopEndedAt,
		};
		const budget = (state: BudgetState) => ({
			visits: state.visits,
			limit: CORE_STATIC_CELL_BUDGET,
			firstBind: state.firstBind,
			firstDenial: state.firstDenial,
			refusals: state.refusals,
		});
		const summary = {
			kind: "summary",
			sessions: this.#sessions.length,
			primaryNs: loop.primaryNs,
			queries: this.#querySeq,
			// Every store lookup during the loop; each costs one check with the trace off.
			functionLookups: this.#lookups,
			budgets: {
				proof: budget(this.#budgets.proof),
				precheck: budget(this.#budgets.precheck),
			},
			localAnalysisLimitHits: this.#localLimitHits,
		};
		const lines = [JSON.stringify(header), JSON.stringify(loop)];
		for (const event of this.#events) {
			const record = event as { kind: string; ordinal?: number; name?: string | null };
			if (record.kind === "session") record.name = this.#names[record.ordinal!] ?? null;
			lines.push(JSON.stringify(event));
		}
		lines.push(JSON.stringify(summary));
		return lines;
	}

	#budget(
		name: "proof" | "precheck",
		visits: readonly [number, number],
		refused: boolean,
		session: number | null,
		seq: number,
	): void {
		const state = this.#budgets[name];
		state.visits = visits[1];
		const bound =
			visits[0] <= CORE_STATIC_CELL_BUDGET && visits[1] > CORE_STATIC_CELL_BUDGET;
		if (bound && state.firstBind === null) {
			state.firstBind = { session, seq };
			this.#events.push({
				kind: "budget",
				budget: name,
				event: "first-bind",
				session,
				seq,
			});
		}
		if ((bound || refused) && state.firstDenial === null) {
			state.firstDenial = { session, seq };
			this.#events.push({
				kind: "budget",
				budget: name,
				event: "first-denial",
				session,
				seq,
			});
		}
	}

	#probed<Result>(run: () => Result): Result {
		this.#probing++;
		try {
			return run();
		} finally {
			this.#probing--;
			// The probe interns descriptions for its own proofs; they are not a session's appends.
			this.#descriptions = this.#program?.staticDescriptionCount ?? this.#descriptions;
		}
	}

	#write(session: PrimarySession, tag: string, reason: CorePrimarySerialReason): void {
		session.sharedWrites.set(tag, (session.sharedWrites.get(tag) ?? 0) + 1);
		this.#serial(session, reason);
	}

	#serial(session: PrimarySession, reason: CorePrimarySerialReason): void {
		if (session.serial.has(reason)) return;
		const event = {
			phase: this.#phaseName(),
			pass: this.#pass,
			atNs: this.#now() - session.startedAt,
		};
		session.serial.set(reason, event);
		session.first ??= { reason, ...event };
	}

	#observeDescriptions(): void {
		const session = this.#session;
		const count = this.#program?.staticDescriptionCount ?? 0;
		if (count <= this.#descriptions) return;
		this.#descriptions = count;
		if (session !== undefined && !this.#program?.primaryWritesStaged)
			this.#write(session, "append:static-descriptions", "shared-append");
	}

	#phaseName(): string | null {
		return this.#phase < 0 ? null : CORE_PRIMARY_PHASES[this.#phase]!;
	}

	#ordinal(functionId: CoreFunctionId): number | null {
		const ordinal = functionId < this.#ordinals.length ? this.#ordinals[functionId]! : -1;
		return ordinal < 0 ? null : ordinal;
	}

	#growReadMarks(capacity: number): void {
		const size = Math.max(capacity, this.#readStamp.length * 2);
		const stamp = new Int32Array(size).fill(-1);
		stamp.set(this.#readStamp);
		const index = new Int32Array(size);
		index.set(this.#readIndex);
		this.#readStamp = stamp;
		this.#readIndex = index;
	}
}

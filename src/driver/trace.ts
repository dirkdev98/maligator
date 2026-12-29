import { ProgramWork } from "../compiler/program-work.ts";
import type { Store } from "../store/store.ts";
import type { BatchInput } from "./family-batch.ts";
import { FrontendTrace } from "./frontend-trace.ts";
import type { BatchIdentity, FamilyReply, JobReply } from "./protocol.ts";

/**
 * The build trace: what ran, what was skipped and how long the user waited. Times
 * are milliseconds since the process time origin, so they include Node startup and
 * module loading before the build function runs; worker timestamps are converted to
 * the same clock.
 */

/**
 * One coordinator stage. Stages can nest, so summing a field over all spans counts
 * nested work twice. CPU is a delta over the stage; memory is sampled at its end, and
 * `maxRssBytes` is the process high-water mark so far, so a stage that raised it set
 * the peak. Sampling costs a few microseconds per stage.
 */
export interface StageSpan {
	readonly name: string;
	readonly startMs: number;
	readonly endMs: number;
	/** Process CPU of every thread, helpers included. */
	readonly cpuUs?: number;
	/** CPU of the coordinator thread alone. */
	readonly threadCpuUs?: number;
	readonly rssBytes?: number;
	readonly maxRssBytes?: number;
	/** The coordinator isolate's managed heap in use. */
	readonly heapUsedBytes?: number;
	/** Memory held outside the coordinator's managed heap, array buffers included. */
	readonly externalBytes?: number;
}

interface StageStart {
	readonly ms: number;
	readonly cpu: NodeJS.CpuUsage;
	readonly thread: NodeJS.CpuUsage;
}

export interface ToolLaunch {
	readonly purpose: string;
	readonly argv: ReadonlyArray<string>;
	readonly startMs: number;
	readonly durationMs: number;
	readonly status: number | null;
}

export interface FamilyTrace {
	readonly id: string;
	readonly kind: "native" | "portable";
	readonly symbol: string;
	/** `emitted` in this build, or reused from the previous product or a store record. */
	readonly action: "emitted" | "reused-product" | "reused-record";
	/** Thread that lowered and encoded the family; 0 is the coordinator thread. */
	readonly worker?: number;
	readonly object: string;
	/** Store segment holding the object, and where inside it. */
	readonly segment: string;
	readonly offset: number;
	readonly objectSize: number;
	/** Native families only. */
	readonly text?: string;
	readonly textSize?: number;
}

export interface WorkerLaunch {
	readonly index: number;
	readonly threadId: number;
	readonly startMs: number;
	/** When the worker finished loading the compiler and reported ready. */
	readyMs: number | undefined;
	/** A watch session's worker that an earlier build already started. */
	readonly reused: boolean;
	endedMs?: number;
}

/**
 * One job from the moment its inputs were ready until the coordinator accepted its
 * reply. `readyMs → dispatchedMs` is queue wait, `startedMs → finishedMs` the work
 * on its participant, and the rest is transport and reply handling.
 */
export interface JobSpan {
	readonly job: number;
	readonly type: string;
	readonly module: string;
	readonly evalPolicy?: "compile-check" | true;
	readonly generation: number;
	/** The job whose reply made this one ready; following parents gives the dependency chain. */
	readonly parent: number | undefined;
	readonly costUs: number;
	readonly readyMs: number;
	readonly participant: number | undefined;
	readonly threadId: number | undefined;
	readonly dispatchedMs: number | undefined;
	readonly startedMs: number | undefined;
	readonly finishedMs: number | undefined;
	readonly receivedMs: number | undefined;
	readonly cpuUs: number | undefined;
	readonly analyzeMs: number | undefined;
	readonly emitMs: number | undefined;
	/** Exact structured-clone sizes, measured only with transport tracing. */
	readonly requestBytes: number | undefined;
	readonly replyBytes: number | undefined;
	/**
	 * A `v8.serialize` and `deserialize` round trip of request and reply, measured only
	 * with transport tracing: the clone work both ends of `postMessage` pay.
	 */
	readonly codecMs: number | undefined;
	/** Coordinator time to post the request, which includes serializing it. */
	readonly postMs: number | undefined;
}

export interface FamilyBatchSpan extends BatchIdentity {
	readonly stage: BatchInput["kind"];
	readonly owner: number;
	readonly participant: number;
	readonly module: string;
	readonly costUs: number;
	readonly operations: number;
	readonly declarations: ReadonlyArray<string>;
	readonly inputBytes: number;
	readonly sentMs: number;
	readonly postMs: number;
	codecMs: number;
	startedMs?: number;
	finishedMs?: number;
	cpuUs?: number;
	families?: number;
	outputBytes?: number;
	outcome?: "returned" | "local" | "lost";
}

interface ParticipantFamilies {
	local: number;
	remote: number;
	waitedMs: number;
}

/**
 * Work counters of one build. An edit is judged by them separately: `sourceChecks`
 * inputs read and `changedFiles` that differed; `bodyOpens` modules parsed,
 * `bodyLoads` declarations lowered and `lowerings` families lowered; `solverVisits`
 * fact evaluations and `constantsIndexed` definitions an edit gave the solver to find the
 * constants it reaches; `emissions` families lowered to machine code,
 * `portableEmissions` families encoded as portable records, and `objectsChanged`
 * against the previous product; `cachedObjectReads` stored objects read back to
 * assemble link inputs;
 * `bytesHashed` by the coordinator; `damagedRecords` records that failed their
 * digest and were recomputed, `staleLocalRecords` identities recorded in another boot
 * session and so not trusted; `moduleRecordReads` counts the module records among
 * `recordReads`, `headBytesWritten` the product's record among the record bytes and
 * `graphBytesWritten` a stored graph and `mentionBytesWritten` its mentions among the blob
 * bytes. Dependency traversal (`moduleVisits`, `modulesReopened`,
 * `familyVisits` for families whose inputs are resolved, `importChecks` for imported names
 * looked up to link a module, `constantChecks` for constants compared with their previous
 * definition or reads, `nameChecks` for names of an edited module whose declarations are
 * compared with the previous ones, `answerChecks` for the questions of other modules about
 * the names that differ, `readerChecks` for modules and families found through an
 * answer that changed, and `linkOrderSteps` taken to order the modules for linking),
 * dependency structure the build constructs rather than reuses from the previous
 * head (`nodesCreated` build nodes, `importEdgesCopied` from the head into them,
 * `linkOrderEntries` written to a new link order, `indexRebuilds` of a graph-wide
 * index or walks over a whole one, `indexUpdates` of one list of a persisted index and `reachabilitySteps`,
 * the import edges followed to find which modules static imports reach),
 * work on the committed graph (`changedModuleVisits` for modules found by edited path and
 * `graphChangeVisits` for entries compared to the stored graph), what selects the runtime
 * installers (`installerSummaryVisits` for module summaries counted and `reachVisits` for
 * modules read to follow the global object through the program),
 * integrity verification (`linkInputsVerified`, `productBytesHashed`, and
 * `inputsRechecked` right before publication), what the build trusted from unchanged
 * file identities instead of hashing (`linkInputsTrusted`,
 * `productBytesTrusted`, `sourceChecksTrusted`), the runtime pack's files hashed
 * (`packFilesVerified`, `packBytesVerified`) or trusted (`packFilesTrusted`) before
 * the build uses the pack, and what `ld` reads (`linkInputs`) stay
 * separate. A portable image is written from the module buckets (`imageWrites`), an
 * executable through `ld` (`linkJobs`) or, in a watch build, by patching
 * the previous executable (`patchJobs`, `patchBytesWritten`); `cloneFallbacks` counts
 * patches that had to copy the previous executable because the file system cannot
 * clone it. `workersLost` counts helpers that exited during the build, including
 * those that reached their memory limit, and `jobsRetried` the jobs lost with them
 * that ran again. `rejectedOutputs` counts the families a job emitted from other inputs
 * than the build found for them, which it emits again, and `rejectedMessages` messages
 * the host's transport refused to admit to a helper, such as one over the native queue
 * limits. `jobsTakenBack` counts jobs that left a helper's queue for a participant
 * without work, and `jobsTakenOver` the jobs that were to go on with a module one
 * participant had open and that another one started from the source instead.
 * `temporariesReclaimed` counts files that killed writers left in the store.
 * Discovery is judged by `discoveryPasses` walks of the graph from the entry,
 * `moduleCompiles` modules opened from their source and `modulesCompiledAgain` those among
 * them that the same build had opened before, such as for another role, `graphSeals` graphs
 * settled from the links of their modules, `recordsKeyedAgain` modules whose record was
 * made for another placement than the graph asks for, `mentionReads` reads of what the
 * modules of the previous head mention, `resolutionRequests` specifiers that
 * modules asked a file for and `resolutionLookups` those that no module of the same
 * directory had asked for before, and `unreachedUnits` declarations that
 * placements left out because no code of the program mentions them. `importLookups` counts
 * import edges looked up by specifier and `exportLookups` export lists read by whatever
 * derives a fact from the graph, so repeated walks of it show.
 */
export const COUNTERS = [
	"sourceChecks",
	"sourceChecksTrusted",
	"sourceBytesRead",
	"changedFiles",
	"bodyOpens",
	"parses",
	"bodyLoads",
	"lowerings",
	"solverVisits",
	"constantsIndexed",
	"emissions",
	"portableEmissions",
	"objectsChanged",
	"workerLaunches",
	"workersLost",
	"jobs",
	"jobsRetried",
	"rejectedReplies",
	"rejectedOutputs",
	"rejectedMessages",
	"jobsTakenBack",
	"jobsTakenOver",
	"familyBatchesOffered",
	"familyBatchesTaken",
	"familyBatchesTakenBack",
	"familyBytesSent",
	"familyBytesReturned",
	"discoveryPasses",
	"moduleCompiles",
	"modulesCompiledAgain",
	"graphSeals",
	"recordsKeyedAgain",
	"mentionReads",
	"resolutionRequests",
	"resolutionLookups",
	"unreachedUnits",
	"importLookups",
	"exportLookups",
	"moduleVisits",
	"modulesReopened",
	"familyVisits",
	"familyKeys",
	"importChecks",
	"constantChecks",
	"nameChecks",
	"answerChecks",
	"readerChecks",
	"linkOrderSteps",
	"nodesCreated",
	"importEdgesCopied",
	"linkOrderEntries",
	"indexRebuilds",
	"indexUpdates",
	"changedModuleVisits",
	"graphChangeVisits",
	"installerSummaryVisits",
	"reachabilitySteps",
	"reachVisits",
	"programSolves",
	"recordReads",
	"moduleRecordReads",
	"recordBytesRead",
	"damagedRecords",
	"staleLocalRecords",
	"recordWrites",
	"headBytesWritten",
	"graphBytesWritten",
	"mentionBytesWritten",
	"segmentReads",
	"segmentBytesRead",
	"segmentWrites",
	"blobReads",
	"blobWrites",
	"cachedObjectReads",
	"cachedObjectBytesRead",
	"bucketsAssembled",
	"bucketsReused",
	"linkInputsVerified",
	"linkInputBytesVerified",
	"linkInputsTrusted",
	"linkInputBytesTrusted",
	"packFilesVerified",
	"packBytesVerified",
	"packFilesTrusted",
	"linkJobs",
	"imageWrites",
	"patchJobs",
	"patchBytesWritten",
	"cloneFallbacks",
	"linkInputs",
	"linkInputBytes",
	"toolLaunches",
	"outputBytes",
	"productBytesHashed",
	"productBytesTrusted",
	"inputsRechecked",
	"inputBytesRechecked",
	"publishWaits",
	"bytesHashed",
	"temporariesReclaimed",
	"moduleRecordMemoryHits",
] as const;

export type Counter = (typeof COUNTERS)[number];

export interface CpuSample {
	readonly userUs: number;
	readonly systemUs: number;
}

export class Trace {
	readonly stages: Array<StageSpan> = [];
	readonly marks: Record<string, number> = {};
	/** Process CPU (every thread) at each mark, so CPU through records excludes linking. */
	readonly cpu: Record<string, CpuSample> = {};
	/** CPU of the coordinator thread alone at each mark. */
	readonly coordinatorCpu: Record<string, CpuSample> = {};
	readonly launches: Array<ToolLaunch> = [];
	readonly families: Array<FamilyTrace> = [];
	readonly workers: Array<WorkerLaunch> = [];
	readonly jobs: Array<JobSpan> = [];
	readonly familyBatches: Array<FamilyBatchSpan> = [];
	readonly #activeFamilyBatches = new Map<string, FamilyBatchSpan>();
	readonly #familyParticipants = new Map<number, ParticipantFamilies>();
	readonly counters: Record<Counter, number> = Object.fromEntries(
		COUNTERS.map((name) => [name, 0]),
	) as Record<Counter, number>;
	readonly details: Record<string, unknown> = {};
	declare readonly frontend?: FrontendTrace;
	/** What the program level does of work that an index could share, in a frontend trace. */
	declare readonly programWork?: ProgramWork;
	declare recordsWork?: {
		readonly counters: Record<Counter, number>;
		readonly jobs: number;
		readonly coordinatorJobCpuUs: number;
		readonly helperJobCpuUs: number;
		readonly storeCounters: Store["counters"];
		readonly resolutionWork: Readonly<Record<string, number>>;
	};

	constructor(frontend = false) {
		if (frontend) {
			this.frontend = new FrontendTrace();
			this.programWork = new ProgramWork();
			this.details.programWork = this.programWork.counts;
		}
	}

	now(): number {
		return performance.now();
	}

	mark(name: string): void {
		this.marks[name] = this.now();
		const { user, system } = process.cpuUsage();
		this.cpu[name] = { userUs: user, systemUs: system };
		const thread = process.threadCpuUsage();
		this.coordinatorCpu[name] = { userUs: thread.user, systemUs: thread.system };
	}

	markRecords(store: Store, resolutionWork: Readonly<Record<string, number>>): void {
		this.mark("records");
		this.markFamilyScheduling();
		if (!this.frontend) return;
		let coordinatorJobCpuUs = 0;
		let helperJobCpuUs = 0;
		for (const job of this.jobs) {
			if (job.participant === 0) coordinatorJobCpuUs += job.cpuUs ?? 0;
			else helperJobCpuUs += job.cpuUs ?? 0;
		}
		const counters = { ...this.counters };
		this.applyStoreCounters(store, counters);
		this.recordsWork = {
			counters,
			jobs: this.jobs.length,
			coordinatorJobCpuUs,
			helperJobCpuUs,
			storeCounters: { ...store.counters },
			resolutionWork: { ...resolutionWork },
		};
	}

	startFamilyBatch(
		identity: BatchIdentity,
		owner: number,
		participant: number,
		module: string,
		input: BatchInput,
		costUs: number,
		postMs: number,
	): void {
		const span: FamilyBatchSpan = {
			...identity,
			stage: input.kind,
			owner,
			participant,
			module,
			costUs,
			postMs,
			operations: input.operations,
			declarations: [
				...new Set(
					input.kind === "compile"
						? input.tasks.map(({ interface: { declaration } }) => declaration)
						: input.families.map(({ source: { name } }) => name),
				),
			],
			inputBytes: input.bytes,
			codecMs: input.codecMs,
			sentMs: this.now(),
		};
		this.familyBatches.push(span);
		this.#activeFamilyBatches.set(`${identity.job}/${identity.batch}`, span);
	}

	finishFamilyBatch(identity: BatchIdentity, reply: FamilyReply | undefined): void {
		const key = `${identity.job}/${identity.batch}`;
		const span = this.#activeFamilyBatches.get(key);
		if (span === undefined) return;
		this.#activeFamilyBatches.delete(key);
		span.outcome =
			reply === undefined ? "lost" : reply.output === undefined ? "local" : "returned";
		if (reply === undefined) return;
		span.startedMs = reply.startedAt - performance.timeOrigin;
		span.finishedMs = reply.finishedAt - performance.timeOrigin;
		span.cpuUs = reply.cpuUs;
		span.codecMs += reply.codecMs;
		span.families = reply.families;
		span.outputBytes = reply.output?.bytes;
		if (span.stage === "compile")
			this.#participantFamilies(span.participant).remote += reply.families;
	}

	noteFamilyOwner(
		participant: number,
		lowerings: number,
		owner: JobReply["familyOwner"],
		borrowsEmission: boolean,
	): void {
		const row = this.#participantFamilies(participant);
		row.local += Math.max(
			0,
			lowerings - (borrowsEmission ? 0 : (owner?.remoteFamilies ?? 0)),
		);
		row.waitedMs += owner?.waitedMs ?? 0;
	}

	#participantFamilies(participant: number): ParticipantFamilies {
		let row = this.#familyParticipants.get(participant);
		if (row === undefined) {
			row = { local: 0, remote: 0, waitedMs: 0 };
			this.#familyParticipants.set(participant, row);
		}
		return row;
	}

	markFamilyScheduling(): void {
		const starts = this.jobs.map(({ readyMs }) => readyMs);
		const start = starts.reduce((first, ms) => Math.min(first, ms), this.now());
		const end = this.now();
		const available = new Map([[0, end - start]]);
		for (const { index, readyMs, endedMs } of this.workers)
			if (readyMs !== undefined)
				available.set(index, Math.max(0, (endedMs ?? end) - Math.max(start, readyMs)));
		const busy = new Map<number, number>();
		for (const { participant, startedMs, finishedMs } of [
			...this.jobs,
			...this.familyBatches,
		]) {
			if (
				participant === undefined ||
				startedMs === undefined ||
				finishedMs === undefined
			)
				continue;
			busy.set(participant, (busy.get(participant) ?? 0) + finishedMs - startedMs);
		}
		this.details.familyScheduling = {
			batches: this.familyBatches,
			participants: [...available].map(([participant, ms]) => ({
				participant,
				...this.#participantFamilies(participant),
				idleMs: Math.max(0, ms - (busy.get(participant) ?? 0)),
			})),
		};
	}

	/** Adds store I/O to driver counters once, at the boundary observing it. */
	applyStoreCounters(store: Store, counters: Record<Counter, number>): void {
		const stats = store.counters;
		counters.recordReads = stats.recordReads;
		counters.recordBytesRead = stats.recordBytesRead;
		counters.damagedRecords = stats.damagedRecords;
		counters.recordWrites = stats.recordWrites;
		counters.staleLocalRecords = stats.staleLocalRecords;
		counters.temporariesReclaimed = stats.temporariesReclaimed;
		counters.blobReads = stats.blobReads;
		counters.blobWrites = stats.blobWrites;
		counters.outputBytes +=
			stats.blobBytesWritten + stats.segmentBytesWritten + stats.recordBytesWritten;
		counters.segmentWrites += stats.segmentWrites;
		// Validation hashing covers observed inputs, verified store reads and the product.
		counters.bytesHashed =
			counters.sourceBytesRead +
			counters.inputBytesRechecked +
			stats.recordBytesRead +
			stats.segmentBytesRead +
			stats.blobBytesRead +
			counters.productBytesHashed;
	}

	count(name: Counter, amount = 1): void {
		this.counters[name] += amount;
	}

	stage<T>(name: string, run: () => T): T {
		const start = this.#stageStart();
		try {
			return run();
		} finally {
			this.stages.push(this.#stageSpan(name, start));
		}
	}

	async stageAsync<T>(name: string, run: () => Promise<T>): Promise<T> {
		const start = this.#stageStart();
		try {
			return await run();
		} finally {
			this.stages.push(this.#stageSpan(name, start));
		}
	}

	#stageStart(): StageStart {
		return {
			ms: this.now(),
			cpu: process.cpuUsage(),
			thread: process.threadCpuUsage(),
		};
	}

	#stageSpan(name: string, start: StageStart): StageSpan {
		const endMs = this.now();
		const cpu = process.cpuUsage(start.cpu);
		const thread = process.threadCpuUsage();
		const memory = process.memoryUsage();
		return {
			name,
			startMs: start.ms,
			endMs,
			cpuUs: cpu.user + cpu.system,
			threadCpuUs:
				thread.user - start.thread.user + (thread.system - start.thread.system),
			rssBytes: memory.rss,
			// `maxRSS` is in kilobytes on every platform.
			maxRssBytes: process.resourceUsage().maxRSS * 1024,
			heapUsedBytes: memory.heapUsed,
			externalBytes: memory.external,
		};
	}
}

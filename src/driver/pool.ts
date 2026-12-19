import { randomBytes } from "node:crypto";
import { getCompileCacheDir } from "node:module";
import { availableParallelism } from "node:os";
import { deserialize, serialize } from "node:v8";
import { Worker } from "node:worker_threads";
import { CompileError } from "../compiler/diagnostics.ts";
import type { JobHandler } from "./job.ts";
import type {
	JobIdentity,
	JobReply,
	JobRequest,
	ReadyMessage,
	ReplyEnvelope,
	RequestEnvelope,
	WorkerTotals,
} from "./protocol.ts";
import type { JobSpan, Trace, WorkerLaunch } from "./trace.ts";

/**
 * How a build spreads compile jobs. `helpers` worker threads run next to the
 * coordinator; `coordinatorCompiles` lets the coordinator run unowned jobs itself
 * whenever it would otherwise wait, and must be set when there are no helpers.
 * `on-demand` starts helpers only once the queued work outweighs their startup, so a
 * small or skewed program never pays for them.
 */
export interface SchedulePolicy {
	readonly helpers: number;
	readonly coordinatorCompiles: boolean;
	readonly spawn: "eager" | "on-demand";
}

export interface SchedulerOptions {
	readonly storeRoot: string;
	readonly policy: SchedulePolicy;
	/** Seed for test-only perturbation of job order and completion timing. */
	readonly perturb?: number;
	/** Test-only fault injected into every helper. */
	readonly fault?: "duplicate-late-reply";
	/** Measures exact structured-clone sizes of every message; costs CPU, so off in timed runs. */
	readonly measureTransport?: boolean;
}

/** The policy `--workers auto` selects: up to four slots, coordinator included. */
export function automaticPolicy(): SchedulePolicy {
	return {
		helpers: Math.max(0, Math.min(3, availableParallelism() - 1)),
		coordinatorCompiles: true,
		spawn: "on-demand",
	};
}

export interface JobPlacement {
	/** Participant that must run the job because it holds the module resident. */
	readonly owner?: number;
	/** Estimated cost in microseconds, for ordering and for deciding to start helpers. */
	readonly costUs: number;
	/** Job whose reply made this one ready, for the dependency chain in the trace. */
	readonly parent?: number;
}

export interface JobResult {
	readonly reply: JobReply & { readonly ok: true };
	/** Participant that ran the job and now owns the module: 0 is the coordinator. */
	readonly participant: number;
}

interface PendingJob {
	readonly identity: JobIdentity;
	readonly request: JobRequest;
	readonly placement: JobPlacement;
	readonly span: MutableSpan;
	readonly resolve: (result: JobResult) => void;
	readonly reject: (error: unknown) => void;
	participant?: number;
}

type MutableSpan = { -readonly [K in keyof JobSpan]: JobSpan[K] };

interface Helper {
	readonly index: number;
	readonly worker: Worker;
	readonly launch: WorkerLaunch;
	ready: boolean;
	inFlight: number;
	readonly pinned: Array<PendingJob>;
	totals: WorkerTotals | undefined;
	closed: (() => void) | undefined;
}

/** Jobs a helper may hold at once: one running and one queued, so it never idles on a round trip. */
const HELPER_DEPTH = 2;
/** Measured time from spawning a helper to its first job, used to decide whether one pays off. */
const HELPER_STARTUP_US = 30_000;

/**
 * Runs jobs on participants: the coordinator (participant 0) and helper threads.
 * A module belongs to the participant that ran its compile job, and every later job
 * for it goes back there, because the owner keeps its lowered families resident
 * until the build releases them. Unowned jobs go longest first to the first free
 * participant, the coordinator before the helpers. Replies are accepted through a
 * ledger keyed by job identity.
 */
export class Scheduler {
	readonly session = randomBytes(8).toString("hex");
	readonly #options: SchedulerOptions;
	readonly #helpers: Array<Helper> = [];
	readonly #queue: Array<PendingJob> = [];
	readonly #coordinatorNext: Array<PendingJob> = [];
	readonly #outstanding = new Map<number, PendingJob>();
	readonly #owned = new Map<number, Array<{ moduleId: string; digest: string }>>();
	#handler: JobHandler | undefined;
	#coordinatorScheduled = false;
	#coordinatorRunning = false;
	#trace: Trace | undefined;
	#generation = 0;
	#nextJob = 0;
	#random: () => number;

	constructor(options: SchedulerOptions) {
		this.#options = options;
		let state = (options.perturb ?? 0) >>> 0 || 0x9e3779b9;
		this.#random = () => {
			state = (Math.imul(state ^ (state >>> 15), 0x2c1b3c6d) + 0x297a2d39) >>> 0;
			return state / 4294967296;
		};
	}

	get generation(): number {
		return this.#generation;
	}

	/** Starts a build generation; replies from earlier generations are rejected from now on. */
	begin(trace: Trace): void {
		this.#generation++;
		this.#trace = trace;
		for (const helper of this.#helpers) {
			if (!helper.ready) continue;
			trace.workers.push({ ...helper.launch, reused: true });
		}
	}

	nextJob(): number {
		return ++this.#nextJob;
	}

	run(request: JobRequest, placement: JobPlacement): Promise<JobResult> {
		const trace = this.#requireTrace();
		const identity: JobIdentity = {
			session: this.session,
			generation: this.#generation,
			job: request.job,
			attempt: 1,
		};
		return new Promise<JobResult>((resolve, reject) => {
			const job: PendingJob = {
				identity,
				request,
				placement,
				resolve,
				reject,
				span: {
					job: request.job,
					type: request.type,
					module: request.type === "release" ? "" : request.moduleId,
					generation: this.#generation,
					parent: placement.parent,
					costUs: placement.costUs,
					readyMs: trace.now(),
					participant: undefined,
					threadId: undefined,
					dispatchedMs: undefined,
					startedMs: undefined,
					finishedMs: undefined,
					receivedMs: undefined,
					cpuUs: undefined,
					analyzeMs: undefined,
					emitMs: undefined,
					requestBytes: undefined,
					replyBytes: undefined,
					codecMs: undefined,
					postMs: undefined,
				},
			};
			this.#outstanding.set(request.job, job);
			trace.count("jobs");
			if (placement.owner === undefined) this.#queue.push(job);
			else if (placement.owner === 0) this.#coordinatorNext.push(job);
			else this.#helpers[placement.owner - 1]!.pinned.push(job);
			this.#pump();
		});
	}

	/** Releases every module compiled in this generation from its owner's residency. */
	async releaseAll(): Promise<void> {
		const releases = [...this.#owned].map(([participant, modules]) =>
			this.run(
				{ type: "release", job: this.nextJob(), modules },
				{ owner: participant, costUs: 0 },
			),
		);
		this.#owned.clear();
		await Promise.all(releases);
	}

	async close(): Promise<void> {
		await Promise.all(
			this.#helpers.map(
				(helper) =>
					new Promise<void>((resolve) => {
						if (!helper.ready) {
							resolve();
							return;
						}
						helper.closed = resolve;
						helper.worker.postMessage({ close: true });
					}),
			),
		);
		const trace = this.#trace;
		if (trace) {
			trace.details.workerTotals = this.#helpers.map((helper) => helper.totals);
		}
		await Promise.all(this.#helpers.map((helper) => helper.worker.terminate()));
	}

	#requireTrace(): Trace {
		if (!this.#trace) throw new Error("scheduler used before begin()");
		return this.#trace;
	}

	#pump(): void {
		const policy = this.#options.policy;
		// Helpers start with the first job, so a build that needs no work launches none.
		if (policy.spawn === "eager") this.#spawnUpTo(policy.helpers);
		else this.#spawnOnDemand();
		const coordinatorFree = !this.#coordinatorScheduled && !this.#coordinatorRunning;
		// The coordinator's isolate is the warmest and its jobs skip the round trip, so
		// when it is free it takes the next unowned job before the helpers do. Modules an
		// import chain reveals one at a time then stay on it, instead of each link paying
		// for a message and a cold helper isolate.
		if (policy.coordinatorCompiles && coordinatorFree) {
			const job = this.#takeUnowned();
			if (job) this.#coordinatorNext.push(job);
		}
		// Breadth first: every idle helper starts a job before any helper queues a second,
		// and a queued second job must not take work that a helper still starting up, or
		// the coordinator on its next turn, would run sooner.
		let claimed = policy.coordinatorCompiles ? 1 : 0;
		for (const helper of this.#helpers) if (!helper.ready) claimed++;
		for (let depth = 1; depth <= HELPER_DEPTH; depth++) {
			for (const helper of this.#helpers) {
				if (!helper.ready || helper.inFlight >= depth) continue;
				const job =
					helper.pinned.shift() ??
					(depth === 1 || this.#queue.length > claimed ? this.#takeUnowned() : undefined);
				if (job) this.#post(helper, job);
			}
		}
		const coordinatorHasWork =
			this.#coordinatorNext.length > 0 ||
			(this.#queue.length > 0 && policy.coordinatorCompiles);
		if (coordinatorHasWork && coordinatorFree) {
			this.#coordinatorScheduled = true;
			// One job per turn, so replies from helpers are handled between inline jobs.
			setImmediate(() => {
				this.#coordinatorScheduled = false;
				const job =
					this.#coordinatorNext.shift() ??
					(policy.coordinatorCompiles ? this.#takeUnowned() : undefined);
				if (!job) {
					this.#pump();
					return;
				}
				this.#coordinatorRunning = true;
				void this.#runInline(job)
					.catch((error: unknown) => {
						this.#outstanding.delete(job.identity.job);
						job.reject(error);
					})
					.finally(() => {
						this.#coordinatorRunning = false;
						this.#pump();
					});
			});
		}
	}

	#takeUnowned(): PendingJob | undefined {
		if (this.#queue.length === 0) return undefined;
		let index = 0;
		if (this.#options.perturb !== undefined) {
			index = Math.floor(this.#random() * this.#queue.length);
		} else {
			// Longest first keeps a large module from starting last and stretching the build.
			for (let candidate = 1; candidate < this.#queue.length; candidate++) {
				if (
					this.#queue[candidate]!.placement.costUs > this.#queue[index]!.placement.costUs
				)
					index = candidate;
			}
		}
		return this.#queue.splice(index, 1)[0];
	}

	#spawnOnDemand(): void {
		const policy = this.#options.policy;
		if (this.#helpers.length >= policy.helpers) return;
		let total = 0;
		let largest = 0;
		for (const job of this.#queue) {
			total += job.placement.costUs;
			largest = Math.max(largest, job.placement.costUs);
		}
		// Helpers pay off only when the work they could take, beyond the one job that
		// bounds the build anyway, outweighs starting them.
		const shareable = total - largest;
		if (shareable < 2 * HELPER_STARTUP_US) return;
		const wanted = Math.min(
			policy.helpers,
			Math.floor(shareable / (2 * HELPER_STARTUP_US)),
		);
		this.#spawnUpTo(wanted);
	}

	#spawnUpTo(count: number): void {
		while (this.#helpers.length < count) this.#spawn();
	}

	#spawn(): void {
		const trace = this.#requireTrace();
		const index = this.#helpers.length + 1;
		const startMs = trace.now();
		const cacheDirectory = getCompileCacheDir();
		const worker = new Worker(new URL("./worker.ts", import.meta.url), {
			workerData: { storeRoot: this.#options.storeRoot, fault: this.#options.fault },
			// A worker is a fresh isolate that parses and compiles the whole compiler again.
			// Node enables the bytecode cache for a worker only from its environment at
			// startup, which also covers the worker's own entry module.
			env: cacheDirectory
				? { ...process.env, NODE_COMPILE_CACHE: cacheDirectory }
				: process.env,
		});
		const launch: WorkerLaunch = {
			index,
			threadId: worker.threadId,
			startMs,
			readyMs: undefined,
			reused: false,
		};
		trace.workers.push(launch);
		trace.count("workerLaunches");
		const helper: Helper = {
			index,
			worker,
			launch,
			ready: false,
			inFlight: 0,
			pinned: [],
			totals: undefined,
			closed: undefined,
		};
		this.#helpers.push(helper);
		worker.on("message", (message: ReplyEnvelope | ReadyMessage | WorkerTotals) => {
			if ("ready" in message) {
				helper.ready = true;
				launch.readyMs = toTraceMs(message.at);
				this.#pump();
			} else if ("totals" in message) {
				helper.totals = message;
				helper.closed?.();
			} else {
				this.#receive(helper, message);
			}
		});
		const fail = (error: Error) => {
			for (const job of [...this.#outstanding.values()]) {
				if (job.participant !== index && job.placement.owner !== index) continue;
				this.#outstanding.delete(job.identity.job);
				job.reject(error);
			}
		};
		worker.on("error", fail);
		worker.on("exit", (code) => {
			helper.ready = false;
			helper.closed?.();
			fail(new Error(`worker ${index} exited with ${code}`));
		});
	}

	#post(helper: Helper, job: PendingJob): void {
		const trace = this.#requireTrace();
		job.participant = helper.index;
		helper.inFlight++;
		const envelope: RequestEnvelope = {
			identity: job.identity,
			request: job.request,
			postedAt: performance.timeOrigin + performance.now(),
			...(this.#options.perturb === undefined
				? {}
				: { delayMs: Math.floor(this.#random() * 3) }),
		};
		if (this.#options.measureTransport) {
			const { bytes, ms } = codec(envelope);
			job.span.requestBytes = bytes;
			job.span.codecMs = ms;
		}
		const posting = trace.now();
		helper.worker.postMessage(envelope);
		job.span.dispatchedMs = posting;
		job.span.postMs = trace.now() - posting;
		job.span.participant = helper.index;
		job.span.threadId = helper.worker.threadId;
	}

	#receive(helper: Helper, envelope: ReplyEnvelope): void {
		const trace = this.#requireTrace();
		const job = this.#outstanding.get(envelope.identity.job);
		const reason = rejection(
			this.session,
			this.#generation,
			job,
			envelope.identity,
			helper.index,
		);
		if (reason) {
			trace.count("rejectedReplies");
			const rejected = (trace.details.rejectedReplies ??= []) as Array<unknown>;
			rejected.push({ ...envelope.identity, from: helper.index, reason });
			return;
		}
		helper.inFlight--;
		if (this.#options.measureTransport) {
			const { bytes, ms } = codec(envelope);
			job!.span.replyBytes = bytes;
			job!.span.codecMs = (job!.span.codecMs ?? 0) + ms;
		}
		this.#settle(job!, envelope, helper.index);
		this.#pump();
	}

	async #runInline(job: PendingJob): Promise<void> {
		const trace = this.#requireTrace();
		if (!this.#handler) {
			const { JobHandler } = await import("./job.ts");
			this.#handler = new JobHandler(this.#options.storeRoot, 0);
		}
		job.participant = 0;
		job.span.participant = 0;
		job.span.threadId = 0;
		job.span.dispatchedMs = trace.now();
		if (this.#options.perturb !== undefined) {
			const pause = new Int32Array(new SharedArrayBuffer(4));
			Atomics.wait(pause, 0, 0, Math.floor(this.#random() * 3));
		}
		const startedAt = performance.timeOrigin + performance.now();
		const cpu = process.threadCpuUsage();
		let reply: JobReply;
		try {
			reply = this.#handler.handle(job.request);
		} finally {
			// Free before the reply settles: the build reacts to it in a microtask and may
			// queue the next link of a chain, which should stay on this warm isolate.
			this.#coordinatorRunning = false;
		}
		const used = process.threadCpuUsage(cpu);
		this.#settle(
			job,
			{
				identity: job.identity,
				reply,
				startedAt,
				finishedAt: performance.timeOrigin + performance.now(),
				cpuUs: used.user + used.system,
			},
			0,
		);
	}

	#settle(job: PendingJob, envelope: ReplyEnvelope, participant: number): void {
		const trace = this.#requireTrace();
		this.#outstanding.delete(job.identity.job);
		const { reply } = envelope;
		const span = job.span;
		span.startedMs = toTraceMs(envelope.startedAt);
		span.finishedMs = toTraceMs(envelope.finishedAt);
		span.receivedMs = trace.now();
		span.cpuUs = envelope.cpuUs;
		if (reply.ok) {
			span.analyzeMs = reply.stats.analyzeMs;
			span.emitMs = reply.stats.emitMs;
		}
		trace.jobs.push(span);
		if (!reply.ok) {
			job.reject(
				reply.diagnostics
					? new CompileError(reply.diagnostics)
					: new Error(
							`job ${job.identity.job} for ${span.module} failed on participant ${participant}:\n${reply.error}`,
						),
			);
			return;
		}
		trace.count("bodyOpens", reply.stats.bodyOpens);
		trace.count("parses", reply.stats.parses);
		trace.count("bodyLoads", reply.stats.bodyLoads);
		trace.count("lowerings", reply.stats.lowerings);
		trace.count("emissions", reply.stats.emissions);
		trace.count("segmentWrites", reply.stats.segmentWrites);
		trace.count("outputBytes", reply.stats.bytesWritten);
		if (job.request.type === "compile") {
			const owned = this.#owned.get(participant) ?? [];
			owned.push({ moduleId: job.request.moduleId, digest: job.request.digest });
			this.#owned.set(participant, owned);
		}
		job.resolve({ reply, participant });
	}
}

function rejection(
	session: string,
	generation: number,
	job: PendingJob | undefined,
	identity: JobIdentity,
	from: number,
): string | undefined {
	if (identity.session !== session) return "foreign session";
	if (identity.generation !== generation) return "stale generation";
	if (!job) return "no outstanding job";
	if (identity.attempt !== job.identity.attempt) return "superseded attempt";
	if (job.participant !== from) return "not the assigned participant";
	return undefined;
}

function codec(message: unknown): { bytes: number; ms: number } {
	const started = performance.now();
	const bytes = serialize(message);
	deserialize(bytes);
	return { bytes: bytes.length, ms: performance.now() - started };
}

/** Converts an epoch timestamp from any thread to the trace's clock. */
function toTraceMs(epochMs: number): number {
	return epochMs - performance.timeOrigin;
}

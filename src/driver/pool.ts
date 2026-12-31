import { randomBytes } from "node:crypto";
import { availableParallelism, totalmem } from "node:os";
import { setImmediate as nextTurn, setTimeout as delay } from "node:timers/promises";
import { helperHost } from "#driver/helper-host";
import { CompileError } from "../compiler/diagnostics.ts";
import { EntryContradiction } from "../compiler/entries.ts";
import { VerificationError } from "../compiler/verify-ssa.ts";
import { DiskFullError } from "../disk-full.ts";
import type { StagedSegments } from "../store/store.ts";
import type { FamilyBatchClient } from "./family-batch.ts";
import type { FrontendTrace } from "./frontend-trace.ts";
import { describeError } from "./helper-host.ts";
import type { HelperInbound, HelperOutbound, HelperThread } from "./helper-host.ts";
import type { JobHandler } from "./job.ts";
import {
	claimJob,
	FAMILY_CANCEL,
	FAMILY_CANCELLED,
	FAMILY_IDLE,
	FAMILY_SLOTS,
	FIRST_FAMILY_SLOT,
} from "./protocol.ts";
import type {
	FamilyAssignment,
	FamilyOffer,
	FamilyReply,
	InitMessage,
	JobClaim,
	JobIdentity,
	JobReply,
	JobRequest,
	ModuleHandle,
	OutputFault,
	ReleaseMessage,
	ReplyEnvelope,
	RequestEnvelope,
	SavedVersion,
	WorkerTotals,
} from "./protocol.ts";
import type { JobSpan, Trace, WorkerLaunch } from "./trace.ts";

/**
 * How a build spreads compile jobs. `helpers` worker threads run next to the
 * coordinator; `coordinatorCompiles` lets the coordinator run unowned jobs itself
 * whenever it would otherwise wait, and must be set when there are no helpers.
 * `on-demand` starts helpers only once the queued work outweighs their startup, so a
 * small or skewed program never pays for them. `memoryMb` is the build's memory
 * budget in MiB, `defaultMemoryBudgetMb()` when absent; see `helperHeapLimitMb`.
 * `linkerThreads` bounds the linker, which otherwise takes every core.
 */
export interface SchedulePolicy {
	readonly helpers: number;
	readonly coordinatorCompiles: boolean;
	readonly spawn: "eager" | "on-demand";
	readonly memoryMb?: number;
	readonly linkerThreads?: number;
}

/**
 * Half the memory this process may use: the machine's, or its control group's limit
 * when that is lower. The other half stays with the linker, the system and whatever
 * else the developer runs.
 */
function defaultMemoryBudgetMb(): number {
	const constrained = process.constrainedMemory();
	const usable = constrained > 0 && constrained < totalmem() ? constrained : totalmem();
	return Math.floor(usable / 2 / 2 ** 20);
}

/**
 * The JavaScript heap limit of every helper: an equal share of the budget, with one
 * share left to the coordinator, whose heap Node fixes at startup. A helper that
 * reaches it ends with `ERR_WORKER_OUT_OF_MEMORY` and is lost like any other, so its
 * jobs are retried once elsewhere. Without it each thread may grow until the threads
 * together exceed the machine, and the system kills the whole process instead. Each
 * host counts different memory against the limit; `HelperHost.memory` records in the
 * trace what its limit leaves out.
 *
 * A Node thread's limit is not a hard bound. Buffers outside the JavaScript heap are not
 * counted. Node 26 lets a thread at its limit allocate 16 MB more while it stops it,
 * so one allocation larger than that, such as a big `Map` rehash, aborts the whole
 * process. A loop of `new Array(n).fill(x)` allocates in the old generation, outruns
 * the stop and grows without bound; `terminate()` does not end it either. Only
 * helpers in their own processes would make the bound hard.
 */
export function helperHeapLimitMb(policy: SchedulePolicy): number {
	const budget = policy.memoryMb ?? defaultMemoryBudgetMb();
	return Math.max(1, Math.floor(budget / (policy.helpers + 1)));
}

interface SchedulerOptions {
	readonly storeRoot: string;
	readonly staged?: StagedSegments;
	readonly policy: SchedulePolicy;
	/** Seed for test-only perturbation of job order and completion timing. */
	readonly perturb?: number;
	/**
	 * Test-only fault: `duplicate-late-reply` goes to every helper; `kill-worker` and
	 * `exhaust-worker-memory` only to the first one started, so the build has somewhere
	 * left to retry what it loses. `refuse-job` has the port of the first helper refuse the
	 * second job posted to it, as the port of a thread that just exited does.
	 * `stall-worker` has the second helper wait before each of its jobs. The entry
	 * module's job goes to the first, so the second is handed a queue before it has answered
	 * once, and the first runs out of work while jobs still wait there. `stop-in-dispatch`
	 * stops the whole process with SIGSTOP once a helper has a job whose work a later build
	 * can use, which one that only opens a module doesn't leave, so a test can cancel the
	 * build while helpers hold work.
	 */
	readonly fault?: SchedulerFault;
	/** Test-only, on every participant; see `OUTPUT_FAULTS`. */
	readonly outputFault?: OutputFault;
	/**
	 * Measures exact structured-clone sizes of every message; costs CPU, so off in
	 * timed runs. Only a host with `HelperHost.measure` can.
	 */
	readonly measureTransport?: boolean;
	/** Instead of the host's, so that a test can lend families on one that doesn't by itself. */
	readonly familyBatchUs?: number;
}

/**
 * The policy of a build that may keep `cores` busy: helpers up to the host's
 * `automaticHelpers`, with one core left to the coordinator, and then the linker.
 */
export function automaticPolicy(
	cores = availableParallelism(),
	memoryMb = defaultMemoryBudgetMb(),
): SchedulePolicy {
	return {
		helpers: Math.min(helperHost.automaticHelpers, cores - 1),
		coordinatorCompiles: true,
		spawn: "on-demand",
		memoryMb,
		linkerThreads: cores,
	};
}

/**
 * Divides one command's cores and memory over `builds` that wait for a compile: how many
 * run at the same time, and the policy of each. Two cores let one build compile while
 * another links.
 */
export function sharedPolicy(builds: number, cores = availableParallelism()) {
	const concurrent = Math.max(1, Math.min(builds, Math.floor(cores / 2)));
	return {
		concurrent,
		schedule: automaticPolicy(
			Math.floor(cores / concurrent),
			Math.floor(defaultMemoryBudgetMb() / concurrent),
		),
	};
}

export const SCHEDULER_FAULTS = [
	"duplicate-late-reply",
	"kill-worker",
	"exhaust-worker-memory",
	"refuse-job",
	"stall-worker",
	"stop-in-dispatch",
] as const;
export type SchedulerFault = (typeof SCHEDULER_FAULTS)[number];

export interface JobPlacement {
	/** Participant that must run the job because it holds the module resident. */
	readonly owner?: number;
	/**
	 * Participant that has the module of the job open and goes on with it. Any other one
	 * starts from the source again, at `elsewhereUs`, so it takes the job only when it has
	 * no work and finishes before the opener would start.
	 */
	readonly opener?: { readonly participant: number; readonly elsewhereUs: number };
	/** Estimated cost in microseconds, for ordering and for deciding to start helpers. */
	readonly costUs: number;
	/** The cost of the job that will go on with the module that this one parks. */
	readonly laterUs?: number;
	/** Job whose reply made this one ready, for the dependency chain in the trace. */
	readonly parent?: number;
	/** 2 for the retry of a lost job, so a reply of the lost attempt is superseded. */
	readonly attempt?: number;
}

/**
 * A job that will not be answered: the helper that ran it, was to run it or held its
 * module resident is gone, or no participant is left that may run it. Nothing of the
 * lost attempt has been adopted.
 */
export class LostJob extends Error {
	constructor(message: string) {
		super(message);
		this.name = "LostJob";
	}
}

export interface JobResult {
	readonly reply: JobReply & { readonly ok: true };
	/** Participant that ran the job and now owns the module: 0 is the coordinator. */
	readonly participant: number;
}

interface PendingJob {
	readonly identity: JobIdentity;
	readonly request: JobRequest;
	placement: JobPlacement;
	readonly span: MutableSpan;
	readonly resolve: (result: JobResult) => void;
	readonly reject: (error: unknown) => void;
	participant?: number;
	lastFamilyOffer?: number;
}

interface PostedJob {
	readonly job: PendingJob;
	/** Its claim, unless it stays with this helper. */
	readonly claim: JobClaim | undefined;
}

type MutableSpan = { -readonly [K in keyof JobSpan]: JobSpan[K] };

interface RunningBatch {
	readonly identity: FamilyAssignment["familyBatch"];
	readonly claim: Int32Array;
	readonly slot: number;
	readonly owner: number;
	readonly module: string;
	executor?: number;
}

interface Helper {
	readonly index: number;
	readonly thread: HelperThread;
	readonly launch: WorkerLaunch;
	ready: boolean;
	family?: RunningBatch;
	exited: boolean;
	/** The jobs posted and not yet answered, oldest (running) first. */
	readonly inFlight: Array<PostedJob>;
	/** The token of the job that waits in each cell, or 0; see `JobClaim`. */
	readonly claims: Int32Array;
	readonly pace: Pace;
	/** When the first job in `inFlight` started, as far as the coordinator can tell. */
	runningSince: number;
	readonly pinned: Array<PendingJob>;
	/** The jobs that wait to go on with a module this helper has open; see `JobPlacement.opener`. */
	readonly waiting: Array<PendingJob>;
	totals: WorkerTotals | undefined;
	closed: (() => void) | undefined;
	/** Why the thread failed, such as reaching its memory limit, before it exited. */
	failure: string | undefined;
}

/**
 * Observed busy time per estimated microsecond of one participant, weighted by cost
 * and halving the weight of older jobs with every new one. The cost model describes
 * a warmed-up compiler on an idle core, but a fresh isolate runs its first jobs
 * several times slower while its JIT catches up, and every participant slows down
 * when all cores are busy. Queue depths and the coordinator's inline limit are
 * judged in real time through it: judged in estimated time, a cold helper is handed
 * a queue it finishes long after everyone else.
 */
class Pace {
	#busyUs = 0;
	#costUs = 0;

	observe(busyUs: number, costUs: number): void {
		this.#busyUs = this.#busyUs / 2 + busyUs;
		this.#costUs = this.#costUs / 2 + Math.max(1, costUs);
	}

	get value(): number | undefined {
		return this.#costUs > 0 ? this.#busyUs / this.#costUs : undefined;
	}
}

/**
 * The longest real time the coordinator runs inline while some helper has less
 * queued. The coordinator answers helpers and discovers modules only between jobs,
 * so a long inline job leaves every helper that runs dry meanwhile without work; on
 * large builds that idled helpers for most of the build while the coordinator
 * compiled.
 */
const INLINE_LIMIT_US = 8_000;
/**
 * Real time of work a helper keeps posted, so that it does not run dry while the
 * coordinator is inside an inline job or handling other replies.
 */
const HELPER_QUEUE_US = 2 * INLINE_LIMIT_US;
/** Jobs posted to one helper at most, so that a small set of claim cells serves them. */
const HELPER_MAX_DEPTH = 6;
/**
 * The delays that a perturbed job may start with; the seed picks one. One that is shorter
 * than the gap between two sibling modules never reorders them, and that gap grows with
 * how slow the host is, so a test that tries several seeds also tries longer delays.
 */
const PERTURB_DELAYS_MS = [25, 50, 100, 200];
/**
 * How long the `stall-worker` fault holds each job of the second helper: long enough for
 * the first, in a fresh isolate on a busy machine, to finish a full queue of jobs that
 * only open a module.
 */
const STALL_MS = 500;

/**
 * Runs jobs on participants: the coordinator (participant 0) and helper threads.
 * A module belongs to the participant that ran its compile job, and every later job
 * for it goes back there, because the owner keeps its lowered families resident
 * until the build releases them. Unowned jobs go longest first to helpers; the
 * coordinator, when free, takes the oldest one it can finish before any helper runs
 * out of posted work. A participant left without work takes back a job that still
 * waits in a helper's queue. Replies are accepted through a ledger keyed by job identity.
 * A running owner can lend ready family misses to idle hands.
 * The broker validates an offer and its reply against that same attempt. Only
 * the owner joins products and can keep a complete module for another build.
 */
export class Scheduler {
	readonly session = randomBytes(8).toString("hex");
	readonly #options: SchedulerOptions;
	readonly #helpers: Array<Helper> = [];
	readonly #familySlots = new Int32Array(
		new SharedArrayBuffer(
			(FIRST_FAMILY_SLOT + FAMILY_SLOTS) * Int32Array.BYTES_PER_ELEMENT,
		),
	);
	#inlineFamily: RunningBatch | undefined;
	#inlineFamilyRun: Promise<void> | undefined;
	#familyOwner: FamilyBatchClient | undefined;
	readonly #queue: Array<PendingJob> = [];
	readonly #coordinatorNext: Array<PendingJob> = [];
	/** Like `Helper.waiting`, for the modules that the coordinator has open. */
	readonly #coordinatorWaiting: Array<PendingJob> = [];
	readonly #outstanding = new Map<number, PendingJob>();
	readonly #owned = new Map<number, Map<string, ModuleHandle>>();
	#profiledOwners?: Map<number, Map<string, number>>;
	#residentSourceCodeUnits = 0;
	#handler: JobHandler | undefined;
	#savedBytes = 0;
	readonly #coordinatorPace = new Pace();
	#coordinatorScheduled = false;
	#coordinatorRunning = false;
	#pumpWaits = false;
	#closing = false;
	#trace: Trace | undefined;
	#saveTraces?: Map<number, WeakRef<FrontendTrace>>;
	#generation = 0;
	#workStarted = false;
	#nextJob = 0;
	#lastClaimToken = 0;
	/** Helpers started by this scheduler, replacements included. */
	#spawned = 0;
	#stoppedInDispatch = false;
	/** Jobs posted to the first helper, which the `refuse-job` fault counts. */
	#postedToFirst = 0;
	#random: () => number;

	readonly #heapLimitMb: number;
	readonly #familyBatchUs: number;

	constructor(options: SchedulerOptions) {
		this.#options = options;
		this.#heapLimitMb = helperHeapLimitMb(options.policy);
		this.#familyBatchUs = options.familyBatchUs ?? helperHost.familyBatchUs;
		const unsupported = unsupportedOnHost(options);
		if (unsupported !== undefined) throw new Error(unsupported);
		let state = (options.perturb ?? 0) >>> 0 || 0x9e3779b9;
		this.#random = () => {
			state = (Math.imul(state ^ (state >>> 15), 0x2c1b3c6d) + 0x297a2d39) >>> 0;
			return state / 4294967296;
		};
	}

	/** Either no delay or one long enough to let a sibling job finish first. */
	#perturbDelayMs(): number {
		const choice = (this.#options.perturb! >>> 3) % PERTURB_DELAYS_MS.length;
		return this.#random() < 0.5 ? 0 : PERTURB_DELAYS_MS[choice]!;
	}

	get generation(): number {
		return this.#generation;
	}

	get policy(): SchedulePolicy {
		return this.#options.policy;
	}

	/** Starts a build generation; replies from earlier generations are rejected from now on. */
	begin(trace: Trace): void {
		this.#generation++;
		Atomics.store(this.#familySlots, FAMILY_IDLE, 0);
		this.#workStarted = false;
		this.#trace = trace;
		const saves = this.#saveTraces;
		if (saves !== undefined) {
			for (const [generation, reference] of saves)
				if (reference.deref() === undefined) saves.delete(generation);
		}
		// Saving can cross build boundaries. A session must not retain traces that nobody reads.
		if (trace.frontend !== undefined)
			(this.#saveTraces ??= new Map()).set(this.#generation, new WeakRef(trace.frontend));
		// `--workers auto` resolves its helper limit from the host and the machine.
		const { helpers, coordinatorCompiles, spawn } = this.#options.policy;
		trace.details.schedule = { helpers, coordinatorCompiles, spawn };
		if (helperHost.heapLimit) trace.details.helperHeapLimitMb = this.#heapLimitMb;
		trace.details.helperMemory = helperHost.memory(this.#heapLimitMb);
		for (const helper of this.#helpers) {
			if (!helper.ready) continue;
			trace.workers.push({ ...helper.launch, reused: true });
		}
	}

	nextJob(): number {
		return ++this.#nextJob;
	}

	/** A token for one post: never 0, which marks a free cell, and small enough for a cell. */
	#claimToken(): number {
		this.#lastClaimToken = (this.#lastClaimToken % 0x7fff_ffff) + 1;
		return this.#lastClaimToken;
	}

	run(request: JobRequest, placement: JobPlacement): Promise<JobResult> {
		const trace = this.#requireTrace();
		if (!this.#workStarted) {
			this.#workStarted = true;
			// With the first job certain, start eager helpers and replace losses from
			// earlier generations once, without starting threads for a link-only build.
			for (const [position, helper] of this.#helpers.entries())
				if (helper.exited) this.#spawn(position + 1);
			const { policy } = this.#options;
			if (policy.spawn === "eager") this.#spawnUpTo(policy.helpers);
		}
		const identity: JobIdentity = {
			session: this.session,
			generation: this.#generation,
			job: request.job,
			attempt: placement.attempt ?? 1,
		};
		const owner =
			placement.owner === undefined || placement.owner === 0
				? undefined
				: this.#helpers[placement.owner - 1]!;
		if (owner?.exited)
			return Promise.reject(
				new LostJob(
					`job ${request.job} for ${request.moduleId} was lost: its module was resident on worker ${owner.index}, which exited`,
				),
			);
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
					module: request.moduleId,
					...(request.output.evalPolicy === undefined
						? {}
						: { evalPolicy: request.output.evalPolicy }),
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
			if (owner) owner.pinned.push(job);
			else if (placement.owner === 0) this.#coordinatorNext.push(job);
			else if (placement.opener === undefined) this.#queue.push(job);
			else {
				const waiting = this.#waitingFor(placement.opener.participant);
				// Its opener is gone, and the module it had open with it.
				if (waiting === undefined) this.#queue.push(startAnew(job));
				else waiting.push(job);
			}
			// Only unowned work can be spread, so an owner starts on its own at once.
			if (placement.owner === undefined) this.#pumpLater();
			else this.#pump();
		});
	}

	/**
	 * Spreads the queue once the code that asks for work has asked for all of it. The
	 * build finds a module's imports one by one, and posting each as it comes would hand
	 * them out in source order instead of longest first.
	 */
	#pumpLater(): void {
		if (this.#pumpWaits) return;
		this.#pumpWaits = true;
		queueMicrotask(() => {
			if (this.#pumpWaits) this.#pump();
		});
	}

	/**
	 * Drops a module from its owner's residency once the build needs nothing more of
	 * it there. A helper handles messages in order, so jobs posted before the release
	 * still find the module.
	 */
	release(participant: number, module: ModuleHandle): void {
		const owned = this.#owned.get(participant);
		const key = moduleKey(module);
		if (!owned?.delete(key)) return;
		const profiled = this.#profiledOwners?.get(participant);
		if (profiled) {
			this.#residentSourceCodeUnits -= profiled.get(key) ?? 0;
			profiled.delete(key);
		}
		this.#sendRelease(participant, { release: [module] });
	}

	/** Releases all modules the scheduler still owns. */
	releaseAll(): void {
		for (const [participant, owned] of this.#owned) {
			if (owned.size > 0)
				this.#sendRelease(participant, { release: [...owned.values()] });
		}
		this.#owned.clear();
		this.#profiledOwners?.clear();
		this.#residentSourceCodeUnits = 0;
	}

	/**
	 * Has the helpers store the versions of modules that jobs left for that. They do it while
	 * the coordinator links. Its own versions wait for `saveBesides` or `saveOwn`.
	 */
	saveOnHelpers(): void {
		for (const helper of this.#helpers)
			if (accepting(helper)) this.#post(helper, { save: true });
	}

	/** Stores the coordinator's own versions while it waits, such as for the linker or an edit. */
	saveBesides(): void {
		this.#handler?.startSaving((saved) => this.#saved(saved));
	}

	/** Stores what the coordinator still has at once, as there is no later turn to do it in. */
	saveOwn(): void {
		const handler = this.#handler;
		if (handler === undefined) return;
		handler.stopSaving();
		for (let saved = handler.saveNext(); saved; saved = handler.saveNext())
			this.#saved(saved);
	}

	/** How much was stored for later builds since the last call. */
	takeSavedBytes(): number {
		const bytes = this.#savedBytes;
		this.#savedBytes = 0;
		return bytes;
	}

	#saved(saved: SavedVersion): void {
		this.#savedBytes += saved.bytes ?? 0;
		if (saved.traceGeneration !== undefined)
			this.#saveTraces?.get(saved.traceGeneration)?.deref()?.saved(saved);
	}

	/**
	 * Ends the helpers. With `processEnds`, idle ones stay behind for the exit of the process,
	 * which takes them at once, where joining one first frees its whole heap piece by piece.
	 */
	async close(processEnds = false): Promise<void> {
		this.#closing = true;
		this.cancelFamilies();
		this.#handler?.close();
		await Promise.all(
			this.#helpers.map(
				(helper) =>
					new Promise<void>((resolve) => {
						if (!helper.ready || helper.exited) {
							resolve();
							return;
						}
						helper.closed = resolve;
						if (this.#post(helper, { close: true }) !== undefined) resolve();
					}),
			),
		);
		const trace = this.#trace;
		if (trace) {
			if (trace.marks.records === undefined) trace.markFamilyScheduling();
			trace.details.workerTotals = this.#helpers.map((helper) => helper.totals);
		}
		// Joins every thread that doesn't stay, also ones that failed to start or were lost.
		await Promise.all([
			...this.#helpers.map((helper) => {
				// Its totals are the last thing a helper sends, so nothing runs there any more.
				if (!processEnds || helper.totals === undefined) return helper.thread.terminate();
				helper.thread.leave();
				return undefined;
			}),
			this.#inlineFamilyRun,
		]);
	}

	#requireTrace(): Trace {
		if (!this.#trace) throw new Error("scheduler used before begin()");
		return this.#trace;
	}

	#sendRelease(participant: number, message: ReleaseMessage): void {
		if (participant === 0) {
			this.#handler?.release(message.release);
			return;
		}
		const helper = this.#helpers[participant - 1]!;
		if (helper.exited || this.#post(helper, message) === undefined) return;
		// Its residency can no longer be managed, so the helper is lost like a failed
		// one: its jobs fail now and are retried once elsewhere.
		this.#failed(helper, "a release was not admitted");
		void helper.thread.terminate();
	}

	/**
	 * Admits a message to a helper, or records the host's refusal and returns its
	 * reason. The caller decides what a refusal means for the message it sent.
	 */
	#post(
		helper: Helper,
		message: HelperInbound,
		transfer?: ReadonlyArray<ArrayBuffer>,
	): string | undefined {
		try {
			helper.thread.post(message, transfer);
			return undefined;
		} catch (error) {
			const reason = describeError(error);
			const trace = this.#trace;
			if (trace) {
				trace.count("rejectedMessages");
				const rejected = (trace.details.rejectedMessages ??= []) as Array<unknown>;
				rejected.push({ to: helper.index, message: Object.keys(message)[0], reason });
			}
			return reason;
		}
	}

	/** Whether helpers exist that will take work: then the coordinator keeps its jobs short. */
	#helpersAvailable(): boolean {
		return this.#helpers.some((helper) => !helper.exited);
	}

	#pump(): void {
		this.#pumpWaits = false;
		if (this.#closing) return;
		const policy = this.#options.policy;
		if (policy.spawn === "on-demand") this.#spawnOnDemand();
		// A helper lost during a build is replaced only when the next build begins, so
		// whatever killed it cannot kill replacements in a loop; meanwhile unowned work
		// goes to the helpers left, or to the coordinator when the policy lets it compile.
		if (
			!policy.coordinatorCompiles &&
			this.#helpers.length >= policy.helpers &&
			this.#helpers.every((helper) => helper.exited)
		) {
			for (const job of this.#queue.splice(0)) {
				this.#outstanding.delete(job.identity.job);
				job.reject(
					new LostJob(
						`job ${job.identity.job} for ${job.request.moduleId} cannot run: every worker exited and the coordinator does not compile`,
					),
				);
			}
		}
		const coordinatorFree = !this.#coordinatorScheduled && !this.#coordinatorRunning;
		// Where helpers warm up, the coordinator's isolate is the warmest and its jobs
		// skip the round trip, so when it is free it takes the next unowned job it can
		// afford before the helpers do. Modules an import chain reveals one at a time
		// then stay on it, instead of each link paying for a message and a cold helper
		// isolate. Where helpers run at full speed from their first job, the coordinator
		// takes only what no helper wants; see `#coordinatorTakes`.
		const coordinatorFirst = helperHost.warmupUs > 0;
		if (
			coordinatorFirst &&
			coordinatorFree &&
			this.#coordinatorNext.length === 0 &&
			this.#coordinatorWaiting.length === 0
		) {
			const job = this.#takeForCoordinator();
			if (job) this.#coordinatorNext.push(job);
		}
		// A pinned job can run nowhere else, so holding it back balances nothing; posted
		// at once, its helper keeps working while the coordinator is inside an inline job
		// and cannot answer.
		for (const helper of this.#helpers) {
			if (!accepting(helper) || helper.family !== undefined) continue;
			for (let job = helper.pinned.shift(); job; job = helper.pinned.shift())
				this.#postJob(helper, job);
		}
		// Breadth first: every idle helper starts a job before any helper queues more,
		// and queued work must not take what the coordinator would run on its next turn.
		// A helper that is still starting up takes work like an idle one: its port
		// holds the jobs until the thread has loaded the compiler, so it starts them the
		// moment it is ready, even while the coordinator is inside an inline job and
		// cannot yet see that it is.
		const claimed =
			coordinatorFirst &&
			policy.coordinatorCompiles &&
			this.#hasUnowned(this.#inlineLimit())
				? 1
				: 0;
		for (let round = 0; ; round++) {
			let posted = false;
			const aheadUs =
				coordinatorFree && policy.coordinatorCompiles
					? this.#coordinatorAwayUs()
					: HELPER_QUEUE_US;
			for (const helper of this.#helpers) {
				if (!accepting(helper)) continue;
				const wants = this.#wantsWork(helper, round, aheadUs);
				// One of its own waits behind the job it runs, whatever the estimate of that one:
				// where it is too high, the helper would run dry before it is topped up.
				const job =
					(wants || (helper.family === undefined && helper.inFlight.length === 1)
						? this.#takeWaiting(helper.waiting, "longest")
						: undefined) ??
					(!wants
						? undefined
						: round > 0
							? this.#queue.length <= claimed
								? undefined
								: this.#takeUnowned(Number.POSITIVE_INFINITY, "longest")
							: (this.#takeUnowned(Number.POSITIVE_INFINITY, "longest") ??
								this.#takeBack(0) ??
								this.#takeOver(helper.index)));
				if (!job) continue;
				this.#postJob(helper, job);
				posted = true;
			}
			// Round 0 posts nothing when no helper is idle; the top-up rounds still run,
			// or a queue would refill only once its helper had run dry.
			if (!posted && round > 0) break;
		}
		const coordinatorHasWork =
			this.#coordinatorNext.length > 0 ||
			this.#coordinatorWaiting.length > 0 ||
			(this.#coordinatorTakes() &&
				(this.#queue.length > 0
					? this.#hasUnowned(this.#inlineLimit())
					: this.#longestQueue(INLINE_LIMIT_US) !== undefined ||
						this.#findToTakeOver(0, this.#inlineLimit()) !== undefined));
		if (coordinatorHasWork && coordinatorFree && this.#inlineFamily === undefined) {
			this.#coordinatorScheduled = true;
			// One job per turn, so replies from helpers are handled between inline jobs.
			setImmediate(() => {
				this.#coordinatorScheduled = false;
				if (this.#closing) return;
				// Inside a job it answers nobody, so of its own it leaves the long ones to be taken over.
				const job =
					this.#coordinatorNext.shift() ??
					this.#takeWaiting(this.#coordinatorWaiting, "shortest") ??
					this.#takeForCoordinator();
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
		this.#advertiseFamilyRoom();
	}

	/**
	 * Whether the coordinator may start an unowned job now. Where helpers start warm,
	 * it takes only work beyond the full queues of every helper. An inline job holds
	 * every reply until it ends, which delays the imports those replies reveal, and
	 * each module the coordinator compiles pins its later jobs to the coordinator,
	 * where they hold replies again while helpers that ran dry wait for more work.
	 */
	#coordinatorTakes(): boolean {
		if (!this.#options.policy.coordinatorCompiles) return false;
		if (helperHost.warmupUs > 0 || !this.#helpersAvailable()) return true;
		if (this.#queue.length === 0) return true;
		return this.#helpers.every(
			(helper) => !accepting(helper) || !this.#wantsWork(helper, 1),
		);
	}

	/** An unowned job for the coordinator: any while it works alone, else one it can afford. */
	#takeForCoordinator(): PendingJob | undefined {
		if (!this.#coordinatorTakes()) return undefined;
		if (!this.#helpersAvailable())
			return this.#takeUnowned(Number.POSITIVE_INFINITY, "longest");
		// Nobody is left to give work to, so the coordinator only shortens a queue that
		// outlasts its own turn.
		return this.#queue.length > 0
			? this.#takeUnowned(this.#inlineLimit(), "oldest")
			: (this.#takeBack(INLINE_LIMIT_US) ?? this.#takeOver(0, this.#inlineLimit()));
	}

	/**
	 * The largest estimated job the coordinator may start inline: one it finishes
	 * before any helper runs out of posted work, so none runs dry before the
	 * coordinator can answer it, and at least `INLINE_LIMIT_US` of real time. A
	 * helper that has not answered yet, or not even started, runs or will run its
	 * first job in a fresh isolate, at least as slowly as the coordinator runs.
	 */
	#inlineLimit(): number {
		if (!this.#helpersAvailable()) return Number.POSITIVE_INFINITY;
		let limit = Number.POSITIVE_INFINITY;
		for (const helper of this.#helpers)
			if (accepting(helper)) limit = Math.min(limit, this.#backlogUs(helper));
		return Math.max(INLINE_LIMIT_US, limit) / (this.#coordinatorPace.value ?? 1);
	}

	/** Real time until a helper runs dry, as far as the coordinator can tell. */
	#backlogUs(helper: Helper): number {
		const [running] = helper.inFlight;
		if (running === undefined) return 0;
		const pace = helper.pace.value ?? this.#coordinatorPace.value ?? 1;
		const spent = helper.ready ? (performance.now() - helper.runningSince) * 1000 : 0;
		let queued = 0;
		for (let index = 1; index < helper.inFlight.length; index++)
			queued += helper.inFlight[index]!.job.placement.costUs;
		return Math.max(0, running.job.placement.costUs * pace - spent) + queued * pace;
	}

	/** The helper that would work the longest, if a job waits there which others can run. */
	#longestQueue(aheadUs: number): Helper | undefined {
		let longest: Helper | undefined;
		let longestUs = aheadUs;
		for (const helper of this.#helpers) {
			if (!accepting(helper) || lastWaiting(helper) < 0) continue;
			const backlog = this.#backlogUs(helper);
			if (backlog <= longestUs) continue;
			longest = helper;
			longestUs = backlog;
		}
		return longest;
	}

	/** Takes the last job back from the longest queue, for a participant without work. */
	#takeBack(aheadUs: number): PendingJob | undefined {
		const helper = this.#longestQueue(aheadUs);
		if (helper === undefined) return undefined;
		const index = lastWaiting(helper);
		const { job, claim } = helper.inFlight[index]!;
		if (!claimJob(helper.claims, claim!.cell, claim!.token)) return undefined;
		helper.inFlight.splice(index, 1);
		job.participant = undefined;
		this.#requireTrace().count("jobsTakenBack");
		return job;
	}

	/** The jobs that wait for a module which `participant` has open, while it takes work. */
	#waitingFor(participant: number): Array<PendingJob> | undefined {
		if (participant === 0) return this.#coordinatorWaiting;
		const helper = this.#helpers[participant - 1]!;
		return accepting(helper) ? helper.waiting : undefined;
	}

	/** The next of the jobs that wait for one participant, or a random one when perturbed. */
	#takeWaiting(
		waiting: Array<PendingJob>,
		order: "longest" | "shortest",
	): PendingJob | undefined {
		if (waiting.length === 0) return undefined;
		const index =
			this.#options.perturb === undefined
				? outermost(waiting, order)
				: Math.floor(this.#random() * waiting.length);
		return waiting.splice(index, 1)[0];
	}

	#paceOf(participant: number): number {
		const pace =
			participant === 0 ? undefined : this.#helpers[participant - 1]!.pace.value;
		return pace ?? this.#coordinatorPace.value ?? 1;
	}

	/**
	 * Where a job is that `taker`, which has no work, finishes before the opener of its
	 * module would start it: with whoever has the longest way to go, the last job it would
	 * reach. The taker opens the module again, which `elsewhereUs` includes and which may
	 * not cost more than `limitUs`. It has to gain more than the work a helper keeps posted
	 * takes there: the estimates are no finer than that, and opening a module twice for
	 * less only costs.
	 */
	#findToTakeOver(
		taker: number,
		limitUs: number,
	): { readonly from: number; readonly index: number } | undefined {
		let from = -1;
		let aheadUs = 0;
		for (let participant = 0; participant <= this.#helpers.length; participant++) {
			const waiting = participant === taker ? undefined : this.#waitingFor(participant);
			if (waiting === undefined || waiting.length === 0) continue;
			let queuedUs = 0;
			for (const { placement } of waiting) queuedUs += placement.costUs;
			const us =
				queuedUs * this.#paceOf(participant) +
				(participant === 0 ? 0 : this.#backlogUs(this.#helpers[participant - 1]!));
			if (us <= aheadUs) continue;
			from = participant;
			aheadUs = us;
		}
		if (from < 0) return undefined;
		const waiting = this.#waitingFor(from)!;
		// A helper starts with its longest, the coordinator with its shortest.
		const index = outermost(waiting, from === 0 ? "longest" : "shortest");
		const { costUs, opener } = waiting[index]!.placement;
		const elsewhereUs = opener?.elsewhereUs ?? costUs;
		const pace = this.#paceOf(from);
		return elsewhereUs <= limitUs &&
			elsewhereUs * this.#paceOf(taker) + HELPER_QUEUE_US * pace < aheadUs - costUs * pace
			? { from, index }
			: undefined;
	}

	/** Takes the job of `#findToTakeOver`, whose module its opener then lets go of. */
	#takeOver(taker: number, limitUs = Number.POSITIVE_INFINITY): PendingJob | undefined {
		const found = this.#findToTakeOver(taker, limitUs);
		if (found === undefined) return undefined;
		const [job] = this.#waitingFor(found.from)!.splice(found.index, 1);
		const { moduleId, digest } = job!.request;
		this.release(found.from, { moduleId, digest });
		this.#requireTrace().count("jobsTakenOver");
		return startAnew(job!);
	}

	/** How long the coordinator would be inside the next job it could take. */
	#coordinatorAwayUs(): number {
		const costUs = this.#queue[0]?.placement.costUs ?? 0;
		return Math.max(HELPER_QUEUE_US, costUs * (this.#coordinatorPace.value ?? 1));
	}

	/**
	 * Whether a helper takes another job in this dispatch round: round 0 fills idle
	 * helpers; later rounds top up the ones that would run dry within `aheadUs`. One that
	 * is busy for longer asks again when it ends, so work left unowned until then can
	 * still go to whoever is free first.
	 */
	#wantsWork(helper: Helper, round: number, aheadUs = HELPER_QUEUE_US): boolean {
		if (helper.family !== undefined) return false;
		const depth = helper.inFlight.length;
		if (round === 0) return depth === 0;
		return depth < HELPER_MAX_DEPTH && this.#backlogUs(helper) < aheadUs;
	}

	#hasUnowned(limitUs: number): boolean {
		return this.#queue.some((job) => keepsUs(job.placement) <= limitUs);
	}

	/**
	 * The next unowned job no costlier than `limitUs`, or a random one when perturbed.
	 * Helpers take the longest, so a large module does not start last and stretch the
	 * build. The coordinator, limited to jobs it can afford, takes the oldest: every
	 * compile job reveals imports, and a small module that keeps losing to newer ones
	 * hides whatever lies behind it until the end of the build. The limit holds for the job
	 * that goes on with the module as well, which is its opener's to run: inside that one
	 * the coordinator answers no helper either.
	 */
	#takeUnowned(limitUs: number, order: "longest" | "oldest"): PendingJob | undefined {
		let index = -1;
		if (this.#options.perturb !== undefined) {
			const eligible: Array<number> = [];
			for (let candidate = 0; candidate < this.#queue.length; candidate++) {
				if (keepsUs(this.#queue[candidate]!.placement) <= limitUs)
					eligible.push(candidate);
			}
			if (eligible.length > 0)
				index = eligible[Math.floor(this.#random() * eligible.length)]!;
		} else if (order === "oldest") {
			index = this.#queue.findIndex((job) => keepsUs(job.placement) <= limitUs);
		} else {
			for (let candidate = 0; candidate < this.#queue.length; candidate++) {
				const { placement } = this.#queue[candidate]!;
				if (
					keepsUs(placement) <= limitUs &&
					(index < 0 || placement.costUs > this.#queue[index]!.placement.costUs)
				)
					index = candidate;
			}
		}
		return index < 0 ? undefined : this.#queue.splice(index, 1)[0];
	}

	#spawnOnDemand(): void {
		const policy = this.#options.policy;
		if (this.#helpers.length >= policy.helpers) return;
		let total = 0;
		let largest = 0;
		let splittable = 0;
		for (const { request, placement } of this.#queue) {
			// Whoever opens a module also places it, which no queue shows until the graph is
			// closed, and helpers that start only then come too late.
			const costUs = placement.costUs + (placement.laterUs ?? 0);
			total += costUs;
			largest = Math.max(largest, costUs);
			if (request.type === "compile" && this.#isSplittable(costUs))
				splittable = Math.max(splittable, costUs);
		}
		// Helpers pay off only when the work they could take, beyond the one job that
		// bounds the build anyway, outweighs starting them. Startup is measured real
		// time, and jobs take several times their estimate, most of all in compiled
		// code, so the queue is judged at the coordinator's pace: the real time it would
		// take the coordinator alone. Helpers that warm up start only once the queue
		// also outlasts a warm-up, which they pay in parallel; their number is bounded
		// by `automaticHelpers`, which already prices each helper's warm-up CPU.
		// Before parsing, source cost is the available evidence about the largest
		// job's families. Price half as potentially shareable only above the batching
		// cutoff. The owner later offers just the misses it can actually split.
		const shareableUs =
			Math.max(total - largest, splittable / 2) * (this.#coordinatorPace.value ?? 1);
		if (shareableUs < 2 * (helperHost.startupUs + helperHost.warmupUs)) return;
		const wanted = Math.min(
			policy.helpers,
			Math.floor(shareableUs / (2 * helperHost.startupUs)),
		);
		this.#spawnUpTo(wanted);
	}

	#spawnUpTo(count: number): void {
		while (this.#helpers.length < count) this.#spawn();
	}

	#spawn(index = this.#helpers.length + 1): void {
		const trace = this.#requireTrace();
		const startMs = trace.now();
		// The host reports asynchronously, after `helper` below exists.
		const thread = helperHost.start(this.#heapLimitMb, {
			message: (message) => this.#message(helper, message),
			failed: (cause) => this.#failed(helper, cause),
			exited: (code) => this.#exited(helper, code),
		});
		const launch: WorkerLaunch = {
			index,
			threadId: thread.id,
			startMs,
			readyMs: undefined,
			reused: false,
		};
		trace.workers.push(launch);
		trace.count("workerLaunches");
		const helper: Helper = {
			index,
			thread,
			launch,
			ready: false,
			exited: false,
			inFlight: [],
			claims: new Int32Array(
				new SharedArrayBuffer(HELPER_MAX_DEPTH * Int32Array.BYTES_PER_ELEMENT),
			),
			pace: new Pace(),
			runningSince: 0,
			pinned: [],
			waiting: [],
			totals: undefined,
			closed: undefined,
			failure: undefined,
		};
		this.#helpers[index - 1] = helper;
		const fault = this.#options.fault;
		const init: InitMessage = {
			init: {
				participant: index,
				threadId: thread.id,
				storeRoot: this.#options.storeRoot,
				claims: helper.claims,
				familySlots: this.#familySlots,
				familyBatchUs: this.#familyBatchUs,
				familySliceMs: INLINE_LIMIT_US / 1000,
				...(fault === "duplicate-late-reply" ||
				((fault === "kill-worker" || fault === "exhaust-worker-memory") &&
					this.#spawned === 0)
					? { fault }
					: {}),
				...(this.#options.outputFault === undefined
					? {}
					: { outputFault: this.#options.outputFault }),
			},
		};
		this.#spawned++;
		if (this.#post(helper, init) !== undefined) {
			// A helper that cannot be initialized never becomes ready; ending it reports
			// its exit, which loses it like any other.
			this.#failed(helper, "its init message was not admitted");
			void thread.terminate();
		}
	}

	#message(helper: Helper, message: HelperOutbound): void {
		if ("ready" in message) {
			if (message.participant !== helper.index || message.threadId !== helper.thread.id) {
				this.#failed(
					helper,
					`answered as participant ${message.participant} on thread ${message.threadId}`,
				);
				void helper.thread.terminate();
				return;
			}
			helper.ready = true;
			helper.launch.readyMs = toTraceMs(message.at);
			// Jobs posted while it started up begin now, not when they were posted.
			if (helper.inFlight.length > 0) helper.runningSince = helper.launch.readyMs;
			this.#pump();
		} else if ("totals" in message) {
			helper.totals = message;
			helper.closed?.();
		} else if ("saved" in message) {
			this.#saved(message.saved);
		} else if ("familyOffer" in message) {
			this.#offerFamily(helper.index, message);
		} else if ("familyDone" in message) {
			this.#receiveFamily(helper, message);
		} else {
			this.#receive(helper, message);
		}
	}

	/**
	 * The thread failed, such as reaching its memory limit or failing to start. No job
	 * goes to it any more, and its exit follows.
	 */
	#failed(helper: Helper, cause: string): void {
		helper.ready = false;
		helper.failure ??= cause;
		this.#lose(helper, `failed: ${cause}`);
	}

	#exited(helper: Helper, code: number): void {
		helper.ready = false;
		helper.exited = true;
		helper.launch.endedMs = performance.now();
		helper.closed?.();
		if (this.#closing || !this.#trace) return;
		this.#trace.count("workersLost");
		const launch = this.#trace.workers.findLast(
			({ threadId }) => threadId === helper.thread.id,
		);
		if (launch !== undefined) launch.endedMs = helper.launch.endedMs;
		const lost = (this.#trace.details.lostWorkers ??= []) as Array<unknown>;
		lost.push({
			index: helper.index,
			cause: helper.failure ?? `exited with code ${code}`,
		});
		this.#lose(helper, `exited with code ${code}`);
		// Unowned work no longer has these hands; the coordinator may now run it whole.
		this.#pump();
	}

	/**
	 * Every job posted to the helper, or waiting for a module resident on it, is lost
	 * with it. The build decides whether to retry; the modules it held are gone.
	 */
	#lose(helper: Helper, cause: string): void {
		const index = helper.index;
		const batch = helper.family;
		if (batch !== undefined) {
			helper.family = undefined;
			this.#retireFamily(batch, undefined);
		}
		for (const job of [...this.#outstanding.values()]) {
			if (job.participant !== index && job.placement.owner !== index) continue;
			this.#outstanding.delete(job.identity.job);
			this.#discardFamilyOffers(job);
			job.reject(
				new LostJob(
					`job ${job.identity.job} for ${job.request.moduleId} was lost: worker ${index} ${cause}`,
				),
			);
		}
		helper.pinned.length = 0;
		// What waited for a module it had open starts from the source, with whoever takes it.
		for (const job of helper.waiting.splice(0)) this.#queue.push(startAnew(job));
		helper.inFlight.length = 0;
		this.#advertiseFamilyRoom();
		const profiled = this.#profiledOwners?.get(index);
		if (profiled) {
			for (const codeUnits of profiled.values())
				this.#residentSourceCodeUnits -= codeUnits;
			this.#profiledOwners!.delete(index);
		}
		this.#owned.delete(index);
	}

	#postJob(helper: Helper, job: PendingJob): void {
		const trace = this.#requireTrace();
		job.participant = helper.index;
		if (helper.inFlight.length === 0) helper.runningSince = performance.now();
		// The queue is never deeper than there are cells, so one is free. A job that goes on
		// with a module its helper has open stays: taken back, it would open the module again.
		const claim =
			job.placement.owner === undefined && job.placement.opener === undefined
				? { cell: helper.claims.indexOf(0), token: this.#claimToken() }
				: undefined;
		if (claim !== undefined) Atomics.store(helper.claims, claim.cell, claim.token);
		helper.inFlight.push({ job, claim });
		const envelope: RequestEnvelope = {
			identity: job.identity,
			request: job.request,
			postedAt: performance.timeOrigin + performance.now(),
			...(this.#shareFamilies(job) ? { shareFamilies: true } : {}),
			...(claim === undefined ? {} : { claim }),
			...(this.#options.fault === "stall-worker" && helper.index === 2
				? { delayMs: STALL_MS }
				: this.#options.perturb === undefined
					? {}
					: { delayMs: this.#perturbDelayMs() }),
		};
		if (this.#options.measureTransport) {
			const { bytes, ms } = helperHost.measure!(envelope);
			job.span.requestBytes = bytes;
			job.span.codecMs = ms;
		}
		const posting = trace.now();
		const refused =
			this.#options.fault === "refuse-job" &&
			helper.index === 1 &&
			++this.#postedToFirst === 2
				? "the fault refused it"
				: this.#post(helper, envelope);
		if (refused !== undefined) {
			// A port admits nothing once its thread is gone, which the exit tells only on a
			// later turn, and the host doesn't say whether that or a limit refused the job.
			// So the helper is lost like a failed one: this job and the others it holds fail
			// now and are retried once elsewhere. A retry that is refused as well ends the
			// build with the host's reason.
			this.#failed(helper, `job ${job.identity.job} was not admitted: ${refused}`);
			void helper.thread.terminate();
			return;
		}
		job.span.dispatchedMs = posting;
		job.span.postMs = trace.now() - posting;
		job.span.participant = helper.index;
		job.span.threadId = helper.thread.id;
		const { request } = job;
		if (
			this.#options.fault === "stop-in-dispatch" &&
			!this.#stoppedInDispatch &&
			(request.type !== "compile" || request.graphFacts !== undefined)
		) {
			this.#stoppedInDispatch = true;
			process.kill(process.pid, "SIGSTOP");
		}
	}

	/**
	 * Whether a job has enough work to lend some of its families. Emission lends only what it
	 * has left when another participant runs dry, so it needs no more than fills two batches.
	 */
	#shareFamilies({ request, placement }: PendingJob): boolean {
		if (this.#options.policy.helpers === 0) return false;
		return request.type === "compile"
			? request.graphFacts !== undefined && this.#isSplittable(placement.costUs)
			: request.output.kind === "native" && placement.costUs >= 2 * this.#familyBatchUs;
	}

	/**
	 * Whether a job is long enough to split. One that may lend stops for messages and optimizes
	 * what it lowered in small groups, which costs time even when it finds no idle helper. Only a
	 * module that the end of the build waits for earns that back.
	 */
	#isSplittable(costUs: number): boolean {
		return costUs >= 12 * this.#familyBatchUs;
	}

	#idleForBatch(helper: Helper): boolean {
		return (
			helper.ready &&
			accepting(helper) &&
			helper.family === undefined &&
			helper.inFlight.length === 0 &&
			helper.pinned.length === 0 &&
			helper.waiting.length === 0
		);
	}

	#idleCoordinatorForBatch(): boolean {
		return (
			this.#options.policy.coordinatorCompiles &&
			!this.#coordinatorScheduled &&
			!this.#coordinatorRunning &&
			this.#inlineFamily === undefined &&
			this.#coordinatorNext.length === 0 &&
			this.#coordinatorWaiting.length === 0
		);
	}

	#advertiseFamilyRoom(): void {
		if (this.#options.policy.helpers === 0) return;
		let room = 0;
		if (
			!this.#closing &&
			Atomics.load(this.#familySlots, FAMILY_CANCELLED) < this.#generation &&
			this.#queue.length === 0
		) {
			for (const helper of this.#helpers) if (this.#idleForBatch(helper)) room++;
			if (this.#idleCoordinatorForBatch()) room++;
		}
		Atomics.store(this.#familySlots, FAMILY_IDLE, Math.min(FAMILY_SLOTS, room));
	}

	#offerFamily(owner: number, offer: FamilyOffer): void {
		const { familyOffer: identity, slot, claim, input, costUs } = offer;
		const job = this.#outstanding.get(identity.job);
		const invalid = rejection(this.session, this.#generation, job, identity, owner);
		if (invalid !== undefined) {
			this.#reject(identity, owner, `family offer: ${invalid}`);
			Atomics.compareExchange(this.#familySlots, slot, identity.job, 0);
			return;
		}
		if (identity.batch <= (job!.lastFamilyOffer ?? 0)) return;
		job!.lastFamilyOffer = identity.batch;
		const trace = this.#requireTrace();
		trace.count("familyBatchesOffered");
		if (owner !== 0) trace.count("familyBytesSent", input.bytes);
		// The idle count is a hint, so an offer can arrive after a whole job
		// took that participant. The owner keeps its input and gets a terminal
		// reply even for a refusal. Only the helper and owner race on the claim.
		const assignment: FamilyAssignment = {
			familyBatch: identity,
			claim,
			input,
			...(this.#options.perturb === undefined ? {} : { delayMs: this.#perturbDelayMs() }),
			...(this.#options.fault === "kill-worker" ? { kill: true } : {}),
		};
		const batch: RunningBatch = {
			identity,
			claim,
			slot,
			owner,
			module: job!.request.moduleId,
		};
		if (
			this.#closing ||
			this.#queue.length > 0 ||
			Atomics.load(this.#familySlots, FAMILY_CANCELLED) >= identity.generation ||
			Atomics.load(claim, 0) !== identity.batch
		) {
			this.#retireFamily(batch, undefined);
			return;
		}
		const idle = this.#helpers.filter((helper) => this.#idleForBatch(helper));
		const helper =
			this.#options.perturb === undefined
				? idle[0]
				: idle[Math.floor(this.#random() * idle.length)];
		if (helper === undefined) {
			if (this.#idleCoordinatorForBatch()) {
				// Coordinator batches yield between families just like an inline owner.
				this.#inlineFamily = batch;
				this.#noteFamilyAssignment(batch, assignment, 0, costUs);
				this.#inlineFamilyRun = nextTurn()
					.then(() => this.#runFamilyInline(batch, assignment))
					.catch(() => undefined);
			} else this.#retireFamily(batch, undefined);
		} else {
			const posting = trace.now();
			helper.family = batch;
			if (this.#post(helper, assignment, input.buffers) !== undefined) {
				helper.family = undefined;
				this.#retireFamily(batch, undefined);
			} else {
				this.#noteFamilyAssignment(
					batch,
					assignment,
					helper.index,
					costUs,
					trace.now() - posting,
				);
			}
		}
		this.#advertiseFamilyRoom();
	}

	#noteFamilyAssignment(
		batch: RunningBatch,
		{ input }: FamilyAssignment,
		participant: number,
		costUs: number,
		postMs = 0,
	): void {
		const { identity } = batch;
		const trace = this.#requireTrace();
		batch.executor = participant;
		if (participant !== 0) trace.count("familyBytesSent", input.bytes);
		trace.startFamilyBatch(
			identity,
			batch.owner,
			participant,
			batch.module,
			input,
			costUs,
			postMs,
		);
	}

	async #runFamilyInline(
		batch: RunningBatch,
		assignment: FamilyAssignment,
	): Promise<void> {
		let reply: FamilyReply | undefined;
		try {
			const { runFamilyAssignment } = await import("./family-batch.ts");
			if (assignment.delayMs) await delay(assignment.delayMs);
			reply = await runFamilyAssignment(
				{ ...assignment, delayMs: undefined },
				this.#familySlots,
				() => {},
				INLINE_LIMIT_US / 1000,
			);
		} finally {
			this.#retireFamily(batch, reply);
			this.#inlineFamily = undefined;
			this.#inlineFamilyRun = undefined;
			this.#pump();
		}
	}

	#receiveFamily(helper: Helper, reply: FamilyReply): void {
		const batch = helper.family;
		const identity = reply.familyDone;
		const assigned = batch?.identity;
		if (
			assigned === undefined ||
			identity.session !== assigned.session ||
			identity.generation !== assigned.generation ||
			identity.job !== assigned.job ||
			identity.attempt !== assigned.attempt ||
			identity.batch !== assigned.batch
		) {
			this.#reject(identity, helper.index, "no assigned family batch");
			return;
		}
		helper.family = undefined;
		this.#retireFamily(batch!, reply);
		this.#pump();
	}

	#retireFamily(batch: RunningBatch, reply: FamilyReply | undefined): void {
		const { identity, claim, slot, owner } = batch;
		const release = () =>
			Atomics.compareExchange(this.#familySlots, slot, identity.job, 0);
		if (identity.generation !== this.#generation) {
			release();
			return;
		}
		const trace = this.#requireTrace();
		trace.finishFamilyBatch(identity, reply);
		if (Atomics.load(claim, 0) === 0) trace.count("familyBatchesTaken");
		const bytes = reply?.output?.bytes;
		if (bytes !== undefined && batch.executor !== 0)
			trace.count("familyBytesReturned", bytes);
		const job = this.#outstanding.get(identity.job);
		const usable =
			reply?.output !== undefined &&
			Atomics.load(this.#familySlots, FAMILY_CANCELLED) < identity.generation &&
			Atomics.load(claim, 0) !== FAMILY_CANCEL;
		const current =
			rejection(this.session, this.#generation, job, identity, owner) === undefined;
		const delivered =
			current && this.#answerFamily(owner, usable ? reply : undefined, identity);
		if (delivered) {
			// A full reply still occupies transport storage until its owner reads it.
			if (owner !== 0) trace.count("familyBytesReturned", bytes);
		} else {
			release();
			trace.count("familyBatchesTakenBack");
		}
	}

	#answerFamily(
		owner: number,
		reply: FamilyReply | undefined,
		identity: FamilyReply["familyDone"],
	): boolean {
		const answer = reply ?? {
			familyDone: identity,
			families: 0,
			operations: 0,
			cpuUs: 0,
			codecMs: 0,
			startedAt: 0,
			finishedAt: 0,
		};
		if (owner === 0) {
			const client = this.#familyOwner;
			client?.receive(answer);
			return client !== undefined && reply?.output !== undefined;
		}
		const helper = this.#helpers[owner - 1]!;
		if (this.#post(helper, answer, reply?.output?.buffers) === undefined)
			return reply?.output !== undefined;
		// A refused large reply falls back on the owner. If even the small
		// terminal reply cannot reach it, losing the owner ends its job attempt.
		if (this.#post(helper, { ...answer, output: undefined }) === undefined) {
			this.#failed(helper, "a family batch outcome was not admitted");
			void helper.thread.terminate();
		}
		return false;
	}

	#discardFamilyOffers(job: PendingJob): void {
		const occupied = new Set<number>();
		for (const batch of [
			this.#inlineFamily,
			...this.#helpers.map(({ family }) => family),
		]) {
			if (batch?.identity.job !== job.identity.job) continue;
			this.#cancelFamilyClaim(batch);
			occupied.add(batch.slot);
		}
		// The owner can die between reservation and post. A dispatched batch
		// still owns its reservation until its executor joins or replies.
		for (let slot = FIRST_FAMILY_SLOT; slot < this.#familySlots.length; slot++)
			if (!occupied.has(slot))
				Atomics.compareExchange(this.#familySlots, slot, job.identity.job, 0);
	}

	#cancelFamilyClaim({ claim }: RunningBatch): void {
		Atomics.store(claim, 0, FAMILY_CANCEL);
		Atomics.notify(claim, 0);
	}

	cancelFamilies(): void {
		Atomics.store(this.#familySlots, FAMILY_CANCELLED, this.#generation);
		Atomics.store(this.#familySlots, FAMILY_IDLE, 0);
		for (const batch of [
			this.#inlineFamily,
			...this.#helpers.map(({ family }) => family),
		]) {
			if (batch === undefined) continue;
			this.#cancelFamilyClaim(batch);
			// Wake the owner even when the executor is in one indivisible family.
			this.#answerFamily(batch.owner, undefined, batch.identity);
		}
	}

	#reject(identity: JobIdentity, from: number, reason: string): void {
		const trace = this.#requireTrace();
		trace.count("rejectedReplies");
		const rejected = (trace.details.rejectedReplies ??= []) as Array<unknown>;
		rejected.push({ ...identity, from, reason });
	}

	#receive(helper: Helper, envelope: ReplyEnvelope): void {
		const job = this.#outstanding.get(envelope.identity.job);
		const reason = rejection(
			this.session,
			this.#generation,
			job,
			envelope.identity,
			helper.index,
		);
		if (reason) {
			this.#reject(envelope.identity, helper.index, reason);
			return;
		}
		// A helper answers its jobs in the order they were posted, and starts the next
		// one as it finishes this one.
		helper.inFlight.shift();
		helper.runningSince = toTraceMs(envelope.finishedAt);
		if (this.#options.measureTransport) {
			const { bytes, ms } = helperHost.measure!(envelope);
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
			this.#handler = new JobHandler(
				this.#options.storeRoot,
				0,
				this.#options.outputFault,
				this.#options.staged,
			);
		}
		job.participant = 0;
		this.#advertiseFamilyRoom();
		job.span.participant = 0;
		job.span.threadId = 0;
		job.span.dispatchedMs = trace.now();
		if (this.#options.perturb !== undefined) await delay(this.#perturbDelayMs());
		const startedAt = performance.timeOrigin + performance.now();
		const cpu = process.threadCpuUsage();
		let reply: JobReply | undefined;
		try {
			if (this.#shareFamilies(job)) {
				const { FamilyBatchClient } = await import("./family-batch.ts");
				const owner = new FamilyBatchClient(
					job.identity,
					this.#familySlots,
					this.#familyBatchUs,
					INLINE_LIMIT_US / 1000,
					(offer) => {
						this.#offerFamily(0, offer);
						return true;
					},
				);
				this.#familyOwner = owner;
				try {
					reply = await this.#handler.handleShared(job.request, owner);
				} finally {
					const stats = owner.close();
					if (reply !== undefined) reply.familyOwner = stats;
					this.#familyOwner = undefined;
				}
			} else reply = this.#handler.handle(job.request);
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
		(participant === 0
			? this.#coordinatorPace
			: this.#helpers[participant - 1]!.pace
		).observe((envelope.finishedAt - envelope.startedAt) * 1000, job.placement.costUs);
		if (job.lastFamilyOffer !== undefined) this.#discardFamilyOffers(job);
		trace.noteFamilyOwner(
			participant,
			reply.ok ? reply.stats.lowerings : 0,
			reply.familyOwner,
			job.request.type === "emit",
		);
		if (reply.ok) {
			span.analyzeMs = reply.stats.analyzeMs;
			span.emitMs = reply.stats.emitMs;
		}
		trace.jobs.push(span);
		if (reply.frontend) trace.frontend?.job(participant, span.module, reply.frontend);
		if (!reply.ok) {
			job.reject(
				reply.diagnostics
					? new CompileError(reply.diagnostics)
					: reply.verification
						? new VerificationError(reply.verification.subject, reply.verification.rule)
						: reply.contradiction
							? new EntryContradiction(
									reply.contradiction.symbol,
									reply.contradiction.message,
								)
							: reply.diskFull
								? new DiskFullError(reply.diskFull.place)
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
		trace.count("portableEmissions", reply.stats.portableEmissions);
		trace.count("segmentWrites", reply.stats.segmentWrites);
		trace.count("outputBytes", reply.stats.bytesWritten);
		if (job.request.type === "compile") {
			const module = { moduleId: job.request.moduleId, digest: job.request.digest };
			let owned = this.#owned.get(participant);
			if (!owned) this.#owned.set(participant, (owned = new Map<string, ModuleHandle>()));
			const key = moduleKey(module);
			owned.set(key, module);
			if (reply.frontend) {
				const profiles = (this.#profiledOwners ??= new Map<
					number,
					Map<string, number>
				>());
				let modules = profiles.get(participant);
				if (modules === undefined)
					profiles.set(participant, (modules = new Map<string, number>()));
				const codeUnits = reply.frontend.retainedSourceCodeUnits;
				this.#residentSourceCodeUnits += codeUnits - (modules.get(key) ?? 0);
				modules.set(key, codeUnits);
				trace.frontend?.noteResidency(this.#residentSourceCodeUnits);
			}
		}
		job.resolve({ reply, participant });
	}
}

/** Whether jobs posted to a helper will run: it is ready or starting up, and has not failed. */
function accepting(helper: Helper): boolean {
	return !helper.exited && helper.failure === undefined;
}

/** How long the longer of a job and the one that goes on with its module keeps a participant. */
function keepsUs({ costUs, laterUs = 0 }: JobPlacement): number {
	return Math.max(costUs, laterUs);
}

/** Where the costliest or the cheapest of `jobs` is. */
function outermost(
	jobs: ReadonlyArray<PendingJob>,
	order: "longest" | "shortest",
): number {
	let index = 0;
	for (let candidate = 1; candidate < jobs.length; candidate++) {
		const cost = jobs[candidate]!.placement.costUs;
		const kept = jobs[index]!.placement.costUs;
		if (order === "longest" ? cost > kept : cost < kept) index = candidate;
	}
	return index;
}

/** Makes a job that was to go on with an open module one that starts from its source, anywhere. */
function startAnew(job: PendingJob): PendingJob {
	const { opener, ...placement } = job.placement;
	if (opener === undefined) return job;
	job.placement = { ...placement, costUs: opener.elsewhereUs };
	job.span.costUs = opener.elsewhereUs;
	return job;
}

/** Where the last job is that waits behind the running one and that others can run. */
function lastWaiting({ inFlight }: Helper): number {
	let index = inFlight.length - 1;
	while (index > 0 && inFlight[index]!.claim === undefined) index--;
	return index > 0 ? index : -1;
}

function moduleKey(module: ModuleHandle): string {
	return `${module.moduleId}@${module.digest}`;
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

/**
 * Why this host's helpers cannot serve a build with these options: options that
 * would measure or test a facility the host does not have.
 */
export function unsupportedOnHost(options: {
	readonly measureTransport?: boolean;
	readonly fault?: string;
}): string | undefined {
	if (options.measureTransport && !helperHost.measure)
		return `--trace-transport measures Node's V8 structured-clone encoding, which the ${helperHost.name} host's worker transport does not use`;
	if (options.fault === "exhaust-worker-memory" && !helperHost.heapLimit)
		return `--fault exhaust-worker-memory needs a helper heap limit, which the ${helperHost.name} host does not enforce`;
	return undefined;
}

/** Converts an epoch timestamp from any thread to the trace's clock. */
function toTraceMs(epochMs: number): number {
	return epochMs - performance.timeOrigin;
}

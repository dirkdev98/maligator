import { helperPort } from "#driver/helper-port";
import { describeError } from "./helper-host.ts";
import type { HelperOutbound } from "./helper-host.ts";
import { JobHandler } from "./job.ts";
import { claimJob } from "./protocol.ts";
import type {
	ReadyMessage,
	ReplyEnvelope,
	ShapeEnvelope,
	WorkerTotals,
} from "./protocol.ts";

const port = helperPort;
const clock = () => performance.timeOrigin + performance.now();
const pause = new Int32Array(new SharedArrayBuffer(4));
const totals = { jobs: 0, cpuUs: 0, postMs: 0 };
let handler: JobHandler | undefined;
let threadId = 0;
let claims: Int32Array;
let fault: string | undefined;
// `duplicate-late-reply` re-posts this worker's previous reply and shape after each new
// reply, the way a retried or replayed message would arrive; the coordinator must
// discard them.
let held: ReplyEnvelope | undefined;
let heldShape: ShapeEnvelope | undefined;
/** Exit code of a thread ended by the `kill-worker` fault (EX_SOFTWARE). */
const KILLED = 70;
/** Exit code of a thread that could not deliver a job's outcome at all (EX_IOERR). */
const UNDELIVERABLE = 74;

/** Posts a message; the host's refusal, such as a queue limit, comes back as its reason. */
function send(message: HelperOutbound): string | undefined {
	try {
		port.post(message);
		return undefined;
	} catch (error) {
		return describeError(error);
	}
}

port.listen((message) => {
	if ("init" in message) {
		({ threadId, claims } = message.init);
		handler = new JobHandler(message.init.storeRoot, threadId, message.init.outputFault);
		fault = message.init.fault;
		const ready: ReadyMessage = {
			ready: true,
			participant: message.init.participant,
			threadId,
			at: clock(),
		};
		if (send(ready) !== undefined) process.exit(UNDELIVERABLE);
		return;
	}
	if ("close" in message) {
		// Nobody waits for what isn't stored yet, and the thread must not end in a write.
		handler?.stopSaving();
		// Undelivered totals leave the trace without them; the coordinator still joins
		// this thread.
		const report: WorkerTotals = { totals: true, threadId, ...totals };
		send(report);
		return;
	}
	if (!handler) throw new Error(`worker ${threadId} received work before init`);
	if ("release" in message) {
		handler.release(message.release);
		return;
	}
	if ("save" in message) {
		// The coordinator only counts these, so one that isn't admitted changes nothing.
		handler.startSaving((saved) => void send({ saved }));
		return;
	}
	const { identity, request, claim, delayMs } = message;
	if (claim !== undefined && !claimJob(claims, claim, identity.job)) return;
	if (delayMs !== undefined && delayMs > 0) Atomics.wait(pause, 0, 0, delayMs);
	const startedAt = clock();
	const cpu = process.threadCpuUsage();
	let shaped: ShapeEnvelope | undefined;
	const reply = handler.handle(request, (shape) => {
		// A shape is an early copy of what the reply's outline carries, so one the host
		// refuses is dropped and the coordinator takes the shape from the reply.
		const envelope: ShapeEnvelope = { identity, shape };
		if (send(envelope) === undefined) shaped = envelope;
	});
	// `kill-worker` ends this thread in its second job, once it has written the job's
	// objects and posted any shape but before it replies, so the coordinator loses both
	// the job and the module the first job left resident. `exhaust-worker-memory`
	// allocates at the same point until the thread reaches its heap limit.
	if (totals.jobs === 1) {
		if (fault === "kill-worker") process.exit(KILLED);
		if (fault === "exhaust-worker-memory") exhaustHeap();
	}
	const used = process.threadCpuUsage(cpu);
	const envelope: ReplyEnvelope = {
		identity,
		reply,
		startedAt,
		finishedAt: clock(),
		cpuUs: used.user + used.system,
	};
	const posting = performance.now();
	const refused = send(envelope);
	if (refused !== undefined) {
		// The job ran, but its reply cannot reach the coordinator. A failed reply that
		// names the cause can, and keeps the build from retrying a job that would only
		// produce the same reply again.
		const failed: ReplyEnvelope = {
			...envelope,
			reply: {
				ok: false,
				job: request.job,
				threadId,
				error: `the reply of job ${request.job} for ${request.moduleId} was not admitted: ${refused}`,
			},
		};
		if (send(failed) !== undefined) process.exit(UNDELIVERABLE);
	}
	totals.jobs++;
	totals.cpuUs += envelope.cpuUs;
	totals.postMs += performance.now() - posting;
	if (fault === "duplicate-late-reply") {
		if (held) send(held);
		if (heldShape) send(heldShape);
		held = envelope;
		heldShape = shaped ?? heldShape;
	}
});

/**
 * Grows small objects, the way runaway compiler data grows and the shape V8 stops at
 * the heap limit; `helperHeapLimitMb` names the shapes it does not stop.
 */
function exhaustHeap(): never {
	const hoard: Array<{ readonly index: number; readonly links: Array<number> }> = [];
	for (let index = 0; ; index++) hoard.push({ index, links: [index, index + 1] });
}

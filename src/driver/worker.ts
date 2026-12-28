import { helperPort } from "#driver/helper-port";
import { FamilyBatchClient, runFamilyAssignment } from "./family-batch.ts";
import { describeError } from "./helper-host.ts";
import type { HelperInbound, HelperOutbound } from "./helper-host.ts";
import { JobHandler } from "./job.ts";
import { claimJob, FAMILY_KILL } from "./protocol.ts";
import type {
	JobReply,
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
let familySlots: Int32Array;
let familyBatchUs: number;
let familySliceMs: number;
let familyOwner: FamilyBatchClient | undefined;
const queued: Array<Exclude<HelperInbound, { familyDone: unknown }>> = [];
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
function send(
	message: HelperOutbound,
	transfer?: ReadonlyArray<ArrayBuffer>,
): string | undefined {
	try {
		port.post(message, transfer);
		return undefined;
	} catch (error) {
		return describeError(error);
	}
}

port.listen(
	(message) => {
		if ("familyDone" in message) {
			familyOwner?.receive(message);
			return;
		}
		// The module job is still the participant's running job while it yields.
		// Only its batch replies can enter that job. Releases, saves, and later
		// module jobs follow it in the same order as on the synchronous path.
		if (familyOwner !== undefined) queued.push(message);
		else receive(message);
	},
	() => process.exit(UNDELIVERABLE),
);

function receive(message: Exclude<HelperInbound, { familyDone: unknown }>): void {
	if ("init" in message) {
		({ threadId, claims, familySlots, familyBatchUs, familySliceMs } = message.init);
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
	if ("familyBatch" in message) {
		const reply = runFamilyAssignment(message, familySlots, () => {
			if (message.kill && Atomics.compareExchange(familySlots, FAMILY_KILL, 0, 1) === 0)
				process.exit(KILLED);
			if (fault === "exhaust-worker-memory") exhaustHeap();
		});
		if (
			send(reply, reply.output?.buffers) !== undefined &&
			send({ ...reply, output: undefined }) !== undefined
		)
			process.exit(UNDELIVERABLE);
		// A replay only needs the stale identity. The real payload's buffers
		// already belong to the coordinator.
		if (fault === "duplicate-late-reply") send({ ...reply, output: undefined });
		return;
	}
	const { identity, request, claim, delayMs } = message;
	if (claim !== undefined && !claimJob(claims, claim, identity.job)) return;
	if (delayMs !== undefined && delayMs > 0) Atomics.wait(pause, 0, 0, delayMs);
	const startedAt = clock();
	const cpu = process.threadCpuUsage();
	let shaped: ShapeEnvelope | undefined;
	const reportShape = (shape: ShapeEnvelope["shape"]) => {
		// A shape is an early copy of what the reply's outline carries, so one the host
		// refuses is dropped and the coordinator takes the shape from the reply.
		const envelope: ShapeEnvelope = { identity, shape };
		if (send(envelope) === undefined) shaped = envelope;
	};
	if (message.shareFamilies) {
		const owner = new FamilyBatchClient(
			identity,
			familySlots,
			familyBatchUs,
			familySliceMs,
			(offer) => send(offer, offer.input.buffers) === undefined,
		);
		familyOwner = owner;
		const reply = handler.handleShared(request, reportShape, owner);
		if (reply instanceof Promise)
			void reply.then(finish, () => process.exit(UNDELIVERABLE));
		else finish(reply);
	} else finish(handler.handle(request, reportShape));

	function finish(reply: JobReply): void {
		const owner = familyOwner;
		if (owner !== undefined) {
			reply.familyOwner = owner.close();
			familyOwner = undefined;
		}
		deliver(reply);
		if (owner !== undefined) {
			while (familyOwner === undefined && queued.length > 0) receive(queued.shift()!);
		}
	}

	function deliver(reply: JobReply): void {
		// `kill-worker` ends this thread in its second job, once it has written the job's
		// objects and posted any shape but before it replies, so the coordinator loses both
		// the job and the module the first job left resident. `exhaust-worker-memory`
		// allocates at the same point until the thread reaches its heap limit.
		if (totals.jobs === 1) {
			if (
				fault === "kill-worker" &&
				Atomics.compareExchange(familySlots, FAMILY_KILL, 0, 1) === 0
			)
				process.exit(KILLED);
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
	}
}

/**
 * Grows small objects, the way runaway compiler data grows and the shape V8 stops at
 * the heap limit; `helperHeapLimitMb` names the shapes it does not stop.
 */
function exhaustHeap(): never {
	const hoard: Array<{ readonly index: number; readonly links: Array<number> }> = [];
	for (let index = 0; ; index++) hoard.push({ index, links: [index, index + 1] });
}

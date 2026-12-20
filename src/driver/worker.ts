import { parentPort, threadId } from "node:worker_threads";
import { JobHandler } from "./job.ts";
import type {
	InitMessage,
	ReadyMessage,
	ReleaseMessage,
	ReplyEnvelope,
	RequestEnvelope,
	ShapeEnvelope,
	WorkerTotals,
} from "./protocol.ts";

const port = parentPort!;
const clock = () => performance.timeOrigin + performance.now();
const pause = new Int32Array(new SharedArrayBuffer(4));
const totals = { jobs: 0, cpuUs: 0, postMs: 0 };
let handler: JobHandler | undefined;
let fault: string | undefined;
// `duplicate-late-reply` re-posts this worker's previous reply and shape after each new
// reply, the way a retried or replayed message would arrive; the coordinator must
// discard them.
let held: ReplyEnvelope | undefined;
let heldShape: ShapeEnvelope | undefined;
/** Exit code of a thread ended by the `kill-worker` fault (EX_SOFTWARE). */
const KILLED = 70;

port.on(
	"message",
	(
		message: InitMessage | RequestEnvelope | ReleaseMessage | { readonly close: true },
	) => {
		if ("init" in message) {
			handler = new JobHandler(message.init.storeRoot, threadId, message.init.refuse);
			fault = message.init.fault;
			return;
		}
		if ("close" in message) {
			const report: WorkerTotals = { totals: true, threadId, ...totals };
			port.postMessage(report);
			return;
		}
		if (!handler) throw new Error(`worker ${threadId} received work before init`);
		if ("release" in message) {
			handler.release(message.release);
			return;
		}
		const { identity, request, delayMs } = message;
		if (delayMs !== undefined && delayMs > 0) Atomics.wait(pause, 0, 0, delayMs);
		const startedAt = clock();
		const cpu = process.threadCpuUsage();
		let shaped: ShapeEnvelope | undefined;
		const reply = handler.handle(request, (shape) => {
			shaped = { identity, shape };
			port.postMessage(shaped);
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
		port.postMessage(envelope);
		totals.jobs++;
		totals.cpuUs += envelope.cpuUs;
		totals.postMs += performance.now() - posting;
		if (fault === "duplicate-late-reply") {
			if (held) port.postMessage(held);
			if (heldShape) port.postMessage(heldShape);
			held = envelope;
			heldShape = shaped ?? heldShape;
		}
	},
);

/**
 * Grows small objects, the way runaway compiler data grows and the shape V8 stops at
 * the heap limit; `helperHeapLimitMb` names the shapes it does not stop.
 */
function exhaustHeap(): never {
	const hoard: Array<{ readonly index: number; readonly links: Array<number> }> = [];
	for (let index = 0; ; index++) hoard.push({ index, links: [index, index + 1] });
}

const ready: ReadyMessage = { ready: true, threadId, at: clock() };
port.postMessage(ready);

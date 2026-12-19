import { parentPort, threadId, workerData } from "node:worker_threads";
import { JobHandler } from "./job.ts";
import type {
	ReadyMessage,
	ReplyEnvelope,
	RequestEnvelope,
	WorkerTotals,
} from "./protocol.ts";

const { storeRoot, fault } = workerData as { storeRoot: string; fault?: string };
const handler = new JobHandler(storeRoot, threadId);
const port = parentPort!;
const clock = () => performance.timeOrigin + performance.now();
const pause = new Int32Array(new SharedArrayBuffer(4));
const totals = { jobs: 0, cpuUs: 0, postMs: 0 };
// `duplicate-late-reply` re-posts this worker's previous reply after each new one, the
// way a retried or replayed message would arrive; the coordinator must discard it.
let held: ReplyEnvelope | undefined;

port.on("message", (message: RequestEnvelope | { readonly close: true }) => {
	if ("close" in message) {
		const report: WorkerTotals = { totals: true, threadId, ...totals };
		port.postMessage(report);
		return;
	}
	const { identity, request, delayMs } = message;
	if (delayMs !== undefined && delayMs > 0) Atomics.wait(pause, 0, 0, delayMs);
	const startedAt = clock();
	const cpu = process.threadCpuUsage();
	const reply = handler.handle(request);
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
		if (held === undefined) held = envelope;
		else if (held !== envelope) {
			port.postMessage(held);
			held = envelope;
		}
	}
});
const ready: ReadyMessage = { ready: true, threadId, at: clock() };
port.postMessage(ready);

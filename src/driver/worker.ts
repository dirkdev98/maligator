import { parentPort, threadId, workerData } from "node:worker_threads";
import { JobHandler } from "./job.ts";
import type { JobRequest } from "./protocol.ts";

const { storeRoot } = workerData as { storeRoot: string };
const handler = new JobHandler(storeRoot, threadId);
parentPort!.on("message", (request: JobRequest) => {
	parentPort!.postMessage(handler.handle(request));
});
parentPort!.postMessage({ ready: true, threadId });

import { benchmarkMessages } from "../cross-thread/message-workload.mjs";

await benchmarkMessages("worker-text-from-worker", "text", "from-worker");

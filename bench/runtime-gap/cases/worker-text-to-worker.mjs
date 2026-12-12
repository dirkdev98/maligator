import { benchmarkMessages } from "../cross-thread/message-workload.mjs";

await benchmarkMessages("worker-text-to-worker", "text", "to-worker");

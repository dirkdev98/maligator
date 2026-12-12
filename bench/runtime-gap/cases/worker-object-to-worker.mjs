import { benchmarkMessages } from "../cross-thread/message-workload.mjs";

await benchmarkMessages("worker-object-to-worker", "object", "to-worker");

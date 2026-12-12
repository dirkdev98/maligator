import { benchmarkMessages } from "../cross-thread/message-workload.mjs";

await benchmarkMessages("worker-transferred-port", "object", "to-worker", true);

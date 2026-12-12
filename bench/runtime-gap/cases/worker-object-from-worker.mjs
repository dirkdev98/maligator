import { benchmarkMessages } from "../cross-thread/message-workload.mjs";

await benchmarkMessages("worker-object-from-worker", "object", "from-worker");

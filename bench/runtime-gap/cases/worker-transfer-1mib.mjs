import { benchmarkTransfers } from "../cross-thread/message-workload.mjs";

await benchmarkTransfers("worker-transfer-1mib", 1024 * 1024);

import { benchmarkTransfers } from "../cross-thread/message-workload.mjs";

await benchmarkTransfers("worker-transfer-64b", 64);

import { benchmarkAtomics } from "../cross-thread/atomics-workload.mjs";

await benchmarkAtomics("worker-atomics-ping-pong", "ping-pong");

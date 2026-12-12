import { benchmarkStream } from "../cross-thread/stream-workload.mjs";

await benchmarkStream("worker-readable-stream-byob", "to-worker", true);

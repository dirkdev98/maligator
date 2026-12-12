import { benchmarkFork } from "../cross-thread/fork-workload.mjs";

await benchmarkFork("fork-ipc-json-from-child", "from-child");

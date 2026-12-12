import { runReadStreamCase } from "../fs-read-stream-workload.mjs";

await runReadStreamCase("fs-read-stream-1mib", { highWaterMark: 1024 * 1024 });

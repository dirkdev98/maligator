import { runWriteStreamCase } from "../fs-write-stream-workload.mjs";

await runWriteStreamCase("fs-write-stream-small-queued", 256, false);

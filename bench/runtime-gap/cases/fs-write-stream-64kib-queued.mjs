import { runWriteStreamCase } from "../fs-write-stream-workload.mjs";

await runWriteStreamCase("fs-write-stream-64kib-queued", 65536, false);

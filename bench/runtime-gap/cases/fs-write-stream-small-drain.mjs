import { runWriteStreamCase } from "../fs-write-stream-workload.mjs";

await runWriteStreamCase("fs-write-stream-small-drain", 256, true);

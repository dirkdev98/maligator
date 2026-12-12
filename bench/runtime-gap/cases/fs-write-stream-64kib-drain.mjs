import { runWriteStreamCase } from "../fs-write-stream-workload.mjs";

await runWriteStreamCase("fs-write-stream-64kib-drain", 65536, true);

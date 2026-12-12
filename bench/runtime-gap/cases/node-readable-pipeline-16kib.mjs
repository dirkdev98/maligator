import { runReadableChunks } from "../node-readable-chunks.mjs";

await runReadableChunks("node-readable-pipeline-16kib", "pipeline", 16384);

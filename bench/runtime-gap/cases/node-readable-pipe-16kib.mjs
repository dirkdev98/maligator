import { runReadableChunks } from "../node-readable-chunks.mjs";

await runReadableChunks("node-readable-pipe-16kib", "pipe", 16384);

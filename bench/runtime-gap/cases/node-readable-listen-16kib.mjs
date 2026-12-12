import { runReadableChunks } from "../node-readable-chunks.mjs";

await runReadableChunks("node-readable-listen-16kib", "listen", 16384);

import { runReadableChunks } from "../node-readable-chunks.mjs";

await runReadableChunks("node-readable-iterate-16kib", "iterate", 16384);

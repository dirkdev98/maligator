import { runCompressionRoundTrip } from "../web-stream-workloads.mjs";

await runCompressionRoundTrip("web-stream-gzip-round-trip", "gzip");

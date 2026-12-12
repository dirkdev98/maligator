import { runCompressionRoundTrip } from "../web-stream-workloads.mjs";

await runCompressionRoundTrip("web-stream-deflate-raw-round-trip", "deflate-raw");

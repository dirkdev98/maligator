import { withFetchChild } from "../fetch-protocol-child.mjs";
import { runFetchKeepaliveSmall } from "../fetch-protocol-workloads.mjs";

await withFetchChild("keepalive-small", (origin) =>
	runFetchKeepaliveSmall("fetch-keepalive-small-child-sequential", origin, 1),
);

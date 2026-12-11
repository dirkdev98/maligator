import { withFetchChild } from "../fetch-protocol-child.mjs";
import { runFetchStreamDownload } from "../fetch-protocol-workloads.mjs";

await withFetchChild("stream-download", (origin) =>
	runFetchStreamDownload("fetch-stream-download-child", origin),
);

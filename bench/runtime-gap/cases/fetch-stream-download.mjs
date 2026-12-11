import { startFetchServer } from "../fetch-protocol-server.mjs";
import { runFetchStreamDownload } from "../fetch-protocol-workloads.mjs";

const server = await startFetchServer("stream-download");
try {
	await runFetchStreamDownload(
		"fetch-stream-download",
		`http://127.0.0.1:${server.address().port}`,
	);
} finally {
	server.closeAllConnections();
	server.close();
}

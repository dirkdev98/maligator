import { startFetchServer } from "../fetch-protocol-server.mjs";
import { runFetchKeepaliveSmall } from "../fetch-protocol-workloads.mjs";

const server = await startFetchServer("keepalive-small");
try {
	await runFetchKeepaliveSmall(
		"fetch-keepalive-small",
		`http://127.0.0.1:${server.address().port}`,
		8,
	);
} finally {
	server.closeAllConnections();
	server.close();
}

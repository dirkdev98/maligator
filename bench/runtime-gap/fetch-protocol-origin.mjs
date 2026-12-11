import { startFetchServer } from "./fetch-protocol-server.mjs";

const server = await startFetchServer(process.argv[2]);
// The listening socket must close even if the client exits before cleanup.
process.stdin.once("end", () => {
	server.closeAllConnections();
	server.close();
});
process.stdin.resume();
console.log(server.address().port);

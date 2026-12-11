import * as http from "node:http";
import { runAsyncRuntimeGapCase } from "../async-case-runner.mjs";

// Eight keep-alive request chains share one in-process server, so every runtime runs
// both the HTTP/1.1 client and server codecs over the same loopback sockets.
const CHAINS = 8;
const server = http.createServer((request, response) => {
	const body = request.url.slice(1);
	response.writeHead(200, {
		"content-type": "text/plain",
		"content-length": body.length,
	});
	response.end(body);
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const { port } = server.address();
const agent = new http.Agent({ keepAlive: true, maxSockets: CHAINS });

function get(index) {
	return new Promise((resolve, reject) => {
		http
			.get({ host: "127.0.0.1", port, path: `/${index}`, agent }, (response) => {
				let body = "";
				response.setEncoding("latin1");
				response.on("data", (chunk) => {
					body += chunk;
				});
				response.on("end", () => resolve(Number(body)));
				response.on("error", reject);
			})
			.on("error", reject);
	});
}

async function chain(first, operations) {
	let checksum = 0;
	for (let index = first; index < operations; index += CHAINS)
		checksum += await get(index);
	return checksum;
}

async function run(scale) {
	const operations = 256 * scale;
	const chains = [];
	for (let first = 0; first < CHAINS; first++) chains.push(chain(first, operations));
	let checksum = 0;
	for (const value of await Promise.all(chains)) checksum += value;
	if (checksum !== (operations * (operations - 1)) / 2) throw new Error("Lost responses");
	return { operations, checksum };
}

await runAsyncRuntimeGapCase("node-http-keepalive-small", run);
agent.destroy();
server.close();

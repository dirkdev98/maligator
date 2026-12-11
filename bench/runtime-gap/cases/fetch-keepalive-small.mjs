import * as http from "node:http";
import { runAsyncRuntimeGapCase } from "../async-case-runner.mjs";

// Eight fetch() request chains against an in-process node:http server; each response
// body is a short number the client reads with text().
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
const origin = `http://127.0.0.1:${server.address().port}`;

async function chain(first, operations) {
	let checksum = 0;
	for (let index = first; index < operations; index += CHAINS) {
		const response = await fetch(`${origin}/${index}`);
		checksum += Number(await response.text());
	}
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

await runAsyncRuntimeGapCase("fetch-keepalive-small", run);
server.closeAllConnections();
server.close();

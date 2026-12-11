import * as http from "node:http";

export async function startFetchServer(workload) {
	let server;
	if (workload === "keepalive-small") {
		server = http.createServer((request, response) => {
			const body = request.url.slice(1);
			response.writeHead(200, {
				"content-type": "text/plain",
				"content-length": body.length,
			});
			response.end(body);
		});
	} else if (workload === "stream-download") {
		const chunk = Buffer.alloc(64 * 1024, 0x62);
		server = http.createServer(async (request, response) => {
			const chunks = Number(request.url.slice(1));
			response.writeHead(200, { "content-type": "application/octet-stream" });
			for (let index = 0; index < chunks; index++) {
				if (!response.write(chunk))
					await new Promise((resolve) => response.once("drain", resolve));
			}
			response.end();
		});
	} else {
		throw new Error(`Unknown Fetch server workload: ${workload}`);
	}
	await new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	return server;
}

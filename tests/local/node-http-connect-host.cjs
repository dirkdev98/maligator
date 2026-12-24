// What a proxy reads as Host when a client asks it for a tunnel.
const { once } = require("node:events");
const http = require("node:http");

const requests = {
	port: { path: "example.com:443" },
	"no port": { path: "example.com" },
	address: { path: "[::1]:443" },
	own: { path: "example.com:443", headers: { host: "proxy.example" } },
	none: { path: "example.com:443", setHost: false },
};

async function main() {
	const proxy = http.createServer();
	proxy.on("connect", (request, socket) => {
		console.log(request.url, JSON.stringify(request.rawHeaders));
		socket.end("HTTP/1.1 200 OK\r\n\r\n");
	});
	proxy.listen(0, "127.0.0.1");
	await once(proxy, "listening");
	const { port } = proxy.address();
	for (const [name, options] of Object.entries(requests)) {
		const request = http.request({
			host: "127.0.0.1",
			port,
			method: "CONNECT",
			...options,
		});
		console.log(name, request.getHeader("host"));
		request.end();
		const [, socket] = await once(request, "connect");
		socket.resume();
		await once(socket, "close");
	}
	proxy.close();
}

main();

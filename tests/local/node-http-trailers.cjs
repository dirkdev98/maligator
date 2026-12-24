// Trailers of an incoming request and of an incoming response, whole and split over packets.
const { once } = require("node:events");
const http = require("node:http");
const net = require("node:net");

const body = "3\r\nabc\r\n0\r\n";
const cases = {
	one: "X-Sum: abc\r\n",
	repeated:
		"X-A: 1\r\nx-a: 2\r\nSet-Cookie: a\r\nSet-Cookie: b\r\nHost: q\r\nHost: r\r\n",
	empty: "X-E:\r\nX-F: \r\n",
	none: "",
};
const later = () => new Promise((done) => setTimeout(done, 5));

async function send(socket, head, trailer, split) {
	socket.setNoDelay(true);
	const wire = `${head}Transfer-Encoding: chunked\r\n\r\n${body}${trailer}\r\n`;
	// Cuts inside the trailer's name, or in the last line end when there is none.
	const at = wire.length - (trailer.length > 0 ? trailer.length : 1);
	for (const part of split
		? [wire.slice(0, at), wire.slice(at, at + 2), wire.slice(at + 2)]
		: [wire]) {
		socket.write(part);
		await later();
	}
}
const report = (label, message) =>
	message
		.on("end", () =>
			console.log(
				label,
				JSON.stringify(message.trailers),
				JSON.stringify(message.rawTrailers),
			),
		)
		.resume();

void (async () => {
	const server = http.createServer((request, response) => {
		report(`request ${request.url}`, request);
		request.on("end", () => response.end());
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	for (const [name, trailer] of Object.entries(cases))
		for (const split of [false, true]) {
			const client = net.connect(server.address().port, "127.0.0.1");
			await send(client, `POST /${name} HTTP/1.1\r\nHost: a\r\n`, trailer, split);
			client.write(`GET /after-${name} HTTP/1.1\r\nHost: a\r\nConnection: close\r\n\r\n`);
			await once(client.resume(), "close");

			const origin = net.createServer((socket) =>
				socket.once("data", async () => {
					await send(socket, "HTTP/1.1 200 OK\r\nConnection: close\r\n", trailer, split);
					socket.end();
				}),
			);
			origin.listen(0, "127.0.0.1");
			await once(origin, "listening");
			const request = http.get({
				port: origin.address().port,
				host: "127.0.0.1",
				agent: false,
			});
			const [response] = await once(request, "response");
			await once(report(`response ${name}`, response), "close");
			origin.close();
		}
	server.close();
})();

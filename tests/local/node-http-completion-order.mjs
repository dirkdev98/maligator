import http from "node:http";
import net from "node:net";

// Fixture for tests/native/node-http-completion-order.test.ts: host completions reach
// JavaScript in the order they happened. On every exchange of a keep-alive connection,
// the client's write callback comes before the server sees the request, and the
// response's 'finish' and end() callback before the client reads the response, since
// both writes complete before the peer can answer.

const rounds = 40;
const events = [];

const server = http.createServer((req, res) => {
	events.push(`server request ${req.url}`);
	res.on("finish", () => events.push(`server finish ${req.url}`));
	res.end(`body ${req.url};`, () => events.push(`server end callback ${req.url}`));
});
server.on("close", () => console.log(events.join("\n")));

server.listen(0, "127.0.0.1", () => {
	const socket = net.connect(server.address().port, "127.0.0.1");
	socket.setEncoding("latin1");
	let round = 0;
	let received = "";
	const send = () => {
		const path = `/${round}`;
		socket.write(`GET ${path} HTTP/1.1\r\nHost: x\r\n\r\n`, () =>
			events.push(`client write callback ${path}`),
		);
	};
	socket.on("connect", send);
	socket.on("data", (data) => {
		received += data;
		if (!received.includes(`body /${round};`)) return;
		events.push(`client read /${round}`);
		received = "";
		if (++round < rounds) return send();
		socket.end();
	});
	socket.on("close", () => server.close());
});

// A request still arriving when headersTimeout or requestTimeout expires gets Node's 408,
// unless part of its response already went out.
import http from "node:http";
import net from "node:net";

const requestCloses = new Map();
const server = http.createServer(
	{
		headersTimeout: 300,
		requestTimeout: 600,
		keepAliveTimeout: 2000,
		// Node checks the deadlines on this period; Maligator arms a timer per connection.
		connectionsCheckingInterval: 50,
	},
	(request, response) => {
		requestCloses.set(
			request.url,
			new Promise((resolve) => request.on("close", () => resolve(request.complete))),
		);
		if (request.url === "/started") {
			response.writeHead(200, { "content-length": 10 });
			response.write("a");
		}
		if (request.url === "/ok") response.end("ok");
		request.resume();
	},
);
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const { port } = server.address();

// Writes each string in turn, pausing for each number of milliseconds, and resolves with
// everything the server sent before it closed the connection.
function exchange(steps) {
	return new Promise((resolve) => {
		const socket = net.connect(port, "127.0.0.1");
		let received = "";
		socket.setEncoding("latin1");
		socket.on("data", (chunk) => {
			received += chunk;
		});
		socket.on("error", () => {});
		socket.on("close", () => resolve(received));
		socket.on("connect", async () => {
			for (const step of steps) {
				if (typeof step === "number") await new Promise((done) => setTimeout(done, step));
				else socket.write(step);
			}
		});
	});
}

const show = (label, value) => console.log(label, JSON.stringify(value));
// Status lines and bodies, without the headers whose order and Date differ by runtime.
const responses = (received) =>
	received.split(/(?=HTTP\/1\.1 )/).map((response) => {
		const [head, body] = response.split("\r\n\r\n");
		return `${head.split("\r\n")[0]} ${JSON.stringify(body)}`;
	});

show("idle connection", await exchange([]));
show(
	"head trickling past headersTimeout",
	await exchange(["GET /slow HTTP/1.1\r\nHost: x\r\n", 100, "X-A: 1\r\n"]),
);
show(
	"body trickling past requestTimeout",
	await exchange(["POST /body HTTP/1.1\r\nHost: x\r\nContent-Length: 10\r\n\r\nab"]),
);
show("its request completed", await requestCloses.get("/body"));
show(
	"body trickling after the response started",
	responses(
		await exchange(["POST /started HTTP/1.1\r\nHost: x\r\nContent-Length: 10\r\n\r\nab"]),
	),
);
show(
	"kept-alive connection idle past headersTimeout",
	responses(
		await exchange([
			"GET /ok HTTP/1.1\r\nHost: x\r\n\r\n",
			500,
			"GET /ok HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n",
		]),
	),
);
server.close();

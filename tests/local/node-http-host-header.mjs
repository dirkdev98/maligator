import { once } from "node:events";
import { createServer } from "node:http";
import { connect } from "node:net";

// Speaks raw HTTP so the status line and the connection's fate stay observable.
// The test compares this program's stdout under Node with a native build.
async function exchange(server, label, head) {
	const socket = connect(server.address().port, "127.0.0.1");
	await once(socket, "connect");
	let received = "";
	let closed = false;
	socket.setEncoding("latin1");
	socket.on("error", () => undefined);
	const answered = new Promise((resolve) => {
		socket.on("data", (chunk) => {
			received += chunk;
			if (received.includes("\r\n\r\n")) resolve();
		});
		socket.on("close", () => {
			closed = true;
			resolve();
		});
	});
	socket.write(head);
	await answered;
	if (!closed) {
		await Promise.race([
			once(socket, "close"),
			new Promise((resolve) => setTimeout(resolve, 300)),
		]);
	}
	socket.destroy();
	const [status, ...headers] = received.split("\r\n\r\n")[0].split("\r\n");
	const connection = headers.find((line) => line.toLowerCase().startsWith("connection:"));
	console.log(JSON.stringify({ label, status, connection, closed }));
}

async function listen(server) {
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
}

const respond = (request, response) => {
	console.log(`request event ${request.url}`);
	response.end("ok");
};

const strict = createServer(respond);
console.log("default requireHostHeader", strict.requireHostHeader);
await listen(strict);
await exchange(strict, "HTTP/1.1 without Host", "GET /missing HTTP/1.1\r\n\r\n");
await exchange(strict, "HTTP/1.0 without Host", "GET /old HTTP/1.0\r\n\r\n");
await exchange(
	strict,
	"HTTP/1.1 with Host",
	"GET /present HTTP/1.1\r\nhOsT: shop.example\r\n\r\n",
);
strict.close();

const lenient = createServer({ requireHostHeader: false }, respond);
console.log("lenient requireHostHeader", lenient.requireHostHeader);
await listen(lenient);
await exchange(lenient, "lenient HTTP/1.1 without Host", "GET /lenient HTTP/1.1\r\n\r\n");
lenient.close();

try {
	createServer({ requireHostHeader: "yes" });
} catch (error) {
	console.log(error.code, error.message);
}

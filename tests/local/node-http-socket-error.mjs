import http from "node:http";
import net from "node:net";
import os from "node:os";

// Fixture for tests/native/node-http-socket-error.test.ts: a server socket whose read or
// write fails reports one error object to the server's 'clientError', as Node's
// socketOnError does for every socket error, and then to the socket's 'error' listeners,
// before the response's and the socket's 'close'. A failed write's callbacks get that
// object too; after a failed read they get ECANCELED.

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const events = [];

/** The platform's readiness order decides whether the read or the write sees the peer's
 * reset first, and the kernel whether a failed call reports EPIPE or ECONNRESET. */
function describeSystem(error) {
	if (!(error instanceof Error)) return String(error);
	const syscall = ["read", "write"].includes(error.syscall)
		? "read|write"
		: error.syscall;
	const code = ["EPIPE", "ECONNRESET"].includes(error.code)
		? "EPIPE|ECONNRESET"
		: error.code;
	const consistent =
		error.message === `${error.syscall} ${error.code}` &&
		error.errno === -os.constants.errno[error.code];
	return `${syscall} ${code} consistent=${consistent}`;
}

let socketError;
let writeError;
const same = (error) => {
	socketError ??= error;
	return error === socketError;
};

let listenOnSocket = true;
const server = http.createServer((req, res) => {
	const socket = req.socket;
	if (listenOnSocket)
		socket.on("error", (error) =>
			events.push(`socket error ${describeSystem(error)} same=${same(error)}`),
		);
	socket.on("close", (hadError) => events.push(`socket close hadError=${hadError}`));
	res.on("close", () => events.push("res close"));
	res.write("y".repeat(8 * 1024 * 1024), (error) => {
		writeError = error;
	});
});
const onClientError = (error, socket) =>
	events.push(
		`clientError ${describeSystem(error)} same=${same(error)} destroyed=${socket.destroyed} writable=${socket.writable}`,
	);
server.on("clientError", onClientError);

async function scenario(name) {
	events.length = 0;
	socketError = undefined;
	writeError = undefined;
	await new Promise((resolve) => {
		const client = net.connect(server.address().port, "127.0.0.1", () =>
			client.write("GET / HTTP/1.1\r\nHost: x\r\n\r\n"),
		);
		client.once("data", () => client.resetAndDestroy());
		client.on("close", resolve);
	});
	await delay(200);
	const cancelled = socketError?.syscall === "read" && writeError?.code === "ECANCELED";
	console.log(`${name}: ${events.join(" | ")}`);
	console.log(`${name} write callback: ${writeError === socketError || cancelled}`);
}

server.listen(0, "127.0.0.1", async () => {
	await scenario("reset during a large write");
	listenOnSocket = false;
	await scenario("reset without a socket error listener");
	server.off("clientError", onClientError);
	server.on("request", (req) => req.socket.on("error", (error) => same(error)));
	await scenario("reset without a clientError listener");
	server.close();
});

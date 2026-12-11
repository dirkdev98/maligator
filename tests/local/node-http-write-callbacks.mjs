import http from "node:http";
import net from "node:net";

// Fixture for tests/native/node-http-write-callbacks.test.ts: a sent write's callback
// gets null, and a write on a destroyed message calls back with ERR_STREAM_DESTROYED
// on the next tick instead of emitting 'error'. When a response fails while ending,
// end() callbacks share one error, also those of end() calls made later.

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const describe = (error) => (error ? `${error.code}: ${error.message}` : String(error));
let uploadEnd = "pending";

/** A response whose client leaves while its end() still flushes a large body. */
async function abandonedWhileEnding(res) {
	const events = [];
	let endError;
	res.on("close", () => events.push("close"));
	res.write("y".repeat(8 * 1024 * 1024), (error) =>
		events.push(`write callback failed=${error instanceof Error}`),
	);
	res.end("z", (error) => {
		endError = error;
		events.push(`end callback failed=${error instanceof Error}`);
		res.end((nested) =>
			events.push(`nested end callback same error=${nested === endError}`),
		);
		events.push("nested end returned");
	});
	await new Promise((resolve) => res.once("close", resolve));
	await delay(20);
	res.end((late) =>
		events.push(`end after close callback same error=${late === endError}`),
	);
	events.push("end after close returned");
	await delay(20);
	console.log(`abandoned: ${events.join(" | ")}`);
}

const server = http.createServer(async (req, res) => {
	if (req.url === "/upload") {
		req.resume();
		req.on("end", () => res.end("stored", (error) => (uploadEnd = describe(error))));
		return;
	}
	if (req.url === "/abandoned") return abandonedWhileEnding(res);
	const events = [];
	res.on("error", (error) => events.push(`error ${describe(error)}`));
	res.on("close", () => events.push("close"));
	res.write("partial", (error) => events.push(`sent write callback ${describe(error)}`));
	await new Promise((resolve) => res.once("close", resolve));
	events.push(
		`write after close returns ${res.write("late", (error) => events.push(`late write callback ${describe(error)}`))}`,
	);
	events.push("write returned");
	await delay(50);
	console.log(`server: ${events.join(" | ")}`);
});

server.listen(0, "127.0.0.1", async () => {
	const { port } = server.address();
	const socket = net.connect(port, "127.0.0.1", () =>
		socket.write("GET /gone HTTP/1.1\r\nHost: example.test\r\n\r\n"),
	);
	socket.once("data", () => socket.destroy());
	await delay(300);
	const reader = net.connect(port, "127.0.0.1", () =>
		reader.write("GET /abandoned HTTP/1.1\r\nHost: example.test\r\n\r\n"),
	);
	reader.once("data", () => reader.destroy());
	await delay(300);

	const events = [];
	const upload = http.request(
		{ port, host: "127.0.0.1", method: "POST", path: "/upload" },
		(res) => {
			res.resume();
			res.on("end", async () => {
				console.log(`client: ${events.join(" | ")}`);
				const destroyed = http.request({
					port,
					host: "127.0.0.1",
					method: "POST",
					path: "/upload",
				});
				destroyed.on("error", (error) =>
					console.log(`destroyed request error ${error.code}`),
				);
				destroyed.destroy();
				const returned = destroyed.write("late", (error) =>
					console.log(`destroyed request write callback ${describe(error)}`),
				);
				console.log(`destroyed request write returns ${returned}`);
				await delay(50);
				console.log(`server end callback ${uploadEnd}`);
				server.close();
			});
		},
	);
	upload.write("first", (error) => events.push(`write callback ${describe(error)}`));
	upload.end("last", (error) => events.push(`end callback ${describe(error)}`));
});

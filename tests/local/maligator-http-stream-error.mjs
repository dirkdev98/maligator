import { connect } from "node:net";
import { serve } from "maligator:http";

// Fixture for tests/native/maligator-http-stream-error.test.ts: a response body that
// fails after its head went out truncates the response and reaches the server's log,
// not the `error` option, while a client that leaves cancels the body without a report.

const encoder = new TextEncoder();
const logged = [];
const handled = [];
const broken = new Error("broken stream");
console.error = (...values) =>
	logged.push(
		values
			.map((value) =>
				value === broken ? "Error (original)" : (value?.name ?? String(value)),
			)
			.join(" "),
	);
let cancelled = "";

function failing(reason) {
	let step = 0;
	return new ReadableStream({
		pull(controller) {
			if (step++ === 0) return controller.enqueue(encoder.encode("partial"));
			controller.error(reason);
		},
	});
}

const server = serve({
	port: 0,
	hostname: "127.0.0.1",
	fetch(request) {
		const path = new URL(request.url).pathname;
		if (path === "/error") return new Response(failing(broken));
		if (path === "/string") {
			let step = 0;
			const body = new ReadableStream({
				pull(controller) {
					controller.enqueue(step++ === 0 ? encoder.encode("partial") : "text");
				},
			});
			return new Response(body);
		}
		const body = new ReadableStream({
			pull(controller) {
				controller.enqueue(encoder.encode("chunk"));
				return new Promise((resolve) => setTimeout(resolve, 10));
			},
			cancel() {
				cancelled = "cancelled";
			},
		});
		return new Response(body);
	},
	error(error) {
		handled.push(String(error));
		return new Response("replaced", { status: 500 });
	},
});

/** Sends a GET and collects the raw response until the server closes or `leave` returns true. */
function exchange(path, leave = () => false) {
	return new Promise((resolve) => {
		let text = "";
		const socket = connect(server.port, "127.0.0.1", () =>
			socket.write(`GET ${path} HTTP/1.1\r\nHost: x\r\n\r\n`),
		);
		socket.on("data", (chunk) => {
			text += chunk;
			if (leave(text)) socket.destroy();
		});
		socket.on("error", () => {});
		socket.on("close", () => resolve(text));
	});
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function scenario(name, path, leave) {
	logged.length = 0;
	handled.length = 0;
	const text = await exchange(path, leave);
	await delay(50);
	if (!/^HTTP\/1\.1 200\b/.test(text) || !text.includes("\r\n\r\n"))
		throw new Error("response closed before its head was sent");
	const complete = text.endsWith("0\r\n\r\n");
	console.log(
		`${name}: complete=${complete} logged=[${logged.join("; ")}] error option=[${handled.join("; ")}]`,
	);
}

await scenario("stream errors after the head", "/error");
await scenario("stream yields a string after the head", "/string");
await scenario("client leaves mid-body", "/slow", (text) => text.includes("chunk"));
await delay(50);
console.log(`slow body ${cancelled}`);
await server.close();

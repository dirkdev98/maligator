import { connect } from "node:net";
import { serve } from "maligator:http";

// Fixture for tests/native/maligator-http-client-gone.test.ts: what a maligator:http
// handler learns when its client goes away, and when a client that expects
// 100-continue is invited to send its body.

const waiters = new Map();
function settled(name) {
	let resolve;
	const promise = new Promise((done) => {
		resolve = done;
	});
	waiters.set(name, resolve);
	return promise;
}
function settle(name, value) {
	waiters.get(name)?.(value);
}
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const aborted = (signal) =>
	new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));

const server = serve({
	port: 0,
	hostname: "127.0.0.1",
	async fetch(request) {
		const path = new URL(request.url).pathname;
		if (path === "/held") {
			const signal = request.signal;
			const clone = request.clone();
			settle("held:entered");
			await aborted(signal);
			settle("held", `${signal.reason.name} clone=${clone.signal.aborted}`);
			return new Response("unsent");
		}
		if (path === "/late") {
			settle("late:entered");
			await settled("late:read");
			settle("late", `aborted=${request.signal.aborted} ${request.signal.reason?.name}`);
			return new Response("unsent");
		}
		if (path === "/answered") {
			const signal = request.signal;
			settle("answered:signal", signal);
			return new Response("answered");
		}
		if (path === "/upload") {
			const signal = request.signal;
			const reading = request.text().then(
				() => "read",
				(error) => `failed ${error.name}`,
			);
			settle("upload:entered");
			await aborted(signal);
			settle("upload", `${signal.reason.name} body ${await reading}`);
			return new Response("unsent");
		}
		if (path === "/refuse") return new Response("refused", { status: 403 });
		if (path === "/text") return new Response(`text:${await request.text()}`);
		if (path === "/echo") return new Response(request.body);
		return new Response("unknown", { status: 404 });
	},
});

function open() {
	return new Promise((resolve, reject) => {
		const socket = connect(server.port, "127.0.0.1", () => resolve(socket));
		socket.once("error", reject);
	});
}

/** Collects what a raw connection receives; `until` resolves once `test` holds. */
function receive(socket) {
	let text = "";
	const checks = new Set();
	socket.setEncoding("latin1");
	socket.on("data", (chunk) => {
		text += chunk;
		for (const check of checks) check();
	});
	const closed = new Promise((resolve) => socket.on("close", () => resolve(text)));
	return {
		closed,
		until(test) {
			return new Promise((resolve) => {
				const check = () => {
					if (!test(text)) return;
					checks.delete(check);
					resolve(text);
				};
				checks.add(check);
				check();
			});
		},
	};
}

function responseStatuses(text) {
	const statuses = [];
	while (text.startsWith("HTTP/1.1 ")) {
		const end = text.indexOf("\r\n\r\n");
		if (end === -1) break;
		const status = Number(text.slice(9, 12));
		statuses.push(status);
		if (status >= 200) break;
		text = text.slice(end + 4);
	}
	return statuses;
}

async function held() {
	const result = settled("held");
	const entered = settled("held:entered");
	const socket = await open();
	socket.write("GET /held HTTP/1.1\r\nHost: x\r\n\r\n");
	await entered;
	socket.destroy();
	console.log(`signal held while the client closes: ${await result}`);
}

async function late() {
	const result = settled("late");
	const entered = settled("late:entered");
	const socket = await open();
	socket.write("GET /late HTTP/1.1\r\nHost: x\r\n\r\n");
	await entered;
	socket.destroy();
	await delay(100);
	settle("late:read");
	console.log(`signal first read after the client closed: ${await result}`);
}

async function answered() {
	const signal = settled("answered:signal");
	const socket = await open();
	const wire = receive(socket);
	socket.write("GET /answered HTTP/1.1\r\nHost: x\r\n\r\n");
	await wire.until((text) => text.endsWith("answered"));
	socket.destroy();
	await delay(100);
	console.log(`signal after the response went out: aborted=${(await signal).aborted}`);
}

async function upload() {
	const result = settled("upload");
	const entered = settled("upload:entered");
	const socket = await open();
	socket.write("POST /upload HTTP/1.1\r\nHost: x\r\nContent-Length: 1000\r\n\r\npartial");
	await entered;
	socket.destroy();
	console.log(`signal during an unfinished upload: ${await result}`);
}

async function refuse() {
	const socket = await open();
	const wire = receive(socket);
	socket.write(
		"POST /refuse HTTP/1.1\r\nHost: x\r\nExpect: 100-continue\r\nContent-Length: 5\r\n\r\n",
	);
	const text = await wire.closed;
	console.log(`refused upload: ${responseStatuses(text).join(" | ")}`);
}

async function invited(path) {
	const socket = await open();
	const wire = receive(socket);
	socket.write(
		`POST ${path} HTTP/1.1\r\nHost: x\r\nExpect: 100-continue\r\nContent-Length: 5\r\nConnection: close\r\n\r\n`,
	);
	await wire.until((text) => responseStatuses(text)[0] === 100);
	socket.write("hello");
	const text = await wire.closed;
	const body = text.slice(text.indexOf("\r\n\r\n", text.lastIndexOf("HTTP/1.1 ")) + 4);
	console.log(
		`${path} upload: ${responseStatuses(text).join(" | ")} echoed=${body.includes("hello")}`,
	);
}

await held();
await late();
await answered();
await upload();
await refuse();
await invited("/text");
await invited("/echo");
await server.close();

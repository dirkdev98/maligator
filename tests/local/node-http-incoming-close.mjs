import http from "node:http";
import net from "node:net";

// Fixture for tests/native/node-http-incoming-close.test.ts: a request the handler never
// read ends and closes after its response finishes, and when its connection drops before
// that it emits 'aborted', an ECONNRESET 'error' to a listener, and 'close'.

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const events = [];

function watch(name, emitter, kinds) {
	for (const kind of kinds) {
		emitter.on(kind, (error) => {
			if (kind === "error") events.push(`${name} error ${error.code} ${error.message}`);
			else events.push(`${name} ${kind}`);
		});
	}
}

const server = http.createServer((req, res) => {
	const path = req.url.split("?")[0];
	const kinds = ["aborted", "end", "close"];
	if (!req.url.includes("quiet")) kinds.push("error");
	watch("req", req, kinds);
	watch("res", res, ["finish", "close"]);
	req.socket.on("close", () =>
		events.push(
			`socket close aborted=${req.aborted} complete=${req.complete} ended=${req.readableEnded} destroyed=${req.destroyed}`,
		),
	);
	if (path === "/finish") return res.end("done");
	if (path === "/finish-later") return setTimeout(() => res.end("done"), 20);
	res.write("partial");
});

/** Sends `request` on a raw connection and lets `act` end it after the first response bytes. */
async function scenario(name, request, act) {
	events.length = 0;
	await new Promise((resolve) => {
		const client = net.connect(server.address().port, "127.0.0.1", () =>
			client.write(request),
		);
		client.once("data", () => act(client));
		client.on("close", resolve);
	});
	await delay(100);
	console.log(`${name}: ${events.join(" | ")}`);
	const after = events.length;
	await delay(50);
	if (events.length !== after)
		console.log(`${name} late: ${events.slice(after).join(" | ")}`);
}

const get = (path) => `GET ${path} HTTP/1.1\r\nHost: x\r\n\r\n`;
const post = (path, length, body) =>
	`POST ${path} HTTP/1.1\r\nHost: x\r\nContent-Length: ${length}\r\n\r\n${body}`;

server.listen(0, "127.0.0.1", async () => {
	await scenario("unread GET finished", get("/finish"), (client) => client.end());
	await scenario("unread POST finished", post("/finish", 4, "body"), (client) =>
		client.end(),
	);
	await scenario("unread GET finished later", get("/finish-later"), (client) =>
		client.end(),
	);
	await scenario("unread GET reset", get("/hold"), (client) => client.resetAndDestroy());
	await scenario("unread GET ended", get("/hold"), (client) => client.end());
	await scenario(
		"unread GET reset without error listener",
		get("/hold?quiet"),
		(client) => client.resetAndDestroy(),
	);
	await scenario("partial unread POST reset", post("/hold", 10, "body"), (client) =>
		client.resetAndDestroy(),
	);
	server.close();
});

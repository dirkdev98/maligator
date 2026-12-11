import { once } from "node:events";
import { createServer, request } from "node:http";

// Fixture for tests/native/node-http-client-information.test.ts: interim responses reach
// a ClientRequest as 'continue' and 'information' events ahead of its 'response', and a
// request with an Expect header sends its head before any body, so a client can hold the
// body until the server's 100 Continue.

const server = createServer((req, res) => {
	if (req.url === "/hints") {
		res.writeProcessing();
		res.writeEarlyHints({
			link: ["</fictional.css>; rel=preload; as=style", "</fictional.js>; rel=preload"],
			"x-trace": "fictional",
		});
		res.end("hinted");
		return;
	}
	res.statusCode = 404;
	res.end();
});
server.on("checkContinue", (req, res) => {
	const framing = req.headers["content-length"] ?? req.headers["transfer-encoding"];
	console.log(
		`server checkContinue ${req.method} ${req.url} expect=${req.headers.expect} framing=${framing}`,
	);
	res.writeContinue();
	let body = "";
	req.setEncoding("latin1");
	req.on("data", (chunk) => (body += chunk));
	req.on("end", () => res.end(`stored ${body}`));
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const { port } = server.address();

async function exchange(label, options, send) {
	const events = [];
	const req = request({ host: "127.0.0.1", port, ...options });
	console.log(`${label}: headersSent after construction ${req.headersSent}`);
	req.on("continue", (...args) => {
		events.push(`continue args=${args.length}`);
		send?.(req);
	});
	req.on("information", (info) => events.push(`information ${JSON.stringify(info)}`));
	const response = await new Promise((resolve, reject) => {
		req.on("response", resolve);
		req.on("error", reject);
		if (!send) req.end();
	});
	events.push(`response ${response.statusCode} ${response.statusMessage}`);
	let body = "";
	response.setEncoding("latin1");
	for await (const chunk of response) body += chunk;
	events.push(`body ${body}`);
	for (const event of events) console.log(`${label}: ${event}`);
}

const upload = (req) => req.end("object");
await exchange(
	"continue",
	{ method: "POST", path: "/upload", headers: { expect: "100-continue" } },
	upload,
);
await exchange(
	"sized continue",
	{
		method: "PUT",
		path: "/upload",
		headers: { Expect: "100-continue", "Content-Length": "6" },
	},
	upload,
);
await exchange("hints", { path: "/hints" });
server.close();

// The Http2Stream and session members HTTP/2 clients read: undici corks request
// streams, got/http2-wrapper reads originSet and remoteSettings.

import { readFileSync } from "node:fs";
import http2 from "node:http2";

const tls = new URL("../fixtures/tls/", import.meta.url);
const key = readFileSync(new URL("localhost-server-key.pem", tls));
const cert = readFileSync(new URL("localhost-server-cert.pem", tls));
const ca = readFileSync(new URL("localhost-cert.pem", tls));

const server = http2.createSecureServer({ key, cert });
server.on("stream", (stream) => {
	let body = "";
	stream.setEncoding("utf8");
	stream.on("data", (chunk) => (body += chunk));
	stream.on("end", () => {
		stream.respond({ ":status": 200 });
		stream.end(`${stream.id} ${body}`);
	});
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = server.address().port;
const session = http2.connect(`https://localhost:${port}`, { ca });

console.log(`connecting: originSet=${session.originSet}`);
const early = session.request({ ":path": "/early", ":method": "POST" });
console.log(
	`queued stream: id=${early.id} pending=${early.pending} rstCode=${early.rstCode}`,
);
early.end("early");

await new Promise((resolve) => session.once("remoteSettings", resolve));
const origins = session.originSet;
console.log(
	`originSet: ${Array.isArray(origins)} ${origins.length} ${origins[0].startsWith("https://") && origins[0].endsWith(`:${port}`)}`,
);
console.log(
	`remoteSettings keys: ${Object.keys(session.remoteSettings).sort().join(",")}`,
);
console.log(`localSettings keys: ${Object.keys(session.localSettings).sort().join(",")}`);

const response = (stream) =>
	new Promise((resolve) => {
		let text = "";
		stream.setEncoding("utf8");
		stream.on("data", (chunk) => (text += chunk));
		stream.on("end", () => resolve(text));
	});
console.log(`early response: ${await response(early)}`);

const request = session.request({ ":path": "/corked", ":method": "POST" });
console.log(
	`open stream: id=${typeof request.id} pending=${request.pending} rstCode=${request.rstCode} writableCorked=${request.writableCorked}`,
);
request.cork();
request.write("a");
request.write("b");
console.log(
	`corked: writableCorked=${request.writableCorked} writableLength=${request.writableLength}`,
);
request.uncork();
request.end("c");
console.log(`corked response: ${await response(request)}`);

const cancelled = session.request({ ":path": "/cancelled" });
cancelled.on("error", () => {});
cancelled.close(http2.constants.NGHTTP2_CANCEL);
await new Promise((resolve) => cancelled.on("close", resolve));
console.log(`closed stream: rstCode=${cancelled.rstCode}`);

session.close();
server.close();

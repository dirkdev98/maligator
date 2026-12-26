import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { gzipSync } from "node:zlib";

const text = "oak and pine";
const large = Buffer.alloc(300 * 1024, "birch ");
let sentLast = false;
const server = createServer((request, response) => {
	if (request.url === "/gzip") {
		response.writeHead(200, { "content-encoding": "gzip" });
		response.end(gzipSync(text));
	} else if (request.url === "/slow") {
		sentLast = false;
		response.write(large.subarray(0, 1024));
		setTimeout(() => {
			sentLast = true;
			response.end(large.subarray(1024));
		}, 30);
	} else if (request.url === "/redirect") {
		response.writeHead(302, { location: "/plain" });
		response.end("moved elsewhere");
	} else if (request.url === "/empty") {
		response.writeHead(204).end();
	} else if (request.url === "/hang") {
		response.write(text);
	} else {
		response.end(text);
	}
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const digest = (algorithm, bytes = text) =>
	`${algorithm}-${createHash(algorithm).update(bytes).digest("base64")}`;

async function show(label, input, init) {
	try {
		const response = await fetch(input, init);
		const body = await response.text();
		console.log(
			label,
			"resolved",
			response.status,
			body.length > 40 ? body.length : JSON.stringify(body),
		);
	} catch (error) {
		console.log(
			label,
			"rejected",
			error.name,
			error.message,
			error.cause?.name,
			JSON.stringify(error.cause?.message),
		);
	}
}

await show("sha256", `${base}/plain`, { integrity: digest("sha256") });
await show("sha384", `${base}/plain`, { integrity: digest("sha384") });
await show("sha512", `${base}/plain`, { integrity: digest("sha512") });
await show("mismatch", `${base}/plain`, { integrity: "sha256-AAAA" });
await show("unknown algorithm", `${base}/plain`, { integrity: "md5-AAAA" });
await show("strongest wrong", `${base}/plain`, {
	integrity: `${digest("sha256")} sha512-AAAA`,
});
await show("strongest right", `${base}/plain`, {
	integrity: `sha256-AAAA ${digest("sha512")}`,
});
await show("one of strongest", `${base}/plain`, {
	integrity: `sha384-AAAA ${digest("sha384")}`,
});
await show("uppercase token", `${base}/plain`, {
	integrity: digest("sha256").replace("sha256", "SHA256"),
});
await show("base64url unpadded", `${base}/plain`, {
	integrity: digest("sha384").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""),
});
await show("options", `${base}/plain`, {
	integrity: `${digest("sha256")}?ct=text/plain`,
});
// Only U+0020 separates items, so a tab makes this one name no known hash.
await show("tab before a wrong digest", `${base}/plain`, { integrity: "\tsha256-AAAA" });
await show("token only", `${base}/plain`, { integrity: "sha256" });
await show("decoded body", `${base}/gzip`, { integrity: digest("sha256") });
await show("null body", `${base}/plain`, { method: "HEAD", integrity: digest("sha256") });
await show("no content", `${base}/empty`, { integrity: "md5-AAAA" });
await show("followed redirect", `${base}/redirect`, { integrity: digest("sha256") });
await show("manual redirect", `${base}/redirect`, {
	redirect: "manual",
	integrity: digest("sha256"),
});
await show("data URL", "data:,oak%20and%20pine", { integrity: digest("sha512") });
await show("data URL mismatch", "data:,oak%20and%20pine", { integrity: "sha512-AAAA" });
const blobUrl = URL.createObjectURL(new Blob([text]));
await show("blob URL", blobUrl, { integrity: digest("sha256") });
await show("blob URL mismatch", blobUrl, { integrity: "sha256-AAAA" });
URL.revokeObjectURL(blobUrl);

const slow = await fetch(`${base}/slow`, { integrity: digest("sha256", large) });
console.log("settles after the last byte", sentLast);
const reader = slow.body.getReader();
let bytes = 0;
for (let read = await reader.read(); !read.done; read = await reader.read()) {
	const end = bytes + read.value.byteLength;
	if (!large.subarray(bytes, end).equals(read.value))
		throw new Error("verified body changed");
	bytes = end;
}
console.log("verified body", bytes);

const controller = new AbortController();
const hanging = fetch(`${base}/hang`, {
	signal: controller.signal,
	integrity: digest("sha256"),
});
setTimeout(() => controller.abort(), 30);
await hanging.catch((error) => console.log("aborted while collecting", error.name));

server.closeAllConnections();
server.close();

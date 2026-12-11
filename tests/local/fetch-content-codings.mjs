import { createServer } from "node:http";
import { brotliCompressSync, deflateSync, gzipSync, zstdCompressSync } from "node:zlib";

const text = Buffer.from("oak and pine");
const encoders = {
	gzip: gzipSync,
	"x-gzip": gzipSync,
	deflate: deflateSync,
	br: brotliCompressSync,
	zstd: zstdCompressSync,
};
// Applies the codings in order, as a server that lists them in content-encoding does.
const encode = (codings, body) =>
	codings.reduce(
		(bytes, coding) => encoders[coding.trim().toLowerCase()]?.(bytes) ?? bytes,
		body,
	);
const large = Buffer.from(
	Array.from({ length: 40000 }, (_, i) => `row ${i} ${i % 7}\n`).join(""),
);

const routes = {
	"/gzip-zstd": { header: "gzip, zstd", body: text },
	"/three": { header: "deflate, br, zstd", body: text },
	"/five": { header: "gzip, gzip, gzip, gzip, gzip", body: text },
	"/six": { header: "gzip, gzip, gzip, gzip, gzip, gzip", body: text },
	"/unknown": { header: "gzip, compress", body: text },
	"/uppercase": { header: "X-GZIP, ZSTD", body: text },
	"/split-fields": { header: ["gzip", "br"], body: text },
	"/large": { header: "gzip, zstd", body: large },
};
for (const route of Object.values(routes)) {
	route.sent = encode([route.header].flat().join(",").split(","), route.body);
}
const server = createServer((request, response) => {
	const route = routes[request.url];
	response.writeHead(200, { "content-encoding": route.header });
	response.end(route.sent);
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}`;

for (const path of Object.keys(routes)) {
	try {
		const response = await fetch(base + path);
		const bytes = Buffer.from(await response.arrayBuffer());
		const body = bytes.equals(routes[path].body)
			? "decoded"
			: bytes.equals(routes[path].sent)
				? "as sent"
				: "garbled";
		console.log(path, "resolved", body);
	} catch (error) {
		console.log(path, "rejected", error.name, error.message, error.cause?.message);
	}
}
server.close();

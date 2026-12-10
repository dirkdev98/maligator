import http2 from "node:http2";

// Fixture for tests/native/http2-flood-limits.test.ts: h2c servers a raw-frame client
// attacks. `/ok` is answered; every other stream is held open, as a slow handler would.
function server(options) {
	const instance = http2.createServer(options);
	instance.on("stream", (stream, headers) => {
		stream.on("error", () => {});
		if (headers[":path"] === "/ok") {
			stream.respond({ ":status": 200 });
			stream.end("ok");
		}
	});
	instance.on("sessionError", () => {});
	return new Promise((resolve) => {
		instance.listen(0, "127.0.0.1", () => resolve(instance.address().port));
	});
}

const open = await server({});
const limited = await server({ settings: { maxConcurrentStreams: 2 } });
console.log(`PORTS ${open} ${limited}`);

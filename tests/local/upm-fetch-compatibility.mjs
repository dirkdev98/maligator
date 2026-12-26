import http from "node:http";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
// http2 is missing on purpose: a computed name doesn't reach a literal-only built-in.
for (const id of [
	"assert",
	"assert/strict",
	"async_hooks",
	"buffer",
	"child_process",
	"cluster",
	"crypto",
	"diagnostics_channel",
	"dns",
	"domain",
	"events",
	"fs",
	"fs/promises",
	"http",
	"https",
	"inspector",
	"module",
	"net",
	"os",
	"path",
	"perf_hooks",
	"process",
	"querystring",
	"readline",
	"stream",
	"stream/promises",
	"string_decoder",
	"timers/promises",
	"tls",
	"tty",
	"url",
	"util",
	"v8",
	"vm",
	"worker_threads",
	"zlib",
]) {
	const expected = require(id);
	const module = globalThis.process.getBuiltinModule(id);
	if (module !== expected || module !== globalThis.process.getBuiltinModule("node:" + id))
		throw new Error("Builtin alias identity: " + id);
}
if (
	globalThis.process.getBuiltinModule("sqlite") !== undefined ||
	!globalThis.process.getBuiltinModule("node:sqlite")
)
	throw new Error("SQLite requires the node: prefix");
if (globalThis.process.getBuiltinModule("http") !== http)
	throw new Error("Static builtin identity");

let held;
let stage = "listen";
const server = http.createServer((request, response) => {
	if (request.url === "/redirect") {
		response.statusCode = 302;
		response.setHeader("location", "/stream");
		response.end();
	} else if (request.url === "/empty") {
		response.statusCode = 204;
		response.end();
	} else {
		response.statusCode = 200;
		response.write("first");
		held = response;
	}
});

function check(condition, message) {
	if (!condition) throw new Error(message);
}

server.listen(0, "127.0.0.1", async () => {
	try {
		const base = "http://127.0.0.1:" + server.address().port;
		stage = "fetch redirect";
		const response = await fetch(base + "/redirect", {
			signal: AbortSignal.timeout(10000),
		});
		check(
			response.redirected && response.url === base + "/stream",
			"redirect " +
				JSON.stringify([
					response.redirected,
					response.url,
					response.status,
					base,
					response.headers.get("location"),
				]),
		);
		stage = "first reader";
		const reader = response.body.getReader();
		let first = "";
		while (first.length < "first".length) {
			const chunk = await reader.read();
			check(!chunk.done, "stream ended before first write");
			first += Buffer.from(chunk.value).toString();
		}
		check(first === "first", "stream before EOF");
		stage = "bodyUsed";
		check(response.bodyUsed, "disturbed body");
		held.end("last");
		let last = "";
		while (true) {
			const chunk = await reader.read();
			if (chunk.done) break;
			last += Buffer.from(chunk.value).toString();
		}
		check(last === "last", "stream final bytes");
		reader.releaseLock();
		let consumed = false;
		try {
			await response.text();
		} catch (error) {
			consumed = error instanceof TypeError;
		}
		check(consumed, "second body consumption");
		check((await fetch(base + "/empty")).body === null, "empty response");
		stage = "abort request";
		const controller = new AbortController();
		const interrupted = await fetch(base + "/stream", { signal: controller.signal });
		const interruptedReader = interrupted.body.getReader();
		await interruptedReader.read();
		const reason = new Error("abort body");
		controller.abort(reason);
		let aborted = false;
		try {
			await interruptedReader.read();
		} catch (error) {
			aborted = error === reason;
		}
		check(aborted, "abort reason while reading");
		interruptedReader.releaseLock();
		stage = "cancel request";
		const cancelled = await fetch(base + "/stream");
		await cancelled.body.cancel();
		check((await (await fetch("data:,hello")).text()) === "hello", "data fetch");
		console.log("UPM FETCH PASS");
	} catch (error) {
		console.error(stage, error?.name, error?.message, error?.stack);
		globalThis.process.exitCode = 1;
	} finally {
		server.closeAllConnections();
		server.close();
	}
});

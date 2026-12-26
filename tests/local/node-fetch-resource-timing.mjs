import { createServer } from "node:http";
import { PerformanceObserver, PerformanceResourceTiming } from "node:perf_hooks";

const gzipped = Buffer.from("H4sIAAAAAAAAE8tPzFbIH8QYAA0b9B2gAAAA", "base64");
const server = createServer((request, response) => {
	let received = "";
	request.on("data", (chunk) => (received += chunk));
	request.on("end", () => {
		if (request.url === "/gzip") {
			response.writeHead(200, {
				"content-encoding": "gzip",
				"content-type": "text/plain",
			});
			response.end(gzipped);
		} else if (request.url === "/redirect") {
			response
				.writeHead(302, { location: "/plain?from=redirect" })
				.end("moved to the plain route");
		} else if (request.url === "/missing") {
			response.writeHead(404).end("no trees");
		} else {
			response.writeHead(200, { "content-type": "application/json" });
			response.end(JSON.stringify({ tree: "oak", received }));
		}
	});
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const path = (name) => name.replace(/^http:\/\/127\.0\.0\.1:\d+/, "");

// Node reports an entry shortly after the body ends, not synchronously.
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
const observed = [];
const observer = new PerformanceObserver((list) => {
	for (const entry of list.getEntries()) observed.push(path(entry.name));
});
observer.observe({ type: "resource" });

function describe(entry, before, after) {
	const json = entry.toJSON();
	return {
		name: path(entry.name),
		instance: entry instanceof PerformanceResourceTiming,
		keys: Object.keys(json).sort().join(","),
		fixed: [
			entry.entryType,
			entry.initiatorType,
			entry.nextHopProtocol,
			entry.responseStatus,
			entry.encodedBodySize,
			entry.decodedBodySize,
			entry.transferSize,
			entry.contentType,
			entry.contentEncoding,
			entry.deliveryType,
			entry.renderBlockingStatus,
			entry.workerStart,
			entry.firstInterimResponseStart,
		],
		ordered: [
			before <= entry.startTime,
			entry.startTime <= entry.fetchStart,
			entry.fetchStart <= entry.requestStart,
			entry.requestStart <= entry.responseStart,
			entry.responseStart <= entry.responseEnd,
			entry.responseEnd <= after,
			entry.duration === entry.responseEnd - entry.startTime,
			entry.finalResponseHeadersStart === entry.responseStart,
		],
		connection: [
			entry.domainLookupStart,
			entry.domainLookupEnd,
			entry.connectStart,
			entry.connectEnd,
			entry.secureConnectionStart,
		].every((time) => time === entry.fetchStart),
		redirected:
			entry.redirectStart > 0 &&
			entry.redirectStart === entry.startTime &&
			entry.redirectEnd === entry.fetchStart,
	};
}

async function record(path, init, cancelled = false) {
	performance.clearResourceTimings();
	const before = performance.now();
	const response = await fetch(base + path, init);
	await (cancelled ? response.body.cancel() : response.text());
	await settle();
	const after = performance.now();
	const entries = performance.getEntriesByType("resource");
	console.log(path, init?.method ?? "GET", entries.length);
	for (const entry of entries) {
		const described = describe(entry, before, after);
		// How much of a cancelled body arrived first depends on the network.
		if (cancelled) described.fixed.splice(4, 3);
		console.log(JSON.stringify(described));
	}
}

await record("/plain");
await record("/plain", { method: "POST", body: "pine" });
await record("/gzip");
await record("/redirect");
await record("/missing");
await record("/plain", { method: "HEAD" });
await record("/plain", undefined, true);

// Node records the entry once the body is read, however long after it arrived.
performance.clearResourceTimings();
const unread = await fetch(`${base}/gzip`);
const plainUnread = await fetch(`${base}/plain`);
await settle();
console.log("entries before reading", performance.getEntriesByType("resource").length);
await unread.text();
await plainUnread.arrayBuffer();
await settle();
console.log("entries after reading", performance.getEntriesByType("resource").length);

performance.clearResourceTimings();
const closed = createServer();
await new Promise((resolve) => closed.listen(0, "127.0.0.1", resolve));
const closedPort = closed.address().port;
await new Promise((resolve) => closed.close(resolve));
const refused = await fetch(`http://127.0.0.1:${closedPort}/`).catch(
	(error) => error.name,
);
const aborted = await fetch(`${base}/plain`, { signal: AbortSignal.abort() }).catch(
	(error) => error.name,
);
await settle();
console.log("failures", refused, aborted);
for (const entry of performance.getEntriesByType("resource")) {
	console.log(
		JSON.stringify([
			path(entry.name),
			entry.responseStatus,
			entry.requestStart,
			entry.responseStart,
			entry.domainLookupStart,
			entry.nextHopProtocol,
			entry.transferSize,
			entry.fetchStart === entry.startTime,
			entry.responseEnd >= entry.startTime,
		]),
	);
}
console.log("observed", JSON.stringify(observed));
observer.disconnect();
server.close();

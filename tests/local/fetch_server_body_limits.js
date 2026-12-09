import { serve } from "maligator:http";

// Fixture for the maligator:http request-body cap and Expect regressions
// (tests/native/fetch-hardening.test.ts). The main server's own cap is tiny so its
// bodies stay small; the others are reached through the ports it serves.
function attempt(maxRequestBodySize) {
	try {
		void serve({
			port: 0,
			maxRequestBodySize,
			fetch: () => new Response("unused"),
		}).close();
		return "accepted";
	} catch (error) {
		return error.name;
	}
}

const validation = [
	-1,
	"1024",
	1.5,
	Number.NaN,
	Number.NEGATIVE_INFINITY,
	0,
	Number.POSITIVE_INFINITY,
]
	.map(attempt)
	.join(",");

async function measure(request) {
	const buffer = await request.arrayBuffer();
	return new Response("len=" + buffer.byteLength);
}

const defaults = serve({ port: 0, fetch: measure });
const raised = serve({ port: 0, maxRequestBodySize: 17_500_000, fetch: measure });
const unlimited = serve({
	port: 0,
	maxRequestBodySize: Number.POSITIVE_INFINITY,
	fetch: measure,
});
const small = serve({
	port: 0,
	maxRequestBodySize: 1024,
	fetch(request) {
		const path = request.url.slice(request.url.indexOf("/", "http://".length));
		if (path === "/ports") {
			return Response.json({
				defaults: defaults.port,
				raised: raised.port,
				unlimited: unlimited.port,
			});
		}
		if (path === "/validation") return new Response(validation);
		return measure(request);
	},
});
console.log("PORT " + small.port);

import { serve } from "maligator:http";

// Fixture for the maligator:http serve hardening regressions (tests/native/fetch-hardening.test.ts).
// Every route is deliberately boring: the assertions live on the wire, not here.
// "İ" narrowed to a byte is "0", so this hostname must be refused rather than bind 0.0.0.0.
let hostnameRefusal = "accepted";
try {
	void serve({
		hostname: "\u0130.0.0.0",
		port: 0,
		fetch: () => new Response(""),
	}).close();
} catch (error) {
	hostnameRefusal = error.name;
}

const server = serve({
	port: 0,
	async fetch(request) {
		const path = request.url.slice(request.url.indexOf("/", "http://".length));

		if (path === "/hostname-refusal") {
			return new Response(hostnameRefusal);
		}

		// Echo the composed absolute URL verbatim so the test can compare it against
		// the exact bytes it sent — a truncated or over-read URL fails the compare.
		if (path.startsWith("/url")) {
			return new Response(request.url);
		}
		if (path.startsWith("/len")) {
			const buffer = await request.arrayBuffer();
			return new Response("len=" + buffer.byteLength);
		}
		if (path === "/head") {
			return new Response("headbody");
		}
		// A HEAD or 304 answer describes the GET representation without carrying it.
		if (path === "/declared-length") {
			return new Response(null, { headers: { "content-length": "12345" } });
		}
		if (path === "/malformed-length") {
			return new Response(null, { headers: { "content-length": "12345, 12345" } });
		}
		if (path === "/not-modified-length") {
			return new Response(null, { status: 304, headers: { "content-length": "8" } });
		}
		if (path === "/no-content") {
			return new Response(null, { status: 204 });
		}
		if (path === "/not-modified") {
			return new Response(null, { status: 304 });
		}
		// A network-error Response has status 0 and is not serializable onto a wire.
		if (path === "/network-error") {
			return Response.error();
		}
		// A handler that only settles after an await: the peer may be long gone by
		// the time the promise resolves.
		if (path === "/slow") {
			await new Promise((resolve) => setTimeout(resolve, 40));
			return new Response("slow");
		}
		return new Response("ok");
	},
});
console.log("PORT " + server.port);

import { serve } from "maligator:http";

const retainRequest = process.env.FETCH_RETAIN_REQUEST === "1";
let retained;

// Sync-handler variant (no async/await) to isolate whether the STRESS segfault is
// in the fetch server code or the pre-existing async-frame rooting gap.
const server = serve({
	hostname: "127.0.0.1",
	port: 0,
	fetch(request) {
		if (retainRequest) {
			if (retained === undefined) {
				retained = request;
				return new Response("saved");
			}
			return Response.json({
				method: retained.method,
				url: retained.url,
				header: retained.headers.get("x-original"),
				aborted: retained.signal.aborted,
			});
		}
		if (request.url.endsWith("/created")) {
			return new Response("made", { status: 201 });
		}
		if (request.url.endsWith("/custom-reason")) {
			return new Response("custom", { status: 299, statusText: "All Fine" });
		}
		if (request.url.includes("/status/")) {
			return new Response("status", { status: Number(request.url.split("/status/")[1]) });
		}
		if (request.url.endsWith("/json")) {
			return new Response('{"ok":true}', {
				headers: { "content-type": "application/json" },
			});
		}
		if (request.url.endsWith("/echo")) {
			return new Response(request.headers.get("x-test") || "none");
		}
		if (request.url.endsWith("/latin1")) {
			return new Response(null, {
				statusText: "Déjà vu",
				headers: { "x-latin1": "café".repeat(128) },
			});
		}
		if (request.url.endsWith("/cookies")) {
			const response = new Response("cookies", {
				headers: { "set-cookie": "old=0; Path=/" },
			});
			response.headers.set("set-cookie", "a=1; Path=/");
			response.headers.append("set-cookie", "b=2; Path=/");
			return response;
		}
		if (request.url.endsWith("/binary")) {
			// Binary Response body exercises the BufferSource path under STRESS.
			return new Response(new Uint8Array([1, 2, 3, 4, 5]), {
				headers: { "content-type": "application/octet-stream" },
			});
		}
		if (request.url.endsWith("/rjson")) {
			// Response.json exercises stringify + body + headers alloc under STRESS.
			return Response.json({ ok: true, n: 42 });
		}
		return new Response("hello " + request.method + " " + request.url);
	},
});

console.log("PORT " + server.port);

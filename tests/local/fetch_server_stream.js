import { serve } from "maligator:http";

// Fixture for streamed maligator:http bodies (tests/native/fetch-stream.test.ts).
// Handlers avoid async functions so the same binary also runs under GC stress.
const encoder = new TextEncoder();
let release = () => {};
let cancelled = false;
let cappedFailure = "";

function streamOf(...parts) {
	return new ReadableStream({
		start(controller) {
			for (const part of parts) controller.enqueue(encoder.encode(part));
			controller.close();
		},
	});
}

function gated() {
	const opened = new Promise((resolve) => {
		release = resolve;
	});
	let step = 0;
	return new ReadableStream({
		pull(controller) {
			if (step++ === 0) {
				controller.enqueue(encoder.encode("first;"));
				return;
			}
			return opened.then(() => {
				controller.enqueue(encoder.encode("second"));
				controller.close();
			});
		},
	});
}

function endless() {
	cancelled = false;
	const chunk = new Uint8Array(16384).fill(0x65);
	return new ReadableStream({
		pull(controller) {
			controller.enqueue(chunk.slice());
		},
		cancel() {
			cancelled = true;
		},
	});
}

function countBytes(body) {
	const reader = body.getReader();
	let total = 0;
	const next = () =>
		reader.read().then(({ done, value }) => {
			if (done) return total;
			total += value.byteLength;
			return next();
		});
	return next();
}

const capped = serve({
	port: 0,
	maxRequestBodySize: 1024,
	fetch(request) {
		return countBytes(request.body).then(
			(total) => new Response("len=" + total),
			(error) => {
				cappedFailure = error.name;
				return new Response("failed");
			},
		);
	},
});

const server = serve({
	port: 0,
	fetch(request) {
		const path = request.url.slice(request.url.indexOf("/", "http://".length));
		switch (path) {
			case "/ports":
				return Response.json({ capped: capped.port });
			case "/capped-failure":
				return new Response(cappedFailure);
			case "/gated":
				return new Response(gated(), {
					headers: { "content-type": "text/event-stream" },
				});
			case "/release":
				release();
				return new Response("released");
			case "/stream":
				return new Response(streamOf("ab", "cd"));
			case "/echo":
				return new Response(request.body);
			case "/count":
				return countBytes(request.body).then((total) => new Response("len=" + total));
			case "/clone": {
				const copy = request.clone();
				return Promise.all([request.text(), copy.text()]).then(
					([first, second]) => new Response(first + "|" + second),
				);
			}
			case "/ignore":
				return new Response("ignored");
			case "/endless":
				return new Response(endless());
			case "/cancelled":
				return new Response(String(cancelled));
			case "/declared":
				return new Response(streamOf("01234", "56789"), {
					headers: { "content-length": "10" },
				});
			case "/short":
				return new Response(streamOf("0123"), {
					headers: { "content-length": "10" },
				});
			case "/broken": {
				const stream = new ReadableStream({
					start(controller) {
						controller.enqueue(encoder.encode("partial"));
					},
					pull(controller) {
						controller.error(new Error("broken"));
					},
				});
				return new Response(stream);
			}
			default:
				return new Response("unknown " + path, { status: 404 });
		}
	},
});

console.log("PORT " + server.port);

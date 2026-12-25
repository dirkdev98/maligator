import type { Handler } from "maligator:http";
import { fetch } from "maligator:internal/fetch";

export { fetch };

// The fetch client decodes and frames bodies itself, so these describe the upstream
// message rather than the one the server sends.
const upstreamOnly = new Set([
	"connection",
	"content-encoding",
	"content-length",
	"keep-alive",
	"transfer-encoding",
]);

export function proxy(target: string): Handler {
	const base = new URL(target);
	return async (request: Request) => {
		const url = new URL(request.url);
		// A streamed body needs duplex "half", which TypeScript's RequestInit omits.
		const init: RequestInit & { duplex: "half" } = {
			method: request.method,
			headers: request.headers,
			body: request.body,
			duplex: "half",
			redirect: "manual",
		};
		const upstream = await fetch(new URL(url.pathname + url.search, base), init);
		const headers = new Headers();
		upstream.headers.forEach((value, name) => {
			if (!upstreamOnly.has(name)) headers.append(name, value);
		});
		return new Response(upstream.body, {
			status: upstream.status,
			statusText: upstream.statusText,
			headers,
		});
	};
}

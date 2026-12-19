export interface ExplorerAsset {
	url: string;
	file: string;
	type: string;
	bytes: number;
	digest: string;
}

export interface SiteResource {
	content: string | Uint8Array<ArrayBuffer>;
	type: string;
	etag?: string;
	bytes?: number;
	documentation?: boolean;
}

export function siteResponse(
	request: Request,
	resources: ReadonlyMap<string, SiteResource>,
): Response {
	let pathname = new URL(request.url).pathname;
	if (pathname === "/index.html") pathname = "/";
	if (pathname === "/compatibility.html") pathname = "/compatibility";
	if (pathname.endsWith("/") && pathname !== "/") pathname = pathname.slice(0, -1);
	if (
		pathname.endsWith(".html") &&
		(pathname === "/docs.html" ||
			pathname === "/api.html" ||
			pathname === "/guides.html" ||
			pathname.startsWith("/docs/") ||
			pathname.startsWith("/api/") ||
			pathname.startsWith("/guides/"))
	)
		pathname = pathname.slice(0, -5);
	const resource = resources.get(pathname);
	if (resource === undefined)
		return new Response(request.method === "HEAD" ? null : "Not found", { status: 404 });
	if (request.method !== "GET" && request.method !== "HEAD")
		return new Response("Method not allowed", {
			status: 405,
			headers: { Allow: "GET, HEAD" },
		});
	const headers = new Headers({
		"Content-Type": resource.type,
		"Cache-Control": "public, max-age=0, must-revalidate",
		"Referrer-Policy": "no-referrer",
		"X-Content-Type-Options": "nosniff",
		"Content-Security-Policy": resource.documentation
			? "default-src 'none'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
			: "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
	});
	if (resource.etag !== undefined) {
		headers.set("ETag", resource.etag);
		const validators = request.headers
			.get("If-None-Match")
			?.split(",")
			.map((value) => {
				const tag = value.trim();
				return tag.startsWith("W/") ? tag.slice(2) : tag;
			});
		if (validators?.some((value) => value === "*" || value === resource.etag))
			return new Response(null, { status: 304, headers });
	}
	if (resource.bytes !== undefined) headers.set("Content-Length", String(resource.bytes));
	// The server suppresses HEAD bodies while deriving their GET-equivalent length.
	return new Response(resource.content, { headers });
}

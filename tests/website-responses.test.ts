import { describe, expect, it } from "vitest";
import { siteResponse } from "../website/responses.ts";
import type { SiteResource } from "../website/responses.ts";

const resources = new Map<string, SiteResource>([
	["/", { content: "<h1>Overview</h1>", type: "text/html" }],
	[
		"/api/application",
		{
			content: "ready()",
			type: "text/html",
			etag: '"abc"',
			bytes: 7,
			documentation: true,
		},
	],
	[
		"/api/application.md",
		{ content: "# ready", type: "text/markdown", documentation: true },
	],
]);
const documentationUrl = "http://localhost/api/application";

describe("website asset responses", () => {
	it("serves documentation aliases, Markdown, and same-origin search with a narrow CSP", async () => {
		for (const route of [
			"/api/application",
			"/api/application/",
			"/api/application.html",
		]) {
			const response = siteResponse(new Request(`http://localhost${route}`), resources);
			expect(await response.text()).toBe("ready()");
			const policy = response.headers.get("Content-Security-Policy")!;
			expect(policy).toContain("script-src 'self' 'wasm-unsafe-eval'");
			expect(policy).toContain("connect-src 'self'");
			expect(policy).not.toContain("script-src 'unsafe-inline'");
			expect(policy).not.toContain("'unsafe-eval'");
		}
		const markdown = siteResponse(
			new Request("http://localhost/api/application.md"),
			resources,
		);
		expect(markdown.headers.get("Content-Type")).toBe("text/markdown");
		expect(await markdown.text()).toBe("# ready");
	});
	it("returns the same headers for documentation GET and HEAD requests", () => {
		const get = siteResponse(new Request(documentationUrl), resources);
		const head = siteResponse(
			new Request(documentationUrl, { method: "HEAD" }),
			resources,
		);
		expect(head.status).toBe(200);
		expect(Array.from(head.headers)).toEqual(Array.from(get.headers));
	});
	it("returns 304 when a documentation validator matches", async () => {
		const get = siteResponse(new Request(documentationUrl), resources);
		const etag = get.headers.get("ETag");
		expect(etag).toBe('"abc"');
		const cached = siteResponse(
			new Request(documentationUrl, {
				headers: { "If-None-Match": `"other", W/${etag}` },
			}),
			resources,
		);
		expect(cached.status).toBe(304);
		expect(await cached.text()).toBe("");
	});
	it("returns 404 for an unmapped resource", () => {
		const response = siteResponse(
			new Request("http://localhost/api/unlisted"),
			resources,
		);
		expect(response.status).toBe(404);
	});
	it("rejects write methods for site resources", () => {
		const post = siteResponse(
			new Request(documentationUrl, { method: "POST" }),
			resources,
		);
		expect(post.status).toBe(405);
		expect(post.headers.get("Allow")).toBe("GET, HEAD");
	});
	it("allows embedded images on the overview page", () => {
		const response = siteResponse(new Request("http://localhost/"), resources);
		expect(response.headers.get("Content-Security-Policy")).toContain(
			"img-src 'self' data:",
		);
	});
});

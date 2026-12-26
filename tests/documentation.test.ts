import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../src/build-config-values.ts";
/* oxlint-disable import/no-commonjs -- The catalog names its public export array exports. */
import { PLATFORM_MODULES } from "../src/platform/catalog.ts";
import { documentationModel } from "../website/docs/model.ts";
import { renderDocumentation } from "../website/docs/render.ts";

function renderPage(url: string): string {
	const { pages, symbols } = documentationModel();
	return renderDocumentation(
		pages.find((page) => page.url === url)!,
		symbols,
		"test",
		"HEAD",
	);
}

function linkUrls(html: string): Array<string> {
	return Array.from(html.matchAll(/<a\b[^>]*\bhref="([^"]+)"/g), (match) => match[1]!);
}

describe("public documentation contracts", () => {
	it("indexes padded, grouped and argument-bearing CLI flags under their commands", () => {
		const { symbols } = documentationModel();
		expect(symbols).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ name: "--production", url: "/api/cli#build" }),
				expect.objectContaining({ name: "--artifact", url: "/api/cli#build" }),
				expect.objectContaining({ name: "--no-cache", url: "/api/cli#build" }),
				expect.objectContaining({
					name: "--jobs",
					signature: "--jobs <count>",
					url: "/api/cli#compile",
				}),
			]),
		);
	});

	it("resolves every fragment link in the API index article to a published heading", () => {
		const { pages, symbols } = documentationModel();
		const rendered = new Map(
			pages.map((page) => [page.url, renderDocumentation(page, symbols, "test", "HEAD")]),
		);
		const article = rendered
			.get("/api")!
			.match(/<article\b[^>]*>([\s\S]*?)<\/article>/)![1]!;
		const indexUrl = new URL("https://maligator.ddv.tools/api");
		const fragments = linkUrls(article)
			.map((href) => new URL(href.replaceAll("&amp;", "&"), indexUrl))
			.filter(({ origin, hash }) => origin === indexUrl.origin && hash !== "");
		expect(fragments.length).toBeGreaterThan(0);
		for (const { href, pathname, hash } of fragments) {
			const headings = Array.from(
				rendered.get(pathname)?.matchAll(/<h[1-6]\b[^>]*\bid="([^"]+)"/g) ?? [],
				(match) => match[1],
			);
			expect(headings, href).toContain(decodeURIComponent(hash.slice(1)));
		}
	});

	it("documents the actual resolved build defaults", () => {
		const defaults = resolveBuildConfig({});
		const { symbols } = documentationModel();
		const documented = symbols.filter(
			(entry) => entry.module === "@maligator/cli" && entry.default !== undefined,
		);
		expect(documented.map(({ name }) => name)).toEqual(
			expect.arrayContaining(["modules.conditions", "engine.primordials", "engine.eval"]),
		);
		for (const symbol of documented) {
			let actual: unknown = defaults;
			for (const key of symbol.name.split("."))
				actual = (actual as Record<string, unknown>)[key];
			expect(actual, symbol.name).toEqual(JSON.parse(symbol.default!));
		}
	});
	it("exposes every public catalog export and excludes internal modules", () => {
		const { pages, symbols } = documentationModel();
		for (const module of PLATFORM_MODULES.filter((entry) => !entry.internal)) {
			const page = pages.find(
				(entry) => entry.url === `/api/${module.id.slice("maligator:".length)}`,
			)!;
			const html = renderDocumentation(page, symbols, "test", "HEAD");
			expect(page.title).toBe(module.id);
			for (const entry of module.exports) expect(html).toContain(`id="${entry.name}"`);
			const anchors = Array.from(html.matchAll(/id="([^"]+)"/g), (match) => match[1]);
			expect(new Set(anchors).size, module.id).toBe(anchors.length);
		}
		expect(symbols.some((entry) => entry.module.includes("internal"))).toBe(false);
		expect(symbols.find((entry) => entry.name === "WorkerPool.run")?.url).toBe(
			"/api/workers#WorkerPool.run",
		);
		expect(symbols.find((entry) => entry.name === "serveAsset")?.url).toBe(
			"/api/http#serveAsset",
		);
	});
	it("lists the same ordered guide and API groups in navigation and indexes", () => {
		const guideIndex = renderPage("/guides");
		const referenceIndex = renderPage("/api");
		const navigation = guideIndex.match(
			/<nav aria-label="Documentation topics">([\s\S]*?)<\/nav>/,
		)![1]!;
		const groups = (section: "guides" | "api") =>
			Array.from(
				navigation.matchAll(
					/role="group" aria-label="([^"]+)"[^>]*><p>[^<]+<\/p><a href="([^"]+)"/g,
				),
				([, label, href]) => ({ label, href }),
			)
				.filter(({ href }) => href?.startsWith(`/${section}/`))
				.map(({ label }) => label);
		const article = (html: string) =>
			html.match(/<article\b[^>]*>([\s\S]*?)<\/article>/)![1]!;
		const headings = (html: string) =>
			Array.from(html.matchAll(/<h[2-6]\b[^>]*>([\s\S]*?)<\/h[2-6]>/g), ([, title]) =>
				title!.replace(/<[^>]+>/g, ""),
			);
		const guideArticle = article(guideIndex);
		const referenceArticle = article(referenceIndex);
		const guideLabels = groups("guides");
		const referenceLabels = groups("api");
		expect(guideLabels.length).toBeGreaterThan(0);
		expect(referenceLabels.length).toBeGreaterThan(0);
		expect(headings(guideArticle)).toEqual(guideLabels);
		expect(headings(referenceArticle).slice(0, referenceLabels.length)).toEqual(
			referenceLabels,
		);
		const guideLinks = (html: string) =>
			linkUrls(html).filter((url) => url.startsWith("/guides/"));
		const referenceLinks = (html: string) =>
			linkUrls(html).filter((url) => url.startsWith("/api/") && !url.includes("#"));
		expect(guideLinks(guideArticle)).toEqual(guideLinks(navigation));
		expect(referenceLinks(referenceArticle)).toEqual(referenceLinks(navigation));
	});
	it("continues the guide sequence across groups and leaves out compiler contributions", () => {
		const sequence = (url: string) =>
			renderPage(url).match(
				/<nav[^>]*aria-label="Guide sequence">([\s\S]*?)<\/nav>/,
			)?.[1];
		expect(linkUrls(sequence("/guides/testing")!)).toEqual([
			"/guides/development",
			"/guides/build-configuration",
		]);
		expect(linkUrls(sequence("/guides/build-configuration")!)).toEqual([
			"/guides/testing",
			"/guides/assets",
		]);
		expect(linkUrls(sequence("/guides/troubleshooting")!)).toEqual([
			"/guides/c-libraries/values",
		]);
		expect(sequence("/guides/contributing")).toBeUndefined();
		expect(
			linkUrls(renderPage("/docs").match(/<article\b[^>]*>([\s\S]*?)<\/article>/)![1]!),
		).toContain("/guides/contributing");
	});
	it("routes configuration and library contract symbols to their own pages", () => {
		const { pages, symbols } = documentationModel();
		const renderReference = (url: string) =>
			renderDocumentation(
				pages.find((page) => page.url === url)!,
				symbols,
				"test",
				"HEAD",
			);
		for (const [route, names] of [
			["/api/build", ["defineBuild", "engine.eval", "MaligatorFfiLibrary.contract"]],
			[
				"/api/library",
				[
					"defineLibrary",
					"MaligatorLibraryContract.headers",
					"MaligatorFfiHandle.destroy.success",
					"MaligatorFfiFieldFacts",
				],
			],
		] as const) {
			const html = renderReference(route);
			for (const name of names) {
				expect(
					symbols.filter((symbol) => symbol.name === name).map((symbol) => symbol.url),
				).toEqual([`${route}#${name}`]);
				expect(html).toContain(`id="${name}"`);
			}
		}
		expect(linkUrls(renderReference("/api/build"))).toContain(
			"/api/library#defineLibrary",
		);
	});
	it("uses the same maintained worker example in guides and reference", () => {
		const { pages, symbols } = documentationModel();
		const guide = pages.find((entry) => entry.url === "/guides/workers")!;
		const reference = pages.find((entry) => entry.url === "/api/workers")!;
		const html = renderDocumentation(guide, symbols, "test", "HEAD");
		expect(reference.markdown).toContain(
			guide.markdown.match(/```typescript pool.ts\n([\s\S]+?)\n```/)![1],
		);
		expect(html).toContain("pool.ts");
	});
	it("resolves links from declaration hovers to published pages and symbols", () => {
		const { pages, symbols } = documentationModel();
		for (const source of ["src/public-api.d.ts", "src/workers-api.d.ts"]) {
			const links = [
				...readFileSync(source, "utf8").matchAll(
					/https:\/\/maligator.ddv.tools([^\s*]+)/g,
				),
			];
			expect(links.length, source).toBeGreaterThan(0);
			for (const match of links) {
				const [route, anchor] = match[1]!.split("#");
				const page = pages.find((entry) => entry.url === route)!;
				expect(page, match[0]).toBeDefined();
				if (anchor)
					expect(renderDocumentation(page, symbols, "test", "HEAD")).toContain(
						`id="${anchor}"`,
					);
			}
		}
	});
});

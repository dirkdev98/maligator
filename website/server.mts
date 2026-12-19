import { embedDirectory, embedFile } from "maligator:assets";
import { serve } from "maligator:http";
import { siteResponse } from "./responses.ts";
import type { ExplorerAsset, SiteResource } from "./responses.ts";

const documentation = embedDirectory("maligator-site:documentation");
const documentationFile = (path: string) => {
	const file = documentation.get(path);
	if (file === undefined) throw new Error(`The site build did not produce ${path}`);
	return file;
};

const pages = new Map<string, SiteResource>([
	[
		"/.well-known/maligator-site.json",
		{
			content: embedFile("../.cache/website-build/deployment.json").text(),
			type: "application/json",
		},
	],
	[
		"/favicon.ico",
		{ content: embedFile("./favicon.ico").bytes(), type: "image/vnd.microsoft.icon" },
	],
	[
		"/favicon-32x32.png",
		{ content: embedFile("./favicon-32x32.png").bytes(), type: "image/png" },
	],
	[
		"/apple-touch-icon.png",
		{ content: embedFile("./apple-touch-icon.png").bytes(), type: "image/png" },
	],
	["/", { content: embedFile("./index.html").text(), type: "text/html; charset=utf-8" }],
	[
		"/compatibility",
		{
			content: embedFile("./compatibility.html").text(),
			type: "text/html; charset=utf-8",
		},
	],
]);
for (const asset of documentationFile("manifest.json").json() as Array<ExplorerAsset>) {
	pages.set(asset.url, {
		content: documentationFile(asset.file).bytes(),
		type: asset.type,
		bytes: asset.bytes,
		etag: `"${asset.digest}"`,
		documentation: true,
	});
}
const hostname = process.env.SITE_HOST ?? "0.0.0.0";
const port = Number(process.env.PORT ?? "3000");
const server = serve({
	hostname,
	port,
	fetch: (request) => siteResponse(request, pages),
});

// oxlint-disable-next-line no-console -- The standalone server needs one startup status line.
console.log(`Maligator site listening on http://${hostname}:${server.port}`);

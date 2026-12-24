import { execFileSync } from "node:child_process";
import { hash } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import * as path from "node:path";

export interface LocalRegistry {
	readonly url: string;
	/** The names of the packages whose metadata was asked for, in order. */
	readonly requests: ReadonlyArray<string>;
	close(): Promise<void>;
}

/**
 * Serves npm tarballs on this machine, as the npm registry would once they are
 * published, so that package managers install the files of a release without a network.
 */
export async function serveTarballs(
	tarballs: ReadonlyArray<string>,
): Promise<LocalRegistry> {
	const packages = new Map(
		tarballs.map((tarball) => {
			const manifest = JSON.parse(
				execFileSync("tar", ["-xOzf", tarball, "package/package.json"], {
					encoding: "utf8",
				}),
			) as { name: string; version: string };
			return [manifest.name, { tarball, manifest }] as const;
		}),
	);
	const requests: Array<string> = [];
	const server = createServer((request, response) => {
		const pathname = decodeURIComponent(new URL(request.url!, url).pathname).slice(1);
		const file = tarballs.find((tarball) => pathname === `-/${path.basename(tarball)}`);
		if (file !== undefined) {
			response.setHeader("content-type", "application/octet-stream");
			response.end(readFileSync(file));
			return;
		}
		requests.push(pathname);
		const found = packages.get(pathname);
		response.setHeader("content-type", "application/json");
		if (found === undefined) {
			response.statusCode = 404;
			response.end('{ "error": "not found" }');
			return;
		}
		const { manifest, tarball } = found;
		const bytes = readFileSync(tarball);
		// Old enough for package managers that hold new releases back.
		const published = "2020-01-01T00:00:00.000Z";
		response.end(
			JSON.stringify({
				name: manifest.name,
				"dist-tags": { latest: manifest.version, alpha: manifest.version },
				time: { created: published, modified: published, [manifest.version]: published },
				versions: {
					[manifest.version]: {
						...manifest,
						dist: {
							tarball: `${url}-/${path.basename(tarball)}`,
							shasum: hash("sha1", bytes),
							integrity: `sha512-${hash("sha512", bytes, "base64")}`,
						},
					},
				},
			}),
		);
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
	return {
		url,
		requests,
		close: async () => {
			const closed = once(server, "close");
			server.close();
			server.closeAllConnections();
			await closed;
		},
	};
}

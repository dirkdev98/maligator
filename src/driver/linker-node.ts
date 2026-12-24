import * as path from "node:path";
import { maligatorCacheDirectory } from "../cache-root.ts";
import { linkerDownload, linkerHost } from "../linker-release.ts";
import { installPinnedDownload } from "../toolchain-fetch.ts";

/** The linker a build runs, by its path and the digest that keys what it links. */
export interface Linker {
	readonly path: string;
	readonly digest: string;
}

const checkout = path.resolve(import.meta.dirname, "../..");
let linker: Linker | undefined;

/**
 * A checkout downloads the published linker once, next to its other build output, so
 * commands with a cache of their own share it.
 */
export function pinnedLinker(): Linker {
	if (linker === undefined) {
		const download = linkerDownload(linkerHost(), path.join(checkout, ".cache/linker"));
		installPinnedDownload(download, maligatorCacheDirectory());
		linker = { path: download.executable, digest: download.sha256 };
	}
	return linker;
}

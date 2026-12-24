import * as path from "node:path";
import { maligatorCacheDirectory } from "../cache-root.ts";
import { LINKER_DIGESTS, linkerDownload, linkerHost } from "../linker-release.ts";
import { installPinnedDownload } from "../toolchain-fetch.ts";

/** The linker a build runs. */
export interface Linker {
	readonly path: string;
	/** Of the executable; it keys what the linker links. */
	readonly digest: string;
	/** Says what brings a missing or damaged one back. */
	readonly remedy: () => string;
}

const checkout = path.resolve(import.meta.dirname, "../..");
let linker: Linker | undefined;

/**
 * A checkout downloads the published linker once, next to its other build output, so
 * commands with a cache of their own share it.
 */
export function pinnedLinker(): Linker {
	if (linker === undefined) {
		const host = linkerHost();
		const download = linkerDownload(host, path.join(checkout, ".cache/linker"));
		installPinnedDownload(download, maligatorCacheDirectory());
		linker = {
			path: download.executable,
			digest: LINKER_DIGESTS[host].executable,
			remedy: () => `delete ${download.directory} and build again`,
		};
	}
	return linker;
}

import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { embedDirectory } from "maligator:assets";
import type { EmbeddedFile } from "maligator:assets";
import { compilerIdentity } from "maligator:compiler-identity";

/**
 * What the compiled driver would read from the checkout it was built from, embedded
 * so that a copy installed anywhere reads no checkout. The Node-hosted driver reads
 * its checkout instead (`embedded-node.ts`).
 */
export const embeddedCompilerIdentity: string | undefined = compilerIdentity;

/**
 * The library sources the driver compiles into programs: the platform source modules,
 * the pool worker, the source-based `node:` modules and what a definition program adds
 * to a build config, with the package.json files that set their module type. A new
 * library source directory belongs here too.
 */
const librarySources = embedDirectory("..", {
	include: [
		"assets/**",
		"definition-program/**",
		"fs/**",
		"http/**",
		"http2/**",
		"workers/**",
		"testing/package.json",
		"testing/node-test.ts",
		"testing/node-test-surface.generated.ts",
		"testing/runtime.mjs",
	],
});
const libraryRoot = fileURLToPath(new URL("../", import.meta.url));
let libraryFiles: Map<string, EmbeddedFile> | undefined;

/**
 * The embedded library source at `file`, by the path it had when this driver was
 * built, once the checkout it was built from is gone. Programs then get the module ids
 * the Node-hosted driver gives them, so both build the same executable.
 * While that source directory exists, the driver reads it as the Node-hosted driver
 * does: a self-build of an edited checkout embeds the edited library, and no path has
 * two contents in one build. The directory is checked once per process.
 */
export function embeddedLibrarySource(file: string): EmbeddedFile | undefined {
	if (!file.startsWith(libraryRoot)) return undefined;
	libraryFiles ??= existsSync(libraryRoot)
		? new Map()
		: new Map(
				librarySources.files().map((member) => [libraryRoot + member.path, member]),
			);
	return libraryFiles.get(file);
}

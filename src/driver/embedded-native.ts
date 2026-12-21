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
 * the pool worker and the source-based `node:` modules, with the package.json files
 * that set their module type. A new library source directory belongs here too.
 */
const librarySources = embedDirectory("..", {
	include: [
		"assets/**",
		"fs/**",
		"http/**",
		"http2/**",
		"workers/**",
		"testing/package.json",
		"testing/node-test.ts",
		"testing/runtime.mjs",
	],
});
const libraryRoot = fileURLToPath(new URL("../", import.meta.url));
let libraryFiles: Map<string, EmbeddedFile> | undefined;

/**
 * The embedded library source at `file`, by the path it had when this driver was
 * built. Programs then get the module ids the Node-hosted driver gives them, so both
 * build the same executable.
 */
export function embeddedLibrarySource(file: string): EmbeddedFile | undefined {
	if (!file.startsWith(libraryRoot)) return undefined;
	libraryFiles ??= new Map(
		librarySources.files().map((member) => [libraryRoot + member.path, member]),
	);
	return libraryFiles.get(file);
}

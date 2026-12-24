import { hash } from "node:crypto";
import * as path from "node:path";
import { embeddedCompilerIdentity } from "#driver/embedded";
import { artifactProducer } from "../artifact-store.ts";
import { maligatorCacheDirectory } from "../cache-root.ts";
import { hashDirectoryTreesCached } from "../file-tree.ts";

let implementationDigest: string | undefined;

/**
 * The cache producer of an FFI record. Header models and binding units are derived by
 * this directory's code, so its source digest retires their records whenever that code
 * changes, also between two builds of one version in a checkout. An installed CLI has
 * no sources, and its compiler's identity covers this directory.
 */
export function ffiProducerIdentity(
	stage:
		| "ffi-header-model"
		| "ffi-source-files"
		| "ffi-discovery"
		| "ffi-glibc"
		| "ffi-object"
		| "ffi-binding",
	protocol: number,
): string {
	const directory = import.meta.dirname;
	implementationDigest ??=
		embeddedCompilerIdentity ??
		hashDirectoryTreesCached(
			{
				root: directory,
				directories: [directory],
				include: (entry) => entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts"),
			},
			path.join(
				maligatorCacheDirectory(),
				"source-digests",
				`ffi-${hash("sha256", directory, "hex").slice(0, 20)}.json`,
			),
			"ffi-implementation-v1",
		).digest;
	return artifactProducer(stage, protocol, implementationDigest);
}

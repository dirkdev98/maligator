import type { RunManifest } from "../manifest.ts";

type SourceIdentity = Pick<RunManifest, "compiler" | "revision" | "dirtyDigest">;

/** Recheck working-tree inputs even when the process has memoized the compiler digest. */
export function sameColumnCompiler(
	before: SourceIdentity,
	after: SourceIdentity,
): boolean {
	return (
		before.compiler !== "unknown" &&
		before.compiler === after.compiler &&
		before.revision === after.revision &&
		before.dirtyDigest === after.dirtyDigest
	);
}

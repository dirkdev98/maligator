import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import * as path from "node:path";
import { repositoryRoot } from "../manifest.ts";

/** The last revision with the complete legacy compiler, the behaviour reference for every control. */
export const legacyRevision = "2fcc73ad99e5660bb6642937b50b26bb2f6bdbe1";

export const defaultLegacyTree = path.join(
	repositoryRoot,
	".cache",
	"poc",
	"legacy",
	"tree",
);

/**
 * Exports the legacy revision outside the prototype, once. The export shares the
 * checkout's node_modules, whose lockfile matches the legacy revision's. Controls load
 * the legacy compiler only from this tree, by path at run time, so nothing in the
 * prototype can import it.
 */
export function ensureLegacyTree(tree = defaultLegacyTree): string {
	const root = path.resolve(tree);
	if (
		existsSync(path.join(root, "src", "compiler")) &&
		existsSync(path.join(root, "node_modules"))
	) {
		return root;
	}
	if (existsSync(root) && readdirSync(root).length > 0) {
		throw new Error(
			`${root} exists but is not a complete legacy export; remove it first`,
		);
	}
	mkdirSync(root, { recursive: true });
	try {
		execFileSync(
			"/bin/sh",
			["-c", 'git archive "$1" | tar -x -C "$2"', "export", legacyRevision, root],
			{
				cwd: repositoryRoot,
				stdio: ["ignore", "inherit", "inherit"],
			},
		);
		symlinkSync(
			path.join(repositoryRoot, "node_modules"),
			path.join(root, "node_modules"),
			"dir",
		);
	} catch (error) {
		rmSync(root, { recursive: true, force: true });
		throw error;
	}
	return root;
}

/** Reads `--tree=<path>`, defaulting to the shared export under `.cache/poc/legacy/tree`. */
export function legacyTreeFlag(): string {
	const raw = process.argv.find((argument) => argument.startsWith("--tree="));
	return ensureLegacyTree(
		raw === undefined ? defaultLegacyTree : raw.slice("--tree=".length),
	);
}

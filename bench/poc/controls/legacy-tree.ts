import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	rmSync,
	symlinkSync,
} from "node:fs";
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

/** Compares a compiler export to its Git source. Dependencies are linked outside the export. */
export function compareLegacyExport(
	tree: string,
	revision = legacyRevision,
	repository = repositoryRoot,
) {
	const entries = execFileSync("git", ["ls-tree", "-rz", "--full-tree", revision], {
		cwd: repository,
		encoding: "utf8",
		maxBuffer: 8 * 1024 * 1024,
	});
	const tracked = new Set<string>();
	const missing: Array<string> = [];
	const differing: Array<string> = [];
	for (const entry of entries.split("\0").filter(Boolean)) {
		const match = /^(100644|100755|120000) blob ([a-f0-9]+)\t([^]*)$/.exec(entry);
		if (match === null) throw new Error(`unsupported entry in legacy revision: ${entry}`);
		const [, mode, blob, file] = match;
		tracked.add(file!);
		const absolute = path.join(tree, file!);
		const stat = lstatSync(absolute, { throwIfNoEntry: false });
		if (stat === undefined) {
			missing.push(file!);
			continue;
		}
		const symlink = mode === "120000";
		if (
			(symlink && !stat.isSymbolicLink()) ||
			(!symlink && (!stat.isFile() || Boolean(stat.mode & 0o100) !== (mode === "100755")))
		) {
			differing.push(file!);
			continue;
		}
		const bytes = symlink
			? readlinkSync(absolute, { encoding: "buffer" })
			: readFileSync(absolute);
		const digest = createHash("sha1")
			.update(`blob ${bytes.length}\0`)
			.update(bytes)
			.digest("hex");
		if (digest !== blob) differing.push(file!);
	}
	const extra: Array<string> = [];
	const walk = (relative: string) => {
		for (const entry of readdirSync(path.join(tree, relative), { withFileTypes: true })) {
			const child = relative === "" ? entry.name : `${relative}/${entry.name}`;
			if (child === "node_modules") continue;
			if (entry.isDirectory()) walk(child);
			else if (!tracked.has(child)) extra.push(child);
		}
	};
	walk("");
	return {
		trackedFiles: tracked.size,
		missing,
		differing,
		extra,
		matches: missing.length === 0 && differing.length === 0 && extra.length === 0,
	};
}

function verifyLegacyExport(tree: string, revision: string, repository: string): void {
	const { missing, differing, extra, matches } = compareLegacyExport(
		tree,
		revision,
		repository,
	);
	if (!matches) {
		throw new Error(
			`${tree} does not match legacy revision ${revision}: ${JSON.stringify({
				missing: missing.slice(0, 5),
				differing: differing.slice(0, 5),
				extra: extra.slice(0, 5),
			})}`,
		);
	}
}

/**
 * Exports the legacy revision outside the prototype, once. The export shares the
 * checkout's node_modules, whose lockfile matches the legacy revision's. Controls load
 * the legacy compiler only from this tree, by path at run time, so nothing in the
 * prototype can import it.
 */
export function ensureLegacyTree(
	tree = defaultLegacyTree,
	revision = legacyRevision,
	repository = repositoryRoot,
): string {
	const root = path.resolve(tree);
	const dependencies = realpathSync(path.join(repository, "node_modules"));
	const link = path.join(root, "node_modules");
	if (existsSync(path.join(root, "src", "compiler")) && existsSync(link)) {
		if (!lstatSync(link).isSymbolicLink() || realpathSync(link) !== dependencies) {
			throw new Error(
				`${link} must resolve to the checkout dependency root ${dependencies}`,
			);
		}
		verifyLegacyExport(root, revision, repository);
		return root;
	}
	if (existsSync(root) && readdirSync(root).length > 0) {
		throw new Error(
			`${root} exists but is not a complete legacy export; remove it first`,
		);
	}
	mkdirSync(root, { recursive: true });
	try {
		const archive = path.join(root, ".legacy-export.tar");
		execFileSync("git", ["archive", "--output", archive, revision], {
			cwd: repository,
			stdio: ["ignore", "inherit", "inherit"],
		});
		execFileSync("tar", ["-xf", archive, "-C", root], {
			stdio: ["ignore", "inherit", "inherit"],
		});
		rmSync(archive);
		verifyLegacyExport(root, revision, repository);
		symlinkSync(dependencies, link, "dir");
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

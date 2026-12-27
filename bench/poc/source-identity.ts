import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readlinkSync } from "node:fs";
import * as path from "node:path";

export interface SourceIdentity {
	readonly revision: string;
	readonly dirty: ReadonlyArray<string>;
	/** Digest of the binary diff and untracked content relative to the revision. */
	readonly dirtyDigest?: string;
}

/** Read-only git keeps capture from taking the index lock in a shared checkout. */
export function captureSourceIdentity(root: string): SourceIdentity | undefined {
	const git = (args: ReadonlyArray<string>): string | undefined => {
		try {
			return execFileSync("git", ["--no-optional-locks", ...args], {
				cwd: root,
				encoding: "utf8",
				stdio: ["ignore", "pipe", "pipe"],
				maxBuffer: 256 * 1024 * 1024,
			});
		} catch {
			return undefined;
		}
	};
	const revision = git(["rev-parse", "HEAD"])?.trim();
	const status = git(["status", "--porcelain"]);
	const diff = git(["diff", "--binary", "HEAD"]);
	const untracked = git(["ls-files", "--others", "--exclude-standard", "-z"]);
	if (
		revision === undefined ||
		status === undefined ||
		diff === undefined ||
		untracked === undefined
	)
		return undefined;
	const dirty = status.split("\n").filter((line) => line.length > 0);
	if (dirty.length === 0) return { revision, dirty };
	const hash = createHash("sha256").update(diff);
	for (const file of untracked.split("\0").filter(Boolean).sort()) {
		let content: string;
		try {
			const absolute = path.join(root, file);
			const link = lstatSync(absolute).isSymbolicLink();
			const bytes = link
				? readlinkSync(absolute, { encoding: "buffer" })
				: readFileSync(absolute);
			content = createHash("sha256")
				.update(link ? "link\0" : "file\0")
				.update(bytes)
				.digest("hex");
		} catch {
			content = "unreadable";
		}
		hash.update(`\0${file}\0${content}`);
	}
	return { revision, dirty, dirtyDigest: hash.digest("hex") };
}

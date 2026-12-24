import { execFileSync } from "node:child_process";
import {
	accessSync,
	constants,
	existsSync,
	mkdirSync,
	mkdtempSync,
	renameSync,
	rmSync,
	statSync,
} from "node:fs";
import * as path from "node:path";
import {
	artifactFileDigest,
	artifactProducer,
	withArtifactActionLock,
} from "./artifact-store.ts";

export const PINNED_ZIG_VERSION = "0.17.1";
const zigArchives: Readonly<Record<string, { sha256: string; size: number }>> = {
	"aarch64-macos": {
		sha256: "75f1bc7a1e9852f17ec9a0c1895f767c4ec56d46bc8a834920eece1d0359dd8d",
		size: 54_001_240,
	},
	"aarch64-linux": {
		sha256: "a1546d5646eb184437918d6635ca6b762a0e889eac09cef720ee7a1ed3fe7795",
		size: 52_977_364,
	},
	"x86_64-linux": {
		sha256: "3581863e3cbcfd0fce0efc682ce7e9e93da96668a977791d356a26d2a7e9b17a",
		size: 57_411_036,
	},
};

/** An archive with one top-level directory, named after the last part of `directory`. */
export interface PinnedDownload {
	/** What messages call it. */
	name: string;
	url: string;
	sha256: string;
	/** Of the archive, in bytes. */
	size?: number;
	directory: string;
	executable: string;
}

export function pinnedZigDownload(
	platform: NodeJS.Platform,
	arch: string,
	cacheDirectory: string,
): PinnedDownload | undefined {
	const host = `${arch === "arm64" ? "aarch64" : arch === "x64" ? "x86_64" : arch}-${platform === "darwin" ? "macos" : platform}`;
	const archive = zigArchives[host];
	if (archive === undefined) return undefined;
	const name = `zig-${host}-${PINNED_ZIG_VERSION}`;
	const directory = path.join(cacheDirectory, "zig", "releases", name);
	return {
		name: `Zig ${PINNED_ZIG_VERSION}`,
		url: `https://ziglang.org/download/${PINNED_ZIG_VERSION}/${name}.tar.xz`,
		...archive,
		directory,
		executable: path.join(directory, "zig"),
	};
}

/** Runs a tool of the system, whose absence says which package to install. */
function runSystemTool(
	tool: "curl" | "tar",
	args: ReadonlyArray<string>,
	env = process.env,
): void {
	// GNU tar starts xz for the archives' compression; macOS reads it in its own tar.
	const names = tool === "tar" && process.platform === "linux" ? [tool, "xz"] : [tool];
	// Older distributions keep some of them only in /bin.
	const files = names.map((name) =>
		["/usr/bin", "/bin"]
			.map((directory) => path.join(directory, name))
			.find((file) => existsSync(file)),
	);
	const missing = names.filter((_, index) => files[index] === undefined);
	if (missing.length > 0)
		throw new Error(
			`it needs ${missing.join(" and ")}, which the system's package manager installs`,
		);
	execFileSync(files[0]!, args, { env, stdio: ["ignore", "ignore", "pipe"] });
}

/** Downloads a pinned file; callers check its digest before using it. */
export type DownloadFile = (url: string, destination: string) => void;

export const downloadHttpsFile: DownloadFile = (url, destination) => {
	runSystemTool("curl", [
		"-q",
		"--proto",
		"=https",
		"--proto-redir",
		"=https",
		"--fail",
		"--location",
		"--silent",
		"--show-error",
		"--connect-timeout",
		"15",
		// Stops a stalled download, and lets a slow connection finish.
		"--speed-limit",
		"1024",
		"--speed-time",
		"30",
		"--output",
		destination,
		url,
	]);
};

function isExecutable(file: string): boolean {
	try {
		accessSync(file, constants.X_OK);
		return statSync(file).isFile();
	} catch {
		return false;
	}
}

const INSTALL_PRODUCER = artifactProducer("pinned-install", 1, "pinned-archive");

/**
 * Publish only a complete, verified release directory, even across concurrent builds.
 * The lock is per cache, so commands with different caches can still install together.
 */
export function installPinnedDownload(
	download: PinnedDownload,
	cacheDirectory: string,
	fetch: DownloadFile = downloadHttpsFile,
): void {
	if (isExecutable(download.executable)) return;
	withArtifactActionLock(
		cacheDirectory,
		"pinned-install",
		INSTALL_PRODUCER,
		download.sha256,
		() => {
			if (isExecutable(download.executable)) return;
			const parent = path.dirname(download.directory);
			mkdirSync(parent, { recursive: true });
			const temporary = mkdtempSync(path.join(parent, ".download-"));
			try {
				const archive = path.join(temporary, "archive");
				process.stderr.write(
					`Downloading ${download.name} from ${download.url} to ${download.directory}\n`,
				);
				fetch(download.url, archive);
				const digest = artifactFileDigest(archive);
				if (digest !== download.sha256)
					throw new Error(
						`SHA-256 checksum mismatch (expected ${download.sha256}, received ${digest})`,
					);
				runSystemTool("tar", ["-xf", archive, "-C", temporary], {
					...process.env,
					PATH: "/usr/bin:/bin",
					TAR_OPTIONS: undefined,
				});
				const extracted = path.join(temporary, path.basename(download.directory));
				const executable = path.relative(download.directory, download.executable);
				if (!isExecutable(path.join(extracted, executable)))
					throw new Error(
						`the archive did not contain an executable named ${executable}`,
					);
				if (!isExecutable(download.executable))
					rmSync(download.directory, { recursive: true, force: true });
				try {
					renameSync(extracted, download.directory);
				} catch (error) {
					// Another command published the same release first.
					if (!isExecutable(download.executable)) throw error;
				}
			} catch (error) {
				throw new Error(
					`could not install ${download.name} from ${download.url}: ${error instanceof Error ? error.message : String(error)}`,
					{ cause: error },
				);
			} finally {
				rmSync(temporary, { recursive: true, force: true });
			}
		},
	);
}

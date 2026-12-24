import { execFileSync } from "node:child_process";
import {
	accessSync,
	constants,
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
const zigDigests: Readonly<Record<string, string>> = {
	"aarch64-macos": "75f1bc7a1e9852f17ec9a0c1895f767c4ec56d46bc8a834920eece1d0359dd8d",
	"aarch64-linux": "a1546d5646eb184437918d6635ca6b762a0e889eac09cef720ee7a1ed3fe7795",
	"x86_64-linux": "3581863e3cbcfd0fce0efc682ce7e9e93da96668a977791d356a26d2a7e9b17a",
};

/** An archive with one top-level directory, named after the last part of `directory`. */
export interface PinnedDownload {
	/** What messages call it. */
	name: string;
	url: string;
	sha256: string;
	directory: string;
	executable: string;
}

export function pinnedZigDownload(
	platform: NodeJS.Platform,
	arch: string,
	cacheDirectory: string,
): PinnedDownload | undefined {
	const host = `${arch === "arm64" ? "aarch64" : arch === "x64" ? "x86_64" : arch}-${platform === "darwin" ? "macos" : platform}`;
	const sha256 = zigDigests[host];
	if (sha256 === undefined) return undefined;
	const name = `zig-${host}-${PINNED_ZIG_VERSION}`;
	const directory = path.join(cacheDirectory, "zig", "releases", name);
	return {
		name: `Zig ${PINNED_ZIG_VERSION}`,
		url: `https://ziglang.org/download/${PINNED_ZIG_VERSION}/${name}.tar.xz`,
		sha256,
		directory,
		executable: path.join(directory, "zig"),
	};
}

/** Downloads a pinned file; callers check its digest before using it. */
export type DownloadFile = (url: string, destination: string) => void;

export const downloadHttpsFile: DownloadFile = (url, destination) => {
	execFileSync(
		"/usr/bin/curl",
		[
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
			"--max-time",
			"180",
			"--output",
			destination,
			url,
		],
		{ stdio: ["ignore", "ignore", "pipe"] },
	);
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
				execFileSync("/usr/bin/tar", ["-xf", archive, "-C", temporary], {
					env: { ...process.env, PATH: "/usr/bin:/bin", TAR_OPTIONS: undefined },
					stdio: ["ignore", "ignore", "pipe"],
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

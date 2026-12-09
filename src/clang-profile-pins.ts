import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import * as path from "node:path";
import { gunzipSync } from "node:zlib";
import {
	artifactFileDigest,
	artifactProducer,
	withArtifactActionLock,
} from "./artifact-store.ts";
import { maligatorCacheDirectory } from "./cache-root.ts";
import { downloadHttpsFile } from "./toolchain-fetch.ts";
import type { DownloadFile } from "./toolchain-fetch.ts";

/**
 * The clang profiles of Maligator's own programs: the product CLI, and the
 * self-compile benchmark program, which runs the same compiler. Each release trains
 * them and attaches them as gzipped LLVM text; a source checkout pins those assets by
 * digest instead of committing megabytes of counts with every refresh.
 */
export const CLANG_PROFILE_NAMES = ["cli", "self-compile"] as const;
export type ClangProfileName = (typeof CLANG_PROFILE_NAMES)[number];

/** The pin file, relative to the repository root. */
export const CLANG_PROFILE_PINS_FILE = "profile/profiles.json";

export interface ClangProfilePin {
	/** The release tag whose assets hold the profile. */
	readonly release: string;
	readonly url: string;
	/** SHA-256 of the gzipped asset. */
	readonly sha256: string;
}

const RELEASE_DOWNLOADS = "https://github.com/dirkdev98/maligator/releases/download";
const DIGEST = /^[a-f0-9]{64}$/;
const DOWNLOAD_PRODUCER = artifactProducer("clang-profile-download", 1, "github-release");

/** The release asset a profile is attached as. */
export function clangProfileAssetName(version: string, name: ClangProfileName): string {
	return `maligator-v${version}-${name}.proftext.gz`;
}

/** Writes the pins of one release's profiles, given each asset's digest. */
export function writeClangProfilePins(
	repositoryRoot: string,
	release: string,
	assets: Readonly<Record<ClangProfileName, { file: string; sha256: string }>>,
): void {
	const file = path.join(repositoryRoot, CLANG_PROFILE_PINS_FILE);
	mkdirSync(path.dirname(file), { recursive: true });
	const profiles = Object.fromEntries(
		CLANG_PROFILE_NAMES.map((name) => [name, assets[name]]),
	);
	writeFileSync(file, `${JSON.stringify({ release, profiles }, undefined, "\t")}\n`);
}

/** The checkout's pin of one profile, or nothing before a release has attached one. */
export function readClangProfilePin(
	repositoryRoot: string,
	name: ClangProfileName,
): ClangProfilePin | undefined {
	const file = path.join(repositoryRoot, CLANG_PROFILE_PINS_FILE);
	if (!existsSync(file)) return undefined;
	const pins = JSON.parse(readFileSync(file, "utf8")) as {
		release?: unknown;
		profiles?: Record<string, { file?: unknown; sha256?: unknown } | undefined>;
	};
	const entry = pins.profiles?.[name];
	if (entry === undefined) return undefined;
	if (
		typeof pins.release !== "string" ||
		!/^v[\w.-]+$/.test(pins.release) ||
		typeof entry.file !== "string" ||
		entry.file !== path.basename(entry.file) ||
		typeof entry.sha256 !== "string" ||
		!DIGEST.test(entry.sha256)
	)
		throw new Error(`${CLANG_PROFILE_PINS_FILE} has an invalid ${name} entry`);
	return {
		release: pins.release,
		url: `${RELEASE_DOWNLOADS}/${pins.release}/${entry.file}`,
		sha256: entry.sha256,
	};
}

/** Where a pinned profile lives once downloaded; it is keyed by the asset's digest. */
export function cachedClangProfilePath(
	pin: ClangProfilePin,
	name: ClangProfileName,
	cacheDirectory = maligatorCacheDirectory(),
): string {
	return path.join(cacheDirectory, "clang-profiles", pin.sha256, `${name}.proftext`);
}

/**
 * Returns the pinned profile as LLVM text, downloading and checking it on first use.
 * Returns nothing when the checkout pins no such profile.
 */
export function pinnedClangProfile(
	repositoryRoot: string,
	name: ClangProfileName,
	options: { cacheDirectory?: string; download?: DownloadFile } = {},
): string | undefined {
	const pin = readClangProfilePin(repositoryRoot, name);
	if (pin === undefined) return undefined;
	const cacheDirectory = options.cacheDirectory ?? maligatorCacheDirectory();
	const target = cachedClangProfilePath(pin, name, cacheDirectory);
	if (existsSync(target)) return target;
	withArtifactActionLock(
		cacheDirectory,
		"clang-profile-download",
		DOWNLOAD_PRODUCER,
		pin.sha256,
		() => {
			if (existsSync(target)) return;
			mkdirSync(path.dirname(target), { recursive: true });
			const temporary = mkdtempSync(path.join(path.dirname(target), ".download-"));
			try {
				const archive = path.join(temporary, "profile.gz");
				process.stderr.write(`Downloading the ${name} clang profile from ${pin.url}\n`);
				(options.download ?? downloadHttpsFile)(pin.url, archive);
				const digest = artifactFileDigest(archive);
				if (digest !== pin.sha256)
					throw new Error(
						`SHA-256 checksum mismatch (expected ${pin.sha256}, received ${digest})`,
					);
				const text = path.join(temporary, `${name}.proftext`);
				writeFileSync(text, gunzipSync(readFileSync(archive)));
				renameSync(text, target);
			} catch (error) {
				throw new Error(
					`could not download the pinned ${name} clang profile from ${pin.url}: ${error instanceof Error ? error.message : String(error)}`,
					{ cause: error },
				);
			} finally {
				rmSync(temporary, { recursive: true, force: true });
			}
		},
	);
	return target;
}

/**
 * Downloads the checkout's missing pinned profiles and describes each, for `doctor`.
 * A failed download is reported rather than thrown, since only benchmarks and release
 * builds need the profiles.
 */
export function ensurePinnedClangProfiles(
	repositoryRoot: string,
	options: { cacheDirectory?: string; download?: DownloadFile } = {},
): Array<string> {
	const lines: Array<string> = [];
	for (const name of CLANG_PROFILE_NAMES) {
		const pin = readClangProfilePin(repositoryRoot, name);
		if (pin === undefined) continue;
		const cached = existsSync(cachedClangProfilePath(pin, name, options.cacheDirectory));
		let state = cached ? "cached" : "downloaded";
		try {
			pinnedClangProfile(repositoryRoot, name, options);
		} catch (error) {
			state = error instanceof Error ? error.message : String(error);
		}
		lines.push(`  ${name} (${pin.release}): ${state}`);
	}
	return lines.length === 0 ? [] : ["Pinned clang profiles:", ...lines];
}

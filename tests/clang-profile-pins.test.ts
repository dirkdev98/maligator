import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	ensurePinnedClangProfiles,
	pinnedClangProfile,
	writeClangProfilePins,
} from "../src/clang-profile-pins.ts";

const PROFILE_TEXT = "# IR level Instrumentation Flag\nmain\n";

let root: string;
let checkout: string;
let cacheDirectory: string;
let asset: Buffer;

beforeEach(() => {
	root = mkdtempSync(path.join(os.tmpdir(), "mal-clang-profile-pins-"));
	checkout = path.join(root, "checkout");
	cacheDirectory = path.join(root, "cache");
	asset = gzipSync(PROFILE_TEXT);
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

function pin(sha256 = createHash("sha256").update(asset).digest("hex")): void {
	writeClangProfilePins(checkout, "v0.1.0-alpha.40", {
		cli: { file: "maligator-v0.1.0-alpha.40-cli.proftext.gz", sha256 },
		"self-compile": {
			file: "maligator-v0.1.0-alpha.40-self-compile.proftext.gz",
			sha256,
		},
	});
}

const serveAsset = () =>
	vi.fn((_url: string, destination: string) => writeFileSync(destination, asset));

describe("pinned clang profiles", () => {
	it("downloads a pinned profile from its release once and returns its text", () => {
		pin();
		const download = serveAsset();
		const first = pinnedClangProfile(checkout, "cli", { cacheDirectory, download });
		const second = pinnedClangProfile(checkout, "cli", { cacheDirectory, download });
		expect(readFileSync(first!, "utf8")).toBe(PROFILE_TEXT);
		expect(second).toBe(first);
		expect(download).toHaveBeenCalledOnce();
		expect(download.mock.calls[0]![0]).toBe(
			"https://github.com/dirkdev98/maligator/releases/download/v0.1.0-alpha.40/maligator-v0.1.0-alpha.40-cli.proftext.gz",
		);
	});

	it("rejects a download whose digest differs from the pin and keeps nothing", () => {
		pin("0".repeat(64));
		const download = serveAsset();
		for (let attempt = 0; attempt < 2; attempt++)
			expect(() =>
				pinnedClangProfile(checkout, "cli", { cacheDirectory, download }),
			).toThrow("SHA-256 checksum mismatch");
		expect(download).toHaveBeenCalledTimes(2);
	});

	it("builds without a profile before a release has attached one", () => {
		const download = serveAsset();
		expect(
			pinnedClangProfile(checkout, "self-compile", { cacheDirectory, download }),
		).toBe(undefined);
		expect(ensurePinnedClangProfiles(checkout, { cacheDirectory, download })).toEqual([]);
		expect(download).not.toHaveBeenCalled();
	});

	it("lets doctor download missing profiles and report a failed download", () => {
		pin();
		const offline = () => {
			throw new Error("network unreachable");
		};
		expect(
			ensurePinnedClangProfiles(checkout, { cacheDirectory, download: offline }),
		).toEqual([
			"Pinned clang profiles:",
			expect.stringMatching(
				/^ {2}cli \(v0\.1\.0-alpha\.40\): could not download .*network unreachable$/,
			),
			expect.stringMatching(
				/^ {2}self-compile \(v0\.1\.0-alpha\.40\): could not download/,
			),
		]);
		expect(
			ensurePinnedClangProfiles(checkout, { cacheDirectory, download: serveAsset() }),
		).toEqual([
			"Pinned clang profiles:",
			"  cli (v0.1.0-alpha.40): downloaded",
			"  self-compile (v0.1.0-alpha.40): downloaded",
		]);
		expect(
			ensurePinnedClangProfiles(checkout, { cacheDirectory, download: offline }),
		).toEqual([
			"Pinned clang profiles:",
			"  cli (v0.1.0-alpha.40): cached",
			"  self-compile (v0.1.0-alpha.40): cached",
		]);
	});
});

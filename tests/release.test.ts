import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	writeFileSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { defineBuild } from "../npm/cli/index.js";
import { createReleaseArchive, deterministicTar } from "../scripts/release-archive.ts";
import { nextAlphaVersion } from "../scripts/release-version.ts";
import {
	assertGitHubTrustedPublishingEnvironment,
	assertReleaseTag,
	collectReleaseAssets,
	createLauncherPackageJson,
	createPlatformPackageJson,
	expectedReleaseTag,
	matchingPublishedIntegrity,
	parseReleaseAssets,
	parseReleaseManifest,
	parsePublishReleaseArguments,
	preparedTarballIntegrity,
	selectReleaseTargetTriples,
} from "../scripts/release.ts";
import { createBuildArtifact } from "../src/build-artifact.ts";
import { CLANG_PROFILE_NAMES, clangProfileAssetName } from "../src/clang-profile-pins.ts";
import { PLATFORM_MODULES } from "../src/platform/catalog.ts";
import { MALIGATOR_VERSION } from "../src/version.ts";
import { documentationModel } from "../website/docs/model.ts";

function temporaryDirectory(): string {
	return mkdtempSync(path.join(os.tmpdir(), "maligator-release-"));
}

describe("build artifacts", () => {
	it("creates a stable deployable layout with exact metadata and checksums", () => {
		const root = temporaryDirectory();
		const source = path.join(root, "source");
		const license = path.join(root, "LICENSE");
		const notices = path.join(root, "THIRD_PARTY_NOTICES.md");
		const directory = path.join(root, "artifact");
		const profile = path.join(root, "profile.json");
		writeFileSync(source, "native-binary");
		writeFileSync(license, "MIT");
		writeFileSync(notices, "notices");
		writeFileSync(profile, '{"schema":1}\n');
		chmodSync(source, 0o755);

		const result = createBuildArtifact({
			binaryPath: source,
			directory,
			executableName: "maligator",
			licensePaths: [license, notices],
			version: MALIGATOR_VERSION,
			target: "aarch64-apple-darwin",
			production: true,
			additionalFiles: [{ sourcePath: profile, path: "profile.json" }],
		});

		expect(readFileSync(result.binaryPath, "utf-8")).toBe("native-binary");
		expect(result.manifest).toEqual({
			schema: 1,
			name: "maligator",
			version: MALIGATOR_VERSION,
			target: "aarch64-apple-darwin",
			production: true,
			files: [
				{
					path: "bin/maligator",
					sha256: "9ec4c62cbabe2558224228ab3254a4e20e24cdf57a2cf3be50f37111723595e5",
					bytes: 13,
				},
				{
					path: "LICENSE",
					sha256: "e5dcffe836b6ec8a58e492419b550e65fb8cbdc308503979e5dacb33ac7ea3b7",
					bytes: 3,
				},
				{
					path: "THIRD_PARTY_NOTICES.md",
					sha256: "7367ab9a454559025d4d8ee2241d74682674f0e62c344695d23cfb2f080dd0a9",
					bytes: 7,
				},
				{
					path: "profile.json",
					sha256: "6b823fa123b900a4139de2101277275af8329f3a3d34c00ef3bf4fc6bf60287e",
					bytes: 13,
				},
			],
		});
		expect(readFileSync(path.join(directory, "LICENSE"), "utf-8")).toBe("MIT");
		expect(readFileSync(path.join(directory, "THIRD_PARTY_NOTICES.md"), "utf-8")).toBe(
			"notices",
		);
		expect(readFileSync(path.join(directory, "profile.json"), "utf-8")).toBe(
			'{"schema":1}\n',
		);
		expect(readFileSync(result.checksumsPath, "utf-8")).toBe(
			`${result.manifest.files[0]!.sha256}  bin/maligator\n` +
				`${result.manifest.files[1]!.sha256}  LICENSE\n` +
				`${result.manifest.files[2]!.sha256}  THIRD_PARTY_NOTICES.md\n` +
				`${result.manifest.files[3]!.sha256}  profile.json\n`,
		);
		expect(() =>
			createBuildArtifact({
				binaryPath: source,
				directory,
				version: MALIGATOR_VERSION,
				target: "aarch64-apple-darwin",
				production: true,
			}),
		).toThrow("artifact directory is not empty");
	});

	it("writes byte-identical tar and gzip output", () => {
		const firstTar = deterministicTar([
			{ name: "root/b", mode: 0o644, bytes: Buffer.from("second") },
			{ name: "root/a", mode: 0o755, bytes: Buffer.from("first") },
		]);
		const secondTar = deterministicTar([
			{ name: "root/a", mode: 0o755, bytes: Buffer.from("first") },
			{ name: "root/b", mode: 0o644, bytes: Buffer.from("second") },
		]);
		expect(firstTar).toEqual(secondTar);

		const root = temporaryDirectory();
		const source = path.join(root, "source");
		const artifact = path.join(root, "artifact");
		writeFileSync(source, "native-binary");
		createBuildArtifact({
			binaryPath: source,
			directory: artifact,
			executableName: "maligator",
			version: MALIGATOR_VERSION,
			target: "x86_64-unknown-linux-gnu",
			production: true,
		});
		const first = createReleaseArchive(
			artifact,
			path.join(root, "first.tar.gz"),
			"maligator-release",
		);
		const second = createReleaseArchive(
			artifact,
			path.join(root, "second.tar.gz"),
			"maligator-release",
		);
		expect(readFileSync(first.archivePath)).toEqual(readFileSync(second.archivePath));
		expect(
			gunzipSync(readFileSync(first.archivePath)).includes(
				Buffer.from("maligator-release/bin/maligator"),
			),
		).toBe(true);
	});
});

describe("alpha versions", () => {
	it("increments only the numeric alpha suffix", () => {
		expect(nextAlphaVersion("0.1.0-alpha.1")).toBe("0.1.0-alpha.2");
		expect(nextAlphaVersion("2.3.4-alpha.99")).toBe("2.3.4-alpha.100");
	});

	it("rejects every non-alpha version shape", () => {
		for (const version of ["0.1.0", "0.1.0-beta.1", "0.1.0-alpha"]) {
			expect(() => nextAlphaVersion(version)).toThrow("must be an alpha prerelease");
		}
	});
});

describe("release targets", () => {
	it("packs the development runtime bundle in the platform package", () => {
		const manifest = createPlatformPackageJson("0.1.0-alpha.2", {
			rust: "aarch64-apple-darwin",
			platform: "darwin",
			arch: "arm64",
			packageName: "@maligator/cli-darwin-arm64",
		});
		expect(manifest.files).toContain("runtime-libraries");
	});

	it("defaults to Apple Silicon macOS and retains an explicit complete matrix", () => {
		expect(selectReleaseTargetTriples([])).toEqual(["aarch64-apple-darwin"]);
		expect(selectReleaseTargetTriples(["--all-targets"])).toEqual([
			"aarch64-apple-darwin",
			"aarch64-unknown-linux-gnu",
			"x86_64-unknown-linux-gnu",
		]);
	});

	it("accepts one known target and rejects ambiguous selections", () => {
		expect(selectReleaseTargetTriples(["--target", "x86_64-unknown-linux-gnu"])).toEqual([
			"x86_64-unknown-linux-gnu",
		]);
		expect(() => selectReleaseTargetTriples(["--target", "unknown"])).toThrow(
			"unsupported release target",
		);
		expect(() => selectReleaseTargetTriples(["--all-targets", "--target"])).toThrow(
			"usage",
		);
	});
});

describe("npm launcher", () => {
	it("reserves trusted publishing for a GitHub Actions OIDC environment", () => {
		expect(
			parsePublishReleaseArguments(["--confirm", "0.1.0-alpha.8"], "0.1.0-alpha.8"),
		).toBe("web");
		expect(
			parsePublishReleaseArguments(
				["--confirm", "0.1.0-alpha.8", "--trusted-publishing"],
				"0.1.0-alpha.8",
			),
		).toBe("trusted-publishing");
		expect(() =>
			parsePublishReleaseArguments(
				["--confirm", "0.1.0-alpha.7", "--trusted-publishing"],
				"0.1.0-alpha.8",
			),
		).toThrow("--confirm 0.1.0-alpha.8");
		expect(() =>
			assertGitHubTrustedPublishingEnvironment(
				{ GITHUB_ACTIONS: "true" },
				"0.1.0-alpha.8",
			),
		).toThrow("id-token: write");
		expect(() =>
			assertGitHubTrustedPublishingEnvironment(
				{
					GITHUB_ACTIONS: "true",
					ACTIONS_ID_TOKEN_REQUEST_URL: "https://example.invalid/oidc",
					ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-token",
				},
				"0.1.0-alpha.8",
			),
		).toThrow("release tag or main retry");
		expect(() =>
			assertGitHubTrustedPublishingEnvironment(
				{
					GITHUB_ACTIONS: "true",
					ACTIONS_ID_TOKEN_REQUEST_URL: "https://example.invalid/oidc",
					ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-token",
					GITHUB_REF_TYPE: "tag",
					GITHUB_REF_NAME: "v0.1.0-alpha.8",
				},
				"0.1.0-alpha.8",
			),
		).not.toThrow();
		expect(() =>
			assertGitHubTrustedPublishingEnvironment(
				{
					GITHUB_ACTIONS: "true",
					ACTIONS_ID_TOKEN_REQUEST_URL: "https://example.invalid/oidc",
					ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-token",
					GITHUB_EVENT_NAME: "workflow_dispatch",
					GITHUB_REF_TYPE: "branch",
					GITHUB_REF: "refs/heads/main",
					MALIGATOR_RELEASE_TAG: "v0.1.0-alpha.8",
				},
				"0.1.0-alpha.8",
			),
		).not.toThrow();
	});

	it("requires an exact v-prefixed tag for the package version", () => {
		expect(expectedReleaseTag("0.1.0-alpha.8")).toBe("v0.1.0-alpha.8");
		expect(() => assertReleaseTag("v0.1.0-alpha.8", "0.1.0-alpha.8")).not.toThrow();
		expect(() => assertReleaseTag("v0.1.0-alpha.7", "0.1.0-alpha.8")).toThrow(
			"release tag must be v0.1.0-alpha.8",
		);
	});

	it("rejects unsafe or malformed release asset manifests", () => {
		const valid = {
			schema: 2,
			version: "0.1.0-alpha.8",
			targets: ["aarch64-apple-darwin"],
			packages: [
				{
					name: "@maligator/cli-darwin-arm64",
					file: "maligator-cli-darwin-arm64-0.1.0-alpha.8.tgz",
					sha256: "a".repeat(64),
				},
			],
		};
		expect(parseReleaseManifest(valid, "0.1.0-alpha.8")).toEqual(valid);
		expect(() =>
			parseReleaseManifest(
				{
					...valid,
					packages: [{ ...valid.packages[0], file: "../../package.json" }],
				},
				"0.1.0-alpha.8",
			),
		).toThrow("invalid packed package manifest");
		expect(() => parseReleaseManifest(valid, "0.1.0-alpha.9")).toThrow(
			"does not match the release version",
		);
	});

	it("publishes prepared GitHub Release assets without a stored npm token", () => {
		const workflow = readFileSync(
			path.resolve(import.meta.dirname, "../.github/workflows/npm-release.yml"),
			"utf-8",
		);
		expect(workflow).toContain("release:");
		expect(workflow).toContain("types: [published]");
		expect(workflow).toContain("workflow_dispatch:");
		expect(workflow).toContain("id-token: write");
		expect(workflow).toContain("isImmutable");
		expect(workflow).toContain('git rev-list -n 1 "$RELEASE_TAG"');
		expect(workflow).toContain("git merge-base --is-ancestor");
		expect(workflow).toContain("release:verify-tag");
		expect(workflow).toContain("gh release download");
		expect(workflow).not.toContain("release:build");
		expect(workflow).not.toContain("release:pack");
		expect(workflow).not.toContain("release:smoke");
		expect(workflow).toContain("--trusted-publishing");
		expect(workflow).not.toMatch(/NPM_TOKEN|NODE_AUTH_TOKEN/);
	});

	it("builds each target on a host of its platform, then packs and smokes all of them on their hosts", () => {
		interface Job {
			needs?: string | Array<string>;
			strategy?: {
				matrix: { include?: Array<{ target: string; runner: string }> };
			};
			steps: Array<{ run?: string }>;
		}
		const workflow = parse(
			readFileSync(
				path.resolve(import.meta.dirname, "../.github/workflows/release-packages.yml"),
				"utf-8",
			),
		) as { on: Record<string, unknown>; jobs: Record<string, Job> };
		const commands = (job: Job) => job.steps.map((step) => step.run ?? "").join("\n");
		const allTargets = selectReleaseTargetTriples(["--all-targets"]);
		const { build, assemble, smoke } = workflow.jobs;
		const runnerPlatform = (runner: string) =>
			runner.startsWith("macos") ? "apple-darwin" : "linux";

		expect(workflow.on).toHaveProperty("workflow_dispatch");
		const builds = build!.strategy!.matrix.include!;
		expect(builds.map((leg) => leg.target)).toEqual(allTargets);
		for (const leg of builds) expect(leg.target).toContain(runnerPlatform(leg.runner));
		expect(commands(build!)).toContain("release:build -- --target ${{ matrix.target }}");
		expect(assemble!.needs).toBe("build");
		expect(commands(assemble!)).toContain("release:assemble -- --all-targets");
		expect(commands(assemble!)).toContain("release:pack -- --all-targets");
		expect(smoke!.needs).toBe("assemble");
		expect(smoke!.strategy!.matrix.include!.map((leg) => leg.target).sort()).toEqual(
			[...allTargets].sort(),
		);
		expect(commands(smoke!)).toContain("release:smoke");
	});

	it("trains every pinned clang profile on both platforms and attaches them to the packages", () => {
		interface Job {
			needs?: string | Array<string>;
			strategy?: { matrix: { platform?: Array<string>; profile?: Array<string> } };
			steps: Array<{ run?: string }>;
		}
		const workflow = parse(
			readFileSync(
				path.resolve(import.meta.dirname, "../.github/workflows/release-packages.yml"),
				"utf-8",
			),
		) as { jobs: Record<string, Job> };
		const { train, profiles, packages } = workflow.jobs;

		expect(train!.strategy!.matrix.profile).toEqual([...CLANG_PROFILE_NAMES]);
		expect(train!.strategy!.matrix.platform!.sort()).toEqual(["darwin", "linux"]);
		expect(profiles!.needs).toBe("train");
		expect(profiles!.steps.map((step) => step.run ?? "").join("\n")).toContain(
			"clang-profiles.ts release",
		);
		expect(packages!.needs).toContain("profiles");
	});

	it("lists the release's profiles and archives by digest", () => {
		const directory = temporaryDirectory();
		const version = "0.1.0-alpha.9";
		const targets = ["aarch64-apple-darwin", "x86_64-unknown-linux-gnu"];
		const files = [
			...CLANG_PROFILE_NAMES.map((name) => clangProfileAssetName(version, name)),
			...targets.map((target) => `maligator-v${version}-${target}.tar.gz`),
		];
		for (const file of files) writeFileSync(path.join(directory, file), file);

		const assets = collectReleaseAssets(directory, version, targets);

		const listed = [...Object.values(assets.profiles), ...assets.archives];
		expect(listed.map((entry) => entry.file).sort()).toEqual([...files].sort());
		for (const entry of listed)
			expect(entry.sha256).toBe(createHash("sha256").update(entry.file).digest("hex"));
		expect(assets.archives.map((entry) => entry.target)).toEqual(targets);
		expect(
			parseReleaseAssets(JSON.parse(JSON.stringify(assets)) as Record<string, unknown>),
		).toEqual(assets);
	});

	it("refuses a release without its clang profiles", () => {
		const directory = temporaryDirectory();
		const version = "0.1.0-alpha.9";
		const archive = `maligator-v${version}-aarch64-apple-darwin.tar.gz`;
		writeFileSync(path.join(directory, archive), "archive");

		expect(() =>
			collectReleaseAssets(directory, version, ["aarch64-apple-darwin"]),
		).toThrow(`the release is missing ${clangProfileAssetName(version, "cli")}`);
	});

	it("rejects release assets that name files outside the release", () => {
		const entry = { file: "../profile.proftext.gz", sha256: "0".repeat(64) };
		expect(() =>
			parseReleaseAssets({
				schema: 1,
				version: "0.1.0-alpha.9",
				profiles: { cli: entry, "self-compile": entry },
				archives: [],
			}),
		).toThrow("invalid release-assets.json");
	});

	it("resumes only when an existing package has identical tarball contents", () => {
		const tarball = Buffer.from("prepared npm tarball");
		const integrity = preparedTarballIntegrity(tarball);
		expect(matchingPublishedIntegrity("@maligator/cli", undefined, tarball)).toBe(false);
		expect(matchingPublishedIntegrity("@maligator/cli", integrity, tarball)).toBe(true);
		expect(() =>
			matchingPublishedIntegrity(
				"@maligator/cli",
				preparedTarballIntegrity(Buffer.from("different tarball")),
				tarball,
			),
		).toThrow("already published with different contents");
	});

	it("publishes the helper runtime and TypeScript declarations", () => {
		const config = { entry: "src/index.ts" };
		expect(defineBuild(config)).toBe(config);

		const manifest = createLauncherPackageJson("0.1.0-alpha.2", [
			"@maligator/cli-darwin-arm64",
		]);
		expect(manifest.types).toBe("./index.d.ts");
		expect(manifest.exports).toEqual({
			".": {
				types: "./index.d.ts",
				import: "./index.js",
			},
		});
		expect(manifest.files).toEqual([
			"bin/maligator.js",
			"index.js",
			"index.d.ts",
			"platform-api.d.ts",
			...PLATFORM_MODULES.map((module) => module.declarationFile).sort(),
			"README.md",
			"LICENSE",
			"THIRD_PARTY_NOTICES.md",
		]);
		expect(manifest.dependencies).toHaveProperty("@types/node");
		expect(manifest.optionalDependencies).toEqual({
			"@maligator/cli-darwin-arm64": "0.1.0-alpha.2",
		});
	});

	it("ships test declarations and links to canonical application guidance", () => {
		const declarations = readFileSync(
			path.resolve(import.meta.dirname, "../src/test-api.d.ts"),
			"utf-8",
		);
		expect(declarations).toContain('declare module "maligator:test"');

		const readme = readFileSync(
			path.resolve(import.meta.dirname, "../npm/cli/README.md"),
			"utf-8",
		);
		const routes = new Set(documentationModel().pages.map((page) => page.url));
		const links = Array.from(
			readme.matchAll(/https:\/\/maligator\.ddv\.tools(\/(?:guides|api)[^\s)]*)/g),
			(match) => match[1]!,
		);
		expect(links).toContain("/guides/testing");
		expect(links).toContain("/api/cli");
		for (const link of links) expect(routes.has(link), link).toBe(true);
	});

	it.runIf(process.platform === "darwin" || process.platform === "linux")(
		"passes arguments and the runtime bundle directory to the current platform binary",
		() => {
			const root = temporaryDirectory();
			const launcherDirectory = path.join(root, "cli");
			const platformPackage = `cli-${process.platform}-${process.arch}`;
			const binaryDirectory = path.join(
				launcherDirectory,
				"node_modules/@maligator",
				platformPackage,
				"bin",
			);
			mkdirSync(path.join(launcherDirectory, "bin"), { recursive: true });
			mkdirSync(binaryDirectory, { recursive: true });
			const launcher = path.join(launcherDirectory, "bin/maligator.js");
			const binary = path.join(binaryDirectory, "maligator");
			writeFileSync(
				launcher,
				readFileSync(
					path.resolve(import.meta.dirname, "../npm/cli/bin/maligator.js"),
					"utf-8",
				),
			);
			writeFileSync(
				binary,
				'#!/bin/sh\nprintf \'%s\\n\' "$1|$2" "$MALIGATOR_PREBUILT_RUNTIME_DIR"\n',
			);
			chmodSync(binary, 0o755);

			const env = { ...process.env };
			delete env.MALIGATOR_PREBUILT_RUNTIME_DIR;
			const result = spawnSync(process.execPath, [launcher, "alpha", "two words"], {
				encoding: "utf-8",
				env,
			});
			expect(result.status, result.stderr).toBe(0);
			const archiveDirectory = path.resolve(
				realpathSync(binaryDirectory),
				"..",
				"runtime-libraries",
			);
			expect(result.stdout).toBe(`alpha|two words\n${archiveDirectory}\n`);
		},
	);
});

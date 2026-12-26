import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	accessSync,
	chmodSync,
	constants,
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { defineBuild } from "../npm/cli/index.js";
import { deterministicTar } from "../scripts/release-archive.ts";
import {
	checkBuildPaths,
	checkStagedPackages,
	cliPackageJson,
	launcherPackageJson,
	packageDirectory,
	releasePackageNames,
	runtimePackageJson,
	stageLauncherPackage,
	readStagedPackage,
	writeInstallationArchive,
} from "../scripts/release-packages.ts";
import { nextAlphaVersion } from "../scripts/release-version.ts";
import {
	assertGitHubTrustedPublishingEnvironment,
	assertPublishable,
	assertReleaseTag,
	collectReleaseAssets,
	expectedReleaseTag,
	matchingPublishedIntegrity,
	parseReleaseManifest,
	parsePublishReleaseArguments,
	selectReleaseTargets,
} from "../scripts/release.ts";
import { appleDeveloperDirectory } from "../src/apple-sdk.ts";
import { createBuildArtifact } from "../src/build-artifact.ts";
import { PACK_TARGETS } from "../src/driver/pack.ts";
import { PLATFORM_MODULES } from "../src/platform/catalog.ts";
import { identityOf } from "../src/store/store.ts";
import { MALIGATOR_VERSION } from "../src/version.ts";
import { documentationModel } from "../website/docs/model.ts";
import { writeExecutableFixture } from "./helpers/executable-fixture.ts";

function temporaryDirectory(): string {
	return mkdtempSync(path.join(os.tmpdir(), "maligator-release-"));
}

describe("clean-machine release smoke", () => {
	it.each(["run", "executable"])(
		"fails when %s prints the greeting and exits unsuccessfully",
		(step) => {
			const directory = mkdtempSync(path.join(os.tmpdir(), "mal-clean-machine-status-"));
			try {
				const cli = path.join(directory, "maligator");
				const executable = path.join(directory, "app");
				const small = path.join(directory, "small");
				mkdirSync(small);
				writeExecutableFixture(
					cli,
					`#!/bin/sh
case "$1" in
	run) echo "Hello, Maligator"; if [ "$FAIL_STEP" = run ]; then exit 23; fi ;;
	build) echo "$EXECUTABLE" ;;
esac
`,
				);
				writeExecutableFixture(
					executable,
					`#!/bin/sh
echo "Hello, Maligator"
if [ "$FAIL_STEP" = executable ]; then exit 23; fi
`,
				);
				const session = new URL("../scripts/clean-machine-session.sh", import.meta.url);
				const result = spawnSync(
					"/bin/sh",
					[
						decodeURIComponent(session.pathname),
						path.join(directory, "project"),
						cli,
						small,
					],
					{
						encoding: "utf8",
						env: { ...process.env, EXECUTABLE: executable, FAIL_STEP: step },
						timeout: 2_000,
					},
				);
				expect(result.status, result.stderr).toBe(23);
			} finally {
				rmSync(directory, { recursive: true, force: true });
			}
		},
	);
});

it("rejects a packaged Express program that fails after printing its success line", () => {
	const directory = mkdtempSync(path.join(os.tmpdir(), "mal-express-status-"));
	let reports: string | undefined;
	try {
		const cli = path.join(directory, "maligator");
		const app = path.join(directory, "express-app");
		writeExecutableFixture(
			cli,
			`#!/bin/sh
case "$1" in
	test) echo "2 passed, 0 failed in 1ms" ;;
	build) echo "$EXPRESS_SMOKE_EXECUTABLE" ;;
	*) exit 1 ;;
esac
`,
		);
		writeExecutableFixture(
			app,
			'#!/bin/sh\necho "EXPRESS_ASSETS_SMOKE static payload"\necho "shutdown failed" >&2\nexit 23\n',
		);
		const run = spawnSync(
			process.execPath,
			["scripts/selfhost-cli-check.ts", "--only", "Express", "--cli", cli],
			{
				encoding: "utf8",
				env: { ...process.env, EXPRESS_SMOKE_EXECUTABLE: app },
				timeout: 5_000,
			},
		);
		if (run.pid !== undefined)
			reports = path.resolve(".cache", "selfhost-cli", String(run.pid));
		expect(run.status, run.stderr).toBe(1);
		expect(run.stderr).toContain("Express smoke failed (23): shutdown failed");
	} finally {
		if (reports !== undefined) rmSync(reports, { force: true, recursive: true });
		rmSync(directory, { force: true, recursive: true });
	}
});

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
			binaryIdentity: identityOf(source)!,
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
	it("defaults to Apple Silicon macOS and selects every target on request", () => {
		expect(selectReleaseTargets([])).toEqual(["aarch64-apple-darwin"]);
		expect(selectReleaseTargets(["--all-targets"])).toEqual([...PACK_TARGETS]);
	});

	it("accepts one known target and rejects ambiguous selections", () => {
		expect(selectReleaseTargets(["--target", "x86_64-unknown-linux-gnu"])).toEqual([
			"x86_64-unknown-linux-gnu",
		]);
		expect(() => selectReleaseTargets(["--target", "unknown"])).toThrow(
			"unsupported release target",
		);
		expect(() => selectReleaseTargets(["--all-targets", "--target"])).toThrow("usage");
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
		const workflow = parse(
			readFileSync(
				path.resolve(import.meta.dirname, "../.github/workflows/npm-release.yml"),
				"utf-8",
			),
		) as {
			on: { release: { types: Array<string> }; workflow_dispatch?: unknown };
			permissions: Record<string, string>;
			jobs: { publish: WorkflowJob };
		};
		expect(workflow.on.release.types).toContain("published");
		expect(workflow.on).toHaveProperty("workflow_dispatch");
		expect(workflow.permissions["id-token"]).toBe("write");
		const publish = commands(workflow.jobs.publish).replace(/\\\r?\n/g, " ");
		expect(publish).toMatch(/\bgh\s+release\s+view\b[\s\S]*\bisImmutable\b/);
		expect(publish).toMatch(/\bgit\s+(?:rev-list|rev-parse)\b[^\r\n]*\bRELEASE_TAG\b/);
		expect(publish).toMatch(
			/\bgit\s+merge-base\s+--is-ancestor\b[^\r\n]*\borigin\/main\b/,
		);
		expect(publish).toContain("release:verify-tag");
		expect(publish).toMatch(/\bgh\s+release\s+download\b/);
		expect(publish).not.toMatch(/\brelease:(?:build|pack|smoke)\b/);
		expect(publish).toMatch(/\brelease:publish\b[^\r\n]*--trusted-publishing\b/);
		expect(JSON.stringify(workflow)).not.toMatch(/NPM_TOKEN|NODE_AUTH_TOKEN/);
	});

	interface WorkflowJob {
		needs?: string | Array<string>;
		strategy?: { matrix: { include?: Array<{ target: string; runner: string }> } };
		steps: Array<{ run?: string }>;
	}

	function releaseWorkflow() {
		return parse(
			readFileSync(
				path.resolve(import.meta.dirname, "../.github/workflows/release-packages.yml"),
				"utf-8",
			),
		) as { on: Record<string, unknown>; jobs: Record<string, WorkflowJob> };
	}

	function commands(job: WorkflowJob): string {
		return job.steps.map((step) => step.run ?? "").join("\n");
	}

	it("builds each target on a host of its platform, then packs and smokes all of them on their hosts", () => {
		const workflow = releaseWorkflow();
		const allTargets = selectReleaseTargets(["--all-targets"]);
		const { build, assemble, smoke } = workflow.jobs;
		const runnerPlatform = (runner: string) =>
			runner.startsWith("macos") ? "apple-darwin" : "linux";

		expect(workflow.on).toHaveProperty("workflow_dispatch");
		const builds = build!.strategy!.matrix.include!;
		expect(builds.map((leg) => leg.target).sort()).toEqual([...allTargets].sort());
		for (const leg of builds) expect(leg.target).toContain(runnerPlatform(leg.runner));
		expect(commands(build!).replace(/\\\r?\n/g, " ")).toMatch(
			/\brelease:build\s+--\s+--target(?:=|\s+)\$\{\{\s*matrix\.target\s*\}\}/,
		);
		expect([assemble!.needs].flat()).toContain("build");
		expect(commands(assemble!)).toContain("release:assemble -- --all-targets");
		expect(commands(assemble!)).toContain("release:pack -- --all-targets");
		expect([smoke!.needs].flat()).toContain("assemble");
		const smokeTargets = smoke!.strategy!.matrix.include!;
		expect(smokeTargets.map((leg) => leg.target).sort()).toEqual([...allTargets].sort());
		for (const leg of smokeTargets)
			expect(leg.target).toContain(runnerPlatform(leg.runner));
		expect(commands(smoke!)).toContain("release:smoke");
	});

	it("trains the runtime profile on every target and merges the counts", () => {
		const { profile, "merge-profiles": merge } = releaseWorkflow().jobs;

		expect(profile!.strategy!.matrix.include!.map(({ target }) => target).sort()).toEqual(
			selectReleaseTargets(["--all-targets"]).sort(),
		);
		expect(commands(profile!)).toContain("clang-profiles.ts train");
		expect([merge!.needs].flat()).toContain("profile");
		expect(commands(merge!)).toContain("clang-profiles.ts merge");
	});

	it("lists the release's archives by digest", () => {
		const directory = temporaryDirectory();
		const version = "0.1.0-alpha.9";
		const targets = ["aarch64-apple-darwin", "x86_64-unknown-linux-gnu"];
		const files = targets.map((target) => `maligator-v${version}-${target}.tar.gz`);
		for (const file of files) writeFileSync(path.join(directory, file), file);

		expect(collectReleaseAssets(directory, version, targets).archives).toEqual(
			targets.map((target, index) => ({
				target,
				file: files[index],
				sha256: createHash("sha256").update(files[index]!).digest("hex"),
			})),
		);
	});

	it("refuses a release without one of its archives", () => {
		const version = "0.1.0-alpha.9";
		expect(() =>
			collectReleaseAssets(temporaryDirectory(), version, ["aarch64-apple-darwin"]),
		).toThrow(`the release is missing maligator-v${version}-aarch64-apple-darwin.tar.gz`);
	});

	it("resumes only when an existing package has identical tarball contents", () => {
		const tarball = Buffer.from("prepared npm tarball");
		const integrity =
			"sha512-uRzbKCjIzgzm4W8zD+GjnUgnwVVFBPp7EjIvTUakWSp88EAMAjBvIq95RfX+fX69MxKOkIPoIrCLOcc7GXGkFg==";
		expect(matchingPublishedIntegrity("@maligator/cli", undefined, tarball)).toBe(false);
		expect(matchingPublishedIntegrity("@maligator/cli", integrity, tarball)).toBe(true);
		expect(() =>
			matchingPublishedIntegrity(
				"@maligator/cli",
				"sha512-/48mjJaH2m5BHksXLK6J7VAJC4aXyo81nKdc+uxEbCfkw1NKOcnlNnaBcYniYS+Xp7P86zYzGqJ9QmBGUzYc0Q==",
				tarball,
			),
		).toThrow("already published with different contents");
	});

	it("publishes the helper runtime and TypeScript declarations", () => {
		const config = { entry: "src/index.ts" };
		expect(defineBuild(config)).toBe(config);

		const manifest = launcherPackageJson("0.1.0-alpha.2", ["aarch64-apple-darwin"]);
		expect(manifest.types).toBe("./index.d.ts");
		expect(manifest.exports).toEqual({
			".": {
				types: "./index.d.ts",
				import: "./index.js",
			},
		});
		for (const module of PLATFORM_MODULES)
			expect(manifest.files).toContain(module.declarationFile);
		expect(manifest.dependencies).toHaveProperty("@types/node");
		expect(manifest.optionalDependencies).toEqual({
			"@maligator/cli-darwin-arm64": "0.1.0-alpha.2",
		});
	});

	it("ships test declarations and links to canonical application guidance", () => {
		const npmRoot = temporaryDirectory();
		try {
			const name = "@maligator/cli";
			stageLauncherPackage(npmRoot, MALIGATOR_VERSION, PACK_TARGETS);
			const manifest = readStagedPackage(npmRoot, name);
			const staged = packageDirectory(npmRoot, name);
			expect(manifest.files).toEqual(
				expect.arrayContaining(["index.d.ts", "platform-api.d.ts", "test-api.d.ts"]),
			);
			expect(readFileSync(path.join(staged, "index.d.ts"), "utf8")).toContain(
				"./platform-api.d.ts",
			);
			expect(readFileSync(path.join(staged, "platform-api.d.ts"), "utf8")).toContain(
				"./test-api.d.ts",
			);
			expect(readFileSync(path.join(staged, "test-api.d.ts"), "utf8")).toContain(
				'declare module "maligator:test"',
			);
		} finally {
			rmSync(npmRoot, { recursive: true, force: true });
		}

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
		"passes its arguments, environment and exit status between the caller and the CLI",
		() => {
			const root = temporaryDirectory();
			const launcher = path.join(root, "bin/maligator.js");
			const binary = path.join(
				root,
				"node_modules/@maligator",
				`cli-${process.platform}-${process.arch}`,
				"bin/maligator",
			);
			for (const file of [launcher, binary])
				mkdirSync(path.dirname(file), { recursive: true });
			copyFileSync(
				path.resolve(import.meta.dirname, "../npm/cli/bin/maligator.js"),
				launcher,
			);
			writeExecutableFixture(
				binary,
				"#!/bin/sh\nprintf '%s\\n' \"$1|$2|$GREETING\"\nexit 7\n",
			);

			const result = spawnSync(process.execPath, [launcher, "alpha", "two words"], {
				encoding: "utf-8",
				env: { ...process.env, GREETING: "hello" },
			});
			expect(result.stdout, result.stderr).toBe("alpha|two words|hello\n");
			expect(result.status).toBe(7);
		},
	);
});

describe("release packages", () => {
	const version = "0.1.0-alpha.9";
	const target = "x86_64-unknown-linux-gnu";
	const manifests = () => [
		runtimePackageJson(version, target, []),
		cliPackageJson(version, target),
		launcherPackageJson(version, [target]),
	];

	/** Stages the CLI and runtime packages with small files, as a build lays them out. */
	function staged(files: Readonly<Record<string, string>>): string {
		const npmRoot = temporaryDirectory();
		const names = Object.keys(files);
		for (const manifest of [
			runtimePackageJson(
				version,
				target,
				names.filter((name) => name.startsWith("lib/")),
			),
			cliPackageJson(version, target),
		]) {
			const directory = packageDirectory(npmRoot, manifest.name);
			for (const file of manifest.files) {
				mkdirSync(path.dirname(path.join(directory, file)), { recursive: true });
				const executable = /^(?:bin|libexec)\//.test(file);
				writeFileSync(path.join(directory, file), files[file] ?? file, {
					mode: executable ? 0o755 : 0o644,
				});
			}
			writeFileSync(path.join(directory, "package.json"), JSON.stringify(manifest));
		}
		return npmRoot;
	}
	const [runtime, cli] = releasePackageNames([target]);

	it("restricts only the CLI to a platform, so that every host installs every runtime", () => {
		const [runtimePackage, cliPackage] = manifests();
		expect(cliPackage).toMatchObject({
			os: ["linux"],
			cpu: ["x64"],
			dependencies: { [runtime!]: version },
		});
		for (const field of ["os", "cpu", "libc"])
			expect(runtimePackage).not.toHaveProperty(field);
	});

	it("publishes each package after the ones it depends on", () => {
		const names = releasePackageNames([target]);
		expect(() => assertPublishable(manifests(), names, version)).not.toThrow();
		expect(() =>
			assertPublishable(manifests().toReversed(), names.toReversed(), version),
		).toThrow("which is not published before it");
		expect(() => assertPublishable(manifests().slice(1), names, version)).toThrow(
			"incomplete or unordered",
		);
	});

	it("writes an archive that holds an installation, with paths of any length", () => {
		const long = `lib/${"nested/".repeat(12)}archive.a`;
		const npmRoot = staged({ [long]: "runtime" });
		const directory = temporaryDirectory();
		const archive = path.join(directory, "release.tar.gz");
		writeInstallationArchive(npmRoot, target, "maligator", archive);
		execFileSync("tar", ["-xzf", archive, "-C", directory]);
		const installation = path.join(directory, "maligator");
		expect(
			readFileSync(path.join(installation, "node_modules", runtime!, long), "utf8"),
		).toBe("runtime");
		for (const file of ["bin/maligator", "libexec/maligator-ld"])
			expect(() =>
				accessSync(path.join(installation, file), constants.X_OK),
			).not.toThrow();
	});

	it("refuses staged files that are unlisted, unrecorded or equal", () => {
		const names = [runtime!, cli!];
		const library = "lib/libmal_runtime.a";
		checkStagedPackages(staged({ [library]: "a" }), names);
		const refusal = (files: Readonly<Record<string, string>>) =>
			expect(() => checkStagedPackages(staged(files), names));

		const unlisted = staged({ [library]: "a" });
		writeFileSync(path.join(packageDirectory(unlisted, runtime!), "lib/left.a"), "left");
		expect(() => checkStagedPackages(unlisted, names)).toThrow(
			"lib/left.a is staged but not packed",
		);
		refusal({ "lib/fable.a": "a" }).toThrow(
			"lib/fable.a has no source and license on record",
		);
		refusal({ [library]: "same", "lib/libmal_host.a": "same" }).toThrow(
			"has the same contents as",
		);
	});

	it("refuses staged files that name a path of the machine that built them", () => {
		const library = "lib/libmal_runtime.a";
		checkBuildPaths(staged({ [library]: "a" }), [runtime!, cli!]);
		expect(() =>
			checkBuildPaths(staged({ [library]: `at ${os.homedir()}/x` }), [runtime!, cli!]),
		).toThrow(`${library} names ${os.homedir()}`);
	});

	it.runIf(process.platform === "darwin")(
		"lets staged files name where Apple's tools are, but no SDK inside",
		() => {
			const library = "lib/libmal_runtime.a";
			const developer = appleDeveloperDirectory(process.env);
			const check = (content: string) => () =>
				checkBuildPaths(staged({ [library]: content }), [runtime!, cli!]);
			expect(check(`${developer}`)).not.toThrow();
			expect(check(`${developer}/SDKs/MacOSX.sdk/usr/include`)).toThrow(
				`${library} names ${developer}/SDKs`,
			);
		},
	);
});

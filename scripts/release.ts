import { execFileSync, spawnSync } from "node:child_process";
import { hash } from "node:crypto";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdtempSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	CLANG_PROFILE_NAMES,
	CLANG_PROFILE_PINS_FILE,
	clangProfileAssetName,
	pinnedClangProfile,
	readClangProfilePin,
	writeClangProfilePins,
} from "../src/clang-profile-pins.ts";
import type { ClangProfileName } from "../src/clang-profile-pins.ts";
import { PLATFORM_MODULES } from "../src/platform/catalog.ts";
import {
	DEVELOPMENT_RUNNER,
	PREBUILT_RUNTIME_DIRECTORY,
	PREBUILT_RUNTIME_MANIFEST,
	PREBUILT_RUNTIME_OVERRIDE,
	prebuiltRuntimeCxxLibraries,
	readPrebuiltDevelopmentRunner,
	readPrebuiltRuntime,
	RELEASE_MACOS_VERSION,
} from "../src/prebuilt-runtime.ts";
import { prepareProductCliBuild } from "../src/product-builder.ts";
import {
	clangMajorVersion,
	nativeRustTarget,
	resolvePathExecutable,
} from "../src/toolchain.ts";
import { requireHeapLimit } from "./heap-limit.ts";
import { prebuildRuntime } from "./prebuild-runtime.ts";
import { createReleaseArchive } from "./release-archive.ts";
import { nextAlphaVersion } from "./release-version.ts";

const repositoryRoot = path.resolve(import.meta.dirname, "..");
const packagePath = path.join(repositoryRoot, "package.json");
const packageLockPath = path.join(repositoryRoot, "package-lock.json");
const versionSourcePath = path.join(repositoryRoot, "src/version.ts");
const releaseRoot = path.join(repositoryRoot, "dist/release");
const releaseSelectionPath = path.join(releaseRoot, "selection.json");
const releaseStartedAt = performance.now();

const NPM_WEB_LOGIN_ARGUMENTS = ["login", "--auth-type", "web"] as const;

export type NpmReleaseAuthentication = "web" | "trusted-publishing";

export function expectedReleaseTag(version: string): string {
	return `v${version}`;
}

export function assertReleaseTag(tag: string, version: string): void {
	const expected = expectedReleaseTag(version);
	if (tag !== expected) {
		throw new Error(`release tag must be ${expected}, received ${tag}`);
	}
}

export function parsePublishReleaseArguments(
	args: Array<string>,
	version: string,
): NpmReleaseAuthentication {
	if (args.length < 2 || args[0] !== "--confirm" || args[1] !== version) {
		throw new Error(`publishing requires --confirm ${version}`);
	}
	if (args.length === 2) return "web";
	if (args.length === 3 && args[2] === "--trusted-publishing") {
		return "trusted-publishing";
	}
	throw new Error(`publishing requires --confirm ${version} [--trusted-publishing]`);
}

export function assertGitHubTrustedPublishingEnvironment(
	environment: NodeJS.ProcessEnv,
	version: string,
): void {
	if (
		environment.GITHUB_ACTIONS !== "true" ||
		environment.ACTIONS_ID_TOKEN_REQUEST_URL === undefined ||
		environment.ACTIONS_ID_TOKEN_REQUEST_TOKEN === undefined
	) {
		throw new Error(
			"trusted publishing requires GitHub Actions with id-token: write permission",
		);
	}
	const releaseTag =
		environment.GITHUB_REF_TYPE === "tag"
			? environment.GITHUB_REF_NAME
			: environment.GITHUB_EVENT_NAME === "workflow_dispatch" &&
				  environment.GITHUB_REF === "refs/heads/main"
				? environment.MALIGATOR_RELEASE_TAG
				: undefined;
	if (releaseTag === undefined) {
		throw new Error("trusted publishing requires a GitHub release tag or main retry");
	}
	assertReleaseTag(releaseTag, version);
}

function formatDuration(milliseconds: number): string {
	const seconds = Math.round(milliseconds / 1000);
	if (seconds < 60) return `${seconds}s`;
	return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

function releaseLog(message: string): void {
	console.log(
		`[release +${formatDuration(performance.now() - releaseStartedAt)}] ${message}`,
	);
}

function npmEnvironment(): NodeJS.ProcessEnv {
	return {
		...process.env,
		NPM_CONFIG_CACHE: path.join(releaseRoot, "npm-cache"),
	};
}

const MEBIBYTE = 1024 ** 2;
// THIRD_PARTY_NOTICES.md is about half of the launcher's packed size and grows with
// every crate the runtime links, so a new crate can cross this budget by itself.
const LAUNCHER_PACKED_SIZE_BUDGET = 72 * 1024;

const targets = [
	{
		rust: "aarch64-apple-darwin",
		platform: "darwin",
		arch: "arm64",
		packageName: "@maligator/cli-darwin-arm64",
		packedSizeBudget: 145 * MEBIBYTE,
	},
	{
		rust: "aarch64-unknown-linux-gnu",
		platform: "linux",
		arch: "arm64",
		packageName: "@maligator/cli-linux-arm64",
		packedSizeBudget: 140 * MEBIBYTE,
	},
	{
		rust: "x86_64-unknown-linux-gnu",
		platform: "linux",
		arch: "x64",
		packageName: "@maligator/cli-linux-x64",
		packedSizeBudget: 155 * MEBIBYTE,
	},
];
const defaultTargets = [targets[0]!];

interface PackageJson {
	name: string;
	version: string;
	[key: string]: unknown;
}

function readJson(file: string): Record<string, unknown> {
	return JSON.parse(readFileSync(file, "utf-8")) as Record<string, unknown>;
}

function writeJson(file: string, value: unknown): void {
	writeFileSync(file, `${JSON.stringify(value, undefined, "\t")}\n`);
}

function packageVersion(): string {
	const value = readJson(packagePath).version;
	if (typeof value !== "string") throw new Error("package.json#version must be a string");
	return value;
}

function nodeDeclarationVersion(): string {
	const dependencies = readJson(packagePath).devDependencies as Record<string, unknown>;
	const version = dependencies["@types/node"];
	if (typeof version !== "string")
		throw new Error("package.json#devDependencies needs @types/node");
	return version;
}

function generatedVersionSource(version: string): string {
	return `// Generated from package.json by scripts/release.ts. Do not edit by hand.
export const MALIGATOR_VERSION = ${JSON.stringify(version)};
`;
}

function assertVersionSynchronized(version: string): void {
	const expected = generatedVersionSource(version);
	if (
		!existsSync(versionSourcePath) ||
		readFileSync(versionSourcePath, "utf-8") !== expected
	) {
		throw new Error("src/version.ts is stale; run `npm run version:alpha`");
	}
}

function incrementAlpha(): void {
	const manifest = readJson(packagePath);
	const current = packageVersion();
	const next = nextAlphaVersion(current);
	manifest.version = next;
	writeJson(packagePath, manifest);

	const lock = readJson(packageLockPath);
	lock.version = next;
	const packages = lock.packages;
	if (typeof packages !== "object" || packages === null) {
		throw new Error("package-lock.json#packages is missing");
	}
	const root = (packages as Record<string, unknown>)[""];
	if (typeof root !== "object" || root === null) {
		throw new Error("package-lock.json root package is missing");
	}
	(root as Record<string, unknown>).version = next;
	writeJson(packageLockPath, lock);
	writeFileSync(versionSourcePath, generatedVersionSource(next));
	console.log(`${current} -> ${next}`);
	pinNewestReleaseProfiles();
}

/**
 * Pins the clang profiles the newest release attached, so the release being prepared
 * builds its CLI with them while it trains the next ones.
 */
function pinNewestReleaseProfiles(): void {
	let releases: Array<{ tagName: string }>;
	try {
		releases = JSON.parse(
			execFileSync(
				"gh",
				["release", "list", "--exclude-drafts", "--limit", "30", "--json", "tagName"],
				{ cwd: repositoryRoot, encoding: "utf-8" },
			),
		) as Array<{ tagName: string }>;
	} catch (error) {
		console.warn(
			`kept ${CLANG_PROFILE_PINS_FILE}: listing the releases failed: ${error instanceof Error ? error.message : String(error)}`,
		);
		return;
	}
	for (const { tagName } of releases) {
		const release = JSON.parse(
			execFileSync("gh", ["release", "view", tagName, "--json", "assets"], {
				cwd: repositoryRoot,
				encoding: "utf-8",
			}),
		) as { assets?: Array<{ name?: string }> };
		if (!release.assets?.some((asset) => asset.name === RELEASE_ASSETS_FILE)) continue;
		const directory = mkdtempSync(path.join(os.tmpdir(), "mal-release-assets-"));
		try {
			execFileSync(
				"gh",
				[
					"release",
					"download",
					tagName,
					"--pattern",
					RELEASE_ASSETS_FILE,
					"--dir",
					directory,
				],
				{ cwd: repositoryRoot, stdio: ["ignore", "ignore", "inherit"] },
			);
			const assets = parseReleaseAssets(
				readJson(path.join(directory, RELEASE_ASSETS_FILE)),
			);
			writeClangProfilePins(repositoryRoot, tagName, assets.profiles);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
		console.log(`pinned the clang profiles ${tagName} attached`);
		return;
	}
	console.log("no release attaches clang profiles yet; the CLI builds without one");
}

function verifyReleaseTag(args: Array<string>): void {
	if (args.length !== 1) {
		throw new Error("usage: npm run release:verify-tag -- <tag>");
	}
	const version = packageVersion();
	assertVersionSynchronized(version);
	assertReleaseTag(args[0]!, version);
	console.log(`Release tag verified: ${args[0]}`);
}

function commonPackageFields(name: string, version: string): PackageJson {
	return {
		name,
		version,
		description: "Ahead-of-time JavaScript compiler and native runtime",
		license: "MIT",
		homepage: "https://github.com/dirkdev98/maligator#readme",
		bugs: { url: "https://github.com/dirkdev98/maligator/issues" },
		repository: {
			type: "git",
			url: "git+https://github.com/dirkdev98/maligator.git",
		},
		keywords: ["javascript", "compiler", "aot", "native", "runtime"],
		publishConfig: { access: "public", tag: "alpha" },
	};
}

const launcherPackageFiles = [
	"bin/maligator.js",
	"index.js",
	"index.d.ts",
	"platform-api.d.ts",
	...PLATFORM_MODULES.map((module) => module.declarationFile).sort(),
	"README.md",
	"LICENSE",
	"THIRD_PARTY_NOTICES.md",
];

export function createLauncherPackageJson(
	version: string,
	platformPackageNames: Array<string>,
): PackageJson {
	return {
		...commonPackageFields("@maligator/cli", version),
		type: "module",
		engines: { node: ">=20.0.0" },
		files: launcherPackageFiles,
		bin: { maligator: "bin/maligator.js" },
		types: "./index.d.ts",
		exports: {
			".": {
				types: "./index.d.ts",
				import: "./index.js",
			},
		},
		dependencies: { "@types/node": nodeDeclarationVersion() },
		optionalDependencies: Object.fromEntries(
			platformPackageNames.map((packageName) => [packageName, version]),
		),
	};
}

// The binary embeds the runtime, so every package carries the third-party notices too.
const LICENSE_FILES = ["LICENSE", "THIRD_PARTY_NOTICES.md"];

function copyLicenses(directory: string): void {
	for (const file of LICENSE_FILES) {
		copyFileSync(path.join(repositoryRoot, file), path.join(directory, file));
	}
}

export function createPlatformPackageJson(
	version: string,
	target: Omit<(typeof targets)[number], "packedSizeBudget">,
): PackageJson {
	return {
		...commonPackageFields(target.packageName, version),
		os: [target.platform],
		cpu: [target.arch],
		files: ["bin/maligator", PREBUILT_RUNTIME_DIRECTORY, ...LICENSE_FILES],
		bin: { maligator: "bin/maligator" },
	};
}

function stagePlatformPackage(
	target: (typeof targets)[number],
	version: string,
	artifactDirectory: string,
): string {
	const directory = path.join(releaseRoot, "npm", target.packageName.split("/")[1]!);
	const binaryPath = path.join(directory, "bin/maligator");
	mkdirSync(path.dirname(binaryPath), { recursive: true });
	copyFileSync(path.join(artifactDirectory, "bin/maligator"), binaryPath);
	chmodSync(binaryPath, 0o755);
	copyLicenses(directory);
	writeJson(
		path.join(directory, "package.json"),
		createPlatformPackageJson(version, target),
	);
	return directory;
}

function stageLauncherPackage(version: string, selected: typeof targets): string {
	const directory = path.join(releaseRoot, "npm/cli");
	mkdirSync(path.join(directory, "bin"), { recursive: true });
	copyFileSync(
		path.join(repositoryRoot, "npm/cli/bin/maligator.js"),
		path.join(directory, "bin/maligator.js"),
	);
	chmodSync(path.join(directory, "bin/maligator.js"), 0o755);
	copyFileSync(
		path.join(repositoryRoot, "npm/cli/README.md"),
		path.join(directory, "README.md"),
	);
	copyFileSync(
		path.join(repositoryRoot, "npm/cli/index.js"),
		path.join(directory, "index.js"),
	);
	copyFileSync(
		path.join(repositoryRoot, "src/public-api.d.ts"),
		path.join(directory, "index.d.ts"),
	);
	for (const module of [...PLATFORM_MODULES, { declarationFile: "platform-api.d.ts" }]) {
		copyFileSync(
			path.join(repositoryRoot, "src", module.declarationFile),
			path.join(directory, module.declarationFile),
		);
	}
	copyLicenses(directory);
	writeJson(
		path.join(directory, "package.json"),
		createLauncherPackageJson(
			version,
			selected.map((target) => target.packageName),
		),
	);
	return directory;
}

function selectedTargets(args: Array<string>): typeof targets {
	if (args.length === 0) return defaultTargets;
	if (args.length === 1 && args[0] === "--all-targets") return targets;
	if (args.length !== 2 || args[0] !== "--target") {
		throw new Error(
			"usage: npm run release:build -- [--all-targets | --target <rust-triple>]",
		);
	}
	const selected = targets.find((target) => target.rust === args[1]);
	if (selected === undefined) throw new Error(`unsupported release target: ${args[1]}`);
	return [selected];
}

export function selectReleaseTargetTriples(args: Array<string>): Array<string> {
	return selectedTargets(args).map((target) => target.rust);
}

function buildRelease(args: Array<string>): void {
	const version = packageVersion();
	assertVersionSynchronized(version);
	const selected = selectedTargets(args);
	const productCli = prepareProductCliBuild(repositoryRoot);
	rmSync(releaseRoot, { recursive: true, force: true });
	mkdirSync(path.join(releaseRoot, "artifacts"), { recursive: true });
	releaseLog(
		`building ${version} for ${selected.length} target${selected.length === 1 ? "" : "s"}: ${selected.map((target) => target.rust).join(", ")}`,
	);
	const cliProfile = pinnedClangProfile(repositoryRoot, "cli");
	releaseLog(
		cliProfile === undefined
			? "no pinned CLI clang profile; the CLI builds without one"
			: `the CLI builds with the clang profile ${readClangProfilePin(repositoryRoot, "cli")!.release} attached`,
	);
	const host = nativeRustTarget(process.platform, process.arch);
	for (const [index, target] of selected.entries()) {
		const targetStartedAt = performance.now();
		const prefix = `[${index + 1}/${selected.length} ${target.rust}]`;
		releaseLog(`${prefix} build started`);
		const rootName = releaseRootName(version, target);
		const artifactDirectory = path.join(releaseRoot, "artifacts", rootName);
		// macOS builds with the host's Apple clang and linker, the toolchain macOS users
		// build with. Linux targets keep Zig, which links against the oldest glibc the
		// packages support instead of the build host's.
		const native = target.platform === "darwin";
		if (native && target.rust !== host)
			throw new Error(`build ${target.rust} on a host of that platform`);
		const deploymentTarget = process.env.MACOSX_DEPLOYMENT_TARGET;
		if (target.platform === "darwin")
			process.env.MACOSX_DEPLOYMENT_TARGET = RELEASE_MACOS_VERSION;
		try {
			productCli.build({
				outDir: path.join(releaseRoot, "build", target.rust),
				name: "maligator",
				target: native ? undefined : target.rust,
				production: true,
				pgo: cliProfile === undefined ? undefined : { kind: "use", path: cliProfile },
				artifactDirectory,
				onProgress: (message) => releaseLog(`${prefix} ${message}`),
			});
		} finally {
			if (deploymentTarget === undefined) delete process.env.MACOSX_DEPLOYMENT_TARGET;
			else process.env.MACOSX_DEPLOYMENT_TARGET = deploymentTarget;
		}
		releaseLog(`${prefix} creating deterministic archive`);
		createReleaseArchive(
			artifactDirectory,
			path.join(releaseRoot, "artifacts", `${rootName}.tar.gz`),
			rootName,
		);
		releaseLog(`${prefix} staging ${target.packageName}`);
		const platformPackage = stagePlatformPackage(target, version, artifactDirectory);
		prebuildRuntime(
			target.rust,
			path.join(platformPackage, PREBUILT_RUNTIME_DIRECTORY),
			(message) => releaseLog(`${prefix} ${message}`),
		);
		releaseLog(
			`${prefix} complete in ${formatDuration(performance.now() - targetStartedAt)}`,
		);
	}
	stageSelection(version, selected);
	releaseLog(`release artifacts ready: ${releaseRoot}`);
}

function releaseRootName(
	version: string,
	target: Pick<(typeof targets)[number], "rust">,
): string {
	return `maligator-v${version}-${target.rust}`;
}

function stageSelection(version: string, selected: typeof targets): void {
	rmSync(path.join(releaseRoot, "npm/cli"), { recursive: true, force: true });
	stageLauncherPackage(version, selected);
	writeJson(releaseSelectionPath, {
		schema: 1,
		version,
		targets: selected.map((target) => target.rust),
	});
}

/**
 * Stage the launcher and selection over targets that separate `build --target` runs
 * produced and that were merged into one release root, so `pack` sees one build.
 */
function assembleRelease(args: Array<string>): void {
	const version = packageVersion();
	assertVersionSynchronized(version);
	const selected = selectedTargets(args);
	for (const target of selected) {
		const rootName = releaseRootName(version, target);
		const platformPackage = path.join(
			releaseRoot,
			"npm",
			target.packageName.split("/")[1]!,
		);
		const missing = [
			path.join(releaseRoot, "artifacts", rootName, "bin/maligator"),
			path.join(releaseRoot, "artifacts", `${rootName}.tar.gz`),
			path.join(platformPackage, "bin/maligator"),
			path.join(platformPackage, PREBUILT_RUNTIME_DIRECTORY, PREBUILT_RUNTIME_MANIFEST),
		].filter((file) => !existsSync(file));
		if (missing.length > 0) {
			throw new Error(
				`release build output for ${target.rust} is missing: ${missing.join(", ")}`,
			);
		}
	}
	stageSelection(version, selected);
	releaseLog(
		`assembled ${version} for ${selected.map((target) => target.rust).join(", ")}`,
	);
}

function smokeRelease(): void {
	releaseLog("preparing host release smoke");
	const target = targets.find(
		(candidate) =>
			candidate.platform === process.platform && candidate.arch === process.arch,
	);
	if (target === undefined) {
		throw new Error(
			`release smoke is unsupported on ${process.platform}-${process.arch}`,
		);
	}

	const version = packageVersion();
	assertVersionSynchronized(version);
	const binary = path.join(
		releaseRoot,
		"artifacts",
		releaseRootName(version, target),
		"bin/maligator",
	);
	if (!existsSync(binary)) {
		throw new Error(
			`host release binary is missing; run \`npm run release:build -- --target ${target.rust}\``,
		);
	}
	const smokeRoot = mkdtempSync(path.join(os.tmpdir(), "maligator-release-smoke-"));
	const project = path.join(smokeRoot, "project");
	const tools = path.join(smokeRoot, "tools");
	mkdirSync(project);
	mkdirSync(tools);

	const originalPath = process.env.PATH ?? "";
	const rustup = resolvePathExecutable("rustup", originalPath);
	const rustDirectory = path.join(repositoryRoot, "runtime/rust");
	const requiredTools: Array<[string, string]> = [
		["cc", process.env.CC?.trim() || "cc"],
		["c++", process.env.CXX?.trim() || "c++"],
		["ar", "ar"],
		["rustup", rustup],
		[
			"cargo",
			execFileSync(rustup, ["which", "cargo"], {
				cwd: rustDirectory,
				encoding: "utf-8",
			}).trim(),
		],
		[
			"rustc",
			execFileSync(rustup, ["which", "rustc"], {
				cwd: rustDirectory,
				encoding: "utf-8",
			}).trim(),
		],
	];
	// The isolated Linux smoke needs the selected Clang's matching archiver to index LTO bitcode.
	if (process.platform === "linux") {
		const cc = requiredTools[0]![1];
		const major = clangMajorVersion(
			execFileSync(
				cc.includes(path.sep) ? cc : resolvePathExecutable(cc, originalPath),
				["--version"],
				{ encoding: "utf-8" },
			),
		);
		if (major === undefined)
			throw new Error(`the Linux release smoke requires clang: ${cc}`);
		requiredTools.push(
			["as", "as"],
			["ld", "ld"],
			[`llvm-ar-${major}`, `llvm-ar-${major}`],
		);
	}
	for (const [name, executable] of requiredTools) {
		const source = executable.includes(path.sep)
			? executable
			: resolvePathExecutable(executable, originalPath);
		symlinkSync(source, path.join(tools, name));
	}
	for (const optional of ["strip", "make", "ninja", "ranlib"]) {
		try {
			symlinkSync(
				resolvePathExecutable(optional, originalPath),
				path.join(tools, optional),
			);
		} catch {
			// Optional accelerators must not prevent the release smoke from running.
		}
	}

	const environment = {
		...process.env,
		PATH: tools,
		CC: path.join(tools, "cc"),
		CXX: path.join(tools, "c++"),
	};
	const invoke = (args: Array<string>): string => {
		const result = spawnSync(binary, args, {
			cwd: project,
			env: environment,
			encoding: "utf-8",
			maxBuffer: 16 * 1024 * 1024,
		});
		if (result.error !== undefined) throw result.error;
		if (result.status !== 0) {
			throw new Error(
				`release command ${args[0]} ${result.signal === null ? `exited with ${result.status}` : `terminated by ${result.signal}`}\n${result.stderr.slice(-16_384)}`,
			);
		}
		return result.stdout;
	};

	try {
		releaseLog("checking CLI metadata and isolated toolchain");
		if (!invoke(["--help"]).includes("maligator <command>")) {
			throw new Error("host release binary did not print CLI help");
		}
		const reportedVersion = invoke(["--version"]).trim();
		if (reportedVersion !== version) {
			throw new Error(
				`host release binary reported ${reportedVersion}, expected ${version}`,
			);
		}
		if (!invoke(["doctor"]).includes("Toolchain is ready.")) {
			throw new Error("host release binary did not accept the isolated toolchain");
		}
		invoke(["init"]);
		writeFileSync(
			path.join(project, "maligator.build.ts"),
			`export default { entry: "main.ts", outputName: "release-smoke" };\n`,
		);
		writeFileSync(path.join(project, "main.ts"), `console.log("release smoke app");\n`);
		releaseLog("building and executing isolated smoke application");
		const artifact = path.join(smokeRoot, "application");
		invoke(["build", "--production", "--artifact", artifact, "--verbose"]);
		const applicationOutput = execFileSync(path.join(artifact, "bin/release-smoke"), [], {
			cwd: smokeRoot,
			env: { PATH: tools },
			encoding: "utf-8",
		});
		if (applicationOutput.trim() !== "release smoke app") {
			throw new Error(`release-built application reported ${applicationOutput.trim()}`);
		}
	} finally {
		rmSync(smokeRoot, { recursive: true, force: true });
	}
	releaseLog(`host release smoke passed: ${target.rust}`);
	console.log(`Host release smoke passed: ${target.rust}`);
}

interface PackedPackage {
	name: string;
	filename: string;
	files: Array<{ path: string }>;
}

export interface ReleasePackageEntry {
	name: string;
	file: string;
	sha256: string;
}

export interface ReleaseManifest {
	schema: 2;
	version: string;
	targets: Array<string>;
	packages: Array<ReleasePackageEntry>;
}

/**
 * The manifest of a release's assets beside the npm packages: the clang profiles it
 * trained and the release archives. Preparing the next release pins its profiles.
 */
export const RELEASE_ASSETS_FILE = "release-assets.json";

interface ReleaseAssetEntry {
	file: string;
	sha256: string;
}

export interface ReleaseAssets {
	schema: 1;
	version: string;
	profiles: Record<ClangProfileName, ReleaseAssetEntry>;
	archives: Array<ReleaseAssetEntry & { target: string }>;
}

/**
 * Digests the release archives `pack` stages next to the tarballs and the clang
 * profiles `scripts/clang-profiles.ts release` writes there.
 */
export function collectReleaseAssets(
	directory: string,
	version: string,
	targets: ReadonlyArray<string>,
): ReleaseAssets {
	const entry = (file: string): ReleaseAssetEntry => {
		const source = path.join(directory, file);
		if (!existsSync(source)) throw new Error(`the release is missing ${file}`);
		return { file, sha256: hash("sha256", readFileSync(source), "hex") };
	};
	return {
		schema: 1,
		version,
		profiles: Object.fromEntries(
			CLANG_PROFILE_NAMES.map((name) => [
				name,
				entry(clangProfileAssetName(version, name)),
			]),
		) as Record<ClangProfileName, ReleaseAssetEntry>,
		archives: targets.map((target) => ({
			target,
			...entry(`${releaseRootName(version, { rust: target })}.tar.gz`),
		})),
	};
}

export function parseReleaseAssets(value: Record<string, unknown>): ReleaseAssets {
	const asset = (entry: unknown): entry is ReleaseAssetEntry => {
		if (typeof entry !== "object" || entry === null) return false;
		const { file, sha256 } = entry as Record<string, unknown>;
		return (
			typeof file === "string" &&
			file === path.basename(file) &&
			typeof sha256 === "string" &&
			/^[a-f0-9]{64}$/.test(sha256)
		);
	};
	const profiles = value.profiles as Record<string, unknown> | null | undefined;
	if (
		value.schema !== 1 ||
		typeof value.version !== "string" ||
		typeof profiles !== "object" ||
		profiles === null ||
		!CLANG_PROFILE_NAMES.every((name) => asset(profiles[name])) ||
		!Array.isArray(value.archives) ||
		!value.archives.every(
			(archive: unknown) =>
				asset(archive) && typeof (archive as { target?: unknown }).target === "string",
		)
	)
		throw new Error(`invalid ${RELEASE_ASSETS_FILE}`);
	return value as unknown as ReleaseAssets;
}

function packDirectory(
	directory: string,
	destination: string,
	expectedFiles: Array<string>,
	packedSizeBudget: number,
): string {
	const output = execFileSync(
		"npm",
		["pack", "--json", "--pack-destination", destination],
		{ cwd: directory, encoding: "utf-8", env: npmEnvironment() },
	);
	const result = JSON.parse(output) as Array<PackedPackage>;
	const packed = result[0];
	if (packed === undefined || packed.filename === undefined) {
		throw new Error(`npm pack returned no filename for ${directory}`);
	}
	const filename = packed.filename;
	const actualFiles = packed.files.map((file) => file.path).sort();
	const expected = [...expectedFiles, "package.json"].sort();
	if (JSON.stringify(actualFiles) !== JSON.stringify(expected)) {
		throw new Error(
			`unexpected npm pack contents for ${packed.name}: ${actualFiles.join(", ")}`,
		);
	}
	const tarball = path.join(destination, filename);
	const { size } = statSync(tarball);
	if (size > packedSizeBudget) {
		throw new Error(
			`${packed.name} is ${size} packed bytes and exceeds its ${packedSizeBudget}-byte budget`,
		);
	}
	releaseLog(`packed ${packed.name} at ${size} bytes (budget ${packedSizeBudget})`);
	return tarball;
}

function smokePackedLauncher(
	target: (typeof targets)[number],
	platformTarball: string,
	launcherTarball: string,
	version: string,
): void {
	if (target.platform !== process.platform || target.arch !== process.arch) return;
	const smokeRoot = path.join(releaseRoot, "pack-smoke");
	mkdirSync(smokeRoot, { recursive: true });
	const project = mkdtempSync(path.join(smokeRoot, "project-"));
	try {
		writeJson(path.join(project, "package.json"), {
			name: "maligator-release-smoke",
			version: "0.0.0",
			private: true,
		});
		const installArguments = [
			"install",
			"--ignore-scripts",
			"--no-audit",
			"--no-fund",
			"--omit=optional",
			"--prefer-offline",
		];
		execFileSync("npm", [...installArguments, launcherTarball, platformTarball], {
			cwd: project,
			stdio: "pipe",
			env: npmEnvironment(),
		});
		const launcher = path.join(project, "node_modules/.bin/maligator");
		const output = execFileSync(launcher, ["--version"], {
			cwd: project,
			encoding: "utf-8",
		});
		if (output.trim() !== version) {
			throw new Error(`packed launcher reported ${output.trim()}, expected ${version}`);
		}
		writeFileSync(path.join(project, "maligator.build.ts"), "export default {};\n");
		writeFileSync(
			path.join(project, "main.mts"),
			'import { createServer } from "node:http";\n' +
				'console.log(typeof createServer, new URL("http://localhost/").hostname);\n',
		);
		const env: NodeJS.ProcessEnv = {
			...process.env,
			MALIGATOR_CACHE_DIR: path.join(project, "native-cache"),
			MALIGATOR_CACHE_MAINTENANCE: "off",
		};
		delete env[PREBUILT_RUNTIME_OVERRIDE];
		const tools = path.join(project, "node-only");
		mkdirSync(tools);
		symlinkSync(process.execPath, path.join(tools, "node"));
		const runConfig = path.join(project, "run.build.ts");
		writeFileSync(runConfig, "export default { engine: { intl: { enabled: true } } };\n");
		const toolchainFreeTemporary = path.join(project, "toolchain-free-tmp");
		mkdirSync(toolchainFreeTemporary);
		const toolchainFreeEnvironment = {
			...env,
			TMPDIR: toolchainFreeTemporary,
			PATH: tools,
			CC: path.join(tools, "unavailable-cc"),
			CXX: path.join(tools, "unavailable-cxx"),
			ZIG: path.join(tools, "unavailable-zig"),
		};
		const run = spawnSync(
			launcher,
			["run", "--verbose", "--config", runConfig, "main.mts"],
			{
				cwd: project,
				env: toolchainFreeEnvironment,
				encoding: "utf8",
				timeout: 60_000,
			},
		);
		if (run.error !== undefined) throw run.error;
		if (
			run.status !== 0 ||
			run.stdout.trim() !== "function localhost" ||
			!run.stderr.includes(DEVELOPMENT_RUNNER) ||
			run.stderr.includes("Native phase · link:")
		) {
			throw new Error(
				`packed launcher did not run with the packaged executable on a Node-only PATH\n${run.stderr.slice(-16_384)}`,
			);
		}
		writeFileSync(
			path.join(project, "smoke.test.mts"),
			'import { expect, test } from "maligator:test";\n' +
				'test("formats numbers", () => expect(new Intl.NumberFormat("en").format(1000)).toBe("1,000"));\n' +
				'test("runs without the application supervisor bridge", () => expect(Reflect.get(globalThis, "mal")).toBe(undefined));\n',
		);
		const testOutput = execFileSync(
			launcher,
			["test", "--config", runConfig, "smoke.test.mts"],
			{
				cwd: project,
				env: toolchainFreeEnvironment,
				encoding: "utf8",
				timeout: 60_000,
			},
		);
		if (!testOutput.includes("2 passed, 0 failed"))
			throw new Error(
				`packed launcher did not pass its toolchain-free test\n${testOutput}`,
			);
		if (
			readdirSync(toolchainFreeTemporary, { recursive: true, withFileTypes: true }).some(
				(entry) => entry.name === "dev_main.c",
			)
		)
			throw new Error(
				"toolchain-free packaged run or test extracted the runtime sources",
			);
		const build = spawnSync(launcher, ["build", "--verbose", "main.mts"], {
			cwd: project,
			env,
			encoding: "utf8",
			maxBuffer: 16 * 1024 * 1024,
		});
		if (build.error !== undefined) throw build.error;
		if (
			build.status !== 0 ||
			!build.stderr.includes("Native phase · runtime prebuilt:") ||
			!build.stderr.includes("Native phase · rust prebuilt:")
		)
			throw new Error(
				`packed launcher did not link its prebuilt runtime\n${build.stderr.slice(-16_384)}`,
			);
		const builtOutput = execFileSync(build.stdout.trim(), [], {
			cwd: project,
			encoding: "utf8",
		});
		if (builtOutput.trim() !== "function localhost")
			throw new Error(
				`packed launcher built an application reporting ${builtOutput.trim()}`,
			);
	} finally {
		rmSync(project, { recursive: true, force: true });
	}
}

function packRelease(args: Array<string>): void {
	const version = packageVersion();
	assertVersionSynchronized(version);
	const selected = selectedTargets(args);
	const selection = readJson(releaseSelectionPath);
	const selectedNames = selected.map((target) => target.rust);
	if (
		selection.version !== version ||
		JSON.stringify(selection.targets) !== JSON.stringify(selectedNames)
	) {
		throw new Error(
			"packed targets must match the preceding release build; rebuild with the same target options",
		);
	}
	const npmRoot = path.join(releaseRoot, "npm");
	const packs = path.join(releaseRoot, "packs");
	rmSync(packs, { recursive: true, force: true });
	mkdirSync(packs, { recursive: true });
	const packedPackages: Array<{ name: string; file: string; sha256: string }> = [];
	const platformTarballs = new Map<string, string>();
	releaseLog(
		`packing ${selected.length + 1} npm package${selected.length === 0 ? "" : "s"}`,
	);
	for (const [index, target] of selected.entries()) {
		releaseLog(`[${index + 1}/${selected.length + 1}] packing ${target.packageName}`);
		const directory = path.join(npmRoot, target.packageName.split("/")[1]!);
		if (!existsSync(directory)) {
			throw new Error("build the complete target matrix before packing");
		}
		const runtimeDirectory = path.join(directory, PREBUILT_RUNTIME_DIRECTORY);
		const bundle = readPrebuiltRuntime(runtimeDirectory, target.rust);
		if (bundle === undefined)
			throw new Error(`invalid prebuilt runtime for ${target.rust}`);
		if (readPrebuiltDevelopmentRunner(runtimeDirectory, target.rust) === undefined)
			throw new Error(`invalid prebuilt runner for ${target.rust}`);
		const runtimeFiles = [
			PREBUILT_RUNTIME_MANIFEST,
			...bundle.manifest.files.map(({ name }) => name),
			DEVELOPMENT_RUNNER,
			...prebuiltRuntimeCxxLibraries(target.rust).map(
				({ license }) => `LICENSE.${license}`,
			),
		].map((file) => `${PREBUILT_RUNTIME_DIRECTORY}/${file}`);
		const packed = packDirectory(
			directory,
			packs,
			[...LICENSE_FILES, "bin/maligator", ...runtimeFiles],
			target.packedSizeBudget,
		);
		platformTarballs.set(target.rust, packed);
		packedPackages.push({
			name: target.packageName,
			file: path.basename(packed),
			sha256: hash("sha256", readFileSync(packed), "hex"),
		});
	}
	const launcher = path.join(npmRoot, "cli");
	if (!existsSync(launcher)) throw new Error("launcher package is missing");
	releaseLog(`[${selected.length + 1}/${selected.length + 1}] packing @maligator/cli`);
	const packedLauncher = packDirectory(
		launcher,
		packs,
		launcherPackageFiles,
		LAUNCHER_PACKED_SIZE_BUDGET,
	);
	packedPackages.push({
		name: "@maligator/cli",
		file: path.basename(packedLauncher),
		sha256: hash("sha256", readFileSync(packedLauncher), "hex"),
	});
	for (const target of selected) {
		if (target.platform === process.platform && target.arch === process.arch) {
			releaseLog(`smoke-testing packed launcher for ${target.rust}`);
		}
		smokePackedLauncher(
			target,
			platformTarballs.get(target.rust)!,
			packedLauncher,
			version,
		);
	}
	writeJson(path.join(packs, "packages.json"), {
		schema: 2,
		version,
		targets: selectedNames,
		packages: packedPackages,
	});
	for (const target of selected) {
		const archive = `${releaseRootName(version, target)}.tar.gz`;
		copyFileSync(path.join(releaseRoot, "artifacts", archive), path.join(packs, archive));
	}
	releaseLog(`npm tarballs and release archives ready: ${packs}`);
}

export function parseReleaseManifest(
	manifest: Record<string, unknown>,
	version: string,
): ReleaseManifest {
	if (
		manifest.schema !== 2 ||
		manifest.version !== version ||
		!Array.isArray(manifest.targets) ||
		!manifest.targets.every((target) => typeof target === "string") ||
		!Array.isArray(manifest.packages)
	) {
		throw new Error("packed package manifest does not match the release version");
	}
	const packages = manifest.packages.map((value) => {
		if (typeof value !== "object" || value === null) {
			throw new Error("invalid packed package manifest");
		}
		const entry = value as Record<string, unknown>;
		if (
			typeof entry.name !== "string" ||
			typeof entry.file !== "string" ||
			entry.file !== path.basename(entry.file) ||
			!entry.file.endsWith(".tgz") ||
			typeof entry.sha256 !== "string" ||
			!/^[a-f0-9]{64}$/.test(entry.sha256)
		) {
			throw new Error("invalid packed package manifest");
		}
		return entry as unknown as ReleasePackageEntry;
	});
	return {
		schema: 2,
		version,
		targets: manifest.targets,
		packages,
	};
}

function readReleaseManifest(version: string): ReleaseManifest {
	return parseReleaseManifest(
		readJson(path.join(releaseRoot, "packs/packages.json")),
		version,
	);
}

function verifiedTarball(entry: ReleasePackageEntry): Buffer {
	const tarball = path.join(releaseRoot, "packs", entry.file);
	const bytes = readFileSync(tarball);
	if (hash("sha256", bytes, "hex") !== entry.sha256) {
		throw new Error(`packed tarball changed: ${entry.file}`);
	}
	return bytes;
}

function assertCleanWorktree(): void {
	const status = execFileSync("git", ["status", "--porcelain"], {
		cwd: repositoryRoot,
		encoding: "utf-8",
	});
	if (status.trim() !== "") throw new Error("refusing to release from a dirty worktree");
}

function assertGitHubReleaseImmutability(): void {
	const settings = JSON.parse(
		execFileSync(
			"gh",
			[
				"api",
				"-H",
				"X-GitHub-Api-Version: 2026-03-10",
				"repos/dirkdev98/maligator/immutable-releases",
			],
			{ cwd: repositoryRoot, encoding: "utf-8" },
		),
	) as { enabled?: boolean };
	if (settings.enabled !== true) {
		throw new Error("enable GitHub immutable releases before uploading npm assets");
	}
}

function createGitHubRelease(args: Array<string>): void {
	const version = packageVersion();
	if (args.length !== 2 || args[0] !== "--confirm" || args[1] !== version) {
		throw new Error(`creating a GitHub release requires --confirm ${version}`);
	}
	assertVersionSynchronized(version);
	assertCleanWorktree();
	const notesFile = path.join(repositoryRoot, "docs/releases", `${version}.md`);
	if (!existsSync(notesFile)) {
		throw new Error(`write the release notes in docs/releases/${version}.md first`);
	}
	const head = execFileSync("git", ["rev-parse", "HEAD"], {
		cwd: repositoryRoot,
		encoding: "utf-8",
	}).trim();
	const remoteMain = execFileSync("git", ["rev-parse", "origin/main"], {
		cwd: repositoryRoot,
		encoding: "utf-8",
	}).trim();
	if (head !== remoteMain) {
		throw new Error("GitHub releases require HEAD to equal the pushed origin/main");
	}
	assertGitHubReleaseImmutability();

	const manifest = readReleaseManifest(version);
	for (const entry of manifest.packages) verifiedTarball(entry);
	const tag = expectedReleaseTag(version);
	const packs = path.join(releaseRoot, "packs");
	const releaseAssets = collectReleaseAssets(packs, version, manifest.targets);
	writeJson(path.join(packs, RELEASE_ASSETS_FILE), releaseAssets);
	const assets = [
		path.join(packs, "packages.json"),
		path.join(packs, RELEASE_ASSETS_FILE),
		...manifest.packages.map((entry) => path.join(packs, entry.file)),
		...[...Object.values(releaseAssets.profiles), ...releaseAssets.archives].map(
			(entry) => path.join(packs, entry.file),
		),
	];
	releaseLog(`creating draft GitHub prerelease ${tag} with ${assets.length} assets`);
	execFileSync(
		"gh",
		[
			"release",
			"create",
			tag,
			...assets,
			"--draft",
			"--prerelease",
			"--latest=false",
			"--target",
			head,
			"--title",
			`Maligator ${tag}`,
			"--notes-file",
			notesFile,
		],
		{ cwd: repositoryRoot, stdio: "inherit" },
	);
	const release = JSON.parse(
		execFileSync(
			"gh",
			["release", "view", tag, "--json", "assets,isDraft,tagName,targetCommitish"],
			{ cwd: repositoryRoot, encoding: "utf-8" },
		),
	) as {
		assets?: Array<{ name?: string }>;
		isDraft?: boolean;
		tagName?: string;
		targetCommitish?: string;
	};
	const expectedAssets = assets.map((asset) => path.basename(asset)).sort();
	const actualAssets = (release.assets ?? [])
		.map((asset) => asset.name)
		.filter((name): name is string => name !== undefined)
		.sort();
	if (
		release.isDraft !== true ||
		release.tagName !== tag ||
		release.targetCommitish !== head ||
		JSON.stringify(actualAssets) !== JSON.stringify(expectedAssets)
	) {
		throw new Error(`draft GitHub release ${tag} did not retain the expected assets`);
	}
	releaseLog(`publishing GitHub prerelease ${tag}; this triggers npm publication`);
	execFileSync("gh", ["release", "edit", tag, "--draft=false"], {
		cwd: repositoryRoot,
		stdio: "inherit",
	});
	const published = JSON.parse(
		execFileSync("gh", ["release", "view", tag, "--json", "isImmutable,url"], {
			cwd: repositoryRoot,
			encoding: "utf-8",
		}),
	) as { isImmutable?: boolean; url?: string };
	if (published.isImmutable !== true) {
		throw new Error(`published GitHub release ${tag} is not immutable`);
	}
	releaseLog(`immutable GitHub release ready: ${published.url ?? tag}`);
}

export function preparedTarballIntegrity(bytes: Uint8Array): string {
	return `sha512-${hash("sha512", bytes, "base64")}`;
}

export function matchingPublishedIntegrity(
	packageName: string,
	publishedIntegrity: string | undefined,
	tarball: Uint8Array,
): boolean {
	if (publishedIntegrity === undefined) return false;
	const preparedIntegrity = preparedTarballIntegrity(tarball);
	if (publishedIntegrity !== preparedIntegrity) {
		throw new Error(
			`${packageName} is already published with different contents; refusing to continue`,
		);
	}
	return true;
}

function publishedPackageIntegrity(
	packageName: string,
	version: string,
): string | undefined {
	const view = spawnSync(
		"npm",
		["view", `${packageName}@${version}`, "dist.integrity", "--json"],
		{
			cwd: repositoryRoot,
			encoding: "utf-8",
			env: npmEnvironment(),
		},
	);
	if (view.error !== undefined) throw view.error;
	if (view.status !== 0) {
		const output = `${view.stdout ?? ""}\n${view.stderr ?? ""}`;
		if (output.includes("E404") || output.includes("No match found for version")) {
			return undefined;
		}
		throw new Error(
			view.signal === null
				? `npm view exited with status ${view.status}: ${output.trim()}`
				: `npm view terminated by ${view.signal}`,
		);
	}
	const integrity: unknown = JSON.parse(view.stdout);
	if (typeof integrity !== "string") {
		throw new Error(`npm returned invalid integrity metadata for ${packageName}`);
	}
	return integrity;
}

function publishRelease(args: Array<string>): void {
	const version = packageVersion();
	const authentication = parsePublishReleaseArguments(args, version);
	assertVersionSynchronized(version);
	assertCleanWorktree();
	const manifest = readReleaseManifest(version);
	const selected = manifest.targets.map((rust) => {
		const target = targets.find((candidate) => candidate.rust === rust);
		if (target === undefined) throw new Error(`unsupported release target: ${rust}`);
		return target;
	});
	const expectedNames = [
		...selected.map((target) => target.packageName),
		"@maligator/cli",
	];
	const actualNames = manifest.packages.map((entry) => entry.name);
	if (JSON.stringify(actualNames) !== JSON.stringify(expectedNames)) {
		throw new Error("refusing to publish an incomplete or unordered package set");
	}
	if (authentication === "trusted-publishing") {
		assertGitHubTrustedPublishingEnvironment(process.env, version);
		releaseLog("authenticating to npm with GitHub Actions trusted publishing");
	} else {
		releaseLog("authenticating to npm with web login");
		const login = spawnSync("npm", [...NPM_WEB_LOGIN_ARGUMENTS], {
			cwd: repositoryRoot,
			stdio: ["inherit", "inherit", "inherit"],
			env: npmEnvironment(),
		});
		if (login.error !== undefined) throw login.error;
		if (login.status !== 0) {
			throw new Error(
				login.signal === null
					? `npm web login exited with status ${login.status}`
					: `npm web login terminated by ${login.signal}`,
			);
		}
	}
	releaseLog(`publishing ${expectedNames.length} packages under the alpha tag`);
	for (const [index, entry] of manifest.packages.entries()) {
		const tarball = path.join(releaseRoot, "packs", entry.file);
		const tarballBytes = verifiedTarball(entry);
		const packageName = expectedNames[index]!;
		if (
			matchingPublishedIntegrity(
				packageName,
				publishedPackageIntegrity(packageName, version),
				tarballBytes,
			)
		) {
			releaseLog(
				`[${index + 1}/${expectedNames.length}] ${packageName} already published; integrity matches`,
			);
			continue;
		}
		releaseLog(`[${index + 1}/${expectedNames.length}] publishing ${packageName}`);
		const publish = spawnSync(
			"npm",
			["publish", tarball, "--access", "public", "--tag", "alpha"],
			{
				cwd: repositoryRoot,
				// npm owns the complete exchange: either the interactive OTP prompt
				// or the GitHub Actions OIDC token exchange.
				stdio: ["inherit", "inherit", "inherit"],
				env: npmEnvironment(),
			},
		);
		if (publish.error !== undefined) throw publish.error;
		if (publish.status !== 0) {
			throw new Error(
				publish.signal === null
					? `npm publish exited with status ${publish.status}`
					: `npm publish terminated by ${publish.signal}`,
			);
		}
	}
	releaseLog(`published ${version} under the alpha tag`);
}

function usage(): never {
	throw new Error(
		"usage: node scripts/release.ts <version-alpha|verify-tag|build|assemble|pack|create-github|publish|smoke> [options]",
	);
}

if (import.meta.main) {
	const command = process.argv[2];
	if (command === "version-alpha") incrementAlpha();
	else if (command === "verify-tag") verifyReleaseTag(process.argv.slice(3));
	else if (command === "build") {
		requireHeapLimit(8192);
		buildRelease(process.argv.slice(3));
	} else if (command === "assemble") assembleRelease(process.argv.slice(3));
	else if (command === "pack") packRelease(process.argv.slice(3));
	else if (command === "create-github") createGitHubRelease(process.argv.slice(3));
	else if (command === "publish") publishRelease(process.argv.slice(3));
	else if (command === "smoke") smokeRelease();
	else usage();
}

import { execFileSync, spawnSync } from "node:child_process";
import { hash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import * as path from "node:path";
import { SOURCE_ROOT_OVERRIDE, RUNTIME_PACK_OVERRIDE } from "../src/application-build.ts";
import { RELEASED_SOURCE_ROOT } from "../src/driver/identity.ts";
import { PACK_TARGETS } from "../src/driver/pack.ts";
import type { PackTarget } from "../src/driver/pack.ts";
import { cliPackageName, runtimePackageName } from "../src/runtime-package.ts";
import {
	checkBuildPaths,
	checkStagedPackages,
	finishRuntimePackage,
	LAUNCHER_PACKAGE,
	packageDirectory,
	packedFiles,
	readStagedPackage,
	releasePackageNames,
	stageCliPackage,
	stageLauncherPackage,
	writeInstallationArchive,
} from "./release-packages.ts";
import type { PackageJson } from "./release-packages.ts";
import { stageRuntimePackage } from "./release-runtime.ts";
import { nextAlphaVersion } from "./release-version.ts";

const repositoryRoot = path.resolve(import.meta.dirname, "..");
const packagePath = path.join(repositoryRoot, "package.json");
const packageLockPath = path.join(repositoryRoot, "package-lock.json");
const versionSourcePath = path.join(repositoryRoot, "src/version.ts");
const releaseRoot = path.join(repositoryRoot, "dist/release");
const npmRoot = path.join(releaseRoot, "npm");
const packsRoot = path.join(releaseRoot, "packs");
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

const MEGABYTE = 1e6;

/**
 * What a package may weigh, packed and on disk: its measured size plus 5%, so that a
 * release asks why one grew.
 */
const SIZE_CEILINGS: Readonly<Record<string, { packed: number; installed: number }>> = {
	[LAUNCHER_PACKAGE]: { packed: 0.04 * MEGABYTE, installed: 0.13 * MEGABYTE },
	"@maligator/cli-darwin-arm64": { packed: 21.7 * MEGABYTE, installed: 61.5 * MEGABYTE },
	"@maligator/runtime-darwin-arm64": {
		packed: 49.1 * MEGABYTE,
		installed: 154.6 * MEGABYTE,
	},
	"@maligator/cli-linux-arm64": { packed: 21.8 * MEGABYTE, installed: 62 * MEGABYTE },
	"@maligator/runtime-linux-arm64": {
		packed: 53.7 * MEGABYTE,
		installed: 211.7 * MEGABYTE,
	},
	"@maligator/cli-linux-x64": { packed: 24.3 * MEGABYTE, installed: 77 * MEGABYTE },
	"@maligator/runtime-linux-x64": {
		packed: 57.2 * MEGABYTE,
		installed: 235.2 * MEGABYTE,
	},
};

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

const TARGET_USAGE = "[--all-targets | --target <rust-triple>]";

export function selectReleaseTargets(args: ReadonlyArray<string>): Array<PackTarget> {
	if (args.length === 0) return ["aarch64-apple-darwin"];
	if (args.length === 1 && args[0] === "--all-targets") return [...PACK_TARGETS];
	if (args.length !== 2 || args[0] !== "--target")
		throw new Error(`usage: npm run release:build -- ${TARGET_USAGE}`);
	const selected = PACK_TARGETS.find((target) => target === args[1]);
	if (selected === undefined) throw new Error(`unsupported release target: ${args[1]}`);
	return [selected];
}

/**
 * Builds and stages the packages of each target under `dist/release/npm`. The CLI links
 * the staged runtime, so it is what its own installation builds from the same sources.
 */
function buildRelease(args: ReadonlyArray<string>): void {
	const version = packageVersion();
	assertVersionSynchronized(version);
	const selected = selectReleaseTargets(args);
	// Only a Mac has the SDK that the runtime for macOS compiles against.
	if (selected.includes("aarch64-apple-darwin") && process.platform !== "darwin")
		throw new Error("build aarch64-apple-darwin on macOS");
	rmSync(releaseRoot, { recursive: true, force: true });
	for (const [index, target] of selected.entries()) {
		const startedAt = performance.now();
		const log = (message: string) =>
			releaseLog(`[${index + 1}/${selected.length} ${target}] ${message}`);
		const runtime = packageDirectory(npmRoot, runtimePackageName(target));
		const { packs } = stageRuntimePackage({
			target,
			version,
			directory: runtime,
			release: true,
			onProgress: log,
		});
		finishRuntimePackage(npmRoot, target, version);
		log("compiling the CLI");
		const executable = buildCli(target, path.join(runtime, packs[0]!.manifest));
		stageCliPackage(npmRoot, target, version, executable);
		checkBuildPaths(npmRoot, [runtimePackageName(target), cliPackageName(target)]);
		log(`complete in ${formatDuration(performance.now() - startedAt)}`);
	}
	stageLauncherPackage(npmRoot, version, selected);
	releaseLog(`release packages staged: ${npmRoot}`);
}

function buildCli(target: PackTarget, pack: string): string {
	const directory = path.join(releaseRoot, "build", target);
	const cache = path.join(directory, "cache");
	mkdirSync(directory, { recursive: true });
	const built = execFileSync(
		process.execPath,
		[
			path.join(repositoryRoot, "src/index.ts"),
			"build",
			path.join(repositoryRoot, "src/index.ts"),
			"--production",
			"--name",
			"maligator",
			"--target",
			target,
		],
		{
			cwd: directory,
			encoding: "utf8",
			env: {
				...process.env,
				MALIGATOR_CACHE_DIR: cache,
				[RUNTIME_PACK_OVERRIDE]: pack,
				[SOURCE_ROOT_OVERRIDE]: RELEASED_SOURCE_ROOT,
			},
			stdio: ["ignore", "pipe", "inherit"],
		},
	);
	return built.trim();
}

/** Completes the packages that a separate build of each target staged and merged. */
function assembleRelease(args: ReadonlyArray<string>): void {
	const version = packageVersion();
	assertVersionSynchronized(version);
	const selected = selectReleaseTargets(args);
	stageLauncherPackage(npmRoot, version, selected);
	for (const name of releasePackageNames(selected)) {
		if (!existsSync(packageDirectory(npmRoot, name)))
			throw new Error(`no build staged ${name}`);
		if (readStagedPackage(npmRoot, name).version !== version)
			throw new Error(`${name} was staged for another version than ${version}`);
	}
	releaseLog(`assembled ${version} for ${selected.join(", ")}`);
}

interface PackedPackage {
	readonly filename: string;
	readonly size: number;
	readonly unpackedSize: number;
	readonly files: ReadonlyArray<{ readonly path: string }>;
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

/** The manifest of the archives a release has beside the npm packages. */
const RELEASE_ASSETS_FILE = "release-assets.json";

interface ReleaseAssetEntry {
	file: string;
	sha256: string;
}

export interface ReleaseAssets {
	schema: 1;
	version: string;
	archives: Array<ReleaseAssetEntry & { target: string }>;
}

export function releaseArchiveName(version: string, target: string): string {
	return `maligator-v${version}-${target}`;
}

/** Digests the release archives `pack` writes next to the tarballs. */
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
		archives: targets.map((target) => ({
			target,
			...entry(`${releaseArchiveName(version, target)}.tar.gz`),
		})),
	};
}

/** Packs one staged package and returns its tarball's name. */
function packPackage(name: string): string {
	const output = execFileSync(
		"npm",
		["pack", "--json", "--ignore-scripts", "--pack-destination", packsRoot],
		{
			cwd: packageDirectory(npmRoot, name),
			encoding: "utf8",
			env: npmEnvironment(),
			maxBuffer: 16 * MEGABYTE,
		},
	);
	const [packed] = JSON.parse(output) as Array<PackedPackage>;
	if (packed === undefined) throw new Error(`npm pack returned no tarball for ${name}`);
	const actual = packed.files.map((file) => file.path).sort();
	const expected = packedFiles(readStagedPackage(npmRoot, name));
	if (JSON.stringify(actual) !== JSON.stringify(expected))
		throw new Error(`unexpected npm pack contents for ${name}: ${actual.join(", ")}`);
	const { size } = statSync(path.join(packsRoot, packed.filename));
	const megabytes = (bytes: number) => (bytes / MEGABYTE).toFixed(2);
	releaseLog(
		`packed ${name}: ${megabytes(size)} MB, ${megabytes(packed.unpackedSize)} MB installed`,
	);
	const ceiling = SIZE_CEILINGS[name]!;
	if (size > ceiling.packed || packed.unpackedSize > ceiling.installed)
		throw new Error(
			`${name} exceeds its ceiling of ${megabytes(ceiling.packed)} MB packed and ${megabytes(ceiling.installed)} MB installed`,
		);
	return packed.filename;
}

/** Packs the staged packages once: what is tested, uploaded and published is this. */
function packRelease(args: ReadonlyArray<string>): void {
	const version = packageVersion();
	assertVersionSynchronized(version);
	const selected = selectReleaseTargets(args);
	const names = releasePackageNames(selected);
	checkStagedPackages(npmRoot, names);
	rmSync(packsRoot, { recursive: true, force: true });
	mkdirSync(packsRoot, { recursive: true });
	const packages = names.map((name) => {
		const file = packPackage(name);
		const bytes = readFileSync(path.join(packsRoot, file));
		return { name, file, sha256: hash("sha256", bytes) };
	});
	writeJson(path.join(packsRoot, "packages.json"), {
		schema: 2,
		version,
		targets: selected,
		packages,
	} satisfies ReleaseManifest);
	for (const target of selected) {
		const name = releaseArchiveName(version, target);
		releaseLog(`archiving ${name}`);
		writeInstallationArchive(
			npmRoot,
			target,
			name,
			path.join(packsRoot, `${name}.tar.gz`),
		);
	}
	checkRelease();
}

/**
 * Everything about the packed files that can be known before npm has them: that they are
 * the ones `pack` wrote, complete, and in an order in which each package is published
 * after what it depends on.
 */
function checkRelease(): ReleaseManifest {
	const version = packageVersion();
	assertVersionSynchronized(version);
	const manifest = readReleaseManifest(version);
	const targets = manifest.targets.map((name) => {
		const target = PACK_TARGETS.find((candidate) => candidate === name);
		if (target === undefined) throw new Error(`unsupported release target: ${name}`);
		return target;
	});
	assertPublishable(
		manifest.packages.map((entry) => {
			verifiedTarball(entry);
			return readTarballManifest(path.join(packsRoot, entry.file));
		}),
		releasePackageNames(targets),
		version,
	);
	releaseLog(`${manifest.packages.length} packages of ${version} can be published`);
	return manifest;
}

function readTarballManifest(tarball: string): PackageJson {
	return JSON.parse(
		execFileSync("tar", ["-xOzf", tarball, "package/package.json"], { encoding: "utf8" }),
	) as PackageJson;
}

/** Refuses a set of packages that npm would accept and nobody could install. */
export function assertPublishable(
	packages: ReadonlyArray<Record<string, unknown>>,
	expected: ReadonlyArray<string>,
	version: string,
): void {
	const names = packages.map(({ name }) => name);
	if (JSON.stringify(names) !== JSON.stringify(expected))
		throw new Error(
			`refusing to publish an incomplete or unordered package set: ${names.join(", ")}`,
		);
	const published = new Set<string>();
	for (const [index, manifest] of packages.entries()) {
		const name = expected[index]!;
		if (manifest.version !== version)
			throw new Error(`${name} is packed as ${String(manifest.version)}, not ${version}`);
		if (manifest.scripts !== undefined)
			throw new Error(`${name} has scripts, and has to install without them`);
		for (const [dependency, wanted] of Object.entries({
			...(manifest.dependencies as Record<string, string> | undefined),
			...(manifest.optionalDependencies as Record<string, string> | undefined),
		})) {
			if (!dependency.startsWith("@maligator/")) continue;
			if (wanted !== version || !published.has(dependency))
				throw new Error(
					`${name} depends on ${dependency}@${wanted}, which is not published before it`,
				);
		}
		published.add(name);
	}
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
	return parseReleaseManifest(readJson(path.join(packsRoot, "packages.json")), version);
}

function verifiedTarball(entry: ReleasePackageEntry): Buffer {
	const bytes = readFileSync(path.join(packsRoot, entry.file));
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

	const manifest = checkRelease();
	const tag = expectedReleaseTag(version);
	const releaseAssets = collectReleaseAssets(packsRoot, version, manifest.targets);
	writeJson(path.join(packsRoot, RELEASE_ASSETS_FILE), releaseAssets);
	const assets = [
		path.join(packsRoot, "packages.json"),
		path.join(packsRoot, RELEASE_ASSETS_FILE),
		...manifest.packages.map((entry) => path.join(packsRoot, entry.file)),
		...releaseAssets.archives.map((entry) => path.join(packsRoot, entry.file)),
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
	const { packages } = checkRelease();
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
	releaseLog(`publishing ${packages.length} packages under the alpha tag`);
	for (const [index, entry] of packages.entries()) {
		const tarball = path.join(packsRoot, entry.file);
		const tarballBytes = verifiedTarball(entry);
		const packageName = entry.name;
		if (
			matchingPublishedIntegrity(
				packageName,
				publishedPackageIntegrity(packageName, version),
				tarballBytes,
			)
		) {
			releaseLog(
				`[${index + 1}/${packages.length}] ${packageName} already published; integrity matches`,
			);
			continue;
		}
		releaseLog(`[${index + 1}/${packages.length}] publishing ${packageName}`);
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
		"usage: node scripts/release.ts <version-alpha|verify-tag|build|assemble|pack|check|create-github|publish> [options]",
	);
}

if (import.meta.main) {
	const command = process.argv[2];
	if (command === "version-alpha") incrementAlpha();
	else if (command === "verify-tag") verifyReleaseTag(process.argv.slice(3));
	else if (command === "build") buildRelease(process.argv.slice(3));
	else if (command === "assemble") assembleRelease(process.argv.slice(3));
	else if (command === "pack") packRelease(process.argv.slice(3));
	else if (command === "create-github") createGitHubRelease(process.argv.slice(3));
	else if (command === "publish") publishRelease(process.argv.slice(3));
	else if (command === "check") checkRelease();
	else usage();
}

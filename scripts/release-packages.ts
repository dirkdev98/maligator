import { hash } from "node:crypto";
import {
	chmodSync,
	copyFileSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	statSync,
	writeFileSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { gzipSync } from "node:zlib";
import { appleDeveloperDirectory } from "../src/apple-sdk.ts";
import { LICENSE_FILES } from "../src/build-artifact.ts";
import { maligatorCacheDirectory } from "../src/cache-root.ts";
import type { PackTarget } from "../src/driver/pack.ts";
import { LINKER_EXECUTABLE, linkerDownload } from "../src/linker-release.ts";
import { PLATFORM_MODULES } from "../src/platform/catalog.ts";
import { cliPackageName, runtimePackageName } from "../src/runtime-package.ts";
import { installPinnedDownload } from "../src/toolchain-fetch.ts";
import { deterministicTar } from "./release-archive.ts";
import { missingReleaseLicenses } from "./release-licenses.ts";
import { runtimePackageFiles } from "./release-runtime.ts";

const repositoryRoot = path.resolve(import.meta.dirname, "..");

export const LAUNCHER_PACKAGE = "@maligator/cli";
const CLI_FILES = ["bin/maligator", `libexec/${LINKER_EXECUTABLE}`];
const LAUNCHER_DECLARATIONS = [
	"platform-api.d.ts",
	...PLATFORM_MODULES.map((module) => module.declarationFile),
];

/** The npm operating system and processor names of a target. */
function npmPlatform(target: PackTarget): { readonly os: string; readonly cpu: string } {
	return {
		os: target === "aarch64-apple-darwin" ? "darwin" : "linux",
		cpu: target.startsWith("x86_64") ? "x64" : "arm64",
	};
}

export interface PackageJson {
	readonly name: string;
	readonly version: string;
	readonly files: ReadonlyArray<string>;
	readonly [key: string]: unknown;
}

function commonFields(name: string, version: string, description: string) {
	return {
		name,
		version,
		description,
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

/** Installs on every host, since each host builds for every target. */
export function runtimePackageJson(
	version: string,
	target: PackTarget,
	files: ReadonlyArray<string>,
): PackageJson {
	return {
		...commonFields(
			runtimePackageName(target),
			version,
			`What programs built by Maligator for ${target} link`,
		),
		files: [...files, ...LICENSE_FILES],
		// Yarn's Plug'n'Play would keep the files in an archive, which a linker can't read.
		preferUnplugged: true,
	};
}

export function cliPackageJson(version: string, target: PackTarget): PackageJson {
	const { os: system, cpu } = npmPlatform(target);
	return {
		...commonFields(
			cliPackageName(target),
			version,
			`The Maligator compiler for ${target}`,
		),
		os: [system],
		cpu: [cpu],
		...(system === "linux" ? { libc: ["glibc"] } : {}),
		files: [...CLI_FILES, ...LICENSE_FILES],
		dependencies: { [runtimePackageName(target)]: version },
		preferUnplugged: true,
	};
}

export function launcherPackageJson(
	version: string,
	targets: ReadonlyArray<PackTarget>,
): PackageJson {
	return {
		...commonFields(
			LAUNCHER_PACKAGE,
			version,
			"Ahead-of-time JavaScript compiler and native runtime",
		),
		type: "module",
		engines: { node: ">=22.15.0" },
		files: [
			"bin/maligator.js",
			"index.js",
			"index.d.ts",
			...LAUNCHER_DECLARATIONS,
			"README.md",
			"LICENSE",
		],
		bin: { maligator: "bin/maligator.js" },
		types: "./index.d.ts",
		exports: { ".": { types: "./index.d.ts", import: "./index.js" } },
		dependencies: { "@types/node": nodeDeclarationVersion() },
		optionalDependencies: Object.fromEntries(
			targets.map((target) => [cliPackageName(target), version]),
		),
	};
}

function nodeDeclarationVersion(): string {
	const { devDependencies } = JSON.parse(
		readFileSync(path.join(repositoryRoot, "package.json"), "utf8"),
	) as { devDependencies: Record<string, string> };
	const version = devDependencies["@types/node"];
	if (version === undefined)
		throw new Error("package.json#devDependencies needs @types/node");
	return version;
}

/** Every package of a release for `targets`, in an order that publishes dependencies first. */
export function releasePackageNames(targets: ReadonlyArray<PackTarget>): Array<string> {
	return [
		...targets.map(runtimePackageName),
		...targets.map(cliPackageName),
		LAUNCHER_PACKAGE,
	];
}

/** Where a release stages the package `name`, with the files it is packed from. */
export function packageDirectory(npmRoot: string, name: string): string {
	return path.join(npmRoot, path.posix.basename(name));
}

function stageFile(source: string, destination: string, executable = false): void {
	mkdirSync(path.dirname(destination), { recursive: true });
	copyFileSync(source, destination);
	chmodSync(destination, executable ? 0o755 : 0o644);
}

function stageLicenses(directory: string, files: ReadonlyArray<string>): void {
	for (const file of files)
		stageFile(path.join(repositoryRoot, file), path.join(directory, file));
}

function writePackageJson(directory: string, manifest: PackageJson): void {
	writeFileSync(
		path.join(directory, "package.json"),
		`${JSON.stringify(manifest, null, "\t")}\n`,
	);
}

/** Completes the package around a runtime that `stageRuntimePackage` laid out. */
export function finishRuntimePackage(
	npmRoot: string,
	target: PackTarget,
	version: string,
): void {
	const directory = packageDirectory(npmRoot, runtimePackageName(target));
	stageLicenses(directory, LICENSE_FILES);
	writePackageJson(
		directory,
		runtimePackageJson(version, target, runtimePackageFiles(directory)),
	);
}

/** Stages the compiled CLI for `target` with that host's linker. */
export function stageCliPackage(
	npmRoot: string,
	target: PackTarget,
	version: string,
	executable: string,
): void {
	const directory = packageDirectory(npmRoot, cliPackageName(target));
	const linker = linkerDownload(target, path.join(repositoryRoot, ".cache/linker"));
	installPinnedDownload(linker, maligatorCacheDirectory());
	stageFile(executable, path.join(directory, CLI_FILES[0]!), true);
	stageFile(linker.executable, path.join(directory, CLI_FILES[1]!), true);
	stageLicenses(directory, LICENSE_FILES);
	writePackageJson(directory, cliPackageJson(version, target));
}

/** The launcher holds only this project's own code, so it needs no notices. */
export function stageLauncherPackage(
	npmRoot: string,
	version: string,
	targets: ReadonlyArray<PackTarget>,
): void {
	const directory = packageDirectory(npmRoot, LAUNCHER_PACKAGE);
	stageFile(
		path.join(repositoryRoot, "npm/cli/bin/maligator.js"),
		path.join(directory, "bin/maligator.js"),
		true,
	);
	for (const file of ["index.js", "README.md"])
		stageFile(path.join(repositoryRoot, "npm/cli", file), path.join(directory, file));
	stageFile(
		path.join(repositoryRoot, "src/public-api.d.ts"),
		path.join(directory, "index.d.ts"),
	);
	for (const file of LAUNCHER_DECLARATIONS)
		stageFile(path.join(repositoryRoot, "src", file), path.join(directory, file));
	stageLicenses(directory, ["LICENSE"]);
	writePackageJson(directory, launcherPackageJson(version, targets));
}

export function readStagedPackage(npmRoot: string, name: string): PackageJson {
	const file = path.join(packageDirectory(npmRoot, name), "package.json");
	return JSON.parse(readFileSync(file, "utf8")) as PackageJson;
}

/** The files of a staged package as npm packs them. */
export function packedFiles(manifest: PackageJson): Array<string> {
	return [...manifest.files, "package.json"].sort();
}

/**
 * Refuses staged files that name a path of this machine. Only the machine that built a
 * package knows which paths those are, so this runs there and not where packages are packed.
 */
export function checkBuildPaths(npmRoot: string, names: ReadonlyArray<string>): void {
	const roots = [repositoryRoot, os.homedir(), maligatorCacheDirectory()];
	const developer =
		process.platform === "darwin" ? appleDeveloperDirectory(process.env) : undefined;
	// The CLI itself names the directories Apple's tools have by default, to notice that
	// they changed. What a compiler leaves behind names a file inside one.
	if (developer !== undefined)
		for (const directory of ["Platforms", "SDKs", "Toolchains", "usr"])
			roots.push(path.join(developer, directory));
	const problems = names.flatMap((name) =>
		stagedFiles(npmRoot, name).flatMap((file) => {
			const bytes = readFileSync(path.join(packageDirectory(npmRoot, name), file));
			return roots
				.filter((root) => bytes.includes(root))
				.map((root) => `${name}: ${file} names ${root}`);
		}),
	);
	if (problems.length > 0)
		throw new Error(`staged files name paths of this machine:\n${problems.join("\n")}`);
}

function stagedFiles(npmRoot: string, name: string): Array<string> {
	const directory = packageDirectory(npmRoot, name);
	return readdirSync(directory, { recursive: true, withFileTypes: true })
		.filter((entry) => !entry.isDirectory())
		.map((entry) => path.relative(directory, path.join(entry.parentPath, entry.name)))
		.sort();
}

/**
 * Checks what npm can't: that a staged directory holds its package's files and nothing
 * else, that each has a source and a license on record, and that no two files of an
 * installation are the same.
 */
export function checkStagedPackages(npmRoot: string, names: ReadonlyArray<string>): void {
	const problems: Array<string> = [];
	const seen = new Map<string, string>();
	for (const name of names) {
		const directory = packageDirectory(npmRoot, name);
		const expected = packedFiles(readStagedPackage(npmRoot, name));
		const staged = stagedFiles(npmRoot, name);
		for (const file of staged.filter((file) => !expected.includes(file)))
			problems.push(`${name}: ${file} is staged but not packed`);
		for (const file of expected.filter((file) => !staged.includes(file)))
			problems.push(`${name}: ${file} is missing`);
		for (const file of missingReleaseLicenses(expected))
			problems.push(`${name}: ${file} has no source and license on record`);
		for (const file of staged) {
			const bytes = readFileSync(path.join(directory, file));
			// Each package is distributed on its own, so each has the licenses.
			if (file === "package.json" || LICENSE_FILES.includes(file)) continue;
			// The runtimes of two targets are only together where a project builds for both.
			const host = name.replace(/^@maligator\/(?:cli|runtime)-/, "");
			const digest = `${host} ${hash("sha256", bytes)}`;
			const other = seen.get(digest);
			if (other !== undefined && bytes.length > 0)
				problems.push(`${name}: ${file} has the same contents as ${other}`);
			seen.set(digest, `${name}: ${file}`);
		}
	}
	if (problems.length > 0)
		throw new Error(`the staged packages are wrong:\n${problems.join("\n")}`);
}

/**
 * Writes the archive of a host: its CLI package with the runtime package where the CLI
 * finds it, so that both ways to install Maligator hold the same files.
 */
export function writeInstallationArchive(
	npmRoot: string,
	target: PackTarget,
	rootName: string,
	archive: string,
): void {
	const runtime = runtimePackageName(target);
	const entries = [
		{ name: cliPackageName(target), prefix: "" },
		{ name: runtime, prefix: `node_modules/${runtime}/` },
	].flatMap(({ name, prefix }) => {
		const directory = packageDirectory(npmRoot, name);
		return readStagedPackage(npmRoot, name).files.map((file) => ({
			name: `${rootName}/${prefix}${file}`,
			mode: statSync(path.join(directory, file)).mode & 0o111 ? 0o755 : 0o644,
			bytes: readFileSync(path.join(directory, file)),
		}));
	});
	writeFileSync(archive, gzipSync(deterministicTar(entries), { level: 9 }));
}

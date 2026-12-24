import { hash, randomUUID } from "node:crypto";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	realpathSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import * as path from "node:path";
import { processIsAlive } from "./process-state.ts";
import { identityOf, sameIdentity } from "./store/store.ts";
import type { FileIdentity } from "./store/store.ts";

/** Shipped with Maligator, and required beside every executable that contains it. */
export const LICENSE_FILES = ["LICENSE", "THIRD_PARTY_NOTICES.md"];

const MANIFEST_NAME = "artifact.json";
const CHECKSUMS_NAME = "SHA256SUMS";
const stageName = () => `.maligator-artifact-${process.pid}-${randomUUID()}`;
/** Matches only what `stageName` gives, since a user's files share the directory. */
const STAGE_NAME =
	/^\.maligator-artifact-(\d+)-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export interface BuildArtifactOptions {
	binaryPath: string;
	/** The file that the build published there, which another build may have replaced since. */
	binaryIdentity: FileIdentity;
	directory: string;
	executableName?: string;
	/** License and notice files, copied into the artifact root under their own names. */
	licensePaths?: Array<string>;
	version: string;
	target: string;
	production: boolean;
	additionalFiles?: Array<{ sourcePath: string; path: string }>;
}

export interface BuildArtifactManifest {
	schema: 1;
	name: string;
	version: string;
	target: string;
	production: boolean;
	files: Array<{ path: string; sha256: string; bytes: number }>;
}

export interface BuildArtifactResult {
	directory: string;
	binaryPath: string;
	manifestPath: string;
	checksumsPath: string;
	manifest: BuildArtifactManifest;
}

/** Throws unless `directory` is absent or empty, so an artifact replaces nothing. */
export function assertArtifactDestination(directory: string): void {
	const destination = path.resolve(directory);
	if (existsSync(destination) && readdirSync(destination).length > 0)
		throw new Error(`artifact directory is not empty: ${destination}`);
}

/**
 * Materialize the build-owned, unpacked artifact layout. Release automation may
 * archive this directory, but it must not reinterpret or reconstruct its contents.
 *
 * The artifact is staged beside its destination and renamed into place, so the
 * destination never holds a part of one, whatever ends the build.
 */
export function createBuildArtifact(options: BuildArtifactOptions): BuildArtifactResult {
	const directory = path.resolve(options.directory);
	assertArtifactDestination(directory);
	// A rename would replace a link to an empty directory instead of filling that directory.
	const destination = existsSync(directory) ? realpathSync(directory) : directory;
	const parent = path.dirname(destination);
	mkdirSync(parent, { recursive: true });
	removeAbandonedStages(parent);
	const stage = path.join(parent, stageName());
	try {
		mkdirSync(stage);
		const manifest = writeArtifact(stage, options);
		try {
			renameSync(stage, destination);
		} catch (error) {
			// Another build may have filled the destination in the meantime.
			assertArtifactDestination(directory);
			throw error;
		}
		return {
			directory,
			binaryPath: path.join(directory, manifest.files[0]!.path),
			manifestPath: path.join(directory, MANIFEST_NAME),
			checksumsPath: path.join(directory, CHECKSUMS_NAME),
			manifest,
		};
	} finally {
		rmSync(stage, { recursive: true, force: true });
	}
}

function removeAbandonedStages(parent: string): void {
	for (const name of readdirSync(parent)) {
		const pid = Number(STAGE_NAME.exec(name)?.[1]);
		// This process holds no stage yet. One with its id is from an earlier process,
		// which is common in containers, where every build gets the same id.
		if (pid === process.pid || (pid > 0 && !processIsAlive(pid)))
			rmSync(path.join(parent, name), { recursive: true, force: true });
	}
}

function writeArtifact(
	directory: string,
	options: BuildArtifactOptions,
): BuildArtifactManifest {
	const executableName = options.executableName ?? path.basename(options.binaryPath);
	if (
		executableName.length === 0 ||
		executableName === "." ||
		executableName === ".." ||
		executableName.includes("/") ||
		executableName.includes("\\") ||
		executableName.includes("\0")
	) {
		throw new Error("artifact executable name must be a safe filename");
	}

	const relativeBinaryPath = `bin/${executableName}`;
	const binaryPath = path.join(directory, "bin", executableName);
	mkdirSync(path.dirname(binaryPath), { recursive: true });
	copyFileSync(options.binaryPath, binaryPath);
	const copied = identityOf(options.binaryPath);
	if (copied === undefined || !sameIdentity(copied, options.binaryIdentity))
		throw new Error(`another build replaced ${options.binaryPath}; build again`);
	const bytes = readFileSync(binaryPath);
	const digest = hash("sha256", bytes, "hex");
	const manifest: BuildArtifactManifest = {
		schema: 1,
		name: executableName,
		version: options.version,
		target: options.target,
		production: options.production,
		files: [{ path: relativeBinaryPath, sha256: digest, bytes: bytes.length }],
	};
	for (const source of options.licensePaths ?? []) {
		const name = path.basename(source);
		if (manifest.files.some((file) => file.path === name)) {
			throw new Error(`artifact license file name must be unique: ${name}`);
		}
		const licensePath = path.join(directory, name);
		copyFileSync(source, licensePath);
		const license = readFileSync(licensePath);
		manifest.files.push({
			path: name,
			sha256: hash("sha256", license, "hex"),
			bytes: license.length,
		});
	}
	for (const additional of options.additionalFiles ?? []) {
		const relativePath = additional.path.replaceAll("\\", "/");
		if (
			path.isAbsolute(additional.path) ||
			relativePath === "" ||
			relativePath
				.split("/")
				.some((part) => part === "" || part === "." || part === "..") ||
			manifest.files.some((file) => file.path === relativePath)
		) {
			throw new Error(
				`artifact file path must be unique and relative: ${additional.path}`,
			);
		}
		const destination = path.join(directory, relativePath);
		mkdirSync(path.dirname(destination), { recursive: true });
		copyFileSync(additional.sourcePath, destination);
		const contents = readFileSync(destination);
		manifest.files.push({
			path: relativePath,
			sha256: hash("sha256", contents, "hex"),
			bytes: contents.length,
		});
	}
	writeFileSync(
		path.join(directory, MANIFEST_NAME),
		`${JSON.stringify(manifest, undefined, 2)}\n`,
	);
	writeFileSync(
		path.join(directory, CHECKSUMS_NAME),
		manifest.files.map((file) => `${file.sha256}  ${file.path}\n`).join(""),
	);
	return manifest;
}

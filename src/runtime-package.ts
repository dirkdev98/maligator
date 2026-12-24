import { hash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import * as path from "node:path";
import type { PackTarget, PrimordialPolicy } from "./driver/pack.ts";

/** What tells the runtime packs of one release and target apart. */
export interface PackVariant {
	readonly primordials: PrimordialPolicy;
	readonly realms: boolean;
	readonly runtimeCompiler: boolean;
}

/** The runtime compiler runs in a realm of its own, so no pack has it without realms. */
export const RELEASED_PACK_VARIANTS: ReadonlyArray<PackVariant> = (
	["locked", "mutable"] as const
).flatMap((primordials) => [
	{ primordials, realms: false, runtimeCompiler: false },
	{ primordials, realms: true, runtimeCompiler: false },
	{ primordials, realms: true, runtimeCompiler: true },
]);

export const RUNTIME_PACKAGE_MANIFEST = "runtime.json";
const SCHEMA = 1;

/** The manifest of a runtime package, which names the pack of each variant. */
export interface RuntimePackageManifest {
	readonly schema: typeof SCHEMA;
	readonly version: string;
	readonly target: PackTarget;
	readonly packs: ReadonlyArray<
		PackVariant & { readonly manifest: string; readonly sha256: string }
	>;
}

export interface RuntimePackage {
	readonly directory: string;
	readonly manifest: RuntimePackageManifest;
}

const PLATFORMS: Readonly<Record<PackTarget, string>> = {
	"aarch64-apple-darwin": "darwin-arm64",
	"aarch64-unknown-linux-gnu": "linux-arm64",
	"x86_64-unknown-linux-gnu": "linux-x64",
};

/** The npm package that holds the CLI for a host. */
export function cliPackageName(host: PackTarget): string {
	return `@maligator/cli-${PLATFORMS[host]}`;
}

/** The npm package with everything that programs for `target` link, on any host. */
export function runtimePackageName(target: PackTarget): string {
	return `@maligator/runtime-${PLATFORMS[target]}`;
}

export function runtimePackageManifest(
	version: string,
	target: PackTarget,
	packs: RuntimePackageManifest["packs"],
): RuntimePackageManifest {
	return { schema: SCHEMA, version, target, packs };
}

/**
 * The runtime package for `target` that a CLI of `version` can use, found as Node finds
 * a package from each of `directories` in turn. A runtime only fits the release it was
 * built with, so another version is passed over and reported as `other`.
 */
export function findRuntimePackage(
	target: PackTarget,
	version: string,
	directories: ReadonlyArray<string>,
): { readonly found?: RuntimePackage; readonly other?: string } {
	const name = runtimePackageName(target);
	let other: string | undefined;
	for (const start of directories)
		for (let directory = start; ; directory = path.dirname(directory)) {
			const candidate = path.join(directory, "node_modules", name);
			if (existsSync(path.join(candidate, RUNTIME_PACKAGE_MANIFEST))) {
				const manifest = readManifest(candidate);
				if (manifest.version === version && manifest.target === target)
					return { found: { directory: candidate, manifest } };
				other ??= manifest.version;
			}
			if (path.dirname(directory) === directory) break;
		}
	return other === undefined ? {} : { other };
}

function readManifest(directory: string): RuntimePackageManifest {
	const file = path.join(directory, RUNTIME_PACKAGE_MANIFEST);
	const manifest = parseManifest(file);
	if (typeof manifest?.version !== "string" || !Array.isArray(manifest.packs))
		throw new DamagedPackError(file, directory);
	return manifest as RuntimePackageManifest;
}

/** Null for a file that holds no JSON, such as one whose download was cut off. */
function parseManifest(file: string): Partial<RuntimePackageManifest> | null {
	try {
		return JSON.parse(readFileSync(file, "utf8")) as Partial<RuntimePackageManifest>;
	} catch {
		return null;
	}
}

/** The pack manifest of `variant` in a runtime package. */
export function packOf({ directory, manifest }: RuntimePackage, variant: PackVariant) {
	const pack = manifest.packs.find(
		(candidate) =>
			candidate.primordials === variant.primordials &&
			candidate.realms === variant.realms &&
			candidate.runtimeCompiler === variant.runtimeCompiler,
	);
	if (pack === undefined)
		throw new Error(
			`${directory} has no pack with ${variant.primordials} primordials, realms=${variant.realms} and eval=${variant.runtimeCompiler}`,
		);
	const file = path.join(directory, pack.manifest);
	let digest: string | undefined;
	try {
		digest = hash("sha256", readFileSync(file));
	} catch {
		// An unreadable manifest is as damaged as a changed one.
	}
	if (digest !== pack.sha256) throw new DamagedPackError(file, directory);
	return file;
}

/** A file of the pack in `directory` that isn't what was recorded, with the way out. */
export class DamagedPackError extends Error {
	override readonly name = "DamagedPackError";

	constructor(file: string, directory: string) {
		const remedy = existsSync(path.join(directory, RUNTIME_PACKAGE_MANIFEST))
			? `delete ${directory} and install it again`
			: "prepare the pack again";
		super(`${file} is damaged; ${remedy}`);
	}
}

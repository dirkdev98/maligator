import { hash } from "node:crypto";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { copyPrivately } from "../src/artifact-store.ts";
import { readPackManifest } from "../src/driver/pack.ts";
import type { PackManifest, PackTarget } from "../src/driver/pack.ts";
import { prepareLinuxPack, preparePack } from "../src/runtime-pack/prepare.ts";
import {
	RELEASED_PACK_VARIANTS,
	RUNTIME_PACKAGE_MANIFEST,
	runtimePackageManifest,
} from "../src/runtime-package.ts";
import type { PackVariant, RuntimePackageManifest } from "../src/runtime-package.ts";

function variantName({ primordials, realms, runtimeCompiler }: PackVariant): string {
	return [
		primordials,
		...(realms ? ["realms"] : []),
		...(runtimeCompiler ? ["eval"] : []),
	].join("-");
}

/**
 * Prepares the released packs for `target` and lays them out in `directory`, one
 * manifest per variant over shared files: most archives are the same in each. A file
 * keeps its pack's path, and where variants differ the later ones get a directory named
 * after the variant.
 */
export function stageRuntimePackage({
	target,
	version,
	directory,
	variants = RELEASED_PACK_VARIANTS,
	release = false,
	onProgress,
}: {
	target: PackTarget;
	version: string;
	directory: string;
	variants?: ReadonlyArray<PackVariant>;
	/** Refuses a pack that the runtime's trained profile doesn't fit. */
	release?: boolean;
	onProgress?: (message: string) => void;
}): RuntimePackageManifest {
	const staged = new Map<string, { readonly source: string; readonly digest: string }>();
	const packs = variants.map((variant) => {
		const name = variantName(variant);
		const startedAt = performance.now();
		const options = {
			primordials: variant.primordials,
			realmsEnabled: variant.realms,
			runtimeCompiler: variant.runtimeCompiler,
			release,
		};
		const { packJson } =
			target === "aarch64-apple-darwin"
				? preparePack(options)
				: prepareLinuxPack({ ...options, target });
		const source = path.dirname(packJson);
		const pack = readPackManifest(packJson);
		const placed = new Map<string, string>();
		for (const file of pack.files) {
			const shared = [file.path, variantPath(file.path, name)].find((candidate) => {
				const taken = staged.get(candidate);
				return taken === undefined || taken.digest === file.sha256;
			});
			if (shared === undefined) throw new Error(`${name} has two files for ${file.path}`);
			staged.set(shared, {
				source: path.join(source, file.path),
				digest: file.sha256,
			});
			placed.set(file.path, shared);
		}
		const manifest = `${name}.json`;
		const text = `${JSON.stringify(relocated(pack, placed), null, "\t")}\n`;
		mkdirSync(directory, { recursive: true });
		writeFileSync(path.join(directory, manifest), text);
		onProgress?.(
			`prepared the ${name} pack in ${Math.round(performance.now() - startedAt)} ms`,
		);
		return { ...variant, manifest, sha256: hash("sha256", text) };
	});
	for (const [file, { source }] of staged) {
		const destination = path.join(directory, file);
		mkdirSync(path.dirname(destination), { recursive: true });
		copyPrivately(source, destination, statSync(source).size);
	}
	const manifest = runtimePackageManifest(version, target, packs);
	writeFileSync(
		path.join(directory, RUNTIME_PACKAGE_MANIFEST),
		`${JSON.stringify(manifest, null, "\t")}\n`,
	);
	return manifest;
}

function variantPath(file: string, variant: string): string {
	return path.posix.join(path.posix.dirname(file), variant, path.posix.basename(file));
}

/** `pack` with its files at the places `placed` gives them. */
function relocated<Manifest extends PackManifest>(
	pack: Manifest,
	placed: ReadonlyMap<string, string>,
): Manifest {
	const place = (file: string) => placed.get(file)!;
	return {
		...pack,
		linkInputs: pack.linkInputs.map(place),
		linkArgs: pack.linkArgs.map((argument) =>
			typeof argument === "string"
				? argument
				: "file" in argument
					? { file: place(argument.file) }
					: argument,
		),
		files: pack.files.map((file) => ({ ...file, path: place(file.path) })),
		...(pack.runtimeCompiler === undefined
			? {}
			: {
					runtimeCompiler: {
						...pack.runtimeCompiler,
						archive: place(pack.runtimeCompiler.archive),
					},
				}),
	};
}

/** The files a staged runtime package holds besides its package.json and notices. */
export function runtimePackageFiles(directory: string): Array<string> {
	const manifest = JSON.parse(
		readFileSync(path.join(directory, RUNTIME_PACKAGE_MANIFEST), "utf8"),
	) as RuntimePackageManifest;
	const files = new Set([RUNTIME_PACKAGE_MANIFEST]);
	for (const pack of manifest.packs) {
		files.add(pack.manifest);
		for (const file of readPackManifest(path.join(directory, pack.manifest)).files)
			files.add(file.path);
	}
	return [...files].sort();
}

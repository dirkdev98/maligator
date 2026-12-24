import { hash } from "node:crypto";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { copyPrivately } from "../src/artifact-store.ts";
import { intlDataFiles } from "../src/driver/intl-data.ts";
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
 * manifest per variant over shared files: most archives are the same in several. A file
 * keeps its pack's path, or gets a directory named after the first variant that has it
 * where an earlier variant's file took that path.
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
	/** Where each staged file comes from, by its path in the package. */
	const staged = new Map<string, string>();
	/** The path in the package of every file, by its name and contents. */
	const contents = new Map<string, string>();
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
			const key = `${file.path} ${file.sha256}`;
			let place = contents.get(key);
			if (place === undefined) {
				place = staged.has(file.path) ? variantPath(file.path, name) : file.path;
				if (staged.has(place)) throw new Error(`${name} has two files for ${file.path}`);
				staged.set(place, path.join(source, file.path));
				contents.set(key, place);
			}
			placed.set(file.path, place);
		}
		// The locale data doesn't depend on the variant, and its index names the paths.
		for (const file of intlDataFiles(source, pack.intlData)) {
			const key = `${file.path} ${file.sha256}`;
			if (!contents.has(key) && staged.has(file.path))
				throw new Error(`${name} has other locale data than the variants before it`);
			staged.set(file.path, path.join(source, file.path));
			contents.set(key, file.path);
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
	for (const [file, source] of staged) {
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
		const { files: linked, intlData } = readPackManifest(
			path.join(directory, pack.manifest),
		);
		for (const file of [...linked, ...intlDataFiles(directory, intlData)])
			files.add(file.path);
	}
	return [...files].sort();
}

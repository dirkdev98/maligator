import { hash } from "node:crypto";
import {
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import type { Dirent } from "node:fs";
import * as path from "node:path";
import {
	brotliCompressSync,
	brotliDecompressSync,
	constants as zlibConstants,
	gunzipSync,
	gzipSync,
} from "node:zlib";
import { writeFileAtomically } from "./atomic-file.ts";
import { BuildConfigError } from "./build-config-error.ts";
import { lexicalNameComparator, walkDirectoryTree } from "./file-tree.ts";

export const ASSET_FORMAT_VERSION = "2";
export const ASSET_COMPLETION_MARKER = ".maligator-asset-complete";

export interface IncludedAssetFile {
	/** Slash-separated path below the asset's directory, or the file name. */
	path: string;
	/** Absolute build-host path of a snapshot whose bytes hash to `digest`. */
	sourcePath: string;
	/** Original project input watched for changes. */
	inputPath: string;
	size: number;
	digest: string;
	/** Existing linked C byte-array symbol used instead of emitting another #embed. */
	embeddedSymbol?: string;
	/** Compressed copies a server picks by `Accept-Encoding`. */
	brotli?: CompressedAssetFile;
	gzip?: CompressedAssetFile;
}

export interface CompressedAssetFile {
	/** Absolute build-host path of a copy whose bytes hash to `digest`. */
	sourcePath: string;
	size: number;
	digest: string;
}

/** The files a `maligator:assets` declaration embeds, which an executable looks up. */
export interface EmbeddedAsset {
	readonly kind: "file" | "directory";
	/** Absolute path of the file or directory. */
	readonly path: string;
	readonly include?: ReadonlyArray<string>;
	readonly exclude?: ReadonlyArray<string>;
	readonly dot?: true;
	/** Identifies the embedded copy independently of producer options. */
	readonly name: string;
}

export interface AssetCollectionOptions {
	cacheDirectory: string;
	readFile?: (file: string) => Uint8Array;
	observeDirectory?: (directory: string, entries: ReadonlyArray<Dirent>) => void;
}

interface AssetSnapshotManifest {
	schema: 1;
	digest: string;
	size: number;
}

export interface IncludedAsset {
	/** The declaration's `name`, which the installer looks its embedded copy up by. */
	name: string;
	type: "file" | "directory";
	hash: string;
	version: string;
	files: Array<IncludedAssetFile>;
}

function assetError(declaration: EmbeddedAsset, message: string): never {
	throw new BuildConfigError(
		`embedded ${declaration.kind} '${declaration.path}': ${message}`,
	);
}

/*
 * The pattern dialect the runtime matches live directories with
 * (runtime/src/runtime/maligator_assets.c): `*` and `?` within a segment and `**`
 * for whole segments, both counting Unicode code points. Without `dot`, a wildcard
 * never matches a segment starting with a dot, while a pattern segment that spells
 * the dot does.
 */
function matchSegment(pattern: string, value: string, dot: boolean): boolean {
	if (!dot && value.startsWith(".") && !pattern.startsWith(".")) return false;
	// Match the replacement characters produced when live patterns cross into UTF-8.
	pattern = pattern.toWellFormed();
	value = value.toWellFormed();
	let p = 0;
	let v = 0;
	let star = -1;
	let retry = -1;
	while (v < value.length) {
		if (pattern[p] === "*") {
			star = p++;
			retry = v;
			continue;
		}
		const expected = pattern.codePointAt(p);
		const actual = value.codePointAt(v)!;
		if (expected !== undefined && (pattern[p] === "?" || expected === actual)) {
			p += expected > 0xffff ? 2 : 1;
			v += actual > 0xffff ? 2 : 1;
			continue;
		}
		if (star === -1) return false;
		p = star + 1;
		retry += value.codePointAt(retry)! > 0xffff ? 2 : 1;
		v = retry;
	}
	while (p < pattern.length && pattern[p] === "*") p++;
	return p === pattern.length;
}

export function matchAssetPath(
	pattern: ReadonlyArray<string>,
	value: ReadonlyArray<string>,
	dot: boolean,
	p = 0,
	v = 0,
): boolean {
	if (p === pattern.length) return v === value.length;
	if (pattern[p] === "**") {
		return (
			matchAssetPath(pattern, value, dot, p + 1, v) ||
			(v < value.length &&
				(dot || !value[v]!.startsWith(".")) &&
				matchAssetPath(pattern, value, dot, p, v + 1))
		);
	}
	return (
		v < value.length &&
		matchSegment(pattern[p]!, value[v]!, dot) &&
		matchAssetPath(pattern, value, dot, p + 1, v + 1)
	);
}

function validSnapshot(
	file: string,
	manifestPath: string,
	digest: string,
	size: number,
): boolean {
	try {
		const manifest = JSON.parse(
			readFileSync(manifestPath, "utf-8"),
		) as AssetSnapshotManifest;
		if (manifest.schema !== 1 || manifest.digest !== digest || manifest.size !== size) {
			return false;
		}
		const stats = statSync(file);
		if (!stats.isFile() || stats.size !== manifest.size) return false;
		return hash("sha256", new Uint8Array(readFileSync(file)), "hex") === digest;
	} catch {
		return false;
	}
}

function cachedSnapshot(
	bytes: Uint8Array,
	digest: string,
	size: number,
	cacheDirectory: string,
): string {
	const directory = path.resolve(cacheDirectory, "asset-files");
	const file = path.join(directory, `${digest}.bin`);
	const manifestPath = path.join(directory, `${digest}.json`);
	if (validSnapshot(file, manifestPath, digest, size)) return file;

	mkdirSync(directory, { recursive: true });
	const temporaryDirectory = mkdtempSync(path.join(directory, ".publish-"));
	try {
		const temporaryFile = path.join(temporaryDirectory, "asset.bin");
		writeFileSync(temporaryFile, bytes);
		renameSync(temporaryFile, file);
		const manifest: AssetSnapshotManifest = {
			schema: 1,
			digest,
			size,
		};
		const temporaryManifest = path.join(temporaryDirectory, "asset.json");
		writeFileSync(temporaryManifest, `${JSON.stringify(manifest)}\n`);
		renameSync(temporaryManifest, manifestPath);
	} finally {
		rmSync(temporaryDirectory, { recursive: true, force: true });
	}
	if (!validSnapshot(file, manifestPath, digest, size)) {
		throw new Error(`asset snapshot publication failed: ${file}`);
	}
	return file;
}

function fileRow(
	sourcePath: string,
	relativePath: string,
	stagingDirectory: string,
	options?: AssetCollectionOptions,
): IncludedAssetFile {
	const bytes = options?.readFile?.(sourcePath) ?? readFileSync(sourcePath);
	const digest = hash("sha256", bytes, "hex");
	const size = bytes.length;
	let snapshotPath: string;
	if (options === undefined) {
		// #embed must observe the complete bytes whose digest and length were recorded.
		snapshotPath = path.join(stagingDirectory, `${digest}-${process.pid}`);
		writeFileAtomically(snapshotPath, bytes);
	} else {
		snapshotPath = cachedSnapshot(bytes, digest, size, options.cacheDirectory);
	}
	return {
		path: relativePath,
		sourcePath: snapshotPath,
		inputPath: sourcePath,
		size,
		digest,
	};
}

/** UTF-8 byte order, which is code point order and the order the runtime lists in. */
function compareMemberPaths(left: IncludedAssetFile, right: IncludedAssetFile): number {
	return Buffer.compare(Buffer.from(left.path), Buffer.from(right.path));
}

function includeDirectory(
	declaration: EmbeddedAsset,
	stagingDirectory: string,
	options?: AssetCollectionOptions,
): Array<IncludedAssetFile> {
	const dot = declaration.dot === true;
	const include = (declaration.include ?? ["**"]).map((pattern) => pattern.split("/"));
	const exclude = (declaration.exclude ?? []).map((pattern) => pattern.split("/"));
	const matched = include.map(() => false);
	const files: Array<IncludedAssetFile> = [];

	walkDirectoryTree(
		declaration.path,
		({ dirent, fullPath, relativeSegments }) => {
			let included = false;
			for (let index = 0; index < include.length; index++) {
				if (!matchAssetPath(include[index]!, relativeSegments, dot)) continue;
				matched[index] = true;
				included = true;
			}
			if (
				!included ||
				exclude.some((pattern) => matchAssetPath(pattern, relativeSegments, dot))
			)
				return;
			const relativePath = relativeSegments.join("/");
			if (!dirent.isFile())
				assetError(declaration, `'${relativePath}' is not a regular file`);
			if (relativePath === ASSET_COMPLETION_MARKER)
				assetError(declaration, `path '${ASSET_COMPLETION_MARKER}' is reserved`);
			files.push(fileRow(fullPath, relativePath, stagingDirectory, options));
		},
		lexicalNameComparator,
		undefined,
		options?.observeDirectory,
	);
	if (declaration.include !== undefined)
		for (let index = 0; index < matched.length; index++) {
			if (!matched[index])
				assetError(
					declaration,
					`include pattern '${declaration.include[index]}' matched no files`,
				);
		}
	return files.sort(compareMemberPaths);
}

/** Extensions whose files compress well enough to serve compressed. */
const COMPRESSIBLE = new Set([
	".css",
	".csv",
	".htm",
	".html",
	".ico",
	".js",
	".json",
	".map",
	".md",
	".mjs",
	".svg",
	".txt",
	".wasm",
	".webmanifest",
	".xml",
	".yaml",
	".yml",
]);

/** Smaller files gain less from compression than a request header costs. */
const COMPRESSION_THRESHOLD = 1024;

/**
 * A compressed copy of `file`, kept only when it saves at least a tenth. Copies are
 * cached by content digest, so an unchanged file is compressed once per cache. A
 * cached copy is reused only when it decodes to exactly `file`'s bytes; a damaged
 * one is compressed again instead of reaching an image.
 */
function compressedCopy(
	file: IncludedAssetFile,
	encoding: "brotli" | "gzip",
	directory: string,
): CompressedAssetFile | undefined {
	const target = path.join(directory, "asset-compressed", `${file.digest}.${encoding}`);
	let bytes = verifiedCopy(target, file, encoding);
	if (bytes === undefined) {
		const source = readFileSync(file.sourcePath);
		if (hash("sha256", source, "hex") !== file.digest)
			throw new Error(`asset snapshot changed during the build: ${file.sourcePath}`);
		bytes = new Uint8Array(
			encoding === "brotli"
				? brotliCompressSync(source, {
						params: {
							[zlibConstants.BROTLI_PARAM_QUALITY]: zlibConstants.BROTLI_MAX_QUALITY,
							[zlibConstants.BROTLI_PARAM_SIZE_HINT]: source.length,
						},
					})
				: gzipSync(source, { level: zlibConstants.Z_BEST_COMPRESSION }),
		);
		mkdirSync(path.dirname(target), { recursive: true });
		writeFileAtomically(target, bytes);
	}
	if (bytes.length > file.size * 0.9) return undefined;
	return { sourcePath: target, size: bytes.length, digest: hash("sha256", bytes, "hex") };
}

/** The cached copy at `target` when it decodes, with `encoding`, to `file`'s bytes. */
function verifiedCopy(
	target: string,
	file: IncludedAssetFile,
	encoding: "brotli" | "gzip",
): Uint8Array | undefined {
	try {
		const bytes = new Uint8Array(readFileSync(target));
		// Brotli carries no checksum, so only the decoded digest proves a copy intact.
		const options = { maxOutputLength: file.size };
		const decoded =
			encoding === "brotli"
				? brotliDecompressSync(bytes, options)
				: gunzipSync(bytes, options);
		return hash("sha256", decoded, "hex") === file.digest ? bytes : undefined;
	} catch {
		return undefined;
	}
}

function compressServedFiles(files: Array<IncludedAssetFile>, directory: string): void {
	for (const file of files) {
		if (file.size < COMPRESSION_THRESHOLD) continue;
		if (!COMPRESSIBLE.has(path.extname(file.path).toLowerCase())) continue;
		const brotli = compressedCopy(file, "brotli", directory);
		const gzip = compressedCopy(file, "gzip", directory);
		if (brotli !== undefined) file.brotli = brotli;
		if (gzip !== undefined) file.gzip = gzip;
	}
}

/**
 * Read and hash the files of every embed declaration a build reaches. With
 * `compress`, the text files of declarations a program serves gain compressed copies.
 */
export function collectEmbeddedAssets(
	declarations: ReadonlyArray<EmbeddedAsset & { readonly served?: true }>,
	options?: AssetCollectionOptions,
	compress = false,
): Array<IncludedAsset> {
	const temporaryDirectory =
		process.env.TMPDIR ?? process.env.TMP ?? process.env.TEMP ?? "/tmp";
	const stagingDirectory = path.resolve(
		temporaryDirectory,
		"maligator-asset-inputs",
		String(process.pid),
	);
	return declarations.map((declaration) => {
		let stats;
		try {
			stats = lstatSync(declaration.path);
		} catch (error) {
			return assetError(declaration, `cannot read: ${(error as Error).message}`);
		}
		if (declaration.kind === "file" && !stats.isFile())
			assetError(declaration, "is not a regular file");
		if (declaration.kind === "directory" && !stats.isDirectory())
			assetError(declaration, "is not a directory");
		if (
			declaration.kind === "file" &&
			path.basename(declaration.path) === ASSET_COMPLETION_MARKER
		)
			assetError(declaration, `file name '${ASSET_COMPLETION_MARKER}' is reserved`);

		const files =
			declaration.kind === "file"
				? [
						fileRow(
							declaration.path,
							path.basename(declaration.path),
							stagingDirectory,
							options,
						),
					]
				: includeDirectory(declaration, stagingDirectory, options);
		if (compress && declaration.served === true)
			compressServedFiles(files, options?.cacheDirectory ?? stagingDirectory);
		const digestInput = {
			version: ASSET_FORMAT_VERSION,
			type: declaration.kind,
			files: files.map((file) => [file.path, file.size, file.digest]),
		};
		return {
			name: declaration.name,
			type: declaration.kind,
			hash: hash("sha256", JSON.stringify(digestInput), "hex"),
			version: ASSET_FORMAT_VERSION,
			files,
		};
	});
}

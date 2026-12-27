import { hash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import type { Dirent } from "node:fs";
import * as path from "node:path";
import { brotliCompressSync, constants as zlibConstants, gzipSync } from "node:zlib";
import { BuildConfigError } from "./build-config-error.ts";
import { lexicalNameComparator, walkDirectoryTree } from "./file-tree.ts";
import { recordKey } from "./store/store.ts";
import type { Store } from "./store/store.ts";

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
	store: Store;
	/**
	 * The compiler identity. Only the producer that compressed a copy reuses it, since
	 * another release can ship an encoder that emits different bytes.
	 */
	producer: string;
	readFile?: (file: string) => Uint8Array;
	observeDirectory?: (directory: string, entries: ReadonlyArray<Dirent>) => void;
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

function fileRow(
	sourcePath: string,
	relativePath: string,
	options: AssetCollectionOptions,
	compress: boolean,
): IncludedAssetFile {
	const bytes = options.readFile?.(sourcePath) ?? readFileSync(sourcePath);
	const { digest, path: snapshotPath } = options.store.putBlob(bytes);
	return {
		path: relativePath,
		sourcePath: snapshotPath,
		inputPath: sourcePath,
		size: bytes.length,
		digest,
		...(compress &&
			bytes.length >= COMPRESSION_THRESHOLD &&
			COMPRESSIBLE.has(path.extname(relativePath).toLowerCase()) &&
			compressedCopies(options, digest, bytes)),
	};
}

/** UTF-8 byte order, which is code point order and the order the runtime lists in. */
function compareMemberPaths(left: IncludedAssetFile, right: IncludedAssetFile): number {
	return Buffer.compare(Buffer.from(left.path), Buffer.from(right.path));
}

function includeDirectory(
	declaration: EmbeddedAsset,
	options: AssetCollectionOptions,
	compress: boolean,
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
			files.push(fileRow(fullPath, relativePath, options, compress));
		},
		lexicalNameComparator,
		undefined,
		options.observeDirectory,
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

type Encoding = "brotli" | "gzip";
type CompressionRecord = Record<Encoding, string | null>;

/**
 * A compressed copy of `source`, kept only when it saves at least a tenth. `cached` is
 * what an earlier build recorded: the copy's digest, or null for a copy it didn't keep.
 */
function compressedCopy(
	store: Store,
	source: Uint8Array,
	encoding: Encoding,
	cached: string | null | undefined,
): CompressedAssetFile | undefined {
	if (cached === null) return undefined;
	if (cached !== undefined) {
		const bytes = store.readBlob(cached);
		if (bytes !== undefined)
			return { sourcePath: store.blobPath(cached), size: bytes.length, digest: cached };
	}
	const bytes =
		encoding === "brotli"
			? brotliCompressSync(source, {
					params: {
						[zlibConstants.BROTLI_PARAM_QUALITY]: zlibConstants.BROTLI_MAX_QUALITY,
						[zlibConstants.BROTLI_PARAM_SIZE_HINT]: source.length,
					},
				})
			: gzipSync(source, { level: zlibConstants.Z_BEST_COMPRESSION });
	if (bytes.length > source.length * 0.9) return undefined;
	const { digest, path: sourcePath } = store.putBlob(bytes);
	return { sourcePath, size: bytes.length, digest };
}

function compressedCopies(
	{ store, producer }: AssetCollectionOptions,
	digest: string,
	source: Uint8Array,
): Pick<IncludedAssetFile, Encoding> {
	const key = recordKey(producer, "asset-compression", digest);
	const cached = store.getRecord<CompressionRecord>("asset-compression", key);
	const brotli = compressedCopy(store, source, "brotli", cached?.brotli);
	const gzip = compressedCopy(store, source, "gzip", cached?.gzip);
	// Remember an unprofitable encoding so a relink can skip compressing it again.
	const record = { brotli: brotli?.digest ?? null, gzip: gzip?.digest ?? null };
	if (cached?.brotli !== record.brotli || cached.gzip !== record.gzip)
		store.putRecord("asset-compression", key, record);
	return { ...(brotli && { brotli }), ...(gzip && { gzip }) };
}

/**
 * Snapshot the files of every embed declaration through the build's store, which
 * holds their paths until the image has consumed them. With `compress`, the text
 * files of declarations a program serves gain compressed copies.
 */
export function collectEmbeddedAssets(
	declarations: ReadonlyArray<EmbeddedAsset & { readonly served?: true }>,
	options: AssetCollectionOptions,
	compress = false,
): Array<IncludedAsset> {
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

		const served = compress && declaration.served === true;
		const files =
			declaration.kind === "file"
				? [fileRow(declaration.path, path.basename(declaration.path), options, served)]
				: includeDirectory(declaration, options, served);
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

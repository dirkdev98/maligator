import { hash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Dirent } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { ProducerCommand } from "../../contracts/platform/asset-producer-use.ts";
import { canonicalEmbedDeclaration, producerMode } from "../asset-producers.ts";
import type { EmbedDeclaration, EmbedRequest } from "../asset-producers.ts";
import { matchAssetPath } from "../assets.ts";
import type { CompressedAssetFile, IncludedAsset } from "../assets.ts";
import { BuildConfigError } from "../build-config-error.ts";
import { EMBED_MODULE_PREFIX } from "../compiler/embed-declarations.ts";
import { walkDirectoryTree } from "../file-tree.ts";
import type { NamedRequest, Resolution } from "./resolve.ts";

function mapPaths(
	declaration: EmbedDeclaration,
	map: (file: string) => string,
): EmbedDeclaration {
	const { build, watch } = declaration;
	return {
		...declaration,
		path: map(declaration.path),
		...(build && { build: { ...build, cwd: map(build.cwd!) } }),
		...(watch && { watch: { ...watch, cwd: map(watch.cwd!) } }),
	};
}

/**
 * The id of the module that exports the handle of `declaration`. It holds the whole
 * declaration, with its paths relative to `root` so that the project can move.
 */
export function assetModuleId(declaration: EmbedDeclaration, root: string): string {
	const portable = mapPaths(declaration, (file) => path.relative(root, file));
	return EMBED_MODULE_PREFIX + JSON.stringify(portable);
}

export function assetDeclaration(id: string, root: string): EmbedDeclaration | undefined {
	return id.startsWith(EMBED_MODULE_PREFIX)
		? mapPaths(
				JSON.parse(id.slice(EMBED_MODULE_PREFIX.length)) as EmbedDeclaration,
				(file) => path.resolve(root, file),
			)
		: undefined;
}

export function resolveAsset(
	request: EmbedRequest,
	importer: string,
	root: string,
	command: ProducerCommand,
	observe: (file: string) => Resolution,
	{ written, target: specifier }: NamedRequest,
): EmbedDeclaration {
	const base = path.dirname(importer);
	const fail = (why: string): never => {
		throw new BuildConfigError(
			`Cannot resolve embedded ${request.kind} '${written}' from ${importer}: ${why}`,
		);
	};
	let target: string;
	if (specifier.startsWith("file:")) target = fileURLToPath(specifier);
	else if (path.isAbsolute(specifier) || /^\.{1,2}(?:\/|$)/.test(specifier)) {
		target = path.resolve(base, specifier);
	} else {
		if (/^[A-Za-z][A-Za-z0-9+.-]*:|^#/.test(specifier))
			return fail("only relative, absolute and package specifiers name files");
		const parts = specifier.split("/");
		const packageParts = specifier.startsWith("@") ? 2 : 1;
		if (parts.length < packageParts) return fail("invalid package asset path");
		const segments = parts.splice(0, packageParts);
		if (
			segments.some((part) => !part || part === "@" || /^[.]|[%\\:#]/.test(part)) ||
			parts.some((part) => part === "..")
		)
			return fail("invalid package asset path");
		const name = segments.join("/");
		let found: string | undefined;
		for (let dir = base; ; dir = path.dirname(dir)) {
			if (path.basename(dir) !== "node_modules") {
				const candidate = observe(path.join(dir, "node_modules", name));
				if (candidate.kind === "directory") {
					found = candidate.real!;
					break;
				}
			}
			if (path.dirname(dir) === dir) break;
		}
		if (found === undefined) return fail(`cannot find package '${name}'`);
		target = path.join(found, ...parts);
	}
	if (
		(request.build || request.watch) &&
		importer.split(path.sep).includes("node_modules")
	)
		return fail("only the project's own modules may declare build or watch commands");
	const declaration = canonicalEmbedDeclaration(
		request,
		target,
		(cwd) => path.resolve(base, cwd ?? "."),
		path.relative(root, target),
	);
	const proxy =
		producerMode(declaration, command) === "watch" ? declaration.watch?.url : undefined;
	return proxy === undefined ? declaration : { ...declaration, proxy };
}

/** Track live files for development restarts without making an embedded copy. */
export function observeLiveAsset(
	asset: EmbedDeclaration,
	resolve: (file: string) => Resolution,
	read: (file: string) => void,
	observeDirectory: (file: string, entries: ReadonlyArray<Dirent>) => void,
): void {
	const root = resolve(asset.path);
	if (asset.kind === "file") {
		if (root.kind === "file") read(root.real!);
		return;
	}
	if (root.kind !== "directory") return;
	const dot = asset.dot === true;
	const include = (asset.include ?? ["**"]).map((pattern) => pattern.split("/"));
	const exclude = (asset.exclude ?? []).map((pattern) => pattern.split("/"));
	const includesHidden = include.some((pattern) =>
		pattern.some((segment) => segment.startsWith(".")),
	);
	walkDirectoryTree(
		root.real!,
		({ dirent, fullPath, relativeSegments }) => {
			if (
				dirent.isFile() &&
				include.some((pattern) => matchAssetPath(pattern, relativeSegments, dot)) &&
				!exclude.some((pattern) => matchAssetPath(pattern, relativeSegments, dot))
			)
				read(fullPath);
		},
		undefined,
		({ dirent }) => dot || includesHidden || !dirent.name.startsWith("."),
		observeDirectory,
	);
}

/** A length-prefixed little-endian table with inline NUL-terminated UTF-8 strings and raw file bytes. */
export function encodeAssetTable(assets: ReadonlyArray<IncludedAsset>): Uint8Array {
	const chunks: Array<Uint8Array> = [];
	let size = 0;
	const add = (data: Uint8Array) => {
		chunks.push(data);
		size += data.length;
	};
	const word = (value: number) => {
		if (value > 0xffffffff)
			throw new BuildConfigError("embedded assets exceed the image size limit");
		const data = Buffer.allocUnsafe(4);
		data.writeUInt32LE(value);
		add(data);
	};
	const blob = (data: Uint8Array) => {
		word(data.length);
		add(data);
	};
	const string = (value: string) => blob(Buffer.from(`${value}\0`));
	const copy = (file: CompressedAssetFile | undefined) => {
		if (file === undefined) return word(0);
		const bytes = readFileSync(file.sourcePath);
		// Collection verified these bytes; a copy changed since then fails the link
		// instead of publishing an image with a payload nobody checked.
		if (bytes.length !== file.size || hash("sha256", bytes, "hex") !== file.digest)
			throw new BuildConfigError(
				`embedded asset copy '${file.sourcePath}' changed after it was verified`,
			);
		blob(bytes);
	};
	word(assets.length);
	for (const asset of assets) {
		string(asset.name);
		string(asset.hash);
		string(asset.version);
		word(Number(asset.type === "directory"));
		word(asset.files.length);
		for (const file of asset.files) {
			string(file.path);
			string(file.digest);
			copy(file);
			copy(file.brotli);
			copy(file.gzip);
		}
	}
	if (size > 0xffffffff)
		throw new BuildConfigError("embedded assets exceed the image size limit");
	const table = Buffer.allocUnsafe(size + 4);
	table.writeUInt32LE(size);
	let offset = 4;
	for (const chunk of chunks) {
		table.set(chunk, offset);
		offset += chunk.length;
	}
	return table;
}

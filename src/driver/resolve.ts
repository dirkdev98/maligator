import { hash } from "node:crypto";
import { lstatSync, readdirSync, readlinkSync } from "node:fs";
import type { Dirent } from "node:fs";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DEFAULT_EXPORT_CONDITIONS } from "../build-config-values.ts";
import type { ImportMetaResolution } from "../compiler/facts.ts";

/** A symbolic link a resolution followed, with the target text it held. */
export interface SymbolicLink {
	readonly path: string;
	readonly target: string;
}

/**
 * What resolving one path observed, the way Node's ESM loader finds a module's
 * identity: every symbolic link it followed, in order, and the real path they led
 * to. The links are the resolution's inputs, so a later build that finds the same
 * links finds the same module, and one that finds a link retargeted, added or
 * removed re-resolves even when the bytes at the end are identical.
 */
export interface Resolution {
	/** The absolute path an import or the entry named, before any link is followed. */
	readonly path: string;
	readonly links: ReadonlyArray<SymbolicLink>;
	/** Null when a component is missing, or the links form a cycle, as Node then finds no module. */
	readonly real: string | null;
	readonly kind: "file" | "directory" | "other" | "missing";
	readonly missing?: string;
	/** The directory entries enumerated while collecting an asset tree. */
	readonly members?: string | null;
}

interface PackageInputs {
	resolve(file: string): Resolution;
	read(file: string): { readonly bytes: Uint8Array | null };
}

interface PackageManifest {
	readonly name?: unknown;
	readonly main?: unknown;
	readonly exports?: unknown;
	readonly imports?: unknown;
}

const decoder = new TextDecoder();

function packagePatternOrder(left: string, right: string): number {
	return right.indexOf("*") - left.indexOf("*") || right.length - left.length;
}

export class PackageResolutionError extends Error {}

/** Resolves the static ESM package graph through the build's input observer. */
export class Packages {
	readonly #conditions: ReadonlySet<string>;
	readonly #mode: "import" | "require";
	readonly #manifests = new Map<string, PackageManifest | null>();

	constructor(
		conditions: ReadonlyArray<string> = DEFAULT_EXPORT_CONDITIONS,
		mode: "import" | "require" = "import",
	) {
		this.#mode = mode;
		this.#conditions = new Set([mode, ...conditions]);
	}

	resolve(
		importer: string,
		specifier: string,
		inputs: PackageInputs,
		allowMissing = false,
	): string | undefined {
		if (this.#mode === "require" && /^(?:\.{1,2}(?:\/|$)|\/)/.test(specifier))
			return this.#legacy(path.resolve(path.dirname(importer), specifier), inputs);
		if (specifier.startsWith("#")) {
			const scope = this.#scope(importer, inputs);
			const root = scope?.root;
			const map = scope?.manifest.imports;
			if (specifier === "#" || specifier.startsWith("#/"))
				throw new PackageResolutionError("invalid package imports specifier");
			if (root === undefined || !isRecord(map)) return undefined;
			const match = this.#match(map, specifier, true);
			if (typeof match !== "string") return undefined;
			return match.startsWith("./")
				? this.#file(
						importCandidate(path.join(root, "package.json"), match),
						inputs,
						allowMissing,
					)
				: this.#package(path.join(root, "package.json"), match, inputs);
		}
		return this.#package(importer, specifier, inputs);
	}

	importMeta(
		importer: string,
		specifiers: ReadonlyArray<string>,
		inputs: PackageInputs,
	): ImportMetaResolution {
		const scope = this.#scope(importer, inputs);
		const map = scope?.manifest.imports;
		const exact = new Set(specifiers);
		const patterns: Array<readonly [string, string | undefined]> = [];
		if (isRecord(map)) {
			for (const key of Object.keys(map).sort(packagePatternOrder)) {
				const star = key.indexOf("*");
				if (star === -1) exact.add(key);
				else if (star === key.lastIndexOf("*")) {
					const target = this.#target(map[key], "*", true);
					patterns.push([key, typeof target === "string" ? target : undefined]);
				}
			}
		}
		const table = [...exact].map((specifier) => {
			let url: string | undefined;
			try {
				const file = this.resolve(importer, specifier, inputs, true);
				if (file !== undefined) url = pathToFileURL(file).href;
			} catch (error) {
				if (!(error instanceof PackageResolutionError)) throw error;
			}
			return [specifier, url] as const;
		});
		return {
			table,
			patterns,
			...(scope
				? {
						manifest: path.join(scope.root, "package.json"),
						scope: pathToFileURL(path.join(scope.root, "package.json")).href,
					}
				: {}),
		};
	}

	#package(
		importer: string,
		specifier: string,
		inputs: PackageInputs,
	): string | undefined {
		const parts = specifier.split("/");
		const length = specifier.startsWith("@") ? 2 : 1;
		const segments = parts.slice(0, length);
		if (
			segments.length < length ||
			segments.some((part) => !part || /^[.]|[%\\:#]/.test(part))
		)
			throw new PackageResolutionError("invalid package name");
		const name = segments.join("/");
		const subpath = parts.length === length ? "." : `./${parts.slice(length).join("/")}`;
		const scope = this.#scope(importer, inputs);
		if (
			scope?.manifest.name === name &&
			scope.manifest.exports !== undefined &&
			scope.manifest.exports !== null
		)
			return this.#export(scope.root, scope.manifest.exports, subpath, inputs);
		for (let directory = path.dirname(importer); ;) {
			if (path.basename(directory) !== "node_modules") {
				const root = path.join(directory, "node_modules", name);
				if (inputs.resolve(root).kind === "directory") {
					const manifest = this.#manifest(root, inputs);
					if (
						manifest !== null &&
						manifest.exports !== undefined &&
						manifest.exports !== null
					)
						return this.#export(root, manifest.exports, subpath, inputs);
					if (subpath !== ".") {
						const file = importCandidate(path.join(root, "package.json"), subpath);
						return this.#mode === "require" && file !== undefined
							? this.#legacy(file, inputs)
							: this.#file(file, inputs);
					}
					const main =
						typeof manifest?.main === "string" ? path.resolve(root, manifest.main) : null;
					if (main !== null) {
						const exact = this.#file(main, inputs);
						if (exact !== undefined) return exact;
						for (const suffix of [
							".js",
							".json",
							".node",
							"/index.js",
							"/index.json",
							"/index.node",
						]) {
							const file = this.#file(main + suffix, inputs);
							if (file !== undefined) return file;
						}
					}
					for (const index of ["index.js", "index.json", "index.node"]) {
						const file = this.#file(path.join(root, index), inputs);
						if (file !== undefined) return file;
					}
					return undefined;
				}
			}
			const parent = path.dirname(directory);
			if (parent === directory) return undefined;
			directory = parent;
		}
	}

	#export(
		root: string,
		exports: unknown,
		subpath: string,
		inputs: PackageInputs,
	): string | undefined {
		const keys = isRecord(exports) ? Object.keys(exports) : [];
		const mapped = keys.some((key) => key.startsWith("."));
		if (mapped && keys.some((key) => !key.startsWith(".")))
			throw new PackageResolutionError("package exports mixes subpaths and conditions");
		const target = mapped
			? this.#match(exports as Record<string, unknown>, subpath, false)
			: subpath === "."
				? this.#target(exports, undefined, false)
				: undefined;
		return typeof target === "string"
			? this.#file(importCandidate(path.join(root, "package.json"), target), inputs)
			: undefined;
	}

	#match(
		map: Record<string, unknown>,
		subpath: string,
		imports: boolean,
	): string | null | undefined {
		if (!subpath.includes("*") && !subpath.endsWith("/") && Object.hasOwn(map, subpath))
			return this.#target(map[subpath], undefined, imports);
		const patterns = Object.keys(map)
			.filter((key) => key.includes("*") && key.indexOf("*") === key.lastIndexOf("*"))
			.sort(packagePatternOrder);
		for (const key of patterns) {
			const [prefix, suffix] = key.split("*") as [string, string];
			if (
				subpath.length < key.length ||
				!subpath.startsWith(prefix) ||
				!subpath.endsWith(suffix)
			)
				continue;
			return this.#target(
				map[key],
				subpath.slice(prefix.length, subpath.length - suffix.length),
				imports,
			);
		}
		return undefined;
	}

	#target(
		target: unknown,
		match: string | undefined,
		imports: boolean,
	): string | null | undefined {
		if (target === null) return null;
		if (typeof target === "string") {
			const value = match === undefined ? target : target.replaceAll("*", () => match);
			if (target.startsWith("./") && validTarget(value.slice(2))) return value;
			if (imports && !/^[./#]|[:\\]/.test(target)) return value;
			throw new InvalidPackageTarget(`invalid package target ${JSON.stringify(target)}`);
		}
		if (Array.isArray(target)) {
			let last: InvalidPackageTarget | null = null;
			for (const option of target) {
				try {
					const value = this.#target(option, match, imports);
					if (typeof value === "string") return value;
					if (value === null) last = null;
				} catch (error) {
					if (!(error instanceof InvalidPackageTarget)) throw error;
					last = error;
				}
			}
			if (last !== null) throw last;
			return null;
		}
		if (isRecord(target)) {
			const keys = Object.keys(target);
			if (keys.some((key) => /^(0|[1-9][0-9]*)$/.test(key) && Number(key) < 0xffffffff))
				throw new PackageResolutionError("package conditions cannot be array indices");
			for (const key of keys) {
				if (key !== "default" && !this.#conditions.has(key)) continue;
				const value = this.#target(target[key], match, imports);
				if (value !== undefined) return value;
			}
			return undefined;
		}
		throw new InvalidPackageTarget("invalid package target");
	}

	#scope(
		importer: string,
		inputs: PackageInputs,
	): { root: string; manifest: PackageManifest } | undefined {
		for (let root = path.dirname(importer); path.basename(root) !== "node_modules";) {
			const manifest = this.#manifest(root, inputs);
			if (manifest !== null) return { root, manifest };
			const parent = path.dirname(root);
			if (parent === root) break;
			root = parent;
		}
		return undefined;
	}

	#manifest(root: string, inputs: PackageInputs): PackageManifest | null {
		const cached = this.#manifests.get(root);
		if (cached !== undefined) return cached;
		const file = path.join(root, "package.json");
		const actual = inputs.resolve(file);
		const bytes = actual.real === null ? null : inputs.read(actual.real).bytes;
		let manifest: PackageManifest | null = null;
		if (bytes !== null) {
			try {
				const parsed: unknown = JSON.parse(decoder.decode(bytes));
				if (isRecord(parsed)) manifest = parsed;
			} catch {
				throw new PackageResolutionError(`invalid package.json ${file}`);
			}
		}
		this.#manifests.set(root, manifest);
		return manifest;
	}

	#file(
		file: string | undefined,
		inputs: PackageInputs,
		allowMissing = false,
	): string | undefined {
		if (file === undefined)
			throw new PackageResolutionError("invalid package target path");
		const resolved = inputs.resolve(file);
		return resolved.kind === "file"
			? resolved.real!
			: allowMissing && resolved.kind === "missing"
				? file
				: undefined;
	}

	#legacy(file: string, inputs: PackageInputs): string | undefined {
		for (const suffix of ["", ".js", ".json", ".node"]) {
			const target = this.#file(file + suffix, inputs);
			if (target !== undefined) return target;
		}
		if (inputs.resolve(file).kind !== "directory") return undefined;
		const manifest = this.#manifest(file, inputs);
		const main =
			typeof manifest?.main === "string" ? path.resolve(file, manifest.main) : null;
		if (main !== null) {
			for (const suffix of [
				"",
				".js",
				".json",
				".node",
				"/index.js",
				"/index.json",
				"/index.node",
			]) {
				const target = this.#file(main + suffix, inputs);
				if (target !== undefined) return target;
			}
		}
		for (const name of ["index.js", "index.json", "index.node"]) {
			const target = this.#file(path.join(file, name), inputs);
			if (target !== undefined) return target;
		}
		return undefined;
	}
}

class InvalidPackageTarget extends PackageResolutionError {}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validTarget(target: string): boolean {
	try {
		return (
			target.split(/[/\\]/).every((part) => {
				const decoded = decodeURIComponent(part).toLowerCase();
				return (
					decoded !== "" &&
					decoded !== "." &&
					decoded !== ".." &&
					decoded !== "node_modules" &&
					!/[/\\?#]/.test(decoded)
				);
			}) && !target.includes("\\")
		);
	} catch {
		return false;
	}
}

/**
 * The file an import loads before links are followed: the specifier resolved as a
 * URL against the importer's real path, as Node's loader does, so percent escapes
 * decode and `..` climbs lexically. Undefined for a specifier no file URL path can
 * spell, such as one encoding a `/`, which Node rejects as invalid.
 */
export function importCandidate(importer: string, specifier: string): string | undefined {
	try {
		return fileURLToPath(new URL(specifier, pathToFileURL(importer)));
	} catch {
		return undefined;
	}
}

/** Whether two resolutions of one path observed the same links and found the same file. */
export function sameResolution(left: Resolution, right: Resolution): boolean {
	return (
		left.real === right.real &&
		left.kind === right.kind &&
		left.missing === right.missing &&
		left.members === right.members &&
		left.links.length === right.links.length &&
		left.links.every(
			(link, index) =>
				link.path === right.links[index]!.path &&
				link.target === right.links[index]!.target,
		)
	);
}

/** As many links as Linux follows before it reports a loop; macOS stops at 32. */
const LINK_LIMIT = 40;

/**
 * Resolves paths to real paths component by component, as `fs.realpathSync` does,
 * recording each link. One instance answers one consistent pass: it remembers what
 * each path whose parent is real turned out to be, so resolutions sharing
 * directories cost one `lstat` per distinct entry. Make a new one to observe changes.
 */
export class RealPaths {
	readonly #entries = new Map<
		string,
		{ target: string } | "file" | "directory" | "other" | "missing"
	>();
	/** `lstat` calls made, for traces. */
	lookups = 0;

	resolve(file: string, membership = false): Resolution {
		const resolved = this.#resolve(file);
		if (!membership || resolved.kind !== "directory") return resolved;
		try {
			return {
				...resolved,
				members: directoryMembership(
					readdirSync(resolved.real!, { withFileTypes: true }),
				),
			};
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
			return { ...resolved, members: null };
		}
	}

	#resolve(file: string): Resolution {
		const links: Array<SymbolicLink> = [];
		const pending = path.resolve(file).split("/").reverse();
		pending.pop();
		let real = "";
		let kind: Resolution["kind"] = "directory";
		while (pending.length > 0) {
			const name = pending.pop()!;
			if (name === "" || name === ".") continue;
			if (name === "..") {
				real = real.slice(0, real.lastIndexOf("/"));
				kind = "directory";
				continue;
			}
			const next = `${real}/${name}`;
			let entry = this.#entries.get(next);
			if (entry === undefined) {
				entry = this.#entry(next);
				this.#entries.set(next, entry);
			}
			if (entry === "missing")
				return { path: file, links, real: null, kind: entry, missing: next };
			if (typeof entry === "string") {
				real = next;
				kind = entry;
				continue;
			}
			const { target } = entry;
			links.push({ path: next, target });
			if (links.length > LINK_LIMIT)
				return { path: file, links, real: null, kind: "missing" };
			// A target names a path from the link's directory, or from the root.
			if (target.startsWith("/")) real = "";
			for (const part of target.split("/").reverse()) pending.push(part);
		}
		return { path: file, links, real: real === "" ? "/" : real, kind };
	}

	#entry(file: string): { target: string } | "file" | "directory" | "other" | "missing" {
		this.lookups++;
		try {
			// Resolution probes many paths that do not exist; an ENOENT exception per miss
			// costs more than the lookup itself.
			const stat = lstatSync(file, { throwIfNoEntry: false });
			if (stat === undefined) return "missing";
			if (stat.isSymbolicLink()) return { target: readlinkSync(file) };
			if (stat.isDirectory()) return "directory";
			return stat.isFile() ? "file" : "other";
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === "ENOENT" || code === "ENOTDIR") return "missing";
			throw error;
		}
	}
}

export function directoryMembership(entries: ReadonlyArray<Dirent>): string {
	return hash(
		"sha256",
		JSON.stringify(
			entries
				.map((entry) => [
					entry.name,
					entry.isDirectory() ? "directory" : entry.isFile() ? "file" : "other",
				])
				.sort(([a], [b]) => (a! < b! ? -1 : a! > b! ? 1 : 0)),
		),
		"hex",
	);
}

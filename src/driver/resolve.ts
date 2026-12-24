import { hash } from "node:crypto";
import { lstatSync, readdirSync, readlinkSync } from "node:fs";
import type { Dirent } from "node:fs";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { BuildConfigError } from "../build-config-error.ts";
import { DEFAULT_EXPORT_CONDITIONS } from "../build-config-values.ts";
import type { ImportMetaResolution } from "../compiler/facts.ts";
import { isBuiltinModule } from "../compiler/node-host.ts";
import { ALIAS_REQUEST_PREFIX } from "../compiler/request-aliases.ts";
import type { RequestAliases } from "../compiler/request-aliases.ts";
import { spelledIn } from "../compiler/source.ts";

/** A symbolic link a resolution followed, with the target text it held. */
interface SymbolicLink {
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

/** What a request asks for once its alias is applied. */
export interface NamedRequest {
	/** As the program spells it. */
	readonly written: string;
	/** A specifier, or the absolute path of the file that an alias names. */
	readonly target: string;
	readonly aliased: boolean;
}

/**
 * The exact specifiers the build configuration replaces before a request is resolved. A
 * target isn't replaced again, so an alias can name itself or trade places with another.
 */
export class ModuleAliases {
	readonly #targets: ReadonlyMap<string, string>;
	readonly #requests: ReadonlyMap<string, string>;

	/** Takes a file target as its absolute path. */
	constructor(aliases: Readonly<Record<string, string>> = {}) {
		const entries = Object.entries(aliases);
		for (const [specifier, target] of entries)
			if (target.startsWith("maligator:internal/"))
				throw new BuildConfigError(
					`modules.aliases: ${JSON.stringify(specifier)} can't name ${JSON.stringify(target)}, which is reserved for Maligator's own modules`,
				);
		this.#targets = new Map(entries);
		this.#requests = new Map(
			entries.map(([specifier, target]) => [
				specifier,
				isBuiltinModule(target)
					? target
					: isBuiltinModule(specifier) || !/^[#@\w][^\s:]*$/u.test(specifier)
						? ALIAS_REQUEST_PREFIX + specifier
						: specifier,
			]),
		);
	}

	/** What the front end needs to know of the aliases that a module may request. */
	requestsIn(source: Uint8Array): RequestAliases | undefined {
		if (this.#requests.size === 0) return undefined;
		const quoted = (specifier: string) => [`"${specifier}"`, `'${specifier}'`];
		const spelled = spelledIn(
			decoder.decode(source),
			[...this.#requests.keys()].flatMap(quoted),
		);
		if (spelled.size === 0) return undefined;
		return Object.fromEntries(
			[...this.#requests]
				.filter(([specifier]) => quoted(specifier).some((text) => spelled.has(text)))
				.sort(([left], [right]) => (left < right ? -1 : 1)),
		);
	}

	/** For a request as the source spells it. */
	named(written: string): NamedRequest {
		const target = this.#targets.get(written);
		return { written, target: target ?? written, aliased: target !== undefined };
	}

	/** For a request as the front end reports it, which has replaced those `requestsIn` maps. */
	reported(request: string): NamedRequest {
		if (request.startsWith(ALIAS_REQUEST_PREFIX))
			return this.named(request.slice(ALIAS_REQUEST_PREFIX.length));
		return isBuiltinModule(request)
			? { written: request, target: request, aliased: false }
			: this.named(request);
	}
}

export const NO_ALIASES = new ModuleAliases();

function packagePatternOrder(left: string, right: string): number {
	return right.indexOf("*") - left.indexOf("*") || right.length - left.length;
}

export class PackageResolutionError extends Error {}

/** The URL of `file` relative to the one of `importer`, which holds wherever both move to. */
function fileReference(importer: string, file: string): string {
	const reference = path.posix.relative(
		path.posix.dirname(pathToFileURL(importer).pathname),
		pathToFileURL(file).pathname,
	);
	return reference.startsWith("../") ? reference : `./${reference}`;
}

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
		aliases: ModuleAliases,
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
			let reference: string | undefined;
			const { target, aliased } = aliases.reported(specifier);
			try {
				const file =
					aliased && path.isAbsolute(target)
						? (inputs.resolve(target).real ?? target)
						: this.resolve(importer, target, inputs, true);
				if (file !== undefined) reference = fileReference(importer, file);
			} catch (error) {
				if (!(error instanceof PackageResolutionError)) throw error;
			}
			return [specifier, reference] as const;
		});
		return {
			table,
			patterns,
			...(scope
				? { scope: fileReference(importer, path.join(scope.root, "package.json")) }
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
		let target: string | null | undefined;
		try {
			target = mapped
				? this.#match(exports as Record<string, unknown>, subpath, false)
				: subpath === "."
					? this.#target(exports, undefined, false)
					: undefined;
		} catch (error) {
			if (!(error instanceof InvalidPackageTarget)) throw error;
			throw new InvalidPackageTarget(
				`${error.message} for subpath ${JSON.stringify(subpath)} in ${path.join(root, "package.json")}`,
			);
		}
		if (typeof target !== "string")
			throw new PackageResolutionError(
				`package subpath ${JSON.stringify(subpath)} is not defined by "exports" in ${path.join(root, "package.json")}`,
			);
		return this.#file(importCandidate(path.join(root, "package.json"), target), inputs);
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

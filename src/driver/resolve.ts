import { hash } from "node:crypto";
import { lstatSync, readdirSync, readlinkSync } from "node:fs";
import type { Dirent } from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { BuildConfigError } from "../build-config-error.ts";
import type { ImportMetaResolution } from "../compiler/facts.ts";
import type { FrontendProfile } from "../compiler/frontend-profile.ts";
import { isBuiltinModule } from "../compiler/node-host.ts";
import { PackageResolutionError } from "../compiler/packages.ts";
import type { PackageInputs, Packages } from "../compiler/packages.ts";
import { ALIAS_REQUEST_PREFIX } from "../compiler/request-names.ts";
import type { RequestAliases } from "../compiler/request-names.ts";
import { spelledIn, withoutEscapes } from "../compiler/source-locations.ts";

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

	/**
	 * What the front end needs to know of the aliases that a module may request, added to
	 * what its package's `imports` already say.
	 */
	requestsIn(
		source: { readonly bytes: Uint8Array | null },
		imports?: RequestAliases,
		frontend?: FrontendProfile,
	): RequestAliases | undefined {
		if (this.#requests.size === 0) return imports;
		const quoted = (specifier: string) =>
			['"', "'", "`"].map((quote) => quote + specifier + quote);
		const spelled = spelledIn(
			decoder.decode(source.bytes!),
			[...this.#requests.keys()].flatMap(quoted),
			frontend,
			"request-alias-screen",
		);
		if (spelled.size === 0) return imports;
		return {
			...imports,
			...Object.fromEntries(
				[...this.#requests]
					.filter(([specifier]) => quoted(specifier).some((text) => spelled.has(text)))
					.sort(([left], [right]) => (left < right ? -1 : 1)),
			),
		};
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

/**
 * The built-ins that `imports` entries of its package give the requests of a module. The
 * front end links a built-in by its name, so it has to know before anything is resolved.
 */
export function importedBuiltins(
	imports: Packages,
	requires: Packages,
	file: string,
	source: { readonly bytes: Uint8Array | null },
	inputs: PackageInputs,
	frontend?: FrontendProfile,
): RequestAliases | undefined {
	if (imports.scope(file, inputs)?.manifest.imports === undefined) return undefined;
	const builtin = (packages: Packages, specifier: string) => {
		try {
			return packages.importedBuiltin(file, specifier, inputs);
		} catch (error) {
			// The request reports this when it is resolved.
			if (!(error instanceof PackageResolutionError)) throw error;
			return undefined;
		}
	};
	const found: Record<string, RequestAliases[string]> = {};
	const text = decoder.decode(source.bytes!);
	frontend?.screen("package-import-screen", text);
	const spelled = text.matchAll(/(["'`])((?:#|\\[^])(?:[^"'`\\\s]|\\[^])*)\1/gu);
	const requests = Array.from(spelled, ([, , text]) => withoutEscapes(text!));
	for (const specifier of new Set(requests)) {
		if (!/^#[^\s]/u.test(specifier)) continue;
		const imported = builtin(imports, specifier);
		const required = builtin(requires, specifier);
		if (imported !== undefined || required !== undefined)
			found[specifier] =
				imported === required ? imported! : { import: imported, require: required };
	}
	return Object.keys(found).length === 0 ? undefined : found;
}

/** The URL of `file` relative to the one of `importer`, which holds wherever both move to. */
function fileReference(importer: string, file: string): string {
	const reference = path.posix.relative(
		path.posix.dirname(pathToFileURL(importer).pathname),
		pathToFileURL(file).pathname,
	);
	return reference.startsWith("../") ? reference : `./${reference}`;
}

/** What `import.meta.resolve` answers in `importer` for the specifiers it may be given. */
export function importMetaResolution(
	packages: Packages,
	importer: string,
	specifiers: ReadonlyArray<string>,
	inputs: PackageInputs,
	aliases: ModuleAliases,
): ImportMetaResolution {
	const scope = packages.scope(importer, inputs);
	const map = scope?.manifest.imports;
	const exact = new Set(specifiers);
	if (map !== null && typeof map === "object" && !Array.isArray(map))
		for (const key of Object.keys(map)) if (!key.includes("*")) exact.add(key);
	const table = [...exact].map((specifier) => {
		let reference: string | undefined;
		const { target, aliased } = aliases.reported(specifier);
		try {
			const builtin = aliased
				? undefined
				: packages.importedBuiltin(importer, target, inputs);
			if (builtin !== undefined) return [specifier, builtin] as const;
			const file =
				aliased && path.isAbsolute(target)
					? (inputs.resolve(target).real ?? target)
					: packages.resolve(importer, target, inputs, true);
			if (file !== undefined) reference = fileReference(importer, file);
		} catch (error) {
			if (!(error instanceof PackageResolutionError)) throw error;
		}
		return [specifier, reference] as const;
	});
	return {
		table,
		patterns: packages.importPatterns(importer, inputs),
		...(scope
			? { scope: fileReference(importer, path.join(scope.root, "package.json")) }
			: {}),
	};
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

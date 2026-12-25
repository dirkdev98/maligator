import { fingerprint } from "./fingerprint.ts";
import { canonicalHostSpecifier, isBuiltinModule } from "./node-host.ts";
import {
	baseName,
	directoryName,
	fileUrl,
	joinPath,
	resolvePath,
	urlPath,
} from "./posix-path.ts";

/** What resolution observes of the files it chooses between. */
export interface PackageInputs {
	resolve(file: string): {
		readonly kind: "file" | "directory" | "other" | "missing";
		readonly real: string | null;
	};
	/** The text of a real path, or null when it can't be read. */
	readText(file: string): string | null;
}

export interface PackageManifest {
	readonly name?: unknown;
	readonly version?: unknown;
	readonly private?: unknown;
	readonly type?: unknown;
	readonly main?: unknown;
	readonly exports?: unknown;
	readonly imports?: unknown;
}

/** A package that modules of a program come from, as its build tells the program's module loader. */
export interface ProgramPackage {
	/** The parts that name the package and resolve requests in it. */
	readonly manifest: PackageManifest;
	/** `publishedContents`, or of an application without a name its `manifestContents`. */
	readonly contents?: string;
	/** The packages its modules import from, by their place in the table that holds this one. */
	readonly requests: ReadonlyArray<number>;
}

/**
 * What installations of one published package have in common, or undefined for a package
 * that isn't published. A registry gives out one `package.json` for a name and a version.
 * Nothing makes a private package count its versions, so that two different ones may both
 * be `utils` at `0.0.0`, and nothing else in their manifests has to tell them apart.
 */
export function publishedContents(manifest: PackageManifest): string | undefined {
	return !hasName(manifest) || manifest.version === undefined || manifest.private === true
		? undefined
		: manifestContents(manifest);
}

/** Identifies an application whose manifest has no name for that. */
export function manifestContents(manifest: PackageManifest): string {
	return fingerprint(new TextEncoder().encode(JSON.stringify(manifest)));
}

export function hasName(manifest: PackageManifest): boolean {
	return typeof manifest.name === "string";
}

function packagePatternOrder(left: string, right: string): number {
	return right.indexOf("*") - left.indexOf("*") || right.length - left.length;
}

/** Why a request resolves to no file. `code` is the one Node's error has. */
export class PackageResolutionError extends Error {
	readonly code: string;

	constructor(message: string, code = "ERR_INVALID_PACKAGE_CONFIG") {
		super(message);
		this.code = code;
	}
}

/**
 * Node's resolution of a request to a file. A build runs it on the files it observes, and
 * the runtime compiler on the disk and on the files a program holds.
 */
export class Packages {
	readonly #conditions: ReadonlySet<string>;
	readonly #mode: "import" | "require";
	readonly #manifests = new Map<string, PackageManifest | null>();

	constructor(conditions: ReadonlyArray<string>, mode: "import" | "require" = "import") {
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
			return this.#legacy(
				resolvePath(directoryName(importer), specifier),
				inputs,
				/(?:^|\/)\.{0,2}$/.test(specifier),
			);
		if (specifier.startsWith("#")) {
			const [manifest, target] = this.#importTarget(importer, specifier, inputs);
			if (target.startsWith("./"))
				return this.#exact(importCandidate(manifest, target), inputs, allowMissing);
			return isBuiltinModule(target)
				? undefined
				: this.#package(manifest, target, inputs);
		}
		return this.#package(importer, specifier, inputs);
	}

	/** The built-in an `imports` entry leads to, for which `resolve` finds no file. */
	importedBuiltin(
		importer: string,
		specifier: string,
		inputs: PackageInputs,
	): string | undefined {
		if (!specifier.startsWith("#")) return undefined;
		const [, target] = this.#importTarget(importer, specifier, inputs);
		return isBuiltinModule(target) ? canonicalHostSpecifier(target) : undefined;
	}

	/** The path of the package.json whose `imports` has `specifier`, and what it leads to. */
	#importTarget(
		importer: string,
		specifier: string,
		inputs: PackageInputs,
	): readonly [manifest: string, target: string] {
		const scope = this.scope(importer, inputs);
		const root = scope?.root;
		const map = scope?.manifest.imports;
		if (specifier === "#" || specifier.startsWith("#/"))
			throw new PackageResolutionError(
				"invalid package imports specifier",
				"ERR_INVALID_MODULE_SPECIFIER",
			);
		const match = isRecord(map) ? this.#match(map, specifier, true) : undefined;
		if (root === undefined || typeof match !== "string")
			throw new PackageResolutionError(
				`Package import specifier "${specifier}" is not defined${root === undefined ? "" : ` in package ${root}/package.json`}`,
				"ERR_PACKAGE_IMPORT_NOT_DEFINED",
			);
		return [joinPath(root, "package.json"), match];
	}

	/** The `imports` patterns that apply in `importer`, in the order they are tried. */
	importPatterns(
		importer: string,
		inputs: PackageInputs,
	): ReadonlyArray<readonly [string, string | undefined]> {
		const map = this.scope(importer, inputs)?.manifest.imports;
		if (!isRecord(map)) return [];
		return Object.keys(map)
			.sort(packagePatternOrder)
			.filter((key) => key.includes("*") && key.indexOf("*") === key.lastIndexOf("*"))
			.map((key) => {
				const target = this.#target(map[key], "*", true);
				return [key, typeof target === "string" ? target : undefined];
			});
	}

	/** The directory `importer` finds the package `name` in, before links are followed. */
	packageRoot(importer: string, name: string, inputs: PackageInputs): string | undefined {
		for (let directory = directoryName(importer); ;) {
			if (baseName(directory) !== "node_modules") {
				const root = joinPath(directory, "node_modules", name);
				if (inputs.resolve(root).kind === "directory") return root;
			}
			const parent = directoryName(directory);
			if (parent === directory) return undefined;
			directory = parent;
		}
	}

	#package(
		importer: string,
		specifier: string,
		inputs: PackageInputs,
	): string | undefined {
		const { name, subpath } = packageRequest(specifier);
		const scope = this.scope(importer, inputs);
		if (
			scope?.manifest.name === name &&
			scope.manifest.exports !== undefined &&
			scope.manifest.exports !== null
		)
			return this.#export(scope.root, scope.manifest.exports, subpath, inputs);
		const root = this.packageRoot(importer, name, inputs);
		return root === undefined ? undefined : this.#within(root, subpath, inputs);
	}

	/** The file a package request finds in `directory`, which holds packages by name. */
	resolveIn(
		directory: string,
		specifier: string,
		inputs: PackageInputs,
	): string | undefined {
		const { name, subpath } = packageRequest(specifier);
		return this.#within(joinPath(directory, name), subpath, inputs);
	}

	#within(root: string, subpath: string, inputs: PackageInputs): string | undefined {
		const manifest = this.#manifest(root, inputs);
		if (manifest?.exports !== undefined && manifest.exports !== null)
			return this.#export(root, manifest.exports, subpath, inputs);
		if (subpath !== ".") {
			const file = importCandidate(joinPath(root, "package.json"), subpath);
			return this.#mode === "require" && file !== undefined
				? this.#legacy(file, inputs, subpath.endsWith("/"))
				: this.#exact(file, inputs);
		}
		return this.#main(root, manifest, inputs);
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
				`${error.message} for subpath '${subpath}' in ${root}/package.json`,
			);
		}
		if (typeof target !== "string")
			throw new PackageResolutionError(
				subpath === "."
					? `No "exports" main defined in ${root}/package.json`
					: `Package subpath '${subpath}' is not defined by "exports" in ${root}/package.json`,
				"ERR_PACKAGE_PATH_NOT_EXPORTED",
			);
		return this.#exact(importCandidate(joinPath(root, "package.json"), target), inputs);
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

	/** The package `importer` belongs to. */
	scope(
		importer: string,
		inputs: PackageInputs,
	): { root: string; manifest: PackageManifest } | undefined {
		for (let root = directoryName(importer); baseName(root) !== "node_modules";) {
			const manifest = this.#manifest(root, inputs);
			if (manifest !== null) return { root, manifest };
			const parent = directoryName(root);
			if (parent === root) break;
			root = parent;
		}
		return undefined;
	}

	/**
	 * The packages around `file` that their manifests name, the one it belongs to first.
	 * That is the nearest with a version: a package often has a package.json of its own
	 * for a directory in it. An application may have no version anywhere, and is the
	 * nearest package.json when none has a name either.
	 */
	named(
		file: string,
		inputs: PackageInputs,
	): ReadonlyArray<{ root: string; manifest: PackageManifest }> {
		const unversioned = [];
		const nearest = this.scope(file, inputs);
		for (let scope = nearest; scope !== undefined;) {
			if (hasName(scope.manifest)) {
				if (typeof scope.manifest.version === "string") return [scope, ...unversioned];
				unversioned.push(scope);
			}
			scope = scope.root === "/" ? undefined : this.scope(scope.root, inputs);
		}
		return unversioned.length > 0 || nearest === undefined ? unversioned : [nearest];
	}

	#manifest(root: string, inputs: PackageInputs): PackageManifest | null {
		const cached = this.#manifests.get(root);
		if (cached !== undefined) return cached;
		const file = joinPath(root, "package.json");
		const actual = inputs.resolve(file);
		const text = actual.real === null ? null : inputs.readText(actual.real);
		let manifest: PackageManifest | null = null;
		if (text !== null) {
			try {
				const parsed: unknown = JSON.parse(text);
				if (isRecord(parsed)) manifest = parsed;
			} catch {
				throw new PackageResolutionError(`invalid package.json ${file}`);
			}
		}
		// A program may install a package while it runs, so only a manifest is remembered.
		if (manifest !== null) this.#manifests.set(root, manifest);
		return manifest;
	}

	#file(
		file: string | undefined,
		inputs: PackageInputs,
		allowMissing = false,
	): string | undefined {
		if (file === undefined)
			throw new PackageResolutionError(
				"invalid package target path",
				"ERR_INVALID_MODULE_SPECIFIER",
			);
		const resolved = inputs.resolve(file);
		return resolved.kind === "file"
			? resolved.real!
			: allowMissing && resolved.kind === "missing"
				? file
				: undefined;
	}

	/** The file a request names in full: an import doesn't look for one in a directory. */
	#exact(
		file: string | undefined,
		inputs: PackageInputs,
		allowMissing = false,
	): string | undefined {
		const found = this.#file(file, inputs, allowMissing);
		if (
			found === undefined &&
			this.#mode === "import" &&
			inputs.resolve(file!).kind === "directory"
		)
			throw new PackageResolutionError(
				`Directory import '${file}' is not supported resolving ES modules`,
				"ERR_UNSUPPORTED_DIR_IMPORT",
			);
		return found;
	}

	#legacy(file: string, inputs: PackageInputs, directory = false): string | undefined {
		for (const suffix of directory ? [] : ["", ".js", ".json", ".node"]) {
			const target = this.#file(file + suffix, inputs);
			if (target !== undefined) return target;
		}
		if (inputs.resolve(file).kind !== "directory") return undefined;
		return this.#main(file, this.#manifest(file, inputs), inputs);
	}

	#main(
		root: string,
		manifest: PackageManifest | null,
		inputs: PackageInputs,
	): string | undefined {
		const candidates = ["index.js", "index.json", "index.node"].map((name) =>
			joinPath(root, name),
		);
		if (typeof manifest?.main === "string") {
			const main = resolvePath(root, manifest.main);
			candidates.unshift(
				...["", ".js", ".json", ".node", "/index.js", "/index.json", "/index.node"].map(
					(suffix) => main + suffix,
				),
			);
		}
		for (const candidate of candidates) {
			const file = this.#file(candidate, inputs);
			if (file !== undefined) return file;
		}
		return undefined;
	}
}

function packageRequest(specifier: string): { name: string; subpath: string } {
	const parts = specifier.split("/");
	const length = specifier.startsWith("@") ? 2 : 1;
	const segments = parts.slice(0, length);
	if (
		segments.length < length ||
		segments.some((part) => !part || /^[.]|[%\\:#]/.test(part))
	)
		throw new PackageResolutionError(
			"invalid package name",
			"ERR_INVALID_MODULE_SPECIFIER",
		);
	return {
		name: segments.join("/"),
		subpath: parts.length === length ? "." : `./${parts.slice(length).join("/")}`,
	};
}

class InvalidPackageTarget extends PackageResolutionError {
	constructor(message: string) {
		super(message, "ERR_INVALID_PACKAGE_TARGET");
	}
}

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
		return urlPath(new URL(specifier, fileUrl(importer)).href);
	} catch {
		return undefined;
	}
}

/** How Node loads a source file: what its extension says, or its package, or its syntax. */
export function loadsCommonJS(
	file: string,
	type: unknown,
	hasModuleSyntax: () => boolean,
): boolean {
	if (file.endsWith(".cjs") || file.endsWith(".cts")) return true;
	if (file.endsWith(".mjs") || file.endsWith(".mts")) return false;
	if (type === "module" || type === "commonjs") return type === "commonjs";
	return !hasModuleSyntax();
}

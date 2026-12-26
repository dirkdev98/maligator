import {
	detectCommonJSExports,
	forwardsNames,
	isCommonJSNamedExport,
} from "./commonjs-exports.ts";
import { stripCompactTypes } from "./compact-type-strip.ts";
import { CompileError } from "./diagnostics.ts";
import { analyzeLoaded, emitImage } from "./dynamic-source.ts";
import type { DynamicSourcePolicy } from "./dynamic-source.ts";
import { exportedNames, moduleLinkDiagnostics, resolveExport } from "./facts.ts";
import type { ExportScope } from "./facts.ts";
import { importsSource, isTypeScript } from "./graph.ts";
import { canonicalHostSpecifier, isBuiltinModule } from "./node-host.ts";
import {
	loadsCommonJS,
	PackageResolutionError,
	Packages,
	publishedContents,
	sourceFingerprint,
} from "./packages.ts";
import type { PackageInputs, PackageManifest, ProgramPackage } from "./packages.ts";
import {
	baseName,
	directoryName,
	fileUrl,
	joinPath,
	resolvePath,
	urlPath,
} from "./posix-path.ts";
import { ALIAS_REQUEST_PREFIX } from "./request-aliases.ts";
import { detectsModuleSyntax, requestKey } from "./source.ts";
import type { AnalyzedModule, ModuleOutline } from "./source.ts";

/*
 * Loads modules from the disk while a program runs: it resolves requests, reads and
 * compiles files and links them, and the runtime's `module_loader.c` creates what it
 * describes in the program's realm.
 *
 * Identities:
 * - A file is its real path. An ES module is that path's URL with the query and fragment
 *   of its request, as in Node; CommonJS modules live in `require.cache` by path.
 *   A `data:` URL is an ES module by itself.
 * - A package the program holds is known by the name and version in its package.json, and
 *   a module in it by its path inside the package. Where the program was built never counts.
 *   Each such package stands for one installation at most, which `#bind` picks when a file
 *   of one is met. A file of that installation is the module the program holds; a file of
 *   any other one, or of a package the program holds twice at that version, loads itself.
 *
 * Lifetimes: a module of the graph stays for the life of the isolate, as in Node, and so
 * does its code. The code of a CommonJS module lives as long as any of its functions, so it
 * goes once the program deletes the module from `require.cache` and drops its exports. Code
 * holds its own reference to the plan it runs. The cache of plans only saves compiling a
 * CommonJS text again, and what leaves it keeps running.
 */

/** A module that exists: its index in the program's module graph, or a native built-in's name. */
type Known = number | string;

/** The program a loader runs in, as its build recorded it. */
export interface HostProgram extends DynamicSourcePolicy {
	readonly conditions: ReadonlyArray<string>;
	/** Absolute paths, where the program was built, of the modules it holds. */
	readonly files: ReadonlyArray<string>;
	/**
	 * The packages of those modules, three fields each: the path of its package.json, a
	 * `ProgramPackage` as JSON, and the path of the package.json by which the program's
	 * entry finds it when that goes through a link. The last three are the path of the
	 * entry's file, its `sourceFingerprint` and undefined.
	 */
	readonly packages: ReadonlyArray<string | undefined>;
	readonly entry: string;
	readonly executable: string;
}

/** What the runtime tells about the disk and the program. Absent values are undefined. */
export interface ModuleHost {
	program(): HostProgram;
	/** The current directory with a trailing slash. */
	directory(): string;
	/** `file`, `directory`, `other` or `missing`, and the real path of the first two. */
	probe(file: string): readonly [ReturnType<PackageInputs["resolve"]>["kind"], string?];
	read(file: string): string | undefined;
	/** Manifest text and the reason a present path couldn't be read, if any. */
	readManifest(file: string): readonly [string | undefined, string?];
	embedded(file: string): number | undefined;
	builtin(name: string): Known | undefined;
	/** The exports of a module, two fields each: a name, and an identity its storage alone has. */
	exports(module: Known): ReadonlyArray<string | number>;
	/** `$NODE_PATH` and the other directories every `require` searches last. */
	globalPaths(): ReadonlyArray<string>;
}

type LoadedKind = "module" | "commonjs" | "json";

/**
 * A module the runtime appends to the graph, at the index of its place in the list. The
 * runtime reads these by position.
 */
export type LoadedModule = readonly [
	url: string,
	path: string,
	kind: LoadedKind,
	/** The code of an ES module, whose launcher returns what `lowerLauncher` describes. */
	image: Uint8Array | undefined,
	/** What it evaluates first, in order, as the program's own graph encodes it. */
	requests: ReadonlyArray<number>,
	/** The namespace each cell of its body holds: slot, module, whether it is deferred. */
	cells: ReadonlyArray<Known | boolean>,
	/**
	 * Its namespace by code unit order, four fields each. `own` is an export of a module of
	 * this list by its place there, `copy` an export of another module by name, and
	 * `namespace` a namespace itself, which the last field makes a deferred one.
	 */
	exports: ReadonlyArray<string | Known | boolean>,
	/** The text of a JSON module that is none of the files in `require.cache`. */
	text: string | undefined,
];

/** `error`, a constructor's name, a code or the empty string, and a message. */
export type LoadFailure = readonly ["error", string, string, string];

/** A failure the program sees, with the constructor and code Node gives it. */
class LoadError extends Error {
	readonly constructorName: string;
	readonly code: string;

	constructor(constructorName: string, code: string, message: string) {
		super(message);
		this.constructorName = constructorName;
		this.code = code;
	}
}

interface Importer {
	readonly path: string;
	/** What relative ES module requests resolve against. */
	readonly url: string;
	/** A module the program holds, which finds its own packages before the disk's. */
	readonly embedded: boolean;
}

type Located = { readonly kind: "data"; readonly url: string } | Resolved;

/** What a path or a package request leads to. */
type Resolved =
	| { readonly kind: "builtin"; readonly module: Known; readonly name: string }
	/** `file` is the path on disk that led to a module the program holds. */
	| { readonly kind: "embedded"; readonly path: string; readonly file?: string }
	| { readonly kind: "file"; readonly path: string; readonly suffix: string };

interface EmbeddedPackage extends ProgramPackage {
	readonly root: string;
	readonly link: string | undefined;
}

/** The modules the program holds, and how requests resolve among them. */
interface ProgramModules {
	readonly files: ReadonlySet<string>;
	/** Those a manifest names or refines, in the order `ProgramPackage.requests` counts. */
	readonly packages: ReadonlyArray<EmbeddedPackage>;
	/** The file the program starts with, and the `sourceFingerprint` it had. */
	readonly entry: { readonly path: string; readonly source: string };
	readonly inputs: PackageInputs;
	readonly imports: Packages;
	readonly requires: Packages;
}

/** A directory of the project a program was built from, and where that lies on this disk. */
interface ProjectPlace {
	readonly built: string;
	readonly copy: string;
}

/** The module every export of an existing module resolves to, by the identity of its storage. */
const STORAGE = "\0storage";

interface FreshModule {
	readonly url: string;
	readonly path: string;
	readonly index: number;
	readonly kind: LoadedKind;
	readonly analyzed: AnalyzedModule | undefined;
	readonly exports: ModuleOutline["exports"];
	readonly targets: Map<string, Known>;
	readonly text: string | undefined;
}

export class ModuleLoader {
	readonly #host: ModuleHost;
	readonly #program: HostProgram;
	readonly #disk: PackageInputs;
	readonly #imports: Packages;
	readonly #requires: Packages;
	/** Graph indices of the modules loaded so far, by URL. */
	readonly #loaded = new Map<string, number>();
	/** The installations that packages of the program stand for, by their real path. */
	readonly #bindings = new Map<EmbeddedPackage, string>();
	/** Installations found to be other ones, which stay so once their files are loaded. */
	readonly #separate = new Set<string>();
	/** Whether a path holds the source of the program's entry. */
	readonly #entries = new Map<string, boolean>();
	/** The project the executable lies in, see `#onDisk`. */
	#project: ProjectPlace | null | undefined;
	#held: ProgramModules | undefined;
	#home: boolean | undefined;

	constructor(host: ModuleHost) {
		this.#host = host;
		this.#program = host.program();
		this.#disk = {
			resolve: (file) => {
				const [kind, real] = host.probe(file);
				return { kind, real: real ?? null };
			},
			readManifest: (file) => {
				const [text, cause] = host.readManifest(file);
				if (cause !== undefined)
					throw new PackageResolutionError(`Invalid package config ${file}: ${cause}`);
				return text ?? null;
			},
		};
		const conditions = Array.from(this.#program.conditions);
		this.#imports = new Packages(conditions);
		this.#requires = new Packages(conditions, "require");
	}

	/**
	 * Loads and links the module `specifier` names for `importer` and what it requests
	 * that the graph, of `count` modules, lacks. Without an importer it is the URL of the
	 * file a worker starts with. Returns the module and those it adds.
	 */
	load(
		specifier: string,
		importer: string | undefined,
		type: string,
		count: number,
	): readonly [Known, ...ReadonlyArray<LoadedModule>] | LoadFailure {
		return reported(() => {
			// The runtime appended none of a load that failed on its side.
			for (const [url, index] of this.#loaded)
				if (index >= count) this.#loaded.delete(url);
			const fresh: Array<FreshModule> = [];
			const root = this.#locate(
				importer === undefined
					? this.#resolveEntry(specifier)
					: this.#resolveImport(specifier, this.#importer(importer)),
				type,
				count,
				fresh,
			);
			// Loading a module adds what it requests to the end of the list.
			for (const { url, path, analyzed, targets } of fresh) {
				if (analyzed === undefined) continue;
				const from = { path, url, embedded: false };
				for (const { specifier: written, phase } of analyzed.outline.imports) {
					const key = requestKey(written, phase === "defer");
					if (targets.has(key) || !analyzed.requestCells!.has(key)) continue;
					const data = /^\0data:([a-z]+):([^]*)$/u.exec(written);
					const located = this.#resolveImport(data?.[2] ?? written, from);
					targets.set(key, this.#locate(located, data?.[1] ?? "", count, fresh));
				}
			}
			const modules = this.#link(fresh);
			for (const { url, index } of fresh) this.#loaded.set(url, index);
			return [root, ...modules] as const;
		});
	}

	/**
	 * What `require` finds: the path that names it in `require.cache`, how it loads, and
	 * the path in the program when the program holds it. Of a built-in, only its name.
	 */
	resolveRequire(
		specifier: string,
		importer: string | undefined,
		paths: ReadonlyArray<string> | undefined,
	):
		| readonly [path: string, kind?: LoadedKind | "addon", embedded?: string]
		| LoadFailure {
		return reported(() => {
			const from = this.#importer(importer);
			if (namesBuiltin(specifier)) {
				this.#builtin(specifier, true);
				return [specifier];
			}
			const located = this.#resolveRequire(specifier, from, paths);
			if (located === undefined)
				throw new LoadError(
					"Error",
					"MODULE_NOT_FOUND",
					`Cannot find module '${specifier}'`,
				);
			if (located.kind === "builtin") return [located.name];
			const path =
				located.kind === "embedded" ? (located.file ?? located.path) : located.path;
			return located.kind === "embedded"
				? [path, undefined, located.path]
				: [path, this.#formatOf(path, true)];
		});
	}

	/** The URL `import.meta.resolve` returns. */
	resolveUrl(specifier: string, importer: string): string | LoadFailure {
		return reported(() => {
			const from = this.#importer(importer);
			if (namesBuiltin(specifier)) return canonicalHostSpecifier(specifier);
			const located = this.#resolveImport(specifier, from, true);
			if (located.kind === "builtin") return located.name;
			if (located.kind === "data") return located.url;
			return located.kind === "file"
				? fileUrl(located.path) + located.suffix
				: fileUrl(located.file ?? located.path);
		});
	}

	/** The code of a CommonJS file's wrapper, which its launcher returns. */
	compileCommonJS(text: string, path: string): Uint8Array | LoadFailure {
		return reported(() =>
			emitImage(
				analyzeLoaded(path.slice(1), text, this.#program, true),
				this.#program,
				"/",
			),
		);
	}

	/** The name of a file as the importer of what it requests. */
	fileUrl(path: string): string {
		return fileUrl(resolvePath(this.#host.directory(), path));
	}

	/**
	 * Who makes a request: a module loaded while the program runs by its URL, one it holds
	 * by its path, or code that belongs to no module, which resolves from the current
	 * directory.
	 */
	#importer(name: string | undefined): Importer {
		if (name === undefined) {
			const directory = this.#host.directory();
			return { path: directory, url: `${fileUrl(directory)}/`, embedded: false };
		}
		const { files } = this.#programModules();
		if (/^(?:file|data):/.test(name)) {
			const path = urlPath(name);
			// What `import.meta.url` of a module of the program says.
			if (path !== undefined && files.has(path)) {
				const place = this.#onDisk(path);
				return { path: place, url: fileUrl(place), embedded: false };
			}
			return { path: path ?? name, url: name, embedded: false };
		}
		return { path: name, url: fileUrl(name), embedded: files.has(name) };
	}

	/** The file a worker starts with, which Node finds as `require` does, by its path alone. */
	#resolveEntry(url: string): Located {
		const path = urlPath(url) ?? url;
		const located = this.#resolveRequire(path, this.#importer(undefined), undefined);
		if (located === undefined)
			throw new LoadError("Error", "MODULE_NOT_FOUND", `Cannot find module '${path}'`);
		return located;
	}

	#resolveImport(specifier: string, importer: Importer, missing = false): Located {
		if (namesBuiltin(specifier)) return this.#builtin(specifier, false);
		const relative = /^\.{0,2}\//.test(specifier);
		const url = parsedUrl(specifier, relative ? importer.url : undefined);
		if (url !== undefined) return this.#resolveUrl(url, importer, missing);
		if (importer.url.startsWith("data:"))
			throw new LoadError(
				"TypeError",
				"ERR_UNSUPPORTED_RESOLVE_REQUEST",
				`Failed to resolve module specifier "${specifier}" from "${importer.url}": Invalid relative URL or base scheme is not hierarchical.`,
			);
		if (relative || /^[a-z][a-z\d+.-]*:/i.test(specifier))
			throw new LoadError("TypeError", "ERR_INVALID_URL", "Invalid URL");
		const imported = ` imported from ${importer.path}`;
		const located = this.#resolvePackage(specifier, importer, "import", imported);
		if (located !== undefined) return located;
		if (specifier.startsWith("#") || this.#findsPackage(specifier, importer))
			throw new LoadError(
				"Error",
				"ERR_MODULE_NOT_FOUND",
				`Cannot find module '${specifier}'${imported}`,
			);
		const name = /^(?:@[^/]*\/)?[^/]*/.exec(specifier)![0];
		throw new LoadError(
			"Error",
			"ERR_MODULE_NOT_FOUND",
			`Cannot find package '${name}'${imported}`,
		);
	}

	#resolveUrl(url: URL, importer: Importer, missing: boolean): Located {
		if (url.protocol === "data:") return { kind: "data", url: url.href };
		if (url.protocol !== "file:")
			throw new LoadError(
				"Error",
				"ERR_UNSUPPORTED_ESM_URL_SCHEME",
				`Only URLs with a scheme in: file, data, and node are supported by the default ESM loader. Received protocol '${url.protocol}'`,
			);
		const imported = ` imported from ${importer.path}`;
		const requested = urlPath(url.href);
		if (requested === undefined)
			throw new LoadError(
				"TypeError",
				"ERR_INVALID_MODULE_SPECIFIER",
				`Invalid module "${url.pathname}" must not include encoded "/" or "\\" characters${imported}`,
			);
		const suffix = url.search + url.hash;
		const held = importer.embedded && this.#programModules().files.has(requested);
		if (held && suffix === "") return { kind: "embedded", path: requested };
		const path = importer.embedded ? this.#onDisk(requested) : requested;
		const [kind, real] = this.#host.probe(path);
		if (kind === "directory" || path.endsWith("/"))
			throw new LoadError(
				"Error",
				"ERR_UNSUPPORTED_DIR_IMPORT",
				`Directory import '${path}' is not supported resolving ES modules${imported}`,
			);
		if (kind === "file") return this.#instance(real!, suffix);
		// The program can give a module it holds no second instance.
		if (held) return { kind: "embedded", path: requested };
		if (missing) return { kind: "file", path, suffix };
		throw new LoadError(
			"Error",
			"ERR_MODULE_NOT_FOUND",
			`Cannot find module '${path}'${imported}`,
		);
	}

	/**
	 * What a package request or an `imports` entry leads to. A module the program holds looks
	 * among the program's packages first, then in those installed beside the executable and
	 * beside its own source. A file looks on the disk, and in the program for a package the
	 * disk lacks.
	 */
	#resolvePackage(
		specifier: string,
		importer: Importer,
		mode: "import" | "require",
		imported = "",
	): Resolved | undefined {
		const program = this.#programModules();
		const disk = mode === "import" ? this.#imports : this.#requires;
		const builtin = (packages: Packages, from: string, inputs: PackageInputs) => {
			const name = packages.importedBuiltin(from, specifier, inputs);
			return name === undefined ? undefined : this.#builtin(name, mode === "require");
		};
		const held = (from: string): Resolved | undefined => {
			const packages = mode === "import" ? program.imports : program.requires;
			const linked = builtin(packages, from, program.inputs);
			if (linked !== undefined) return linked;
			const path = packages.resolve(from, specifier, program.inputs);
			return path !== undefined && program.files.has(path)
				? { kind: "embedded", path }
				: undefined;
		};
		const installed = (from: string): Resolved | undefined => {
			const linked = builtin(disk, from, this.#disk);
			if (linked !== undefined) return linked;
			const path = disk.resolve(from, specifier, this.#disk);
			return path === undefined ? undefined : this.#instance(path, "");
		};
		try {
			if (!importer.embedded)
				return (
					installed(importer.path) ??
					(specifier.startsWith("#") || this.#findsPackage(specifier, importer)
						? undefined
						: held(this.#program.entry))
				);
			return (
				held(importer.path) ??
				(specifier.startsWith("#")
					? undefined
					: (held(this.#program.entry) ??
						installed(this.#program.executable) ??
						installed(this.#onDisk(importer.path))))
			);
		} catch (error) {
			if (!(error instanceof PackageResolutionError)) throw error;
			throw new LoadError(
				error.code === "ERR_INVALID_MODULE_SPECIFIER" ||
					error.code === "ERR_PACKAGE_IMPORT_NOT_DEFINED"
					? "TypeError"
					: "Error",
				error.code,
				error.message + imported,
			);
		}
	}

	#findsPackage(specifier: string, importer: Importer): boolean {
		const name = /^(?:@[^/]*\/)?[^/]*/.exec(specifier)![0];
		const places = importer.embedded
			? [this.#program.executable, this.#onDisk(importer.path)]
			: [importer.path];
		return places.some(
			(from) => this.#imports.packageRoot(from, name, this.#disk) !== undefined,
		);
	}

	#resolveRequire(
		specifier: string,
		importer: Importer,
		directories: ReadonlyArray<string> | undefined,
	): Resolved | undefined {
		const packages = this.#requires;
		const paths =
			directories &&
			Array.from(directories, (directory) =>
				resolvePath(this.#host.directory(), directory),
			);
		const path = /^\.{0,2}(?:\/|$)/.test(specifier);
		const file = (from: string) => {
			const found = packages.resolve(from, specifier, this.#disk);
			return found === undefined ? undefined : this.#instance(found, "");
		};
		if (path) {
			if (specifier === "") return undefined;
			if (importer.embedded && paths === undefined) {
				const program = this.#programModules();
				const held = program.requires.resolve(importer.path, specifier, program.inputs);
				if (held !== undefined && program.files.has(held))
					return { kind: "embedded", path: held };
			}
			const from = importer.embedded ? this.#onDisk(importer.path) : importer.path;
			for (const directory of paths ?? [directoryName(from)]) {
				const found = file(joinPath(directory, "noop.js"));
				if (found !== undefined) return found;
			}
			return undefined;
		}
		for (const from of paths?.map((directory) => joinPath(directory, "noop.js")) ?? [
			undefined,
		]) {
			const located = this.#resolvePackage(
				specifier,
				from === undefined
					? importer
					: { path: from, url: fileUrl(from), embedded: false },
				"require",
			);
			if (located !== undefined) return located;
		}
		if (specifier.startsWith("#")) return undefined;
		for (const directory of this.#host.globalPaths()) {
			const found = packages.resolveIn(directory, specifier, this.#disk);
			if (found !== undefined) return this.#instance(found, "");
		}
		return undefined;
	}

	/** The module a file on the disk is; see the identities above. */
	#instance(
		file: string,
		suffix: string,
	): Extract<Resolved, { kind: "file" | "embedded" }> {
		const loaded = { kind: "file", path: file, suffix } as const;
		if (suffix !== "") return loaded;
		const around = this.#imports.named(file, this.#disk);
		const source = this.#sourceOf(file);
		if (source !== undefined) {
			if (!isInstalled(file)) return { kind: "embedded", path: source, file };
			// Another version can have taken the place of the one that was built in.
			const { packages, imports, inputs } = this.#programModules();
			const [found] = around;
			const [held] = imports.named(source, inputs);
			if (found === undefined && held === undefined)
				return { kind: "embedded", path: source, file };
			if (found && held && samePackage(found.manifest, held.manifest)) {
				this.#bindings.set(
					packages.find(({ root }) => root === held.root)!,
					found.root,
				);
				return { kind: "embedded", path: source, file };
			}
		}
		for (const { root, manifest } of around) {
			const matches = this.#namesakes(manifest);
			if (matches.length === 0) continue;
			const [match] = matches;
			if (matches.length > 1 || this.#bind(match!, root) !== root) return loaded;
			const path = match!.root + file.slice(root.length);
			return this.#programModules().files.has(path)
				? { kind: "embedded", path, file }
				: loaded;
		}
		return loaded;
	}

	/**
	 * The module of the program whose source `file` is: the one that lies alike from the
	 * program's entry, whose source is there too. That is so where the program was built
	 * and wherever its project was copied, whatever a package.json there says.
	 */
	#sourceOf(file: string): string | undefined {
		const { files, entry } = this.#programModules();
		for (const copy of directoriesAbove(file)) {
			const inside = file.slice(copy.length);
			for (const built of directoriesAbove(entry.path))
				if (
					files.has(built + inside) &&
					this.#holdsEntry(copy + entry.path.slice(built.length))
				)
					return built + inside;
		}
		return undefined;
	}

	#holdsEntry(file: string): boolean {
		let holds = this.#entries.get(file);
		if (holds === undefined) {
			const text = this.#host.read(file);
			holds =
				text !== undefined &&
				sourceFingerprint(text) === this.#programModules().entry.source;
			this.#entries.set(file, holds);
		}
		return holds;
	}

	/**
	 * Where the file `path` that the program was built from lies on this disk: in the
	 * project around the executable if that is the program's, and otherwise where it lay.
	 */
	#onDisk(path: string): string {
		const project = this.#projectAround();
		return project && path.startsWith(`${project.built}/`)
			? project.copy + path.slice(project.built.length)
			: path;
	}

	/** The project whose package the executable and the source of the program's entry are in. */
	#projectAround(): ProjectPlace | null {
		if (this.#project !== undefined) return this.#project;
		const { executable } = this.#program;
		const { path } = this.#programModules().entry;
		// A directory above that package can hold both projects.
		const around = this.#imports.scope(executable, this.#disk)?.root;
		for (const copy of directoriesAbove(executable))
			if (around === undefined || `${copy}/`.startsWith(around))
				for (const built of directoriesAbove(path))
					if (this.#holdsEntry(copy + path.slice(built.length)))
						return (this.#project = { built, copy });
		return (this.#project = null);
	}

	/** The packages of the program with the name and version in `manifest`. */
	#namesakes(manifest: PackageManifest): ReadonlyArray<EmbeddedPackage> {
		return this.#programModules().packages.filter((candidate) =>
			samePackage(candidate.manifest, manifest),
		);
	}

	/**
	 * The installation that a package of the program stands for: its own one, else the
	 * outermost one that requests from `root` upwards could find and that `#standsFor`
	 * accepts, which is where a program and its plugins share their packages.
	 */
	#bind(held: EmbeddedPackage, root: string): string | undefined {
		const own = this.#ownInstallation(held);
		if (own !== undefined || this.#separate.has(root)) return own;
		const name = held.manifest.name as string;
		const candidates = [root];
		for (let at = root; at !== directoryName(at); at = directoryName(at)) {
			if (baseName(at) === "node_modules") continue;
			const outer = this.#installed(
				held,
				joinPath(directoryName(at), "node_modules", name),
			);
			if (outer !== undefined) candidates.unshift(outer);
		}
		for (const candidate of candidates) {
			const group = new Map([[held, candidate]]);
			if (this.#standsFor(held, candidate, group)) {
				for (const [member, installation] of group)
					this.#bindings.set(member, installation);
				return candidate;
			}
			this.#separate.add(candidate);
		}
		return undefined;
	}

	/**
	 * The installation of a package that is bound already, that the executable lies in, or
	 * that it finds at home.
	 */
	#ownInstallation(held: EmbeddedPackage): string | undefined {
		const known = this.#bindings.get(held);
		if (known !== undefined) return known;
		const found =
			(this.#atHome() ? this.#besideExecutable(held) : undefined) ??
			this.#aroundExecutable(held);
		if (found !== undefined) this.#bindings.set(held, found);
		return found;
	}

	/**
	 * Whether the executable lies among the packages its program was built from, in that
	 * checkout or a copy of it. In a project that installed it or got a copy, it finds the
	 * project's packages: one with the same name and version may import another `react`
	 * there, and an unpublished one may be another package altogether.
	 */
	#atHome(): boolean {
		return (this.#home ??= this.#findsHome());
	}

	#findsHome(): boolean {
		const { executable, entry } = this.#program;
		if (isInstalled(executable)) return false;
		if (this.#projectAround() !== null) return true;
		// Only its packages were copied along.
		if (this.#imports.scope(executable, this.#disk) === undefined) return true;
		const { imports, inputs } = this.#programModules();
		return imports.named(entry, inputs).some((held) => {
			if (this.#aroundExecutable(held) !== undefined) return true;
			// A workspace links its members, and the executable may lie outside its own.
			const member = this.#besideExecutable(held);
			return member !== undefined && !isInstalled(member);
		});
	}

	/** The package `held` that the executable lies in. A name alone doesn't tell it. */
	#aroundExecutable({ manifest }: Pick<EmbeddedPackage, "manifest">): string | undefined {
		return manifest.version === undefined
			? undefined
			: this.#imports
					.named(this.#program.executable, this.#disk)
					.find((around) => samePackage(manifest, around.manifest))?.root;
	}

	#besideExecutable(held: Pick<EmbeddedPackage, "manifest">): string | undefined {
		const found = this.#imports.packageRoot(
			this.#program.executable,
			held.manifest.name as string,
			this.#disk,
		);
		return found && this.#installed(held, found);
	}

	/** The real path of `directory` when it holds an installation of `held`. */
	#installed(
		held: Pick<EmbeddedPackage, "manifest">,
		directory: string,
	): string | undefined {
		const [kind, real] = this.#host.probe(directory);
		if (kind !== "directory") return undefined;
		const found = this.#imports.scope(joinPath(real!, "package.json"), this.#disk);
		return found?.root === real && samePackage(held.manifest, found!.manifest)
			? real
			: undefined;
	}

	/**
	 * Whether an installation in another place is the package `held`. It is when it has the
	 * same published contents, and every package that the modules of `held` import is the
	 * one the program holds, too: a module of the program always gets the program's
	 * `react`, also where the project beside this installation has another. `group` has the
	 * installations this assumes.
	 */
	#standsFor(
		held: EmbeddedPackage,
		root: string,
		group: Map<EmbeddedPackage, string>,
	): boolean {
		if (this.#separate.has(root)) return false;
		const manifest = joinPath(root, "package.json");
		const contents = publishedContents(
			this.#imports.scope(manifest, this.#disk)!.manifest,
		);
		if (contents === undefined || contents !== held.contents) return false;
		const { packages, imports, inputs } = this.#programModules();
		return held.requests.every((place) => {
			const requested = packages[place]!;
			const name = requested.manifest.name as string;
			const directory = this.#imports.packageRoot(manifest, name, this.#disk);
			if (directory === undefined) {
				// A loaded file gets the package that the program's entry finds.
				const found = imports.packageRoot(this.#program.entry, name, inputs);
				return found !== undefined && inputs.resolve(found).real === requested.root;
			}
			const installation = this.#installed(requested, directory);
			if (installation === undefined || this.#namesakes(requested.manifest).length > 1)
				return false;
			const bound = group.get(requested) ?? this.#ownInstallation(requested);
			if (bound !== undefined) return bound === installation;
			group.set(requested, installation);
			return this.#standsFor(requested, installation, group);
		});
	}

	#programModules(): ProgramModules {
		if (this.#held !== undefined) return this.#held;
		const { files, packages: rows, conditions } = this.#program;
		const held = new Set<string>();
		const directories = new Set<string>();
		for (let at = 0; at < files.length; at++) {
			held.add(files[at]!);
			for (
				let directory = directoryName(files[at]!);
				!directories.has(directory);
				directory = directoryName(directory)
			)
				directories.add(directory);
		}
		const packages: Array<EmbeddedPackage> = [];
		const manifests = new Map<string, string>();
		const end = rows.length - 3;
		for (let at = 0; at < end; at += 3) {
			const root = directoryName(rows[at]!);
			const link = rows[at + 2];
			const described = JSON.parse(rows[at + 1]!) as ProgramPackage;
			manifests.set(rows[at]!, JSON.stringify(described.manifest));
			packages.push({
				...described,
				root,
				link: link === undefined ? undefined : directoryName(link),
			});
		}
		const links = packages.filter(({ link }) => link !== undefined);
		const inputs: PackageInputs = {
			resolve(file) {
				const target = links.find(
					({ link }) => file === link || file.startsWith(`${link}/`),
				);
				const real = target ? target.root + file.slice(target.link!.length) : file;
				const kind =
					held.has(real) || manifests.has(real)
						? "file"
						: directories.has(real)
							? "directory"
							: "missing";
				return { kind, real: kind === "missing" ? null : real };
			},
			readManifest(file) {
				const { real } = this.resolve(file);
				return real === null ? null : (manifests.get(real) ?? null);
			},
		};
		return (this.#held = {
			files: held,
			packages,
			entry: { path: rows[end]!, source: rows[end + 1]! },
			inputs,
			imports: new Packages([...conditions]),
			requires: new Packages([...conditions], "require"),
		});
	}

	#builtin(specifier: string, required: boolean): Extract<Resolved, { kind: "builtin" }> {
		const missing = required ? "MODULE_NOT_FOUND" : "ERR_MODULE_NOT_FOUND";
		// The file that replaces a built-in was already missing in the build.
		if (specifier.startsWith(ALIAS_REQUEST_PREFIX))
			throw new LoadError(
				"Error",
				missing,
				`Cannot find module '${specifier.slice(ALIAS_REQUEST_PREFIX.length)}'`,
			);
		const name = canonicalHostSpecifier(specifier);
		const module = this.#host.builtin(name);
		if (module !== undefined) return { kind: "builtin", module, name };
		if (!isBuiltinModule(name))
			throw new LoadError(
				"Error",
				"ERR_UNKNOWN_BUILTIN_MODULE",
				`No such built-in module: ${specifier}`,
			);
		throw new LoadError(
			"Error",
			missing,
			`Cannot find module '${specifier}': the program does not contain it. Import ${name} in the program so that modules it loads at run time can use it.`,
		);
	}

	#locate(
		located: Located,
		type: string,
		count: number,
		fresh: Array<FreshModule>,
	): Known {
		if (located.kind === "builtin") return located.module;
		if (located.kind === "embedded") return this.#host.embedded(located.path)!;
		const data = located.kind === "data" ? dataModule(located.url) : undefined;
		const path = located.kind === "data" ? located.url : located.path;
		const url = located.kind === "data" ? path : fileUrl(path) + located.suffix;
		const kind = data?.kind ?? this.#formatOf(path, false);
		if (kind === "json" && type !== "json")
			throw new LoadError(
				"TypeError",
				"ERR_IMPORT_ATTRIBUTE_MISSING",
				`Module "${url}" needs an import attribute of "type: json"`,
			);
		if (kind !== "json" && type !== "")
			throw new LoadError(
				"TypeError",
				"ERR_IMPORT_ATTRIBUTE_TYPE_INCOMPATIBLE",
				`Module "${url}" is not of type "${type}"`,
			);
		const known =
			this.#loaded.get(url) ?? fresh.find((module) => module.url === url)?.index;
		if (known !== undefined) return known;
		const analyzed =
			kind === "module"
				? analyzeLoaded(
						data === undefined ? path.slice(1) : url,
						data?.text ?? this.#read(path),
						this.#program,
						false,
					)
				: undefined;
		const index = count + fresh.length;
		const names =
			kind === "commonjs"
				? ["default", "module.exports", ...this.#commonJSExports(path)]
				: ["default"];
		fresh.push({
			url,
			path,
			index,
			kind,
			analyzed,
			exports:
				analyzed?.outline.exports ??
				names.map((name, slot) => ({
					name,
					interface: { kind: "state", symbol: url, slot, local: name },
				})),
			targets: new Map(),
			text:
				kind === "json" && (located.kind === "data" || located.suffix !== "")
					? (data?.text ?? this.#read(path))
					: undefined,
		});
		return index;
	}

	#read(path: string): string {
		const text = this.#host.read(path);
		if (text !== undefined) return text;
		throw new LoadError("Error", "ERR_MODULE_NOT_FOUND", `Cannot read module '${path}'`);
	}

	#formatOf(path: string, required: false): LoadedKind;
	#formatOf(path: string, required: boolean): LoadedKind | "addon";
	#formatOf(path: string, required: boolean): LoadedKind | "addon" {
		const extension = /[^/](\.[^./]*)$/.exec(path)?.[1] ?? "";
		if (extension === ".json") return "json";
		if (extension === ".node") {
			if (required) return "addon";
			throw new LoadError(
				"Error",
				"ERR_DLOPEN_FAILED",
				`Cannot load the native addon '${path}': a compiled program has no Node-API. Call native code through maligator:ffi instead.`,
			);
		}
		if (!required && !importsSource(path))
			throw new LoadError(
				"TypeError",
				"ERR_UNKNOWN_FILE_EXTENSION",
				`Unknown file extension "${extension}" for ${path}`,
			);
		const type = this.#imports.scope(path, this.#disk)?.manifest.type;
		return loadsCommonJS(path, type, () => {
			const text = this.#read(path);
			return detectsModuleSyntax(
				text,
				isTypeScript(path) ? () => stripCompactTypes(text, path) : undefined,
			);
		})
			? "commonjs"
			: "module";
	}

	/** The names Node gives an ES module's import of a CommonJS file. */
	#commonJSExports(path: string): Array<string> {
		const names = new Set<string>();
		const files = [path];
		for (const file of files) {
			const { exports, reexports } = detectCommonJSExports(file, () => {
				const text = this.#read(file);
				return isTypeScript(file) ? stripCompactTypes(text, file) : text;
			});
			for (const name of exports) if (isCommonJSNamedExport(name)) names.add(name);
			for (const specifier of reexports) {
				if (namesBuiltin(specifier)) continue;
				let target;
				try {
					target = this.#requires.resolve(file, specifier, this.#disk);
				} catch (error) {
					// Its `require` reports this when it runs.
					if (!(error instanceof PackageResolutionError)) throw error;
				}
				if (target !== undefined && forwardsNames(target) && !files.includes(target))
					files.push(target);
			}
		}
		return [...names].sort();
	}

	#link(fresh: ReadonlyArray<FreshModule>): Array<LoadedModule> {
		const known = new Map<string, Known>();
		const idOf = (module: Known) => {
			const loaded =
				typeof module === "number" ? fresh[module - fresh[0]!.index] : undefined;
			const id = loaded?.url ?? `\0${typeof module}:${module}`;
			known.set(id, module);
			return id;
		};
		const exported = new Map<string, ModuleOutline["exports"]>();
		const storage = new Map<string, readonly [Known, string]>();
		const byUrl = new Map<string, FreshModule>();
		// An export's description names its place among the exports its module defines itself.
		const places = new Map<unknown, readonly [index: number, place: number]>();
		for (const added of fresh) {
			byUrl.set(idOf(added.index), added);
			exported.set(added.url, added.exports);
			let place = 0;
			for (const { interface: entry } of added.exports)
				if (entry.kind === "state" || entry.kind === "function")
					places.set(entry, [added.index, place++]);
		}
		const scope: ExportScope = {
			resolve: (id, specifier) => {
				if (specifier.startsWith(STORAGE)) return specifier;
				const target = byUrl.get(id)?.targets;
				const module = target?.get(specifier) ?? target?.get(requestKey(specifier, true));
				return module === undefined ? undefined : idOf(module);
			},
			exportsOf: (id) => {
				const entries = exported.get(id);
				const module = known.get(id);
				if (entries !== undefined || module === undefined) return entries;
				const held = this.#host.exports(module);
				const list: Array<ModuleOutline["exports"][number]> = [];
				for (let at = 0; at < held.length; at += 2) {
					const name = held[at] as string;
					const cell = String(held[at + 1]);
					const specifier = STORAGE + cell;
					list.push({ name, interface: { kind: "reexport", specifier, name: cell } });
					if (storage.has(cell)) continue;
					storage.set(cell, [module, name]);
					// A module of its own, since a list of exports can't grow once something looked in it.
					exported.set(specifier, [
						{
							name: cell,
							interface: { kind: "state", symbol: STORAGE, slot: 0, local: cell },
						},
					]);
				}
				exported.set(id, list);
				return list;
			},
		};
		for (const { analyzed, url } of fresh) {
			if (analyzed === undefined) continue;
			const [error] = moduleLinkDiagnostics(scope, { ...analyzed.outline, id: url });
			if (error !== undefined) throw new CompileError([{ ...error, file: url }]);
		}
		return fresh.map(({ url, path, kind, analyzed, targets, text }) => {
			const cells: Array<Known | boolean> = [];
			const requests: Array<number> = [];
			for (const [key, slot] of analyzed?.requestCells ?? []) {
				const target = targets.get(key)!;
				const deferred = key.startsWith(requestKey("", true));
				cells.push(slot, target, deferred);
				// A native built-in has nothing to evaluate.
				if (typeof target === "number") requests.push(deferred ? ~target : target);
			}
			const exports: Array<string | Known | boolean> = [];
			for (const name of exportedNames(scope, url)) {
				const found = resolveExport(scope, url, name);
				if (found === undefined || found === "ambiguous") continue;
				const entry = found.interface;
				const place = places.get(entry);
				if (entry.kind === "namespace")
					exports.push(
						name,
						"namespace",
						known.get(found.module)!,
						entry.deferred === true,
					);
				else if (place !== undefined) exports.push(name, "own", place[0], place[1]);
				else exports.push(name, "copy", ...storage.get(found.name)!);
			}
			const sourceRoot = path === url ? "" : "file:///";
			const image = analyzed && emitImage(analyzed, this.#program, sourceRoot);
			return [url, path, kind, image, requests, cells, exports, text] as const;
		});
	}
}

/** Runs an operation, reporting what the program should catch as a value the runtime reads. */
function reported<T>(operation: () => T): T | LoadFailure {
	try {
		return operation();
	} catch (error) {
		if (error instanceof LoadError)
			return ["error", error.constructorName, error.code, error.message];
		if (error instanceof PackageResolutionError)
			return ["error", "Error", error.code, error.message];
		if (!(error instanceof CompileError)) throw error;
		// The specification reports an early error whatever else the compiler cannot compile.
		const cause =
			error.diagnostics.find(({ earlyError }) => earlyError?.name === "SyntaxError") ??
			error.diagnostics[0]!;
		const file = /^(?:file|data):/.test(cause.file) ? cause.file : `/${cause.file}`;
		return [
			"error",
			"SyntaxError",
			"",
			`${cause.message} (${file}:${cause.line}:${cause.column})`,
		];
	}
}

function namesBuiltin(specifier: string): boolean {
	return /^(?:node|maligator):/.test(specifier) || isBuiltinModule(specifier);
}

function parsedUrl(specifier: string, base: string | undefined): URL | undefined {
	try {
		return new URL(specifier, base);
	} catch {
		return undefined;
	}
}

/** Each directory `file` lies in, the nearest first, without a slash at the end. */
function directoriesAbove(file: string): ReadonlyArray<string> {
	const names = file.split("/");
	return names
		.slice(1)
		.map((_, count) => names.slice(0, names.length - 1 - count).join("/"));
}

function isInstalled(file: string): boolean {
	return file.includes("/node_modules/");
}

function samePackage(left: PackageManifest, right: PackageManifest): boolean {
	return (
		left.name !== undefined && left.name === right.name && left.version === right.version
	);
}

/** The module a `data:` URL holds. Its query and fragment only make it another one. */
function dataModule(url: string): { kind: "module" | "json"; text: string } {
	const match = /^data:([^/,;?#]+\/[^,;?#]+)([^,?#]*),([^?#]*)/.exec(url);
	if (match === null) throw new LoadError("TypeError", "ERR_INVALID_URL", "Invalid URL");
	const [, type, parameters, body] = match;
	const kind = { "text/javascript": "module", "application/json": "json" } as const;
	const mime = type!.toLowerCase();
	if (!Object.hasOwn(kind, mime))
		throw new LoadError(
			"RangeError",
			"ERR_UNKNOWN_MODULE_FORMAT",
			`Unknown module format: ${mime} for URL ${url}`,
		);
	let text;
	try {
		text = decodeURIComponent(body!);
		if (/;base64$/.test(parameters!))
			// Percent escapes make a string of bytes the UTF-8 it is.
			text = decodeURIComponent(
				atob(text).replace(
					/[^]/g,
					(byte) => `%${byte.charCodeAt(0).toString(16).padStart(2, "0")}`,
				),
			);
	} catch {
		throw new LoadError("TypeError", "ERR_INVALID_URL", "Invalid URL");
	}
	return { kind: kind[mime as keyof typeof kind], text };
}

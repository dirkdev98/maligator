import { hash } from "node:crypto";
import { lstatSync, readFileSync, readlinkSync, statSync } from "node:fs";
import type { Stats } from "node:fs";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isParseError } from "meriyah";
import type { ESTree } from "meriyah";
import { DEFAULT_EXPORT_CONDITIONS } from "../../build-config-values.ts";
import type { ResolvedBuildConfig } from "../../build-config.ts";
import type { PlatformData, PlatformModule } from "../../platform/catalog.ts";
import { PLATFORM_MODULES, lookupPlatformModule } from "../../platform/catalog.ts";
import type { Execution } from "../../platform/execution.ts";
import { executionData } from "../../platform/execution.ts";
import { EMBED_INSTALLER } from "../shared/embedded-asset.ts";
import {
	GET_BUILTIN_MODULE,
	literalBuiltinModuleCall,
	staticMemberKey,
} from "./builtin-module-loads.ts";
import { commonJsRequireCalls } from "./commonjs-require.ts";
import { stripCompactTypes } from "./compact-type-strip.ts";
import { moduleCreateRequireDeclarators } from "./create-require.ts";
import {
	EmbedDeclarationError,
	canonicalEmbedDeclaration,
	declaresProducers,
	embedModuleDeclaration,
	producerMode,
	embedModuleId,
	isEmbedModule,
	isEmbedRequest,
	parseEmbedRequest,
	transformEmbedDeclarations,
} from "./embed-declarations.ts";
import type { EmbedRequest } from "./embed-declarations.ts";
import { traverseEstree } from "./estree-traversal.ts";
import type { HostModuleSpec } from "./host-modules.ts";
import {
	canonicalNodeBuiltinId,
	canonicalNodeHostModuleId,
	isNodeSpecifier,
	LITERAL_ONLY_SOURCE_HOST_MODULES,
	lookupHostModule,
	SOURCE_HOST_MODULES,
	supportedHostModuleIds,
	unsupportedHostApi,
} from "./host-modules.ts";
import { isImportMeta, isImportMetaResolveCall } from "./import-meta.ts";
import { staticModuleClosure } from "./module-closure.ts";
import { dynamicImportType, moduleImportType } from "./module-import-type.ts";
import type { ModuleImportType } from "./module-import-type.ts";
import { parseModule, parseScript } from "./parser.ts";
import type { SemanticFile } from "./semantic-analysis.ts";
import { markServedAssets } from "./served-assets.ts";
import { SyntaxDiagnostic } from "./syntax-diagnostic.ts";
import { discoverWorkerEntries } from "./worker-entries.ts";
import type { WorkerEntryDeclaration } from "./worker-entries.ts";

/** TypeScript source extensions stripped to JS before parsing. */
const TS_EXTENSIONS = new Set([".ts", ".mts", ".cts"]);

/**
 * The loader/graph phase: the bundler front-end that sits *above* semantic
 * analysis and Core lowering. Starting from an entrypoint it resolves the module
 * graph (goal detection -> specifier extraction -> resolution), recursing into
 * every dependency, and computes a deterministic evaluation order with cycles
 * identified.
 *
 * This phase only builds the graph; it does
 * not lower imports/exports to Core (that is a later milestone). A program with
 * no imports is simply a single-node graph, so the existing single-file path is
 * unchanged.
 */

export type ModuleGoal = "script" | "module" | "cjs";

export type ModuleDependencyKind =
	// `import ... from "x"`
	| "import"
	// `import defer * as ns from "x"`
	| "deferred-import"
	// `export ... from "x"` / `export * from "x"`
	| "export"
	// `import("x")`
	| "dynamic"
	| "worker"
	// `require("x")` in a CommonJS module
	| "require";

export interface ModuleDependency {
	/** The raw specifier as written, or null for a computed `import(expr)`. */
	specifier: string | null;
	kind: ModuleDependencyKind;
	specifierLocation?: ESTree.SourceLocation;
	/**
	 * Set when the import reads its target as data. Module identity includes the type,
	 * so a file imported as text and as JavaScript yields two modules.
	 */
	importType?: ModuleImportType;
	/**
	 * Absolute path the specifier resolved to, or null when it could not be
	 * resolved (a computed dependency or a dynamic import whose literal target
	 * cannot be found). Unresolved static imports/exports and literal `require()`
	 * calls throw during graph construction rather than landing here.
	 */
	resolvedPath: string | null;
	/**
	 * A missing literal CommonJS require whose synchronous resolution error is
	 * caught by a surrounding try/catch in the same execution context.
	 */
	catchableMissing?: true;
}

/** What a literal `import.meta.resolve(specifier)` answers: a file, or any other URL. */
export type ImportMetaResolution =
	| { specifier: string; path: string; suffix?: string }
	| { specifier: string; url: string }
	| { specifier: string; missing: true };

interface ImportMetaScope {
	manifest: string;
	/** Wildcard keys in Node pattern precedence order. Exact keys live in the lookup table. */
	rules: Array<[key: string, target: string | null]>;
}

export interface ModuleRecord {
	sourcePath?: string;
	/**
	 * Absolute, resolved path — or, for a host virtual module, its canonical
	 * specifier (e.g. `"node:path"`).
	 */
	path: string;
	goal: ModuleGoal;
	source: string;
	parsed: Pick<SemanticFile, "type" | "strict" | "ast"> & {
		hasTopLevelAwait?: true;
	};
	dependencies: Array<ModuleDependency>;
	/** The module's build-time import.meta.resolve results, including literal package misses. */
	importMetaResolutions?: ReadonlyArray<ImportMetaResolution>;
	importMetaScope?: ImportMetaScope;
	/**
	 * Set for a `node:*` host built-in resolved from the static catalog
	 * (host-modules.ts) rather than read from disk. Carries the planned export
	 * surface the linker will bind once host exports land; until then the record
	 * has no user source (empty parse) and is skipped by semantic analysis.
	 */
	host?: HostModuleSpec;
	/** In-memory source supplied by the embedding toolchain (for example maligator:test). */
	virtual?: true;
	/** Catalog source parsed without caller substitutions to its source or imports. */
	canonicalPlatformSource?: string;
	/**
	 * A data module synthesized from `sourcePath`'s bytes. Its `source` is the generated
	 * module, so build inputs digest the file itself rather than `source`.
	 */
	importType?: ModuleImportType;
	platform?: PlatformModule;
	/**
	 * Owned and already evaluated by an earlier image of a relocatable program. The
	 * record has no source; its interface lets the linker bind imports that the
	 * loader resolves against that image's published exports.
	 */
	external?: ExternalModuleInterface;
	/**
	 * Why the module could not be loaded. Only a module the entry reaches through
	 * `import()` keeps one: importing it rejects with this error at run time, while a
	 * static import of it fails the build.
	 */
	loadError?: SyntaxDiagnostic;
}

/** The linkable surface an earlier image publishes for one of its modules. */
export interface ExternalModuleInterface {
	goal: "module" | "cjs";
	/**
	 * ESM: every resolvable export name, `export *` included. CommonJS: the
	 * statically detected `module.exports` names.
	 */
	exports: ReadonlyArray<string>;
}

export type ModuleResolutionInput = readonly [key: string, observation: string];

export interface ModuleGraph {
	/** Source builtin records available to lazy loaders, outside eager evaluation edges. */
	sourceBuiltinProviders?: ReadonlyArray<string>;
	/** Providers this image registers for runtime lookups by other images. */
	sourceBuiltinProviderRoots?: ReadonlyArray<string>;
	linkSourceBuiltinExports?: boolean;
	/** Filesystem decisions that can change resolution without editing a consumed file. */
	resolutionInputs: ReadonlyArray<ModuleResolutionInput>;
	workerEntries?: Array<WorkerEntryDeclaration>;
	dynamicImportCandidates?: ReadonlyArray<string>;
	execution?: Execution;
	/** Absolute path of the entrypoint. */
	entry: string;
	/**
	 * Whether `node:*` modules and Node's globals resolve. Every program may reach
	 * them; a program links only what it uses.
	 */
	modules: Map<string, ModuleRecord>;
	/**
	 * Post-order over the static-import edges: dependencies precede dependents,
	 * so the entry is last. This is the module evaluation order. Dynamic
	 * `import()` edges do not participate in ordering.
	 */
	evaluationOrder: Array<string>;
	/**
	 * Strongly-connected components over the static-import edges that form a
	 * cycle (more than one member, or a self-import). These are where live
	 * bindings + TDZ need care once import lowering lands.
	 */
	cycles: Array<Array<string>>;
}

interface SourceBuiltinUsage {
	loadsByName: boolean;
	literals: ReadonlyArray<string>;
}

interface ModuleSyntaxFacts {
	dependencies: Array<ExtractedDependency>;
	sourceBuiltinUsage?: SourceBuiltinUsage;
}

type ParsedModuleSyntax = ModuleSyntaxFacts & { parsed: ModuleRecord["parsed"] };

interface CachedModuleParse extends ParsedModuleSyntax {
	source: string;
	goal: ModuleGoal;
}

/** What a graph walk needs from a parse, kept across processes by the parsed source. */
export interface PersistedModuleParse extends ModuleSyntaxFacts {
	sourceDigest: string;
	type: ModuleRecord["parsed"]["type"];
	strict: boolean;
	hasTopLevelAwait?: true;
}

/**
 * A memoized load kept across processes. Its source is read again and must match
 * `sourceDigest`; the AST is parsed only if a consumer reads it.
 */
export interface PersistedModuleLoad {
	sourceDigest: string;
	sourcePath?: string;
	type: ModuleRecord["parsed"]["type"];
	strict: boolean;
	hasTopLevelAwait?: true;
	dependencies: Array<ModuleDependency>;
	sourceBuiltinUsage?: SourceBuiltinUsage;
	importMetaResolutions?: Array<ImportMetaResolution>;
	importMetaScope?: ImportMetaScope;
	observations: Array<[string, string]>;
}

/** A module's analysed load and every filesystem observation its resolution made. */
interface MemoizedModuleLoad {
	source: string;
	/** Undefined for a supplied source, which is compared by value instead. */
	sourceIdentity: string | undefined;
	sourcePath: string | undefined;
	parsed: ModuleRecord["parsed"];
	dependencies: ReadonlyArray<ModuleDependency>;
	sourceBuiltinUsage?: SourceBuiltinUsage;
	importMetaResolutions: ReadonlyArray<ImportMetaResolution>;
	importMetaScope?: ImportMetaScope;
	observations: ReadonlyArray<readonly [string, string]>;
}

/**
 * Retained, single-revision parse cache keyed by stable module path and goal. With
 * persisted parses, a module whose parsed source is unchanged skips parsing; its
 * AST is parsed only if a consumer such as semantic analysis reads it. A retained
 * cache also memoizes each module's resolved load, so a later walk only checks the
 * files that load read.
 */
export class ModuleParseCache {
	readonly #records = new Map<string, CachedModuleParse>();
	readonly #loads = new Map<string, MemoizedModuleLoad>();
	/** Parsed package.json contents by path, valid while the file keeps its identity. */
	readonly packageJsons = new Map<string, { identity: string; parsed: unknown }>();
	#persisted: Map<string, PersistedModuleParse> | undefined;
	#persistedLoads: Map<string, PersistedModuleLoad> | undefined;
	#persistedChanged = false;
	#hits = 0;
	#misses = 0;

	usePersisted(
		parses: Record<string, PersistedModuleParse>,
		loads: Record<string, PersistedModuleLoad>,
	): void {
		this.#persisted = new Map(Object.entries(parses));
		this.#persistedLoads = new Map(Object.entries(loads));
	}

	/** The persisted parses and loads when this cache learned new ones, else undefined. */
	takePersistedChanges():
		| {
				parses: Record<string, PersistedModuleParse>;
				loads: Record<string, PersistedModuleLoad>;
		  }
		| undefined {
		if (!this.#persistedChanged || this.#persisted === undefined) return undefined;
		this.#persistedChanged = false;
		return {
			parses: Object.fromEntries(this.#persisted),
			loads: Object.fromEntries(this.#persistedLoads ?? []),
		};
	}

	persistedLoad(key: string): PersistedModuleLoad | undefined {
		return this.#persistedLoads?.get(key);
	}

	persistLoad(key: string, load: PersistedModuleLoad): void {
		if (this.#persistedLoads === undefined) return;
		this.#persistedLoads.set(key, load);
		this.#persistedChanged = true;
	}

	invalidate(file?: string): void {
		if (file === undefined) {
			this.#records.clear();
			this.#loads.clear();
			return;
		}
		const resolved = path.resolve(file);
		for (const goal of ["script", "module", "cjs"] as const) {
			for (const strict of [false, true]) {
				this.#records.delete(`${goal}\0${strict}\0${resolved}`);
			}
		}
	}

	statistics(): { hits: number; misses: number } {
		return { hits: this.#hits, misses: this.#misses };
	}

	memoizedLoad(key: string): MemoizedModuleLoad | undefined {
		return this.#loads.get(key);
	}

	/** A reused load also reuses its parse. */
	countReusedLoad(): void {
		this.#hits++;
	}

	memoizeLoad(key: string, load: MemoizedModuleLoad): void {
		this.#loads.set(key, load);
	}

	parse(
		file: string,
		source: string,
		goal: ModuleGoal,
		compute: () => ParsedModuleSyntax,
		strict = true,
	): ParsedModuleSyntax {
		const key = `${goal}\0${strict}\0${file}`;
		const cached = this.#records.get(key);
		if (cached !== undefined && cached.source === source) {
			this.#hits++;
			return cached;
		}

		const persistedParses = this.#persisted;
		const sourceDigest =
			persistedParses === undefined ? undefined : hash("sha256", source, "hex");
		const persisted = persistedParses?.get(key);
		if (persisted !== undefined && persisted.sourceDigest === sourceDigest) {
			this.#hits++;
			let ast: ESTree.Program | undefined;
			const record: CachedModuleParse = {
				source,
				goal,
				parsed: {
					type: persisted.type,
					strict: persisted.strict,
					hasTopLevelAwait: persisted.hasTopLevelAwait,
					get ast() {
						return (ast ??= compute().parsed.ast);
					},
				},
				dependencies: persisted.dependencies,
				sourceBuiltinUsage: persisted.sourceBuiltinUsage,
			};
			this.#records.set(key, record);
			return record;
		}

		this.#misses++;
		const result = compute();
		this.#records.set(key, {
			source,
			goal,
			...result,
		});
		if (persistedParses !== undefined && sourceDigest !== undefined) {
			persistedParses.set(key, {
				sourceDigest,
				type: result.parsed.type,
				strict: result.parsed.strict,
				hasTopLevelAwait: result.parsed.hasTopLevelAwait,
				dependencies: result.dependencies,
				sourceBuiltinUsage: result.sourceBuiltinUsage,
			});
			this.#persistedChanged = true;
		}
		return result;
	}
}

export interface BuildModuleGraphOptions {
	/**
	 * Blank TypeScript syntax in place. Required when any `.ts`, `.mts`, or
	 * `.cts` module is loaded; JavaScript-only graphs do not need a callback.
	 * The callback receives the physical source path for catalog-backed modules.
	 */
	stripTypes?: (source: string, filePath: string) => string;

	/** Force the entrypoint's goal, bypassing extension-based detection. */
	entryGoal?: ModuleGoal;
	/** Initial script strictness; source directives still take effect. Modules are always strict. */
	entryStrict?: boolean;

	/**
	 * Use this source for the entrypoint instead of reading it from disk. The
	 * entrypoint's path is still used for resolving its (on-disk) dependencies.
	 * Sibling imports still resolve from the entrypoint's real directory.
	 */
	entrySource?: string;

	/**
	 * Force the goal of *every* module in the graph, bypassing all detection.
	 * Used when the caller knows the whole graph is one goal (e.g. test262 module
	 * tests, where `.js` fixtures are modules despite the extension).
	 */
	goalOverride?: ModuleGoal;

	/**
	 * Force non-entry dependencies to this goal while preserving the entry goal.
	 * Used by Test262 dynamic-import script tests: the test body is a Script, but
	 * sibling `*_FIXTURE.js` dynamic-import targets are Module Records.
	 */
	dependencyGoalOverride?: ModuleGoal;

	/**
	 * Modules the embedding host permits computed import() calls to resolve to.
	 * AOT builds cannot discover these targets from the expression itself, so the
	 * host supplies the finite candidate set that is bundled but not eagerly run.
	 */
	dynamicImportCandidates?: ReadonlyArray<string>;
	/** Installation directory containing the toolchain's matching platform sources. */
	platformSourceRoot?: string;
	/** Lazy source built-ins registered by an earlier image. */
	externalSourceBuiltinProviders?: ReadonlySet<string>;
	/** Earlier image interfaces include eagerly evaluated source built-ins. */
	linkSourceBuiltinExports?: boolean;
	/** Lazy source built-ins owned by this image even if its own entry never loads them. */
	sourceBuiltinProviderRoots?: ReadonlyArray<string>;

	/**
	 * CommonJS modules that join the graph without the entry evaluating them. They
	 * run when first required, possibly from a later image, exactly as they would
	 * in a graph that reaches them only through `require`.
	 */
	requiredRoots?: ReadonlyArray<string>;

	/**
	 * The resolved build config: its aliases, export conditions and C library modules.
	 * Defaults to the product defaults.
	 */
	buildConfig?: ResolvedBuildConfig;
	/** Logical paths for asset names when building a relocatable distribution. */
	embedLogicalPath?: (specifier: string, resolvedPath: string) => string;
	/** Immutable application context shared by all compilation fragments. */
	execution?: Execution;

	/**
	 * Toolchain-owned modules that resolve without a package or filesystem entry.
	 * Their public specifier is also their stable graph identity. This is an
	 * embedding seam, not a user alias mechanism.
	 */
	virtualModules?: ReadonlyMap<
		string,
		{ source: string; goal?: Exclude<ModuleGoal, "cjs">; platform?: boolean }
	>;

	/**
	 * Transform a module's parse input without changing its source identity.
	 * Toolchain features use this to inject protocol-only evaluation boundaries
	 * while caches and file watchers fingerprint the original source contents.
	 */
	transformSource?: {
		/** The only modules the transform changes; every other module stays reusable. */
		files: ReadonlySet<string>;
		transform(source: string, filePath: string): string;
	};

	/** In-process parse reuse for retained compiler/test sessions. */
	parseCache?: ModuleParseCache;

	/**
	 * Modules owned by earlier images, keyed by graph identity. The walk stops at
	 * them: their records carry only an interface, and the compiled image imports
	 * their bindings through the loader instead of compiling them again.
	 */
	externalModules?: ReadonlyMap<string, ExternalModuleInterface>;
}

/**
 * The active `exports` conditions for a dependency edge: the build's conditions,
 * `import` or `require` for the edge, and `default`. The package's key order picks
 * among them, so the set has no order.
 */
function exportConditions(
	configured: ReadonlyArray<string>,
	mode: "import" | "require",
): ReadonlySet<string> {
	return new Set([...configured, mode, "default"]);
}

interface ResolveContext {
	/** Resolve-only exports and imports name URLs even when the file is absent. */
	importMeta?: boolean;
	conditions: ReadonlySet<string>;
	/** The build's own conditions, without the edge's `import`/`require` and `default`. */
	configuredConditions: ReadonlyArray<string>;
	/** Host modules of the build's C libraries, keyed by specifier. */
	ffiModules: ReadonlyMap<string, HostModuleSpec>;
	// Metadata and derived goals share one graph's lifetime, including cached misses.
	packageJsonCache: Map<string, PackageJson | null>;
	packageTypeCache: Map<string, PackageType | undefined>;
	observed: Map<string, string>;
	/**
	 * The observations of the module whose load is being memoized, once each: its
	 * resolutions share the links and directories above their packages.
	 */
	recording: Map<string, string> | undefined;
	retainedPackageJsons: Map<string, { identity: string; parsed: unknown }> | undefined;
}

const platformCatalogs = new Map<
	string,
	{ owned: ReadonlySet<string>; sources: ReadonlyMap<string, string> }
>();

/**
 * The platform files below a source root: those that may import internal modules,
 * and the catalog identity of each source module a path import reaches.
 */
function platformCatalogFiles(sourceRoot: string): {
	owned: ReadonlySet<string>;
	sources: ReadonlyMap<string, string>;
} {
	let files = platformCatalogs.get(sourceRoot);
	if (files === undefined) {
		const owned = new Set<string>();
		const sources = new Map<string, string>();
		for (const platformModule of PLATFORM_MODULES) {
			if (platformModule.kind === "source") {
				const file = path.resolve(sourceRoot, platformModule.sourceFile);
				owned.add(file);
				if (platformModule.id !== "maligator:test" && !sources.has(file))
					sources.set(file, platformModule.id);
			}
			for (const entry of platformModule.exports) {
				const workerSource = (entry.contract as { workerSource?: string }).workerSource;
				if (workerSource !== undefined) owned.add(path.resolve(sourceRoot, workerSource));
			}
		}
		for (const [id, sourceFile] of SOURCE_HOST_MODULES) {
			sources.set(path.resolve(sourceRoot, sourceFile), id);
		}
		files = { owned, sources };
		platformCatalogs.set(sourceRoot, files);
	}
	return files;
}

/** Modules of the build's C libraries; the rest of the name is the configured library. */
const FFI_SPECIFIER_PREFIX = "maligator:ffi/";

/** Extensions probed when a specifier omits one. */
const RESOLVE_EXTENSIONS = [".js", ".ts", ".mjs", ".mts", ".cjs", ".cts", ".json"];

/**
 * Build the module graph reachable from an entrypoint.
 */
export function buildModuleGraph(
	entryPath: string,
	options: BuildModuleGraphOptions = {},
): ModuleGraph {
	const modules = new Map<string, ModuleRecord>();
	const sourceBuiltinUsageByPath = new Map<string, SourceBuiltinUsage>();
	const target = options.execution?.target;
	const wasmTarget = target?.platform === "wasi" ? target.triple : undefined;

	const configuredConditions =
		options.buildConfig?.modules.conditions ?? DEFAULT_EXPORT_CONDITIONS;
	const ffiModules = options.buildConfig?.ffiModules ?? [];
	const ctx: ResolveContext = {
		configuredConditions,
		ffiModules: new Map(
			ffiModules.map((library) => [
				library.id,
				{
					id: library.id,
					named: library.exports,
					hasDefault: false,
					installer: library.installer,
					direct: library.direct,
					...(library.callbacks === undefined ? {} : { callbacks: library.callbacks }),
				},
			]),
		),
		conditions: exportConditions(configuredConditions, "import"),
		packageJsonCache: new Map(),
		packageTypeCache: new Map(),
		observed: new Map(),
		recording: undefined,
		retainedPackageJsons: options.parseCache?.packageJsons,
	};
	// Node resolves the main entry's links too, so its siblings resolve beside the
	// file a bin link names.
	const entry = realModulePath(path.resolve(entryPath), ctx);
	// The caller may name a file through a link; the transform follows its identity.
	const transformedFiles = new Set(
		[...(options.transformSource?.files ?? [])].flatMap((file) => [
			file,
			realModulePath(file, ctx),
		]),
	);
	const toolchainSourceRoot = fileURLToPath(new URL("../../", import.meta.url));
	const sourceRoot = options.platformSourceRoot ?? toolchainSourceRoot;
	const canonicalSourceRoot =
		path.resolve(sourceRoot) === path.resolve(toolchainSourceRoot);
	const catalogFiles = platformCatalogFiles(sourceRoot);
	const workerTransfer = path.resolve(sourceRoot, "workers/transfer.ts");
	const customStripper =
		options.stripTypes !== undefined && options.stripTypes !== stripCompactTypes;
	// A transform may change any module's parse input, so its walks memoize nothing.
	const memoIdentity =
		options.parseCache === undefined || options.embedLogicalPath !== undefined
			? undefined
			: hash(
					"sha256",
					JSON.stringify({
						aliases: options.buildConfig?.modules.aliases ?? {},
						conditions: configuredConditions,
						ffiModules,
						sourceRoot,
						goalOverride: options.goalOverride,
						dependencyGoalOverride: options.dependencyGoalOverride,
						wasmTarget,
						stripTypes:
							options.stripTypes === stripCompactTypes
								? "catalog"
								: options.stripTypes === undefined
									? "absent"
									: "custom",
						virtualModules: [...(options.virtualModules ?? [])],
					}),
					"hex",
				);
	const catalogSources = new Map<
		string,
		{ source: string; goal: "module"; platform: boolean; sourcePath: string }
	>();
	const virtualModule = (specifier: string) => {
		const supplied = options.virtualModules?.get(specifier);
		if (supplied !== undefined) return supplied;
		const module = lookupPlatformModule(specifier);
		const hostSource = SOURCE_HOST_MODULES.get(specifier);
		if (
			hostSource === undefined &&
			(module?.kind !== "source" || specifier === "maligator:test")
		)
			return undefined;
		let source = catalogSources.get(specifier);
		if (source === undefined) {
			const sourceFile =
				hostSource ?? (module?.kind === "source" ? module.sourceFile : undefined);
			if (sourceFile === undefined) return undefined;
			const sourcePath = path.resolve(sourceRoot, sourceFile);
			source = {
				source: readFileSync(sourcePath, "utf-8"),
				goal: "module",
				platform: hostSource === undefined,
				sourcePath,
			};
			catalogSources.set(specifier, source);
		}
		return source;
	};

	/** A module's parse input before the entry's prelude and any source transform. */
	const baseParseSource = (
		filePath: string,
		source: string,
		goal: ModuleGoal,
		sourcePath: string | undefined,
	): string => {
		let parseSource = blankHashbang(source);
		if (path.extname(filePath) === ".json") {
			// Validate with the JSON grammar now, then parse a CommonJS wrapper that
			// preserves JSON.parse semantics for keys such as "__proto__".
			try {
				JSON.parse(source);
			} catch (error) {
				if (error instanceof SyntaxError) {
					throw new SyntaxDiagnostic(
						filePath === entry ? "parse" : "resolution",
						jsonDiagnosticMessage(error.message),
						{
							cause: error,
							...diagnosticSite(
								sourcePath ?? filePath,
								source,
								jsonErrorPosition(source, error.message),
							),
						},
					);
				}
				throw error;
			}
			parseSource =
				goal === "cjs"
					? `module.exports = JSON.parse(${JSON.stringify(source)});`
					: `export default JSON.parse(${JSON.stringify(source)});`;
		}
		if (TS_EXTENSIONS.has(path.extname(sourcePath ?? filePath))) {
			const stripTypes = SOURCE_HOST_MODULES.has(filePath)
				? stripCompactTypes
				: options.stripTypes;
			if (!stripTypes) {
				throw new Error(
					`TypeScript module '${filePath}' requires BuildModuleGraphOptions.stripTypes`,
				);
			}
			parseSource = stripTypes(parseSource, sourcePath ?? filePath);
		}
		if (goal === "module" && !catalogFiles.owned.has(filePath)) {
			try {
				parseSource = transformEmbedDeclarations(parseSource, sourcePath ?? filePath);
			} catch (error) {
				if (error instanceof EmbedDeclarationError)
					throw new SyntaxDiagnostic(
						filePath === entry ? "parse" : "resolution",
						error.message,
						{ cause: error },
					);
				throw error;
			}
		}
		return parseSource;
	};
	let lastObservations: ReadonlyArray<readonly [string, string]> = [];
	const recordObservations = <T>(record: boolean, analyze: () => T): T => {
		if (!record) return analyze();
		const observations = new Map<string, string>();
		ctx.recording = observations;
		try {
			return analyze();
		} finally {
			ctx.recording = undefined;
			lastObservations = [...observations];
		}
	};
	const load = (
		filePath: string,
		requestedGoal: GoalDecision,
		sourceOverride?: string,
		virtual = false,
	) => {
		if (modules.has(filePath)) {
			return;
		}
		const settledGoal = (type: ModuleRecord["parsed"]["type"]): ModuleGoal =>
			requestedGoal !== "ambiguous"
				? requestedGoal
				: type === "module"
					? "module"
					: "cjs";

		// A custom stripper can change the parsed source while the raw source is unchanged.
		const memoKey =
			memoIdentity === undefined ||
			filePath === entry ||
			transformedFiles.has(filePath) ||
			(customStripper &&
				!SOURCE_HOST_MODULES.has(filePath) &&
				TS_EXTENSIONS.has(
					path.extname(catalogSources.get(filePath)?.sourcePath ?? filePath),
				))
				? undefined
				: `${memoIdentity}\0${requestedGoal}\0${filePath}`;
		const memo =
			memoKey === undefined ? undefined : options.parseCache?.memoizedLoad(memoKey);
		const aliased = (specifier: string) =>
			options.buildConfig?.modules.aliases[specifier] ?? specifier;
		const observationsHold = (observations: ReadonlyArray<readonly [string, string]>) =>
			observations.every(
				([key, observation]) =>
					observe(observationKind(key), key.slice(5), ctx) === observation,
			);
		const resolvesLocally = (dependencies: ReadonlyArray<ModuleDependency>) =>
			!dependencies.some(
				({ specifier, resolvedPath }) =>
					(resolvedPath !== null &&
						options.externalModules?.has(resolvedPath) === true) ||
					(specifier !== null &&
						options.externalModules?.has(aliased(specifier)) === true),
			);
		// Observed before reading, so a concurrent edit can only make the memo stale.
		const sourceIdentity =
			sourceOverride === undefined ? observe("json", filePath, ctx) : undefined;
		const reusable =
			memo !== undefined &&
			(sourceOverride === undefined
				? memo.sourceIdentity !== undefined && sourceIdentity === memo.sourceIdentity
				: memo.sourceIdentity === undefined && memo.source === sourceOverride) &&
			observationsHold(memo.observations) &&
			resolvesLocally(memo.dependencies);
		const persisted =
			reusable || memoKey === undefined || sourceOverride !== undefined
				? undefined
				: options.parseCache?.persistedLoad(memoKey);
		const source = reusable
			? memo.source
			: (sourceOverride ?? readFileSync(filePath, "utf-8"));
		const sourceDigest =
			memoKey === undefined || reusable ? undefined : hash("sha256", source, "hex");
		// The digest, not the identity, ties a persisted load to the source just read.
		const restored =
			persisted !== undefined &&
			persisted.sourceDigest === sourceDigest &&
			observationsHold(persisted.observations) &&
			resolvesLocally(persisted.dependencies)
				? persisted
				: undefined;
		let analyzed: {
			sourcePath: string | undefined;
			parsed: ModuleRecord["parsed"];
			dependencies: Array<ModuleDependency>;
			sourceBuiltinUsage?: SourceBuiltinUsage;
			importMetaResolutions: ReadonlyArray<ImportMetaResolution>;
			importMetaScope?: ImportMetaScope;
		};
		let resolvedThroughExternal = false;
		if (reusable || restored !== undefined) options.parseCache!.countReusedLoad();
		try {
			analyzed = reusable
				? {
						sourcePath: memo.sourcePath,
						parsed: memo.parsed,
						dependencies: memo.dependencies.map((dependency) => ({ ...dependency })),
						sourceBuiltinUsage: memo.sourceBuiltinUsage,
						importMetaResolutions: memo.importMetaResolutions,
						importMetaScope: memo.importMetaScope,
					}
				: restored !== undefined
					? (() => {
							let ast: ESTree.Program | undefined;
							return {
								sourcePath: restored.sourcePath,
								parsed: {
									type: restored.type,
									strict: restored.strict,
									hasTopLevelAwait: restored.hasTopLevelAwait,
									get ast() {
										const goal = settledGoal(restored.type);
										return (ast ??= parseWithGoal(
											baseParseSource(filePath, source, goal, restored.sourcePath),
											goal,
											true,
										).ast);
									},
								},
								dependencies: restored.dependencies.map((dependency) => ({
									...dependency,
								})),
								sourceBuiltinUsage: restored.sourceBuiltinUsage,
								importMetaResolutions: restored.importMetaResolutions ?? [],
								importMetaScope: restored.importMetaScope,
							};
						})()
					: recordObservations(memoKey !== undefined, () => {
							const sourcePath = catalogSources.get(filePath)?.sourcePath;
							const parseAs = (goal: ModuleGoal) => {
								const baseSource = baseParseSource(filePath, source, goal, sourcePath);
								const parseSource =
									options.transformSource !== undefined && transformedFiles.has(filePath)
										? options.transformSource.transform(baseSource, filePath)
										: baseSource;
								const diagnosticFor = (loc: ESTree.SourceLocation | undefined) => {
									if (loc === undefined) return undefined;
									const sourceStart =
										parseSource === baseSource ? 0 : parseSource.indexOf(baseSource);
									if (sourceStart < 0) return undefined;
									const prefix = positionAtOffset(parseSource, sourceStart);
									const originalPosition = (position: ESTree.Position) => ({
										line: position.line - prefix.line + 1,
										column:
											position.line === prefix.line
												? position.column - prefix.column
												: position.column,
									});
									return diagnosticSite(
										sourcePath ?? filePath,
										source,
										originalPosition(loc.start),
										originalPosition(loc.end),
									);
								};
								const strict =
									goal !== "cjs" &&
									(filePath === entry ? (options.entryStrict ?? true) : true);
								const parse = () => {
									try {
										return extractModuleSyntax(
											parseWithGoal(parseSource, goal, strict),
											goal,
										);
									} catch (error) {
										if (error instanceof SyntaxError) {
											const parseError = isParseError(error) ? error : undefined;
											throw new SyntaxDiagnostic(
												filePath === entry ? "parse" : "resolution",
												parseError?.description ?? error.message,
												{ cause: error, ...diagnosticFor(parseError?.loc) },
											);
										}
										throw error;
									}
								};
								return {
									diagnosticFor,
									parsedModule:
										options.parseCache?.parse(
											filePath,
											parseSource,
											goal,
											parse,
											strict,
										) ?? parse(),
								};
							};
							// Node's syntax detection: an ambiguous file is CommonJS unless that
							// parse fails and the module goal parses it. When both fail, module
							// syntax in the source makes the module goal's error the one to report.
							const parseDetectingGoal = () => {
								if (requestedGoal !== "ambiguous") return parseAs(requestedGoal);
								try {
									return parseAs("cjs");
								} catch (commonJsError) {
									if (!(commonJsError instanceof SyntaxDiagnostic)) throw commonJsError;
									try {
										return parseAs("module");
									} catch (moduleError) {
										throw isModuleSyntaxError(commonJsError)
											? moduleError
											: commonJsError;
									}
								}
							};
							const { diagnosticFor, parsedModule } = parseDetectingGoal();
							const parsed = parsedModule.parsed;

							const importMetaResolutions = parsedModule.dependencies.flatMap(
								(dependency) =>
									dependency.kind === "import-meta-resolve"
										? resolveImportMeta(dependency.specifier, sourcePath ?? filePath, ctx)
										: [],
							);
							const importer = sourcePath ?? filePath;
							const observesResolver = parsedModule.dependencies.some(
								(d) => d.kind === "import-meta-scope",
							);
							const importMetaScope = observesResolver
								? importMetaPackageScope(importer, ctx, importMetaResolutions)
								: undefined;
							const resolutionError = (
								dependency: Pick<ModuleDependency, "specifierLocation">,
								message: string,
							) =>
								new SyntaxDiagnostic(
									"resolution",
									message,
									diagnosticFor(dependency.specifierLocation),
								);
							const dependencies = parsedModule.dependencies.flatMap(
								(dependency): Array<ModuleDependency> => {
									if (
										dependency.kind === "import-meta-resolve" ||
										dependency.kind === "import-meta-scope"
									)
										return [];
									if (dependency.specifier === null) {
										// A computed import/require cannot be resolved while building the
										// graph. Preserve the edge for later lowering/runtime handling.
										return [{ ...dependency, resolvedPath: null }];
									}
									if (isEmbedRequest(dependency.specifier)) {
										if (wasmTarget !== undefined)
											throw unsupportedHostApi(
												dependency.specifier,
												wasmTarget,
												filePath,
											);
										if (dependency.kind !== "import")
											throw new SyntaxDiagnostic(
												"resolution",
												`Cannot ${dependency.kind === "dynamic" ? "dynamically import" : "re-export"} an embed request`,
											);
										return [
											{
												...dependency,
												resolvedPath: resolveEmbedRequest(
													parseEmbedRequest(dependency.specifier),
													sourcePath ?? filePath,
													options.buildConfig?.modules.aliases ?? {},
													ctx,
													options.embedLogicalPath,
												),
											},
										];
									}
									const aliasedSpecifier =
										options.buildConfig?.modules.aliases[dependency.specifier] ??
										dependency.specifier;
									const canonicalHostId = canonicalNodeHostModuleId(aliasedSpecifier);
									const canonicalBuiltinId = canonicalNodeBuiltinId(aliasedSpecifier);
									const platform = lookupPlatformModule(aliasedSpecifier);
									if (
										wasmTarget !== undefined &&
										(canonicalHostId !== undefined ||
											canonicalBuiltinId !== undefined ||
											isNodeSpecifier(aliasedSpecifier) ||
											platform?.kind === "native" ||
											ctx.ffiModules.has(aliasedSpecifier))
									)
										throw unsupportedHostApi(
											canonicalHostId ?? canonicalBuiltinId ?? aliasedSpecifier,
											wasmTarget,
											filePath,
										);
									if (
										(platform as { internal?: boolean } | undefined)?.internal === true &&
										lookupPlatformModule(filePath)?.kind !== "source" &&
										!SOURCE_HOST_MODULES.has(filePath) &&
										!catalogFiles.owned.has(filePath)
									) {
										throw resolutionError(
											dependency,
											`Internal module '${dependency.specifier}' is reserved for platform sources`,
										);
									}
									const rejectDataImport = () => {
										if (dependency.importType === undefined) return;
										throw resolutionError(
											dependency,
											`Cannot import '${dependency.specifier}' as ${dependency.importType}: only files hold data modules`,
										);
									};
									// A source built-in has one identity however Node lets it be spelled.
									const sourceBuiltin =
										canonicalHostId !== undefined &&
										SOURCE_HOST_MODULES.has(canonicalHostId);
									const moduleSpecifier = sourceBuiltin
										? canonicalHostId
										: aliasedSpecifier;
									// A toolchain module an earlier image owns keeps its specifier identity.
									if (
										dependency.importType === undefined &&
										(!sourceBuiltin || options.linkSourceBuiltinExports) &&
										options.externalModules?.has(moduleSpecifier)
									) {
										rejectDataImport();
										resolvedThroughExternal = true;
										return [{ ...dependency, resolvedPath: moduleSpecifier }];
									}
									const toolchainModule = virtualModule(moduleSpecifier);
									if (toolchainModule !== undefined) {
										rejectDataImport();
										if (
											(dependency.kind === "dynamic" &&
												!sourceBuiltin &&
												!(
													toolchainModule.platform &&
													lookupPlatformModule(aliasedSpecifier)?.kind === "source"
												)) ||
											(dependency.kind === "require" && !sourceBuiltin)
										) {
											throw resolutionError(
												dependency,
												`Toolchain module '${dependency.specifier}' supports static ESM imports only`,
											);
										}
										return [{ ...dependency, resolvedPath: moduleSpecifier }];
									}
									const resolved = resolveSpecifier(
										canonicalHostId ?? canonicalBuiltinId ?? aliasedSpecifier,
										sourcePath ?? filePath,
										{
											...ctx,
											conditions: exportConditions(
												ctx.configuredConditions,
												dependency.kind === "require" ? "require" : "import",
											),
										},
									);
									if ("host" in resolved) {
										rejectDataImport();
										// A supported `node:*` built-in: identity is its canonical specifier.
										return [{ ...dependency, resolvedPath: resolved.host.id }];
									}
									if ("error" in resolved) {
										// A `node:*` error (an unknown built-in) is `hard`: it
										// rejects even a literal dynamic import rather than silently deferring,
										// so an unsupported host import fails loudly at build time. A plain
										// dynamic resolution failure (missing file) still defers to the graph.
										if (dependency.kind === "dynamic" && !resolved.hard) {
											return [{ ...dependency, resolvedPath: null }];
										}
										if (
											dependency.kind === "require" &&
											dependency.catchableMissing &&
											!resolved.hard
										) {
											return [{ ...dependency, resolvedPath: null }];
										}
										// A static import that cannot resolve fails the graph — the
										// resolution-phase SyntaxError of 16.2.1.6.1.
										throw resolutionError(
											dependency,
											`Cannot resolve '${dependency.specifier}': ${resolved.error}`,
										);
									}

									const catalogSource = catalogFiles.sources.get(resolved.path);
									if (wasmTarget !== undefined && catalogSource?.startsWith("node:"))
										throw unsupportedHostApi(catalogSource, wasmTarget, filePath);
									if (dependency.importType !== undefined) {
										if (catalogSource !== undefined) rejectDataImport();
										return [
											{
												...dependency,
												resolvedPath: dataModulePath(
													realModulePath(resolved.path, ctx),
													dependency.importType,
												),
											},
										];
									}
									if (catalogSource !== undefined) virtualModule(catalogSource);
									// Platform files keep the path the toolchain's catalog names
									// them by, even when the installation is reached through a link.
									return [
										{
											...dependency,
											resolvedPath:
												catalogSource ??
												(catalogFiles.owned.has(resolved.path)
													? resolved.path
													: realModulePath(resolved.path, ctx)),
										},
									];
								},
							);
							return {
								sourcePath,
								parsed,
								dependencies,
								sourceBuiltinUsage: parsedModule.sourceBuiltinUsage,
								importMetaResolutions,
								importMetaScope,
							};
						});
		} catch (error) {
			// A module the entry reaches only through `import()` fails when that import
			// runs; the check after loading fails the build for one it imports statically.
			if (filePath === entry || !(error instanceof SyntaxDiagnostic)) throw error;
			const goal = requestedGoal === "ambiguous" ? "cjs" : requestedGoal;
			modules.set(filePath, {
				path: filePath,
				goal,
				source,
				parsed: parseWithGoal("", goal, true),
				dependencies: [],
				loadError: error,
			});
			return;
		}
		const {
			sourcePath,
			parsed,
			dependencies,
			sourceBuiltinUsage,
			importMetaResolutions,
			importMetaScope,
		} = analyzed;
		if (sourceBuiltinUsage !== undefined)
			sourceBuiltinUsageByPath.set(filePath, sourceBuiltinUsage);
		const goal = settledGoal(parsed.type);
		const canonicalSyntax =
			canonicalSourceRoot &&
			(options.stripTypes === stripCompactTypes ||
				SOURCE_HOST_MODULES.has(filePath) ||
				filePath === "maligator:test") &&
			!transformedFiles.has(filePath);
		const canonicalTestRuntime =
			canonicalSyntax &&
			filePath === "maligator:test" &&
			virtual &&
			source === readFileSync(path.resolve(sourceRoot, "testing/runtime.mjs"), "utf8");
		const canonicalPlatformSource = canonicalTestRuntime
			? filePath
			: canonicalSyntax &&
				  !virtual &&
				  sourceOverride === undefined &&
				  filePath === workerTransfer
				? "maligator:workers"
				: virtual &&
					  !options.virtualModules?.has(filePath) &&
					  canonicalSyntax &&
					  catalogSources.has(filePath) &&
					  dependencies.every(
							({ specifier, resolvedPath }) =>
								(filePath === "maligator:workers" &&
									specifier === "./transfer.ts" &&
									resolvedPath === workerTransfer &&
									!transformedFiles.has(workerTransfer) &&
									!options.externalModules?.has(specifier)) ||
								(specifier !== null &&
									specifier === resolvedPath &&
									!options.virtualModules?.has(specifier) &&
									!options.externalModules?.has(specifier) &&
									!ctx.ffiModules.has(specifier) &&
									lookupHostModule(specifier) !== undefined),
					  )
					? (lookupPlatformModule(filePath)?.id ?? filePath)
					: undefined;
		if (
			memoKey !== undefined &&
			!reusable &&
			!resolvedThroughExternal &&
			(sourceOverride !== undefined || sourceIdentity !== "-")
		) {
			const observations = restored?.observations ?? lastObservations;
			options.parseCache!.memoizeLoad(memoKey, {
				source,
				sourceIdentity,
				sourcePath,
				parsed,
				dependencies: dependencies.map((dependency) => ({ ...dependency })),
				sourceBuiltinUsage,
				importMetaResolutions,
				importMetaScope,
				observations,
			});
			if (
				restored === undefined &&
				sourceOverride === undefined &&
				sourceDigest !== undefined
			) {
				options.parseCache!.persistLoad(memoKey, {
					sourceDigest,
					...(sourcePath === undefined ? {} : { sourcePath }),
					type: parsed.type,
					strict: parsed.strict,
					hasTopLevelAwait: parsed.hasTopLevelAwait,
					dependencies: dependencies.map((dependency) => ({ ...dependency })),
					sourceBuiltinUsage,
					...(importMetaScope === undefined ? {} : { importMetaScope }),
					...(importMetaResolutions.length === 0
						? {}
						: { importMetaResolutions: [...importMetaResolutions] }),
					observations: observations.map(([key, value]) => [key, value]),
				});
			}
		}

		// Record before recursing so a cyclic back-import finds this module and
		// stops, rather than looping forever.
		modules.set(filePath, {
			path: filePath,
			...(sourcePath === undefined ? {} : { sourcePath }),
			goal,
			source,
			parsed,
			dependencies,
			...(importMetaScope === undefined ? {} : { importMetaScope }),
			...(importMetaResolutions.length === 0 ? {} : { importMetaResolutions }),
			...(virtual ? { virtual: true as const } : {}),
			...(canonicalPlatformSource === undefined ? {} : { canonicalPlatformSource }),
			...(virtual && virtualModule(filePath)?.platform
				? { platform: lookupPlatformModule(filePath) }
				: {}),
		});

		for (const dependency of dependencies) {
			const resolvedPath = dependency.resolvedPath;
			if (!resolvedPath || modules.has(resolvedPath)) {
				continue;
			}
			const external =
				!SOURCE_HOST_MODULES.has(resolvedPath) || options.linkSourceBuiltinExports
					? options.externalModules?.get(resolvedPath)
					: undefined;
			if (external !== undefined) {
				modules.set(resolvedPath, externalModuleRecord(resolvedPath, external));
				continue;
			}
			if (dependency.importType !== undefined) {
				const file = resolvedPath.slice(
					0,
					-dataModuleSuffix(dependency.importType).length,
				);
				const source = dataModuleSource(readFileSync(file), dependency.importType);
				modules.set(resolvedPath, {
					path: resolvedPath,
					sourcePath: file,
					importType: dependency.importType,
					goal: "module",
					source,
					parsed: parseWithGoal(source, "module", true),
					dependencies: [],
				});
				continue;
			}
			if (isEmbedModule(resolvedPath)) {
				modules.set(
					resolvedPath,
					hostModuleRecord(embedHostModule(resolvedPath, options.execution)),
				);
				continue;
			}
			// A `node:*` host built-in resolves to a virtual record from the catalog —
			// no disk read, no recursion (it has no dependencies of its own).
			const host = ctx.ffiModules.get(resolvedPath) ?? lookupHostModule(resolvedPath);
			if (host) {
				modules.set(resolvedPath, hostModuleRecord(host, options.execution));
				continue;
			}
			const toolchainModule = virtualModule(resolvedPath);
			if (toolchainModule !== undefined) {
				load(
					resolvedPath,
					toolchainModule.goal ?? "module",
					toolchainModule.source,
					true,
				);
				continue;
			}
			// A JSON module exports only its parsed value as the default (ParseJSONModule);
			// `require()` reads the same value as `module.exports`.
			load(
				resolvedPath,
				path.extname(resolvedPath) === ".json"
					? dependency.kind === "require"
						? "cjs"
						: "module"
					: (options.goalOverride ??
							options.dependencyGoalOverride ??
							detectDependencyGoal(resolvedPath, ctx)),
			);
		}
	};

	load(
		entry,
		options.goalOverride ?? options.entryGoal ?? detectDependencyGoal(entry, ctx),
		options.entrySource,
	);
	// Evaluated source names built-ins at run time, like a computed load, so it
	// reaches every source built-in except the literal-only ones.
	let loadsBuiltinsByName = options.buildConfig?.engine.eval === true;
	const scannedSourceModules = new Set<string>();
	const loadRuntimeSourceProviders = (): boolean => {
		if (wasmTarget !== undefined) return false;
		const count = modules.size;
		const needed = new Set(options.sourceBuiltinProviderRoots);
		for (const record of modules.values()) {
			if (
				record.host !== undefined ||
				SOURCE_HOST_MODULES.has(record.path) ||
				scannedSourceModules.has(record.path)
			)
				continue;
			scannedSourceModules.add(record.path);
			if (
				record.dependencies.some(
					(dependency) =>
						dependency.resolvedPath === "node:module" ||
						(dependency.specifier === null && dependency.kind === "require"),
				)
			)
				loadsBuiltinsByName = true;
			const usage = sourceBuiltinUsageByPath.get(record.path);
			if (usage === undefined) continue;
			if (usage.loadsByName) loadsBuiltinsByName = true;
			for (const id of usage.literals) needed.add(id);
		}
		if (loadsBuiltinsByName)
			for (const id of SOURCE_HOST_MODULES.keys())
				if (!LITERAL_ONLY_SOURCE_HOST_MODULES.has(id)) needed.add(id);
		for (const id of needed) {
			if (
				modules.has(id) ||
				(options.linkSourceBuiltinExports && options.externalModules?.has(id)) ||
				options.externalSourceBuiltinProviders?.has(id)
			)
				continue;
			const source = virtualModule(id)!;
			load(id, source.goal ?? "module", source.source, true);
		}
		return modules.size !== count;
	};
	for (const root of options.requiredRoots ?? []) {
		const rootPath = realModulePath(path.resolve(root), ctx);
		load(rootPath, detectDependencyGoal(rootPath, ctx));
		const record = modules.get(rootPath);
		if (record?.loadError !== undefined) throw record.loadError;
		if (record?.goal !== "cjs") {
			throw new Error(`a required root must be a CommonJS module: ${rootPath}`);
		}
	}
	for (const candidate of options.dynamicImportCandidates ?? []) {
		const candidatePath = realModulePath(path.resolve(candidate), ctx);
		if (!modules.has(candidatePath)) {
			load(
				candidatePath,
				options.goalOverride ??
					options.dependencyGoalOverride ??
					detectDependencyGoal(candidatePath, ctx),
			);
		}
		let specifier = path
			.relative(path.dirname(entry), candidatePath)
			.split(path.sep)
			.join("/");
		if (!specifier.startsWith(".")) specifier = `./${specifier}`;
		const entryRecord = modules.get(entry)!;
		if (
			!entryRecord.dependencies.some(
				(dependency) =>
					dependency.kind === "dynamic" &&
					dependency.specifier === specifier &&
					dependency.resolvedPath === candidatePath,
			)
		) {
			entryRecord.dependencies.push({
				kind: "dynamic",
				specifier,
				resolvedPath: candidatePath,
			});
		}
	}
	const declaredCandidates = new Set(
		options.dynamicImportCandidates?.map((candidate) =>
			realModulePath(path.resolve(candidate), ctx),
		),
	);
	let workerEntries: Array<WorkerEntryDeclaration> = [];
	for (;;) {
		workerEntries = discoverWorkerEntries(modules, sourceRoot);
		let loaded = false;
		for (const declaration of workerEntries) {
			declaredCandidates.add(declaration.path);
			const importer = modules.get(declaration.importer)!;
			if (
				!importer.dependencies.some(
					(dependency) =>
						dependency.kind === "worker" && dependency.resolvedPath === declaration.path,
				)
			) {
				importer.dependencies.push({
					kind: "worker",
					specifier: declaration.href,
					resolvedPath: declaration.path,
				});
			}
			if (modules.has(declaration.path)) continue;
			load(
				declaration.path,
				options.goalOverride ??
					options.dependencyGoalOverride ??
					detectDependencyGoal(declaration.path, ctx),
			);
			loaded = true;
		}
		if (loadRuntimeSourceProviders()) loaded = true;
		if (!loaded) break;
	}

	const sourceBuiltinProviders = [...SOURCE_HOST_MODULES.keys()].filter(
		(id) => modules.has(id) && modules.get(id)?.external === undefined,
	);
	for (const modulePath of staticModuleClosure(modules, entry)) {
		const loadError = modules.get(modulePath)?.loadError;
		if (loadError !== undefined) throw loadError;
	}
	markServedAssets(modules);

	return {
		resolutionInputs: [...ctx.observed],
		sourceBuiltinProviders,
		...(options.linkSourceBuiltinExports ? { linkSourceBuiltinExports: true } : {}),
		...(options.sourceBuiltinProviderRoots === undefined
			? {}
			: { sourceBuiltinProviderRoots: options.sourceBuiltinProviderRoots }),
		workerEntries,
		dynamicImportCandidates: [...declaredCandidates].sort(),
		entry,
		execution: options.execution,
		modules,
		evaluationOrder: computeEvaluationOrder(entry, modules),
		cycles: detectCycles(modules),
	};
}

/** CommonJS wrappers inherit strictness only from their own directive prologue. */
function parseWithGoal(source: string, goal: ModuleGoal, strict: boolean) {
	if (goal === "module") {
		return parseModule(source);
	}
	const parsed = parseScript(source, { strict: goal !== "cjs" && strict });
	if (goal === "cjs") {
		parsed.strict = parsed.ast.body.some(
			(statement) =>
				statement.type === "ExpressionStatement" && statement.directive === "use strict",
		);
	}
	return parsed;
}

function positionAtOffset(source: string, offset: number): ESTree.Position {
	const lines = source.slice(0, offset).split(/\r\n|[\n\r\u2028\u2029]/);
	return { line: lines.length, column: lines.at(-1)!.length };
}

function diagnosticSite(
	file: string,
	source: string,
	start: ESTree.Position,
	end?: ESTree.Position,
) {
	const sourceLine = source.split(/\r\n|[\n\r\u2028\u2029]/)[start.line - 1];
	if (sourceLine === undefined || start.column < 0) return undefined;
	return {
		location: {
			file,
			line: start.line,
			column: start.column + 1,
			...(end === undefined ? {} : { end: { line: end.line, column: end.column + 1 } }),
		},
		sourceLine,
	};
}

function jsonDiagnosticMessage(message: string): string {
	if (!message.endsWith("is not valid JSON"))
		return message.replace(JSON_ERROR_OFFSET, "");
	const token = /^Unexpected token ('[\s\S]*?'), /.exec(message)?.[1];
	return token === undefined ? "Invalid JSON" : `Unexpected token ${token} in JSON`;
}

const JSON_ERROR_OFFSET = / at position (\d+)(?: \(line \d+ column \d+\))?$/;

function jsonErrorPosition(source: string, message: string): ESTree.Position {
	const position = JSON_ERROR_OFFSET.exec(message)?.[1];
	const offset =
		position !== undefined
			? Number(position)
			: message === "Unexpected end of JSON input"
				? source.length
				: locateInvalidJsonToken(source);
	return positionAtOffset(source, offset);
}

// JSON.parse validates the file. Its unexpected-token errors can omit the offset,
// so locate the first invalid token on the failure path, without building a value.
function locateInvalidJsonToken(source: string): number {
	type Expected =
		| "value"
		| "first-element"
		| "first-key"
		| "key"
		| ":"
		| "array-end"
		| "object-end";
	const expected: Array<Expected> = ["value"];
	// oxlint-disable-next-line no-control-regex -- JSON strings require control characters to be escaped.
	const string = /"(?:[^"\\\x00-\x1f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/y;
	const number = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
	const whitespace = /[ \t\n\r]*/y;
	let offset = 0;
	while (expected.length > 0) {
		whitespace.lastIndex = offset;
		whitespace.exec(source);
		offset = whitespace.lastIndex;
		const next = source[offset];
		const state = expected.pop();
		if (state === "first-key" || state === "key") {
			if (state === "first-key" && next === "}") {
				offset++;
			} else {
				string.lastIndex = offset;
				if (!string.test(source)) return offset;
				offset = string.lastIndex;
				expected.push("object-end", "value", ":");
			}
		} else if (state === ":") {
			if (next !== ":") return offset;
			offset++;
		} else if (state === "array-end" || state === "object-end") {
			const array = state === "array-end";
			if (next === ",") expected.push(state, array ? "value" : "key");
			else if (next !== (array ? "]" : "}")) return offset;
			offset++;
		} else if (state === "first-element" && next === "]") {
			offset++;
		} else {
			if (state === "first-element") expected.push("array-end");
			if (next === "[" || next === "{") {
				expected.push(next === "[" ? "first-element" : "first-key");
				offset++;
			} else if (next === "t" || next === "f" || next === "n") {
				const word = next === "t" ? "true" : next === "f" ? "false" : "null";
				for (const character of word) {
					if (source[offset] !== character) return offset;
					offset++;
				}
			} else {
				const token = next === '"' ? string : number;
				token.lastIndex = offset;
				if (!token.test(source)) return offset;
				offset = token.lastIndex;
			}
		}
	}
	whitespace.lastIndex = offset;
	whitespace.exec(source);
	return whitespace.lastIndex;
}

/**
 * A module goal, or "ambiguous" when the file's syntax decides it: CommonJS unless
 * only the module goal parses it.
 */
type GoalDecision = ModuleGoal | "ambiguous";

/** The `type` of the nearest `package.json`; "untyped" when it names neither goal. */
type PackageType = "module" | "commonjs" | "untyped";

/**
 * A module's automatic goal follows Node: extension, then the nearest `package.json`
 * "type". A `.js` or `.ts` file without a declared type is ambiguous, and Node's
 * syntax detection decides it from the source.
 */
function detectDependencyGoal(filePath: string, ctx: ResolveContext): GoalDecision {
	switch (path.extname(filePath)) {
		case ".mjs":
		case ".mts":
			return "module";
		case ".cjs":
		case ".cts":
			return "cjs";
		case ".json":
			return "cjs";
		default:
			break;
	}

	switch (findNearestPackageType(path.dirname(filePath), ctx)) {
		case "module":
			return "module";
		case "commonjs":
			return "cjs";
		default:
			return "ambiguous";
	}
}

/**
 * Walk up from a directory looking for the nearest `package.json`. That package
 * boundary decides the type, and an untyped package must not inherit an ancestor's.
 */
function findNearestPackageType(
	dir: string,
	ctx: ResolveContext,
): PackageType | undefined {
	const cache = ctx.packageTypeCache;
	if (cache.has(dir)) {
		return cache.get(dir);
	}

	const pkg = readPackageJson(path.join(dir, "package.json"), ctx);
	if (pkg) {
		const type: PackageType =
			pkg.type === "module" || pkg.type === "commonjs" ? pkg.type : "untyped";
		cache.set(dir, type);
		return type;
	}

	const parent = path.dirname(dir);
	const type = parent === dir ? undefined : findNearestPackageType(parent, ctx);
	cache.set(dir, type);
	return type;
}

/**
 * The CommonJS parse errors that Node's syntax detection reads as module syntax:
 * import and export declarations and `import.meta`.
 */
function isModuleSyntaxError(error: SyntaxDiagnostic): boolean {
	return (
		error.cause instanceof SyntaxError &&
		/can only be used with the module goal|outside a module/.test(error.cause.message)
	);
}

function importTypeField(node: {
	readonly attributes?: ReadonlyArray<ESTree.ImportAttribute> | null;
}): { importType?: ModuleImportType } {
	const importType = moduleImportType(node);
	return importType === undefined ? {} : { importType };
}

/*
 * A data module's identity: the file plus its type. The suffix keeps it apart from
 * the file's own JavaScript or JSON module in the graph.
 */
function dataModuleSuffix(importType: ModuleImportType): string {
	return `?type=${importType}`;
}

function dataModulePath(file: string, importType: ModuleImportType): string {
	return file + dataModuleSuffix(importType);
}

/*
 * The generated module behind a data import. Text is the file decoded as UTF-8
 * without a byte order mark; bytes is a Uint8Array over an immutable ArrayBuffer.
 */
function dataModuleSource(bytes: Buffer, importType: ModuleImportType): string {
	if (importType === "text") {
		return `export default ${JSON.stringify(new TextDecoder().decode(bytes))};\n`;
	}
	const base64 = JSON.stringify(bytes.toString("base64"));
	return `export default new Uint8Array(Uint8Array.fromBase64(${base64}).buffer.transferToImmutable());\n`;
}

type ExtractedDependency =
	| Omit<ModuleDependency, "resolvedPath">
	// Asks for a resolution only; nothing is loaded for it.
	| { specifier: string; kind: "import-meta-resolve" }
	| { specifier: null; kind: "import-meta-scope" };

function dependencySpecifier(node: ESTree.Node | undefined): {
	specifier: string | null;
	specifierLocation?: ESTree.SourceLocation;
} {
	const specifier = literalString(node);
	const specifierLocation = node?.loc ?? undefined;
	return specifier !== null && specifierLocation !== undefined
		? { specifier, specifierLocation }
		: { specifier };
}

function requireErrorIsCatchable(
	call: ESTree.CallExpression,
	parents: ReadonlyMap<ESTree.Node, ESTree.Node>,
): boolean {
	let current: ESTree.Node = call;
	for (let parent = parents.get(current); parent; parent = parents.get(current)) {
		if (
			parent.type === "FunctionDeclaration" ||
			parent.type === "FunctionExpression" ||
			parent.type === "ArrowFunctionExpression" ||
			(parent.type === "PropertyDefinition" && !parent.static)
		) {
			return false;
		}
		if (
			parent.type === "TryStatement" &&
			parent.block === current &&
			parent.handler !== null
		) {
			return true;
		}
		current = parent;
	}
	return false;
}

function isModuleEvaluation(
	parent: ESTree.Node | null,
	parents: ReadonlyMap<ESTree.Node, ESTree.Node>,
): boolean {
	for (let ancestor = parent ?? undefined; ancestor; ancestor = parents.get(ancestor)) {
		if (
			ancestor.type === "FunctionDeclaration" ||
			ancestor.type === "FunctionExpression" ||
			ancestor.type === "ArrowFunctionExpression"
		)
			return false;
	}
	return true;
}

/** Collect the syntax needed to plan images without materializing cached ASTs. */
function extractModuleSyntax(
	parsed: ModuleRecord["parsed"],
	goal: ModuleGoal,
): ParsedModuleSyntax {
	const dependencies: Array<ExtractedDependency> = [];
	const parents = new Map<ESTree.Node, ESTree.Node>();
	const { ast } = parsed;
	const commonJsCalls = goal === "cjs" ? commonJsRequireCalls(parsed) : undefined;
	const requireCallees = goal === "cjs" ? undefined : createRequireCallees(ast);

	let observesResolver = false;
	let loadsBuiltinsByName = false;
	let builtinLiterals: Set<string> | undefined;
	const recordBuiltinLiteral = (specifier: string) => {
		const id = canonicalNodeHostModuleId(specifier);
		if (id === "node:module") loadsBuiltinsByName = true;
		else if (id !== undefined && SOURCE_HOST_MODULES.has(id))
			(builtinLiterals ??= new Set()).add(id);
	};
	traverseEstree(ast.body, (node, { parent }) => {
		if (parent) parents.set(node, parent);
		switch (node.type) {
			case "AwaitExpression":
			case "ForOfStatement":
			case "VariableDeclaration":
				if (
					goal === "module" &&
					!parsed.hasTopLevelAwait &&
					(node.type === "AwaitExpression" ||
						(node.type === "ForOfStatement" && node.await) ||
						(node.type === "VariableDeclaration" && node.kind === "await using")) &&
					isModuleEvaluation(parent, parents)
				)
					parsed.hasTopLevelAwait = true;
				break;
			case "MetaProperty":
				if (
					isImportMeta(node) &&
					!(
						parent?.type === "MemberExpression" &&
						!parent.computed &&
						parent.property.type === "Identifier" &&
						parent.property.name !== "resolve"
					)
				)
					observesResolver = true;
				break;
			case "ImportDeclaration":
				dependencies.push({
					...dependencySpecifier(node.source),
					kind: node.phase === "defer" ? "deferred-import" : "import",
					...importTypeField(node),
				});
				break;
			case "ExportNamedDeclaration":
				// Only re-exports carry a source (`export { x } from "y"`).
				if (node.source) {
					dependencies.push({
						...dependencySpecifier(node.source),
						kind: "export",
						...importTypeField(node),
					});
				}
				break;
			case "ExportAllDeclaration":
				dependencies.push({
					...dependencySpecifier(node.source),
					kind: "export",
					...importTypeField(node),
				});
				break;
			case "ImportExpression": {
				const extracted = dependencySpecifier(node.source);
				if (extracted.specifier === null) {
					const candidates = finiteImportSpecifiers(node.source);
					if (candidates === undefined) loadsBuiltinsByName = true;
					else {
						// Resolution failures and import options still belong to the runtime import.
						for (const candidate of candidates) recordBuiltinLiteral(candidate);
					}
				}
				const importType = dynamicImportType(node.options);
				dependencies.push({
					...extracted,
					kind: "dynamic",
					...(importType === undefined ? {} : { importType }),
				});
				break;
			}
			case "MemberExpression":
				if (
					!loadsBuiltinsByName &&
					staticMemberKey(node) === GET_BUILTIN_MODULE &&
					!(
						parent?.type === "CallExpression" &&
						parent.callee === node &&
						literalBuiltinModuleCall(parent) !== undefined
					)
				)
					loadsBuiltinsByName = true;
				break;
			case "CallExpression": {
				const builtin = literalBuiltinModuleCall(node);
				if (builtin !== undefined) recordBuiltinLiteral(builtin);
				if (goal === "module" && isImportMetaResolveCall(node)) {
					const specifier = literalString(node.arguments[0]);
					if (specifier !== null && node.arguments.length === 1) {
						dependencies.push({ specifier, kind: "import-meta-resolve" });
					}
					break;
				}
				// meriyah types CallExpression.callee as `any`, so narrow explicitly.
				const callee = node.callee as ESTree.Node;
				const commonJsMode = commonJsCalls?.get(node);
				if (commonJsMode !== undefined && node.arguments.length === 1) {
					dependencies.push({
						...dependencySpecifier(node.arguments[0]),
						kind: "require",
						...(commonJsMode === "guarded" || requireErrorIsCatchable(node, parents)
							? { catchableMissing: true as const }
							: {}),
					});
				} else if (
					callee.type === "Identifier" &&
					requireCallees?.has(callee.name) === true &&
					node.arguments.length > 0
				) {
					const direct = requireCallees.get(callee.name) === "direct";
					dependencies.push({
						...dependencySpecifier(node.arguments[0]),
						kind: "require",
						// A forwarder may pass along values that are not specifiers at all, so
						// a missing target there throws at runtime, as Node's lookup would.
						...(!direct || requireErrorIsCatchable(node, parents)
							? { catchableMissing: true as const }
							: {}),
					});
				}
				break;
			}
			default:
				break;
		}
	});
	if (observesResolver) dependencies.push({ kind: "import-meta-scope", specifier: null });
	return {
		parsed,
		dependencies,
		...(loadsBuiltinsByName || builtinLiterals !== undefined
			? {
					sourceBuiltinUsage: {
						loadsByName: loadsBuiltinsByName,
						literals: builtinLiterals === undefined ? [] : [...builtinLiterals],
					},
				}
			: {}),
	};
}

/**
 * Names that call a module-relative `require`: the createRequire bindings plus
 * forwarders whose initializer or body reads one as a value, such as esbuild's
 * `__require` wrapper. Forwarders are matched by name.
 */
function createRequireCallees(ast: ESTree.Program): Map<string, "direct" | "forwarder"> {
	const callees = new Map<string, "direct" | "forwarder">();
	for (const declarator of moduleCreateRequireDeclarators(ast)) {
		callees.set(declarator.id.name, "direct");
	}
	if (callees.size === 0) return callees;
	const declarations: Array<{ name: string; value: ESTree.Node }> = [];
	traverseEstree(ast.body, (node) => {
		if (
			node.type === "VariableDeclarator" &&
			node.id.type === "Identifier" &&
			node.init
		) {
			declarations.push({ name: node.id.name, value: node.init });
		} else if (node.type === "FunctionDeclaration" && node.id && node.body) {
			declarations.push({ name: node.id.name, value: node.body });
		}
	});
	for (let grew = true; grew;) {
		grew = false;
		for (const declaration of declarations) {
			if (callees.has(declaration.name) || !forwardsCallee(declaration.value, callees))
				continue;
			callees.set(declaration.name, "forwarder");
			grew = true;
		}
	}
	return callees;
}

// A function forwards `require` when it reads the value (`require.apply`, `typeof
// require`) or calls it with a computed specifier; a literal call merely requires.
function forwardsCallee(root: ESTree.Node, names: ReadonlyMap<string, unknown>): boolean {
	const functions: Array<ESTree.Node> = [];
	traverseEstree([root], (node) => {
		if (
			node.type === "FunctionExpression" ||
			node.type === "ArrowFunctionExpression" ||
			node.type === "FunctionDeclaration" ||
			node.type === "BlockStatement"
		) {
			functions.push(node);
		}
	});
	let found = false;
	for (const fn of functions) {
		if (fn.type === "BlockStatement" && fn !== root) continue;
		traverseEstree([fn], (node, { parent, key }) => {
			if (found || node.type !== "Identifier" || !names.has(node.name)) return;
			if (parent?.type === "MemberExpression" && key === "property" && !parent.computed)
				return;
			if (parent?.type === "CallExpression" && key === "callee") {
				const argument = parent.arguments[0] as ESTree.Node | undefined;
				if (argument?.type === "Literal" && typeof argument.value === "string") return;
			}
			found = true;
		});
		if (found) return true;
	}
	return false;
}

// Node's relative specifiers: "." and "..", or a "./", "../" or "/" prefix.
function isRelativeSpecifier(specifier: string): boolean {
	return (
		specifier === "." ||
		specifier === ".." ||
		specifier.startsWith("./") ||
		specifier.startsWith("../") ||
		specifier.startsWith("/")
	);
}

function importMetaPackageScope(
	importer: string,
	ctx: ResolveContext,
	resolutions: Array<ImportMetaResolution>,
): ImportMetaScope | undefined {
	const dir = lookupPackageScope(path.dirname(importer), ctx);
	if (dir === null) return undefined;
	const manifest = path.join(dir, "package.json");
	const imports = readPackageJson(manifest, ctx)?.imports;
	const rules: ImportMetaScope["rules"] = [];
	if (isExportsObject(imports)) {
		const known = new Set(resolutions.map((r) => r.specifier));
		const keys = Object.keys(imports).filter((key) => key.startsWith("#") && key !== "#");
		for (const key of keys.filter((key) => !key.includes("*"))) {
			if (!known.has(key)) resolutions.push(...resolveImportMeta(key, importer, ctx));
		}
		for (const key of keys
			.filter((key) => key.includes("*") && key.indexOf("*") === key.lastIndexOf("*"))
			.sort(comparePatternKeys)) {
			try {
				const target = resolveTarget(dir, imports[key]!, "*", true, {
					...ctx,
					importMeta: true,
				});
				rules.push([
					key,
					typeof target === "string"
						? `./${target.slice(pathToFileURL(dir + path.sep).href.length)}`
						: (target?.bare ?? null),
				]);
			} catch (error) {
				if (!(error instanceof PackageResolutionError)) throw error;
				rules.push([key, null]);
			}
		}
	}
	return { manifest, rules };
}

function resolveImportMeta(
	specifier: string,
	importerPath: string,
	ctx: ResolveContext,
): Array<ImportMetaResolution> {
	let url: URL;
	if (isRelativeSpecifier(specifier) || URL.canParse(specifier)) {
		url = new URL(specifier, pathToFileURL(importerPath));
	} else {
		const builtin = canonicalNodeBuiltinId(specifier);
		if (builtin !== undefined) return [{ specifier, url: builtin }];
		const resolved = resolveSpecifier(specifier, importerPath, {
			...ctx,
			importMeta: true,
			conditions: exportConditions(ctx.configuredConditions, "import"),
		});
		if ("host" in resolved) return [{ specifier, url: resolved.host.id }];
		if (!("path" in resolved)) return [{ specifier, missing: true }];
		url = URL.canParse(resolved.path)
			? new URL(resolved.path)
			: pathToFileURL(resolved.path);
	}
	if (url.protocol !== "file:") return [{ specifier, url: url.href }];
	// Node returns the original URL for a directory or missing file, and the real path
	// of an existing file.
	let filename: string;
	try {
		filename = fileURLToPath(url);
	} catch {
		return [];
	}
	const exists = isFile(filename, ctx);
	const suffix = url.href.match(/[?#].*$/s)?.[0];
	if (!exists && pathToFileURL(filename).href + (suffix ?? "") !== url.href)
		return [{ specifier, url: url.href }];
	return [
		{
			specifier,
			path: realModulePath(filename, ctx),
			...(suffix ? { suffix } : {}),
		},
	];
}

/**
 * Read a string value out of a specifier node, or null when it is not a string
 * literal (a computed dynamic import).
 */
function literalString(node: ESTree.Node | null | undefined): string | null {
	if (node && node.type === "Literal" && typeof node.value === "string") {
		return node.value;
	}
	return null;
}

function finiteImportSpecifiers(source: ESTree.Node): Set<string> | undefined {
	const pending = [source];
	const specifiers = new Set<string>();
	// Bound traversal by expression size, including repeated candidates.
	for (let visited = 0; pending.length > 0; visited++) {
		if (visited === 32) return undefined;
		const node = pending.pop()!;
		if (node.type === "ConditionalExpression") {
			pending.push(node.consequent, node.alternate);
			continue;
		}
		const specifier = literalString(node);
		if (specifier === null) return undefined;
		specifiers.add(specifier);
	}
	return specifiers;
}

type ResolveResult =
	| { path: string }
	// A supported `node:*` host built-in (from the static catalog).
	| { host: HostModuleSpec }
	// `hard` marks a `node:*` error that must reject even a literal dynamic import
	// (not defer): the built-in is unknown.
	| { error: string; hard?: boolean };

function externalModuleRecord(
	modulePath: string,
	external: ExternalModuleInterface,
): ModuleRecord {
	return {
		path: modulePath,
		goal: external.goal,
		source: "",
		parsed: parseModule(""),
		dependencies: [],
		external,
	};
}

/**
 * A minimal virtual record for a supported `node:*` host built-in. It carries no
 * user source (empty parse, so it is inert under semantic analysis) — the linker
 * will read {@link HostModuleSpec} to synthesize the host exports later.
 */
function hostModuleRecord(host: HostModuleSpec, execution?: Execution): ModuleRecord {
	if (host.platform !== undefined) {
		const constants = Object.fromEntries(
			host.platform.exports
				.filter(
					(entry) =>
						entry.contract.phase === "preparation" &&
						entry.contract.value === "deep-frozen-data",
				)
				.map((entry) => {
					if (entry.contract.provider === "execution") {
						if (execution === undefined)
							throw new SyntaxDiagnostic(
								"resolution",
								`${host.id} requires an application execution description`,
							);
						return [entry.name, executionData(execution)];
					}
					throw new Error(`Unknown platform provider for ${host.id}/${entry.name}`);
				}),
		);
		host = { ...host, constants };
	}
	return {
		path: host.id,
		goal: "module",
		source: "",
		parsed: parseModule(""),
		dependencies: [],
		host,
	};
}

/**
 * The handle module of one embed declaration; its installer reads the declaration.
 * When this command runs the declaration's watcher, `proxy` names the URL that
 * `serveAsset` forwards to.
 */
function embedHostModule(id: string, execution: Execution | undefined): HostModuleSpec {
	const declaration = embedModuleDeclaration(id);
	const proxy =
		execution !== undefined && producerMode(declaration, execution.command) === "watch"
			? declaration.watch?.url
			: undefined;
	return {
		id,
		named: [],
		hasDefault: true,
		installer: EMBED_INSTALLER,
		installData: {
			default: (proxy === undefined
				? declaration
				: { ...declaration, proxy }) as unknown as PlatformData,
		},
	};
}

/**
 * Resolve the specifier of an embed declaration from its module. Relative and
 * absolute specifiers name a path that need not exist yet: only a build reads it. A
 * bare specifier names a path inside the package that `node_modules` lookup finds;
 * package `exports` govern imports, not the files a package ships.
 */
function resolveEmbedRequest(
	request: EmbedRequest,
	importerPath: string,
	aliases: Readonly<Record<string, string>>,
	ctx: ResolveContext,
	logicalPath: BuildModuleGraphOptions["embedLogicalPath"],
): string {
	const specifier = aliases[request.specifier] ?? request.specifier;
	const fail = (reason: string): never => {
		throw new SyntaxDiagnostic(
			"resolution",
			`Cannot resolve embedded ${request.kind} '${request.specifier}' from ${importerPath}: ${reason}`,
		);
	};
	let resolved: string;
	if (specifier.startsWith("file:")) {
		resolved = fileURLToPath(specifier);
	} else if (
		path.isAbsolute(specifier) ||
		specifier === "." ||
		specifier === ".." ||
		specifier.startsWith("./") ||
		specifier.startsWith("../")
	) {
		resolved = path.resolve(path.dirname(importerPath), specifier);
	} else if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(specifier) || specifier.startsWith("#")) {
		return fail("only relative, absolute and package specifiers name files");
	} else {
		const { packageName, subpath } = splitBareSpecifier(specifier);
		let packageDir: string | undefined;
		for (let dir = path.dirname(importerPath); ;) {
			const candidate = packageLookupDirectory(dir, packageName);
			if (candidate !== undefined && isDirectory(candidate, ctx)) {
				packageDir = candidate;
				break;
			}
			const parent = path.dirname(dir);
			if (parent === dir) break;
			dir = parent;
		}
		if (packageDir === undefined) return fail(`cannot find package '${packageName}'`);
		resolved = path.resolve(packageDir, subpath);
	}
	// A dependency's declarations embed what its package ships; only the project runs commands.
	if (declaresProducers(request) && importerPath.split(path.sep).includes("node_modules"))
		return fail("only the project's own modules may declare build or watch commands");
	return embedModuleId(
		canonicalEmbedDeclaration(
			request,
			resolved,
			(cwd) => path.resolve(path.dirname(importerPath), cwd ?? "."),
			logicalPath?.(request.specifier, resolved),
		),
	);
}

/**
 * Resolve a specifier to an absolute on-disk path (Node-style) or a `node:*` host
 * built-in. CommonJS bare built-ins are canonicalized before reaching this
 * resolver; ES module bare specifiers still use package resolution.
 */
function resolveSpecifier(
	specifier: string,
	importerPath: string,
	ctx: ResolveContext,
): ResolveResult {
	if (specifier.startsWith(FFI_SPECIFIER_PREFIX)) {
		const host = ctx.ffiModules.get(specifier);
		const configured = [...ctx.ffiModules.keys()].map((id) =>
			id.slice(FFI_SPECIFIER_PREFIX.length),
		);
		return host === undefined
			? {
					error: `unknown C library '${specifier}' (configured: ${configured.join(", ") || "none"})`,
					hard: true,
				}
			: { host };
	}
	if (specifier.startsWith("maligator:")) {
		const host = lookupHostModule(specifier);
		return host === undefined
			? {
					error: `unknown Maligator module '${specifier}' (supported native modules: ${PLATFORM_MODULES.filter(
						(module) => !module.internal,
					)
						.map((module) => module.id)
						.join(", ")})`,
					hard: true,
				}
			: { host };
	}
	if (isNodeSpecifier(specifier)) {
		const host = lookupHostModule(specifier);
		if (host) {
			return { host };
		}
		return {
			error:
				`unknown node built-in module '${specifier}' ` +
				`(supported: ${supportedHostModuleIds().join(", ")})`,
			hard: true,
		};
	}

	const importerDir = path.dirname(importerPath);
	try {
		if (isRelativeSpecifier(specifier) || path.isAbsolute(specifier)) {
			const base = path.isAbsolute(specifier)
				? specifier
				: path.resolve(importerDir, specifier);
			const resolved = probePath(base, ctx);
			return resolved ? { path: resolved } : { error: "no such file or directory" };
		}
		return specifier.startsWith("#")
			? resolvePackageImports(specifier, importerDir, ctx)
			: resolveBareSpecifier(specifier, importerDir, ctx);
	} catch (error) {
		if (error instanceof PackageResolutionError) return { error: error.message };
		throw error;
	}
}

/**
 * Resolve a path-like target: exact file, then extension probing, then as a
 * directory (package.json `exports`/`main` or an index file).
 */
function probePath(target: string, ctx: ResolveContext): string | null {
	if (isFile(target, ctx)) {
		return target;
	}

	for (const extension of RESOLVE_EXTENSIONS) {
		if (isFile(target + extension, ctx)) {
			return target + extension;
		}
	}

	if (isDirectory(target, ctx)) {
		return loadAsDirectory(target, ctx);
	}

	return null;
}

/** ESM directory imports use exports; relative CommonJS directories follow main and index. */
function loadAsDirectory(dir: string, ctx: ResolveContext): string | null {
	const pkg = readPackageJson(path.join(dir, "package.json"), ctx);
	if (
		pkg?.exports !== undefined &&
		pkg.exports !== null &&
		!ctx.conditions.has("require")
	) {
		const resolved = resolveExports(pkg.exports, ".", dir, ctx);
		return resolved !== null && isFile(resolved, ctx) ? resolved : null;
	}

	if (pkg && typeof pkg.main === "string") {
		const resolved = probePath(path.resolve(dir, pkg.main), ctx);
		if (resolved) {
			return resolved;
		}
	}

	for (const extension of RESOLVE_EXTENSIONS) {
		const indexFile = path.join(dir, `index${extension}`);
		if (isFile(indexFile, ctx)) {
			return indexFile;
		}
	}

	return null;
}

/** An invalid package configuration, target or specifier, reported as the import's error. */
class PackageResolutionError extends Error {}

/**
 * The directory of the package.json that scopes `dir`, if any. A `node_modules`
 * directory ends the walk, so a dependency never inherits its consumer's scope.
 */
function lookupPackageScope(dir: string, ctx: ResolveContext): string | null {
	for (;;) {
		if (path.basename(dir) === "node_modules") return null;
		if (isFile(path.join(dir, "package.json"), ctx)) return dir;
		const parent = path.dirname(dir);
		if (parent === dir) return null;
		dir = parent;
	}
}

/**
 * Where a package walk looks for `packageName` from `dir`. A directory named
 * `node_modules` gets no lookup of its own, as in Node's CommonJS `NODE_MODULES_PATHS`
 * and in Bun for both module kinds. No installer writes `node_modules/node_modules`,
 * so only a link back into the tree can fill it. Node's ES module resolver does look
 * there, but the link's real path names a package an outer walk step finds anyway.
 */
function packageLookupDirectory(dir: string, packageName: string): string | undefined {
	return path.basename(dir) === "node_modules"
		? undefined
		: path.join(dir, "node_modules", packageName);
}

/**
 * Resolve a bare specifier (`pkg` or `pkg/subpath`, scoped or not): a package
 * importing its own name through `exports` first, then `node_modules` upward from the
 * importing directory.
 */
function resolveBareSpecifier(
	specifier: string,
	importerDir: string,
	ctx: ResolveContext,
): ResolveResult {
	const { packageName, subpath } = splitBareSpecifier(specifier);

	const scope = lookupPackageScope(importerDir, ctx);
	const scopePackage =
		scope === null ? null : readPackageJson(path.join(scope, "package.json"), ctx);
	if (
		scope !== null &&
		scopePackage?.name === packageName &&
		scopePackage.exports !== undefined &&
		scopePackage.exports !== null
	) {
		const resolved = resolveExports(
			scopePackage.exports,
			subpath === "" ? "." : `./${subpath}`,
			scope,
			ctx,
		);
		return resolved === null
			? { error: `'${specifier}' is not exported by ${packageName}` }
			: checkedFile(resolved, specifier, ctx);
	}

	let dir = importerDir;
	for (;;) {
		const packageDir = packageLookupDirectory(dir, packageName);
		if (packageDir !== undefined && isDirectory(packageDir, ctx)) {
			const pkg = readPackageJson(path.join(packageDir, "package.json"), ctx);
			if (pkg?.exports !== undefined && pkg.exports !== null) {
				const resolved = resolveExports(
					pkg.exports,
					subpath === "" ? "." : `./${subpath}`,
					packageDir,
					ctx,
				);
				return resolved === null
					? { error: `'${specifier}' is not exported by ${packageName}` }
					: checkedFile(resolved, specifier, ctx);
			}
			const resolved =
				subpath === ""
					? loadAsDirectory(packageDir, ctx)
					: probePath(path.resolve(packageDir, subpath), ctx);
			if (resolved) {
				return { path: resolved };
			}
			return { error: `'${specifier}' is not exported by ${packageName}` };
		}

		const parent = path.dirname(dir);
		if (parent === dir) {
			return { error: `cannot find package '${packageName}'` };
		}
		dir = parent;
	}
}

/** A path an `exports` or `imports` target names, which is used without probing. */
function checkedFile(
	resolved: string,
	request: string,
	ctx: ResolveContext,
): ResolveResult {
	return ctx.importMeta || isFile(resolved, ctx)
		? { path: resolved }
		: { error: `cannot find module '${resolved}' for '${request}'` };
}

/**
 * Resolve a `#` specifier through the `imports` field of the importer's package
 * scope. A target may name a file in the package or another package.
 */
function resolvePackageImports(
	specifier: string,
	importerDir: string,
	ctx: ResolveContext,
): ResolveResult {
	if (
		specifier === "#" ||
		(ctx.importMeta ? specifier.endsWith("/") : specifier.startsWith("#/"))
	)
		return { error: `invalid package import specifier '${specifier}'` };
	const scope = lookupPackageScope(importerDir, ctx);
	const imports =
		scope === null
			? undefined
			: readPackageJson(path.join(scope, "package.json"), ctx)?.imports;
	if (scope !== null && isExportsObject(imports)) {
		const resolved = resolveImportsExports(specifier, imports, scope, true, ctx);
		if (resolved !== null && resolved !== undefined) {
			if (ctx.importMeta && typeof resolved !== "string") {
				const builtin = canonicalNodeBuiltinId(resolved.bare);
				if (builtin !== undefined) return { path: builtin };
			}
			return typeof resolved === "string"
				? checkedFile(resolved, specifier, ctx)
				: resolveBareSpecifier(resolved.bare, scope, ctx);
		}
	}
	return {
		error: `package import '${specifier}' is not defined${scope === null ? "" : ` by ${path.join(scope, "package.json")}`}`,
	};
}

/**
 * Split a bare specifier into its package name and the subpath within it.
 * Scoped packages (`@scope/name`) keep both leading segments as the name.
 */
function splitBareSpecifier(specifier: string): {
	packageName: string;
	subpath: string;
} {
	const segments = specifier.split("/");
	const nameSegmentCount = specifier.startsWith("@") ? 2 : 1;
	return {
		packageName: segments.slice(0, nameSegmentCount).join("/"),
		subpath: segments.slice(nameSegmentCount).join("/"),
	};
}

type ExportsField = string | null | Array<ExportsField> | { [key: string]: ExportsField };

type ExportsObject = Readonly<Record<string, ExportsField>>;

function isExportsObject(value: unknown): value is ExportsObject {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * PACKAGE_EXPORTS_RESOLVE: the file a subpath (`.` or `./name`) of a package with an
 * `exports` field maps to, or null when the package does not export it.
 */
function resolveExports(
	exportsField: ExportsField,
	subpath: string,
	packageDir: string,
	ctx: ResolveContext,
): string | null {
	const keys = isExportsObject(exportsField) ? Object.keys(exportsField) : [];
	const subpathKeys = keys.filter((key) => key.startsWith("."));
	if (subpathKeys.length !== 0 && subpathKeys.length !== keys.length)
		throw new PackageResolutionError(
			`invalid "exports" in ${path.join(packageDir, "package.json")}: keys mix subpaths and conditions`,
		);
	let resolved: string | { bare: string } | null | undefined;
	if (subpath === ".") {
		const main = !isExportsObject(exportsField)
			? exportsField
			: subpathKeys.length === 0
				? exportsField
				: exportsField["."];
		resolved =
			main === undefined ? null : resolveTarget(packageDir, main, null, false, ctx);
	} else if (isExportsObject(exportsField) && subpathKeys.length !== 0) {
		resolved = resolveImportsExports(subpath, exportsField, packageDir, false, ctx);
	}
	return typeof resolved === "string" ? resolved : null;
}

/** PATTERN_KEY_COMPARE: longer bases first, then longer keys. */
function comparePatternKeys(left: string, right: string): number {
	const leftBase = left.indexOf("*") + 1 || left.length;
	const rightBase = right.indexOf("*") + 1 || right.length;
	if (leftBase !== rightBase) return rightBase - leftBase;
	if (!left.includes("*")) return 1;
	if (!right.includes("*")) return -1;
	return right.length - left.length;
}

/**
 * PACKAGE_IMPORTS_EXPORTS_RESOLVE: an exact key, else the most specific single-`*`
 * pattern. The first matching pattern decides, even when its target is null.
 */
function resolveImportsExports(
	matchKey: string,
	matchObject: ExportsObject,
	packageDir: string,
	isImports: boolean,
	ctx: ResolveContext,
): string | { bare: string } | null | undefined {
	if (Object.hasOwn(matchObject, matchKey) && !matchKey.includes("*"))
		return resolveTarget(packageDir, matchObject[matchKey]!, null, isImports, ctx);
	const patterns = Object.keys(matchObject)
		.filter((key) => {
			const star = key.indexOf("*");
			return star !== -1 && star === key.lastIndexOf("*");
		})
		.sort(comparePatternKeys);
	for (const key of patterns) {
		const star = key.indexOf("*");
		const base = key.slice(0, star);
		const trailer = key.slice(star + 1);
		if (
			matchKey.startsWith(base) &&
			matchKey !== base &&
			(trailer.length === 0 ||
				(matchKey.endsWith(trailer) && matchKey.length >= key.length))
		)
			return resolveTarget(
				packageDir,
				matchObject[key]!,
				matchKey.slice(base.length, matchKey.length - trailer.length),
				isImports,
				ctx,
			);
	}
	return null;
}

/** Path segments a target or pattern match may not contain, after any leading `.`. */
function hasInvalidSegment(value: string): boolean {
	return value.split(/[/\\]/).some((segment) => {
		let decoded = segment;
		try {
			decoded = decodeURIComponent(segment);
		} catch {
			// An undecodable segment is not one of the reserved names.
		}
		return ["", ".", "..", "node_modules"].includes(decoded.toLowerCase());
	});
}

/**
 * PACKAGE_TARGET_RESOLVE: a file path, a bare specifier an `imports` target names, or
 * null for an explicitly unexported target. Undefined means no condition matched,
 * which lets an enclosing conditions object or fallback array continue.
 */
function resolveTarget(
	packageDir: string,
	target: ExportsField,
	patternMatch: string | null,
	isImports: boolean,
	ctx: ResolveContext,
): string | { bare: string } | null | undefined {
	if (typeof target === "string") {
		if (!target.startsWith("./")) {
			if (
				!isImports ||
				target.startsWith("../") ||
				target.startsWith("/") ||
				URL.canParse(target)
			)
				throw new InvalidPackageTarget(target, packageDir);
			return {
				bare: patternMatch === null ? target : target.replaceAll("*", () => patternMatch),
			};
		}
		if (hasInvalidSegment(target.slice(2)))
			throw new InvalidPackageTarget(target, packageDir);
		if (patternMatch !== null && hasInvalidSegment(patternMatch))
			throw new PackageResolutionError(
				`invalid subpath '${patternMatch}' for target '${target}' in ${path.join(packageDir, "package.json")}`,
			);
		const relative =
			patternMatch === null ? target : target.replaceAll("*", () => patternMatch);
		return ctx.importMeta
			? new URL(relative, pathToFileURL(packageDir + path.sep)).href
			: path.resolve(packageDir, relative);
	}
	if (Array.isArray(target)) {
		if (target.length === 0) return null;
		let last: InvalidPackageTarget | null | undefined;
		for (const candidate of target) {
			let resolved: string | { bare: string } | null | undefined;
			try {
				resolved = resolveTarget(packageDir, candidate, patternMatch, isImports, ctx);
			} catch (error) {
				if (!(error instanceof InvalidPackageTarget)) throw error;
				last = error;
				continue;
			}
			if (resolved === undefined) continue;
			if (resolved === null) {
				last = null;
				continue;
			}
			return resolved;
		}
		if (last instanceof InvalidPackageTarget) throw last;
		return last;
	}
	if (isExportsObject(target)) {
		const keys = Object.keys(target);
		if (keys.some((key) => /^(0|[1-9][0-9]*)$/.test(key)))
			throw new PackageResolutionError(
				`invalid package configuration ${path.join(packageDir, "package.json")}: conditions cannot be numeric keys`,
			);
		// Declaration order decides; unknown conditions are skipped, as in Node.
		for (const key of keys) {
			if (key !== "default" && !ctx.conditions.has(key)) continue;
			const resolved = resolveTarget(
				packageDir,
				target[key]!,
				patternMatch,
				isImports,
				ctx,
			);
			if (resolved !== undefined) return resolved;
		}
		return undefined;
	}
	if (target === null) return null;
	throw new InvalidPackageTarget(String(target), packageDir);
}

class InvalidPackageTarget extends PackageResolutionError {
	constructor(target: string, packageDir: string) {
		super(
			`invalid package target '${target}' in ${path.join(packageDir, "package.json")}`,
		);
	}
}

/**
 * Post-order DFS over static-import edges: dependencies before dependents, so
 * the entry comes last. Cyclic back-edges are skipped by the visited set.
 */
function computeEvaluationOrder(
	entry: string,
	modules: Map<string, ModuleRecord>,
): Array<string> {
	const visited = new Set<string>();
	const order: Array<string> = [];

	const visit = (modulePath: string) => {
		if (visited.has(modulePath)) {
			return;
		}
		visited.add(modulePath);

		for (const dependency of staticEdges(modulePath, modules)) {
			visit(dependency);
		}
		order.push(modulePath);
	};

	visit(entry);
	return order;
}

/**
 * Tarjan's strongly-connected-components over the static-import edges. Returns
 * only the components that form a cycle.
 */
function detectCycles(modules: Map<string, ModuleRecord>): Array<Array<string>> {
	let counter = 0;
	const index = new Map<string, number>();
	const lowLink = new Map<string, number>();
	const onStack = new Set<string>();
	const stack: Array<string> = [];
	const components: Array<Array<string>> = [];

	const strongConnect = (node: string) => {
		index.set(node, counter);
		lowLink.set(node, counter);
		counter++;
		stack.push(node);
		onStack.add(node);

		for (const next of staticEdges(node, modules)) {
			if (!index.has(next)) {
				strongConnect(next);
				lowLink.set(node, Math.min(lowLink.get(node)!, lowLink.get(next)!));
			} else if (onStack.has(next)) {
				lowLink.set(node, Math.min(lowLink.get(node)!, index.get(next)!));
			}
		}

		if (lowLink.get(node) === index.get(node)) {
			const component: Array<string> = [];
			let member: string;
			do {
				member = stack.pop()!;
				onStack.delete(member);
				component.push(member);
			} while (member !== node);
			components.push(component);
		}
	};

	for (const modulePath of modules.keys()) {
		if (!index.has(modulePath)) {
			strongConnect(modulePath);
		}
	}

	return components.filter(
		(component) =>
			component.length > 1 ||
			(component.length === 1 &&
				staticEdges(component[0]!, modules).includes(component[0]!)),
	);
}

/**
 * The resolved static-import dependencies of a module (excludes dynamic
 * `import()`, which does not affect evaluation order).
 */
function staticEdges(
	modulePath: string,
	modules: Map<string, ModuleRecord>,
): Array<string> {
	const record = modules.get(modulePath);
	if (!record) {
		return [];
	}

	const edges: Array<string> = [];
	for (const dependency of record.dependencies) {
		if (
			dependency.kind !== "dynamic" &&
			dependency.kind !== "worker" &&
			dependency.kind !== "deferred-import" &&
			dependency.resolvedPath
		) {
			edges.push(dependency.resolvedPath);
		}
	}
	return edges;
}

interface PackageJson {
	name?: string;
	type?: string;
	main?: string;
	exports?: ExportsField;
	imports?: ExportsField;
}

function readPackageJson(
	packageJsonPath: string,
	ctx: ResolveContext,
): PackageJson | null {
	// The identity observation makes a memoized load depend on this file's contents.
	if (!isFile(packageJsonPath, ctx)) return null;
	const identity = observe("json", packageJsonPath, ctx);
	if (identity === "-") return null;
	const cache = ctx.packageJsonCache;
	if (cache.has(packageJsonPath)) {
		return cache.get(packageJsonPath)!;
	}

	const retained = ctx.retainedPackageJsons?.get(packageJsonPath);
	let parsed: PackageJson | null = null;
	if (retained?.identity === identity) {
		parsed = retained.parsed as PackageJson | null;
	} else {
		try {
			parsed = JSON.parse(readFileSync(packageJsonPath, "utf-8")) as PackageJson;
		} catch {
			parsed = null;
		}
		ctx.retainedPackageJsons?.set(packageJsonPath, { identity, parsed });
	}

	cache.set(packageJsonPath, parsed);
	return parsed;
}

type ObservationKind = "kind" | "json" | "link";

function observationKind(key: string): ObservationKind {
	return key.startsWith("json") ? "json" : key.startsWith("link") ? "link" : "kind";
}

function statObservation(kind: ObservationKind, target: string): string {
	if (kind === "link")
		return lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink() === true
			? readlinkSync(target)
			: "-";
	const stats = statSync(target, { throwIfNoEntry: false });
	if (stats === undefined) return "-";
	if (kind === "json") {
		return `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeMs}:${stats.ctimeMs}`;
	}
	return stats.isFile() ? "f" : stats.isDirectory() ? "d" : "o";
}

/** Validate a resolver observation without loading or parsing its module graph. */
export function moduleResolutionInputUnchanged(input: unknown): boolean {
	if (
		!Array.isArray(input) ||
		input.length !== 2 ||
		typeof input[0] !== "string" ||
		typeof input[1] !== "string" ||
		(!input[0].startsWith("kind\0") &&
			!input[0].startsWith("json\0") &&
			!input[0].startsWith("link\0"))
	)
		return false;
	let current: string;
	try {
		current = statObservation(observationKind(input[0]), input[0].slice(5));
	} catch {
		current = "-";
	}
	return current === input[1];
}

/**
 * The observations a check of `files` as unchanged regular files does not already
 * prove. Such a check proves each file's kind, stands in for its identity by
 * comparing its contents, and, since its path resolved, proves each ancestor is a
 * directory. It also stands in for the absence of a link at each of those paths:
 * a module's file is named by its real path, and a link that later replaces the
 * file or a directory above it with the same contents changes only the path the
 * module reports, until a content change rebuilds it. Checking every directory
 * for that would cost a warm build a system call per directory of its modules.
 */
export function resolutionInputsBeyondFiles(
	inputs: ReadonlyArray<ModuleResolutionInput>,
	files: Iterable<string>,
): Array<ModuleResolutionInput> {
	const checked = new Set(files);
	const directories = new Set<string>();
	for (const file of checked) {
		for (let directory = path.dirname(file); !directories.has(directory);) {
			directories.add(directory);
			const parent = path.dirname(directory);
			if (parent === directory) break;
			directory = parent;
		}
	}
	const links = new Map<string, string>();
	for (const [key, observation] of inputs)
		if (observationKind(key) === "link") links.set(key.slice(5), observation);
	// A path reached through links stands for its real path while those links hold,
	// and every link with a target stays an observation. A checked file or a directory
	// above one counts as no link, as its own `link` observation would.
	const real = (target: string) =>
		links.size === 0
			? target
			: (resolveLinks(
					target,
					(component) =>
						links.get(component) ??
						(checked.has(component) || directories.has(component) ? "-" : undefined),
				) ?? target);
	return inputs.filter(([key, observation]) => {
		const target = key.slice(5);
		switch (observationKind(key)) {
			case "json":
				return !checked.has(real(target));
			case "kind":
				return observation === "f"
					? !checked.has(real(target))
					: observation !== "d" || !directories.has(real(target));
			case "link":
				return observation !== "-" || (!checked.has(target) && !directories.has(target));
		}
	});
}

/**
 * Probes that found nothing, under the deepest existing directory on their paths
 * that has no entry for the probe's next component. While that directory keeps its
 * identity, no entry was added, removed or renamed there, so every probe still
 * finds nothing; a changed directory falls back to the probes themselves.
 */
export type AbsentProbes = readonly [
	directory: string,
	dev: number,
	ino: number,
	mtimeMs: number,
	ctimeMs: number,
	probes: ReadonlyArray<string>,
];

/**
 * How long a directory must have been unchanged before a compilation started for its
 * identity to vouch for probes made during it. An entry added in the same timestamp
 * tick as the identity was read can leave the identity unchanged (racy git), and
 * some filesystems keep 2 s timestamps or run on another machine's clock.
 */
const ABSENT_PROBE_SETTLE_MS = 3_000;

/**
 * Group the missed `kind` probes among `inputs` into `AbsentProbes`. A directory
 * whose timestamps are not older than `walkStartedAt` by the settle margin, or a
 * probe whose path has an entry at its first missing component (a dangling link,
 * or a file standing in for a directory), stays an individual observation.
 *
 * A probe that one of the `previous` groups holds keeps that group while its
 * directory has the recorded identity: the entry check made when the group formed
 * still holds for an unchanged directory, so only the directory needs a stat.
 */
export function groupAbsentProbes(
	inputs: ReadonlyArray<ModuleResolutionInput>,
	walkStartedAt: number,
	previous: ReadonlyArray<unknown> = [],
): { inputs: Array<ModuleResolutionInput>; absent: Array<AbsentProbes> } {
	const settledBefore = walkStartedAt - ABSENT_PROBE_SETTLE_MS;
	const previousGroups = new Map<string, AbsentProbes>();
	for (const group of previous)
		if (isAbsentProbes(group))
			for (const probe of group[5]) previousGroups.set(probe, group);
	const directories = new Map<string, Stats | undefined>();
	const directoryStats = (directory: string) => {
		if (!directories.has(directory)) {
			let stats: Stats | undefined;
			try {
				stats = statSync(directory, { throwIfNoEntry: false });
			} catch {
				stats = undefined;
			}
			directories.set(directory, stats?.isDirectory() === true ? stats : undefined);
		}
		return directories.get(directory);
	};
	const entries = new Map<string, boolean>();
	const hasEntry = (file: string) => {
		let found = entries.get(file);
		if (found === undefined) {
			try {
				found = lstatSync(file, { throwIfNoEntry: false }) !== undefined;
			} catch {
				found = true;
			}
			entries.set(file, found);
		}
		return found;
	};
	const kept: Array<ModuleResolutionInput> = [];
	const groups = new Map<string, Array<string>>();
	for (const input of inputs) {
		const [key, observation] = input;
		if (observation !== "-" || observationKind(key) !== "kind") {
			kept.push(input);
			continue;
		}
		const probe = key.slice(5);
		const group = previousGroups.get(probe);
		const carried =
			group !== undefined && sameDirectory(directoryStats(group[0]), group)
				? group[0]
				: undefined;
		let missing = probe;
		let directory = carried ?? path.dirname(probe);
		if (carried === undefined)
			while (directory !== missing && directoryStats(directory) === undefined) {
				missing = directory;
				directory = path.dirname(directory);
			}
		const stats = directory === missing ? undefined : directoryStats(directory);
		if (
			stats === undefined ||
			stats.mtimeMs >= settledBefore ||
			stats.ctimeMs >= settledBefore ||
			(carried === undefined && hasEntry(missing))
		) {
			kept.push(input);
			continue;
		}
		let probes = groups.get(directory);
		if (probes === undefined) groups.set(directory, (probes = []));
		probes.push(probe);
	}
	return {
		inputs: kept,
		absent: [...groups].map(([directory, probes]) => {
			const { dev, ino, mtimeMs, ctimeMs } = directories.get(directory)!;
			return [directory, dev, ino, mtimeMs, ctimeMs, probes];
		}),
	};
}

function isAbsentProbes(value: unknown): value is AbsentProbes {
	if (!Array.isArray(value) || value.length !== 6) return false;
	const record: Array<unknown> = value;
	const [directory, dev, ino, mtimeMs, ctimeMs, probes] = record;
	return (
		typeof directory === "string" &&
		[dev, ino, mtimeMs, ctimeMs].every((field) => typeof field === "number") &&
		Array.isArray(probes) &&
		probes.every((probe: unknown) => typeof probe === "string")
	);
}

function sameDirectory(
	stats: Stats | undefined,
	[, dev, ino, mtimeMs, ctimeMs]: AbsentProbes,
): boolean {
	return (
		stats?.isDirectory() === true &&
		stats.dev === dev &&
		stats.ino === ino &&
		stats.mtimeMs === mtimeMs &&
		stats.ctimeMs === ctimeMs
	);
}

/** Validate an `AbsentProbes` record without loading or parsing its module graph. */
export function absentProbesUnchanged(value: unknown): boolean {
	if (!Array.isArray(value) || value.length !== 6) return false;
	const record: Array<unknown> = value;
	const [directory, dev, ino, mtimeMs, ctimeMs, probes] = record;
	if (typeof directory !== "string" || !Array.isArray(probes)) return false;
	let stats: Stats | undefined;
	try {
		stats = statSync(directory, { throwIfNoEntry: false });
	} catch {
		stats = undefined;
	}
	if (
		stats?.isDirectory() === true &&
		stats.dev === dev &&
		stats.ino === ino &&
		stats.mtimeMs === mtimeMs &&
		stats.ctimeMs === ctimeMs
	)
		return true;
	return probes.every(
		(probe: unknown) =>
			typeof probe === "string" &&
			moduleResolutionInputUnchanged([`kind\0${probe}`, "-"]),
	);
}

/**
 * What resolution sees of a path, observed once per walk. A module being analysed
 * records every observation, cached or not, so its memoized load stays valid
 * exactly while they all repeat.
 */
function observe(kind: ObservationKind, target: string, ctx: ResolveContext): string {
	const key = `${kind}\0${target}`;
	let observation = ctx.observed.get(key);
	if (observation === undefined) {
		try {
			observation = statObservation(kind, target);
		} catch {
			observation = "-";
		}
		ctx.observed.set(key, observation);
	}
	ctx.recording?.set(key, observation);
	return observation;
}

/** Node's `ELOOP` bound: more links than this on one path is a cycle. */
const MAX_LINKS_PER_PATH = 40;

/**
 * Resolve the links in an absolute path one component at a time, as Node's
 * `fs.realpathSync` does, so letter case stays as written. `linkAt` gives a
 * component's link target, `-` for none, or undefined when it is unknown, which
 * leaves the whole path unresolved, as does a cycle.
 */
function resolveLinks(
	file: string,
	linkAt: (component: string) => string | undefined,
): string | undefined {
	let real = path.parse(file).root;
	const pending = file.slice(real.length).split(path.sep).reverse();
	let links = 0;
	while (pending.length > 0) {
		const component = pending.pop()!;
		if (component === "" || component === ".") continue;
		if (component === "..") {
			real = path.dirname(real);
			continue;
		}
		const next = path.join(real, component);
		const target = linkAt(next);
		if (target === undefined) return undefined;
		if (target === "-") {
			real = next;
			continue;
		}
		if (++links > MAX_LINKS_PER_PATH) return undefined;
		// A relative target resolves from the link's directory, which is already real.
		let rest = target;
		if (path.isAbsolute(target)) {
			real = path.parse(target).root;
			rest = target.slice(real.length);
		}
		pending.push(...rest.split(path.sep).reverse());
	}
	return real;
}

/**
 * The identity of an existing module file: its real path, as Node's CommonJS and ES
 * module resolvers give unless `--preserve-symlinks` is set. A package reached
 * through several links (pnpm's store, `npm link`, workspaces) is then one
 * instance, and its own imports and package scope resolve from where its files
 * are, which pnpm's layout relies on. A missing file keeps the path it was named by.
 *
 * Each component is a `link` observation, shared by every module below it, so a
 * retargeted link is a resolution change and a warm build checks one link per
 * package rather than one real path per module.
 */
function realModulePath(file: string, ctx: ResolveContext): string {
	if (!isFile(file, ctx)) return file;
	const recording = ctx.recording;
	const walked: Array<[component: string, target: string]> = [];
	ctx.recording = undefined;
	let real: string | undefined;
	try {
		real = resolveLinks(file, (component) => {
			const target = observe("link", component, ctx);
			walked.push([component, target]);
			return target;
		});
	} finally {
		ctx.recording = recording;
	}
	// A memoized load assumes what a cached build's file check does: a directory on
	// the real path stays no link.
	for (const [component, target] of walked)
		if (target !== "-" || real === undefined || !isWithinDirectory(real, component))
			recording?.set(`link\0${component}`, target);
	return real ?? file;
}

function isWithinDirectory(file: string, directory: string): boolean {
	return file === directory || file.startsWith(directory + path.sep);
}

function isFile(target: string, ctx: ResolveContext): boolean {
	return observe("kind", target, ctx) === "f";
}

function isDirectory(target: string, ctx: ResolveContext): boolean {
	return observe("kind", target, ctx) === "d";
}

/**
 * Blank out a leading hashbang line (`#!...`) with spaces, preserving source
 * length so AST offsets stay accurate.
 */
function blankHashbang(source: string): string {
	if (!source.startsWith("#!")) {
		return source;
	}
	const newline = source.indexOf("\n");
	const end = newline === -1 ? source.length : newline;
	return " ".repeat(end) + source.slice(end);
}

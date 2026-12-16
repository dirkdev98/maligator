import type { ESTree } from "meriyah";
import type { FfiDirectEntry } from "../../build-config-values.ts";
import type { PlatformData } from "../../platform/catalog.ts";
import { staticMemberKey } from "./builtin-module-loads.ts";
import { detectCjsExports } from "./cjs-exports.ts";
import type { CjsExportInfo } from "./cjs-exports.ts";
import { ESTREE_STOP, traverseEstree } from "./estree-traversal.ts";
import {
	BUFFER_INSTALLER_SYMBOL,
	HOST_GLOBAL_INSTALLERS,
	isHostGlobal,
	PROCESS_ENV_INSTALLER,
	PROCESS_INSTALLER_SYMBOL,
	unsupportedHostApi,
} from "./host-modules.ts";
import { staticModuleClosure } from "./module-closure.ts";
import { moduleDependencyKey, moduleImportType } from "./module-import-type.ts";
import type { ModuleImportType } from "./module-import-type.ts";
import type { Binding, SemanticFile, SemanticProgram } from "./semantic-analysis.ts";
import { SyntaxDiagnostic } from "./syntax-diagnostic.ts";

/**
 * The linker: cross-module binding resolution for ES modules.
 *
 * Each module is analyzed independently (its own scopes + bindings). The linker
 * connects them: it builds every module's export table, resolves each import to
 * the binding it ultimately refers to (following re-exports and `export *`), and
 * then ALIASES the import — every usage of an imported local name is rewritten,
 * in the importing file's `nodeToBinding`, to point at the *exporting* module's
 * binding.
 *
 * Because IR storage is keyed by `Binding` identity and module-top-level
 * bindings are global slots (the shared arena), aliasing means an import and its
 * export share one slot: this is Rollup-style scope hoisting, and live bindings
 * fall out for free (a reassignment in the exporter is observed by importers).
 *
 * ESM → CommonJS interop is also resolved here: an `import` or re-export from a
 * CJS module is recorded in `cjsImports` (not aliased) for lowering to
 * initialize from `require(...)`. Cycle TDZ remains deferred.
 */

export interface ModuleLinkage {
	/** Original import bindings retained by eval scopes, resolved to live exporter storage. */
	importBindingTargets: Map<Binding, Binding>;

	/**
	 * Synthetic bindings created to hold a module's anonymous `export default`
	 * value, keyed by module path. ir.ts stores the compiled default value into
	 * these. Named default exports resolve to the named binding instead and do
	 * not appear here.
	 */
	moduleDefaultBinding: Map<string, Binding>;

	/**
	 * `import * as ns` namespace objects to build, keyed by the importing
	 * module's path. Each carries the local binding to store the object into and
	 * the (sorted) exported names with the exporter binding each reads live.
	 */
	namespaceImports: Map<
		string,
		Array<{
			binding: Binding;
			module: string;
			deferred: boolean;
			exports: Array<{ name: string; exporter: Binding }>;
		}>
	>;

	/** Export tables for module namespace objects keyed by exported module path. */
	moduleNamespaces: Map<string, Array<{ name: string; exporter: Binding }>>;

	/**
	 * ESM → CommonJS interop. An `import` whose specifier resolves to a CommonJS
	 * module cannot alias an exporter binding (the CJS module has none); instead
	 * the importing module initializes the local binding from `require(cjsPath)`:
	 * default = `module.exports`, named = `module.exports[name]`, namespace =
	 * `module.exports` itself. Keyed by importing module path.
	 */
	cjsImports: Map<
		string,
		Array<{
			binding: Binding;
			cjsPath: string;
			kind: "default" | "named" | "namespace";
			name?: string;
			/** For `namespace`: the statically-detected member names to expose. */
			names?: Array<string>;
		}>
	>;

	/**
	 * Host built-in (`node:*`) modules reachable in the graph, each with the
	 * synthetic immutable global bindings backing its declared exports. Importers
	 * alias to these bindings like any exporter, so host reads compile to ordinary
	 * LOAD_GLOBAL slots (no new opcode); ir.ts resolves the bindings that ended up
	 * used to their slots to build the per-program install manifest. Empty unless
	 * a `node:*` module is imported. `default` is present only for a module whose
	 * spec declares a default export.
	 */
	hostModules: Array<{
		specifier: string;
		installer: string;
		exports: Array<{
			name: string;
			binding: Binding;
			constant?: PlatformData;
			data?: PlatformData;
			direct?: FfiDirectEntry;
		}>;
	}>;

	/**
	 * Node globals installed with `process`, when the program reads `process`,
	 * `TextEncoder`, or `TextDecoder` as a free global. The
	 * binding remains unresolved so reads and writes retain ordinary global-object
	 * semantics; this marker only statically retains the native installer.
	 * Undefined when these globals are unused or shadowed by locals. See {@link PROCESS_INSTALLER_SYMBOL}.
	 */
	hostProcess?: { installer: string };

	/** Whether calls through the global console may require Node's formatter. */
	consoleHooks: boolean;

	/** The free global `Buffer`, backed by the `node:buffer` module installer. */
	hostBuffer?: { installer: string };

	/**
	 * Installers of {@link HOST_GLOBAL_INSTALLERS} whose globals the program names,
	 * for example `performance`, `crypto` or `BroadcastChannel`, or that a read of
	 * the global object the compiler cannot follow may need.
	 */
	hostGlobalInstallers: Array<string>;

	/** Global object reads requiring retention. Null means the whole object is observable. */
	globalObjectReads: Map<ESTree.Identifier, string | null>;

	/** Direct String API callees whose first argument cannot be a RegExp. */
	nonRegExpStringCallees: Set<ESTree.Node>;

	/** Statically detected `module.exports` names of a CommonJS module, sorted. */
	commonJsExportNames: (modulePath: string) => ReadonlyArray<string>;

	/**
	 * Modules the entry reaches only through `import()` that cannot be loaded or
	 * linked, with the SyntaxError an `import()` of them rejects with. They are not
	 * compiled; a module the entry imports statically fails the build instead.
	 */
	failedModules: Map<string, SyntaxDiagnostic>;
}

type ExportEntry =
	// A binding declared in this module.
	| { kind: "local"; binding: Binding }
	// `export { x as y } from "m"` — y resolves to m's export x.
	| { kind: "indirect"; module: string; name: string };

interface ModuleExports {
	named: Map<string, ExportEntry>;
	/** Modules star-re-exported via `export * from "m"`. */
	stars: Array<string>;
}

/**
 * Link the modules of a (multi-module) program. Mutates each file's
 * `nodeToBinding` to alias imported names to their exporter bindings. A
 * single-module program needs no linking.
 */
export function linkModules(
	program: SemanticProgram,
	lockedGlobalReflectGet = false,
): ModuleLinkage {
	const linkage: ModuleLinkage = {
		importBindingTargets: new Map(),
		moduleDefaultBinding: new Map(),
		namespaceImports: new Map(),
		moduleNamespaces: new Map(),
		cjsImports: new Map(),
		hostModules: [],
		hostGlobalInstallers: [],
		globalObjectReads: new Map(),
		nonRegExpStringCallees: new Set(),
		commonJsExportNames: () => [],
		failedModules: new Map(),
		hostProcess: undefined,
		consoleHooks: false,
		hostBuffer: undefined,
	};

	const graph = program.graph;
	const target = graph?.execution?.target;
	const wasmTarget = target?.platform === "wasi" ? target.triple : undefined;
	// Keep this size optimization to standalone modules. Changing which runtime
	// components link can shift hot code and data in applications with dependencies.
	const followReflectGet =
		lockedGlobalReflectGet &&
		wasmTarget === undefined &&
		graph?.modules.get(graph.entry)?.dependencies.length === 0;
	const members = collectGlobalAndStringMemberUses(
		program,
		linkage,
		wasmTarget,
		followReflectGet,
	);
	if (!graph) {
		return linkage;
	}
	const staticModules = staticModuleClosure(graph.modules, graph.entry);
	for (const [modulePath, record] of graph.modules)
		if (record.loadError !== undefined)
			linkage.failedModules.set(modulePath, record.loadError);
	const fail = (modulePath: string, diagnostic: SyntaxDiagnostic) => {
		if (staticModules.has(modulePath)) throw diagnostic;
		if (!linkage.failedModules.has(modulePath))
			linkage.failedModules.set(modulePath, diagnostic);
	};

	// Note: we link even a single-module graph — a module can import itself
	// (`export default x; import d from "./self"`), which still needs aliasing
	// and default-binding synthesis.

	// specifier -> resolved module path, per module.
	const specifierToPath = new Map<string, Map<string, string>>();
	for (const [path, record] of graph.modules) {
		const map = new Map<string, string>();
		for (const dependency of record.dependencies) {
			if (dependency.specifier !== null && dependency.resolvedPath !== null) {
				map.set(
					moduleDependencyKey(dependency.specifier, dependency.importType),
					dependency.resolvedPath,
				);
			}
		}
		specifierToPath.set(path, map);
	}

	const goalOf = (path: string) => graph.modules.get(path)?.goal;

	const resolveDependency = (
		file: SemanticFile,
		source: ESTree.Literal,
		importType: ModuleImportType | undefined,
		allowCommonJs = false,
	): string => {
		const specifier = literalValue(source);
		const path = specifierToPath
			.get(file.path)
			?.get(moduleDependencyKey(specifier, importType));
		if (!path) {
			throw new Error(`Linker: '${specifier}' is not a dependency of ${file.path}`);
		}
		// `import` from CommonJS is interop (handled by the caller); re-exporting
		// from CommonJS is not supported yet.
		if (!allowCommonJs && goalOf(path) === "cjs") {
			throw new Error(
				`Linker: '${specifier}' resolves to a CommonJS module (${path}); ` +
					`re-exporting from CommonJS is not supported yet`,
			);
		}
		return path;
	};

	const recordCjsImport = (
		file: SemanticFile,
		binding: Binding,
		cjsPath: string,
		entry: {
			kind: "default" | "named" | "namespace";
			name?: string;
			names?: Array<string>;
		},
	) => {
		const list = linkage.cjsImports.get(file.path) ?? [];
		list.push({ binding, cjsPath, ...entry });
		linkage.cjsImports.set(file.path, list);
	};

	// `export … from "cjs"` has no exporter binding to alias, so synthesize one
	// the re-exporting module initializes from `require(cjs)[localName]` (default
	// = module.exports). Importers then alias to this synthetic binding normally.
	const cjsReexportBinding = (
		file: SemanticFile,
		cjsPath: string,
		localName: string,
	): Binding => {
		const binding: Binding = {
			kind: "const",
			name: `*cjs-reexport:${localName}*`,
			usageNodes: [],
			scopedTo: "global",
		};
		recordCjsImport(
			file,
			binding,
			cjsPath,
			localName === "default" ? { kind: "default" } : { kind: "named", name: localName },
		);
		return binding;
	};

	// Memoized static export-name detection for a CommonJS module.
	const fileByPath = new Map(program.files.map((file) => [file.path, file]));
	const exportInfoCache = new Map<string, CjsExportInfo>();
	const cjsExportInfo = (cjsPath: string): CjsExportInfo => {
		let info = exportInfoCache.get(cjsPath);
		const external = graph.modules.get(cjsPath)?.external;
		if (!info && external !== undefined) {
			info = {
				names: new Set(external.exports),
				complete: false,
				reassignsModuleExports: false,
				reexports: new Set<string>(),
			};
			exportInfoCache.set(cjsPath, info);
		}
		if (!info) {
			const ast = fileByPath.get(cjsPath)?.ast;
			info = ast
				? detectCjsExports(ast)
				: {
						names: new Set<string>(),
						complete: false,
						reassignsModuleExports: false,
						reexports: new Set<string>(),
					};
			// Cache before following re-exports so cycles terminate with the names
			// collected so far, as cjs-module-lexer-style discovery does.
			exportInfoCache.set(cjsPath, info);
			for (const specifier of info.reexports) {
				const target = specifierToPath.get(cjsPath)?.get(specifier);
				if (!target) {
					continue;
				}
				const host = graph.modules.get(target)?.host;
				if (host) {
					for (const name of host.named) info.names.add(name);
				} else if (goalOf(target) === "cjs") {
					for (const name of cjsExportInfo(target).names) info.names.add(name);
				}
			}
		}
		return info;
	};

	linkage.commonJsExportNames = (modulePath) =>
		[...cjsExportInfo(modulePath).names].sort();

	// import binding -> where it imports from. Lets resolveExport follow a
	// re-exported import (`import {x} from "a"; export {x};`).
	const importInfo = new Map<Binding, { module: string; name: string }>();
	// Collected for the aliasing pass: importing file, local import binding,
	// and the (source module, imported name) it points at.
	const importsToAlias: Array<{
		file: SemanticFile;
		binding: Binding;
		module: string;
		name: string;
	}> = [];
	// `import * as ns` to resolve once all export tables exist.
	const namespaceToResolve: Array<{
		file: SemanticFile;
		binding: Binding;
		module: string;
		deferred: boolean;
	}> = [];
	// ResolveExport compares namespace re-exports by their target module, not by
	// each importing module's local binding identity. Canonicalize those bindings
	// so two `import * as ns` declarations for the same module remain unambiguous.
	const namespaceTarget = new Map<Binding, string>();
	const canonicalNamespaceBinding = new Map<string, Binding>();
	const recordNamespaceImport = (
		file: SemanticFile,
		binding: Binding,
		module: string,
		deferred: boolean,
	) => {
		namespaceToResolve.push({ file, binding, module, deferred });
		namespaceTarget.set(binding, module);
		if (!canonicalNamespaceBinding.has(module)) {
			canonicalNamespaceBinding.set(module, binding);
		}
	};

	const exportsByModule = new Map<string, ModuleExports>();

	// Host virtual modules (`node:*`) carry no user source, so Phase A (which scans
	// program.files) never sees them. Register their declared exports here as
	// synthetic immutable global bindings: importers alias to these like any
	// exporter — so a host read compiles to an ordinary LOAD_GLOBAL, no new opcode —
	// and ir.ts resolves the bindings that survive dead-code elimination to their
	// slots to build the per-program install manifest. Only host modules actually
	// reached by the graph are present, so an unimported built-in adds nothing.
	for (const [modulePath, record] of graph.modules) {
		if (!record.host) {
			continue;
		}
		const spec = record.host;
		const moduleExports: ModuleExports = { named: new Map(), stars: [] };
		const exportBindings: Array<{
			name: string;
			binding: Binding;
			constant?: PlatformData;
			data?: PlatformData;
			direct?: FfiDirectEntry;
		}> = [];
		const declareHostExport = (name: string) => {
			const binding: Binding = {
				kind: "const",
				name: `*host:${spec.id}:${name}*`,
				usageNodes: [],
				scopedTo: "global",
				// Aliased-to like an import: no TDZ slot of its own — the installer
				// fills the slot before execution (unfilled reads see undefined).
				imported: true,
			};
			moduleExports.named.set(name, { kind: "local", binding });
			exportBindings.push({
				name,
				binding,
				...(spec.constants !== undefined && Object.hasOwn(spec.constants, name)
					? { constant: spec.constants[name]! }
					: {}),
				...(spec.installData !== undefined && Object.hasOwn(spec.installData, name)
					? { data: spec.installData[name]! }
					: {}),
				...(spec.direct !== undefined && Object.hasOwn(spec.direct, name)
					? { direct: spec.direct[name]! }
					: {}),
			});
		};
		for (const name of spec.named) {
			declareHostExport(name);
		}
		if (spec.hasDefault) {
			declareHostExport("default");
		}
		exportsByModule.set(modulePath, moduleExports);
		linkage.hostModules.push({
			specifier: spec.id,
			installer: spec.installer,
			exports: exportBindings,
		});
	}

	// Modules of earlier images export synthetic bindings importers alias like any
	// exporter. Their slots stay unwritten here: the loader aliases each to the slot
	// the owning image publishes, which keeps the binding live.
	for (const [modulePath, record] of graph.modules) {
		if (record.external === undefined || record.goal === "cjs") continue;
		const moduleExports: ModuleExports = { named: new Map(), stars: [] };
		for (const name of record.external.exports) {
			moduleExports.named.set(name, {
				kind: "local",
				binding: {
					kind: "let",
					name: `*external:${modulePath}:${name}*`,
					usageNodes: [],
					scopedTo: "global",
					imported: true,
					external: { module: modulePath, name },
				},
			});
		}
		exportsByModule.set(modulePath, moduleExports);
	}

	// --- Phase A: scan exports + imports of every module ---
	for (const file of program.files) {
		const moduleExports: ModuleExports = { named: new Map(), stars: [] };
		exportsByModule.set(file.path, moduleExports);

		const topBinding = (name: string) => lookupTopLevelBinding(file, name);

		for (const statement of file.ast.body) {
			switch (statement.type) {
				case "ImportDeclaration": {
					const module = resolveDependency(
						file,
						statement.source,
						moduleImportType(statement),
						true,
					);
					if (statement.phase === "source") {
						// Only a host module (such as WebAssembly) has a module source;
						// GetModuleSource of a source text module throws a SyntaxError.
						fail(
							file.path,
							new SyntaxDiagnostic(
								"resolution",
								`Linker: ${module} is a source text module, which has no module source (source-phase import in ${file.path})`,
							),
						);
						continue;
					}
					const moduleIsCommonJs = goalOf(module) === "cjs";
					for (const specifier of statement.specifiers) {
						const binding = file.nodeToBinding.get(specifier.local);
						if (specifier.type === "ImportNamespaceSpecifier") {
							// `import * as ns` — a namespace object, built once all
							// export tables exist (Phase B). Not aliased.
							if (binding) {
								if (moduleIsCommonJs) {
									recordCjsImport(file, binding, module, {
										kind: "namespace",
										names: [...cjsExportInfo(module).names].sort(),
									});
								} else {
									recordNamespaceImport(
										file,
										binding,
										module,
										statement.phase === "defer",
									);
								}
							}
							continue;
						}
						const isDefault = specifier.type === "ImportDefaultSpecifier";
						const name = isDefault ? "default" : specifierName(specifier.imported);
						if (!binding) {
							continue;
						}
						if (moduleIsCommonJs) {
							// ESM → CJS: default = module.exports, named = module.exports[name].
							recordCjsImport(
								file,
								binding,
								module,
								isDefault ? { kind: "default" } : { kind: "named", name },
							);
						} else {
							importInfo.set(binding, { module, name });
							importsToAlias.push({ file, binding, module, name });
						}
					}
					break;
				}
				case "ExportNamedDeclaration": {
					if (statement.declaration) {
						for (const name of boundNames(statement.declaration)) {
							const binding = topBinding(name);
							if (binding) {
								moduleExports.named.set(name, { kind: "local", binding });
							}
						}
					} else if (statement.source) {
						const module = resolveDependency(
							file,
							statement.source,
							moduleImportType(statement),
							true,
						);
						const moduleIsCommonJs = goalOf(module) === "cjs";
						for (const specifier of statement.specifiers) {
							const localName = specifierName(specifier.local);
							if (moduleIsCommonJs) {
								moduleExports.named.set(specifierName(specifier.exported), {
									kind: "local",
									binding: cjsReexportBinding(file, module, localName),
								});
							} else {
								moduleExports.named.set(specifierName(specifier.exported), {
									kind: "indirect",
									module,
									name: localName,
								});
							}
						}
					} else {
						for (const specifier of statement.specifiers) {
							const binding = topBinding(specifierName(specifier.local));
							if (binding) {
								moduleExports.named.set(specifierName(specifier.exported), {
									kind: "local",
									binding,
								});
							}
						}
					}
					break;
				}
				case "ExportDefaultDeclaration": {
					moduleExports.named.set(
						"default",
						resolveDefaultExport(statement, file, linkage),
					);
					break;
				}
				case "ExportAllDeclaration": {
					const module = resolveDependency(
						file,
						statement.source,
						moduleImportType(statement),
						true,
					);
					if (statement.exported) {
						// `export * as ns from "mod"` (16.2.3.7): `ns` is a local export
						// bound to mod's module namespace object. Synthesize a global
						// binding, build the namespace into it in this module's prologue
						// (reusing the `import * as` machinery), and register `ns` as a
						// local export of it.
						const nsName = specifierName(statement.exported);
						const nsBinding: Binding = {
							kind: "const",
							name: `*star-as:${nsName}*`,
							declarationNode: statement,
							usageNodes: [],
							scopedTo: "global",
						};
						if (goalOf(module) === "cjs") {
							recordCjsImport(file, nsBinding, module, {
								kind: "namespace",
								names: [...cjsExportInfo(module).names].sort(),
							});
						} else {
							recordNamespaceImport(file, nsBinding, module, false);
						}
						moduleExports.named.set(nsName, { kind: "local", binding: nsBinding });
						break;
					}
					if (goalOf(module) === "cjs") {
						// `export * from "cjs"`: re-export each statically-detected name
						// (default is excluded, as for ESM `export *`).
						for (const name of cjsExportInfo(module).names) {
							moduleExports.named.set(name, {
								kind: "local",
								binding: cjsReexportBinding(file, module, name),
							});
						}
					} else {
						moduleExports.stars.push(module);
					}
					break;
				}
				default:
					break;
			}
		}
	}

	// --- resolveExport: follow named/indirect/re-exported-import/star to a binding
	// (16.2.1.6). Returns the resolved exporter binding, null when there is no such
	// export, or "ambiguous" when two `export *` re-exports resolve the same name to
	// different bindings. ---
	const resolveExport = (
		modulePath: string,
		name: string,
		visited = new Set<string>(),
	): Binding | null | "ambiguous" => {
		const key = `${modulePath}\0${name}`;
		if (visited.has(key)) {
			return null;
		}
		visited.add(key);

		const moduleExports = exportsByModule.get(modulePath);
		if (!moduleExports) {
			return null;
		}

		const entry = moduleExports.named.get(name);
		if (entry) {
			if (entry.kind === "indirect") {
				return resolveExport(entry.module, entry.name, visited);
			}
			const namespaceModule = namespaceTarget.get(entry.binding);
			if (namespaceModule) {
				return canonicalNamespaceBinding.get(namespaceModule) ?? entry.binding;
			}
			// A local export whose binding is itself imported re-exports the source.
			const imported = importInfo.get(entry.binding);
			return imported
				? resolveExport(imported.module, imported.name, visited)
				: entry.binding;
		}

		// `export *` re-exports every name except default. A name found in more than
		// one star-exported module, resolving to different bindings, is ambiguous.
		if (name !== "default") {
			let starResolution: Binding | null = null;
			for (const starModule of moduleExports.stars) {
				const resolved = resolveExport(starModule, name, new Set(visited));
				if (resolved === "ambiguous") {
					return "ambiguous";
				}
				if (resolved !== null) {
					if (starResolution === null) {
						starResolution = resolved;
					} else if (starResolution !== resolved) {
						return "ambiguous";
					}
				}
			}
			return starResolution;
		}

		return null;
	};

	// --- Phase B: resolve every import and alias its usages to the exporter ---
	const writeTargetsByFile = new Map<SemanticFile, Set<ESTree.Node>>();
	const writeTargetsFor = (file: SemanticFile) => {
		let set = writeTargetsByFile.get(file);
		if (!set) {
			set = collectAssignmentTargets(file.ast);
			writeTargetsByFile.set(file, set);
		}
		return set;
	};

	for (const { file, binding, module, name } of importsToAlias) {
		const exporter = resolveExport(module, name);
		if (exporter === "ambiguous") {
			fail(
				file.path,
				new SyntaxDiagnostic(
					"resolution",
					`Linker: ambiguous import '${name}' from ${module} (imported by ${file.path})`,
				),
			);
			continue;
		}
		if (!exporter) {
			fail(
				file.path,
				new SyntaxDiagnostic(
					"resolution",
					`Linker: ${module} does not export '${name}' (imported by ${file.path})`,
				),
			);
			continue;
		}
		linkage.importBindingTargets.set(binding, exporter);
		const writeTargets = writeTargetsFor(file);
		for (const usage of binding.usageNodes) {
			// An assignment/update target stays on the (immutable) import binding so
			// the write throws a TypeError; reads alias to the exporter's slot.
			if (writeTargets.has(usage)) {
				continue;
			}
			// Eval use markers retain declarations but carry other call-site bindings.
			if (usage.type === "Identifier") file.nodeToBinding.set(usage, exporter);
			// The exporter is used cross-module: record the usage on it so the
			// exporting module's own dead-code elimination does not drop an
			// exported-but-locally-unused declaration. A truly unimported export
			// still has no usages and is shaken.
			exporter.usageNodes.push(usage);
		}
	}

	// --- Validate every indirect re-export (16.2.1.6.2: module.Link resolves
	// every indirect export entry; an unresolvable or ambiguous name is a
	// SyntaxError even when nothing imports it). ---
	for (const [modulePath, moduleExports] of exportsByModule) {
		if (goalOf(modulePath) === "cjs") {
			continue;
		}
		for (const [name, entry] of moduleExports.named) {
			if (entry.kind !== "indirect") {
				continue;
			}
			const resolved = resolveExport(entry.module, entry.name);
			if (resolved === "ambiguous") {
				fail(
					modulePath,
					new SyntaxDiagnostic(
						"resolution",
						`Linker: ambiguous re-export '${name}' from ${entry.module} (re-exported by ${modulePath})`,
					),
				);
			} else if (resolved === null) {
				fail(
					modulePath,
					new SyntaxDiagnostic(
						"resolution",
						`Linker: ${entry.module} does not export '${entry.name}' (re-exported by ${modulePath})`,
					),
				);
			}
		}
	}

	// Linking a module links everything it imports statically, so a failure spreads
	// to every importer, which by then is reached only through `import()` as well.
	for (let spread = true; spread;) {
		spread = false;
		for (const [modulePath, record] of graph.modules) {
			if (linkage.failedModules.has(modulePath)) continue;
			const failed = record.dependencies.find(
				(dependency) =>
					dependency.resolvedPath !== null &&
					dependency.kind !== "dynamic" &&
					dependency.kind !== "worker" &&
					linkage.failedModules.has(dependency.resolvedPath),
			);
			if (failed === undefined) continue;
			fail(modulePath, linkage.failedModules.get(failed.resolvedPath!)!);
			spread = true;
		}
	}

	// Every exported name of a module, following `export *` transitively
	// (excluding re-exported defaults). Sorted by code unit, as a module
	// namespace object's keys are. `visited` guards against `export *` cycles.
	const exportNamesOf = (
		modulePath: string,
		visited = new Set<string>(),
	): Array<string> => {
		if (visited.has(modulePath)) {
			return [];
		}
		visited.add(modulePath);

		const names = new Set<string>();
		const moduleExports = exportsByModule.get(modulePath);
		if (moduleExports) {
			for (const name of moduleExports.named.keys()) {
				names.add(name);
			}
			for (const starModule of moduleExports.stars) {
				for (const name of exportNamesOf(starModule, visited)) {
					if (name !== "default") {
						names.add(name);
					}
				}
			}
		}
		return [...names].sort();
	};

	// Namespace objects share sorted resolutions, but each importer retains its
	// own usage edges so dead-code elimination keeps the live exporter slots.
	const resolvedNamespaces = new Map<
		string,
		Array<{ name: string; exporter: Binding }>
	>();
	const deferredNamespaces = new Map<
		string,
		Array<{ name: string; exporter: Binding }>
	>();
	const namespaceFor = (modulePath: string, deferred = false) => {
		let exports = resolvedNamespaces.get(modulePath);
		if (exports === undefined) {
			exports = [];
			for (const name of exportNamesOf(modulePath)) {
				const exporter = resolveExport(modulePath, name);
				// GetModuleNamespace omits names whose star resolution is ambiguous.
				if (exporter && exporter !== "ambiguous") exports.push({ name, exporter });
			}
			Object.freeze(exports);
			resolvedNamespaces.set(modulePath, exports);
		}
		if (!deferred) return exports;
		let view = deferredNamespaces.get(modulePath);
		if (view === undefined) {
			view = exports.some(({ name }) => name === "then")
				? exports.filter(({ name }) => name !== "then")
				: exports;
			Object.freeze(view);
			deferredNamespaces.set(modulePath, view);
		}
		return view;
	};

	for (const modulePath of exportsByModule.keys()) {
		if (goalOf(modulePath) === "cjs") continue;
		const exports = namespaceFor(modulePath);
		const usageNode = fileByPath.get(modulePath)?.ast ?? program.files[0]?.ast;
		if (usageNode) {
			for (const { exporter } of exports) exporter.usageNodes.push(usageNode);
		}
		linkage.moduleNamespaces.set(modulePath, exports);
	}

	for (const { file, binding, module, deferred } of namespaceToResolve) {
		const exports = namespaceFor(module, deferred);
		if (binding.declarationNode) {
			for (const { exporter } of exports)
				exporter.usageNodes.push(binding.declarationNode);
		}
		const list = linkage.namespaceImports.get(file.path) ?? [];
		list.push({ binding, module, deferred, exports });
		linkage.namespaceImports.set(file.path, list);
	}

	if (wasmTarget !== undefined) return linkage;

	// Identifier reads and writes share the installed globalThis properties.
	const freeGlobalUsed = (name: string) =>
		program.files.some((file) =>
			file.scopes[0]?.bindings.some(
				(binding) =>
					binding.name === name && binding.undeclared && binding.usageNodes.length > 0,
			),
		);
	const unfollowed = members.unfollowed;
	const observesGlobal =
		unfollowed ||
		freeGlobalUsed("global") ||
		members.names.has("process") ||
		members.names.has("global");
	if (observesGlobal || freeGlobalUsed("process")) {
		const envOnly = !observesGlobal && program.files.every(readsOnlyProcessEnv);
		linkage.hostProcess = {
			installer: envOnly ? PROCESS_ENV_INSTALLER : PROCESS_INSTALLER_SYMBOL,
		};
	}
	linkage.consoleHooks =
		unfollowed || members.names.has("console") || !program.files.every(logsOnlyStrings);
	if (unfollowed || freeGlobalUsed("Buffer") || members.names.has("Buffer")) {
		linkage.hostBuffer = { installer: BUFFER_INSTALLER_SYMBOL };
	}
	for (const host of HOST_GLOBAL_INSTALLERS) {
		if (
			unfollowed ||
			host.globals.some((name) => freeGlobalUsed(name) || members.names.has(name))
		) {
			linkage.hostGlobalInstallers.push(host.installer);
		}
	}

	return linkage;
}

function readsOnlyProcessEnv(file: SemanticFile): boolean {
	// A sloppy activation can obtain the global receiver without naming it.
	if (!file.strict) return false;
	const binding = file.scopes[0]?.bindings.find(
		(candidate) => candidate.undeclared && candidate.name === "process",
	);
	if (!binding?.usageNodes.length) return true;
	const reads = new Set<ESTree.Node>();
	traverseEstree(file.ast.body, (node, { parent, key }) => {
		if (
			node.type !== "MemberExpression" ||
			node.object.type !== "Identifier" ||
			file.nodeToBinding.get(node.object) !== binding ||
			staticMemberKey(node) !== "env"
		)
			return;
		// Calls and tags pass the receiver. Deletion opens the lookup to inherited getters.
		if (
			(parent?.type === "CallExpression" && key === "callee") ||
			(parent?.type === "TaggedTemplateExpression" && key === "tag") ||
			(parent?.type === "UnaryExpression" && parent.operator === "delete") ||
			parent?.type === "ChainExpression"
		)
			return;
		reads.add(node.object);
	});
	return binding.usageNodes.every((use) => reads.has(use));
}

function logsOnlyStrings(file: SemanticFile): boolean {
	const binding = file.scopes[0]?.bindings.find(
		(candidate) => candidate.undeclared && candidate.name === "console",
	);
	if (!binding?.usageNodes.length) return true;
	const calls = new Set<ESTree.Node>();
	traverseEstree(file.ast.body, (node) => {
		// Node formatting passes through a lone string without inspecting it.
		if (
			node.type === "CallExpression" &&
			node.callee.type === "MemberExpression" &&
			node.callee.object.type === "Identifier" &&
			file.nodeToBinding.get(node.callee.object) === binding &&
			staticMemberKey(node.callee) === "log" &&
			node.arguments.length === 1 &&
			isStringExpression(node.arguments[0]!)
		) {
			calls.add(node.callee.object);
		}
	});
	return binding.usageNodes.every((use) => calls.has(use));
}

function isStringExpression(node: ESTree.Expression | ESTree.SpreadElement): boolean {
	if (node.type === "BinaryExpression" && node.operator === "+") {
		return (
			(node.left.type !== "PrivateIdentifier" && isLiteralStringExpression(node.left)) ||
			isLiteralStringExpression(node.right)
		);
	}
	return isLiteralStringExpression(node);
}

function isLiteralStringExpression(
	node: ESTree.Expression | ESTree.SpreadElement,
): boolean {
	return (
		node.type === "TemplateLiteral" ||
		(node.type === "Literal" && typeof node.value === "string")
	);
}

function namedGlobalReflectReads(
	file: SemanticFile,
	isGlobalObject: (node: ESTree.Node) => boolean,
): ReadonlyMap<ESTree.Identifier, string> | undefined {
	const reflect = file.scopes[0]?.bindings.find(
		(binding) => binding.undeclared && binding.name === "Reflect",
	);
	if (reflect === undefined) return undefined;
	const reads = new Map<ESTree.Identifier, string>();
	let confined = true;
	traverseEstree(file.ast.body, (node, { parent, key: edge }) => {
		if (node.type === "MemberExpression" && isGlobalObject(node.object)) {
			const key = staticMemberKey(node);
			// A prototype change can invoke a getter with the global receiver.
			// A member call or tag can hand the same receiver to user code.
			if (
				key === "__proto__" ||
				key === "globalThis" ||
				key === "global" ||
				(parent?.type === "CallExpression" && edge === "callee") ||
				(parent?.type === "TaggedTemplateExpression" && edge === "tag") ||
				parent?.type === "ChainExpression"
			) {
				confined = false;
				return ESTREE_STOP;
			}
		}
		if (node.type !== "CallExpression" || node.optional || node.arguments.length !== 2)
			return;
		const callee = node.callee as ESTree.Node;
		const [receiver, property] = node.arguments;
		if (
			callee.type === "MemberExpression" &&
			!callee.optional &&
			callee.object.type === "Identifier" &&
			file.nodeToBinding.get(callee.object) === reflect &&
			staticMemberKey(callee) === "get" &&
			receiver?.type === "Identifier" &&
			receiver.name === "globalThis" &&
			isGlobalObject(receiver) &&
			property?.type === "Literal" &&
			typeof property.value === "string" &&
			// Global aliases and process can expose the dynamic builtin loader.
			property.value !== "globalThis" &&
			property.value !== "global" &&
			property.value !== "process"
		)
			reads.set(receiver, property.value);
	});
	return confined ? reads : undefined;
}

/** Track global escapes and direct calls whose argument cannot select the matcher. */
function collectGlobalAndStringMemberUses(
	program: SemanticProgram,
	linkage: ModuleLinkage,
	wasmTarget: string | undefined,
	followEntryReflectGet: boolean,
) {
	const globalNames = ["globalThis", "global"];
	const names = new Set<string>();
	let unfollowed = false;
	for (const file of program.files) {
		const isGlobalObject = (node: ESTree.Node) => {
			if (node.type !== "Identifier") return false;
			const binding = file.nodeToBinding.get(node);
			return binding?.undeclared === true && globalNames.includes(binding.name);
		};
		// Named reads and identity tests let the linker retain globals individually.
		const followed = new Set<ESTree.Node>();
		if (
			followEntryReflectGet &&
			file.path === program.entrypointPath &&
			file.type === "module" &&
			!file.commonjs
		) {
			const reads = namedGlobalReflectReads(file, isGlobalObject);
			if (reads !== undefined)
				for (const [receiver, key] of reads) {
					followed.add(receiver);
					linkage.globalObjectReads.set(receiver, key);
					names.add(key);
				}
		}
		traverseEstree(file.ast.body, (node) => {
			if (node.type === "CallExpression") {
				const callee = node.callee as ESTree.Node;
				const direct = callee.type === "ChainExpression" ? callee.expression : callee;
				if (direct.type === "MemberExpression") {
					const key = staticMemberKey(direct);
					const argument = node.arguments[0];
					if (
						(key === "replace" || key === "replaceAll" || key === "split") &&
						(argument === undefined ||
							argument.type === "TemplateLiteral" ||
							(argument.type === "Literal" && !("regex" in argument)))
					)
						linkage.nonRegExpStringCallees.add(direct);
				}
			}
			if (node.type === "UnaryExpression" && node.operator === "typeof") {
				if (isGlobalObject(node.argument)) followed.add(node.argument);
				return;
			}
			if (
				node.type === "BinaryExpression" &&
				(node.operator === "===" || node.operator === "!==")
			) {
				if (isGlobalObject(node.left)) followed.add(node.left);
				if (isGlobalObject(node.right)) followed.add(node.right);
				return;
			}
			if (node.type !== "MemberExpression" || !isGlobalObject(node.object)) return;
			followed.add(node.object);
			const key = staticMemberKey(node);
			if (key === undefined) unfollowed = true;
			else {
				if (wasmTarget !== undefined && isHostGlobal(key))
					throw unsupportedHostApi(key, wasmTarget, file.path);
				names.add(key);
			}
		});
		for (const binding of file.scopes[0]?.bindings ?? []) {
			if (!binding.undeclared) continue;
			if (
				wasmTarget !== undefined &&
				binding.usageNodes.length > 0 &&
				isHostGlobal(binding.name)
			)
				throw unsupportedHostApi(binding.name, wasmTarget, file.path);
			if (!globalNames.includes(binding.name)) continue;
			for (const usage of binding.usageNodes)
				if (usage.type === "Identifier" && !followed.has(usage)) {
					linkage.globalObjectReads.set(usage, null);
					unfollowed = true;
				}
		}
	}
	return { names, unfollowed };
}

/**
 * Resolve the `default` export of a module to an entry, synthesizing a binding
 * for anonymous default values.
 */
function resolveDefaultExport(
	statement: ESTree.ExportDefaultDeclaration,
	file: SemanticFile,
	linkage: ModuleLinkage,
): ExportEntry {
	const declaration = statement.declaration;

	if (
		(declaration.type === "FunctionDeclaration" ||
			declaration.type === "ClassDeclaration") &&
		declaration.id
	) {
		const binding = lookupTopLevelBinding(file, declaration.id.name);
		if (binding) {
			return { kind: "local", binding };
		}
	}

	// Anonymous function/class or an arbitrary expression: a fresh module-scoped
	// binding holds the value, which ir.ts stores via linkage.moduleDefaultBinding.
	const binding: Binding = {
		kind: "const",
		name: "*default*",
		declarationNode: statement,
		usageNodes: [],
		scopedTo: "global",
	};
	linkage.moduleDefaultBinding.set(file.path, binding);
	return { kind: "local", binding };
}

/** The top-level (module/program scope) declared binding for a name, if any. */
function lookupTopLevelBinding(file: SemanticFile, name: string): Binding | undefined {
	return file.scopes[0]?.bindings.find(
		(binding) => binding.name === name && !binding.undeclared,
	);
}

/** Names introduced by an exported declaration (handles destructuring). */
function boundNames(declaration: ESTree.Node): Array<string> {
	if (
		declaration.type === "FunctionDeclaration" ||
		declaration.type === "ClassDeclaration"
	) {
		return declaration.id ? [declaration.id.name] : [];
	}
	if (declaration.type === "VariableDeclaration") {
		return declaration.declarations.flatMap((declarator) => patternNames(declarator.id));
	}
	return [];
}

/**
 * Identifier nodes that are the target of an assignment or update — i.e. writes.
 * Used to keep writes to imported names on the (immutable) import binding so
 * they throw, while reads alias to the exporter.
 */
function collectAssignmentTargets(ast: ESTree.Program): Set<ESTree.Node> {
	const targets = new Set<ESTree.Node>();

	traverseEstree(ast.body, (node) => {
		if (node.type === "AssignmentExpression" && node.left.type === "Identifier") {
			targets.add(node.left);
		}
		if (node.type === "UpdateExpression" && node.argument.type === "Identifier") {
			targets.add(node.argument);
		}
	});
	return targets;
}

/** Bound names within a binding pattern. */
function patternNames(node: ESTree.Node | null | undefined): Array<string> {
	if (!node) {
		return [];
	}
	switch (node.type) {
		case "Identifier":
			return [node.name];
		case "ArrayPattern":
			return node.elements.flatMap(patternNames);
		case "ObjectPattern":
			return node.properties.flatMap(patternNames);
		case "RestElement":
			return patternNames(node.argument);
		case "AssignmentPattern":
			return patternNames(node.left);
		case "Property":
			return patternNames(node.value);
		default:
			return [];
	}
}

/** The string value of a module-specifier literal. */
function literalValue(node: ESTree.Literal): string {
	return String(node.value);
}

/** The name of an `import`/`export` specifier side (Identifier or string literal). */
function specifierName(node: ESTree.Node): string {
	if ("name" in node && typeof node.name === "string") {
		return node.name;
	}
	if ("value" in node && typeof node.value === "string") {
		return node.value;
	}
	return "";
}

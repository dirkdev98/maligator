import { ffiModuleName } from "../../ffi/module-contract.ts";
import { publicPlatformModuleIds } from "../../platform/catalog.ts";
import type { AnalyzeOptions, ImportRecord, ModuleShape } from "../analyzed-module.ts";
import { NO_SOURCE_OBJECT } from "../diagnostics.ts";
import type { EarlyError } from "../diagnostics.ts";
import { EMBED_REQUEST_PREFIX } from "../embed-requests.ts";
import type { BoundEmbedRequest } from "../embed-requests.ts";
import { DATA_TYPES, importsSource, isEntryRole } from "../graph.ts";
import type { ModuleRole } from "../graph.ts";
import { locate } from "../lowered-declaration.ts";
import type { ModuleBinding } from "../module-names.ts";
import {
	canonicalHostSpecifier,
	hostImportForPlatform,
	hostImportSlot,
	isPlatformSourceModule,
	NODE_HOST_MODULES,
	NODE_HOST_NAMESPACE,
	PLATFORM_FILE_PREFIX,
	platformExportRequest,
	sourceNodeModule,
	sourceNodeModuleIds,
} from "../node-host.ts";
import { ALIAS_REQUEST_PREFIX, addonImport, requestKey } from "../request-names.ts";
import type {
	DynamicImport,
	ModuleLink,
	ModuleRequest,
	ProgramBody,
} from "./module-syntax.ts";
import type { NameTable } from "./names.ts";

export type RejectModule = (
	offset: number,
	message: string,
	earlyError?: EarlyError,
) => void;

export interface ModuleLinks {
	readonly imports: Array<ImportRecord>;
	readonly exports: Array<ModuleShape["exports"][number]>;
	readonly hostInitializers: Set<string>;
	readonly requestCells: Map<string, number> | undefined;
	readonly computedImports: boolean;
	readonly computedDefer: boolean;
	readonly recordBuiltins: (start: number) => void;
	/** Links what the `import()` that starts at `start` asks for with a constant `request`. */
	readonly recordImport: (start: number, request: string) => void;
}

const RESOLUTION_SYNTAX: EarlyError = { phase: "resolution", name: "SyntaxError" };
const RESOLUTION_ATTRIBUTE: EarlyError = {
	phase: "resolution",
	name: "TypeError",
	code: "ERR_IMPORT_ATTRIBUTE_UNSUPPORTED",
};

/** Resolves the order-sensitive request and re-export facts from committed module items. */
export function bindModuleLinks(
	program: ProgramBody,
	names: NameTable,
	scope: Map<string, ModuleBinding>,
	role: ModuleRole,
	options: AnalyzeOptions,
	reject: RejectModule,
	embeds: ReadonlyArray<BoundEmbedRequest>,
): ModuleLinks {
	const imports: Array<ImportRecord> = [];
	const exports: ModuleLinks["exports"] = [];
	const hostInitializers = new Set<string>();
	const requestCells = options.loaded ? new Map<string, number>() : undefined;
	const records = new Map<string, { index: number; names: Array<string> }>();
	let hasBuiltins = false;
	let dynamicAt: Map<number, DynamicImport> | undefined;
	for (const item of program.links) {
		if (item.request === undefined) continue;
		const request = item.request;
		const specifier = requestName(item, request);
		if (specifier === undefined) continue;
		const host = !options.loaded && hostImportSlot(specifier, NODE_HOST_NAMESPACE) >= 0;
		if (item.kind === "import") {
			if (host) {
				if (item.phase === "source")
					reject(item.start, NO_SOURCE_OBJECT, RESOLUTION_SYNTAX);
				else if (item.phase === "defer")
					reject(
						item.start,
						`unsupported \`import defer\` of built-in module ${JSON.stringify(specifier)}`,
					);
				else {
					if (
						specifier.startsWith("maligator:") ||
						NODE_HOST_MODULES.some((module) => module.specifier === specifier)
					)
						hostInitializers.add(specifier);
					for (const { local, imported, start } of item.bindings) {
						const name =
							imported === undefined ? NODE_HOST_NAMESPACE : names.text(imported);
						if (validateHost(specifier, name, start, imported !== undefined))
							scope.set(names.text(local.name), {
								kind: "host",
								slot: hostImportForPlatform(specifier, name, options.nodeSurfacePlatform),
							});
					}
				}
				continue;
			}
			const named: Array<string> = [];
			let namespace: true | undefined;
			for (const { local, imported } of item.bindings) {
				const name = names.text(local.name);
				if (imported === undefined) {
					namespace = true;
					scope.set(name, {
						kind: "namespace",
						specifier,
						...(item.phase === "defer" ? { deferred: true } : {}),
					});
				} else {
					const importedName = names.text(imported);
					named.push(importedName);
					scope.set(name, {
						kind: "import",
						specifier: provider(specifier, importedName),
						imported: importedName,
					});
				}
			}
			if (item.phase === "source")
				record(request, specifier, [], undefined, undefined, "source");
			else if (namespace)
				record(request, specifier, named, namespace, undefined, item.phase);
			else recordNames(request, specifier, named);
		} else if (item.kind === "named") {
			if (host) hostInitializers.add(specifier);
			else
				recordNames(
					request,
					specifier,
					item.bindings.map(({ local }) => names.text(local.name)),
				);
			for (const { local, exported } of item.bindings) {
				const name = names.text(local.name);
				if (host && !validateHost(specifier, name, item.start, true)) continue;
				exports.push({
					name: names.text(exported.name),
					interface: host
						? { kind: "host", slot: hostImportSlot(specifier, name) }
						: { kind: "reexport", specifier: provider(specifier, name), name },
				});
			}
		} else {
			if (host) hostInitializers.add(specifier);
			else record(request, specifier, [], item.exported && true);
			if (
				host &&
				item.exported &&
				!validateHost(specifier, NODE_HOST_NAMESPACE, item.start, false)
			)
				continue;
			exports.push(
				item.exported
					? {
							name: names.text(item.exported.name),
							interface: host
								? { kind: "host", slot: hostImportSlot(specifier, NODE_HOST_NAMESPACE) }
								: { kind: "namespace", specifier },
						}
					: { name: "", interface: { kind: "star", specifier } },
			);
		}
	}
	for (const { local, binding, record: synthetic, origin } of embeds) {
		scope.set(local, binding);
		record(
			{ specifier: binding.specifier, start: origin.start },
			binding.specifier,
			synthetic.names,
			undefined,
			undefined,
			undefined,
			synthetic,
		);
	}

	let computedImports = options.evalPolicy === true && isEntryRole(role);
	let computedDefer = false;
	if (!options.loaded && !options.evalCode && !options.runtimeScript)
		for (const item of (program.dynamicImports ?? [])
			.slice()
			.sort((left, right) => left.start - right.start)) {
			const { specifier, start, phase, options: hasOptions } = item;
			if (specifier === undefined || hasOptions || phase || specifier.endsWith(".json"))
				computedImports = true;
			if (specifier !== undefined) {
				recordDynamic(item, specifier);
				continue;
			}
			computedDefer ||= phase === "defer";
			if (options.evalPolicy !== true) recordBuiltins(start);
		}
	return {
		imports,
		exports,
		hostInitializers,
		requestCells,
		computedImports,
		computedDefer,
		recordBuiltins,
		recordImport,
	};

	function provider(specifier: string, name: string): string {
		return options.loaded ? specifier : platformExportRequest(specifier, name);
	}

	function validateHost(
		specifier: string,
		name: string,
		start: number,
		isExport: boolean,
	): boolean {
		if (
			// An export can have any name in quotes, but no built-in has that of a namespace here.
			!(isExport && name === NODE_HOST_NAMESPACE) &&
			hostImportForPlatform(specifier, name, options.nodeSurfacePlatform) >= 0
		)
			return true;
		reject(
			start,
			`unsupported host export ${JSON.stringify(name)} from ${JSON.stringify(specifier)}`,
		);
		return false;
	}

	function requestName(item: ModuleLink, request: ModuleRequest): string | undefined {
		const specifier = canonicalHostSpecifier(request.specifier);
		let type: string | undefined;
		for (const [key, value] of request.attributes ?? []) {
			if (key === "type") {
				type = value;
				continue;
			}
			reject(
				item.start,
				`unsupported import attribute ${JSON.stringify(key)}`,
				RESOLUTION_SYNTAX,
			);
			return undefined;
		}
		if (type === undefined) return specifier;
		if (!DATA_TYPES.some((supported) => supported === type)) {
			reject(
				item.start,
				`unsupported import type ${JSON.stringify(type)}`,
				RESOLUTION_ATTRIBUTE,
			);
			return undefined;
		}
		if (
			hostImportSlot(specifier, NODE_HOST_NAMESPACE) >= 0 ||
			sourceNodeModule(specifier) !== undefined
		) {
			reject(
				item.start,
				`built-in module ${JSON.stringify(specifier)} is not of type ${JSON.stringify(type)}`,
				{
					...RESOLUTION_ATTRIBUTE,
					code: "ERR_IMPORT_ATTRIBUTE_TYPE_INCOMPATIBLE",
				},
			);
			return undefined;
		}
		return `\0data:${type}:${specifier}`;
	}

	function recordNames(
		request: ModuleRequest,
		specifier: string,
		named: ReadonlyArray<string>,
	): void {
		const grouped = new Map<string, Array<string>>();
		for (const name of named) {
			const key = provider(specifier, name);
			const group = grouped.get(key);
			if (group) group.push(name);
			else grouped.set(key, [name]);
		}
		if (grouped.size === 0) record(request, specifier, named);
		for (const [key, group] of grouped) record(request, key, group);
	}

	function record(
		request: ModuleRequest,
		specifier: string,
		named: ReadonlyArray<string>,
		namespace?: true,
		dynamic?: true,
		phase?: ImportRecord["phase"],
		synthetic?: Pick<ImportRecord, "line" | "column">,
	): void {
		const path = /^(?:\.\.?\/|\/|file:)/u.test(request.specifier);
		if (
			!dynamic &&
			!options.loaded &&
			!specifier.startsWith("\0data:") &&
			sourceNodeModule(specifier) === undefined &&
			!isPlatformSourceModule(specifier) &&
			!specifier.startsWith(PLATFORM_FILE_PREFIX) &&
			!specifier.startsWith(EMBED_REQUEST_PREFIX) &&
			!specifier.startsWith(ALIAS_REQUEST_PREFIX) &&
			(path
				? !importsSource(specifier)
				: ffiModuleName(specifier) === undefined &&
					(!specifier || /^[/.]|:/.test(specifier)))
		) {
			const name = JSON.stringify(specifier);
			reject(
				request.start,
				specifier.startsWith("maligator:")
					? `unknown Maligator module ${name}; the modules are ${publicPlatformModuleIds().join(", ")}`
					: specifier.startsWith("node:")
						? `no such built-in module ${name}`
						: specifier.endsWith(".node")
							? addonImport(specifier)
							: path && specifier.endsWith(".json")
								? `importing ${name} needs the attribute with { type: "json" }`
								: `unsupported import specifier ${name}`,
			);
			return;
		}
		const key =
			phase === "source"
				? `\0source:${specifier}`
				: requestKey(specifier, phase === "defer");
		const known = records.get(key);
		if (known === undefined) {
			const written = named.slice();
			records.set(key, { index: imports.length, names: written });
			if (requestCells)
				requestCells.set(requestKey(specifier, phase === "defer"), imports.length);
			const { line, column } = synthetic ?? locate(program.lineStarts, request.start);
			imports.push({
				specifier,
				line,
				column: synthetic ? column : column + 1,
				names: written,
				...(namespace ? { namespace } : {}),
				...(dynamic ? { dynamic, dynamicOnly: true } : {}),
				...(phase === undefined ? {} : { phase }),
			});
		} else {
			const { dynamicOnly, ...previous } = imports[known.index]!;
			for (const name of named) known.names.push(name);
			imports[known.index] = {
				...previous,
				...(namespace ? { namespace } : {}),
				...(dynamic ? { dynamic, dynamicOnly } : {}),
			};
		}
	}

	function recordImport(start: number, request: string): void {
		dynamicAt ??= new Map(program.dynamicImports?.map((item) => [item.start, item]));
		const item = dynamicAt.get(start);
		if (item !== undefined) recordDynamic(item, request);
	}

	function recordDynamic(
		{ sourceStart, phase, options: hasOptions, dataType }: DynamicImport,
		literal: string,
	): void {
		const linkPhase = phase === "defer" ? "defer" : undefined;
		const specifier = canonicalHostSpecifier(literal);
		if (hostImportSlot(specifier, NODE_HOST_NAMESPACE) >= 0) {
			if (specifier === "node:worker_threads" || specifier.startsWith("maligator:"))
				hostInitializers.add(specifier);
			return;
		}
		const request = { specifier: literal, start: sourceStart };
		record(request, specifier, [], true, true, linkPhase);
		const type = DATA_TYPES.find((supported) => supported === dataType);
		const types = hasOptions
			? type === undefined
				? DATA_TYPES
				: [type]
			: literal.endsWith(".json")
				? ["json"]
				: [];
		for (const type of types)
			record(request, `\0data:${type}:${specifier}`, [], true, true, linkPhase);
	}

	function recordBuiltins(start: number): void {
		if (hasBuiltins) return;
		hasBuiltins = true;
		const known = new Map<string, number>();
		for (const [index, { specifier }] of imports.entries())
			if (!known.has(specifier)) known.set(specifier, index);
		for (const specifier of sourceNodeModuleIds) {
			const index = known.get(specifier);
			if (index === undefined) record({ specifier, start }, specifier, [], true, true);
			else imports[index] = { ...imports[index]!, namespace: true, dynamic: true };
		}
	}
}

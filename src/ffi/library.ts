import { readFileSync } from "node:fs";
import * as path from "node:path";
import { artifactDigest, artifactIdentity } from "../artifact-store.ts";
import { BuildConfigError } from "../build-config-error.ts";
import type { FfiModule, ResolvedBuildConfig } from "../build-config-values.ts";
import { platformCcFlags } from "../build-flags.ts";
import type { BuildConfigTypeStripper } from "../definition-module.ts";
import type { ToolExecutable } from "../toolchain.ts";
import { planBindings } from "./binding-plan.ts";
import type { BindingPlan } from "./binding-plan.ts";
import { callbackExports, reachableBindingPlan } from "./binding-reach.ts";
import {
	describeBindingUnit,
	generateBindingUnit,
	generateInstallerRegistry,
} from "./binding-unit.ts";
import type { BindingUnit } from "./binding-unit.ts";
import { FFI_C_STANDARD, extractCSourceDependencies } from "./c-extract.ts";
import type { CExtractionInput } from "./c-extract.ts";
import type { CModel } from "./c-model.ts";
import { loadLibraryContract } from "./contract.ts";
import type { LibraryContract } from "./contract.ts";
import { resolveLibrary, sharedExtensions } from "./discovery.ts";
import type { LinkInput, ResolvedLibrary } from "./discovery.ts";
import { FfiError } from "./ffi-error.ts";
import { macroFactRoots } from "./macros.ts";
import { loadCModel } from "./model-cache.ts";
import { ffiExportSymbol } from "./module-contract.ts";
import { ffiProducerIdentity } from "./producer-identity.ts";

/**
 * A translation unit compiled with its own arguments after the target's code
 * generation flags, such as a C library binding or one of the library's sources.
 */
export interface ExternalTranslationUnit {
	/** Unique among a build's units: lowercase letters, digits, `.`, `_`, and `-`. */
	id: string;
	/** Source text to write, or an existing file compiled in place. */
	source: { text: string } | { path: string };
	compileArguments: ReadonlyArray<string>;
}

/** A configured C library after discovery, header extraction, and mapping. */
export interface PreparedLibrary {
	readonly contract: LibraryContract;
	readonly library: ResolvedLibrary;
	readonly model: CModel;
	readonly plan: BindingPlan;
}

export interface LibraryPreparation {
	readonly projectRoot: string;
	readonly stripTypes: BuildConfigTypeStripper;
	/** The target's C compiler; header extraction needs clang or `zig cc`. */
	readonly compiler: ToolExecutable;
	readonly environment: NodeJS.ProcessEnv;
	readonly platform: NodeJS.Platform;
	readonly cross: boolean;
	readonly onDependencies?: CExtractionInput["onDependencies"];
}

export function prepareLibrary(
	config: ResolvedBuildConfig,
	name: string,
	preparation: LibraryPreparation,
): PreparedLibrary {
	const entry = config.ffi[name];
	if (entry === undefined) {
		const configured = Object.keys(config.ffi);
		throw new BuildConfigError(
			`no ffi library '${name}' in maligator.build.ts${configured.length === 0 ? "" : ` (configured: ${configured.join(", ")})`}`,
		);
	}
	preparation.onDependencies?.([path.resolve(preparation.projectRoot, entry.contract)]);
	const contract = loadLibraryContract(
		name,
		entry,
		preparation.projectRoot,
		preparation.stripTypes,
	);
	preparation.onDependencies?.(
		contract.find.flatMap((find) => [
			...find.includeDirs,
			...find.libraryDirs,
			...find.sources,
			...find.libraryDirs.flatMap((directory) =>
				find.libraries.flatMap((library) =>
					[".a", ...sharedExtensions(preparation.platform)].map((extension) =>
						path.join(directory, `lib${library}${extension}`),
					),
				),
			),
			...contract.headers.flatMap((header) =>
				path.isAbsolute(header)
					? [header]
					: find.includeDirs.map((directory) => path.join(directory, header)),
			),
		]),
	);
	const library = resolveLibrary(contract, {
		environment: preparation.environment,
		platform: preparation.platform,
		cross: preparation.cross,
	});
	preparation.onDependencies?.(
		library.linkInputs.flatMap((input) =>
			input.kind === "archive" || input.kind === "shared" ? [input.path] : [],
		),
	);
	const extraction = {
		compiler: preparation.compiler,
		environment: preparation.environment,
		compileArguments: [
			...platformCcFlags(preparation.platform),
			...library.compileArguments,
		],
		onDependencies: preparation.onDependencies,
	};
	const extracted = loadCModel({
		...extraction,
		headers: contract.headers,
		macroRoots: macroFactRoots(contract.facts),
	});
	const model: CModel = {
		...extracted,
		dependencies: [
			...new Set([
				...extracted.dependencies,
				...library.sources.flatMap((source) =>
					extractCSourceDependencies(extraction, source),
				),
			]),
		].sort(),
	};
	let plan: BindingPlan;
	try {
		plan = planBindings(model, contract.facts);
	} catch (error) {
		if (error instanceof FfiError) {
			throw new FfiError(
				`${path.relative(preparation.projectRoot, contract.path)}: ${error.message}`,
			);
		}
		throw error;
	}
	return { contract, library, model, plan };
}

/** Every configured library, prepared for one build. */
export interface PreparedLibraries {
	readonly libraries: ReadonlyArray<
		PreparedLibrary & { readonly unit: Omit<BindingUnit, "source"> }
	>;
	/** The host modules the frontend resolves `maligator:ffi/<name>` to. */
	readonly modules: ReadonlyArray<FfiModule>;
	/** Contracts, headers, sources and resolved library files the bindings are built from. */
	readonly dependencies: ReadonlyArray<string>;
	/** Identifies the prepared modules and their ordered native build inputs. */
	readonly identity: string;
}

export function prepareLibraries(
	config: ResolvedBuildConfig,
	preparation: LibraryPreparation,
): PreparedLibraries {
	const prepared = Object.keys(config.ffi)
		.sort()
		.map((name) => prepareLibrary(config, name, preparation));
	// A shared C dependency can call a callback registered through another library.
	const hasCallbacks = prepared.some((entry) => entry.plan.hasCallbacks);
	const libraries = prepared.map((entry) => {
		const plan = { ...entry.plan, hasCallbacks };
		return {
			...entry,
			plan,
			unit: describeBindingUnit(entry.contract.name, plan),
		};
	});
	const dependencies = [
		...new Set(
			libraries.flatMap((entry) => [
				entry.contract.path,
				...entry.model.dependencies,
				...entry.library.sources,
				...entry.library.linkInputs.flatMap((input) =>
					input.kind === "archive" || input.kind === "shared" ? [input.path] : [],
				),
			]),
		),
	].sort();
	const identity = artifactIdentity({
		producer: ffiProducerIdentity("ffi-binding", 1),
		libraries: libraries.map((entry) => ({
			module: entry.unit.specifier,
			facts: entry.contract.facts,
			headers: entry.contract.headers,
			target: entry.model.target,
			compileArguments: entry.library.compileArguments,
			// The dependency set loses the source order the linker sees.
			sources: entry.library.sources,
			linkInputs: entry.library.linkInputs,
		})),
		files: dependencies.map((file) => [file, artifactDigest(readFileSync(file))]),
	});
	return {
		libraries,
		modules: libraries.map((entry) => ({
			id: entry.unit.specifier,
			exports: entry.unit.exports,
			installer: entry.unit.installer,
			direct: entry.unit.direct,
			...(hasCallbacks
				? {
						callbacks: {
							exports: [...callbackExports(entry.plan)].sort(),
							withoutCallbacks: describeBindingUnit(entry.contract.name, {
								...entry.plan,
								hasCallbacks: false,
							}).direct,
						},
					}
				: {}),
		})),
		dependencies,
		identity,
	};
}

/** Unit ids allow lowercase letters, digits, `.`, `_`, and `-`. */
function unitId(...parts: ReadonlyArray<string>): string {
	return parts
		.join("-")
		.toLowerCase()
		.replaceAll(/[^a-z0-9._-]+/g, "_");
}

/**
 * The native build inputs for prepared libraries: each binding, the installer
 * registry for images loaded from the wire format, the library sources, and the
 * libraries to link. Bindings see only `mal_ffi.h` from the runtime, so library
 * headers can never shadow runtime headers.
 */
export function nativeLibraryInputs(
	prepared: PreparedLibraries,
	runtimeDirectory: string,
	selectedExports?: ReadonlyMap<string, ReadonlySet<string>>,
	output: "wire" | "compiled" = "wire",
): {
	externalUnits: Array<ExternalTranslationUnit>;
	linkInputs: Array<LinkInput>;
	needsHostEventLoop: boolean;
} {
	const bindingArguments = [FFI_C_STANDARD, "-I", path.join(runtimeDirectory, "src/ffi")];
	const selections = prepared.libraries.map((entry) => {
		if (selectedExports === undefined) return { plan: entry.plan, exports: undefined };
		const exports = selectedExports.get(entry.unit.installer) ?? new Set<string>();
		return { plan: reachableBindingPlan(entry.plan, exports), exports };
	});
	// A shared C dependency can call a callback registered through another library.
	const hasCallbacks = selections.some((selection) => selection.plan.hasCallbacks);
	const units = prepared.libraries.map((entry, index) =>
		generateBindingUnit(
			entry.contract.name,
			entry.contract.headers,
			entry.model,
			{ ...selections[index]!.plan, hasCallbacks },
			selections[index]!.exports,
		),
	);
	const externalUnits: Array<ExternalTranslationUnit> =
		output === "compiled"
			? []
			: [
					{
						id: "ffi-registry",
						source: {
							text: generateInstallerRegistry(units),
						},
						compileArguments: bindingArguments,
					},
				];
	for (const [index, entry] of prepared.libraries.entries()) {
		externalUnits.push({
			id: unitId("ffi", entry.contract.name, "binding"),
			source: {
				text:
					output === "compiled"
						? compiledBindingSource(entry, units[index]!)
						: units[index]!.source,
			},
			compileArguments: [...bindingArguments, ...entry.library.compileArguments],
		});
		entry.library.sources.forEach((source, index) => {
			externalUnits.push({
				id: unitId("ffi", entry.contract.name, String(index), path.basename(source)),
				source: { path: source },
				compileArguments: entry.library.compileArguments,
			});
		});
	}
	return {
		externalUnits,
		linkInputs: prepared.libraries.flatMap((entry) => entry.library.linkInputs),
		needsHostEventLoop:
			hasCallbacks ||
			selections.some(({ plan }) =>
				plan.functions.some(({ async }) => async !== undefined),
			),
	};
}

/**
 * The machine compiler's ordinary direct call is a platform C ABI call. Keep the
 * JS entry and the actual library call in C so Clang handles the target's record,
 * variadic and callback ABI using the same headers as contract extraction.
 */
function compiledBindingSource(
	entry: PreparedLibraries["libraries"][number],
	unit: BindingUnit,
): string {
	const retained = new Set(unit.exports);
	return [
		unit.source,
		"struct MalEnv;",
		...entry.unit.exports.flatMap((name, index) => {
			const symbol = ffiExportSymbol(entry.contract.name, index);
			// Keep the module's cell layout stable when another module changes which
			// exports it reads. Unobserved cells need no native function or constant.
			const body = retained.has(name)
				? `return mal_ffi_export(vm, &mal_ffi_library, ${JSON.stringify(name)});`
				: "(void) vm; return mal_ffi_undefined();";
			return [
				`MalValue ${symbol}(MalVm *vm, MalValue, const MalValue *, int32_t, MalValue, struct MalEnv *, MalValue, void *) {`,
				`	${body}`,
				"}",
			];
		}),
		"",
	].join("\n");
}

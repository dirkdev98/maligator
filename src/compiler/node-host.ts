// Runtime pack preparation binds host imports to the slots this table numbers, so
// it shares the module with the compiler. It must import no other compiler module.
import {
	NATIVE_NODE_MODULES,
	NODE_PREFIX_ONLY_MODULES,
	SOURCE_NODE_MODULES,
} from "../../contracts/runtime/host-modules.ts";
import {
	NODE_SURFACE_NAMES,
	NODE_SURFACE_UNAVAILABLE,
} from "../../contracts/runtime/node-surface-names.generated.ts";
import type { NodeSurfacePlatform } from "../../contracts/runtime/node-surface-names.generated.ts";
export type { NodeSurfacePlatform };
import { lookupPlatformModule } from "../platform/catalog.ts";

/**
 * Rows every Node module needs. Their native code returns BigInts, Maps and Sets and
 * calls JSON for programs that never name them.
 */
export const NODE_INTRINSIC_INSTALLERS = ["bigint", "json", "map", "set"] as const;

interface NodeHostModule {
	readonly specifier: string;
	readonly installer: string;
	readonly named: ReadonlyArray<string>;
	readonly needsHost?: boolean;
	readonly deferredInPortableRunner?: boolean;
	/**
	 * Rows beyond `NODE_INTRINSIC_INSTALLERS` whose intrinsics the module's native code
	 * uses even when the program never names them.
	 */
	readonly intrinsicInstallers?: ReadonlyArray<"date" | "timers" | "workers">;
	readonly webFetch?: boolean;
	readonly webStreams?: boolean;
	readonly webURL?: boolean;
}

function nativeModule(
	specifier: string,
	options: Omit<NodeHostModule, "specifier" | "installer" | "named"> = {},
): NodeHostModule {
	const module = NATIVE_NODE_MODULES.find(({ id }) => id === specifier);
	if (module === undefined)
		throw new Error(`missing native module contract for ${specifier}`);
	return {
		specifier,
		installer: module.installer.slice("mal_host_install_".length),
		named: NODE_SURFACE_NAMES[specifier] ?? [],
		deferredInPortableRunner: true,
		...options,
	};
}

const nodeModulesBeforeWorkers: ReadonlyArray<NodeHostModule> = [
	nativeModule("node:assert", { deferredInPortableRunner: false }),
	nativeModule("node:assert/strict", { deferredInPortableRunner: false }),
	nativeModule("node:events", { deferredInPortableRunner: false }),
	nativeModule("node:buffer", { deferredInPortableRunner: false, webFetch: true }),
	nativeModule("node:util", { deferredInPortableRunner: false }),
	nativeModule("node:http", {
		deferredInPortableRunner: false,
		needsHost: true,
		webFetch: true,
		webURL: true,
	}),
	nativeModule("node:net", { deferredInPortableRunner: false, needsHost: true }),
	nativeModule("node:stream", {
		deferredInPortableRunner: false,
		needsHost: true,
		webStreams: true,
	}),
	nativeModule("node:zlib", {
		needsHost: true,
		webStreams: true,
	}),
	nativeModule("node:https", {
		needsHost: true,
		webFetch: true,
		webURL: true,
	}),
	nativeModule("node:crypto", {
		needsHost: true,
		intrinsicInstallers: ["date"],
		webStreams: true,
	}),
	nativeModule("node:fs", {
		needsHost: true,
		intrinsicInstallers: ["date"],
		webFetch: true,
		webURL: true,
	}),
	nativeModule("node:fs/promises", {
		needsHost: true,
		intrinsicInstallers: ["date"],
		webFetch: true,
		webURL: true,
	}),
	nativeModule("node:path"),
	nativeModule("node:path/posix"),
	nativeModule("node:path/win32"),
	nativeModule("node:url", { webURL: true }),
	nativeModule("node:os"),
	nativeModule("node:string_decoder"),
	nativeModule("node:child_process", {
		needsHost: true,
		webFetch: true,
		webURL: true,
	}),
	nativeModule("node:querystring"),
	nativeModule("node:timers", { needsHost: true, intrinsicInstallers: ["timers"] }),
	nativeModule("node:timers/promises", {
		needsHost: true,
		intrinsicInstallers: ["timers"],
	}),
	nativeModule("node:worker_threads", {
		needsHost: true,
		intrinsicInstallers: ["workers"],
	}),
	nativeModule("node:tty"),
	nativeModule("node:diagnostics_channel", { needsHost: true }),
	// createRequire can install a native module whose specifier is only known at runtime.
	nativeModule("node:module", {
		needsHost: true,
		webFetch: true,
		webURL: true,
	}),
	nativeModule("node:tls", {
		needsHost: true,
		webStreams: true,
	}),
	nativeModule("node:dns", { needsHost: true }),
	nativeModule("node:dns/promises", { needsHost: true }),
	nativeModule("node:stream/promises", {
		needsHost: true,
		webStreams: true,
	}),
	nativeModule("node:async_hooks"),
];

// The internal workers bindings already occupy the slots before these modules.
const nodeModulesAfterWorkers: ReadonlyArray<NodeHostModule> = [
	nativeModule("node:cluster"),
	nativeModule("node:console"),
	nativeModule("node:constants", {
		needsHost: true,
		webFetch: true,
		webURL: true,
	}),
	nativeModule("node:dgram", { needsHost: true }),
	nativeModule("node:domain"),
	nativeModule("node:inspector"),
	nativeModule("node:perf_hooks", { needsHost: true }),
	nativeModule("node:punycode"),
	nativeModule("node:readline", { needsHost: true }),
	nativeModule("node:readline/promises", { needsHost: true }),
	nativeModule("node:sqlite"),
	nativeModule("node:stream/consumers", {
		needsHost: true,
		webFetch: true,
	}),
	nativeModule("node:stream/web", { webStreams: true }),
	nativeModule("node:sys"),
	nativeModule("node:util/types"),
	nativeModule("node:v8"),
	nativeModule("node:vm"),
];

/** Complete native modules. Each installer publishes one CommonJS object and ESM bindings over it. */
export const NODE_HOST_MODULES: ReadonlyArray<NodeHostModule> = [
	...nodeModulesBeforeWorkers,
	...nodeModulesAfterWorkers,
];

export const NODE_HOST_NAMESPACE = "*";

export const WORKERS_MODULE = "maligator:workers";
export const INTERNAL_WORKERS_MODULE = "maligator:internal/workers";
export const EMBED_SOURCE_MODULE = "maligator:assets";
export const PROCESS_MODULE = "maligator:process";
/** Generated by the driver for the Maligator sources it compiles, not for programs. */
export const COMPILER_IDENTITY_MODULE = "maligator:compiler-identity";

const PLATFORM_SOURCE_MODULES = new Set([
	WORKERS_MODULE,
	EMBED_SOURCE_MODULE,
	"maligator:http",
	"maligator:fs",
	PROCESS_MODULE,
	COMPILER_IDENTITY_MODULE,
	"maligator:test",
]);

export function isPlatformSourceModule(specifier: string): boolean {
	return PLATFORM_SOURCE_MODULES.has(specifier);
}

/** Starts a request for one file of a platform source module. */
export const PLATFORM_FILE_PREFIX = "\0platform:";

/** The request that loads export `name` of `specifier`, from the file that defines it. */
export function platformExportRequest(specifier: string, name: string): string {
	const file = isPlatformSourceModule(specifier)
		? lookupPlatformModule(specifier)?.exports.find((entry) => entry.name === name)
				?.sourceFile
		: undefined;
	return file === undefined ? specifier : PLATFORM_FILE_PREFIX + file;
}

function platformModule(
	specifier: string,
	options: Omit<NodeHostModule, "specifier" | "installer" | "named"> = {},
): NodeHostModule {
	const platform = lookupPlatformModule(specifier);
	if (platform?.kind !== "native")
		throw new Error(`missing native module contract for ${specifier}`);
	return {
		specifier,
		installer: platform.installer.slice("mal_host_install_".length),
		named: platform.exports.map(({ name }) => name),
		deferredInPortableRunner: true,
		...options,
	};
}

export const WORKERS_HOST_MODULE: NodeHostModule = {
	...platformModule(INTERNAL_WORKERS_MODULE),
	installer: "workers",
};

export const PLATFORM_HOST_MODULES: ReadonlyArray<NodeHostModule> = [
	platformModule("maligator:application"),
	platformModule("maligator:internal/http", {
		needsHost: true,
		webFetch: true,
		webURL: true,
	}),
	platformModule("maligator:internal/fetch", {
		needsHost: true,
		webFetch: true,
		webURL: true,
	}),
	platformModule("maligator:internal/fs", { needsHost: true, webURL: true }),
	platformModule("maligator:internal/fs-descriptor", { needsHost: true }),
	platformModule("maligator:internal/fs-stream", { needsHost: true, webStreams: true }),
	platformModule("maligator:internal/fs-watch", { needsHost: true }),
	platformModule("maligator:internal/http2"),
];

/** The process installer also provides the realm's `process` global. */
export const PROCESS_HOST_MODULE = nativeModule("node:process", {
	deferredInPortableRunner: false,
});

export const HOST_IMPORTS = [
	...[
		PROCESS_HOST_MODULE,
		...nodeModulesBeforeWorkers,
		WORKERS_HOST_MODULE,
		...nodeModulesAfterWorkers,
	].flatMap(({ specifier, installer, named }) =>
		["default", ...named, NODE_HOST_NAMESPACE].map((imported) => ({
			specifier,
			imported,
			installer,
		})),
	),
	...PLATFORM_HOST_MODULES.flatMap(({ specifier, installer, named }) =>
		[...named, NODE_HOST_NAMESPACE].map((imported) => ({
			specifier,
			imported,
			installer,
		})),
	),
] as const;

/**
 * Slots by specifier, then imported name. Export resolution asks for the slot of every
 * module it visits, most of them not host modules, so a scan of the table per question
 * would dominate the serial work of a large build's coordinator.
 */
const hostImportSlots = new Map<string, Map<string, number>>();
HOST_IMPORTS.forEach(({ specifier, imported }, slot) => {
	let names = hostImportSlots.get(specifier);
	if (!names) hostImportSlots.set(specifier, (names = new Map<string, number>()));
	if (!names.has(imported)) names.set(imported, slot);
});

export function hostImportSlot(specifier: string, imported: string): number {
	return hostImportSlots.get(specifier)?.get(imported) ?? -1;
}

export function hostImportForPlatform(
	specifier: string,
	imported: string,
	platform: NodeSurfacePlatform | undefined,
): number {
	if (
		platform !== undefined &&
		NODE_SURFACE_UNAVAILABLE[platform][specifier]?.includes(imported)
	)
		return -1;
	return hostImportSlot(specifier, imported);
}

/** The slot of an import that every platform has, or -1. */
export function hostImportEverywhere(specifier: string, imported: string): number {
	const lacks = Object.values(NODE_SURFACE_UNAVAILABLE).some((missing) =>
		missing[specifier]?.includes(imported),
	);
	return lacks ? -1 : hostImportSlot(specifier, imported);
}

export function hostImportKey(specifier: string, imported: string): string {
	return `${specifier}#${imported}`;
}

const bareNames = new Map<string, string>([
	["process", "node:process"],
	...[
		...NODE_HOST_MODULES.map(({ specifier }) => specifier),
		...SOURCE_NODE_MODULES.keys(),
	]
		.filter((specifier) => !NODE_PREFIX_ONLY_MODULES.has(specifier))
		.map((specifier) => [specifier.slice(5), specifier] as const),
]);

export function canonicalHostSpecifier(specifier: string): string {
	return bareNames.get(specifier) ?? specifier;
}

export function sourceNodeModule(specifier: string): string | undefined {
	return SOURCE_NODE_MODULES.get(canonicalHostSpecifier(specifier));
}

/** Whether the compiler or the runtime provides the module, so it needs no file. */
export function isBuiltinModule(specifier: string): boolean {
	return (
		hostImportSlot(canonicalHostSpecifier(specifier), NODE_HOST_NAMESPACE) >= 0 ||
		sourceNodeModule(specifier) !== undefined ||
		isPlatformSourceModule(specifier)
	);
}

export const sourceNodeModuleIds = [...SOURCE_NODE_MODULES.keys()];

export function sourceBuiltinNames(id: string): ReadonlyArray<string> {
	return NODE_PREFIX_ONLY_MODULES.has(id) ? [id] : [id, id.slice(5)];
}

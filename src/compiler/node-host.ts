// Runtime pack preparation binds host imports to the slots this table numbers, so
// the bootstrap shares the module with the compiler. It must import no other
// compiler module; the bootstrap import audit holds it to that.
import {
	NATIVE_NODE_MODULES,
	NODE_PREFIX_ONLY_MODULES,
	SOURCE_NODE_MODULES,
} from "../../contracts/runtime/host-modules.ts";
import { lookupPlatformModule } from "../platform/catalog.ts";

const assertExports = [
	"Assert",
	"AssertionError",
	"deepEqual",
	"deepStrictEqual",
	"doesNotMatch",
	"doesNotReject",
	"doesNotThrow",
	"equal",
	"fail",
	"ifError",
	"match",
	"notDeepEqual",
	"notDeepStrictEqual",
	"notEqual",
	"notStrictEqual",
	"ok",
	"partialDeepStrictEqual",
	"rejects",
	"strict",
	"strictEqual",
	"throws",
] as const;

interface NodeHostModule {
	readonly specifier: string;
	readonly installer: string;
	readonly named: ReadonlyArray<string>;
	readonly needsHost?: boolean;
	readonly deferredInPortableRunner?: boolean;
	/** Rows whose intrinsics the module's native code uses even when the program never names them. */
	readonly intrinsicInstallers?: ReadonlyArray<
		"date" | "json" | "map" | "set" | "timers" | "workers"
	>;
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
		named: module.named,
		deferredInPortableRunner: true,
		...options,
	};
}

const nodeModulesBeforeWorkers: ReadonlyArray<NodeHostModule> = [
	{ specifier: "node:assert", installer: "node_assert", named: assertExports },
	{
		specifier: "node:assert/strict",
		installer: "node_assert_strict",
		named: assertExports,
	},
	{
		specifier: "node:events",
		installer: "node_events",
		named: [
			"EventEmitter",
			"EventEmitterAsyncResource",
			"addAbortListener",
			"captureRejectionSymbol",
			"captureRejections",
			"defaultMaxListeners",
			"errorMonitor",
			"getEventListeners",
			"getMaxListeners",
			"init",
			"listenerCount",
			"on",
			"once",
			"setMaxListeners",
			"usingDomains",
		],
	},
	{
		specifier: "node:buffer",
		installer: "node_buffer",
		named: [
			"Blob",
			"Buffer",
			"File",
			"INSPECT_MAX_BYTES",
			"atob",
			"btoa",
			"constants",
			"isAscii",
			"isUtf8",
			"kMaxLength",
			"kStringMaxLength",
			"resolveObjectURL",
			"transcode",
		],
		webFetch: true,
	},
	{
		specifier: "node:util",
		installer: "node_util",
		named: [
			"MIMEParams",
			"MIMEType",
			"TextDecoder",
			"TextEncoder",
			"_extend",
			"aborted",
			"callbackify",
			"convertProcessSignalToExitCode",
			"debounce",
			"debug",
			"debuglog",
			"deprecate",
			"diff",
			"format",
			"formatWithOptions",
			"getCallSites",
			"getSystemErrorMap",
			"getSystemErrorMessage",
			"getSystemErrorName",
			"inherits",
			"inspect",
			"isArray",
			"isDeepStrictEqual",
			"isPartialDeepStrictEqual",
			"markPromiseAsHandled",
			"parseArgs",
			"parseEnv",
			"promisify",
			"stripVTControlCharacters",
			"styleText",
			"toUSVString",
			"transferableAbortController",
			"transferableAbortSignal",
			"types",
		],
		intrinsicInstallers: ["map"],
	},
	{
		specifier: "node:http",
		installer: "node_http",
		named: [
			"Agent",
			"ClientRequest",
			"CloseEvent",
			"IncomingMessage",
			"METHODS",
			"MessageEvent",
			"OutgoingMessage",
			"STATUS_CODES",
			"Server",
			"ServerResponse",
			"WebSocket",
			"createServer",
			"get",
			"globalAgent",
			"isValidHeaderName",
			"isValidHeaderValue",
			"maxHeaderSize",
			"request",
			"setMaxIdleHTTPParsers",
			"validateHeaderName",
			"validateHeaderValue",
		],
		intrinsicInstallers: ["set"],
		needsHost: true,
		webFetch: true,
		webURL: true,
	},
	{
		specifier: "node:net",
		installer: "node_net",
		named: [
			"BlockList",
			"Server",
			"Socket",
			"connect",
			"createConnection",
			"createServer",
			"getDefaultAutoSelectFamily",
			"getDefaultAutoSelectFamilyAttemptTimeout",
			"isIP",
			"isIPv4",
			"isIPv6",
			"setDefaultAutoSelectFamily",
			"setDefaultAutoSelectFamilyAttemptTimeout",
		],
		intrinsicInstallers: ["set"],
		needsHost: true,
	},
	{
		specifier: "node:stream",
		installer: "node_stream",
		named: [
			"Duplex",
			"PassThrough",
			"Readable",
			"Stream",
			"Transform",
			"Writable",
			"addAbortSignal",
			"compose",
			"destroy",
			"duplexPair",
			"finished",
			"getDefaultHighWaterMark",
			"isDestroyed",
			"isDisturbed",
			"isErrored",
			"isReadable",
			"isWritable",
			"pipeline",
			"promises",
			"setDefaultHighWaterMark",
		],
		intrinsicInstallers: ["set"],
		needsHost: true,
		webStreams: true,
	},
	nativeModule("node:zlib", {
		needsHost: true,
		intrinsicInstallers: ["set"],
		webStreams: true,
	}),
	nativeModule("node:https", {
		needsHost: true,
		intrinsicInstallers: ["set"],
		webFetch: true,
		webURL: true,
	}),
	nativeModule("node:crypto", {
		needsHost: true,
		intrinsicInstallers: ["date", "map", "set"],
		webStreams: true,
	}),
	nativeModule("node:fs", {
		needsHost: true,
		intrinsicInstallers: ["date", "set"],
		webFetch: true,
		webURL: true,
	}),
	nativeModule("node:fs/promises", {
		needsHost: true,
		intrinsicInstallers: ["date", "set"],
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
		intrinsicInstallers: ["set"],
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
		intrinsicInstallers: ["map", "set", "workers"],
	}),
	nativeModule("node:tty"),
	nativeModule("node:diagnostics_channel", { needsHost: true }),
	// createRequire can install a native module whose specifier is only known at runtime.
	nativeModule("node:module", {
		needsHost: true,
		intrinsicInstallers: ["json", "map", "set"],
		webFetch: true,
		webURL: true,
	}),
	nativeModule("node:tls", {
		needsHost: true,
		intrinsicInstallers: ["set"],
		webStreams: true,
	}),
	nativeModule("node:dns", { needsHost: true }),
	nativeModule("node:dns/promises", { needsHost: true }),
	nativeModule("node:stream/promises", {
		needsHost: true,
		intrinsicInstallers: ["set"],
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
		intrinsicInstallers: ["map", "set"],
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
		intrinsicInstallers: ["json"],
		webFetch: true,
	}),
	nativeModule("node:stream/web", { webStreams: true }),
	nativeModule("node:sys", { intrinsicInstallers: ["map"] }),
	nativeModule("node:util/types", { intrinsicInstallers: ["map"] }),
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

/**
 * `node:process` exports what Node 26 exports from it and the runtime's `process`
 * defines; Node's underscore-prefixed internals stay unexported. Like Node, the
 * bindings hold the values `process` had when the module was installed.
 */
export const PROCESS_HOST_MODULE: NodeHostModule = {
	specifier: "node:process",
	installer: "process",
	named: [
		"abort",
		"allowedNodeEnvironmentFlags",
		"arch",
		"argv",
		"argv0",
		"availableMemory",
		"binding",
		"chdir",
		"config",
		"constrainedMemory",
		"cpuUsage",
		"cwd",
		"debugPort",
		"dlopen",
		"domain",
		"emitWarning",
		"env",
		"execArgv",
		"execPath",
		"execve",
		"exit",
		"exitCode",
		"features",
		"getActiveResourcesInfo",
		"getBuiltinModule",
		"getegid",
		"geteuid",
		"getgid",
		"getgroups",
		"getuid",
		"hasUncaughtExceptionCaptureCallback",
		"hrtime",
		"initgroups",
		"kill",
		"loadEnvFile",
		"memoryUsage",
		"moduleLoadList",
		"nextTick",
		"pid",
		"platform",
		"ppid",
		"reallyExit",
		"ref",
		"release",
		"report",
		"resourceUsage",
		"setSourceMapsEnabled",
		"setUncaughtExceptionCaptureCallback",
		"setegid",
		"seteuid",
		"setgid",
		"setgroups",
		"setuid",
		"sourceMapsEnabled",
		"stderr",
		"stdin",
		"stdout",
		"threadCpuUsage",
		"title",
		"umask",
		"unref",
		"uptime",
		"version",
		"versions",
	],
};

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
for (const [slot, { specifier, imported }] of HOST_IMPORTS.entries()) {
	let names = hostImportSlots.get(specifier);
	if (!names) hostImportSlots.set(specifier, (names = new Map<string, number>()));
	if (!names.has(imported)) names.set(imported, slot);
}

export function hostImportSlot(specifier: string, imported: string): number {
	return hostImportSlots.get(specifier)?.get(imported) ?? -1;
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

export const sourceNodeModuleIds = [...SOURCE_NODE_MODULES.keys()];

export function sourceBuiltinNames(id: string): ReadonlyArray<string> {
	return NODE_PREFIX_ONLY_MODULES.has(id) ? [id] : [id, id.slice(5)];
}

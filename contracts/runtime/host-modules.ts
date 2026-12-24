/**
 * The host installers the runtime links by symbol and the `node:*` built-in modules
 * it can load. `builtinModules`, `isBuiltin` and the runtime's module loader table
 * are generated from these declarations, so the runtime and producers agree on which
 * specifiers resolve and which installer each one runs.
 */
export const HOST_MODULES_VERSION = 2;

/**
 * The C installer symbol for a module specifier: `mal_host_install_` followed by the
 * specifier with every non-alphanumeric run collapsed to `_`, so `node:child_process`
 * becomes `mal_host_install_node_child_process`.
 */
export function hostInstallerSymbol(specifier: string): string {
	return `mal_host_install_${specifier.replaceAll(/[^A-Za-z0-9]+/g, "_")}`;
}

/** Installs the free `process` global, which `node:process` also exports. */
export const PROCESS_INSTALLER = "mal_host_install_process";

/** Builds the `maligator:assets` handles of an image's embed declarations. */
export const EMBED_INSTALLER = "mal_host_install_maligator_assets";

/** Natively implemented built-ins, in the order of the runtime's installer table. */
export const NATIVE_NODE_MODULES = [
	"node:path",
	"node:path/posix",
	"node:path/win32",
	"node:fs",
	"node:fs/promises",
	"node:v8",
	"node:vm",
	"node:diagnostics_channel",
	"node:domain",
	"node:dns",
	"node:dns/promises",
	"node:worker_threads",
	"node:module",
	"node:child_process",
	"node:cluster",
	"node:console",
	"node:crypto",
	"node:perf_hooks",
	"node:tls",
	"node:events",
	"node:tty",
	"node:util",
	"node:util/types",
	"node:sys",
	"node:constants",
	"node:punycode",
	"node:buffer",
	"node:process",
	"node:assert",
	"node:assert/strict",
	"node:async_hooks",
	"node:stream",
	"node:stream/promises",
	"node:stream/consumers",
	"node:stream/web",
	"node:http",
	"node:https",
	"node:inspector",
	"node:timers",
	"node:timers/promises",
	"node:url",
	"node:querystring",
	"node:readline",
	"node:readline/promises",
	"node:dgram",
	"node:net",
	"node:os",
	"node:string_decoder",
	"node:zlib",
	"node:sqlite",
].map((id) => ({
	id,
	installer: id === "node:process" ? PROCESS_INSTALLER : hostInstallerSymbol(id),
}));

/**
 * Built-ins implemented in TypeScript, keyed by specifier, with their source file
 * under `src/`. They evaluate as ordinary ES modules of the program.
 */
export const SOURCE_NODE_MODULES: ReadonlyMap<string, string> = new Map([
	["node:http2", "http2/node-http2.ts"],
	["node:test", "testing/node-test.ts"],
]);

export const SOURCE_NODE_SURFACE_FILES = [
	"src/http2/node-http2-constants.generated.ts",
	"src/testing/node-test-surface.generated.ts",
] as const;

/** Built-ins that Node itself only resolves with the `node:` prefix. */
export const NODE_PREFIX_ONLY_MODULES: ReadonlySet<string> = new Set([
	"node:sea",
	"node:sqlite",
	"node:test",
	"node:test/reporters",
]);

/**
 * The names the runtime reports through `builtinModules` and `isBuiltin`: bare names
 * first, then the built-ins that only resolve with their prefix, each group sorted.
 */
export function supportedNodeBuiltinNames(): Array<string> {
	const names = [
		...NATIVE_NODE_MODULES.map(({ id }) => id),
		...SOURCE_NODE_MODULES.keys(),
	]
		.map((id) => (NODE_PREFIX_ONLY_MODULES.has(id) ? id : id.slice("node:".length)))
		.sort();
	return [
		...names.filter((name) => !name.startsWith("node:")),
		...names.filter((name) => name.startsWith("node:")),
	];
}

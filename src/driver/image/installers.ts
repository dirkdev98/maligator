import { INTL_SERVICE_FEATURES } from "../../../contracts/runtime/intl-services.ts";
import type { EvalPolicy, IntlLanguages } from "../../build-config-values.ts";
import {
	FETCH_BODY,
	GLOBAL_OBJECT,
	HTTP_SOCKETS,
	languageMemberInstallers,
	OPTIONAL_MEMBERS,
} from "../../compiler/member-installers.ts";
import type { LanguageMember } from "../../compiler/member-installers.ts";
import {
	HOST_IMPORTS,
	hostImportKey,
	NODE_HOST_MODULES,
	NODE_INTRINSIC_INSTALLERS,
	PLATFORM_HOST_MODULES,
} from "../../compiler/node-host.ts";
import {
	OPTIONAL_GLOBAL_INSTALLERS,
	WEB_GLOBAL_INSTALLERS,
} from "./optional-globals.generated.ts";

function hostGlobals(installer: string): Array<string> {
	return HOST_IMPORTS.filter((entry) => entry.installer === installer).map(
		({ specifier, imported }) => hostImportKey(specifier, imported),
	);
}

const STDIN_IMPORT = hostImportKey("node:process", "stdin");
const TTY_READ_STREAM_IMPORT = hostImportKey("node:tty", "ReadStream");

const PERF_HOOKS = "node_perf_hooks";

const hostInstallers = new Set(HOST_IMPORTS.map(({ installer }) => installer));
hostInstallers.delete("process");
hostInstallers.delete("workers");
hostInstallers.delete(PERF_HOOKS);
for (const { installer } of PLATFORM_HOST_MODULES) hostInstallers.delete(installer);

/** A free global a module reads; `optional` when it only probes it with `typeof`. */
export interface GlobalUse {
	readonly name: string;
	readonly optional: boolean;
}

export interface Installer {
	/** The name the pack manifest lists; its row is `mal_poc_installer_<name>`. */
	readonly name: string;
	/**
	 * Globals the runtime does not declare for this row. They take precedence over
	 * the declarations, so a row can define one global of a larger runtime group.
	 */
	readonly globals?: ReadonlyArray<string>;
	/** Rows whose language components this row's installers use. */
	readonly requires?: ReadonlyArray<string>;
	readonly importOnly?: boolean;
	readonly deferredInPortableRunner?: boolean;
}

/**
 * Every installer, in the order a program's table lists them, which is the order
 * their host installers run in. The pack compiles `installers/<name>.c` for each.
 */
export const INSTALLERS: ReadonlyArray<Installer> = [
	{ name: "console", globals: ["console"] },
	{ name: "error_hooks" },
	{ name: "math" },
	{ name: "bigint", globals: ["BigInt64Array", "BigUint64Array"] },
	{ name: "json" },
	{ name: "map" },
	{ name: "set" },
	{ name: "weak_ref", deferredInPortableRunner: true },
	{ name: "finalization_registry", deferredInPortableRunner: true },
	{ name: "atomics", deferredInPortableRunner: true },
	{ name: "proxy", deferredInPortableRunner: true },
	{ name: "disposable_stack", deferredInPortableRunner: true },
	{ name: "temporal", requires: ["bigint"], deferredInPortableRunner: true },
	{ name: "intl", deferredInPortableRunner: true },
	...Object.values(INTL_SERVICE_FEATURES).map(({ cargo }) => ({
		name: cargo.replaceAll("-", "_"),
		deferredInPortableRunner: true,
	})),
	{ name: "url", deferredInPortableRunner: true },
	{ name: "regexp", globals: ["RegExp"], deferredInPortableRunner: true },
	{ name: "regexp_disabled", importOnly: true },
	{ name: "shadow_realm_disabled", importOnly: true },
	{ name: "unicode_normalization", deferredInPortableRunner: true },
	{ name: "import_meta", globals: ["import.meta"], importOnly: true },
	{ name: "date" },
	{ name: "performance" },
	{ name: "encoding" },
	{ name: "microtask", globals: ["queueMicrotask"] },
	{
		name: "timers",
		globals: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"],
	},
	{ name: "immediates", globals: ["setImmediate", "clearImmediate"] },
	{ name: "events" },
	{ name: "basics" },
	{ name: "message_events" },

	{ name: "streams", deferredInPortableRunner: true },
	{ name: "stream_transfer", importOnly: true, deferredInPortableRunner: true },
	{ name: "compression", deferredInPortableRunner: true },
	{ name: "url_pattern", deferredInPortableRunner: true },
	{ name: "fetch", requires: ["json"], deferredInPortableRunner: true },
	{ name: "fetch_client", requires: ["json"], deferredInPortableRunner: true },
	{ name: "websocket", deferredInPortableRunner: true },
	{ name: "crypto", requires: ["map", "set"], deferredInPortableRunner: true },
	// Ahead of node:tty, which builds ReadStream.prototype on Readable.prototype once
	// this row has said how a ReadStream reads.
	{
		name: "tty_read_stream",
		globals: [TTY_READ_STREAM_IMPORT],
		requires: ["node_tty"],
		importOnly: true,
		deferredInPortableRunner: true,
	},
	// Ahead of node:http, whose prototypes and servers take what this row adds.
	{ name: "node_http_sockets", importOnly: true, deferredInPortableRunner: true },
	// Ahead of `process`, whose node:process bindings read stdin as they install.
	{
		name: "process_stdin",
		globals: [STDIN_IMPORT],
		requires: ["process"],
		deferredInPortableRunner: true,
	},
	{
		name: "process",
		// It also defines `global`, Node's name for the global object.
		globals: [
			"process",
			"global",
			...hostGlobals("process").filter((key) => key !== STDIN_IMPORT),
		],
	},
	{ name: "node_buffer_global", globals: ["Buffer"], deferredInPortableRunner: true },
	{
		name: "workers",
		globals: [
			"MessageChannel",
			"MessagePort",
			"BroadcastChannel",
			...hostGlobals("workers"),
		],
		requires: ["events", "message_events", "map", "set"],
		deferredInPortableRunner: true,
	},
	// It extends the `performance` global, and the classes it exports are globals too.
	{
		name: PERF_HOOKS,
		globals: [
			...NODE_HOST_MODULES.filter(({ installer }) => installer === PERF_HOOKS)
				.flatMap(({ named }) => named)
				.filter((name) => name.startsWith("Performance")),
			...hostGlobals(PERF_HOOKS),
		],
		deferredInPortableRunner: true,
	},
	...[...hostInstallers].map((name) => ({
		name,
		globals: hostGlobals(name).filter((key) => key !== TTY_READ_STREAM_IMPORT),
		importOnly: true,
	})),
	...PLATFORM_HOST_MODULES.map((module) => ({
		name: module.installer,
		globals: hostGlobals(module.installer),
		requires: module.webFetch
			? ["fetch", "url"]
			: module.webStreams
				? ["streams"]
				: module.webURL
					? ["url"]
					: undefined,
		deferredInPortableRunner: module.deferredInPortableRunner,
		importOnly: true,
	})),
	{
		name: "assets",
		globals: ["maligator:assets"],
		importOnly: true,
		deferredInPortableRunner: true,
	},
];

/** A use of the global object itself, which selects every installer, none of them required. */
export const GLOBAL_OBJECT_USE: ReadonlyArray<GlobalUse> = [
	{ name: GLOBAL_OBJECT, optional: true },
];

/** What code compiled at run time can reach: every global, and the resolver of its imports. */
export const EVAL_CODE_USE: ReadonlyArray<GlobalUse> = [
	...GLOBAL_OBJECT_USE,
	{ name: "import.meta", optional: false },
];

const importsOnly = new Set(
	INSTALLERS.filter((installer) => installer.importOnly).map(({ name }) => name),
);

const installerNames = new Set(INSTALLERS.map(({ name }) => name));
const installerOf = new Map([
	...OPTIONAL_GLOBAL_INSTALLERS,
	...WEB_GLOBAL_INSTALLERS,
	...INSTALLERS.flatMap(({ globals = [], name }) =>
		globals.map((global) => [global, name] as const),
	),
]);

const requiredInstallers = new Map<string, ReadonlyArray<string>>([
	...INSTALLERS.flatMap(({ name, requires }) =>
		requires === undefined ? [] : [[name, requires] as const],
	),
	...NODE_HOST_MODULES.map(
		({ installer, intrinsicInstallers = [] }) =>
			[installer, [...NODE_INTRINSIC_INSTALLERS, ...intrinsicInstallers]] as const,
	),
]);

/** Host exports that need the same rows as a read of the member they name. */
const memberImports = new Map(
	[
		["node:process", "allowedNodeEnvironmentFlags"] as const,
		["node:sys", "stripVTControlCharacters"] as const,
		["node:util", "stripVTControlCharacters"] as const,
	].map(([specifier, member]) => [hostImportKey(specifier, member), member]),
);

/**
 * The globals of several families or modules as one sorted list: a name is optional
 * only where every use of it is.
 */
export function mergeGlobals(
	lists: Iterable<ReadonlyArray<GlobalUse>>,
): ReadonlyArray<GlobalUse> {
	const merged = new Map<string, boolean>();
	for (const list of lists)
		for (const { name, optional } of list)
			merged.set(name, (merged.get(name) ?? true) && optional);
	return [...merged]
		.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
		.map(([name, optional]) => ({ name, optional }));
}

/** Engine capabilities of an application linked against a general-purpose pack. */
export interface EngineSelection {
	readonly eval?: EvalPolicy;
	readonly regexp: boolean;
	readonly temporal: boolean;
	readonly intl: {
		readonly enabled: boolean;
		readonly features: ReadonlyArray<string>;
		readonly languages: IntlLanguages;
	};
}

/**
 * The installers a program's modules select from `provided`, the pack's, in table
 * order. Global and member reads fail the build when the pack lacks a required
 * installer. A `typeof` probe selects an installer the pack has and otherwise
 * reads undefined, as feature detection expects.
 */
export function selectInstallers(
	modules: Iterable<{
		readonly id: string;
		readonly globals: ReadonlyArray<GlobalUse>;
		readonly languageMembers: ReadonlyArray<LanguageMember>;
		/** Rows the module may use when the pack provides them, named directly. */
		readonly installers?: ReadonlyArray<string>;
	}>,
	provided: ReadonlyArray<string>,
	pack: string,
	engine?: EngineSelection,
): ReadonlyArray<string> {
	const omitted = new Set<string>();
	if (engine?.regexp === false) omitted.add("regexp");
	if (engine?.temporal === false) omitted.add("temporal");
	if (engine?.intl.enabled === false) omitted.add("intl");
	if (engine !== undefined) {
		const features = new Set(engine.intl.features);
		for (const [service, { cargo }] of Object.entries(INTL_SERVICE_FEATURES))
			if (!engine.intl.enabled || (features.size > 0 && !features.has(service)))
				omitted.add(cargo.replaceAll("-", "_"));
	}
	const available = new Set(provided.filter((name) => installerNames.has(name)));
	const selected = new Set<string>();
	const missing = new Map<string, { read: string; module: string }>();
	function requireInstaller(
		installer: string,
		module: string,
		read: string,
		optional = false,
	) {
		if (omitted.has(installer)) return;
		if (available.has(installer)) {
			selected.add(installer);
			for (const requirement of requiredInstallers.get(installer) ?? [])
				requireInstaller(requirement, module, read, optional);
			if (installer.startsWith("intl_")) requireInstaller("intl", module, read, optional);
		} else if (!optional && !missing.has(installer))
			missing.set(installer, { read, module });
	}
	let readsBody = false;
	let usesHttpSockets = false;
	if (engine?.regexp === false)
		requireInstaller("regexp_disabled", "the application", "engine.regexp: false");
	for (const { id, globals, languageMembers, installers = [] } of modules) {
		for (const installer of installers)
			requireInstaller(installer, id, "a built-in", true);
		for (const { name, optional } of globals) {
			if (name === GLOBAL_OBJECT) {
				for (const installer of provided)
					if (!importsOnly.has(installer) && !omitted.has(installer))
						selected.add(installer);
				continue;
			}
			const installer = installerOf.get(name);
			if (installer === undefined) continue;
			requireInstaller(installer, id, `\`${name}\``, optional);
			for (const requirement of languageMemberInstallers(memberImports.get(name) ?? ""))
				requireInstaller(requirement, id, `\`${name}\``, optional);
		}
		for (const member of languageMembers) {
			readsBody ||= member === FETCH_BODY || member === null;
			usesHttpSockets ||= member === HTTP_SOCKETS;
			for (const requirement of languageMemberInstallers(member))
				requireInstaller(
					requirement,
					id,
					member === null ? "a computed property" : `the \`${member}\` member`,
					OPTIONAL_MEMBERS.has(member),
				);
		}
	}
	// A Fetch object turns an iterable's chunks into bytes by itself, but only the Buffer
	// row gives the chunks its body stream hands out Node's class.
	if (selected.has("fetch") && readsBody)
		requireInstaller("node_buffer_global", "the application", "Fetch body streams", true);
	if (usesHttpSockets && (selected.has("node_http") || selected.has("node_https")))
		requireInstaller(
			"node_http_sockets",
			"the application",
			"an HTTP connection's socket",
			true,
		);
	if (selected.has("streams") && (selected.has("workers") || selected.has("basics")))
		requireInstaller("stream_transfer", "the application", "transferable streams");
	if (missing.size > 0) {
		const lines = [...missing].map(
			([installer, { read, module }]) =>
				`${module} reads ${read}, which needs the \`${installer}\` installer`,
		);
		throw new Error(
			`the runtime pack ${pack} lacks installers this program needs; prepare a pack that provides them:\n${lines.join("\n")}`,
		);
	}
	return INSTALLERS.map(({ name }) => name).filter((name) => selected.has(name));
}

/** The symbol of an installer's row, in Mach-O form, as `elfSymbol` expects it. */
function installerSymbol(name: string): string {
	return `_mal_poc_installer_${name}`;
}

/** The symbols of a program's installer table (pack_installers.h), in Mach-O form. */
export const INSTALLER_COUNT_SYMBOL = "_mal_poc_installer_count";
export const INSTALLER_ROWS_SYMBOL = "_mal_poc_installer_rows";
/** Where a table's rows start, after the count. */
export const INSTALLER_ROWS_OFFSET = 8;

/**
 * A program's installer table: the row count, then a pointer to the pack's row of
 * each installer, which `pointers` leaves for the link to fill. A null follows the
 * rows, so the rows symbol stays inside its section when the table is empty.
 */
export function installerTable(installers: ReadonlyArray<string>): {
	readonly bytes: Uint8Array;
	readonly pointers: ReadonlyArray<{ readonly offset: number; readonly symbol: string }>;
} {
	const bytes = new Uint8Array(INSTALLER_ROWS_OFFSET + 8 * (installers.length + 1));
	new DataView(bytes.buffer).setInt32(0, installers.length, true);
	return {
		bytes,
		pointers: installers.map((name, index) => ({
			offset: INSTALLER_ROWS_OFFSET + 8 * index,
			symbol: installerSymbol(name),
		})),
	};
}

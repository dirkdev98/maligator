/**
 * Module identity, specifier resolution and the cross-module interface. A module id
 * is the module's real path as a normalized POSIX path relative to the package root,
 * so emitted symbols and record keys do not depend on where the checkout lives. A
 * module outside the root keeps the leading `..` segments that reach it. A module of
 * the compiler's own library is named by its path there instead.
 */

/** The symbol the runtime pack calls to start the program: the entry module's launcher. */
export const ENTRY_SYMBOL = "_mal_app_main";

/** The family name of a module's top-level body. Not a valid identifier, so it never collides. */
export const MODULE_BODY = "<module>";

/**
 * The entry module's family that starts the program: it initializes the modules,
 * then evaluates the entry body. A body with top-level await is an async function
 * that the module evaluation order resumes, so the body cannot be the process entry
 * itself.
 */
export const ENTRY_LAUNCHER = "<main>";

export const MODULE_INSTANTIATE = "<instantiate>";

export const COMMONJS_WRAPPER = "<commonjs>";
export const COMMONJS_EXPORT_GUARD = "<CommonJS exports>";

/** What an ES module can import of any CommonJS module, before the names that it exports. */
export const COMMONJS_WHOLE = ["default", "module.exports"] as const;

/**
 * How many of a module's cells the definition of a family counts. A module body owns them. The
 * cells of a CommonJS module stand for its names, which its wrapper gets an object for. That
 * can have a `default` as well, which no cell stands for.
 */
export function countedCells(family: string, moduleCells = 0): number {
	if (family === COMMONJS_WRAPPER) {
		const names = moduleCells - COMMONJS_WHOLE.length;
		return names > 0 ? names + 1 : 0;
	}
	return family === MODULE_BODY ? moduleCells : 0;
}

export const CommonJSParameter = {
	exports: 0,
	require: 1,
	module: 2,
	__filename: 3,
	__dirname: 4,
} as const;

export type ModuleRole = "entry" | "entry-worker" | "dependency" | "worker" | "pool";

export function isEntryRole(role: ModuleRole): boolean {
	return role === "entry" || role === "entry-worker";
}

export function startsThread(role: ModuleRole): boolean {
	return role === "worker" || role === "entry-worker" || role === "pool";
}

/**
 * Prefixes the id of a file that runs as a Script. A Script is never in the module
 * map, so the plain id stays the file's Module record, which every import of the
 * file loads, and a file that runs both ways compiles once per goal.
 */
export const SCRIPT_MODULE_PREFIX = "maligator:script:";

/** The id of the file a Script runs, or undefined when `id` is not a Script's. */
export function scriptFile(id: string): string | undefined {
	return id.startsWith(SCRIPT_MODULE_PREFIX)
		? id.slice(SCRIPT_MODULE_PREFIX.length)
		: undefined;
}

/**
 * Prefixes the id of a library module that the compiler adds to a program, by its path in
 * the library. The program then names no place its compiler ran from, so compilers at
 * different places build the same one.
 */
export const LIBRARY_MODULE_PREFIX = "maligator:library/";

export function isLibraryModule(id: string): boolean {
	return id.startsWith(LIBRARY_MODULE_PREFIX);
}

/** Whether a module is the project's own, rather than a dependency's or one the build brings. */
export function isProjectModule(id: string): boolean {
	return !id.startsWith("maligator:") && !/(?:^|\/)node_modules\//.test(id);
}

/**
 * The `type` attributes an import can request. Each creates its own module for a file,
 * apart from the one the file's own format gives it.
 */
export const DATA_TYPES = ["json", "text", "bytes"] as const;

export type DataType = (typeof DATA_TYPES)[number];

/** The file of a data module's id, or the specifier of a request for one; any other text stays. */
export function withoutDataType(text: string): string {
	return text.replace(/^(?:maligator:|\0)data:(?:json|text|bytes):/u, "");
}

/** The file behind a module's id, whatever goal or type the file loads with. */
export function loadedFile(id: string): string {
	return withoutDataType(scriptFile(id) ?? id);
}

/**
 * For each module of a graph that cannot load or link, the module whose failure an
 * import of it reports. `failed` fail on their own, and a module fails with any module
 * it statically requests. Loading meets a module before its requests and linking after
 * them, both in source order (LoadRequestedModules, InnerModuleLinking). The answer
 * follows from the graph alone, so it is the same whatever order modules arrived in.
 */
export function importFailures(
	failed: ReadonlySet<string>,
	requests: ReadonlyMap<string, ReadonlyArray<string>>,
	phase: "load" | "link",
): Map<string, string> {
	const importers = new Map<string, Array<string>>();
	for (const [importer, targets] of requests)
		for (const target of targets) {
			const known = importers.get(target);
			if (known === undefined) importers.set(target, [importer]);
			else known.push(importer);
		}
	const failing = new Set(failed);
	for (const id of failing)
		for (const importer of importers.get(id) ?? []) failing.add(importer);
	const cause = (root: string): string => {
		const visited = new Set([root]);
		// The walk keeps its own stack, so a long chain of imports cannot exhaust the engine's.
		const path = [{ id: root, next: 0 }];
		for (;;) {
			const at = path[path.length - 1]!;
			if (phase === "load" && failed.has(at.id)) return at.id;
			const target = requests.get(at.id)?.[at.next++];
			if (target === undefined) {
				if (failed.has(at.id)) return at.id;
				path.pop();
			} else if (failing.has(target) && !visited.has(target)) {
				visited.add(target);
				path.push({ id: target, next: 0 });
			}
		}
	};
	return new Map([...failing].map((id) => [id, cause(id)]));
}

/**
 * What an importer may assume about one export. A caller compiled against an
 * interface stays valid while the interface is unchanged, whatever the body does.
 * A constant's value is a fact of its own, solved over the whole program; its
 * interface carries a digest of every constant definition in the module, since a
 * private constant can feed an exported one, so an edit that may change any
 * exported value also changes the interface.
 *
 * A `binding` is the name the module exports when that only gives a second name to a
 * function or cell. Whoever reads it can't tell, but star exports of the two conflict.
 */
export type ExportInterface =
	| {
			readonly kind: "function";
			readonly symbol: string;
			readonly binding?: string;
			readonly ignoresReceiver?: true;
	  }
	| { readonly kind: "host"; readonly slot: number }
	| { readonly kind: "constant"; readonly definitions: string; readonly local?: string }
	| {
			readonly kind: "state";
			readonly symbol: string;
			readonly slot: number;
			readonly local: string;
			readonly binding?: string;
			readonly definitions?: string;
			/** It holds an object whose properties `ModuleOutline.objects` describes. */
			readonly object?: true;
			/** Before initialization the cell throws, then it holds a function that ignores its receiver. */
			readonly ignoresReceiver?: true;
	  }
	| { readonly kind: "reexport"; readonly specifier: string; readonly name: string }
	| {
			readonly kind: "namespace";
			readonly specifier: string;
			/** The deferred namespace of an `import defer` binding the module exports. */
			readonly deferred?: true;
	  }
	| { readonly kind: "star"; readonly specifier: string }
	| { readonly kind: "missing" };

/**
 * Resolves `specifier` from `importerId` to a module id when a target exists.
 * Resolve-only requests use CommonJS resolution and supply a filename without a
 * loading edge. A driver follows the importer's real path and symbolic links.
 */
export type ImportResolver = (
	importerId: string,
	specifier: string,
	resolveOnly?: true,
) => string | undefined;

/** Whether a file holds TypeScript, which Node decides by the extension alone. */
export function isTypeScript(file: string): boolean {
	return /\.[cm]?ts$/u.test(file);
}

/** Whether an import can load `file` as source. A `require` takes any other extension too. */
export function importsSource(file: string): boolean {
	return /\.[cm]?[jt]s$/u.test(file) || !/[^/]\.[^/]*$/u.test(file);
}

/**
 * An `ImportResolver` for modules without files: joins a relative import to its
 * importer's directory.
 */
export function resolveSpecifier(
	importerId: string,
	specifier: string,
): string | undefined {
	if (!specifier.startsWith("./") && !specifier.startsWith("../")) return undefined;
	const base = importerId.split("/").slice(0, -1);
	return normalizeId([...base, ...specifier.split("/")]);
}

/** Joins id segments, dropping `.` and resolving `..`; `..` segments that climb above the root stay. */
function normalizeId(segments: ReadonlyArray<string>): string {
	const out: Array<string> = [];
	for (const segment of segments) {
		if (segment === "" || segment === ".") continue;
		if (segment === ".." && out.length > 0 && out[out.length - 1] !== "..") out.pop();
		else out.push(segment);
	}
	return out.join("/");
}

/**
 * The Mach-O symbol of a compiled function. Escaping is injective: `_` doubles and
 * every other byte outside [A-Za-z0-9] becomes `_xx`, so distinct modules and names
 * never share a symbol, and the result stays safe in an ld order file.
 */
export function familySymbol(moduleId: string, role: ModuleRole, family: string): string {
	if (family === ENTRY_LAUNCHER && isEntryRole(role)) return ENTRY_SYMBOL;
	if (symbols.id !== moduleId) {
		let known = moduleSymbols.get(moduleId);
		if (known === undefined) {
			if (moduleSymbols.size === 8) moduleSymbols.clear();
			known = {
				id: moduleId,
				prefix: `_mal$${escapeSymbolPart(moduleId)}$`,
				names: new Map(),
			};
			moduleSymbols.set(moduleId, known);
		}
		symbols = known;
	}
	let symbol = symbols.names.get(family);
	if (symbol === undefined) {
		symbol = symbols.prefix + escapeSymbolPart(family);
		if (family.length <= 256 && symbols.names.size < 1024)
			symbols.names.set(family, symbol);
	}
	return symbol;
}

interface ModuleSymbols {
	readonly id: string;
	readonly prefix: string;
	readonly names: Map<string, string>;
}

// Calls repeatedly name families of the module being emitted and its neighbors. Bound
// the names retained by each worker, which may be reused for a different build.
const moduleSymbols = new Map<string, ModuleSymbols>();
let symbols: ModuleSymbols = { id: "", prefix: "_mal$$", names: new Map() };

const encoder = new TextEncoder();

function escapeSymbolPart(text: string): string {
	let out = "";
	let start = 0;
	for (let at = 0; at < text.length; at++) {
		const code = text.charCodeAt(at);
		if (
			(code >= 0x30 && code <= 0x39) ||
			(code >= 0x41 && code <= 0x5a) ||
			(code >= 0x61 && code <= 0x7a)
		)
			continue;
		out += text.slice(start, at);
		if (code < 0x80) out += ESCAPED_BYTES[code]!;
		else {
			const point = text.codePointAt(at)!;
			// A property name can have half a pair, which the encoder would replace. These are the
			// bytes that UTF-8 leaves out for it.
			const isHalf = point >= 0xd800 && point <= 0xdfff;
			const bytes = isHalf
				? [0xed, 0x80 | ((point >> 6) & 0x3f), 0x80 | (point & 0x3f)]
				: encoder.encode(String.fromCodePoint(point));
			for (const byte of bytes) out += ESCAPED_BYTES[byte]!;
			if (point > 0xffff) at++;
		}
		start = at + 1;
	}
	return start === 0 ? text : out + text.slice(start);
}

const ESCAPED_BYTES: ReadonlyArray<string> = Array.from({ length: 256 }, (_, byte) =>
	byte === 0x5f ? "__" : `_${byte.toString(16).padStart(2, "0")}`,
);

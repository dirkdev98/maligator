/**
 * Module identity, specifier resolution and the cross-module interface. A module id
 * is the module's real path as a normalized POSIX path relative to the package root,
 * so emitted symbols and record keys do not depend on where the checkout lives. A
 * module outside the root keeps the leading `..` segments that reach it.
 */

import { NODE_HOST_MODULES, NODE_HOST_NAMESPACE } from "./node-host.ts";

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

/** Fixed native imports exposed by the pack, with one isolate slot per binding. */
const PROCESS_EXPORTS = [
	"default",
	"argv",
	"cwd",
	"env",
	"exit",
	"nextTick",
	"pid",
	"platform",
	"arch",
	"version",
	"versions",
	"execPath",
	"stdin",
	"stdout",
	"stderr",
] as const;

export const HOST_IMPORTS = [
	...PROCESS_EXPORTS.map((imported) => ({
		specifier: "node:process",
		imported,
		installer: "process",
	})),
	...NODE_HOST_MODULES.flatMap(({ specifier, installer, named }) =>
		["default", ...named, NODE_HOST_NAMESPACE].map((imported) => ({
			specifier,
			imported,
			installer,
		})),
	),
] as const;

export function hostImportSlot(specifier: string, imported: string): number {
	return HOST_IMPORTS.findIndex(
		(entry) => entry.specifier === specifier && entry.imported === imported,
	);
}

export function hostImportKey(specifier: string, imported: string): string {
	return `${specifier}#${imported}`;
}

export type ModuleRole = "entry" | "dependency";

/**
 * What an importer may assume about one export. A caller compiled against an
 * interface stays valid while the interface is unchanged, whatever the body does.
 * A constant's value is a fact of its own, solved over the whole program; its
 * interface carries a digest of every constant definition in the module, since a
 * private constant can feed an exported one, so an edit that may change any
 * exported value also changes the interface.
 */
export type ExportInterface =
	| { readonly kind: "function"; readonly symbol: string }
	| { readonly kind: "host"; readonly slot: number }
	| { readonly kind: "constant"; readonly definitions: string; readonly local?: string }
	| {
			readonly kind: "state";
			readonly symbol: string;
			readonly slot: number;
			readonly local: string;
			readonly definitions?: string;
	  }
	| { readonly kind: "reexport"; readonly specifier: string; readonly name: string }
	| { readonly kind: "namespace"; readonly specifier: string }
	| { readonly kind: "star"; readonly specifier: string }
	| { readonly kind: "missing" };

/**
 * The module an import of `specifier` from the module `importerId` loads, by id, or
 * undefined when it loads none. Only a driver that reads the file system can tell:
 * Node resolves an import against the importer's real path and follows symbolic
 * links, so two imports that `resolveSpecifier` joins differently may load one
 * module. A program without a file system resolves with `resolveSpecifier` itself.
 */
export type ImportResolver = (
	importerId: string,
	specifier: string,
) => string | undefined;

/**
 * Joins a relative import to its importer's directory, or returns undefined for
 * unsupported specifiers. A `.ts` or `.mts` specifier names the TypeScript file
 * itself, as Node's type stripping requires. The result is lexical: symbolic links
 * on the way are the `ImportResolver`'s to follow.
 */
export function resolveSpecifier(
	importerId: string,
	specifier: string,
): string | undefined {
	if (!specifier.startsWith("./") && !specifier.startsWith("../")) return undefined;
	if (!/\.(?:[cm]?js|m?ts)$/.test(specifier)) return undefined;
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
	if (family === ENTRY_LAUNCHER && role === "entry") return ENTRY_SYMBOL;
	return `_mal$${escapeSymbolPart(moduleId)}$${escapeSymbolPart(family)}`;
}

const encoder = new TextEncoder();

function escapeSymbolPart(text: string): string {
	let out = "";
	for (const byte of encoder.encode(text)) {
		const isAlphanumeric =
			(byte >= 0x30 && byte <= 0x39) ||
			(byte >= 0x41 && byte <= 0x5a) ||
			(byte >= 0x61 && byte <= 0x7a);
		if (isAlphanumeric) out += String.fromCharCode(byte);
		else if (byte === 0x5f) out += "__";
		else out += `_${byte.toString(16).padStart(2, "0")}`;
	}
	return out;
}

/**
 * Module identity, specifier resolution and the cross-module interface. A module id
 * is a normalized POSIX path relative to the package root, so emitted symbols and
 * record keys do not depend on where the checkout lives.
 */

/** The symbol the runtime pack calls for the entry module body. */
export const ENTRY_SYMBOL = "_mal_app_main";

/** The family name of a module's top-level body. Not a valid identifier, so it never collides. */
export const MODULE_BODY = "<module>";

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
	| { readonly kind: "constant"; readonly definitions: string }
	| { readonly kind: "missing" };

/** Resolves a relative import against its importer, or returns undefined for unsupported specifiers. */
export function resolveSpecifier(
	importerId: string,
	specifier: string,
): string | undefined {
	if (!specifier.startsWith("./") && !specifier.startsWith("../")) return undefined;
	if (!specifier.endsWith(".js") && !specifier.endsWith(".mjs")) return undefined;
	const base = importerId.split("/").slice(0, -1);
	return normalizeId([...base, ...specifier.split("/")]);
}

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
	if (family === MODULE_BODY) {
		if (role === "entry") return ENTRY_SYMBOL;
		throw new Error(`a dependency module body has no symbol: ${moduleId}`);
	}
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

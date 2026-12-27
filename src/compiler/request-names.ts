import { loadedFile, scriptFile } from "./graph.ts";

/**
 * A request whose written name must reach the resolver, for example when it names
 * a built-in that an alias replaces.
 */
export const ALIAS_REQUEST_PREFIX = "maligator:alias/";

type RequestMode = "import" | "require";

/** Request spellings selected by the import or require conditions of the package. */
export type RequestAliases = Readonly<
	Record<string, string | Readonly<Partial<Record<RequestMode, string>>>>
>;

export function aliasedRequest(
	aliases: RequestAliases | undefined,
	request: string,
	mode: RequestMode,
): string {
	if (aliases === undefined || !Object.hasOwn(aliases, request)) return request;
	const alias = aliases[request]!;
	return (typeof alias === "string" ? alias : alias[mode]) ?? request;
}

/** Names a request apart from an `import defer` of the same module. */
export function requestKey(specifier: string, deferred: boolean): string {
	return deferred ? `\0defer:${specifier}` : specifier;
}

/**
 * A module id as the path of a file URL relative to the source root, the way Node
 * spells the module's URL in a stack trace. The leading `..` segments of a module
 * outside the package root stay, for the pack to resolve against the root: a URL
 * path would drop them. A Script and a data module keep their prefix, so they never
 * share a name with another module record of their file.
 */
export function moduleFile(id: string): string {
	if (id !== lastModule.id) lastModule = { id, file: urlPath(id) };
	return lastModule.file;
}

/** The last answer of `moduleFile`, which every family of a module asks for. */
let lastModule = { id: "", file: "" };

function urlPath(id: string): string {
	const file = loadedFile(id);
	if (file !== id) return id.slice(0, id.length - file.length) + moduleFile(file);
	const climb = /^(?:\.\.\/)*/.exec(id)![0];
	const url = new URL("file:///");
	// The pathname setter leaves these alone, though a file name may hold them.
	url.pathname = `/${id.slice(climb.length).replace(/[%\\\n\r\t]/g, (character) => encodeURIComponent(character))}`;
	return climb + url.pathname.slice(1);
}

/** Why a program cannot import the native addon `name`. */
export function addonImport(name: string): string {
	return `cannot import the native addon ${JSON.stringify(name)}: a compiled program has no Node-API. Call native code through maligator:ffi instead.`;
}

/**
 * The file a module's code comes from, spelled as `moduleFile` spells it: what its
 * frames name and what its dynamic imports resolve against. A Script names its file.
 */
export function sourceFile(id: string): string {
	return moduleFile(scriptFile(id) ?? id);
}

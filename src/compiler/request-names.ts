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

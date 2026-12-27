import type { ESTree } from "meriyah";
import { traverseEstree } from "./estree-traversal.ts";
import { bindingAt } from "./lexical-binding.ts";

/**
 * Spells a request that the front end must not take for the module its text names: one of
 * a built-in that an alias replaces, or of a scheme no module has. The resolver looks up
 * the alias by the rest.
 */
export const ALIAS_REQUEST_PREFIX = "maligator:alias/";

type RequestMode = "import" | "require";

/**
 * How the front end reads each aliased request of a module: as the built-in its alias
 * names, behind `ALIAS_REQUEST_PREFIX`, or as written when only the resolver has to know.
 * The conditions of a package's `imports` can make it differ between the two modes.
 */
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

/**
 * Rewrites the literal requests of `program` in place, before anything classifies them.
 * Requests through a loader that `createRequire` returns are known only once its uses are
 * followed, so `collectLoaders` rewrites those. Returns what the changed ones ask for now, by
 * where they are.
 */
export function replaceAliasedRequests(
	program: ESTree.Program,
	aliases: RequestAliases,
	commonJS: boolean,
): Map<number, string> {
	const changed = new Map<number, string>();
	const replace = (
		node: ESTree.Node | null | undefined,
		mode: RequestMode = "import",
	) => {
		if (node?.type !== "Literal" || typeof node.value !== "string") return;
		const request = aliasedRequest(aliases, node.value, mode);
		if (request === node.value) return;
		changed.set(node.start ?? 0, request);
		node.value = request;
	};
	const parents = new Map<ESTree.Node, ESTree.Node>();
	const requires: Array<{ name: ESTree.Node; request: ESTree.Node | undefined }> = [];
	traverseEstree(program, (node, { parent }) => {
		if (parent !== null) parents.set(node, parent);
		switch (node.type) {
			case "ImportDeclaration":
			case "ExportNamedDeclaration":
			case "ExportAllDeclaration":
			case "ImportExpression":
				replace(node.source);
				break;
			case "CallExpression": {
				const { callee } = node;
				const resolves =
					callee.type === "MemberExpression" &&
					(callee.computed
						? callee.property.type === "Literal" && callee.property.value === "resolve"
						: callee.property.type === "Identifier" &&
							callee.property.name === "resolve");
				const loader = resolves ? callee.object : callee;
				if (loader.type === "MetaProperty") replace(node.arguments[0]);
				else if (commonJS && loader.type === "Identifier" && loader.name === "require")
					requires.push({ name: loader, request: node.arguments[0] });
			}
		}
	});
	// Bundled code often passes a `require` of its own to each of its modules.
	for (const { name, request } of requires)
		if (bindingAt(parents, name, "require") === undefined) replace(request, "require");
	return changed;
}

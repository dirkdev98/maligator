import type { ESTree } from "meriyah";
import { traverseEstree } from "./estree-traversal.ts";
import type { FrontendProfile } from "./frontend-profile.ts";
import { bindingAt } from "./lexical-binding.ts";

/** Most modules don't spell the property, so they need no walk of their syntax. */
const MODULE_REQUIRE = /\bmodule\s*(?:\?\.\s*\[?|[.[])\s*["']?require\b/;

function readsModuleRequire(node: ESTree.Node): node is ESTree.MemberExpression {
	if (node.type !== "MemberExpression") return false;
	const { object, property, computed } = node;
	return (
		object.type === "Identifier" &&
		object.name === "module" &&
		(computed
			? property.type === "Literal" && property.value === "require"
			: property.type === "Identifier" && property.name === "require")
	);
}

/**
 * Turns `module.require` in a CommonJS module into the `require` that Node's wrapper
 * passes, in place and before anything looks for requests. Both load a request the same
 * way, and only a use of `require` bundles what it names.
 *
 * A module that replaces either function, or the module object, keeps its reads.
 */
export function replaceModuleRequire(
	program: ESTree.Program,
	text: string,
	profile?: FrontendProfile,
): void {
	profile?.screen("module-require-screen", text);
	if (!MODULE_REQUIRE.test(text)) return;
	const parents = new Map<ESTree.Node, ESTree.Node>();
	const reads: Array<ESTree.MemberExpression> = [];
	const written: Array<ESTree.Identifier | ESTree.MemberExpression> = [];
	const isWritten = (node: ESTree.Node, parent: ESTree.Node): boolean => {
		switch (parent.type) {
			case "AssignmentExpression":
			case "AssignmentPattern":
			case "ForInStatement":
			case "ForOfStatement":
				return parent.left === node;
			case "UnaryExpression":
				return parent.operator === "delete";
			case "Property":
				return parent.value === node && parents.get(parent)?.type === "ObjectPattern";
			case "UpdateExpression":
			case "ArrayPattern":
			case "RestElement":
				return true;
			default:
				return false;
		}
	};
	traverseEstree(program, (node, { parent }) => {
		if (parent === null) return;
		parents.set(node, parent);
		if (readsModuleRequire(node)) (isWritten(node, parent) ? written : reads).push(node);
		else if (
			node.type === "Identifier" &&
			(node.name === "require" || node.name === "module") &&
			isWritten(node, parent)
		)
			written.push(node);
	});
	const isWrappers = (node: ESTree.Node, name: string) =>
		bindingAt(parents, node, name) === undefined;
	if (
		written.some((node) =>
			isWrappers(node, node.type === "Identifier" ? node.name : "module"),
		)
	)
		return;
	for (const read of reads) {
		if (!isWrappers(read, "module") || !isWrappers(read, "require")) continue;
		const { start, end, loc, range } = read;
		const replacement: ESTree.Identifier = {
			type: "Identifier",
			name: "require",
			start,
			end,
			loc,
			range,
		};
		const fields = parents.get(read) as unknown as Record<string, unknown>;
		for (const key of Object.keys(fields)) {
			const child = fields[key];
			if (child === read) fields[key] = replacement;
			else if (Array.isArray(child))
				for (let index = 0; index < child.length; index++)
					if (child[index] === read) child[index] = replacement;
		}
	}
}

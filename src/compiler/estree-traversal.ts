import type { ESTree } from "meriyah";
import { childFields } from "./syntax-children.ts";
import { syntaxProfile } from "./syntax-observation.ts";

/** A false visit result prunes the current node's children. */
export function traverseEstree(
	root: ESTree.Node,
	visit: (
		node: ESTree.Node,
		context: { parent: ESTree.Node | null; key: string | number | null },
	) => boolean | void,
): void {
	const observe = syntaxProfile?.visit("parent-aware-inspection", visit) ?? visit;
	const walk = (
		value: unknown,
		parent: ESTree.Node | null,
		key: string | number | null,
	): void => {
		if (Array.isArray(value)) {
			for (let index = 0; index < value.length; index++)
				walk(value[index], parent, index);
			return;
		}
		if (value === null || typeof value !== "object" || !("type" in value)) return;
		const node = value as ESTree.Node;
		if (observe(node, { parent, key }) === false) return;
		const fields = node as unknown as Record<string, unknown>;
		for (const childKey of childFields(node)) {
			const child = fields[childKey];
			if (child !== null && typeof child === "object") walk(child, node, childKey);
		}
	};
	walk(root, null, null);
}

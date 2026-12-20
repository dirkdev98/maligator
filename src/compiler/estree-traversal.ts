import type { ESTree } from "meriyah";

/** A false visit result prunes the current node's children. */
export function traverseEstree(
	root: ESTree.Node,
	visit: (
		node: ESTree.Node,
		context: { parent: ESTree.Node | null; key: string | number | null },
	) => boolean | void,
): void {
	const walk = (
		value: unknown,
		parent: ESTree.Node | null,
		key: string | number | null,
	): void => {
		if (Array.isArray(value)) {
			for (const [index, item] of value.entries()) walk(item, parent, index);
			return;
		}
		if (value === null || typeof value !== "object" || !("type" in value)) return;
		const node = value as ESTree.Node;
		if (visit(node, { parent, key }) === false) return;
		for (const [childKey, child] of Object.entries(node)) walk(child, node, childKey);
	};
	walk(root, null, null);
}

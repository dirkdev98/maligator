import type { ESTree } from "meriyah";
import { childFields } from "./syntax-children.ts";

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
			for (let index = 0; index < value.length; index++)
				walk(value[index], parent, index);
			return;
		}
		if (value === null || typeof value !== "object" || !("type" in value)) return;
		const node = value as ESTree.Node;
		if (visit(node, { parent, key }) === false) return;
		const fields = node as unknown as Record<string, unknown>;
		for (const childKey of childFields(node)) {
			const child = fields[childKey];
			if (child !== null && typeof child === "object") walk(child, node, childKey);
		}
	};
	walk(root, null, null);
}

import type { ESTree } from "meriyah";
import { traverseEstree } from "./estree-traversal.ts";
import { analyzeFile, createSemanticFile } from "./semantic-analysis.ts";
import type { SemanticFile } from "./semantic-analysis.ts";

type RequireMode = "static" | "guarded";

const requireCallsByProgram = new WeakMap<
	ESTree.Program,
	ReadonlyMap<ESTree.CallExpression, RequireMode>
>();

/**
 * Record calls that can reach the wrapper parameter. Dependency discovery and
 * lowering must agree, since a shadowed call can name a nonexistent module.
 */
export function commonJsRequireCalls(
	parsed: Pick<SemanticFile, "type" | "strict" | "ast">,
): ReadonlyMap<ESTree.CallExpression, RequireMode> {
	const cached = requireCallsByProgram.get(parsed.ast);
	if (cached !== undefined) return cached;

	const modes = new Map<ESTree.CallExpression, RequireMode>();
	const calls: Array<ESTree.CallExpression> = [];
	const requireParents = new Map<ESTree.Node, ESTree.Node | null>();
	let needsBindingAnalysis = false;
	traverseEstree(parsed.ast.body, (node, { parent }) => {
		if (node.type === "WithStatement") needsBindingAnalysis = true;
		if (node.type !== "Identifier") return;
		if (node.name === "eval") needsBindingAnalysis = true;
		if (node.name !== "require") return;
		requireParents.set(node, parent);
		if (parent?.type === "CallExpression" && parent.callee === node) {
			calls.push(parent);
		} else if (!readsWithoutWriting(node, parent)) {
			// Only a declaration or a write can make a call miss the wrapper
			// parameter, so plain reads skip the second analysis.
			needsBindingAnalysis = true;
		}
	});

	if (!needsBindingAnalysis) {
		for (const call of calls) modes.set(call, "static");
	} else if (calls.length > 0) {
		const file = createSemanticFile({
			...parsed,
			path: "",
			contents: "",
			commonjs: true,
		});
		analyzeFile(file);
		const binding = file.scopes[0]?.bindings.find(
			(binding) => binding.name === "require" && binding.kind === "var",
		);
		if (binding !== undefined) {
			// Other uses, aliases included, conservatively keep the identity check at
			// each call.
			const mayChange =
				binding.declarationNode !== file.ast ||
				file.directEvalVisibleBindings.has(binding) ||
				binding.usageNodes.some(
					(usage) => !readsWithoutWriting(usage, requireParents.get(usage) ?? null),
				);
			for (const call of calls) {
				const callee = call.callee as ESTree.Node;
				if (file.nodeToBinding.get(callee) !== binding) continue;
				modes.set(
					call,
					mayChange || file.withDynamicNodes.has(callee) ? "guarded" : "static",
				);
			}
		}
	}
	requireCallsByProgram.set(parsed.ast, modes);
	return modes;
}

/** A direct call, a property read or `typeof` cannot declare or write the binding. */
function readsWithoutWriting(node: ESTree.Node, parent: ESTree.Node | null): boolean {
	return (
		(parent?.type === "CallExpression" && parent.callee === node) ||
		(parent?.type === "MemberExpression" && parent.object === node) ||
		(parent?.type === "UnaryExpression" && parent.operator === "typeof")
	);
}

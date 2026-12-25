import { staticPropertyName } from "./syntax.ts";
import type { AnyNode, AstNode, Context, Rule } from "./types.ts";

const COMMONJS_EXTENSION = /\.c[jt]s$/u;
const COMMONJS_NAMES = new Set(["require", "module", "exports"]);
const MODULE_SYNTAX = new Set([
	"ImportDeclaration",
	"ExportAllDeclaration",
	"ExportDefaultDeclaration",
	"ExportNamedDeclaration",
]);

type FunctionWithReceiver = AstNode<"FunctionExpression">;

function isStrict(statements: ReadonlyArray<AnyNode>): boolean {
	for (const statement of statements) {
		if (
			statement?.type !== "ExpressionStatement" ||
			!("directive" in statement) ||
			typeof statement.directive !== "string"
		)
			return false;
		if (statement.directive === "use strict") return true;
	}
	return false;
}

/** The function whose `this` and `arguments` `node` reads, unless its code is strict. */
function sloppyFunction(node: AnyNode): FunctionWithReceiver | undefined {
	let owner: FunctionWithReceiver | undefined;
	for (let parent = node?.parent ?? null; parent !== null; parent = parent.parent) {
		// Class code is strict wherever it is.
		if (parent.type === "ClassDeclaration" || parent.type === "ClassExpression")
			return undefined;
		if (
			parent.type !== "FunctionDeclaration" &&
			parent.type !== "FunctionExpression" &&
			parent.type !== "ArrowFunctionExpression"
		)
			continue;
		if (parent.body?.type === "BlockStatement" && isStrict(parent.body.body))
			return undefined;
		if (parent.type !== "ArrowFunctionExpression") owner ??= parent;
	}
	return owner;
}

/** Whether the file reads `require`, `module` or `exports` without declaring them. */
function readsCommonjsBinding(context: Context): boolean {
	const scope = context.sourceCode.scopeManager.globalScope;
	if (scope === null) return false;
	// A configured Node environment declares them as globals without a definition.
	const declared = scope.variables.some(
		(variable) =>
			COMMONJS_NAMES.has(variable.name) &&
			variable.defs.length === 0 &&
			variable.references.length > 0,
	);
	return (
		declared ||
		scope.through.some((reference) => COMMONJS_NAMES.has(reference.identifier.name))
	);
}

/**
 * ES modules are always strict; a CommonJS file is sloppy unless it opts in. Sloppy mode
 * costs in two places, and the rule leaves a file without either alone. A function that
 * reads `this` first converts what it is called on to an object. In one that writes a
 * parameter and reads more of `arguments` than its length, each has to show writes to the
 * other, so a call allocates the object that links them.
 */
export const strictCommonjs: Rule = {
	meta: {
		type: "suggestion",
		docs: {
			description:
				'Require "use strict" in CommonJS files whose functions pay for its lack',
		},
		hasSuggestions: true,
		messages: {
			receiver:
				'This function is sloppy, so every call converts `this` to an object. Start the file with "use strict".',
			arguments:
				'This function is sloppy, so `arguments` follows the parameters it writes, and every call allocates it. Start the file with "use strict".',
			addDirective: 'Add "use strict" at the top of the file.',
		},
	},
	createOnce(context) {
		let importMeta = false;
		let found: { node: AnyNode; messageId: "receiver" | "arguments" } | undefined;
		return {
			before() {
				importMeta = false;
				found = undefined;
			},
			MetaProperty(node) {
				if (node.meta.name === "import") importMeta = true;
			},
			ThisExpression(node) {
				if (found === undefined && sloppyFunction(node) !== undefined)
					found = { node, messageId: "receiver" };
			},
			Identifier(node) {
				if (found !== undefined || node.name !== "arguments") return;
				// No write to a parameter changes the length.
				if (
					node.parent?.type === "MemberExpression" &&
					node.parent.object === node &&
					staticPropertyName(node.parent) === "length"
				)
					return;
				const owner = sloppyFunction(node);
				if (
					owner === undefined ||
					!owner.params.every(({ type }) => type === "Identifier")
				)
					return;
				const parameters = context.sourceCode
					.getDeclaredVariables(owner)
					.filter(({ defs }) => defs.some(({ type }) => type === "Parameter"));
				if (parameters.some(({ references }) => references.some((use) => use.isWrite())))
					found = { node, messageId: "arguments" };
			},
			"Program:exit"(program) {
				if (
					found === undefined ||
					importMeta ||
					isStrict(program.body) ||
					program.body.some((statement) => MODULE_SYNTAX.has(statement.type))
				)
					return;
				if (!COMMONJS_EXTENSION.test(context.filename) && !readsCommonjsBinding(context))
					return;
				const first = program.body[0]!;
				context.report({
					...found,
					suggest: [
						{
							messageId: "addDirective",
							fix: (fixer) => fixer.insertTextBefore(first, '"use strict";\n'),
						},
					],
				});
			},
		};
	},
};

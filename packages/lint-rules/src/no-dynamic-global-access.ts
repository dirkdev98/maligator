import {
	isTypeSyntax,
	readsGlobal,
	stableDefinition,
	staticPropertyName,
	stripTypeSyntax,
} from "./syntax.ts";
import type { AnyNode, Context, Rule } from "./types.ts";

const GLOBAL_OBJECTS = new Set(["globalThis", "global"]);

/** Whether `node` sits in a type, which type stripping erases. */
function inType(node: AnyNode): boolean {
	for (let parent = node.parent; parent !== null; parent = parent.parent) {
		if (parent.type.startsWith("TS") && !isTypeSyntax(parent)) return true;
	}
	return false;
}

/** The node a use of `node` belongs to, past type assertions and parentheses. */
function use(node: AnyNode): { node: AnyNode; parent: AnyNode | null } {
	let current = node;
	let parent = node.parent;
	while (parent !== null && isTypeSyntax(parent)) {
		current = parent;
		parent = parent.parent;
	}
	return { node: current, parent };
}

/** Built-in functions that read or write only the key they get as their second argument. */
const KEYED = new Set([
	"Object.defineProperty",
	"Object.getOwnPropertyDescriptor",
	"Object.hasOwn",
	"Reflect.defineProperty",
	"Reflect.deleteProperty",
	"Reflect.get",
	"Reflect.getOwnPropertyDescriptor",
	"Reflect.has",
	"Reflect.set",
]);
/** Built-in functions that read nothing of an object they get as their first argument. */
const HARMLESS = new Set([
	"Array.isArray",
	"Boolean",
	"Object.assign",
	"Object.getPrototypeOf",
	"Object.is",
	"Object.isExtensible",
	"Reflect.getPrototypeOf",
	"Reflect.isExtensible",
]);

/** Whether the source tells which property `key` names. */
function isFixedKey(context: Context, key: AnyNode): boolean {
	const node = stripTypeSyntax(key);
	if (node === null) return false;
	if (node.type === "Literal") return true;
	if (node.type === "TemplateLiteral") return node.expressions.length === 0;
	const definition = stableDefinition(context, node)?.node;
	return (
		definition?.type === "VariableDeclarator" &&
		definition.id.type === "Identifier" &&
		definition.init !== null &&
		definition.init !== undefined &&
		stripTypeSyntax(definition.init)?.type === "Literal"
	);
}

/** The name of a built-in function, such as `Object.keys` or `String`. */
function builtinName(context: Context, callee: AnyNode): string | undefined {
	const node = stripTypeSyntax(callee);
	if (node?.type === "Identifier")
		return readsGlobal(context, node) ? node.name : undefined;
	if (node?.type !== "MemberExpression") return undefined;
	const owner = stripTypeSyntax(node.object);
	const name = staticPropertyName(node);
	return owner?.type === "Identifier" && name !== undefined && readsGlobal(context, owner)
		? `${owner.name}.${name}`
		: undefined;
}

/** Whether taking `pattern` out of an object reads properties the source doesn't name. */
function readsUnnamed(context: Context, pattern: AnyNode): boolean {
	return (
		pattern?.type === "ObjectPattern" &&
		pattern.properties.some(
			(property) =>
				property.type === "RestElement" ||
				(property.computed && !isFixedKey(context, property.key)),
		)
	);
}

/**
 * Whether the compiler loses track of the global object at `expression`, or of a value it
 * can be. It follows the object through variables, the program's own functions and
 * exports, and knows some built-in functions (`src/compiler/value-flow.ts`). The rule only
 * looks through constants of the same file.
 */
function isUntraced(context: Context, expression: AnyNode): boolean {
	const { node, parent } = use(expression);
	switch (parent?.type) {
		case "MemberExpression":
			return parent.object === node
				? parent.computed && !isFixedKey(context, parent.property)
				: false;
		case "BinaryExpression":
			return (
				parent.operator === "in" &&
				parent.right === node &&
				!isFixedKey(context, parent.left)
			);
		case "ConditionalExpression":
			return parent.test !== node && isUntraced(context, parent);
		case "LogicalExpression":
			return isUntraced(context, parent);
		case "VariableDeclarator":
			if (parent.id.type !== "Identifier") return readsUnnamed(context, parent.id);
			return context.sourceCode
				.getDeclaredVariables(parent)
				.some(({ references }) =>
					references.some(
						(reference) =>
							reference.isRead() && isUntraced(context, reference.identifier),
					),
				);
		case "AssignmentExpression":
			return (
				parent.right === node &&
				(stripTypeSyntax(parent.left)?.type === "MemberExpression" ||
					readsUnnamed(context, parent.left))
			);
		case "ForInStatement":
			return parent.right === node;
		case "ArrayExpression":
		case "SpreadElement":
			return true;
		case "Property":
			return parent.value === node;
		case "CallExpression":
		case "NewExpression": {
			const position = parent.arguments.findIndex((argument) => argument === node);
			if (position < 0) return false;
			const name = builtinName(context, parent.callee);
			if (name === undefined || (position === 0 && HARMLESS.has(name))) return false;
			const key = parent.arguments[1];
			return !(
				position === 0 &&
				KEYED.has(name) &&
				key !== undefined &&
				isFixedKey(context, key)
			);
		}
		default:
			return false;
	}
}

/**
 * The compiler links a host installer, such as `process`, `Buffer` or the timers, only for
 * the globals a program reads by name. Once it can't tell which those are, every one of
 * them stays in the executable.
 */
export const noDynamicGlobalAccess: Rule = {
	meta: {
		type: "suggestion",
		docs: {
			description: "Require reading globals from the global object by name",
		},
		messages: {
			untraced:
				"This use of `{{name}}` hides which globals the program reads, so the build can keep every one. Read each global by name, like `{{name}}.fetch`.",
		},
	},
	createOnce(context) {
		return {
			Identifier(identifier) {
				if (
					!GLOBAL_OBJECTS.has(identifier.name) ||
					inType(identifier) ||
					!readsGlobal(context, identifier) ||
					!isUntraced(context, identifier)
				)
					return;
				context.report({
					node: identifier,
					messageId: "untraced",
					data: { name: identifier.name },
				});
			},
		};
	},
};

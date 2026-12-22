import type { ESTree } from "meriyah";
import { traverseEstree } from "./estree-traversal.ts";

/** Whether `pattern` binds `local`. */
export function bindsName(pattern: ESTree.Node | null, local: string): boolean {
	if (pattern === null) return false;
	switch (pattern.type) {
		case "Identifier":
			return pattern.name === local;
		case "RestElement":
			return bindsName(pattern.argument, local);
		case "AssignmentPattern":
			return bindsName(pattern.left, local);
		case "ArrayPattern":
			return pattern.elements.some((element) => bindsName(element, local));
		case "ObjectPattern":
			return pattern.properties.some((property) =>
				property.type === "Property"
					? bindsName(property.value, local)
					: property.type === "RestElement" && bindsName(property.argument, local),
			);
		default:
			return false;
	}
}

function loopBinding(node: ESTree.Node): ESTree.VariableDeclaration | undefined {
	const binding =
		node.type === "ForStatement"
			? node.init
			: node.type === "ForInStatement" || node.type === "ForOfStatement"
				? node.left
				: undefined;
	return binding?.type === "VariableDeclaration" ? binding : undefined;
}

const hoistedVariables = new WeakMap<
	ESTree.Node,
	ReadonlyArray<ESTree.VariableDeclarator>
>();

function hoistedVariable(scope: ESTree.Node, local: string): ESTree.Node | undefined {
	let declarations = hoistedVariables.get(scope);
	if (declarations === undefined) {
		const found: Array<ESTree.VariableDeclarator> = [];
		traverseEstree(scope, (node) => {
			if (
				node !== scope &&
				(node.type === "FunctionDeclaration" ||
					node.type === "FunctionExpression" ||
					node.type === "ArrowFunctionExpression" ||
					node.type === "ClassDeclaration" ||
					node.type === "ClassExpression" ||
					node.type === "StaticBlock")
			)
				return false;
			if (node.type === "VariableDeclaration" && node.kind === "var")
				found.push(...node.declarations);
		});
		declarations = found;
		hoistedVariables.set(scope, declarations);
	}
	return declarations.some((declaration) => bindsName(declaration.id, local))
		? scope
		: undefined;
}

/** Whether the `var` declarations inside `scope` are hoisted to it. */
function hoistsVariables(
	parents: ReadonlyMap<ESTree.Node, ESTree.Node>,
	scope: ESTree.Node,
): boolean {
	if (scope.type === "Program" || scope.type === "StaticBlock") return true;
	const owner = parents.get(scope);
	return (
		(owner?.type === "FunctionDeclaration" ||
			owner?.type === "FunctionExpression" ||
			owner?.type === "ArrowFunctionExpression") &&
		owner.body === scope
	);
}

function statementBinding(
	statement: ESTree.Node,
	local: string,
): ESTree.Node | undefined {
	const declaration =
		statement.type === "ExportNamedDeclaration" ||
		statement.type === "ExportDefaultDeclaration"
			? statement.declaration
			: statement;
	if (declaration?.type === "VariableDeclaration")
		return declaration.declarations.find((entry) => bindsName(entry.id, local));
	if (declaration?.type === "ImportDeclaration")
		return declaration.specifiers.find((entry) => entry.local.name === local);
	if (
		(declaration?.type === "FunctionDeclaration" ||
			declaration?.type === "ClassDeclaration") &&
		declaration.id?.name === local
	)
		return declaration;
	return undefined;
}

/**
 * The declaration `local` resolves to at `node`, or undefined for a free name. The
 * name in a re-export clause, `export { local } from "m"`, binds an export of `m`
 * rather than anything in scope, so it resolves to the clause itself.
 */
export function bindingAt(
	parents: ReadonlyMap<ESTree.Node, ESTree.Node>,
	node: ESTree.Node,
	local: string,
): ESTree.Node | undefined {
	const clause = parents.get(node);
	if (clause?.type === "ExportSpecifier") {
		const statement = parents.get(clause);
		if (statement?.type === "ExportNamedDeclaration" && statement.source) return clause;
	}
	for (
		let child = node, scope = parents.get(child);
		scope !== undefined;
		child = scope, scope = parents.get(scope)
	) {
		if (loopBinding(scope)?.declarations.some((entry) => bindsName(entry.id, local)))
			return scope;
		if (
			scope.type === "FunctionDeclaration" ||
			scope.type === "FunctionExpression" ||
			scope.type === "ArrowFunctionExpression"
		) {
			if (
				scope.params.some((parameter) => bindsName(parameter, local)) ||
				(scope.type !== "ArrowFunctionExpression" && scope.id?.name === local)
			)
				return scope;
		}
		if (scope.type === "CatchClause" && bindsName(scope.param, local)) return scope;
		if (
			(scope.type === "ClassDeclaration" || scope.type === "ClassExpression") &&
			scope.id?.name === local
		)
			return scope;
		if (scope.type === "SwitchStatement" && child !== scope.discriminant) {
			for (const clause of scope.cases)
				for (const statement of clause.consequent) {
					const binding = statementBinding(statement, local);
					if (binding !== undefined) return binding;
				}
		}
		if (
			scope.type !== "Program" &&
			scope.type !== "BlockStatement" &&
			scope.type !== "StaticBlock"
		)
			continue;
		for (const statement of scope.body) {
			const binding = statementBinding(statement, local);
			if (binding !== undefined) return binding;
		}
		// Body vars do not participate in parameter-default name resolution.
		if (hoistsVariables(parents, scope)) {
			const binding = hoistedVariable(scope, local);
			if (binding !== undefined) return binding;
		}
	}
	return undefined;
}

/**
 * The variable `local` refers to at `node`: what `bindingAt` finds, except that every
 * `var` declaration of a name in one function resolves to that function's body.
 */
export function variableAt(
	parents: ReadonlyMap<ESTree.Node, ESTree.Node>,
	node: ESTree.Node,
	local: string,
): ESTree.Node | undefined {
	const binding = bindingAt(parents, node, local);
	if (binding === undefined) return undefined;
	const declaration =
		binding.type === "VariableDeclarator" ? parents.get(binding) : loopBinding(binding);
	if (declaration?.type !== "VariableDeclaration" || declaration.kind !== "var")
		return binding;
	let scope = parents.get(declaration);
	while (scope !== undefined && !hoistsVariables(parents, scope))
		scope = parents.get(scope);
	return scope;
}

/** Whether an identifier reads a binding, rather than naming a key, label or declaration. */
export function isReference(parent: ESTree.Node, key: string | number | null): boolean {
	switch (parent.type) {
		case "MemberExpression":
			return key === "object" || parent.computed;
		case "Property":
			return key === "value" || (key === "key" && parent.computed);
		case "MethodDefinition":
		case "PropertyDefinition":
		case "AccessorProperty":
			return key !== "key" || parent.computed;
		case "ImportSpecifier":
		case "ImportDefaultSpecifier":
		case "ImportNamespaceSpecifier":
		case "LabeledStatement":
		case "BreakStatement":
		case "ContinueStatement":
		case "MetaProperty":
			return false;
		case "ExportSpecifier":
			return key === "local";
		case "VariableDeclarator":
			return key === "init";
		case "ClassDeclaration":
		case "ClassExpression":
			return key === "superClass";
		// Only an arrow's concise body is an expression among a function's children.
		case "FunctionDeclaration":
		case "FunctionExpression":
		case "ArrowFunctionExpression":
			return key === "body";
		case "CatchClause":
			return false;
		default:
			return true;
	}
}

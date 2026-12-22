import type { ESTree } from "meriyah";
import { traverseEstree } from "./estree-traversal.ts";

/** Whether `pattern` binds `local`. */
function bindsName(pattern: ESTree.Node | null, local: string): boolean {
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

/** The names `pattern` binds, in source order. */
export function boundNames(
	pattern: ESTree.BindingPattern | ESTree.Pattern | ESTree.Expression,
): Array<string> {
	switch (pattern.type) {
		case "Identifier":
			return [pattern.name];
		case "AssignmentPattern":
			return boundNames(pattern.left);
		case "RestElement":
			return boundNames(pattern.argument);
		case "ArrayPattern":
			return pattern.elements.flatMap((element) => (element ? boundNames(element) : []));
		case "ObjectPattern":
			return pattern.properties.flatMap((property) =>
				boundNames(property.type === "Property" ? property.value : property),
			);
		default:
			return [];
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

const hoistedNames = new WeakMap<ESTree.Node, ReadonlySet<string>>();

function hoistedVariable(scope: ESTree.Node, local: string): ESTree.Node | undefined {
	let names = hoistedNames.get(scope);
	if (names === undefined) {
		const found = new Set<string>();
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
				for (const { id } of node.declarations)
					for (const name of boundNames(id)) found.add(name);
		});
		names = found;
		hoistedNames.set(scope, names);
	}
	return names.has(local) ? scope : undefined;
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

type StatementScope =
	| ESTree.Program
	| ESTree.BlockStatement
	| ESTree.StaticBlock
	| ESTree.SwitchStatement;

const statementBindings = new WeakMap<ESTree.Node, ReadonlyMap<string, ESTree.Node>>();

/**
 * What the statements directly in `scope` declare, by name. Kept per scope, because
 * every reference that resolves through a scope would otherwise read all of it.
 */
function bindingsOf(scope: StatementScope): ReadonlyMap<string, ESTree.Node> {
	const known = statementBindings.get(scope);
	if (known !== undefined) return known;
	const bindings = new Map<string, ESTree.Node>();
	const bind = (name: string, declaration: ESTree.Node) => {
		if (!bindings.has(name)) bindings.set(name, declaration);
	};
	const statements: ReadonlyArray<ESTree.Node> =
		scope.type === "SwitchStatement"
			? scope.cases.flatMap((clause) => clause.consequent)
			: scope.body;
	for (const statement of statements) {
		const declaration =
			statement.type === "ExportNamedDeclaration" ||
			statement.type === "ExportDefaultDeclaration"
				? statement.declaration
				: statement;
		if (declaration?.type === "VariableDeclaration") {
			for (const entry of declaration.declarations)
				for (const name of boundNames(entry.id)) bind(name, entry);
		} else if (declaration?.type === "ImportDeclaration") {
			for (const entry of declaration.specifiers) bind(entry.local.name, entry);
		} else if (
			(declaration?.type === "FunctionDeclaration" ||
				declaration?.type === "ClassDeclaration") &&
			declaration.id
		)
			bind(declaration.id.name, declaration);
	}
	statementBindings.set(scope, bindings);
	return bindings;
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
			const binding = bindingsOf(scope).get(local);
			if (binding !== undefined) return binding;
		}
		if (
			scope.type !== "Program" &&
			scope.type !== "BlockStatement" &&
			scope.type !== "StaticBlock"
		)
			continue;
		const declared = bindingsOf(scope).get(local);
		if (declared !== undefined) return declared;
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
		case "AssignmentPattern":
			return key === "right";
		case "ArrayPattern":
		case "RestElement":
			return false;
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

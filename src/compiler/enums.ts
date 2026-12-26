import type { ESTree } from "meriyah";

type Statement = ESTree.Statement | ESTree.ModuleDeclaration;

/**
 * Writes the enums of TypeScript among the statements of a module as literals, and tells
 * their names. An enum is a function that fills an object, in a declaration such as
 *
 *     var Kind = ((Kind) => {
 *         Kind[(Kind["word"] = 0)] = "word";
 *         return Kind;
 *     })(Kind || {});
 *
 * or in the two statements `var Kind;` and a call with `Kind || (Kind = {})`. The function
 * runs no other code as long as `Object.prototype` has no setters, so the object is
 * `{ word: 0, 0: "word" }`, provided that `Kind` had no value before. `hadNone` answers that.
 */
export function writeEnums<T extends Statement>(
	statements: Array<T>,
	hadNone: (name: string) => boolean,
): { statements: Array<T>; names: Array<string> } {
	const names: Array<string> = [];
	const written: Array<T> = [];
	/** The literal for `var name = value`, or for the statement `value` after `var name`. */
	const literalOf = (
		{ id }: ESTree.VariableDeclarator,
		value: ESTree.Expression | null,
		assigns: boolean,
	) => {
		if (value?.type !== "CallExpression" || id.type !== "Identifier") return undefined;
		const literal = enumLiteral(value, id.name, assigns);
		if (literal === undefined || !hadNone(id.name)) return undefined;
		names.push(id.name);
		return literal;
	};
	for (const statement of statements) {
		if (statement.type === "ExpressionStatement") {
			const previous = written.at(-1);
			const last = previous && variablesOf(previous)?.declarations.at(-1);
			const literal = last?.init === null && literalOf(last, statement.expression, true);
			if (!literal) written.push(statement);
			else
				written[written.length - 1] = withValues(
					previous!,
					(declarator) => (declarator === last ? literal : undefined),
					statement.end,
				);
			continue;
		}
		const literals = new Map<ESTree.VariableDeclarator, ESTree.Expression>();
		for (const declarator of variablesOf(statement)?.declarations ?? []) {
			const literal = literalOf(declarator, declarator.init, false);
			if (literal !== undefined) literals.set(declarator, literal);
		}
		written.push(
			literals.size === 0
				? statement
				: withValues(statement, (declarator) => literals.get(declarator), statement.end),
		);
	}
	return { statements: written, names };
}

/** The `var` declaration that a statement is or exports. */
function variablesOf(statement: Statement): ESTree.VariableDeclaration | undefined {
	const declaration =
		statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
	return declaration?.type === "VariableDeclaration" && declaration.kind === "var"
		? declaration
		: undefined;
}

/** The statement with other initial values for some of its variables. */
function withValues<T extends Statement>(
	statement: T,
	valueOf: (declarator: ESTree.VariableDeclarator) => ESTree.Expression | undefined,
	end: number | undefined,
): T {
	const variables = variablesOf(statement)!;
	const changed: ESTree.VariableDeclaration = {
		...variables,
		declarations: variables.declarations.map((declarator) => {
			const init = valueOf(declarator);
			return init === undefined ? declarator : { ...declarator, init };
		}),
		end,
	};
	return (
		statement.type === "ExportNamedDeclaration"
			? { ...statement, declaration: changed, end }
			: changed
	) as T;
}

/** `assigns` tells the call that stores a new object from the one that returns it. */
function enumLiteral(
	{ callee, arguments: passed, start, end, loc }: ESTree.CallExpression,
	name: string,
	assigns: boolean,
): ESTree.ObjectExpression | undefined {
	const from = passed[0];
	if (
		passed.length !== 1 ||
		from?.type !== "LogicalExpression" ||
		from.operator !== "||" ||
		!isNamed(from.left, name)
	)
		return undefined;
	let made = from.right;
	if (assigns) {
		if (
			made.type !== "AssignmentExpression" ||
			made.operator !== "=" ||
			!isNamed(made.left, name)
		)
			return undefined;
		made = made.right;
	}
	if (
		made.type !== "ObjectExpression" ||
		made.properties.length > 0 ||
		(callee.type !== "ArrowFunctionExpression" && callee.type !== "FunctionExpression") ||
		callee.async ||
		callee.generator ||
		callee.params.length !== 1 ||
		callee.params[0]!.type !== "Identifier"
	)
		return undefined;
	const object = callee.params[0]!.name;
	const body = stepsOf(callee.body!);
	if (body === undefined) return undefined;
	const { steps, returnsLast } = body;
	if (!assigns) {
		const returned = returnsLast ? steps.pop() : undefined;
		if (returned === undefined || !isNamed(returned, object)) return undefined;
	}
	const properties: Array<ESTree.Property> = [];
	if (!steps.every((step) => addMembers(step, object, properties))) return undefined;
	return { type: "ObjectExpression", properties, start, end, loc };
}

/**
 * The expressions that a function evaluates, and whether it returns the value of the last one.
 * Undefined when it has statements of another kind.
 */
function stepsOf(
	body: ESTree.Expression | ESTree.BlockStatement,
):
	| { readonly steps: Array<ESTree.Expression>; readonly returnsLast: boolean }
	| undefined {
	const steps: Array<ESTree.Expression> = [];
	const add = (node: ESTree.Expression) =>
		steps.push(...(node.type === "SequenceExpression" ? node.expressions : [node]));
	if (body.type !== "BlockStatement") add(body);
	else
		for (const [index, statement] of body.body.entries())
			if (statement.type === "ExpressionStatement") add(statement.expression);
			else if (
				statement.type === "ReturnStatement" &&
				statement.argument &&
				index === body.body.length - 1
			)
				add(statement.argument);
			else return undefined;
	const returnsLast =
		body.type !== "BlockStatement" || body.body.at(-1)?.type === "ReturnStatement";
	return { steps, returnsLast };
}

/** Adds what `Kind.word = "text"` or `Kind[Kind.word = 0] = "word"` defines, and nothing else. */
function addMembers(
	step: ESTree.Expression,
	object: string,
	properties: Array<ESTree.Property>,
): boolean {
	if (step.type !== "AssignmentExpression" || step.operator !== "=") return false;
	const { left, right } = step;
	if (left.type !== "MemberExpression" || !isNamed(left.object, object)) return false;
	const add = (key: string, value: ESTree.Expression, { start, end, loc }: ESTree.Node) =>
		properties.push({
			type: "Property",
			kind: "init",
			key: { type: "Literal", value: key, raw: JSON.stringify(key), start, end, loc },
			value,
			computed: false,
			method: false,
			shorthand: false,
			start,
			end,
			loc,
		});
	const { property } = left;
	if (left.computed && property.type === "AssignmentExpression") {
		const number = numberIn(property.right);
		if (number === undefined || !isText(right)) return false;
		if (!addMembers(property, object, properties)) return false;
		add(String(number), right, left);
		return true;
	}
	const key = left.computed
		? property.type === "Literal" && typeof property.value === "string"
			? property.value
			: undefined
		: property.type === "Identifier"
			? property.name
			: undefined;
	if (key === undefined) return false;
	// Neither is a prototype, so a member `__proto__` does nothing in a literal either.
	if (!isText(right) && numberIn(right) === undefined) return false;
	add(key, right, left);
	return true;
}

function isNamed(node: ESTree.Node, name: string): boolean {
	return node.type === "Identifier" && node.name === name;
}

function isText(node: ESTree.Node): boolean {
	return node.type === "Literal" && typeof node.value === "string";
}

function numberIn(node: ESTree.Node): number | undefined {
	if (node.type === "Literal")
		return typeof node.value === "number" ? node.value : undefined;
	if (node.type !== "UnaryExpression") return undefined;
	const value = numberIn(node.argument);
	if (value === undefined) return undefined;
	return node.operator === "-" ? -value : node.operator === "~" ? ~value : undefined;
}

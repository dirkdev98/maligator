import type { ESTree } from "meriyah";
import { boundNames } from "./lexical-binding.ts";
import { ANY, Type } from "./value-types.ts";

type Names = ReadonlySet<string>;

/**
 * The module-level names that no code can read before their declaration gives them a value,
 * for a module that nothing calls into before its body starts. It takes a name to get at a
 * function, so what the statements up to a point can run is what they mention, together with
 * what the functions mention that they can get at that way. A name that stands for something
 * else, such as a property or a local variable, only makes the answer more careful.
 *
 * `namesOf` has the names that each declaration or statement mentions, whatever scope they
 * belong to, and `valueNames` those of the value and of the code in the pattern of each
 * declarator.
 */
export function namesReadLater(
	declarations: ReadonlyArray<ESTree.Node>,
	namesOf: ReadonlyMap<ESTree.Node, Names>,
	valueNames: ReadonlyMap<ESTree.Node, Names>,
): Set<string> {
	const read = new Set<string>();
	/** What has been read without running the code behind it. */
	const taken = new Set<string>();
	const later = new Set<string>();
	/** What the code behind a name mentions, which runs once something uses the name. */
	const behind = new Map<string, Array<Names>>();
	const use = (names: Names) => {
		const reached = [names];
		for (const found of reached)
			for (const name of found) {
				if (read.has(name)) continue;
				read.add(name);
				const more = behind.get(name);
				if (more !== undefined) for (const next of more) reached.push(next);
			}
	};
	const hide = (name: string, names: Names) => {
		if (read.has(name)) use(names);
		else if (behind.has(name)) behind.get(name)!.push(names);
		else behind.set(name, [names]);
	};
	for (const node of declarations)
		if (node.type === "FunctionDeclaration" && node.id)
			hide(node.id.name, namesOf.get(node)!);
	for (const node of declarations) {
		if (node.type === "FunctionDeclaration") continue;
		if (node.type === "ClassDeclaration" && node.id) {
			const { name } = node.id;
			const extended = new Set<string>();
			const inert = isInert(node, taken, extended);
			use(inert ? extended : namesOf.get(node)!);
			if (!read.has(name) && !taken.has(name)) later.add(name);
			if (inert) hide(name, namesOf.get(node)!);
			continue;
		}
		if (node.type !== "VariableDeclaration") {
			use(namesOf.get(node)!);
			continue;
		}
		for (const declarator of node.declarations) {
			const { id, init } = declarator;
			if (init === null) continue;
			const names = valueNames.get(declarator)!;
			const extended = new Set<string>();
			const inert = id.type === "Identifier" && isInert(init, taken, extended);
			use(inert ? extended : names);
			for (const name of boundNames(id)) {
				if (!read.has(name) && !taken.has(name)) later.add(name);
				if (inert) hide(name, names);
			}
		}
	}
	return later;
}

/**
 * Whether evaluating an expression or a class runs no code of the program, other than what
 * reading the prototype of a class in `extended` does. The names whose values it reads go in
 * `taken`.
 */
function isInert(node: ESTree.Node, taken: Set<string>, extended: Set<string>): boolean {
	switch (node.type) {
		case "Identifier":
			taken.add(node.name);
			return true;
		case "Literal":
		case "FunctionExpression":
		case "ArrowFunctionExpression":
			return true;
		case "TemplateLiteral":
			return node.expressions.length === 0;
		case "ArrayExpression":
			return node.elements.every(
				(element) => element === null || isInert(element, taken, extended),
			);
		case "ObjectExpression":
			return node.properties.every(
				(property) =>
					property.type === "Property" &&
					!property.computed &&
					isInert(property.value, taken, extended),
			);
		case "ClassDeclaration":
		case "ClassExpression":
			if (node.superClass?.type === "Identifier") extended.add(node.superClass.name);
			else if (node.superClass !== null) return false;
			return (
				!node.decorators?.length &&
				node.body.body.every(
					(element) =>
						(element.type === "MethodDefinition" ||
							(element.type === "PropertyDefinition" &&
								(!element.static ||
									element.value === null ||
									isInert(element.value, taken, extended)))) &&
						!element.computed &&
						!element.decorators?.length,
				)
			);
		default:
			return false;
	}
}

const NUMERIC = Type.number | Type.bigint;

const COMPARISONS = new Set("== != === !== < <= > >= in instanceof".split(" "));

/** The methods of `Object` that give an object whatever they are called with. */
const MAKE_OBJECTS = new Set(["assign", "create", "entries", "fromEntries", "keys"]);

/**
 * The `Type` bits of what an expression gives. `kindsOf` tells them of a name, and
 * `isBuiltin` whether a name stands for the global that a program can't replace.
 */
export function kindsGiven(
	node: ESTree.Node,
	kindsOf: (name: string) => number,
	isBuiltin: (name: string) => boolean,
): number {
	const given = (inner: ESTree.Node) => kindsGiven(inner, kindsOf, isBuiltin);
	switch (node.type) {
		case "Literal":
			if ("regex" in node) return Type.object;
			if ("bigint" in node) return Type.bigint;
			if (node.value === null) return Type.null;
			switch (typeof node.value) {
				case "string":
					return Type.string;
				case "number":
					return Type.number;
				case "boolean":
					return Type.boolean;
			}
			return ANY;
		case "TemplateLiteral":
			return Type.string;
		case "Identifier":
			return kindsOf(node.name);
		case "ArrayExpression":
		case "ArrowFunctionExpression":
		case "ClassExpression":
		case "FunctionExpression":
		case "NewExpression":
		case "ObjectExpression":
			return Type.object;
		case "AssignmentExpression":
			return node.operator === "=" ? given(node.right) : ANY;
		case "SequenceExpression":
			return given(node.expressions.at(-1)!);
		case "ConditionalExpression":
			return given(node.consequent) | given(node.alternate);
		case "LogicalExpression":
			return given(node.left) | given(node.right);
		case "UnaryExpression":
			switch (node.operator) {
				case "typeof":
					return Type.string;
				case "void":
					return Type.undefined;
				case "!":
				case "delete":
					return Type.boolean;
				case "+":
					return Type.number;
				default:
					return NUMERIC;
			}
		case "BinaryExpression":
			if (COMPARISONS.has(node.operator)) return Type.boolean;
			return node.operator === "+" ? NUMERIC | Type.string : NUMERIC;
		case "UpdateExpression":
			return NUMERIC;
		case "CallExpression": {
			const { callee } = node;
			if (callee.type === "Identifier")
				return callee.name === "Symbol" && isBuiltin("Symbol") ? Type.symbol : ANY;
			return callee.type === "MemberExpression" &&
				!callee.computed &&
				callee.object.type === "Identifier" &&
				callee.object.name === "Object" &&
				callee.property.type === "Identifier" &&
				MAKE_OBJECTS.has(callee.property.name) &&
				isBuiltin("Object")
				? Type.object
				: ANY;
		}
		default:
			return ANY;
	}
}

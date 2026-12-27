import type { ESTree } from "meriyah";
import { traverseEstree } from "./estree-traversal.ts";
import type { FrontendProfile } from "./frontend-profile.ts";
import { bindingAt } from "./lexical-binding.ts";
import {
	LOCKED_FUNCTIONS,
	LOCKED_MEMBERS,
	LOCKED_PROTOTYPES,
} from "./locked-members.generated.ts";

/** A write that locked built-ins refuse, in code that may run. Lines and columns are 1-based. */
export interface LockedWrite {
	readonly line: number;
	readonly column: number;
	/** What it writes, such as `Math.random`. */
	readonly target: string;
}

const DEFINES = new Set([
	"Object.defineProperty",
	"Reflect.defineProperty",
	"Reflect.set",
]);
const EXTENDS = new Set(["Object.assign", "Object.defineProperties"]);
const REPARENTS = new Set(["Object.setPrototypeOf", "Reflect.setPrototypeOf"]);

const INITIALS = new Set([...LOCKED_MEMBERS.keys()].map((name) => name[0]));
const NAME = `([${[...INITIALS].join("")}]\\w*)`;
const MEMBERS = String.raw`(?:\s*\.\s*\w+|\s*\[\s*["'][^"'\]]*["']\s*\])*`;
/**
 * The text of every write below, with the name that its path starts with. An alternation
 * of the locked names themselves would find only those, but takes longer to compile than
 * a small program does.
 */
const WRITE = new RegExp(
	[
		String.raw`(?:\+\+|--|\bdelete\b|\b(?:Object|Reflect)\s*\.\s*(?:assign|define\w+|set|setPrototypeOf)\s*\()\s*${NAME}`,
		String.raw`\b${NAME}${MEMBERS}\s*(?:(?:[-+*/%&|^]|\*\*|<<|>>>?)?=(?![=>])|\+\+|--)`,
	].join("|"),
	"g",
);

/** Whether the text has a write to a locked name, so that most modules need no walk of their syntax. */
function mayWrite(text: string): boolean {
	for (const [, target, assigned] of text.matchAll(WRITE))
		if (LOCKED_MEMBERS.has((target ?? assigned)!)) return true;
	return false;
}

function propertyName(node: ESTree.MemberExpression): string | undefined {
	const { property } = node;
	if (!node.computed) return property.type === "Identifier" ? property.name : undefined;
	return property.type === "Literal" && typeof property.value === "string"
		? property.value
		: undefined;
}

function hasOriginal(name: string, member: string): boolean {
	return LOCKED_MEMBERS.get(name)!.split(" ").includes(member);
}

/** The `typeof` of what a path leads to, for an object or function that comes with the runtime. */
function kindOf(path: string): "function" | "object" | undefined {
	const end = path.lastIndexOf(".");
	const owner = end < 0 ? "globalThis" : path.slice(0, end);
	if (
		LOCKED_FUNCTIONS.get(owner)
			?.split(" ")
			.includes(path.slice(end + 1))
	)
		return "function";
	return LOCKED_PROTOTYPES.has(path) ? "object" : undefined;
}

type Truth = boolean | undefined;
const not = (truth: Truth): Truth => (truth === undefined ? undefined : !truth);

/**
 * What a condition gives in a program with locked built-ins, as far as it tests only which
 * of those exist, as a polyfill does. `pathOf` names the built-in that an expression reads.
 */
function outcome(
	node: ESTree.Node,
	pathOf: (node: ESTree.Node) => string | undefined,
): Truth {
	const kind = (value: ESTree.Node | undefined) => {
		const path = value === undefined ? undefined : pathOf(value);
		return path === undefined ? undefined : kindOf(path);
	};
	const hasMember = (object: ESTree.Node | undefined, key: ESTree.Node | undefined) => {
		const path = object === undefined ? undefined : pathOf(object);
		if (path === undefined || key?.type !== "Literal" || typeof key.value !== "string")
			return undefined;
		const member = path === "globalThis" ? key.value : `${path}.${key.value}`;
		return kindOf(member) === undefined ? undefined : true;
	};
	switch (node.type) {
		case "UnaryExpression":
			return node.operator === "!" ? not(outcome(node.argument, pathOf)) : undefined;
		case "LogicalExpression": {
			const left = outcome(node.left, pathOf);
			if (node.operator === "??") return left;
			const decides = node.operator === "||";
			if (left === decides) return left;
			const right = outcome(node.right, pathOf);
			return left === undefined && right !== decides ? undefined : right;
		}
		case "BinaryExpression": {
			const { operator, left, right } = node;
			if (operator === "in") return hasMember(right, left);
			const isEqual = operator === "===" || operator === "==";
			if (!isEqual && operator !== "!==" && operator !== "!=") return undefined;
			for (const [tested, value] of [
				[left, right],
				[right, left],
			] as const) {
				let same: Truth;
				if (tested.type === "UnaryExpression" && tested.operator === "typeof") {
					const type = kind(tested.argument);
					if (type !== undefined && value.type === "Literal") same = type === value.value;
				} else if (kind(tested) !== undefined && isNullish(value)) same = false;
				if (same !== undefined) return isEqual ? same : !same;
			}
			return undefined;
		}
		case "CallExpression": {
			const { callee } = node;
			const [first, second] = node.arguments;
			const path = pathOf(callee);
			if (path === "Object.hasOwn" || path === "Object.prototype.hasOwnProperty.call")
				return hasMember(first, second);
			return callee.type === "MemberExpression" &&
				propertyName(callee) === "hasOwnProperty"
				? hasMember(callee.object, first)
				: undefined;
		}
		default:
			return kind(node) === undefined ? undefined : true;
	}
}

function isNullish(node: ESTree.Node): boolean {
	return (
		(node.type === "Literal" && node.value === null) ||
		(node.type === "Identifier" && node.name === "undefined") ||
		(node.type === "UnaryExpression" && node.operator === "void")
	);
}

/** Whether the code after a statement never runs. */
function leaves(statement: ESTree.Statement): boolean {
	if (statement.type === "BlockStatement")
		return statement.body.some((inner) => leaves(inner));
	return statement.type === "ReturnStatement" || statement.type === "ThrowStatement";
}

/**
 * The writes to built-ins that throw in a program with locked ones, found by name alone:
 * an alias, a computed key and a logical assignment, which may not write, go unreported.
 * The runtime refuses those too. A polyfill that tests for what the runtime has never writes.
 */
export function lockedWrites(
	program: ESTree.Program,
	text: string,
	profile?: FrontendProfile,
): ReadonlyArray<LockedWrite> {
	profile?.screen("locked-writes-screen", text);
	if (!mayWrite(text)) return [];
	const parents = new Map<ESTree.Node, ESTree.Node>();
	const candidates: Array<
		| ESTree.AssignmentExpression
		| ESTree.UpdateExpression
		| ESTree.UnaryExpression
		| ESTree.CallExpression
	> = [];
	traverseEstree(program, (node, { parent }) => {
		if (parent !== null) parents.set(node, parent);
		if (
			node.type === "AssignmentExpression"
				? !["&&=", "||=", "??="].includes(node.operator)
				: node.type === "UpdateExpression" ||
					(node.type === "UnaryExpression" && node.operator === "delete") ||
					(node.type === "CallExpression" && node.callee.type === "MemberExpression")
		)
			candidates.push(node as (typeof candidates)[number]);
	});

	/** The dotted path from a locked global that an expression names, without `globalThis`. */
	const pathOf = (node: ESTree.Node): string | undefined => {
		if (node.type === "Identifier")
			return LOCKED_MEMBERS.has(node.name) &&
				bindingAt(parents, node, node.name) === undefined
				? node.name
				: undefined;
		if (node.type !== "MemberExpression") return undefined;
		const member = propertyName(node);
		const object = member === undefined ? undefined : pathOf(node.object);
		if (object === undefined) return undefined;
		if (object !== "globalThis") return `${object}.${member}`;
		return LOCKED_MEMBERS.has(member!) ? member : undefined;
	};
	/** Whether a condition around a node or an early return before it keeps it from running. */
	const isSkipped = (node: ESTree.Node): boolean => {
		let inner = node;
		for (
			let outer = parents.get(inner);
			outer !== undefined;
			inner = outer, outer = parents.get(inner)
		) {
			if (outer.type === "IfStatement" || outer.type === "ConditionalExpression") {
				if (
					inner !== outer.test &&
					outcome(outer.test, pathOf) === (inner !== outer.consequent)
				)
					return true;
			} else if (outer.type === "LogicalExpression" && inner === outer.right) {
				if (outcome(outer.left, pathOf) === (outer.operator !== "&&")) return true;
			} else if (outer.type === "BlockStatement" && inner.type !== "FunctionDeclaration")
				for (const statement of outer.body) {
					if (statement === inner) break;
					if (
						statement.type === "IfStatement" &&
						leaves(statement.consequent) &&
						outcome(statement.test, pathOf) === true
					)
						return true;
				}
		}
		return false;
	};
	const refusedMember = (object: string, member: string, adds: boolean): boolean => {
		if (object === "globalThis") return LOCKED_MEMBERS.has(member);
		const [name, ...rest] = object.split(".") as [string, ...Array<string>];
		if (rest.length === 0) return hasOriginal(name, member);
		// `Object.prototype.__proto__` has a setter, which decides for itself.
		return (
			adds &&
			rest.length === 1 &&
			rest[0] === "prototype" &&
			hasOriginal(name, "prototype") &&
			member !== "__proto__"
		);
	};
	const written = (node: ESTree.Node, adds: boolean): string | undefined => {
		if (node.type === "Identifier") return pathOf(node);
		if (node.type !== "MemberExpression") return undefined;
		const object = pathOf(node.object);
		const member = propertyName(node);
		if (object === undefined || member === undefined) return undefined;
		if (!refusedMember(object, member, adds)) return undefined;
		return object === "globalThis" ? member : `${object}.${member}`;
	};
	const calledWrite = (call: ESTree.CallExpression): string | undefined => {
		const callee = pathOf(call.callee);
		const [target, key] = call.arguments;
		if (callee === undefined || target === undefined) return undefined;
		const object = pathOf(target);
		if (object === undefined || object === "globalThis.prototype") return undefined;
		const isPrototype = object.endsWith(".prototype");
		if (REPARENTS.has(callee)) {
			const prototype =
				key?.type === "Literal" && key.value === null ? null : key && pathOf(key);
			// Setting the prototype that an object has already changes nothing.
			if (prototype !== undefined && LOCKED_PROTOTYPES.get(object) === prototype)
				return undefined;
			return isPrototype || (!object.includes(".") && object !== "globalThis")
				? `the prototype of ${object}`
				: undefined;
		}
		if (DEFINES.has(callee) && key?.type === "Literal" && typeof key.value === "string") {
			if (!refusedMember(object, key.value, true)) return undefined;
			return object === "globalThis" ? key.value : `${object}.${key.value}`;
		}
		return EXTENDS.has(callee) &&
			isPrototype &&
			key?.type === "ObjectExpression" &&
			key.properties.length > 0
			? object
			: undefined;
	};

	return candidates.flatMap((node) => {
		const target =
			node.type === "CallExpression"
				? calledWrite(node)
				: node.type === "AssignmentExpression"
					? written(node.left, true)
					: written(node.argument, node.type === "UpdateExpression");
		return target === undefined || isSkipped(node)
			? []
			: [
					{
						line: node.loc!.start.line,
						column: node.loc!.start.column + 1,
						target,
					},
				];
	});
}

import type { ESTree } from "meriyah";
import { traverseEstree } from "./estree-traversal.ts";
import type { FrontendProfile } from "./frontend-profile.ts";
import { bindingAt } from "./lexical-binding.ts";
import { LOCKED_MEMBERS } from "./locked-members.generated.ts";
import {
	lockedCallWrite,
	lockedMemberPath,
	lockedPathKind,
	mayWriteLocked,
	refusedLockedMember,
} from "./locked-write-policy.ts";
import type { LockedWrite } from "./locked-write-policy.ts";

export type { LockedWrite } from "./locked-write-policy.ts";

function propertyName(node: ESTree.MemberExpression): string | undefined {
	const { property } = node;
	if (!node.computed) return property.type === "Identifier" ? property.name : undefined;
	return property.type === "Literal" && typeof property.value === "string"
		? property.value
		: undefined;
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
		return lockedPathKind(value === undefined ? undefined : pathOf(value));
	};
	const hasMember = (object: ESTree.Node | undefined, key: ESTree.Node | undefined) => {
		const path = object === undefined ? undefined : pathOf(object);
		if (path === undefined || key?.type !== "Literal" || typeof key.value !== "string")
			return undefined;
		const member = path === "globalThis" ? key.value : `${path}.${key.value}`;
		return lockedPathKind(member) === undefined ? undefined : true;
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
	if (!mayWriteLocked(text)) return [];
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
		return lockedMemberPath(object, member);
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
	const written = (node: ESTree.Node, adds: boolean): string | undefined => {
		if (node.type === "Identifier") return pathOf(node);
		if (node.type !== "MemberExpression") return undefined;
		const object = pathOf(node.object);
		const member = propertyName(node);
		return refusedLockedMember(object, member, adds);
	};
	const calledWrite = (call: ESTree.CallExpression): string | undefined => {
		const callee = pathOf(call.callee);
		const [target, key] = call.arguments;
		if (callee === undefined || target === undefined) return undefined;
		const object = pathOf(target);
		return lockedCallWrite(
			callee,
			object,
			key?.type === "Literal" && typeof key.value === "string" ? key.value : undefined,
			() => (key?.type === "Literal" && key.value === null ? null : key && pathOf(key)),
			key?.type === "ObjectExpression" && key.properties.length > 0,
		);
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

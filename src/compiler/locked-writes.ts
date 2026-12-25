import type { ESTree } from "meriyah";
import { traverseEstree } from "./estree-traversal.ts";
import { bindingAt } from "./lexical-binding.ts";
import { LOCKED_MEMBERS } from "./locked-members.generated.ts";

/** A write that locked built-ins refuse whenever it runs. Lines and columns are 1-based. */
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

const NAME = `\\b(?:${[...LOCKED_MEMBERS.keys()].join("|")})\\b`;
const MEMBERS = String.raw`(?:\s*\.\s*\w+|\s*\[\s*["'][^"'\]]*["']\s*\])*`;
/** Matches the text of every write below, so that most modules need no walk of their syntax. */
const WRITE = new RegExp(
	[
		String.raw`${NAME}${MEMBERS}\s*(?:(?:[-+*/%&|^]|\*\*|<<|>>>?)?=(?![=>])|\+\+|--)`,
		String.raw`(?:\+\+|--|\bdelete\b)\s*${NAME}`,
		String.raw`\b(?:Object|Reflect)\s*\.\s*(?:assign|define\w+|set|setPrototypeOf)\s*\(\s*${NAME}`,
	].join("|"),
);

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

/**
 * The writes to built-ins that throw in a program with locked ones, found by name alone:
 * an alias, a computed key and a logical assignment, which may not write, go unreported.
 * The runtime refuses those too.
 */
export function lockedWrites(
	program: ESTree.Program,
	text: string,
): ReadonlyArray<LockedWrite> {
	if (!WRITE.test(text)) return [];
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
		if (REPARENTS.has(callee))
			return isPrototype || (!object.includes(".") && object !== "globalThis")
				? `the prototype of ${object}`
				: undefined;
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
		return target === undefined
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

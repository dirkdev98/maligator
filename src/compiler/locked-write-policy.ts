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
export function mayWriteLocked(text: string): boolean {
	for (const [, target, assigned] of text.matchAll(WRITE))
		if (LOCKED_MEMBERS.has((target ?? assigned)!)) return true;
	return false;
}

function hasOriginal(name: string, member: string): boolean {
	return LOCKED_MEMBERS.get(name)!.split(" ").includes(member);
}

/** The `typeof` of what a path leads to, for an object or function that comes with the runtime. */
export function lockedPathKind(
	path: string | undefined,
): "function" | "object" | undefined {
	if (path === undefined) return undefined;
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

export function lockedMemberPath(
	object: string | undefined,
	member: string | undefined,
): string | undefined {
	if (object === undefined || member === undefined) return undefined;
	if (object !== "globalThis") return `${object}.${member}`;
	return LOCKED_MEMBERS.has(member) ? member : undefined;
}

function refusesMember(object: string, member: string, adds: boolean): boolean {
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
}

/** The diagnostic name of a refused write through a resolved locked object path. */
export function refusedLockedMember(
	object: string | undefined,
	member: string | undefined,
	adds: boolean,
): string | undefined {
	if (
		object === undefined ||
		member === undefined ||
		!refusesMember(object, member, adds)
	)
		return undefined;
	return lockedMemberPath(object, member);
}

/** Interpret the resolved facts of a possible Object or Reflect mutation. */
export function lockedCallWrite(
	callee: string | undefined,
	object: string | undefined,
	key: string | undefined,
	getPrototype: () => string | null | undefined,
	hasFields: boolean,
): string | undefined {
	if (callee === undefined || object === undefined || object === "globalThis.prototype")
		return undefined;
	const isPrototype = object.endsWith(".prototype");
	if (REPARENTS.has(callee)) {
		const prototype = getPrototype();
		// Setting the prototype that an object has already changes nothing.
		if (prototype !== undefined && LOCKED_PROTOTYPES.get(object) === prototype)
			return undefined;
		return isPrototype || (!object.includes(".") && object !== "globalThis")
			? `the prototype of ${object}`
			: undefined;
	}
	if (DEFINES.has(callee)) return refusedLockedMember(object, key, true);
	return EXTENDS.has(callee) && isPrototype && hasFields ? object : undefined;
}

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

const INITIALS = new Uint8Array(128);
for (const name of LOCKED_MEMBERS.keys()) INITIALS[name.charCodeAt(0)] = 1;
const CALL =
	/(?:Object|Reflect)(?:\s*!)?\s*\.\s*(?:assign|define\w+|set|setPrototypeOf)(?:\s*!)?\s*(?:<[^()=]*>\s*)?\(/y;

/**
 * Whether the text has a write to a locked name, so that most modules need no walk of their
 * syntax. It is also true of a write to a path that has the name further on, as `own.Map = 1`.
 *
 * Most names in a text aren't written, so this starts at what writes and looks at the names
 * around that. The text can have types, before they are gone. A type that looks like a write
 * counts as one, such as in `let found: Found | undefined = first()`.
 */
export function mayWriteLocked(text: string): boolean {
	for (let at = text.indexOf("="); at !== -1; at = text.indexOf("=", at + 1)) {
		const next = text.charCodeAt(at + 1);
		if (next === Code.equals) at++;
		else if (next !== Code.greater && endsLockedPath(text, beforeOperator(text, at)))
			return true;
	}
	for (const step of ["++", "--"])
		for (let at = text.indexOf(step); at !== -1; at = text.indexOf(step, at)) {
			if (endsLockedPath(text, at)) return true;
			const code = text.charCodeAt(at);
			while (text.charCodeAt(at) === code) at++;
			if (startsLocked(text, at)) return true;
		}
	for (let at = text.indexOf("delete"); at !== -1; at = text.indexOf("delete", at)) {
		const isWhole = !isWord(text.charCodeAt(at - 1));
		at += "delete".length;
		if (isWhole && !isWord(text.charCodeAt(at)) && startsLocked(text, at)) return true;
	}
	for (const owner of ["Object", "Reflect"])
		for (let at = text.indexOf(owner); at !== -1; at = text.indexOf(owner, at + 1)) {
			CALL.lastIndex = at;
			if (
				!isWord(text.charCodeAt(at - 1)) &&
				CALL.test(text) &&
				startsLocked(text, CALL.lastIndex)
			)
				return true;
		}
	return false;
}

const Code = {
	exclamation: 0x21,
	doubleQuote: 0x22,
	quote: 0x27,
	openCall: 0x28,
	closeCall: 0x29,
	percent: 0x25,
	ampersand: 0x26,
	asterisk: 0x2a,
	plus: 0x2b,
	minus: 0x2d,
	dot: 0x2e,
	slash: 0x2f,
	less: 0x3c,
	equals: 0x3d,
	greater: 0x3e,
	open: 0x5b,
	close: 0x5d,
	caret: 0x5e,
	bar: 0x7c,
} as const;

/** `\w`. A position outside the text gives `NaN`, which is no part of a word either. */
function isWord(code: number): boolean {
	return (
		(code >= 0x61 && code <= 0x7a) ||
		(code >= 0x41 && code <= 0x5a) ||
		(code >= 0x30 && code <= 0x39) ||
		code === 0x5f
	);
}

function isSpace(code: number): boolean {
	return (
		code === 0x20 ||
		(code >= 0x09 && code <= 0x0d) ||
		(code > 0x7f && /\s/.test(String.fromCharCode(code)))
	);
}

/** Where the operator starts whose last character is the `=` at `at`, or -1 for a comparison. */
function beforeOperator(text: string, at: number): number {
	const code = text.charCodeAt(at - 1);
	const isTwice = text.charCodeAt(at - 2) === code;
	switch (code) {
		case Code.exclamation:
			return -1;
		case Code.less:
			return isTwice ? at - 2 : -1;
		case Code.greater:
			if (!isTwice) return -1;
			return text.charCodeAt(at - 3) === code ? at - 3 : at - 2;
		case Code.asterisk:
			return isTwice ? at - 2 : at - 1;
		case Code.plus:
		case Code.minus:
		case Code.slash:
		case Code.percent:
		case Code.ampersand:
		case Code.bar:
		case Code.caret:
			return at - 1;
		default:
			return at;
	}
}

function spaceStart(text: string, end: number): number {
	while (isSpace(text.charCodeAt(end - 1))) end--;
	return end;
}

function spaceEnd(text: string, start: number): number {
	while (isSpace(text.charCodeAt(start))) start++;
	return start;
}

/** Whether `text` has a locked name from `start` to `end`. */
function isLocked(text: string, start: number, end: number): boolean {
	return (
		INITIALS[text.charCodeAt(start)] === 1 && LOCKED_MEMBERS.has(text.slice(start, end))
	);
}

/** Whether a path such as `Math["max"].name` that ends at `end` has a locked name. */
function endsLockedPath(text: string, end: number): boolean {
	let bracket = -1;
	for (;;) {
		end = spaceStart(text, end);
		if (text.charCodeAt(end - 1) === Code.exclamation) end = spaceStart(text, end - 1);
		if (text.charCodeAt(end - 1) === Code.close) bracket = end - 1;
		else {
			let start = end;
			while (isWord(text.charCodeAt(start - 1))) start--;
			if (isLocked(text, start, end)) return true;
			if (start < end) {
				end = spaceStart(text, start);
				if (text.charCodeAt(end - 1) === Code.dot) {
					end--;
					continue;
				}
			}
		}
		// A key can have a bracket in its text, so the one before may be where it starts.
		if (bracket !== -1) bracket = textKeyStart(text, bracket);
		if (bracket === -1) return false;
		end = bracket;
	}
}

/** The last bracket before `end` that a text key starts with, if no other key ends in between, or -1. */
function textKeyStart(text: string, end: number): number {
	for (let at = end - 1; at >= 0; at--) {
		const code = text.charCodeAt(at);
		if (code === Code.close) break;
		if (code !== Code.open) continue;
		const first = text.charCodeAt(spaceEnd(text, at + 1));
		if (first === Code.quote || first === Code.doubleQuote) return at;
	}
	return -1;
}

/** Whether a locked name comes next at `at`, or after a type for it. */
function startsLocked(text: string, at: number): boolean {
	at = spaceEnd(text, at);
	if (text.charCodeAt(at) !== Code.less) return isLockedAt(text, at);
	for (; at < text.length; at++) {
		const code = text.charCodeAt(at);
		if (code === Code.greater && isLockedAt(text, spaceEnd(text, at + 1))) return true;
		if (code === Code.openCall || code === Code.closeCall || code === Code.equals) break;
	}
	return false;
}

function isLockedAt(text: string, start: number): boolean {
	let end = start;
	while (isWord(text.charCodeAt(end))) end++;
	return isLocked(text, start, end);
}

function hasOriginal(name: string, member: string): boolean {
	return LOCKED_MEMBERS.get(name)!.split(" ").includes(member);
}

/** The `typeof` of what a path leads to, for a value that comes with the runtime. */
export function lockedPathKind(
	path: string | undefined,
): "function" | "object" | "symbol" | undefined {
	if (path === undefined) return undefined;
	const end = path.lastIndexOf(".");
	const owner = end < 0 ? "globalThis" : path.slice(0, end);
	if (
		LOCKED_FUNCTIONS.get(owner)
			?.split(" ")
			.includes(path.slice(end + 1))
	)
		return "function";
	if (LOCKED_PROTOTYPES.has(path))
		return path === "Function.prototype" ? "function" : "object";
	// What is left on `Symbol` next to its length and name are the well-known symbols.
	const member = path.slice(end + 1);
	return owner === "Symbol" &&
		member !== "length" &&
		member !== "name" &&
		hasOriginal(owner, member)
		? "symbol"
		: undefined;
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

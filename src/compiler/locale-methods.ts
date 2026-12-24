import { Root } from "./calls.ts";
import type { Origin } from "./calls.ts";
import { NUMBER_TO_LOCALE_STRING } from "./member-installers.ts";
import { Known } from "./origins.ts";
import type { Found } from "./origins.ts";

/*
 * Which methods that format or compare for a locale a call such as `value[key]()` can
 * reach. The methods are few, and only primitives, Date, Temporal and what holds those
 * have them, so either side can rule all of them out.
 */

const TEXT_METHODS = ["localeCompare", "toLocaleLowerCase", "toLocaleUpperCase"];
const DATE_METHODS = ["toLocaleString", "toLocaleDateString", "toLocaleTimeString"];
const METHODS = [...TEXT_METHODS, ...DATE_METHODS];

/** Built-in namespaces and functions: they inherit no locale method that uses a service. */
const PLAIN_BUILTINS: ReadonlySet<string> = new Set(
	["Array", "JSON", "Math", "Object", "Promise", "Reflect", "Symbol", "console"].map(
		(name) => Known.builtin + name,
	),
);

const PROTOTYPES: ReadonlyMap<string, ReadonlyArray<string>> = new Map([
	["#BigInt.prototype", ["toLocaleString"]],
	["#Date.prototype", DATE_METHODS],
	["#Number.prototype", ["toLocaleString"]],
	["#Object.prototype", []],
	["#String.prototype", TEXT_METHODS],
]);

/** Whether an origin names a binding whose value only the rest of the program tells. */
export function isBinding(origin: Origin): boolean {
	switch (origin[0]) {
		case Known.text:
		case Known.string:
		case Known.primitive:
		case Known.symbol:
		case Known.record:
		case Known.builtin:
		case Known.global:
		case Known.unknown:
		case Root.function:
			return false;
		default:
			return true;
	}
}

function methodsOf(receiver: Origin): ReadonlyArray<string> {
	switch (receiver[0]) {
		case Known.text:
		case Known.string:
			return TEXT_METHODS;
		case Known.primitive:
			return ["toLocaleString"];
		case Known.symbol:
		case Known.record:
		case Known.global:
		case Root.function:
			return [];
		case Known.builtin:
			return PLAIN_BUILTINS.has(receiver) ? [] : (PROTOTYPES.get(receiver) ?? METHODS);
		default:
			return METHODS;
	}
}

function mayName(key: Origin, method: string): boolean {
	switch (key[0]) {
		case Known.text:
			return key.slice(1) === method;
		case Known.string:
			return method.startsWith(key.slice(1));
		case Known.primitive:
		case Known.symbol:
			return false;
		default:
			return true;
	}
}

/** Whether a key can name a locale method at all. */
export function mayNameLocaleMethod(key: Found): boolean {
	return key.some((origin) => METHODS.some((method) => mayName(origin, method)));
}

/** The members to select installers by for a call of `receiver[key]`. */
export function localeMethods(receiver: Found, key: Found): ReadonlySet<string> {
	const members = new Set<string>();
	for (const origin of receiver)
		for (const method of methodsOf(origin))
			if (key.some((name) => mayName(name, method)))
				members.add(
					origin === Known.primitive || /^#(?:BigInt|Number)\.prototype$/.test(origin)
						? NUMBER_TO_LOCALE_STRING
						: method,
				);
	return members;
}

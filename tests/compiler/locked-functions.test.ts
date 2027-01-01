import { expect, test } from "vitest";
import { Op } from "../../src/compiler/ir.ts";
import { planUse } from "./program.ts";

/** What `use` still reads and asks before it calls the built-in. */
function asked(
	source: string,
	{
		files = {},
		...options
	}: { files?: Record<string, string>; mutablePrimordials?: boolean } = {},
) {
	const { ir } = planUse({ "main.js": source, ...files }, options);
	return [...ir.op].filter(
		(op) => op === Op.GetNamed || op === Op.Global || op === Op.IsBuiltin,
	).length;
}

const BY_PATH = `export function use(text, at) {
	return String.prototype.charCodeAt.call(text, at)
}`;

test.each([
	["its path names", BY_PATH],
	[
		"a constant of the module holds",
		`const codeAt = String.prototype.charCodeAt
		export function use(text, at) { return codeAt.call(text, at) }`,
	],
	[
		"a variable of its maker holds",
		`export function make() {
			const codeAt = String.prototype.charCodeAt
			return function use(text, at) { return codeAt.call(text, at) }
		}`,
	],
])("a call through `call` of a built-in that %s looks nothing up", (_, source) => {
	expect(asked(source)).toBe(0);
});

test("a call through `call` of a built-in that another module holds looks nothing up", () => {
	expect(
		asked(
			`import { codeAt } from "./text.js"
			export function use(text, at) { return codeAt.call(text, at) }`,
			{ files: { "text.js": "export const codeAt = String.prototype.charCodeAt" } },
		),
	).toBe(0);
});

test.each([
	["the program can replace built-ins", BY_PATH, { mutablePrimordials: true }],
	[
		"the module assigns the variable",
		`let codeAt = String.prototype.charCodeAt
		export function use(text, at) { return codeAt.call(text, at) }
		export function change(other) { codeAt = other }`,
		{},
	],
	[
		"the variable has no value yet",
		`let found
		{ found = use("a", 0) }
		var codeAt = String.prototype.charCodeAt
		export function use(text, at) { return codeAt?.call(text, at) }
		export { found }`,
		{},
	],
	[
		"the variable can hold another function",
		`export function make(other) {
			const codeAt = other ?? String.prototype.charCodeAt
			return function use(text, at) { return codeAt.call(text, at) }
		}`,
		{},
	],
])("it still looks `call` up where %s", (_, source, options) => {
	expect(asked(source, options)).toBeGreaterThan(0);
});

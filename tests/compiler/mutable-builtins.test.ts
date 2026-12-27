import { expect, test } from "vitest";
import { analyzeModule } from "../../src/compiler/analyzed-module.ts";
import { GLOBAL_OBJECT } from "../../src/compiler/member-installers.ts";
import { sha256 } from "./program.ts";

function readsEveryGlobal(text: string, mutablePrimordials: boolean): boolean {
	const { outline } = analyzeModule("entry.js", "entry", text, {
		digest: sha256,
		mutablePrimordials,
	});
	return outline.families.some(({ globals }) =>
		globals.some(({ name }) => name === GLOBAL_OBJECT),
	);
}

test.each([
	[
		"a static function",
		"Object.is = (root) => root[process.argv[2]];\nObject.is(globalThis);",
	],
	[
		"a global function",
		"globalThis.Boolean = (root) => root[process.argv[2]];\nBoolean(globalThis);",
	],
	[
		"an inherited method",
		"Object.prototype.pick = function (key) { return this[key]; };\nglobalThis.pick(process.argv[2]);",
	],
	[
		"a method that hands out elements",
		'Array.prototype.forEach = (use) => use(process.argv[2]);\n["atob"].forEach((key) => globalThis[key]);',
	],
])(
	"a program that can replace %s keeps every global it may read through it",
	(_, text) => {
		expect(readsEveryGlobal(text, true)).toBe(true);
		expect(readsEveryGlobal(text, false)).toBe(false);
	},
);

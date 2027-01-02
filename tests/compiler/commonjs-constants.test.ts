import { readFileSync } from "node:fs";
import { runInThisContext } from "node:vm";
import { expect, test } from "vitest";
import { GetterRecipe } from "../../src/compiler/abi.ts";
import { analyzeModule } from "../../src/compiler/analyzed-module.ts";
import { decodeConstant } from "../../src/compiler/facts.ts";
import { planFamily } from "../../src/compiler/plan.ts";
import { sha256 } from "./program.ts";

/**
 * What the compiler expects of a CommonJS module's exports. The program compares it with the
 * exports once the module has run, and one difference makes it read them all as usual.
 */
function predicted(source: string): Record<string, unknown> {
	const { families } = analyzeModule("kit.cjs", "dependency", source, {
		digest: sha256,
		commonJS: [],
	}).outline;
	return Object.fromEntries(
		families
			.flatMap(({ commonJSExports = [] }) => commonJSExports)
			.map(([name, prediction]) => [
				name,
				prediction.kind === "constant"
					? decodeConstant(prediction.value)
					: Object.fromEntries(
							prediction.fields.map(([field, value]) => [field, decodeConstant(value)]),
						),
			]),
	);
}

/** What the module exports when it runs. */
function exported(source: string): unknown {
	const kit = { exports: {} };
	const run = runInThisContext(`(function (module, exports) {${source}\n})`) as (
		module: typeof kit,
		exports: object,
	) => void;
	run(kit, kit.exports);
	return kit.exports;
}

test.each<[name: string, source: string, expected: Record<string, unknown>]>([
	["a stored constant", "exports.mass = 41;", { mass: 41 }],
	[
		"what TypeScript writes, which first empties every name",
		`Object.defineProperty(exports, "__esModule", { value: true });
		exports.size = exports.mass = exports.lid = void 0;
		exports.mass = 41;
		exports.size = 7;`,
		{ mass: 41, size: 7, lid: undefined },
	],
	[
		"an object that replaces `module.exports`",
		`"use strict";
		function weigh() { return 3; }
		const size = 7, mass = 41;
		module.exports = { weigh, size, mass };`,
		{ mass: 41, size: 7 },
	],
	[
		"an object that replaces `module.exports` in sloppy code",
		"const size = 7, mass = 41; module.exports = { size, mass };",
		{ mass: 41, size: 7 },
	],
])("foresees the exports of %s", (_name, source, expected) => {
	expect(predicted(source)).toEqual(expected);
	expect(exported(source)).toMatchObject(expected);
});

test.each([
	["is stored twice", "exports.mass = 40; exports.mass = 41;"],
	[
		"is defined and stored",
		'Object.defineProperty(exports, "mass", { value: 40, writable: true }); exports.mass = 41;',
	],
	["is computed", "exports.mass = globalThis.mass;"],
])("leaves out an export that %s", (_name, source) => {
	expect(predicted(source)).toEqual({});
});

test("describes CommonJS getters that forward a property to a copied binding", () => {
	const source = readFileSync(
		new URL("../local/commonjs-export-bindings/getter-bridge.cjs", import.meta.url),
		"utf8",
	);
	const module = analyzeModule("kit.cjs", "dependency", source, {
		digest: sha256,
		commonJS: ["invoke", "rate", "replace"],
	});
	const recipes = module.outline.families.flatMap(({ name, kind }) => {
		if (kind !== "closure") return [];
		const { getterRecipe } = planFamily(module, name, { calls: [], constants: [] });
		return getterRecipe === undefined ? [] : [getterRecipe[1]];
	});
	expect(recipes).toEqual(
		expect.arrayContaining([GetterRecipe.element, GetterRecipe.capture]),
	);
});

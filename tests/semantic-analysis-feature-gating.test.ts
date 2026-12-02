import { expect, test } from "vitest";
import { parseScript } from "../src/compiler/frontend/parser.ts";
import {
	analyzeSourceAndRunSemanticAnalysis,
	functionHasDirectEval,
} from "../src/compiler/frontend/semantic-analysis.ts";

function analyze(source: string, strict = true) {
	return analyzeSourceAndRunSemanticAnalysis(
		source,
		"semantic-gating-test.js",
		parseScript(source, { strict }),
	).files[0]!;
}

test("a nested direct eval keeps only the other function's arguments read static", () => {
	const file = analyze(`
		function staticFirst() { return arguments.length; }
		function outer() { return () => eval("arguments.length"); }
	`);

	expect(functionHasDirectEval(file, file.ast)).toBe(true);
	expect(file.staticArgumentsAccesses.size).toBe(1);
});

test("static arguments candidates still classify across function forms", () => {
	const file = analyze(`
		function normal() { return arguments.length; }
		function withDefault(value = arguments[0]) { return value; }
		function* generator() { yield arguments[1]; }
		async function asyncFunction() { return arguments[2]; }
	`);

	expect(file.staticArgumentsAccesses.size).toBe(4);
});

test("indirect eval and an explicit arguments parameter are neither direct eval nor static arguments", () => {
	const file = analyze(
		`function f(arguments) {
			eval?.("x");
			globalThis.eval("x");
			return arguments.length;
		}`,
		false,
	);

	expect(file.hasDirectEval.size).toBe(0);
	expect(file.staticArgumentsAccesses.size).toBe(0);
});

test("non-static implicit arguments uses conservatively retain classification", () => {
	const file = analyze(
		`function arrowCapture() { return () => arguments.length; }
		 function escape() { return arguments; }
		 function dynamic() { with ({}) { return arguments[0]; } }`,
		false,
	);

	expect(file.staticArgumentsAccesses.size).toBe(0);
});

test("mixed arguments bindings classify parameter length reads for lazy materialization", () => {
	const file = analyze(`
		function mixed(value = arguments.length, observe) {
			if (observe) return arguments;
			return value;
		}
	`);
	const access = [...file.staticArgumentsAccesses.values()];

	expect(access).toEqual([expect.objectContaining({ kind: "length" })]);
	expect(file.lazyArgumentsBindings.size).toBe(1);
});

test("dynamic and escaping parameter uses keep mixed arguments bindings eager", () => {
	const file = analyze(`
		function captured(value = (() => arguments.length)()) { return arguments; }
		function evaluated(value = eval("arguments.length")) { return arguments; }
		function indexed(value = arguments[0]) { return arguments; }
	`);

	expect(file.staticArgumentsAccesses.size).toBe(0);
	expect(file.lazyArgumentsBindings.size).toBe(0);
});

test.each([
	[
		"Array.prototype.slice copies record their start",
		"return Array.prototype.slice.call(arguments, 2);",
		false,
		[2],
	],
	[
		"array literal slice copies start at zero",
		"return [].slice.call(arguments);",
		false,
		[0],
	],
	[
		"a sloppy written formal keeps the object",
		"a = 1; return [].slice.call(arguments);",
		false,
		[],
	],
	[
		"a strict written formal still copies",
		"a = 1; return [].slice.call(arguments);",
		true,
		[0],
	],
	[
		"a local Array is not the builtin",
		"const Array = {}; return Array.prototype.slice.call(arguments);",
		true,
		[],
	],
	[
		"an arrow copies another function's arguments",
		"return () => [].slice.call(arguments);",
		true,
		[],
	],
	[
		"an optional chain keeps the object",
		"return [].slice.call(arguments)?.length;",
		true,
		[],
	],
	[
		"an element store keeps the object",
		"arguments[0] = 1; return [].slice.call(arguments);",
		true,
		[],
	],
	["a negative start keeps the object", "return [].slice.call(arguments, -1);", true, []],
] as const)("%s", (_, body, strict, starts) => {
	const file = analyze(`function copy(a) { ${body} }`, strict);
	expect([...file.argumentsCopyCalls.values()]).toEqual(starts);
});

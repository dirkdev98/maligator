import { RuleTester } from "oxlint/plugins-dev";
import { describe, it } from "vitest";
import { strictCommonjs } from "../src/strict-commonjs.ts";

RuleTester.describe = describe;
RuleTester.it = it;

function sloppy(messageId: "receiver" | "arguments", code: string) {
	return {
		code,
		errors: [
			{
				messageId,
				suggestions: [{ messageId: "addDirective", output: `"use strict";\n${code}` }],
			},
		],
	};
}

const readsReceiver = "exports.size = function () {\n\treturn this.length;\n};";

new RuleTester().run("strict-commonjs", strictCommonjs, {
	valid: [
		{
			name: "a CommonJS file that starts with use strict",
			code: `"use strict";\n${readsReceiver}`,
		},
		{
			name: "ES modules are always strict",
			code: "export function size() {\n\treturn this.length;\n}",
		},
		{
			name: "import.meta marks an ES module",
			code: "function size() {\n\treturn this.length;\n}\nconsole.log(import.meta.url, size, module);",
		},
		{
			name: "a script that reads no CommonJS binding is left alone",
			code: "function size() {\n\treturn this.length;\n}",
		},
		{
			name: "a locally declared module is not the CommonJS one",
			code: "const module = {};\nmodule.size = function () {\n\treturn this.length;\n};",
		},
		{
			name: "functions that use neither this nor arguments cost the same in sloppy code",
			code: 'const x = require("x");\nmodule.exports = (a) => x(a);',
		},
		{
			name: "this outside a function is the exports object",
			code: "this.a = require('a');\nexports.b = () => this.a;",
		},
		{
			name: "a class or a function with its own directive is strict",
			code: 'exports.A = class {\n\tget() {\n\t\treturn this.a;\n\t}\n};\nexports.b = function () {\n\t"use strict";\n\treturn () => this.a;\n};',
		},
		{
			name: "arguments without a written parameter holds what the caller passed",
			code: "exports.first = function (a) {\n\tlet b = a;\n\tb = 1;\n\treturn arguments[b];\n};",
		},
		{
			name: "the length of arguments is the same after a parameter is written",
			code: "exports.add = function (a, b) {\n\tif (arguments.length < 2) b = 1;\n\treturn a + b;\n};",
		},
		{
			name: "arguments of a function with a default is never linked to its parameters",
			code: "exports.first = function (a, b = 1) {\n\ta = b;\n\treturn arguments[a];\n};",
		},
	],
	invalid: [
		{ name: "a sloppy function that reads this", ...sloppy("receiver", readsReceiver) },
		{
			name: "this in an arrow function is that of the sloppy function around it",
			...sloppy(
				"receiver",
				"exports.size = function () {\n\treturn () => this.length;\n};",
			),
		},
		{
			name: "a sloppy .cjs file",
			...sloppy("receiver", "function size() {\n\treturn this.length;\n}"),
			filename: "entry.cjs",
		},
		{
			name: "arguments beside a written parameter",
			...sloppy(
				"arguments",
				"exports.f = function (a) {\n\ta ||= 1;\n\treturn g(arguments, a);\n};",
			),
		},
		{
			name: "use strict after a statement is not a directive",
			...sloppy("receiver", `const a = 1;\n"use strict";\n${readsReceiver}`),
		},
	],
});

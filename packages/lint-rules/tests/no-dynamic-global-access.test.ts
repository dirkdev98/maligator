import { RuleTester } from "oxlint/plugins-dev";
import { describe, it } from "vitest";
import { noDynamicGlobalAccess } from "../src/no-dynamic-global-access.ts";

RuleTester.describe = describe;
RuleTester.it = it;

const typescript = { languageOptions: { parserOptions: { lang: "ts" as const } } };
const untraced = [{ messageId: "untraced" }];

new RuleTester().run("no-dynamic-global-access", noDynamicGlobalAccess, {
	valid: [
		{
			name: "a member access with a fixed key names the global",
			code: 'globalThis.fetch;\nglobalThis["queueMicrotask"]();\nglobal.process = undefined;',
		},
		{
			name: "typeof and identity comparisons name no other global",
			code: 'typeof globalThis === "object";\nif (scope === globalThis) run();',
		},
		{
			name: "a constant names the global",
			code: 'const name = "count";\nglobalThis[name] = 1;\nname in globalThis;',
		},
		{
			name: "the compiler follows an alias, also one with a fallback",
			code: 'const root = typeof globalThis === "undefined" ? global : globalThis;\nroot.fetch;',
		},
		{ name: "destructuring by name", code: "const { fetch } = globalThis;" },
		{ name: "the in operator with a fixed key", code: '"fetch" in globalThis;' },
		{
			name: "the compiler follows what the program's own functions do",
			code: "(function (root) {\n\troot.Lib = {};\n})(globalThis);",
		},
		{
			name: "built-in functions that read the key they get, or nothing",
			code: 'Reflect.get(globalThis, "fetch");\nObject.defineProperty(globalThis, "count", { value: 1 });\nObject.assign(globalThis, { count: 1 });\nObject.is(globalThis, scope);',
		},
		{
			name: "a type assertion around a named read is erased",
			code: "(globalThis as unknown as { count?: number }).count = 1;",
			...typescript,
		},
		{
			name: "a type query is erased",
			code: "let fetchLike: typeof globalThis.fetch;",
			...typescript,
		},
		{
			name: "a local binding named like the global object is not it",
			code: "function read(global, key) {\n\treturn global[key];\n}",
		},
	],
	invalid: [
		{ name: "a computed key", code: "globalThis[name];", errors: untraced },
		{ name: "a computed key on global", code: "global[name];", errors: untraced },
		{
			name: "a computed key on an alias",
			code: "const scope = globalThis;\nscope[name];",
			errors: untraced,
		},
		{
			name: "a computed key on an alias through a type assertion",
			code: "const scope = globalThis as unknown as Scope;\nscope[name];",
			errors: untraced,
			...typescript,
		},
		{
			name: "the in operator with a computed key",
			code: "name in globalThis;",
			errors: untraced,
		},
		{
			name: "destructuring with a rest",
			code: "const { fetch, ...others } = globalThis;",
			errors: untraced,
		},
		{ name: "a spread", code: "({ ...globalThis });", errors: untraced },
		{
			name: "enumerating it",
			code: "for (const name in globalThis) run(name);",
			errors: untraced,
		},
		{
			name: "storing it in an object",
			code: "run({ scope: globalThis });",
			errors: untraced,
		},
		{ name: "storing it in an array", code: "run([globalThis]);", errors: untraced },
		{
			name: "storing it under a property",
			code: "holder.scope = globalThis;",
			errors: untraced,
		},
		{
			name: "a built-in function that may read any key",
			code: "Object.keys(globalThis);",
			errors: untraced,
		},
		{
			name: "a built-in function with a computed key",
			code: "Reflect.get(globalThis, name);",
			errors: untraced,
		},
	],
});

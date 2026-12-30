import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { requireBuild } from "../../bench/poc/scaling/harness.ts";
import { INTL_DATA_INDEX, intlDataFile } from "../../src/driver/intl-data.ts";
import type { IntlDataIndex } from "../../src/driver/intl-data.ts";
import {
	build,
	buildsNative,
	expectControlBytes,
	preparedPack,
	removeProjects,
	save,
	sourceProject,
} from "./support.ts";
import type { Project } from "./support.ts";

afterAll(removeProjects);

type Files = Readonly<Record<string, string>>;

/** The global whose name no program below spells. */
const UNNAMED = "ReadableStream";
const UNNAMED_ROW = "streams";
const print = (expression: string) => `console.log(${expression});\n`;

describe.skipIf(!buildsNative)("what a program links of the global object", () => {
	let pack = "";
	beforeAll(() => {
		pack = preparedPack();
	}, 30 * 60_000);

	function link(target: Project, step = "build"): ReadonlyArray<string> {
		const { details } = requireBuild(step, build(target, pack));
		return details.installers as ReadonlyArray<string>;
	}

	function run(target: Project, ...args: ReadonlyArray<string>): string {
		const { status, stdout, stderr } = spawnSync(target.output, args, {
			encoding: "utf8",
			env: { ...process.env, TZ: "UTC" },
		});
		expect(status, stderr).toBe(0);
		return stdout.trimEnd();
	}

	/** A reader of globals that only `user.js` imports, in a program that creates a loader. */
	const loading = (main: string): Files => ({
		"reader.js": `export const read = (name) => typeof globalThis[name];\n`,
		"user.js": `import { read } from "./reader.js";\nexport const found = read("atob");\n`,
		"other.cjs": "exports.other = 1;\n",
		"main.js": `import { createRequire } from "node:module";\nimport { found } from "./user.js";\n${main}`,
	});

	/**
	 * Per form, a program that says which names it reads and one that doesn't. The first
	 * links none of the others, and the second finds the one that its argument names.
	 */
	const forms: ReadonlyArray<{
		readonly form: string;
		readonly named: Files;
		readonly prints: string;
		readonly unknown: Files;
	}> = [
		{
			form: "a variable",
			named: {
				"main.js": `let g;\n(g = globalThis).x ?? (g.x = 1);\n${print("g.x")}`,
			},
			prints: "1",
			unknown: {
				"main.js": `let g;\ng = globalThis;\n${print("typeof g[process.argv[2]]")}`,
			},
		},
		{
			form: "a conditional",
			named: {
				"main.js": `const g = typeof globalThis === "undefined" ? {} : globalThis;\n${print("typeof g.atob")}`,
			},
			prints: "function",
			unknown: {
				"main.js": `const g = typeof globalThis === "undefined" ? {} : globalThis;\n${print("typeof g[process.argv[2]]")}`,
			},
		},
		{
			form: "a binding of another module",
			named: {
				"root.js": "export const root = globalThis;\n",
				"main.js": `import { root } from "./root.js";\n${print("typeof root.atob")}`,
			},
			prints: "function",
			unknown: {
				"root.js": "export const root = globalThis;\n",
				"main.js": `import { root } from "./root.js";\n${print("typeof root[process.argv[2]]")}`,
			},
		},
		{
			form: "a binding behind a star that leaves a default export out",
			named: {
				"root.js": "export const root = globalThis;\nexport default 1;\n",
				"barrel.js": `export * from "./root.js";\n`,
				"main.js": `import * as library from "./barrel.js";\n${print("typeof library.root.atob, library.default")}`,
			},
			prints: "function undefined",
			unknown: {
				"root.js": "export const root = globalThis;\nexport default 1;\n",
				"barrel.js": `export * from "./root.js";\n`,
				"main.js": `import * as library from "./barrel.js";\n${print("typeof library.root[process.argv[2]]")}`,
			},
		},
		{
			form: "the result of a function",
			named: {
				"root.js": "export function root() {\n\treturn globalThis;\n}\n",
				"main.js": `import { root } from "./root.js";\n${print("typeof root().atob")}`,
			},
			prints: "function",
			unknown: {
				"root.js": "export function root() {\n\treturn globalThis;\n}\n",
				"main.js": `import { root } from "./root.js";\n${print("typeof root()[process.argv[2]]")}`,
			},
		},
		{
			form: "the argument of a UMD wrapper",
			named: {
				"umd.cjs": `(function (root, factory) {
	if (typeof exports === "object") factory(exports, root);
	else factory((root.lib = {}), root);
})(typeof globalThis === "undefined" ? this : globalThis, function (exports, root) {
	exports.found = typeof root.atob;
});
`,
				"main.js": `import lib from "./umd.cjs";\n${print("lib.found")}`,
			},
			prints: "function",
			unknown: {
				"umd.cjs": `(function (root, factory) {
	if (typeof exports === "object") factory(exports, root);
	else factory((root.lib = {}), root);
})(typeof globalThis === "undefined" ? this : globalThis, function (exports, root) {
	exports.found = typeof root[process.argv[2]];
});
`,
				"main.js": `import lib from "./umd.cjs";\n${print("lib.found")}`,
			},
		},
		{
			form: "a comparison",
			named: { "main.js": print("globalThis === globalThis.global") },
			prints: "true",
			unknown: {
				"main.js": print(
					`Object.getOwnPropertyNames(globalThis).includes(process.argv[2]) ? "function" : ""`,
				),
			},
		},
		{
			form: "`in`",
			named: { "main.js": print(`"Deno" in globalThis`) },
			prints: "false",
			unknown: {
				"main.js": print(`process.argv[2] in globalThis ? "function" : ""`),
			},
		},
		{
			form: "destructuring",
			named: {
				"main.js": `const { atob: decode } = globalThis;\n${print(`decode("aGk=")`)}`,
			},
			prints: "hi",
			unknown: {
				"main.js": `const { [process.argv[2]]: found } = globalThis;\n${print("typeof found")}`,
			},
		},
		{
			form: "symbol and constant keys",
			named: {
				"keys.js": `export const KEY = Symbol.for("state");\nexport const NAME = "atob";\n`,
				"main.js": `import { KEY, NAME } from "./keys.js";\nglobalThis[KEY] = 1;\n${print("globalThis[KEY], typeof globalThis[NAME]")}`,
			},
			prints: "1 function",
			unknown: {
				"keys.js": "export const NAME = process.argv[2];\n",
				"main.js": `import { NAME } from "./keys.js";\n${print("typeof globalThis[NAME]")}`,
			},
		},
		{
			form: "a module beside one that a created loader names",
			named: loading(`createRequire(import.meta.url)("./other.cjs");\n${print("found")}`),
			prints: "function",
			unknown: loading(
				print(`createRequire(import.meta.url)("./reader.js").read(process.argv[2])`),
			),
		},
		{
			form: "a test against a global class",
			named: {
				"main.js": `const g = globalThis;\n${print(`typeof g.WorkerGlobalScope === "function" && g instanceof g.WorkerGlobalScope`)}`,
			},
			prints: "false",
			unknown: {
				"main.js": `let result;\nglobalThis.WorkerGlobalScope = class {\n\tstatic [Symbol.hasInstance](root) { result = typeof root[process.argv[2]]; }\n};\nglobalThis instanceof WorkerGlobalScope;\n${print("result")}`,
			},
		},
		{
			form: "an export beside functions that another one makes",
			named: {
				"library.cjs": `function cached(read) {\n\treturn (text) => read(text);\n}\nlet root;\nexports.root = () => root || (root = globalThis);\nexports.upper = cached((text) => text.toUpperCase());\n`,
				"main.cjs": `const library = require("./library.cjs");\n${print(`library.upper("a"), typeof library.root().atob`)}`,
				"main.js": `import "./main.cjs";\n`,
			},
			prints: "A function",
			unknown: {
				"library.cjs": `const reader = () => function (key) { return typeof this.root()[key]; };\nlet root;\nexports.root = () => root || (root = globalThis);\nexports.read = reader();\n`,
				"main.cjs": `const library = require("./library.cjs");\n${print("library.read(process.argv[2])")}`,
				"main.js": `import "./main.cjs";\n`,
			},
		},
		{
			form: "a member of `Symbol`",
			named: { "main.js": print("typeof globalThis[Symbol.iterator]") },
			prints: "undefined",
			unknown: {
				"main.js": `Symbol.service = process.argv[2];\n${print("typeof globalThis[Symbol.service]")}`,
			},
		},
		{
			form: "`Object.assign`",
			named: {
				"main.js": `Object.assign(globalThis, { answer: 42 });\n${print("globalThis.answer")}`,
			},
			prints: "42",
			unknown: {
				"main.js": `const g = Object.assign(globalThis, { answer: 42 });\n${print("typeof g[process.argv[2]]")}`,
			},
		},
		{
			form: "`Object.defineProperty`",
			named: {
				"main.js": `Object.defineProperty(globalThis, "answer", { value: 42 });\n${print("globalThis.answer")}`,
			},
			prints: "42",
			unknown: {
				"main.js": `Object.defineProperty(globalThis, "find", { value(name) { return this[name]; } });\n${print("typeof globalThis.find(process.argv[2])")}`,
			},
		},
		{
			form: "an accessor",
			named: {
				"main.js": `Object.defineProperty(globalThis, "answer", { get() { return 42; } });\n${print("globalThis.answer")}`,
			},
			prints: "42",
			unknown: {
				"main.js": `const descriptor = { configurable: true };
descriptor.get = function () { return this[process.argv[2]]; };
Object.defineProperty(globalThis, "pick", descriptor);
${print("typeof globalThis.pick")}`,
			},
		},
		{
			form: "another prototype",
			named: {
				"main.js": `globalThis.answer = { __proto__: { value: 42 } };\n${print("globalThis.answer.value")}`,
			},
			prints: "42",
			unknown: {
				"main.js": `globalThis.__proto__ = { get pick() { return this[process.argv[2]]; } };\n${print("typeof globalThis.pick")}`,
			},
		},
		{
			form: "a built-in that another module names",
			named: {
				"define.js": "export const define = Object.defineProperty;\n",
				"main.js": `import { define } from "./define.js";\ndefine(globalThis, "answer", { value: 42 });\n${print("globalThis.answer")}`,
			},
			prints: "42",
			unknown: {
				"define.js": "export const define = Object.defineProperty;\n",
				"main.js": `import { define } from "./define.js";\nconst g = define(globalThis, "answer", { value: 42 });\n${print("typeof g[process.argv[2]]")}`,
			},
		},
		{
			form: "the receiver of a method",
			named: {
				"main.js": `globalThis.pick = (key) => key;\n${print("globalThis.pick(process.argv.length)")}`,
			},
			prints: "2",
			unknown: {
				"main.js": `globalThis.pick = function (key) {\n\treturn this[key];\n};\n${print("typeof globalThis.pick(process.argv[2])")}`,
			},
		},
		{
			form: "a variable that several closures capture",
			named: {
				"main.js": `const make = (g) => [() => g.answer, () => typeof g.atob];\nconst [first, second] = make(globalThis);\n${print("first(), second()")}`,
			},
			prints: "undefined function",
			unknown: {
				"main.js": `const make = (g) => [() => g.answer, () => typeof g[process.argv[2]]];\nconst [first, second] = make(globalThis);\nfirst();\n${print("second()")}`,
			},
		},
		{
			form: "`this` of a sloppy function",
			named: {
				"root.cjs":
					"module.exports = (function () {\n\treturn typeof this.atob;\n})();\n",
				"main.js": `import found from "./root.cjs";\n${print("found")}`,
			},
			prints: "function",
			unknown: {
				"root.cjs":
					"module.exports = (function (key) {\n\treturn typeof this[key];\n}).call(globalThis, process.argv[2]);\n",
				"main.js": `import found from "./root.cjs";\n${print("found")}`,
			},
		},
	];

	test.each(forms)("$form links the names it spells", ({ named, prints }) => {
		const target = sourceProject(named);
		expect(link(target)).not.toContain(UNNAMED_ROW);
		expect(run(target)).toBe(prints);
	});

	test.each(forms)("$form finds every global by a name of run time", ({ unknown }) => {
		const target = sourceProject(unknown);
		link(target);
		expect(run(target, UNNAMED)).toBe("function");
	});

	test.each([
		["stored in an object", `const box = { root: globalThis };\nconst { root } = box;`],
		["stored in an array", "const [root] = [globalThis];"],
		[
			"passed to code nobody knows",
			"const root = await new Promise((settle) => settle(globalThis));",
		],
	])("the global object keeps every global once it is %s", (_, source) => {
		const target = sourceProject({
			"main.js": `${source}\n${print("typeof root[process.argv[2]]")}`,
		});
		link(target);
		expect(run(target, UNNAMED)).toBe("function");
	});

	const found = (expression: string) => print(`typeof ${expression}`);
	const NAME = "process.argv[2]";
	const required = (library: string, main: string): Files => ({
		"library.cjs": library,
		"user.cjs": `const library = require("./library.cjs");\n${main}`,
		"main.js": `import "./user.cjs";\n`,
	});
	test.each<[string, Files]>([
		[
			"a module that a created loader finds by a computed name",
			loading(
				`const load = createRequire(import.meta.url);\nload("./reader.js");\n${print(`load(["./reader.js"].pop()).read(${NAME})`)}`,
			),
		],
		[
			"`this` of a method that the program keeps under a global name",
			{
				"main.js": `globalThis.tools = { pick(key) { return this[key]; } };\n${found(`tools.pick.call(globalThis, ${NAME})`)}`,
			},
		],
		[
			"`this` of a function that the program added to a built-in",
			{
				"main.js": `Reflect.pick = function (key) { return this[key]; };\n${found(`Reflect.pick.call(globalThis, ${NAME})`)}`,
			},
		],
		[
			"a method that the program copied from another global",
			{
				"main.js": `globalThis.first = function (key) { return this[key]; };\nglobalThis.second = first;\n${found(`globalThis.second(${NAME})`)}`,
			},
		],
		[
			"its own method under an inherited name",
			{
				"main.js": `globalThis.hasOwnProperty = function () { return this[${NAME}]; };\n${found(`globalThis.hasOwnProperty("x")`)}`,
			},
		],
		[
			"its own method `call`",
			{
				"main.js": `globalThis.call = function () { return this[${NAME}]; };\n${found("globalThis.call()")}`,
			},
		],
		[
			"a static method `call` of a class",
			{
				"main.js": `class Reader { static call(root, key) { return root[key]; } }\n${found(`Reader.call(globalThis, ${NAME})`)}`,
			},
		],
		[
			"a method `call` of an object of another module",
			{
				"hook.js": "export const hook = { call(root, key) { return root[key]; } };\n",
				"main.js": `import { hook } from "./hook.js";\n${found(`hook.call(globalThis, ${NAME})`)}`,
			},
		],
		[
			"a method `call` that another declaration gives a function",
			{
				"hook.js": "export function hook() {}\nhook.call = (root, key) => root[key];\n",
				"main.js": `import { hook } from "./hook.js";\n${found(`hook.call(globalThis, ${NAME})`)}`,
			},
		],
		[
			"a method `call` that a function of another module gets",
			{
				"hook.js": "export const hook = () => {};\n",
				"main.js": `import { hook } from "./hook.js";\nhook.call = (root, key) => root[key];\n${found(`hook.call(globalThis, ${NAME})`)}`,
			},
		],
		[
			"a method `call` that a returned function gets",
			{
				"main.js": `function make() { return () => {}; }\nconst hook = make();\nhook.call = (root, key) => root[key];\n${found(`hook.call(globalThis, ${NAME})`)}`,
			},
		],
		[
			"a class that tests its instances",
			{
				"main.js": `let result;\nclass Test { static [Symbol.hasInstance](root) { result = root[${NAME}]; } }\nglobalThis instanceof Test;\n${found("result")}`,
			},
		],
		[
			"a class of another module that tests its instances",
			{
				"test.js": `export let result;\nexport class Test { static [Symbol.hasInstance](root) { result = root[${NAME}]; } }\n`,
				"main.js": `import { result, Test } from "./test.js";\nglobalThis instanceof Test;\n${found("result")}`,
			},
		],
		[
			"a function that is given a test for its instances",
			{
				"main.js": `let result;\nfunction Shape() {}\nObject.defineProperty(Shape, Symbol.hasInstance, { value: (root) => { result = root[${NAME}]; } });\nglobalThis instanceof Shape;\n${found("result")}`,
			},
		],
		[
			"a function of another module that is given a test for its instances",
			{
				"shape.js": `export let result;\nexport function Shape() {}\nReflect.defineProperty(Shape, Symbol.hasInstance, { value(root) { result = root[${NAME}]; } });\n`,
				"main.js": `import { result, Shape } from "./shape.js";\nglobalThis instanceof Shape;\n${found("result")}`,
			},
		],
		[
			"a method `call` that a local function gets",
			{
				"main.js": `function read(name) {\n\tconst hook = () => {};\n\thook.call = (root, key) => root[key];\n\treturn hook.call(globalThis, name);\n}\n${found(`read(${NAME})`)}`,
			},
		],
		[
			"a prototype given by a constant key",
			{
				"key.js": `export const KEY = "__proto__";\n`,
				"main.js": `import { KEY } from "./key.js";\nglobalThis[KEY] = { pick(key) { return this[key]; } };\n${found(`globalThis.pick(${NAME})`)}`,
			},
		],
		[
			"`valueOf` by a constant key",
			{
				"key.js": `export const KEY = "valueOf";\n`,
				"main.js": `import { KEY } from "./key.js";\n${found(`globalThis[KEY]()[${NAME}]`)}`,
			},
		],
		[
			"`valueOf` that is called later",
			{
				"main.js": `const { valueOf } = globalThis;\n${found(`valueOf.call(globalThis)[${NAME}]`)}`,
			},
		],
		[
			"a key from an array that a callback changes",
			{
				"main.js": `const keys = ["atob", "btoa"];\nlet result;\nkeys.forEach((key, index, all) => {\n\tall[1] = ${NAME};\n\tresult = globalThis[key];\n});\n${found("result")}`,
			},
		],
		[
			"an accessor that a descriptor gets later",
			{
				"define.js": "export const define = Object.defineProperty;\n",
				"main.js": `import { define } from "./define.js";\nconst descriptor = { configurable: true };\ndescriptor.get = function () { return this[${NAME}]; };\ndefine(globalThis, "pick", descriptor);\n${found("globalThis.pick")}`,
			},
		],
		[
			"a method that an accessor gives",
			{
				"main.js": `Object.defineProperty(globalThis, "pick", {\n\tget: () => function (key) { return this[key]; },\n});\n${found(`globalThis.pick(${NAME})`)}`,
			},
		],
		[
			"a method of a CommonJS module that reads its exports",
			required(
				"exports.root = globalThis;\nexports.get = function () { return this.root; };\n",
				found(`library.get()[${NAME}]`),
			),
		],
		[
			"a method of a namespace that reads its exports",
			{
				"library.js":
					"export const root = globalThis;\nexport function get() { return this.root; }\n",
				"main.js": `import * as library from "./library.js";\n${found(`library.get()[${NAME}]`)}`,
			},
		],
		[
			"an exported key that a method changes",
			required(
				`exports.KEY = "atob";\nexports.set = function (key) { this.KEY = key; };\n`,
				`library.set(${NAME});\n${found("globalThis[library.KEY]")}`,
			),
		],
		[
			"an exported key that an accessor gives",
			required(
				`Object.defineProperty(exports, "KEY", { get: () => ${NAME} });\n`,
				found("globalThis[library.KEY]"),
			),
		],
		[
			"an exported key that another module changes through `this`",
			{
				...required(
					`exports.KEY = "atob";\nrequire("./set.cjs").set.call(exports);\n`,
					found("globalThis[library.KEY]"),
				),
				"set.cjs": `exports.set = function () { this.KEY = ${NAME}; };\n`,
			},
		],
		[
			"`arguments` of a sloppy function that replaces its parameter",
			{
				"main.cjs": `function read(root) {\n\troot = globalThis;\n\treturn arguments[0][${NAME}];\n}\n${found("read(1)")}`,
				"main.js": `import "./main.cjs";\n`,
			},
		],
		[
			"`arguments` that a sloppy function passes on",
			{
				"main.cjs": `function inner(root, key) {\n\treturn root[key];\n}\nfunction read(root, key) {\n\troot = root || globalThis;\n\treturn inner.apply(this, arguments);\n}\n${found(`read(null, ${NAME})`)}`,
				"main.js": `import "./main.cjs";\n`,
			},
		],
	])("the global object keeps every global for %s", (_, files) => {
		const target = sourceProject(files);
		link(target);
		expect(run(target, UNNAMED)).toBe("function");
	});

	const lines = (count: number, line: (index: number) => string) =>
		Array.from({ length: count }, (_, index) => `${line(index)}\n`).join("");
	const FUNCTIONS = 1_000;
	test.each<[string, Files]>([
		[
			"results that pass through",
			{
				"main.js": `export function f0() { return globalThis; }\n${lines(FUNCTIONS, (index) => `export function f${index + 1}() { return f${index}(); }`)}${found(`f${FUNCTIONS}()[${NAME}]`)}`,
			},
		],
		[
			"returned functions of",
			{
				"main.js": `import "./chain.cjs";\n`,
				"chain.cjs": `function f0() { return () => globalThis; }\n${lines(FUNCTIONS, (index) => `function f${index + 1}() { return f${index}; }`)}let last = f${FUNCTIONS};\nwhile (last !== globalThis) last = last();\n${found(`last[${NAME}]`)}`,
			},
		],
		[
			"callbacks that pass through",
			{
				"main.js": `${lines(FUNCTIONS, (index) => `export function f${index}(next) { next(f${index + 1}); return next; }`)}export function f${FUNCTIONS}(root) { if (root === globalThis) ${found(`root[${NAME}]`)} }\nexport const hook = f${FUNCTIONS};\nf0(() => {});\nhook.call(undefined, globalThis);\n`,
			},
		],
	])("the global object keeps every global for %s a thousand functions", (_, files) => {
		const target = sourceProject(files);
		link(target);
		expect(run(target, UNNAMED)).toBe("function");
	});

	// Comparing every export with every other takes minutes for this many.
	test("a namespace of thousands of functions builds in seconds", () => {
		const count = 4_000;
		const target = sourceProject({
			"library.js": lines(count, (index) => `export function f${index}(x) { return x; }`),
			"main.js": `import * as library from "./library.js";\nlet found = 0;\n${lines(count, (index) => `found += library.f${index}.call(globalThis, 1);`)}${print("found")}`,
		});
		expect(link(target)).not.toContain(UNNAMED_ROW);
		expect(run(target)).toBe(String(count));
	}, 60_000);

	test("a key that a CommonJS module exports links the global it names", () => {
		const target = sourceProject(
			required(`exports.KEY = "atob";\n`, found("globalThis[library.KEY]")),
		);
		expect(link(target)).not.toContain(UNNAMED_ROW);
		expect(run(target)).toBe("function");
	});

	test.each<[string, Files]>([
		[
			"a key of another module",
			{
				"key.js": `export const KEY = "Intl";\n`,
				"main.js": `import { KEY } from "./key.js";\n${found(`globalThis[KEY][${NAME}]`)}`,
			},
		],
		[
			"`this` of a global function",
			{
				"main.js": `globalThis.pick = function (key) { return this[key]; };\n${found(`pick.call(Intl, ${NAME})`)}`,
			},
		],
	])("`Intl` keeps every service for %s", (_, files) => {
		const target = sourceProject(files);
		link(target);
		expect(run(target, "Segmenter")).toBe("function");
	});

	test.each([
		["destructuring", "const { NumberFormat } = Intl;"],
		["an alias", "const intl = Intl;\nconst NumberFormat = intl.NumberFormat;"],
		["the global object", "const { NumberFormat } = globalThis.Intl;"],
	])("%s of `Intl` links the services it names", (_, source) => {
		const target = sourceProject({
			"main.js": `${source}\n${print(`new NumberFormat("en-GB").format(1234)`)}`,
		});
		expect(link(target).filter((row) => row.startsWith("intl_"))).toEqual([
			"intl_number_format",
		]);
		expect(run(target)).toBe("1,234");
	});

	test("a service of `Intl` by a name of run time is there", () => {
		const target = sourceProject({
			"main.js": `const intl = Intl;\n${print("typeof intl[process.argv[2]]")}`,
		});
		link(target);
		expect(run(target, "Segmenter")).toBe("function");
	});

	const locale = (receiver: string, prelude = "") => ({
		"main.js": `${prelude}${print(`${receiver}[process.argv[2]](...process.argv.slice(3))`)}`,
	});
	test.each([
		["a number", locale("(1234)"), ["toLocaleString", "en-GB"], "1,234"],
		["a BigInt", locale("(1234n)"), ["toLocaleString", "en-GB"], "1,234"],
		["a string", locale(`"a"`), ["localeCompare", "B"], "-1"],
		["a Date", locale("new Date(0)"), ["toLocaleDateString", "en-GB"], "01/01/1970"],
		[
			"a Temporal.PlainDate",
			locale(`Temporal.PlainDate.from("2028-02-29")`),
			["toLocaleString", "en-GB"],
			"29/02/2028",
		],
		[
			"a Temporal.Duration",
			locale(`Temporal.Duration.from("PT1H2M")`),
			["toLocaleString", "en-GB"],
			"1 hr, 2 mins",
		],
		[
			"an array",
			locale("[1234, new Date(0)]"),
			["toLocaleString", "en-GB"],
			"1,234,01/01/1970, 00:00:00",
		],
		[
			"a number through `Reflect.apply`",
			{
				"main.js": `const format = (value, key) => Reflect.apply(value[key], value, ["en-GB"]);\n${print("format(1234, process.argv[2])")}`,
			},
			["toLocaleString"],
			"1,234",
		],
		[
			"a number through `call` with a list of arguments",
			{
				"main.js": `const format = (value, key, ...rest) => {\n\tconst method = value[key];\n\treturn method.call(value, ...rest);\n};\n${print(`format(1234, process.argv[2], "en-GB")`)}`,
			},
			["toLocaleString"],
			"1,234",
		],
		[
			"a binding of another module",
			{
				"value.js": "export const value = [1234][0];\n",
				...locale("value", `import { value } from "./value.js";\n`),
			},
			["toLocaleString", "en-GB"],
			"1,234",
		],
	] as const)(
		"a computed method of %s finds its Intl service",
		(_, files, args, text) => {
			const target = sourceProject(files);
			link(target);
			expect(run(target, ...args)).toBe(text);
		},
	);

	test.each([
		["the text of its name", { "main.js": print(`"toLocaleString"`) }, "toLocaleString"],
		[
			"a key that spells another method",
			{
				"key.js": `export const KEY = "toFixed";\n`,
				"main.js": `import { KEY } from "./key.js";\n${print("(1234)[KEY]()")}`,
			},
			"1234",
		],
		[
			"a computed member that is called without its receiver",
			{
				"main.js": `const found = globalThis.table?.[process.argv.length] ?? (() => 1);\n${print("found()")}`,
			},
			"1",
		],
	] as const)("%s links no Intl service", (_, files, text) => {
		const target = sourceProject(files);
		expect(link(target).filter((row) => row.startsWith("intl"))).toEqual([]);
		expect(run(target)).toBe(text);
	});

	test("computed Math methods link no Intl service", () => {
		const target = sourceProject({
			"main.js": print('Math[["max", "min"][Number(process.argv[2])]](1, 2)'),
		});
		expect(link(target).filter((row) => row.startsWith("intl"))).toEqual([]);
		expect(run(target, "0")).toBe("2");
		expect(run(target, "1")).toBe("1");
	});

	test("a locale method that arrives without its service throws, naming it", () => {
		const target = sourceProject({
			"main.js": `const methods = Object.getOwnPropertyNames(Number.prototype).map((name) => Number.prototype[name]);
const find = (name) => methods.find((method) => method.name === name);
try {
	console.log(Reflect.apply(find(process.argv[2]), 1234, ["en-GB"]));
} catch (error) {
	console.log(error.name, error.message.includes("Intl.NumberFormat"));
}
`,
		});
		link(target);
		expect(run(target, "toLocaleString")).toBe("TypeError true");
	});

	test.each<[string, Files]>([
		[
			"a property of an object",
			{
				"main.js": `import http from "node:http";
const handlers = {};
handlers.upgrade = (request, socket) => socket.end("HTTP/1.1 101 Switching Protocols\\r\\n\\r\\n");
const server = http.createServer();
for (const name of Object.keys(handlers)) server.on(name, handlers[name]);
`,
			},
		],
		[
			"an export",
			{
				"handlers.js": `export const upgrade = (request, socket) => socket.end("HTTP/1.1 101 Switching Protocols\\r\\n\\r\\n");\n`,
				"main.js": `import http from "node:http";
import * as handlers from "./handlers.js";
const server = http.createServer();
for (const [name, handler] of Object.entries(handlers)) server.on(name, handler);
`,
			},
		],
	])("a listener for an upgrade gets its connection when %s names it", (_, files) => {
		const target = sourceProject({
			...files,
			"main.js": `${files["main.js"]}
import net from "node:net";
server.listen(0, "127.0.0.1", () => {
	const client = net.connect(server.address().port, "127.0.0.1");
	client.on("data", (data) => console.log(String(data).split("\\r\\n")[0]));
	client.on("close", () => server.close());
	client.write("GET / HTTP/1.1\\r\\nHost: x\\r\\nConnection: Upgrade\\r\\nUpgrade: echo\\r\\n\\r\\n");
});
`,
		});
		link(target);
		expect(run(target)).toBe("HTTP/1.1 101 Switching Protocols");
	});

	/** Builds `files`, saves `edit` and builds again on the same store. */
	function rebuild(files: Files, edit: Files): Project {
		const target = sourceProject(files);
		link(target, "the first build");
		save(target, edit);
		link(target, "the build after the edit");
		return target;
	}

	test("a method that starts to read its receiver links what it can find", () => {
		const pick = (body: string) =>
			`globalThis.pick = function (key) {\n\treturn ${body};\n};\n`;
		const target = rebuild(
			{
				"pick.js": pick("key"),
				"main.js": `import "./pick.js";\n${print("typeof globalThis.pick(process.argv[2])")}`,
			},
			{ "pick.js": pick("this[key]") },
		);
		expect(run(target, "Intl")).toBe("object");
		expectControlBytes(target, pack);
	});

	test.each([
		[
			"a function that starts to hand its argument out",
			{
				"lib.js": "export function use(root) {\n\treturn typeof root.atob;\n}\n",
				"main.js": `import { use } from "./lib.js";\n${print("use(globalThis)")}`,
			},
			{
				"lib.js":
					"export function use(root) {\n\treturn typeof root[process.argv[2]];\n}\n",
			},
		],
		[
			"a constant that stops to be one",
			{
				"key.js": `export const KEY = "atob";\n`,
				"main.js": `import { KEY } from "./key.js";\n${print("typeof globalThis[KEY]")}`,
			},
			{ "key.js": "export const KEY = process.argv[2];\n" },
		],
		[
			"a caller that starts to compute the name",
			{
				"lib.js": "export const read = (key) => typeof globalThis[key];\n",
				"main.js": `import { read } from "./lib.js";\n${print(`read("atob")`)}`,
			},
			{
				"main.js": `import { read } from "./lib.js";\n${print("read(process.argv[2])")}`,
			},
		],
	])("%s links every global on a warm build", (_, files, edit) => {
		const target = rebuild(files, edit);
		expect(run(target, UNNAMED)).toBe("function");
		expectControlBytes(target, pack);
	});

	test("the last use of a service takes its code along on a warm build", () => {
		const target = sourceProject({
			"price.js": `export const price = (value) => value.toLocaleString("en-GB");\n`,
			"main.js": `import { price } from "./price.js";\n${print("price(1234)")}`,
		});
		expect(link(target, "the first build")).toContain("intl_number_format");
		save(target, { "price.js": "export const price = (value) => String(value);\n" });
		expect(link(target, "the build after the edit")).not.toContain("intl_number_format");
		expect(run(target)).toBe("1234");
		expectControlBytes(target, pack);
	});

	test("the last computed locale call takes its data along on a warm build", () => {
		const target = sourceProject({
			"price.js": 'export const price = (key) => (1234)[key]("en-GB");\n',
			"main.js": `import { price } from "./price.js";\n${print("price(process.argv[2])")}`,
		});
		const { groups } = JSON.parse(
			readFileSync(path.join(path.dirname(pack), INTL_DATA_INDEX), "utf8"),
		) as IntlDataIndex;
		const holdsData = () => {
			const executable = readFileSync(target.output);
			return Object.entries(groups).some(([group, { files }]) =>
				Object.keys(files).some(
					(name) =>
						/^(?:und|en)$/.test(name) &&
						executable.includes(
							readFileSync(path.join(path.dirname(pack), intlDataFile(group, name))),
						),
				),
			);
		};
		link(target, "the first build");
		expect(run(target, "toLocaleString")).toBe("1,234");
		expect(holdsData()).toBe(true);
		save(target, { "price.js": "export const price = (key) => key;\n" });
		link(target, "the build after the edit");
		expect(run(target, "toLocaleString")).toBe("toLocaleString");
		expect(holdsData()).toBe(false);
		expectControlBytes(target, pack);
	});

	test("a namespace that a module behind a star starts to export is found on a warm build", () => {
		const extra =
			'import * as nested from "./extra.js";\nexport const held = globalThis;\n';
		const target = sourceProject({
			"extra.js": extra,
			"barrel.js": 'export * from "./extra.js";\n',
			"main.js": `import * as ns from "./barrel.js";\n${print("typeof ns.extra?.held[process.argv[2]]")}`,
		});
		expect(link(target, "the first build")).not.toContain(UNNAMED_ROW);
		expect(run(target, UNNAMED)).toBe("undefined");
		save(target, { "extra.js": `${extra}export { nested as extra };\n` });
		expect(link(target, "the build after the edit")).toContain(UNNAMED_ROW);
		expect(run(target, UNNAMED)).toBe("function");
		expectControlBytes(target, pack);
	});

	test("`this` of a sloppy function that is called without a receiver finds a global that the program names", () => {
		const target = sourceProject({
			"read.cjs":
				"function read(key) {\n\treturn typeof this[key];\n}\nexports.found = read(process.argv[2]);\n",
			"main.js": `import { found } from "./read.cjs";\n${print(`found, new ${UNNAMED}().locked`)}`,
		});
		link(target);
		expect(run(target, UNNAMED)).toBe("function false");
	});

	test.each([
		["a module that the answer doesn't rest on", "other.js"],
		["another function of a module that it rests on", "root.js"],
	])("an edit of %s keeps it without a search", (_, edited) => {
		const label = (text: string) => `function label() {\n\treturn "${text}";\n}\n`;
		const source = (text: string): Files => ({
			"root.js": `export const root = globalThis;\nconsole.log(label());\n${label(text)}`,
			"other.js": `console.log(label());\n${label(text)}`,
		});
		const target = sourceProject({
			...source("one"),
			"main.js": `import { root } from "./root.js";\nimport "./other.js";\n${print("typeof root.atob")}`,
		});
		link(target);
		save(target, { [edited]: source("two")[edited]! });
		const { counters } = requireBuild("the edit", build(target, pack));
		expect(counters.reachVisits ?? 0).toBe(0);
		expect(run(target).split("\n").sort()).toEqual(["function", "one", "two"]);
	});

	test("the trace names the function, position and use that links everything", () => {
		const target = sourceProject({
			"main.js": `function leak() {\n\treturn Object.keys(globalThis);\n}\n${print("leak().length > 0")}`,
		});
		const { details } = requireBuild(
			"build",
			build(target, pack, ["--trace-installers"]),
		);
		const causes = details.installerCauses as Readonly<Record<string, string>>;
		const cause = causes[UNNAMED_ROW];
		expect(cause).toMatch(/\bmain\.js:2:\d+\b/);
		expect(cause).toMatch(/\bleak\b/);
		expect(cause).toContain("globalThis");
		expect(cause).toContain("computed name");
	});

	test("a program built to trap them stops at a global that its link left out", () => {
		const target = sourceProject({
			"root.cjs":
				"function read(key) {\n\treturn typeof this[key];\n}\nmodule.exports = read;\n",
			"main.js": `import read from "./root.cjs";\n${print("read(process.argv[2])")}`,
		});
		process.env.MALIGATOR_TRAP_LEFT_OUT = "1";
		try {
			link(target);
		} finally {
			delete process.env.MALIGATOR_TRAP_LEFT_OUT;
		}
		expect(run(target, "Array")).toBe("function");
		const { signal, stderr } = spawnSync(target.output, [UNNAMED], { encoding: "utf8" });
		expect(signal).toBe("SIGABRT");
		expect(stderr).toContain(`\`${UNNAMED}\`, which its link left out`);
	});
});

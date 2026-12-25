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
		[
			"a receiver without locale methods",
			{
				"main.js": `Math[["max", "min"][process.argv.length - 2]](1, 2);\n${print("1")}`,
			},
			"1",
		],
	] as const)("%s links no Intl service", (_, files, text) => {
		const target = sourceProject(files);
		expect(link(target).filter((row) => row.startsWith("intl"))).toEqual([]);
		expect(run(target)).toBe(text);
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
		expect(causes[UNNAMED_ROW]).toMatch(/^main\.js:2:\d+ leak: .*Object\.keys/);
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

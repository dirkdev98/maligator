import { describe, expect, test } from "vitest";
import {
	differenceOf,
	exclusionOf,
	isUndecided,
} from "../../scripts/frontend-differential.ts";
import type { ImportRecord } from "../../src/compiler/analyzed-module.ts";
import { parseModuleGoal } from "../../src/compiler/frontend/module-goal.ts";
import { lowerCandidateModule } from "../../src/compiler/frontend/module.ts";
import { NameTable } from "../../src/compiler/frontend/names.ts";
import { parseProgram } from "../../src/compiler/frontend/parser.ts";
import { Rejection } from "../../src/compiler/frontend/rejection.ts";
import type { FamilyIr } from "../../src/compiler/ir.ts";
import { cellKinds, Op } from "../../src/compiler/ir.ts";
import { sourceNodeModuleIds } from "../../src/compiler/node-host.ts";
import { RUNTIME } from "../../src/compiler/runtime-operations.ts";
import { analyzeLoweredModule } from "../../src/compiler/source.ts";
import type { AnalyzeOptions } from "../../src/compiler/source.ts";
import { Type } from "../../src/compiler/value-types.ts";
import {
	analyzeOptions,
	evaluated,
	loweredByCandidate,
	SLOPPY,
} from "./frontend-testing.ts";
import type { Goal } from "./frontend-testing.ts";

// Programs that `scripts/frontend-differential.ts` found, reduced to what was wrong in them.

const FILES = {
	module: "crate.mjs",
	commonjs: "crate.cjs",
	sloppy: "crate.js",
	strict: "crate.js",
};

function candidate(goal: Goal, source: string, options: AnalyzeOptions = {}) {
	return lowerCandidateModule(FILES[goal], "dependency", source, {
		...analyzeOptions(goal),
		...options,
	});
}

function familiesOf(goal: Goal, source: string, options?: AnalyzeOptions) {
	const { declarations } = candidate(goal, source, options);
	return new Map(
		declarations.flatMap(({ families }) =>
			Array.from(families, ([name, { ir }]) => [name, ir] as const),
		),
	);
}

/** The files and host modules that a module asks for, without the places where it does. */
function requests(goal: Goal, source: string, options?: AnalyzeOptions): Array<string> {
	const { imports } = candidate(goal, source, options).inputs;
	return imports.map((record) => {
		const { specifier = "" }: Partial<ImportRecord> = record;
		return record.require ?? specifier;
	});
}

function outlineOf(goal: Goal, source: string) {
	return analyzeLoweredModule(candidate(goal, source)).outline;
}

/** The operands of each call of the runtime operation `name`. */
function runtimeCalls(ir: FamilyIr, name: string): Array<ReadonlyArray<number>> {
	return Array.from(ir.op, (op, index) => ({ op, index })).flatMap(({ op, index }) =>
		op === Op.Runtime && RUNTIME[ir.a[index]!]!.name === name
			? [Array.from(ir.operands.subarray(ir.b[index], ir.b[index]! + ir.c[index]!))]
			: [],
	);
}

/** The variables that a function reads from a cell, so with what they are given later. */
function cellsRead(ir: FamilyIr): Array<string> {
	return runtimeCalls(ir, "readContext").map(([, , name]) => ir.names[ir.a[name!]!]!);
}

test.each<[string, string, ReadonlyArray<unknown>, unknown]>([
	[
		"a parameter after a class in a default",
		"function f(first = class Crate {}, second) { return second; }",
		[1, 5],
		5,
	],
	[
		"a loop in one whose variable a closure keeps",
		"function f() { let read; for (let count = 0; count < 1;) while (count < 2) { ++count; read = () => count; } return read(); }",
		[],
		2,
	],
])("%s gives what the source says", (_, source, values, expected) => {
	expect(evaluated(loweredByCandidate(source, SLOPPY)[0]!, values)).toEqual(expected);
});

test.each<[string, string, string, string]>([
	[
		"in a list ahead of its declaration",
		"const size = 1; let reads = [() => count]; let count = 1; use(size, reads);",
		"<module>/<arrow 1>",
		"count",
	],
	[
		"of a variable that is assigned again after its use",
		"var read = () => count; var count = 1; use(read); read = 2;",
		"<module>/read",
		"count",
	],
	[
		"in a loop over what the head assigns to its variable",
		"function each(use) { for (var count of (count = [1, 2])) use(() => count); }",
		"each/<arrow 1>",
		"count",
	],
	[
		"in the update of a loop that a class in its test assigns to",
		"function each(use) { for (let count = 0; class { static { count = 1; } }; use(() => count)); }",
		"each/<arrow 1>",
		"count",
	],
])("a function %s sees what its variable gets later", (_, source, family, name) => {
	expect(cellsRead(familiesOf("module", source).get(family)!)).toEqual([name]);
});

test.each([
	[
		"in a loop over what assigns its variable",
		"function each(size, use) { for (entry of [size = 2]) use(() => size); }",
		"each/<arrow 1>",
	],
	[
		"in what a loop goes over that assigns to the class around it",
		"class Crate { static { for (Crate of [() => Crate]); } }",
		"<module>/<arrow 1>",
	],
])("a function %s has the value itself", (_, source, family) => {
	expect(cellsRead(familiesOf("sloppy", source).get(family)!)).toEqual([]);
});

test("a `var` with a function that reads it needs no cell where `eval` is only a word", () => {
	const source = "var read = () => read; 'eval';";
	const ir = familiesOf("commonjs", source, { evalPolicy: true }).get("<commonjs>")!;
	expect(runtimeCalls(ir, "newContext")).toEqual([]);
});

test("a function that is no part of the module's body gives no variable of that a cell", () => {
	const source = "const read = () => size; use(); const size = 1; use(() => size);";
	const ir = familiesOf("module", source).get("<module>")!;
	expect(runtimeCalls(ir, "newContext")).toEqual([]);
});

test("a pattern in a spread argument keeps what it assigns", () => {
	const source =
		"function f(add, parts) { let last; add(1, ...[last] = parts); return last; }";
	const ir = familiesOf("sloppy", source).get("f")!;
	const returned = ir.a[ir.op.lastIndexOf(Op.Return)]!;
	expect(ir.op[returned]).not.toBe(Op.Undefined);
});

test("a function that a `var` in a `with` starts with looks in the object first", () => {
	const families = familiesOf("sloppy", "with (crate) var read = () => read");
	expect(families.get("<module>/read")!.bindings).toEqual(["<with object>"]);
});

test("an empty pattern among constants still needs an object", () => {
	const source = "const size = 1, {} = null, total = 2; export { size, total };";
	const ir = familiesOf("module", source).get("<module>")!;
	const [[value]] = runtimeCalls(ir, "requireDestructurable") as [[number]];
	expect(ir.op[value]).toBe(Op.Null);
});

test("a direct `eval` sees the last of two parameters with one name", () => {
	const source = 'function f(size, size) { return eval("size"); }';
	const ir = familiesOf("sloppy", source, { evalPolicy: true }).get("f")!;
	const kept = runtimeCalls(ir, "initializeContext").map(([, , value]) => value!);
	const parameters = kept.filter((value) => ir.op[value] === Op.Param);
	expect(parameters.map((value) => ir.a[value])).toContain(1);
});

test("an optional call of `module.require` in a `with` gets the object that has `require`", () => {
	const source = 'with (crate) module.require?.("./x.js");';
	const ir = familiesOf("commonjs", source).get("<commonjs>")!;
	expect([...ir.op]).toContain(Op.CallMethod);
	expect([...ir.op]).not.toContain(Op.CallValue);
});

test.each([
	["a function that captures", "() => size"],
	["what a pattern takes apart", "[size] = pick"],
])("a loop over `Object.entries` of %s needs no array of them", (_, argument) => {
	const source = `function f(size, pick) { for (const row of Object.entries(${argument})) use(row); }`;
	const ir = familiesOf("sloppy", source).get("f")!;
	expect(runtimeCalls(ir, "entriesIterator")).toHaveLength(1);
	expect(ir.names).not.toContain("entries");
});

test("a script loads nothing for a function that a later one replaces", () => {
	const source = 'function load() { import("./x.js"); } function load() {}';
	expect(requests("sloppy", source)).toEqual([]);
});

test.each([
	"size < least >= isLarge",
	"size < least >> (isLarge)",
	"[size][0] < least >= (isLarge)",
])("`%s` has no type arguments", (expression) => {
	const source = `export function f(size, least, isLarge) { return ${expression}; }`;
	const opsIn = (file: string) => {
		const { declarations } = lowerCandidateModule(file, "dependency", source, {});
		return [...declarations[0]!.families.get("f")!.ir.op];
	};
	expect(opsIn("crate.ts")).toEqual(opsIn("crate.js"));
});

test("a list of constants that is frozen runs no code ahead of an object", () => {
	const source =
		"export function read() { return crate; } var sizes = Object.freeze([1]); export const crate = { size: 1 };";
	expect(outlineOf("module", source).objects).toMatchObject([
		{ name: "crate", early: true },
	]);
});

describe("a call for an asset", () => {
	const withAsset = (code: string) =>
		`import { embedFile } from "maligator:assets"; ${code.replace("asset", 'embedFile("./a.txt")')}`;

	test.each([
		["is spread into the arguments of a call", "use(...asset);"],
		["is the resource of a `using`", "using crate = asset;"],
	])("%s", (_, code) => {
		const ir = familiesOf("module", withAsset(code)).get("<module>")!;
		expect([...ir.op]).toContain(Op.ConstantRead);
	});

	test("has its own place in what `new` constructs", () => {
		const source = withAsset("new (asset)();");
		const ir = familiesOf("module", source).get("<module>")!;
		const at = ir.position[ir.op.indexOf(Op.ConstantRead)];
		expect(at).toBe(source.indexOf("embedFile("));
	});

	test("is a constant in an object that a module exports", () => {
		const { objects } = outlineOf(
			"module",
			withAsset("export const crate = { file: asset };"),
		);
		expect(objects).toMatchObject([
			{ name: "crate", fields: [["file", { kind: "read" }]] },
		]);
	});
});

test.each([
	["", ["size"]],
	["crate = { size: 2 };", []],
	["function pack() { crate = { size: 2 }; } pack();", []],
	["var crate = { 0: 1, size: 2 };", []],
])("a `var` with a table is only known without another value: %s", (rest, known) => {
	const source = `export var crate = { 0: 0, size: 1 }; ${rest}`;
	const { exports, objects = [] } = outlineOf("module", source);
	expect(objects.flatMap(({ fields }) => fields.map(([name]) => name))).toEqual(known);
	const isObject = known.length > 0 ? { object: true } : {};
	expect(exports).toMatchObject([{ interface: { kind: "state", ...isObject } }]);
});

test.each([
	["(Math).max = size;", ["1:1 Math.max"]],
	['size = ++Math["max"];', ["1:8 Math.max"]],
	["(Object.is)++;", ["1:1 Object.is"]],
	['if (!globalThis.hasOwnProperty("Math")) Math = {};', []],
	["Object.is = Math.max = size;", ["1:1 Object.is", "1:13 Math.max"]],
])("names the write to a built-in in `%s`", (source, expected) => {
	const { lockedWrites = [] } = outlineOf("module", `${source} Math = 0;`);
	const written = lockedWrites.map(
		({ line, column, target }) => `${line}:${column} ${target}`,
	);
	expect(written).toEqual([...expected, `1:${source.length + 2} Math`]);
});

type Verdict = [goal: Goal, dialect: "javascript" | "typescript", source: string];

function verdict([goal, dialect, source]: Verdict) {
	const program = parseProgram(source, {
		goal: goal === "module" ? "module" : "script",
		strict: goal === "strict",
		commonJS: goal === "commonjs",
		dialect,
		names: new NameTable(0),
	});
	return program instanceof Rejection ? program.message : "accepted";
}

test.each<Verdict>([
	["sloppy", "javascript", "function of() {} class Crate extends of {}"],
	["sloppy", "javascript", "class of {}"],
	["sloppy", "javascript", "function* pack() { yield of; }"],
	["sloppy", "javascript", "[count = of / size] = list;"],
	["module", "javascript", "pack((isLess = async < size) => isLess);"],
	["module", "typescript", "const load = isOpen ? (size): number => size : null;"],
	[
		"module",
		"typescript",
		"class Crate { async open(): Promise<void>; async open() {} }",
	],
	["sloppy", "typescript", "(await) => {};"],
	["sloppy", "typescript", "let later: await;"],
	["sloppy", "typescript", "await!;"],
	["sloppy", "typescript", "if (size) !read();"],
	["sloppy", "typescript", "switch (size) { case (limit): }"],
	["sloppy", "typescript", "function pack([size]?: number[]) {}"],
	[
		"sloppy",
		"typescript",
		"function pack() { return (made = (): void => new.target) => made; }",
	],
])("accepts valid code: %s %s %s", (...given) => {
	expect(verdict(given)).toBe("accepted");
});

test.each<Verdict>([
	["module", "javascript", "export using crate = open();"],
	["commonjs", "javascript", "let exports = {};"],
	["commonjs", "javascript", "const size = 1, module = size;"],
	["module", "typescript", "function* pack(): void;"],
	["module", "typescript", "class Crate { get size() }"],
	["module", "typescript", "class Crate { constructor() with () }"],
	["module", "typescript", "class Crate<> {}"],
	["module", "typescript", "crate as any = size;"],
	["module", "typescript", "[crate as any = size] = list;"],
])("rejects what an engine or TypeScript doesn't take: %s %s %s", (...given) => {
	expect(verdict(given)).not.toBe("accepted");
});

test.each(["let exports = {};", "const size = 1, module = size;"])(
	"takes a file for a module as Node can't load it as CommonJS: %s",
	(source) => {
		const { format } = parseModuleGoal("crate.js", source, "detect", new NameTable(0));
		expect(format).toBe("module");
	},
);

// The control says something else of these, because it is wrong or more careful, until it goes.
test.each(["require", "module.require", 'module["require"]'])(
	"a pattern with %s for a default takes an array apart without an iterator",
	(loader) => {
		const source = `var [load = ${loader}] = depots;`;
		const ir = familiesOf("commonjs", source).get("<commonjs>")!;
		expect([...ir.op]).toContain(Op.Destructure);
		expect(runtimeCalls(ir, "getIterator")).toEqual([]);
	},
);

test("an arrow function that gives a chain of `in` starts where that does", () => {
	const source = "class Crate { #size; hasSize = () => (#size in crate) in crates; }";
	const entries = Array.from(familiesOf("module", source).values(), ({ entry }) => entry);
	expect(entries).toContain(source.indexOf("(#size in"));
	expect(entries).not.toContain(source.lastIndexOf("in crates"));
});

describe("where the frontends differ", () => {
	const LOADER = 'require("module").createRequire(__filename)';

	test.each<[string, Goal, string, ReadonlyArray<string>]>([
		[
			"a class whose name gets a loader",
			"commonjs",
			`class Load {} Load = ${LOADER}; Load("./parcel.cjs");`,
			["module", "./parcel.cjs"],
		],
		[
			"a `catch` whose parameter gets a loader",
			"commonjs",
			`try {} catch (load) { load = ${LOADER}; load("./parcel.cjs"); }`,
			["module", "./parcel.cjs"],
		],
		[
			"the head of a loop that only reads a loader",
			"commonjs",
			`var load = ${LOADER}; for (load; ;) break;`,
			["module"],
		],
		[
			"a `var` that declares `require` again",
			"commonjs",
			'{ var require; require("./parcel.cjs"); }',
			["./parcel.cjs"],
		],
		[
			"a function called `require` that calls itself",
			"commonjs",
			'function require() { require("./parcel.cjs"); }',
			["./parcel.cjs"],
		],
		[
			"a `for-in` loop with a request ahead of its body",
			"commonjs",
			'for (name in require("./first.cjs")) require("./second.cjs");',
			["./first.cjs", "./second.cjs"],
		],
		[
			"an export with the local name of a loader",
			"module",
			'import { getBuiltinModule as load } from "node:process"; export * as load from "./parcel.mjs";',
			["./parcel.mjs"],
		],
	])("%s asks for what it says", (_, goal, source, expected) => {
		expect(requests(goal, source)).toEqual(expected);
	});

	test("a `using` can read what the module declares after it", () => {
		const source =
			"function read() { return later; } using lid = { run: read }; const later = 42;";
		const body = familiesOf("module", source).get("<module>")!;
		const early = familiesOf("module", source.replace("using", "const"));
		expect(body.op.length).toBeGreaterThan(early.get("<module>")!.op.length);
		const { objects } = outlineOf(
			"module",
			"using lid = null; export const crate = { 0: 1, size: 1 };",
		);
		expect(objects).toMatchObject([{ name: "crate", early: false }]);
	});

	test("a number as a key replaces what an earlier key of that name had", () => {
		const { objects } = outlineOf(
			"module",
			"export const crate = { Infinity: 1, 1e309: 2, size: 3 };",
		);
		expect(objects).toMatchObject([{ name: "crate", fields: [["size", {}]] }]);
	});

	test("a `var` in a script called `process` is the object of the host", () => {
		const source = 'var process; process[key](crate.getBuiltinModule("fs"));';
		expect(requests("sloppy", source)).toEqual(sourceNodeModuleIds);
	});

	test("the `Array` of an object can change the arguments that a function hands it", () => {
		const source =
			"with (crate) (function f(size) { Array.prototype.slice.call(arguments); return size; });";
		const ir = familiesOf("sloppy", source).get("<module>/f")!;
		expect(runtimeCalls(ir, "newContext")).toHaveLength(1);
	});

	test("a `var` in a CommonJS file called `URL` hides that of the host", () => {
		const source = 'new URL("./x.js", __filename); var URL;';
		expect(outlineOf("commonjs", source).workerRequests ?? []).toEqual([]);
		expect(candidate("commonjs", source).inputs.initializesImports).toBe(false);
	});

	test("a block function in a CommonJS file called `Math` hides that of the host", () => {
		const { lockedWrites } = outlineOf("commonjs", "Math = 1; { function Math() {} }");
		expect(lockedWrites).toBeUndefined();
	});

	test("a parameter with the name of its function isn't that function", () => {
		const load = (name: string) =>
			`function ${name}(load = crate.createRequire("/x.js")) { load("./parcel.cjs"); }`;
		expect(requests("module", load("load"))).toEqual(requests("module", load("pack")));
	});

	test("a parameter that is a `var` too hands on the loader that it gets", () => {
		const source = "function pack(load) { var load = crate.getBuiltinModule; }";
		expect(requests("module", source)).toEqual(sourceNodeModuleIds);
	});

	test("a constant that starts out as a `var` called `undefined` has the value of that", () => {
		const source =
			"{ var undefined = 5; } const size = undefined; export function read() { return size; }";
		expect([...familiesOf("module", source).get("read")!.op]).toContain(Op.ModuleRead);
	});

	test("a variable that gets a class can get what the class was replaced with", () => {
		const source =
			"class Crate {} Crate = 5; const size = Crate; export function read() { return size; }";
		const { op, c } = familiesOf("module", source).get("read")!;
		expect(cellKinds(c[op.indexOf(Op.ModuleRead)]!) & Type.number).toBe(Type.number);
	});

	test("requests have their aliases where a `var` declares `require` again", () => {
		const aliases = { "#depot": "node:fs" };
		expect(requests("commonjs", 'var require = require("#depot");', { aliases })).toEqual(
			["node:fs"],
		);
	});

	test("a constant function in a block is not that of the module", () => {
		const source = "{ const size = () => 1; use(size); } function size() {}";
		expect(familiesOf("module", source).get("<module>")!.closures).toEqual([
			"<module>/size",
		]);
	});

	test("a function in a field has the `this` of whichever `super()` of an `if` ran", () => {
		const source =
			"class Crate extends Box { constructor(size) { if (size) super(size); else super(1); } read = () => this.size; }";
		const families = familiesOf("module", source);
		// Each `super()` gives the object its fields, so each makes the function.
		for (const name of ["read", "read#2"]) {
			const ir = families.get(`<module>/<class Crate>/${name}`)!;
			expect(ir.bindings).toEqual(["this"]);
			expect(runtimeCalls(ir, "rawContext")).toHaveLength(1);
		}
	});

	test("what follows the first argument of `async()` is at its own place", () => {
		const source = "async(0, () => size);";
		const ir = familiesOf("sloppy", source).get("<module>")!;
		const at = ir.op.indexOf(Op.Closure);
		expect(ir.position[at]).toBe(source.indexOf("() =>"));
	});

	test.each<[string, Goal, string]>([
		["a label", "strict", "function pack() { arguments: ; }"],
		[
			"a variable that an `eval` can name",
			"sloppy",
			"function pack() { let arguments; eval(size); }",
		],
	])("%s called `arguments` makes no such object", (_, goal, source) => {
		const ir = familiesOf(goal, source, { evalPolicy: true }).get("pack")!;
		expect(runtimeCalls(ir, "argumentsObject")).toEqual([]);
	});
});

describe("a known difference of the frontends", () => {
	const REPLACED = "a function of a script that a later one replaces loads nothing";
	const LOOP = "the body of a for-in loop comes before what it goes over";
	const START =
		"a CommonJS file with a loop or a call of its own functions at its very start has no place ahead of that";
	const REQUEST =
		"a call can name a file where the control doesn't follow the loader or the text";
	const MEMBER =
		"a member that a pattern or a loop assigns isn't read, also if it has the name of a loader";
	const WRITTEN =
		"a call that can also be one of another function gets the text that it is written with";
	const EVAL = "a call ahead of a function that is called eval isn't known to be of that";
	const LINK =
		"an optional link after arguments beside a spread keeps theirs to the parameters";
	const BUILT_IN = "a built-in is a var of a block in a module";
	const FALSE = "what is false is no reason for the control to skip what follows a ??";
	const NULLISH =
		"what is false after an && can be null, so that the control skips too much after a ??";
	const EMPTY = "a text that is no path has no files next to it";
	const ALIAS =
		"an alias of the arguments that is called like a parameter or the function keeps their link";
	const PLACE =
		"a call that names a file starts at its callee in parentheses, not at those";
	const ENGINE = "the engine and the candidate accept it";
	const JOIN = "the link of module?.require makes a block without any code";
	const USING =
		"the control takes a using at the top of a module for one that runs no code";
	const PARAMETER = "a parameter that is a var too hands on the loader that it gets";
	const CATCH =
		"a class, a function that is a var or a parameter of its own too, or what a catch gets can become a loader";
	const ASSETS =
		"a list that gives a function for assets another value uses that without a call";
	const SEVERAL = "more than one of the others";
	type Policy = Pick<AnalyzeOptions, "aliases" | "evalPolicy">;
	const EVALS: Policy = { evalPolicy: true };
	const ALIASES: Policy = { aliases: { depot: "./tray.cjs" } };

	function expectKnown(name: string, goal: Goal, text: string, policy: Policy = {}) {
		const input = { file: FILES[goal], goal, text };
		const found = differenceOf(input, policy)!;
		expect(exclusionOf(input, found, policy)).toBe(name);
		const failed = { ...found, candidate: "crashes: the records", control: "accepts" };
		expect(exclusionOf(input, failed, policy)).toBeUndefined();
	}

	function expectReported(
		name: string,
		goal: Goal,
		text: string,
		policy: Policy = {},
		path = "$.<module>@0.identity",
	) {
		const input = { file: FILES[goal], goal, text };
		expect(differenceOf(input, policy)).toBeUndefined();
		const other = {
			path,
			group: path,
			candidate: '"one"',
			control: '"another"',
		};
		expect(exclusionOf(input, other, policy)).not.toBe(name);
	}

	test.each<[string, Goal, string]>([
		[
			REPLACED,
			"strict",
			'function load() { process.getBuiltinModule("fs"); } function load() {}',
		],
		[
			LOOP,
			"module",
			'let load = crate.createRequire(import.meta.url); for (name in load("./parcel.js")) load--;',
		],
		[
			START,
			"commonjs",
			"pack(); function module() {} function pack() { return module; }",
		],
		[REQUEST, "commonjs", 'const load = require; load("node:worker_threads");'],
		[REQUEST, "module", "export const load = () => import(`node:worker_threads`);"],
		[MEMBER, "module", 'import crate from "node:module"; [crate.prototype] = sizes;'],
		[
			MEMBER,
			"module",
			'import crate from "node:process"; for (crate["getBuiltinModule"] of sizes);',
		],
		[LINK, "sloppy", "function pack(size) { return stack(...sizes, arguments?.[0]); }"],
		[BUILT_IN, "module", "{ var NaN; } export const size = NaN;"],
		[FALSE, "module", "!Math.random ?? (Math.random = pack);"],
		[FALSE, "module", "(Array && !Math.random) ?? (Math.random = pack);"],
		[FALSE, "module", "(!Math.random && crate) ?? (Math.random = pack);"],
		[NULLISH, "module", "if ((crate && !Math.random) ?? size) Math.random = pack;"],
		[
			EMPTY,
			"commonjs",
			'const { createRequire } = crate; try { createRequire(""); } catch {}',
		],
		[ALIAS, "sloppy", "pack(function stack(size) { const stack = arguments; });"],
		[PLACE, "module", 'pack((require).resolve("./tray.cjs"), import.meta);'],
		[ENGINE, "commonjs", "using static = tray; async () => { static *= await size; };"],
		[JOIN, "commonjs", 'module?.require("./tray.cjs");'],
		[
			USING,
			"module",
			"using lid = null; const crate = { size: 1 }; export function pack() { return crate.size; }",
		],
		[PARAMETER, "module", '(function (load) { var load = import("node:module"); });'],
		[CATCH, "module", 'try {} catch (load) { load = import("module"); }'],
		[
			ASSETS,
			"module",
			'import { embedFile as pack } from "maligator:assets"; [pack] = crate;',
		],
		[
			ASSETS,
			"module",
			'import * as assets from "maligator:assets"; ({ size: assets = 1 } = crate);',
		],
		[
			SEVERAL,
			"commonjs",
			'const pack = crate.createRequire("depot"); if (size) function pack() {} let { next: { [size]: [] } } = crate;',
		],
		[
			SEVERAL,
			"module",
			'import * as assets from "maligator:assets"; export { pack }; function pack() { var pack = assets.embedFile("./a.txt")(getBuiltinModule); try {} catch (pack) { var { pack } = crate; } }',
		],
	])("%s: %s `%s`", (name, goal, source) => {
		expectKnown(name, goal, source);
	});

	test.each<[string, string, Policy]>([
		[REQUEST, 'c.resolve("depot"); const c = c.createRequire(__filename);', ALIASES],
		[WRITTEN, 'require.resolve("depot"); require = pack;', ALIASES],
		[EVAL, "eval(); const eval = function () {};", EVALS],
	])("%s: `%s` in a build that has %o", (name, source, policy) => {
		expectKnown(name, "commonjs", source, policy);
	});

	test.each<[string, Goal, string]>([
		[
			REPLACED,
			"strict",
			'function load() {} function load() { process.getBuiltinModule("fs"); }',
		],
		[REPLACED, "strict", "function load() { return 1; } function load() {}"],
		[
			LOOP,
			"module",
			'let load = crate.createRequire(import.meta.url); for (name in load("./parcel.js")) name;',
		],
		[START, "commonjs", "pack(); function crate() {} function pack() { return crate; }"],
		[
			START,
			"commonjs",
			" pack(); function module() {} function pack() { return module; }",
		],
		[REQUEST, "commonjs", 'require("node:worker_threads");'],
		[MEMBER, "module", 'import crate from "node:module"; pack([crate.prototype]);'],
		[
			MEMBER,
			"module",
			'import crate from "node:module"; [crate.size = crate.prototype] = sizes;',
		],
	])("%s: that covers nothing that would differ in %s `%s`", (name, goal, source) => {
		expectReported(name, goal, source);
	});

	const WRITES = "$.outline.lockedWrites[0].column";
	const CODE = '$.<commonjs>@0.families["<commonjs>"].ir.v5';
	test.each<[string, Goal, string, string]>([
		[LINK, "sloppy", "function pack() { return arguments?.[0]; }", CODE],
		[
			LINK,
			"sloppy",
			"function pack(size) { return stack(arguments?.[0], ...sizes); }",
			CODE,
		],
		[BUILT_IN, "module", "{ var crate; } export const size = NaN;", CODE],
		[BUILT_IN, "module", "var NaN; export const size = NaN;", CODE],
		[FALSE, "module", "pack() ?? (Math.random = pack);", WRITES],
		[FALSE, "module", "!Math.random || (Math.random = pack);", WRITES],
		[FALSE, "module", "(typeof Math != 0 && crate) ?? (Math.random = pack);", WRITES],
		[FALSE, "module", "(crate && !Math.random) ?? (Math.random = pack);", WRITES],
		[NULLISH, "module", "(crate && !Math.random) ?? (Math.random = pack);", WRITES],
		[EMPTY, "commonjs", 'const { createRequire } = crate; createRequire("/");', CODE],
		[ALIAS, "sloppy", "pack(function stack(size) { const all = arguments; });", CODE],
		[JOIN, "commonjs", "module?.exports;", CODE],
		[JOIN, "commonjs", 'module?.require?.("./tray.cjs");', CODE],
		[USING, "module", "{ using lid = pack; } export const size = 1;", CODE],
		[
			PARAMETER,
			"module",
			'(function (load) { var crate = import("node:module"); });',
			"$.inputs.imports[0]",
		],
		[
			PARAMETER,
			"module",
			'(function (load) { var load = import("./module"); });',
			"$.inputs.imports[0]",
		],
		[
			ASSETS,
			"module",
			'import { embedFile as pack } from "maligator:assets"; [crate = pack] = crate;',
			"$",
		],
		[
			ASSETS,
			"module",
			'import { embedFile as pack } from "maligator:assets"; ({ pack } = crate);',
			"$",
		],
	])("%s: that covers no difference of %s `%s` at %s", (name, goal, source, path) => {
		expectReported(name, goal, source, {}, path);
	});

	test.each<[string, string, Policy]>([
		[REQUEST, 'require.resolve("depot");', ALIASES],
		[WRITTEN, 'require.resolve("depot");', ALIASES],
		[EVAL, "const eval = function () {}; eval();", EVALS],
		[EVAL, "eval(); let eval = function () {};", EVALS],
	])(
		"%s: that covers nothing that would differ in `%s` in a build that has %o",
		(name, source, policy) => {
			expectReported(name, "commonjs", source, policy);
		},
	);
});

describe("a program with types that only the new frontend rejects", () => {
	const found = {
		path: "$",
		group: "candidate rejects as unsupported, control accepts",
		candidate: "rejects as unsupported: this isn't supported",
		control: "accepts",
	};
	const inputOf = (text: string) => ({ file: "crate.ts", goal: "strict", text }) as const;

	test.each(["class Crate { constructor(private size) {} }", "enum Size { Small }"])(
		"is undecided if the engine can't read it: `%s`",
		(source) => {
			expect(exclusionOf(inputOf(source), found)).toBeUndefined();
			expect(isUndecided(inputOf(source), found)).toBe(true);
		},
	);

	test.each(["let size; let size: number;", "enum Size { Small } let crate; let crate;"])(
		"is known if the engine rejects it too: `%s`",
		(source) => {
			expect(exclusionOf(inputOf(source), found)).toBe(
				"the engine and the candidate reject it",
			);
		},
	);

	test("is a difference if the engine takes it", () => {
		const input = inputOf("let size: number = 1;");
		expect(exclusionOf(input, found)).toBeUndefined();
		expect(isUndecided(input, found)).toBe(false);
	});
});

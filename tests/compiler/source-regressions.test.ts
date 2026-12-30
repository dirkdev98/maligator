import { describe, expect, test } from "vitest";
import { traceOfRecords } from "../../scripts/fuzz/running.ts";
import type { ImportRecord } from "../../src/compiler/analyzed-module.ts";
import { analyzeLoweredModule } from "../../src/compiler/analyzed-module.ts";
import type { AnalyzeOptions } from "../../src/compiler/analyzed-module.ts";
import { parseModuleGoal } from "../../src/compiler/frontend/module-goal.ts";
import { lowerModule } from "../../src/compiler/frontend/module.ts";
import { NameTable } from "../../src/compiler/frontend/names.ts";
import { parseProgram } from "../../src/compiler/frontend/parser.ts";
import { Rejection } from "../../src/compiler/frontend/rejection.ts";
import type { FamilyIr } from "../../src/compiler/ir.ts";
import { cellKinds, Op } from "../../src/compiler/ir.ts";
import { sourceNodeModuleIds } from "../../src/compiler/node-host.ts";
import { RUNTIME } from "../../src/compiler/runtime-operations.ts";
import { Type } from "../../src/compiler/value-types.ts";
import {
	analyzeOptions,
	evaluated,
	loweredFunctions,
	SLOPPY,
} from "./lowering-testing.ts";
import type { Goal } from "./lowering-testing.ts";

const FILES = {
	module: "crate.mjs",
	commonjs: "crate.cjs",
	sloppy: "crate.js",
	strict: "crate.js",
};

function compileSource(goal: Goal, source: string, options: AnalyzeOptions = {}) {
	return lowerModule(FILES[goal], "dependency", source, {
		...analyzeOptions(goal),
		...options,
	});
}

function familiesOf(goal: Goal, source: string, options?: AnalyzeOptions) {
	const { declarations } = compileSource(goal, source, options);
	return new Map(
		declarations.flatMap(({ families }) =>
			Array.from(families, ([name, { ir }]) => [name, ir] as const),
		),
	);
}

/** The files and host modules that a module asks for, without the places where it does. */
function requests(goal: Goal, source: string, options?: AnalyzeOptions): Array<string> {
	const { imports } = compileSource(goal, source, options).inputs;
	return imports.map((record) => {
		const { specifier = "" }: Partial<ImportRecord> = record;
		return record.require ?? specifier;
	});
}

function outlineOf(goal: Goal, source: string) {
	return analyzeLoweredModule(compileSource(goal, source)).outline;
}

/** The operands of each call of the runtime operation `name`. */
function runtimeCalls(ir: FamilyIr, name: string): Array<ReadonlyArray<number>> {
	return Array.from(ir.op, (op, index) => ({ op, index })).flatMap(({ op, index }) =>
		op === Op.Runtime && RUNTIME[ir.a[index]!]!.name === name
			? [Array.from(ir.operands.subarray(ir.b[index], ir.b[index]! + ir.c[index]!))]
			: [],
	);
}

/** How often a function reads a cell, which has what its variable is given later. */
function cellsRead(ir: FamilyIr): number {
	return runtimeCalls(ir, "readContext").length;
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
	expect(evaluated(loweredFunctions(source, SLOPPY)[0]!, values)).toEqual(expected);
});

test.each([
	[
		"in a list ahead of its declaration",
		"const size = 1; let reads = [() => count]; let count = 1; use(size, reads);",
		"<module>/<arrow 1>",
	],
	[
		"of a variable that is assigned again after its use",
		"var read = () => count; var count = 1; use(read); read = 2;",
		"<module>/read",
	],
	[
		"in a loop over what the head assigns to its variable",
		"function each(use) { for (var count of (count = [1, 2])) use(() => count); }",
		"each/<arrow 1>",
	],
	[
		"in the update of a loop that a class in its test assigns to",
		"function each(use) { for (let count = 0; class { static { count = 1; } }; use(() => count)); }",
		"each/<arrow 1>",
	],
])("a function %s sees what its variable gets later", (_, source, family) => {
	expect(cellsRead(familiesOf("module", source).get(family)!)).toBe(1);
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
	expect(cellsRead(familiesOf("sloppy", source).get(family)!)).toBe(0);
});

test.each([
	["after the declaration", "let count = 0; use(() => count); count++;", 0],
	["ahead of it", "use(() => count); let count = 0; count++;", 1],
	[
		"in a clause that can run without it",
		"switch (use) { case 0: let count = 0; count++; case 1: use(() => count); }",
		1,
	],
])(
	"a function made %s checks for its value as often as it may be missing",
	(_, body, checks) => {
		const read = familiesOf("module", `function make(use) { ${body} }`).get(
			"make/<arrow 1>",
		)!;
		// The name of the variable is for the error.
		const [operands] = runtimeCalls(read, "readContext");
		expect(operands!.length - 2).toBe(checks);
	},
);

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
		const { declarations } = lowerModule(file, "dependency", source, {});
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
	["(Math).max = size;", ["1:2 Math.max"]],
	['size = ++Math["max"];', ["1:8 Math.max"]],
	["(Object.is)++;", ["1:2 Object.is"]],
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

describe("module requests and source semantics", () => {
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
		expect(compileSource("commonjs", source).inputs.initializesImports).toBe(false);
	});

	test("a block function in a CommonJS file called `Math` hides that of the host", () => {
		const { lockedWrites } = outlineOf("commonjs", "Math = 1; { function Math() {} }");
		expect(lockedWrites).toBeUndefined();
	});

	test("a parameter with the name of its function isn't that function", () => {
		const source = `function load(load = crate.createRequire("/x.js")) { load("./parcel.cjs"); }`;
		expect(requests("module", source)).toEqual(["node:http2", "node:test"]);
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

test("checks the source of a nested pattern before evaluating its key", () => {
	const source =
		"function f(pick, box) { const { lid: { [pick()]: value } } = box; return value; }";
	const [fn] = loweredFunctions(source);
	let called = false;
	expect(() =>
		evaluated(fn!, [
			() => {
				called = true;
			},
			{ lid: null },
		]),
	).toThrow(TypeError);
	expect(called).toBe(false);
});

test("a slash in a property name preserves both function bodies", () => {
	const source =
		'function f() { const box = { lid: () => ({ top: () => 1 }), "lid/top": () => 2 }; return [box.lid().top(), box["lid/top"]()]; }';
	expect(evaluated(loweredFunctions(source)[0]!, [])).toEqual([1, 2]);
});

test.each([
	["commonjs", "require(`./tray.cjs`);", "./tray.cjs"],
	["commonjs", 'const name = "./tray"; require(name + ".cjs");', "./tray.cjs"],
	["module", "import(`./tray.mjs`);", "./tray.mjs"],
	[
		"module",
		'import { createRequire } from "node:module"; const open = createRequire(import.meta.url); ({ open }).open("./tray.cjs");',
		"./tray.cjs",
	],
] as const)("links a literal request passed through %s: %s", (goal, source, request) => {
	expect(requests(goal, source)).toContain(request);
});

test("resolving through a created require does not initialize its target", () => {
	const source =
		'import { createRequire } from "node:module"; const open = createRequire(import.meta.url); open.resolve("./tray.cjs");';
	const { inputs } = compileSource("module", source);
	expect(inputs.imports).toContainEqual(
		expect.objectContaining({ require: "./tray.cjs", resolveOnly: true }),
	);
});

test("eval outside a block cannot access a binding declared by its pattern", () => {
	const ir = familiesOf(
		"sloppy",
		"function f(rows) { { let [size] = rows; } return eval('typeof size'); }",
		{ evalPolicy: true },
	).get("f")!;
	expect(ir.bindings).not.toContain("size");
});

test("an optional arguments element and a spread leave the mapped value readable", () => {
	const source =
		"function f(size, use) { arguments[0] = 9; use(...[arguments?.[0]]); return size; }";
	const [fn] = loweredFunctions(source, SLOPPY);
	const seen: Array<unknown> = [];
	expect(evaluated(fn!, [7, (value: unknown) => seen.push(value)])).toBe(9);
	expect(seen).toEqual([9]);
});

test("a private name alone is not a TypeScript expression", () => {
	expect(
		verdict(["module", "typescript", "class Box { #lid; open() { return (#lid); } }"]),
	).not.toBe("accepted");
});

test("a function named __proto__ retains its call target", () => {
	const source =
		"function f() { function __proto__() { return 7; } return __proto__(); }";
	expect(evaluated(loweredFunctions(source)[0]!, [])).toBe(7);
});

test("a block function with a parameter's name does not replace the parameter", () => {
	const source =
		"const size = 1; function f(size) { { function size() {} } return size; }";
	expect(evaluated(loweredFunctions(source)[0]!, [9])).toBe(9);
});

test("guesses a CommonJS request from a parameter after a compound write to require", () => {
	const source = 'require += extra; function pack(require) {require("./tray.cjs");}';
	expect(outlineOf("commonjs", source).imports).toMatchObject([
		{ require: "./tray.cjs", guessed: true },
	]);
});

test("links source builtins for a loader created in an assignment target", () => {
	const source = 'require("module").createRequire(__filename) = 1;';
	expect(requests("commonjs", source)).toEqual(["module", ...sourceNodeModuleIds]);
});

test("a worker request points past the grouping around URL", () => {
	const source = 'new Worker(new (URL)("./tray.mjs", import.meta.url));';
	expect(outlineOf("module", source).workerRequests).toEqual([
		{ line: 1, column: 22, specifier: "./tray.mjs" },
	]);
});

test("locates a worker request at the start of a grouped require", () => {
	const source = 'pack((require).resolve("./tray.cjs"), import.meta);';
	expect(outlineOf("module", source).workerRequests).toEqual([
		{ line: 1, column: 7, specifier: "../tray.cjs", from: "module" },
	]);
});

test("locates a grouped module.require tag's template object at the start of module", () => {
	const source = "(module.require)`./tray.cjs`;";
	const wrapper = familiesOf("commonjs", source).get("<commonjs>")!;
	const sites = Array.from(wrapper.op).flatMap((op, index) =>
		op === Op.Runtime && RUNTIME[wrapper.a[index]!]?.name === "templateObject"
			? [wrapper.position[index]]
			: [],
	);
	expect(sites).toEqual([1]);
});

test("a dynamic module request points at the beginning of its argument", () => {
	const source = 'import("./tray.mjs");';
	expect(outlineOf("module", source).imports).toMatchObject([
		{ line: 1, column: 8, specifier: "./tray.mjs", dynamic: true },
	]);
});

test("a lexical undefined binding does not suppress a reachable locked write", () => {
	const source =
		"let undefined = Math.random; if (Math.random === undefined) Math.random = patch;";
	expect(outlineOf("module", source).lockedWrites).toEqual([
		{ line: 1, column: 61, target: "Math.random" },
	]);
});

test("a same-name catch var writes the catch binding and leaves the outer var alone", () => {
	const source =
		"function f() { var size = 2; let caught; try { throw 0; } catch (size) { var size = 4; caught = size; } return [size, caught]; }";
	expect(evaluated(loweredFunctions(source, SLOPPY)[0]!, [])).toEqual([2, 4]);
});

test("separate import and meta tokens do not introduce a worker request", () => {
	const source =
		'import "./tray.mjs"; export const meta = 1; require.resolve("./tray.cjs");';
	expect(outlineOf("module", source).workerRequests).toBeUndefined();
});

test("a method in a grouped optional call sees its class binding", () => {
	const source =
		"function f() { return (class Box { static read() { return Box === this; } })?.read(); }";
	expect(evaluated(loweredFunctions(source)[0]!, [])).toBe(true);
});

test("a resource in a block at the start of a module is disposed before the next statement", () => {
	const source = "{ using resource = { [Symbol.dispose]() { t(4); } }; t(2); } t(8);";
	expect(traceOfRecords("module", source)).toEqual(["2", "4", "8", "undefined"]);
});

test("an asset call does not turn a parameter into a reference to the outer name", () => {
	const source =
		'import { embedFile } from "maligator:assets"; const size = 1; export function open(size) { return embedFile("./x.txt"); }';
	const { inputs, declarations } = compileSource("module", source, {
		digest: (bytes) => new TextDecoder().decode(bytes),
	});
	expect(inputs.imports).toContainEqual(
		expect.objectContaining({
			specifier: 'maligator:embed?{"kind":"file","specifier":"./x.txt"}',
		}),
	);
	const open = declarations.find(({ name }) => name === "open")!;
	const targets: unknown = (JSON.parse(open.identity) as Array<unknown>).at(-1);
	expect(targets).not.toContainEqual(["size", expect.anything()]);
});

test.each([
	["commonjs", 'const open = require; open("node:worker_threads");'],
	["module", "import(`node:worker_threads`);"],
] as const)("initializes the worker host module in %s", (goal, source) => {
	expect([...(compileSource(goal, source).inputs.hostInitializers ?? [])]).toEqual([
		"node:worker_threads",
	]);
});

test.each([
	'const crate = "crate"; import.meta.resolve(crate);',
	'const find = import.meta.resolve; find("crate");',
])("records the package requested by %s", (source) => {
	expect(outlineOf("module", source).importMetaSpecifiers).toEqual(["crate"]);
});

test("a loop assignment to getBuiltinModule does not read the loader", () => {
	const source =
		'import crate from "node:process"; for (crate["getBuiltinModule"] of sizes);';
	expect(requests("module", source)).toEqual([]);
});

test("a call before a lexical eval is initialized throws a reference error", () => {
	expect(traceOfRecords("commonjs", "eval(); const eval = function () {};")).toEqual([
		"throws ReferenceError",
	]);
});

test("a closure captures a hoisted function that shadows the wrapper's module by value", () => {
	const source = "pack(); function module() {} function pack() { return module; }";
	const pack = familiesOf("commonjs", source).get("<commonjs>/pack")!;
	expect(pack.bindings).toEqual(["module"]);
	expect(cellsRead(pack)).toBe(0);
});

test("an overwritten strict-script function cannot start a host module", () => {
	const source = 'function load() { process.getBuiltinModule("fs"); } function load() {}';
	expect([...(compileSource("strict", source).inputs.hostInitializers ?? [])]).toEqual(
		[],
	);
});

test("a top-level block var named NaN supplies undefined instead of the builtin constant", () => {
	expect(
		traceOfRecords("module", "{ var NaN; } export const size = NaN; t(size);"),
	).toEqual(["undefined", "undefined"]);
});

test("links source builtins when a redeclared parameter receives the module namespace", () => {
	const source = '(function (load) { var load = import("node:module"); });';
	expect(requests("module", source)).toEqual(sourceNodeModuleIds);
});

test.each([
	'import { embedFile as pack } from "maligator:assets"; [pack] = crate;',
	'import * as assets from "maligator:assets"; ({ size: assets = 1 } = crate);',
])("rejects assigning to an asset binding through a pattern in `%s`", (source) => {
	expect(() => compileSource("module", source)).toThrow(/can only be called directly/);
});

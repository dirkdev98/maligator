import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { expect, test } from "vitest";
import type { CompileError } from "../../src/compiler/diagnostics.ts";
import { fileGoal, parseModuleGoal } from "../../src/compiler/frontend/module-goal.ts";
import { lowerCandidateModule } from "../../src/compiler/frontend/module.ts";
import { NameTable } from "../../src/compiler/frontend/names.ts";
import { parseProgram } from "../../src/compiler/frontend/parser.ts";
import { Rejection } from "../../src/compiler/frontend/rejection.ts";
import { COMMONJS_WRAPPER, MODULE_BODY } from "../../src/compiler/graph.ts";
import type { ModuleRole } from "../../src/compiler/graph.ts";
import { Op } from "../../src/compiler/ir.ts";
import {
	analyzeLoweredModule,
	lowerModuleDeclarations,
} from "../../src/compiler/source.ts";
import type { AnalyzeOptions } from "../../src/compiler/source.ts";
import { build, buildWithCandidate } from "../../src/driver/build.ts";
import { Trace } from "../../src/driver/trace.ts";
import { analyzeOptions, embeddedModuleComparison } from "./frontend-evidence.ts";
import { repositoryRoot, sha256 } from "./program.ts";

function compare(
	source: string,
	role: ModuleRole = "dependency",
	options: AnalyzeOptions = {},
	id = "fixture.js",
) {
	const input = { digest: sha256, ...options };
	const names = new NameTable(0);
	const candidate = lowerCandidateModule(id, role, source, input, { names });
	const control = lowerModuleDeclarations(id, role, source, input);
	for (let index = 0; index < names.size; index++) {
		const name = names.text(index);
		expect(candidate.moduleTarget(name), name).toEqual(control.moduleTarget(name));
	}
	const comparison = embeddedModuleComparison(source, candidate, control) ?? {
		candidate,
		control,
	};
	expect(comparison.candidate.inputs).toEqual(comparison.control.inputs);
	expect(comparison.candidate.createdRequireSites).toEqual(
		comparison.control.createdRequireSites,
	);
	expect(comparison.candidate.declarations).toEqual(comparison.control.declarations);
	const actual = analyzeLoweredModule(comparison.candidate);
	const expected = analyzeLoweredModule(comparison.control);
	expect(actual.outline).toEqual(expected.outline);
	return candidate;
}

test("binds imported names and re-exports in a complete module", () => {
	const source = [
		'import primary, { value as alternate, "some-name" as extra } from "./dep.js";',
		'import * as more from "./more.js";',
		'export * from "./extra.js";',
		'export * as everything from "./all.js";',
		'export { item as "alias-name" } from "./alias.js";',
		"export { alternate as external };",
		"function local() { return primary(alternate, extra, more); }",
		"export default local;",
	].join("\n");
	const result = compare(source);
	expect(result.moduleTarget("alternate")).toEqual({
		kind: "linked",
		ref: { specifier: "./dep.js", name: "value", local: "alternate" },
	});
});

test("separates static constants from function declarations", () => {
	compare("export const limit = 3;\nexport function reads() { return limit; }");
});

test("shares a module var declared inside a branch with top-level functions", () => {
	compare("if (enabled) { var limit = 3; }\nexport function reads() { return limit; }");
});

test("lifts the static part of a mixed variable declaration before evaluation", () => {
	compare("const limit = 3, initial = initialize(limit);\nexport { limit, initial };");
});

test("shares one module binding with a second immutable export name", () => {
	compare("const original = initialize();\nconst alias = original;\nexport { alias };");
});

test("publishes named constant fields and the index fact of a module table", () => {
	compare(
		'export const lookup = { north: -3, "0": "zero", 1: "one", read() { return this.north; } };',
	);
});

test("lowers a whole entry body and its launcher", () => {
	compare("\nnotify(5);\nfunction increment(value) { return value + 1; }", "entry");
});

test("resolves phase and attributed requests independently", () => {
	compare(
		[
			'import defer * as deferred from "./dep.js";',
			'import source actual from "./resource.js";',
			'import text from "./same.txt" with { type: "text" };',
			"export { deferred, actual, text };",
		].join("\n"),
	);
});

test("loads the origin-specific metadata cell for import.meta", () => {
	compare("export function location() { return import.meta.url; }");
});

test("allocates a tagged template site before metadata inside its callee", () => {
	compare("export function render() { return import.meta.tag`payload`; }");
});

test("records a dynamic-only dependency in the whole module", () => {
	compare('export function load() { return import("./lazy.js"); }');
});

test("records the selected data loader for a literal dynamic import attribute", () => {
	compare(
		'export function load() { return import("./payload.txt", { with: { type: "text" } }); }',
	);
});

test("runs top-level await in the module evaluation family", () => {
	compare("await ready();", "entry");
});

test.each([
	["named", "export default class Parcel { read() { return 1; } } export { Parcel };"],
	["anonymous", "export default class { read() { return 1; } }"],
])("binds a %s default class declaration", (_form, source) => {
	compare(source);
});

test("emits runtime operations for driver-generated data modules", () => {
	compare(
		'export default __maligator_bytes("AQID");',
		"dependency",
		{},
		"maligator:data:bytes:payload",
	);
});

test("reads a CommonJS JSON dependency through its generated wrapper", () => {
	compare('{"value":6}', "dependency", { commonJS: [] }, "fixture.json");
});

test("lowers the generated factory call of an authorized FFI module", () => {
	compare(
		"export const call = __ffi_0();",
		"dependency",
		{ ffiModule: true },
		"maligator:ffi/fixture",
	);
});

test("follows a createRequire factory alias across declaration units", () => {
	compare(
		[
			'import { createRequire } from "node:module";',
			"const factory = createRequire;",
			'const load = factory("/fixture/entry.js");',
			'export function lookup() { return load("./dep.js"); }',
		].join("\n"),
	);
});

test("recognizes a createRequire factory read through a literal member key", () => {
	compare(
		'const factory = container["createRequire"]; const load = factory("/fixture/main.js"); notify(load("./dep.js"));',
	);
});

test("keeps built-ins available when a factory escapes through a return", () => {
	compare(
		'import { createRequire } from "node:module"; export function factory() { return createRequire; }',
	);
});

test("records a guessed created-require request forwarded through a parameter", () => {
	compare(
		[
			'import { createRequire } from "node:module";',
			'const load = createRequire("/fixture/main.js");',
			"function forward(first, request) { return load(request); }",
			'notify(forward(0, "./dep.js"));',
		].join("\n"),
	);
});

test("inherits a script directive after hashbang trivia", () => {
	const parsed = parseProgram(
		'#!/usr/bin/env node\r\n"use strict";\r\nfunction invalid(eval) {}',
		{
			goal: "script",
			names: new NameTable(0),
		},
	);
	expect(parsed).toBeInstanceOf(Rejection);
	expect(parsed).toMatchObject({
		kind: "syntax",
		message: "Unexpected eval or arguments in strict mode",
	});
});

test("allows a return at the root of a CommonJS wrapper", () => {
	const names = new NameTable(0);
	const source = "if (enabled) return;";
	expect(parseProgram(source, { goal: "script", names })).toMatchObject({
		kind: "syntax",
	});
	expect(
		parseProgram(source, { goal: "script", commonJS: true, names }),
	).not.toBeInstanceOf(Rejection);
});

test("returns the CommonJS wrapper to the runtime loader", () => {
	compare(
		"module.exports = require('./dep.js');",
		"entry",
		{ commonJS: [], loaded: true },
		"fixture.cjs",
	);
});

test("snapshots the named exports of a CommonJS dependency", () => {
	compare("exports.count = 2;", "dependency", { commonJS: ["count"] }, "fixture.cjs");
});

test("constructs arguments for the CommonJS wrapper parameters", () => {
	compare(
		"module.exports = arguments.length;",
		"dependency",
		{ commonJS: [] },
		"fixture.cjs",
	);
});

test("links direct reads of module.require to the wrapper require", () => {
	const source = 'module.exports = module["require"]("./dep.cjs");';
	const options = { digest: sha256, commonJS: [] };
	const candidate = lowerCandidateModule("fixture.cjs", "dependency", source, options);
	const control = lowerModuleDeclarations("fixture.cjs", "dependency", source, options);
	const actual = analyzeLoweredModule(candidate);
	const expected = analyzeLoweredModule(control);
	expect(actual.outline.imports).toEqual(expected.outline.imports);
	expect(actual.family(COMMONJS_WRAPPER)).toEqual(expected.family(COMMONJS_WRAPPER));
});

test("registers the literal file named by an optional module.require call", () => {
	compare(
		'module.exports = module?.require?.("./dep.cjs");',
		"dependency",
		{ commonJS: [] },
		"fixture.cjs",
	);
});

test("keeps guessed requests where the CommonJS wrapper passes its loader", () => {
	const source =
		'function factory(require) { return require("./dep.cjs"); } factory(require);';
	compare(source, "dependency", { commonJS: [] }, "fixture.cjs");
});

test("resolves a relative worker URL from its module", () => {
	compare('notify(new URL("./worker.js", import.meta.url));', "entry");
});

test("discovers a worker file formed from a module-directory template", () => {
	compare("notify(`${import.meta.dirname}/worker.js`);", "entry");
});

test("keeps the original source coordinates for an asset call before its static import", () => {
	const source = [
		'notify(materialize("./payload.bin"));',
		'import { embedFile as materialize } from "maligator:assets";',
	].join("\n");
	const candidate = compare(source, "entry");
	expect(candidate.inputs.lineStarts).toEqual(Int32Array.of(0, source.indexOf("\n") + 1));
	expect(candidate.declarations.find(({ name }) => name === MODULE_BODY)?.end).toBe(
		source.indexOf("\n"),
	);
});

test("finds an asset in a function ahead of the import that names it", () => {
	const source = `export function load() { return embedFile("./payload.bin"); }
		import { embedFile } from "maligator:assets";`;
	const { inputs } = lowerCandidateModule("fixture.js", "entry", source, {});
	expect(inputs.imports).toMatchObject([
		{ specifier: "maligator:assets" },
		{ specifier: 'maligator:embed?{"kind":"file","specifier":"./payload.bin"}' },
	]);
});

test("keeps an asset apart from a variable that has its name with an escape", () => {
	const source = String.raw`import { embedFile } from "maligator:assets";
		const $\u005fe0 = 1;
		notify($\u005fe0 === embedFile("./payload.bin"));`;
	const { declarations } = lowerCandidateModule("fixture.js", "entry", source, {});
	const { ir } = declarations
		.find(({ name }) => name === MODULE_BODY)!
		.families.get(MODULE_BODY)!;
	const at = ir.op.indexOf(Op.StrictEq);
	const [left, right] = [ir.a[at]!, ir.b[at]!].map((read) =>
		[ir.op, ir.a, ir.b, ir.c].map((column) => column[read]),
	);
	expect(left).not.toEqual(right);
});

test("an import that is called namespace is no namespace of assets", () => {
	const source = `import { namespace as assets } from "maligator:assets";
		notify(assets.embedFile("./payload.bin"));`;
	const { inputs } = lowerCandidateModule("fixture.js", "entry", source, {});
	expect(inputs.imports).toMatchObject([{ specifier: "maligator:assets" }]);
});

test("rejects re-exporting a bound compile-time asset helper", () => {
	const source = 'import { embedFile as make } from "maligator:assets"; export { make };';
	const column = source.lastIndexOf("make") + 1;
	expect(() => lowerCandidateModule("fixture.js", "dependency", source, {})).toThrow(
		`fixture.js:1:${column}: embedFile from maligator:assets can only be called directly`,
	);
});

test("selects the whole parse for an undecided JavaScript file", () => {
	const goal = fileGoal("fixture.js", undefined);
	const commonJS = parseModuleGoal("fixture.js", "return;", goal, new NameTable(0));
	const module = parseModuleGoal(
		"fixture.js",
		"export default 3;",
		goal,
		new NameTable(0),
	);
	expect(commonJS.format).toBe("commonjs");
	expect(commonJS.parsed).not.toBeInstanceOf(Rejection);
	expect(module.format).toBe("module");
	expect(module.parsed).not.toBeInstanceOf(Rejection);
});

// A dynamic import throws an error of the language when it runs, but a build can't leave a type.
test("reports a type that no format can have, though the CommonJS wrapper stops ahead of it", () => {
	const source = "await Promise.resolve();\nconst bad: = 3;\n";
	const goal = fileGoal("fixture.ts", undefined);
	const { parsed } = parseModuleGoal("fixture.ts", source, goal, new NameTable(0));
	expect(parsed).toMatchObject({ inTypes: true, start: source.indexOf("= 3") });
});

async function compareImage(files: Readonly<Record<string, string>>): Promise<void> {
	const directory = mkdtempSync(join(tmpdir(), "maligator-module-"));
	try {
		const entry = join(directory, "main.mjs");
		for (const [file, text] of Object.entries(files))
			writeFileSync(join(directory, file), text);
		const options = {
			entry,
			product: "portable",
			persistence: "off",
			schedule: { helpers: 1, coordinatorCompiles: false, spawn: "eager" },
		} as const;
		const candidate = join(directory, "candidate.image");
		const control = join(directory, "control.image");
		const trace = new Trace(true);
		await buildWithCandidate(
			{ ...options, output: candidate, store: `${candidate}.store` },
			trace,
		);
		await build({ ...options, output: control, store: `${control}.store` });
		expect(
			trace.frontend
				?.report()
				.jobs.some(
					({ participant, stats }) =>
						participant > 0 &&
						stats.grammar.some(({ cause }) => cause === "candidate-module"),
				),
		).toBe(true);
		expect(sha256(readFileSync(candidate))).toBe(sha256(readFileSync(control)));
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

test("links CommonJS re-exported names discovered by a candidate worker", async () => {
	await compareImage({
		"main.mjs": 'import { count } from "./forward.cjs";\nconsole.log(count);',
		"forward.cjs": 'module.exports = require("./leaf.cts");',
		"leaf.cts": "const count: number = 9; exports.count = count;",
	});
});

test("preserves live state shared across an ESM cycle", async () => {
	await compareImage({
		"main.mjs": 'import { count, set } from "./counter.mjs"; set(7); console.log(count);',
		"counter.mjs":
			'import { read } from "./reader.mjs"; export let count = 0; export function set(value) { count = value; return read(); }',
		"reader.mjs":
			'import { count } from "./counter.mjs"; export function read() { return count; }',
	});
});

test("rejects exports of absent bindings after reading the complete file", () => {
	const source = "{ const missing = 1; }\nexport { missing };";
	const parsed = parseProgram(source, {
		goal: "module",
		names: new NameTable(0),
	});
	expect(parsed).toMatchObject({ kind: "syntax", start: source.lastIndexOf("missing") });
});

/** One test for all files takes longer than a test may on the slowest host. */
const SOURCE_PARTS = [0, 1, 2, 3, 4, 5];

test.each(SOURCE_PARTS)("matches complete compiler source files, part %i", (part) => {
	const root = join(repositoryRoot, "src");
	const differences: Array<string> = [];
	let equal = 0;
	const files = readdirSync(root, { recursive: true, encoding: "utf8" })
		.filter((file) => /(?<!\.d)\.[cm]?[jt]s$/.test(file))
		.sort();
	for (const [index, file] of files.entries()) {
		if (index % SOURCE_PARTS.length !== part) continue;
		const source = readFileSync(join(root, file), "utf8");
		const id = `src/${file}`;
		const names = new NameTable(0);
		let candidate: ReturnType<typeof lowerCandidateModule>;
		try {
			candidate = lowerCandidateModule(
				id,
				"dependency",
				source,
				{ digest: sha256 },
				{ names },
			);
		} catch (error) {
			differences.push(`${file} candidate: ${String(error)}`);
			continue;
		}
		try {
			const control = lowerModuleDeclarations(id, "dependency", source, {
				digest: sha256,
			});
			const comparison = embeddedModuleComparison(source, candidate, control) ?? {
				candidate,
				control,
			};
			const actual = analyzeLoweredModule(comparison.candidate);
			const expected = analyzeLoweredModule(comparison.control);
			if (
				!isDeepStrictEqual(
					comparison.candidate.declarations,
					comparison.control.declarations,
				)
			)
				differences.push(`${file} declarations`);
			else if (!isDeepStrictEqual(comparison.candidate.inputs, comparison.control.inputs))
				differences.push(`${file} optimization inputs`);
			else if (candidate.describesCalls !== control.describesCalls)
				differences.push(`${file} call descriptions`);
			else if (differentAnswer()) differences.push(`${file} module name answers`);
			else if (
				!isDeepStrictEqual(candidate.createdRequireSites, control.createdRequireSites)
			)
				differences.push(`${file} createRequire sites`);
			else if (!isDeepStrictEqual(actual.outline, expected.outline))
				differences.push(`${file} outline`);
			else if (
				expected.outline.families.some(
					({ name }) => !isDeepStrictEqual(actual.family(name), expected.family(name)),
				)
			)
				differences.push(`${file} optimized families`);
			else equal++;

			function differentAnswer(): boolean {
				for (let index = 0; index < names.size; index++) {
					const name = names.text(index);
					if (
						!isDeepStrictEqual(candidate.moduleTarget(name), control.moduleTarget(name))
					)
						return true;
				}
				return false;
			}
		} catch (error) {
			differences.push(`${file} comparison: ${String(error)}`);
		}
	}
	expect(equal).toBeGreaterThan(0);
	expect(differences, `${equal} other files agree`).toEqual([]);
});

test("the key of an import attribute can be any string, and no loader takes this one", () => {
	const source = 'import "./tray.mjs" with { "\\ud800": "on" };';
	expect(
		parseProgram(source, { goal: "module", names: new NameTable(0) }),
	).not.toBeInstanceOf(Rejection);
	let diagnostics: CompileError["diagnostics"] = [];
	try {
		lowerCandidateModule("crate.mjs", "dependency", source, { digest: sha256 });
	} catch (error) {
		diagnostics = (error as CompileError).diagnostics;
	}
	expect(diagnostics).toMatchObject([
		{
			message: 'unsupported import attribute "\\ud800"',
			earlyError: { phase: "resolution" },
		},
	]);
});

test.each(["import", "export"])(
	"no built-in has a name for all it exports that an %s can ask for",
	(keyword) => {
		const lower = (name: string) =>
			lowerCandidateModule(
				"crate.mjs",
				"dependency",
				`${keyword} { ${name} as tool } from "node:path";`,
				{ digest: sha256 },
			);
		expect(() => lower('"*"')).toThrow('unsupported host export "*" from "node:path"');
		expect(lower('"sep"').inputs.imports).toEqual([]);
	},
);

test("only an eval in the file keeps an enum the call that it is written as", () => {
	const source =
		'var Size; (function (Size) { Size["Big"] = "big"; })(Size || (Size = {}));';
	const functionsOf = (text: string) =>
		compare(text, "dependency", { evalPolicy: true }).declarations.flatMap(
			({ families }) => [...families.keys()],
		);
	expect(functionsOf(source)).toEqual([MODULE_BODY]);
	expect(functionsOf(`${source} eval("Size");`)).toEqual([
		`${MODULE_BODY}/<function 1>`,
		MODULE_BODY,
	]);
});

test("an eval beside a constant is lowered again once that has another name", () => {
	const options: AnalyzeOptions = { ...analyzeOptions("module"), evalPolicy: true };
	const [first, second] = ["limit", "bound"].map((name) => {
		const source = `const ${name} = 1, value = eval("limit");`;
		const module = lowerCandidateModule("fixture.mjs", "dependency", source, options);
		return module.declarations.find(({ name }) => name === MODULE_BODY)!.identity;
	});
	expect(first).not.toBe(second);
});

/** How many items the array methods that go over all of them get to see while `run` runs. */
function itemsVisited(run: () => void): number {
	let visited = 0;
	const prototype = Array.prototype as unknown as Record<PropertyKey, unknown>;
	const methods = ["every", "some", "includes", "findIndex", "sort", Symbol.iterator];
	const originals = methods.map((method) => prototype[method] as () => unknown);
	for (const [index, method] of methods.entries())
		prototype[method] = function (
			this: Array<unknown>,
			question: unknown,
			second: unknown,
		): unknown {
			const isAsked = typeof question === "function" && method !== "sort";
			if (!isAsked) visited += this.length;
			const counted = (...item: Array<unknown>): unknown => {
				visited++;
				return Reflect.apply(question as () => unknown, second, item);
			};
			return Reflect.apply(originals[index]!, this, [
				isAsked ? counted : question,
				second,
			]) as unknown;
		};
	try {
		run();
	} finally {
		for (let index = 0; index < methods.length; index++)
			prototype[methods[index]!] = originals[index];
	}
	return visited;
}

const many = (count: number, write: (index: number) => string, between = "\n") =>
	Array.from({ length: count }, (_, index) => write(index)).join(between);

test.each<[string, (count: number) => string, AnalyzeOptions?]>([
	[
		"a wide export",
		(count) => `export const ${many(count, (at) => `v${at} = ${at}`, ", ")};`,
	],
	["a wide pattern", (count) => `var [${many(count, (at) => `v${at}`, ", ")}] = [];`],
	[
		"constants beside functions",
		(count) =>
			`import "./dep.mjs"; ${many(count, (at) => `const v${at} = ${at}; function f${at}() {}`)}`,
	],
	[
		"a script with a function that is replaced",
		(count) =>
			`${many(count, (at) => `function f${at}() { return import(name); }`)} function f0() {}`,
		{ script: "sloppy" },
	],
	[
		"enums beside functions",
		(count) =>
			many(
				count,
				(at) =>
					`function f${at}() {} var E${at} = (x => { x.Dark = "dark"; return x; })(E${at} || {});`,
			),
	],
	[
		"lookups beside imports",
		(count) =>
			many(
				count,
				(at) => `import "./d${at}.mjs"; process.getBuiltinModule("node:test");`,
			),
	],
	[
		"imports whose request is a variable",
		(count) => many(count, (at) => `import "./d${at}.mjs"; void import(name);`),
	],
	[
		"imports of one module",
		(count) => many(count, (at) => `import { x as v${at} } from "./dep.mjs";`),
	],
])(
	"looks at each part of %s a bounded number of times",
	(_shape, write, options = {}) => {
		const [few, more] = [40, 160].map((count) =>
			itemsVisited(() =>
				lowerCandidateModule("fixture.js", "dependency", write(count), options),
			),
		);
		expect(more! / few!).toBeLessThan(5);
	},
);

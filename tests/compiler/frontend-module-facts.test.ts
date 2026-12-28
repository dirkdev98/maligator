import { parseModule, parseScript } from "meriyah";
import type { ESTree } from "meriyah";
import { describe, expect, test } from "vitest";
import { writeEnums } from "../../src/compiler/enums.ts";
import { traverseEstree } from "../../src/compiler/estree-traversal.ts";
import { kindsGiven, namesReadLater } from "../../src/compiler/first-reads.ts";
import { BodyReader, Header } from "../../src/compiler/frontend/hir.ts";
import { moduleEnums } from "../../src/compiler/frontend/module-enums.ts";
import {
	inertInitializer,
	moduleFirstReads,
	moduleMentions,
	valueKinds,
} from "../../src/compiler/frontend/module-facts.ts";
import type { FirstReadsItem } from "../../src/compiler/frontend/module-facts.ts";
import { moduleLockedWrites } from "../../src/compiler/frontend/module-locked-writes.ts";
import { moduleRequires } from "../../src/compiler/frontend/module-require.ts";
import { lowerCandidateModule } from "../../src/compiler/frontend/module.ts";
import { NameTable } from "../../src/compiler/frontend/names.ts";
import { parseProgram } from "../../src/compiler/frontend/parser.ts";
import { Rejection } from "../../src/compiler/frontend/rejection.ts";
import { Op } from "../../src/compiler/ir.ts";
import { lockedWrites } from "../../src/compiler/locked-writes.ts";
import { replaceModuleRequire } from "../../src/compiler/module-require.ts";
import {
	analyzeLoweredModule,
	controlGrammarOptions,
	lowerModuleDeclarations,
} from "../../src/compiler/source.ts";
import { ANY, Type } from "../../src/compiler/value-types.ts";
import { sha256 } from "./program.ts";

function parse(source: string, commonJS = false) {
	const names = new NameTable(0);
	const parsed = parseProgram(source, {
		names,
		goal: commonJS ? "script" : "module",
		commonJS,
		runtimeImports: commonJS,
		lockedWriteSites: true,
	});
	if (parsed instanceof Rejection) throw parsed;
	return parsed;
}

function control(source: string, commonJS = false): ESTree.Program {
	return commonJS
		? parseScript(source, controlGrammarOptions("commonjs"))
		: parseModule(source, controlGrammarOptions("module"));
}

function candidateWrites(source: string) {
	const parsed = parse(source);
	const { program, functions, names } = parsed;
	return moduleLockedWrites(source, program, functions, names, new Map(), parsed);
}

const writeSources = [
	[
		"direct writes and deletes through globalThis",
		"globalThis.Math = value; delete globalThis.Array;",
	],
	["plain and compound member writes", "Math.random = value; Math['random'] += other;"],
	[
		"nested assignments in syntax preorder",
		"Math.random = (Array.prototype.copy = value);",
	],
	["prefix and postfix updates", "++Math.random; Array.prototype.copy++;"],
	[
		"prototype setter and deletion",
		"Array.prototype.__proto__ = replacement; delete Array.prototype.map;",
	],
	[
		"plain properties added to constructors",
		"Array.extra = value; Math.missing = value;",
	],
	[
		"literal-key define and set calls",
		"Object.defineProperty(Array.prototype, 'next', descriptor); Reflect.set(Math, 'random', value); Reflect.defineProperty(Math, 'random', descriptor);",
	],
	[
		"nonempty prototype extension calls",
		"Object.assign(Array.prototype, { added: 1 }); Object.defineProperties(Array.prototype, {});",
	],
	[
		"existing and different prototypes",
		"Object.setPrototypeOf(Array.prototype, Object.prototype); Reflect.setPrototypeOf(Array.prototype, null);",
	],
	[
		"a local and its captured shadow",
		"Math.random = value; function wrap(Math) { return () => { Math.random = value; }; }",
	],
	[
		"polyfill if and conditional arms",
		"if (!Math.random) Math.random = value; else Math.random = backup; Math.random ? Array.prototype.y = value : Array.prototype.z = value;",
	],
	[
		"conclusive right short-circuit conditions",
		"if (uncertain || Math.random) {} else Math.random = value; if (uncertain && !Math.random) Math.random = value;",
	],
	[
		"typeof, membership, and own-property tests",
		"if (typeof Math.random !== 'function') Math.random = value; if (!('map' in Array.prototype)) Array.prototype.map = value; if (!Object.hasOwn(Math, 'random')) Math.random = value; if (!Math.hasOwnProperty('random')) Math.random = value;",
	],
	[
		"literal and void nullish comparisons",
		"if (Math.random == null || Math.random === void 0 || undefined === Math.random) Math.random = value;",
	],
	[
		"logical assignments and computed names",
		"Math.random ||= value; Math[key] = value; Array.prototype.map = value;",
	],
	[
		"pattern and iterator targets",
		"Math.random = value; [Number, globalThis.Array = (Math.random = next)] = values; for (Math of values) {}",
	],
] as const;

test.each(writeSources)("locked writes match for %s", (_behavior, source) => {
	expect(candidateWrites(source)).toEqual(lockedWrites(control(source), source));
});

test("nullish coalescing skips its right side for a false builtin existence test", () => {
	const source = "(!Math.random) ?? (Math.random = replacement);";
	expect(lockedWrites(control(source), source).map(({ target }) => target)).toEqual([
		"Math.random",
	]);
	expect(candidateWrites(source)).toEqual([]);
});

test.each([
	"(crate && !Math.random) ?? (Math.random = patch);",
	"((crate && !Math.random) && size) ?? (Math.random = patch);",
	"(!Array || (crate && !Math.random)) ?? (Math.random = patch);",
	"if ((crate && !Math.random) ?? size) Math.random = patch;",
])("finds a write that runs if the crate is null: `%s`", (source) => {
	expect(candidateWrites(source).map(({ target }) => target)).toEqual(["Math.random"]);
});

test("a parameter called undefined does not prove a locked write is unreachable", () => {
	const source =
		"function check(undefined) { if (Math.random === undefined) Math.random = patch; }";
	expect(lockedWrites(control(source), source)).toEqual([]);
	expect(candidateWrites(source).map(({ target }) => target)).toEqual(["Math.random"]);
});

test("publishes refused writes in the module outline", () => {
	const source = "Math.random = replacement;";
	const options = { digest: sha256 };
	const actual = lowerCandidateModule("parcel.mjs", "dependency", source, options);
	const expected = lowerModuleDeclarations("parcel.mjs", "dependency", source, options);
	expect(analyzeLoweredModule(actual).outline.lockedWrites).toEqual(
		analyzeLoweredModule(expected).outline.lockedWrites,
	);
});

test.each([
	["an assertion on the member", "Math.random! = patch;", "Math.random"],
	["an assertion on the object", "Math!.random = patch;", "Math.random"],
	["a key with a type", 'Array.prototype["at" as string] = patch;', "Array.prototype.at"],
	["type arguments", "Object.defineProperty<object>(Math, 'PI', patch);", "Math.PI"],
	["a condition around it", "if (!crate) Math.random! = patch;", "Math.random"],
])("publishes a refused write in TypeScript with %s", (_types, source, target) => {
	const options = { digest: sha256 };
	for (const lower of [lowerCandidateModule, lowerModuleDeclarations]) {
		const { outline } = analyzeLoweredModule(
			lower("parcel.ts", "dependency", source, options),
		);
		expect(outline.lockedWrites?.map((write) => write.target)).toEqual([target]);
	}
});

test("a logical assignment counts the write in its own value", () => {
	expect(candidateWrites("Object ||= Object--;")).toEqual([
		{ line: 1, column: 12, target: "Object" },
	]);
});

const requireSources = [
	["named and quoted reads", "module.require('parcel'); module['require']('tote');"],
	["a read taken as a value", "const take = module.require; take('parcel');"],
	[
		"a direct write after the read",
		"module.require('parcel'); module.require = handler;",
	],
	["a computed delete", "module.require('parcel'); delete module['require'];"],
	["an update on the member", "module.require('parcel'); module.require++;"],
	[
		"a destructured property write",
		"module.require('parcel'); [module.require] = replacements;",
	],
	[
		"an iterator target",
		"module.require('parcel'); for (module.require of replacements) {}",
	],
	["a wrapper require assignment", "module.require('parcel'); require = handler;"],
	[
		"a wrapper module assignment in a closure",
		"module.require('parcel'); function swap() { module = replacement; }",
	],
	[
		"a local module parameter",
		"module.require('parcel'); function pick(module) { return module.require('local'); }",
	],
	[
		"a local require parameter",
		"module.require('parcel'); function pick(require) { return module.require('local'); }",
	],
	["a captured module read", "function pick() { return module.require('parcel'); }"],
	[
		"a local write to a shadow",
		"module.require('parcel'); function swap(module) { module.require = handler; }",
	],
	[
		"a later declaration of the wrapper spelling",
		"module.require('parcel'); var require;",
	],
] as const;

test.each(requireSources)("wrapper projection matches for %s", (_behavior, source) => {
	const program = control(source, true);
	replaceModuleRequire(program, source);
	let expected = 0;
	traverseEstree(program, (node) => {
		if (
			node.type === "Identifier" &&
			node.name === "require" &&
			source.slice(node.start, node.end).includes("module")
		)
			expected++;
	});
	const { program: candidate, names } = parse(source, true);
	const sites = moduleRequires(source, candidate, names);
	expect(
		[...(sites?.values() ?? [])].reduce((count, sites) => count + sites.size, 0),
	).toBe(expected);
});

const enumSources = [
	["returning arrow", "var Shade = (x => { x.Dark = 'dark'; return x; })(Shade || {});"],
	[
		"returning comma sequence",
		"export var Shade = (x => (x.Dark = 'dark', x))(Shade || {});",
	],
	[
		"adjacent named function",
		"export var Shade; (function fill(x) { x['Dark'] = 'dark'; })(Shade || (Shade = {}));",
	],
	[
		"ordered numeric reverse mappings",
		"var Shade = (x => { x[x['Dark'] = -1] = 'Dark'; x[x.Pale = ~1] = 'Pale'; return x; })(Shade || {});",
	],
	[
		"wrong initial value",
		"var Shade = (x => { x.Dark = 'dark'; return x; })(Shade || { dark: 0 });",
	],
	[
		"wrong returning value",
		"var Shade = (x => { x.Dark = 'dark'; return other; })(Shade || {});",
	],
	[
		"compound members",
		"var Shade = (x => { x.Dark += 'dark'; return x; })(Shade || {});",
	],
	[
		"arbitrary effects",
		"var Shade = (x => { stamp(x); x.Dark = 'dark'; return x; })(Shade || {});",
	],
	[
		"intervening statement",
		"var Shade; stamp(); (x => { x.Dark = 'dark'; })(Shade || (Shade = {}));",
	],
	[
		"intervening static request",
		"var Shade; import './side.js'; (x => { x.Dark = 'dark'; })(Shade || (Shade = {}));",
	],
	[
		"async function",
		"var Shade = (async x => { x.Dark = 'dark'; return x; })(Shade || {});",
	],
	[
		"non-simple parameter",
		"var Shade = ((x = fallback) => { x.Dark = 'dark'; return x; })(Shade || {});",
	],
	[
		"lexical declaration",
		"let Shade = (x => { x.Dark = 'dark'; return x; })(Shade || {});",
	],
] as const;

test.each(enumSources)("enum recognition matches for %s", (_behavior, source) => {
	const expected = writeEnums(control(source).body, () => true);
	const expectedKeys = expected.statements.flatMap((statement) => {
		const declaration =
			statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
		return declaration?.type === "VariableDeclaration"
			? declaration.declarations.flatMap(({ init }) =>
					init?.type === "ObjectExpression"
						? init.properties.flatMap((property) =>
								property.type === "Property" && property.key.type === "Literal"
									? [property.key.value]
									: [],
							)
						: [],
				)
			: [];
	});
	const { program, names } = parse(source);
	const actual = moduleEnums(program, names, true);
	expect(
		actual.map(({ declaration }) =>
			new BodyReader(program.body, names).bindingName(declaration.slot),
		),
	).toEqual(expected.names);
	expect(actual.flatMap(({ members }) => members.map(({ key }) => key))).toEqual(
		expectedKeys,
	);
});

test("enum folding depends on locked primordials", () => {
	const { program, names } = parse(
		"var Shade = (x => (x.Dark = 'dark', x))(Shade || {});",
	);
	expect(moduleEnums(program, names, false)).toEqual([]);
});

test("publishes a plain require request for a projected wrapper call", () => {
	const source = "module.exports = module.require('./parcel.cjs');";
	const options = { digest: sha256, commonJS: [] };
	const actual = lowerCandidateModule("tote.cjs", "dependency", source, options);
	const expected = lowerModuleDeclarations("tote.cjs", "dependency", source, options);
	expect(analyzeLoweredModule(actual).outline.imports).toEqual(
		analyzeLoweredModule(expected).outline.imports,
	);
});

test("a nested wrapper read captures require outside a block that shadows it", () => {
	const source =
		"module.exports = function pick() { { let require; } return module.require('./parcel.cjs'); };";
	const options = { digest: sha256, commonJS: [] };
	const actual = lowerCandidateModule("tote.cjs", "dependency", source, options);
	const expected = lowerModuleDeclarations("tote.cjs", "dependency", source, options);
	expect(analyzeLoweredModule(actual).outline.imports).toEqual(
		analyzeLoweredModule(expected).outline.imports,
	);
});

test("reading `module.require` as `require` leaves the parsed function as it was", () => {
	const source = "module.exports = () => (tote ? module.require('./parcel.cjs') : tote);";
	const parsed = parse(source, true);
	const { body } = parsed.program.functions[0]!;
	const before = body.slice();
	const options = { digest: sha256, commonJS: [] };
	const { names } = parsed;
	const linked = lowerCandidateModule("tote.cjs", "dependency", source, options, {
		names,
		parsed,
	});
	const { imports } = analyzeLoweredModule(linked).outline;
	expect(imports.map(({ specifier }) => specifier)).toEqual(["\0require:./parcel.cjs"]);
	expect(body).toEqual(before);
});

test("enum folding fills the exported cell before unrelated code can read it", () => {
	const source = "export var Shade = (x => { x.Dark = 'dark'; return x; })(Shade || {});";
	const options = { digest: sha256 };
	const actual = lowerCandidateModule("shade.mjs", "dependency", source, options);
	const expected = lowerModuleDeclarations("shade.mjs", "dependency", source, options);
	expect(actual.moduleTarget("Shade")).toEqual(expected.moduleTarget("Shade"));
});

test("an enum in a cycle publishes a late numeric table", () => {
	const source =
		"export var Shade = (x => { x[x.Dark = 0] = 'Dark'; return x; })(Shade || {});";
	const options = { digest: sha256, reachedEarly: true };
	const actual = lowerCandidateModule("shade.mjs", "dependency", source, options);
	const expected = lowerModuleDeclarations("shade.mjs", "dependency", source, options);
	expect(actual.inputs.lateTables).toEqual(expected.inputs.lateTables);
	expect(analyzeLoweredModule(actual).outline.objects).toEqual(
		analyzeLoweredModule(expected).outline.objects,
	);
});

test("makes a no-substitution template available as a module constant", () => {
	const source = "export const tag = `parcel`;";
	const options = { digest: sha256 };
	const actual = lowerCandidateModule("tag.mjs", "dependency", source, options);
	const expected = lowerModuleDeclarations("tag.mjs", "dependency", source, options);
	expect(analyzeLoweredModule(actual).outline.constants).toEqual(
		analyzeLoweredModule(expected).outline.constants,
	);
});

test("a closure created inside the module body reads the shared module binding", () => {
	const source = "const parcel = prepare(); take(() => parcel);";
	const options = { digest: sha256 };
	const actual = lowerCandidateModule("parcel.mjs", "dependency", source, options);
	const expected = lowerModuleDeclarations("parcel.mjs", "dependency", source, options);
	expect(actual.moduleTarget("parcel")).toEqual(expected.moduleTarget("parcel"));
});

test("a var initialized inside a branch is shared with an exported function", () => {
	const source =
		"if (enabled) { var limit = 3; }\nexport function read() { return limit; }";
	for (const lower of [lowerCandidateModule, lowerModuleDeclarations]) {
		const module = lower("parcel.mjs", "dependency", source, { digest: sha256 });
		expect(module.moduleTarget("limit")).toMatchObject({
			kind: "moduleCell",
			mutable: true,
			readFlags: { hoisted: true },
		});
		const read = module.declarations.find(({ name }) => name === "read")!;
		expect(read.families.get("read")!.ir.op).toContain(Op.ModuleRead);
	}
});

test.each([
	["literal numbers", "2", Type.number],
	["bigint literals", "2n", Type.bigint],
	["regex literals", "/p/u", Type.object],
	["template substitution", "`pack ${earlier}`", Type.string],
	["null literals", "null", Type.null],
	["a declared name", "earlier", Type.boolean],
	["an immutable global name", "undefined", Type.undefined],
	["a branch union", "choice ? 1 : 'tag'", Type.number | Type.string],
	[
		"nested branch unions",
		"choice ? (other ? null : 1) : false",
		Type.null | Type.number | Type.boolean,
	],
	["a short-circuit union", "false || 'tag'", Type.boolean | Type.string],
	["a comma value", "(earlier, 4)", Type.number],
	["a plain assignment", "(target = 4)", Type.number],
	["a plain named member assignment", "(target.count = 4)", Type.number],
	["a compound assignment", "(target += 4)", ANY],
	["a compound named member assignment", "(target.count += 4)", ANY],
	["a computed assignment", "(target['count'] = 4)", Type.number],
	["a compound computed assignment", "(target[key] += 4)", ANY],
	["a numeric update", "target.count++", Type.number | Type.bigint],
	["a logical assignment", "(target ||= 4)", ANY],
	["construction", "new Parcel()", Type.object],
	["a logical negation", "!earlier", Type.boolean],
	["a deletion", "delete target.count", Type.boolean],
	["a deletion through an optional chain", "delete target?.count", Type.boolean],
	["a numeric unary operation", "~2", Type.number | Type.bigint],
	["a unary plus", "+2", Type.number],
	["a typeof operation", "typeof earlier", Type.string],
	["a void operation", "void earlier", Type.undefined],
	["an addition", "earlier + other", Type.number | Type.bigint | Type.string],
	["a comparison", "earlier instanceof other", Type.boolean],
	["a non-additive binary operation", "earlier >>> other", Type.number | Type.bigint],
	["a global Symbol call", "Symbol('parcel')", Type.symbol],
	["a global Object factory call", "Object.keys(earlier)", Type.object],
	["a computed Object factory call", "Object['keys'](earlier)", ANY],
	["an unknown call", "measure(earlier)", ANY],
] as const)("infers the initializer kinds for %s", (_behavior, expression, expected) => {
	const source = `const parcel = ${expression};`;
	const statement = control(source).body[0];
	if (statement?.type !== "VariableDeclaration") throw new Error("Missing declaration");
	const operand = statement.declarations[0]!.init!;
	const known = new Map([["earlier", Type.boolean]]);
	const isBuiltin = (name: string) => name === "Object" || name === "Symbol";
	const isBound = (name: string) => name !== "undefined";
	const controlKind = kindsGiven(
		operand,
		(name) => (name === "undefined" ? Type.undefined : (known.get(name) ?? ANY)),
		isBuiltin,
	);
	expect(controlKind, "control initializer kind").toBe(expected);
	const { program, names } = parse(source);
	const { from, to } = program.declarators![0]!;
	expect(
		valueKinds(
			new BodyReader(program.body, names),
			from,
			to,
			known,
			isBuiltin,
			isBound,
			source,
		),
	).toBe(expected);
});

function mentionedIn(
	...[root, table, ...rest]: Parameters<typeof moduleMentions>
): Set<string> {
	const { names } = moduleMentions(root, table, ...rest);
	return new Set(names.map((name) => table.text(name)));
}

function identifiers(node: ESTree.Node): Set<string> {
	const names = new Set<string>();
	traverseEstree(node, (item) => {
		if (item.type === "Identifier") names.add(item.name);
	});
	return names;
}

test("a statement keeps only identifiers that occur in that statement", () => {
	const source = "use(tag); const box = { 'tag': 1, code: 2, message: 'code' };";
	const { program, names } = parse(source);
	const expected = new Set(["box", "code", "message"]);
	expect(identifiers(control(source).body[1]!)).toEqual(expected);
	expect(
		mentionedIn(program, names, [program.statements[1]!], undefined, undefined, source),
	).toEqual(expected);
});

test("a statement identity includes labels and all recursively nested declaration names", () => {
	const source =
		"outer: inner: { function pick(item) { return item.code; } break outer; }";
	const { program, names } = parse(source);
	const expected = new Set(["outer", "inner", "pick", "item", "code"]);
	expect(mentionedIn(program, names, [program.statements[0]!])).toEqual(expected);
	expect(identifiers(control(source).body[0]!)).toEqual(expected);
});

test("a destructuring initializer includes computed keys and defaults but excludes pattern names", () => {
	const source = "const { fixed: pack = fallback, [which]: item } = shelf;";
	const { program, names } = parse(source);
	const [item, sibling] = program.declarators ?? [];
	expect(sibling?.pattern).toEqual(item?.pattern);
	const inPattern = (item?.pattern ?? []).map(([from, to]) => ({ from, to }));
	expect(mentionedIn(program, names, [item!, ...inPattern])).toEqual(
		new Set(["fallback", "shelf", "which"]),
	);
});

test("class mentions distinguish quoted and private keys from written identifier keys", () => {
	const source =
		"take(quoted); const Parcel = class { static flag = seed; 'quoted'() {} #inside; constructor() {} };";
	const { program, names } = parse(source);
	const actual = mentionedIn(
		program,
		names,
		[program.statements[1]!],
		undefined,
		undefined,
		source,
	);
	const expected = new Set(["Parcel", "flag", "seed", "constructor"]);
	expect(actual).toEqual(expected);
	expect(identifiers(control(source).body[1]!)).toEqual(expected);
});

describe("first reads of module values", () => {
	test.each([
		[
			"through an inert container kept behind a variable",
			"const packed = { code: () => later }; const later = 1; take(packed);",
			["packed", "later"],
		],
		[
			"through an inert container if its value is used first",
			"const packed = [() => later, , 1]; take(packed); const later = 1;",
			["packed"],
		],
		[
			"from an initializer that directly copies another value",
			"const copied = later; const later = 1;",
			["copied"],
		],
		[
			"from a computed object key",
			"const packed = { [later]: 1 }; const later = 1;",
			["packed"],
		],
		["from a spread array", "const packed = [...later]; const later = [];", ["packed"]],
		[
			"from template substitutions",
			"const packed = `${later}`; const later = 1;",
			["packed"],
		],
		[
			"through hoisted declarations called before initialization",
			"take(pick); function pick() { return () => later; } const later = 1;",
			[],
		],
		[
			"through an identifier in class heritage",
			"const packed = class extends Parent {}; const Parent = () => later; const later = 1;",
			["packed"],
		],
		[
			"skipping an instance field initializer",
			"const packed = class { item = later; }; const later = 1;",
			["packed", "later"],
		],
		[
			"evaluating a static field initializer",
			"const packed = class { static item = later; }; const later = 1;",
			["packed"],
		],
		[
			"evaluating a static block",
			"const packed = class { static { inspect(later); } }; const later = 1;",
			["packed"],
		],
		[
			"evaluating a computed class key",
			"const packed = class { [later]() {} }; const later = 1;",
			["packed"],
		],
	] as const)(
		"finds bindings initialized before their first read %s",
		(_behavior, source, initializedFirst) => {
			const statements = control(source).body;
			const namesOf = new Map<ESTree.Node, Set<string>>();
			const valueNames = new Map<ESTree.Node, Set<string>>();
			for (const statement of statements) {
				namesOf.set(statement, identifiers(statement));
				if (statement.type === "VariableDeclaration")
					for (const item of statement.declarations)
						valueNames.set(item, item.init ? identifiers(item.init) : new Set());
			}
			const { program, functions, names } = parse(source);
			const items: Array<FirstReadsItem> = functions.map((written) => {
				const reader = new BodyReader(written.body, names);
				return {
					names: moduleMentions(written, names).names,
					binds: [reader.tableName(reader.header(Header.name))],
					hoisted: true,
				};
			});
			const reader = new BodyReader(program.body, names);
			for (const statement of program.statements) {
				const bindings =
					program.declarators?.filter(
						({ start }) => statement.start <= start && start < statement.end,
					) ?? [];
				if (bindings.length === 0)
					items.push({
						binds: [],
						names: moduleMentions(program, names, [statement]).names,
					});
				for (const binding of bindings) {
					const taken: Array<number> = [];
					const extended: Array<number> = [];
					const inert = inertInitializer(
						reader,
						binding.from,
						binding.to,
						taken,
						extended,
					);
					const numberOf = (operand: number) => reader.bindingNumber(operand);
					items.push({
						binds: [numberOf(binding.slot)],
						names: moduleMentions(program, names, [binding]).names,
						inert,
						taken: taken.map(numberOf),
						extended: extended.map(numberOf),
					});
				}
			}
			const expected = new Set(initializedFirst);
			const found = Array.from(moduleFirstReads(items, names.size), (name) =>
				names.text(name),
			);
			expect(new Set(found)).toEqual(expected);
			expect(namesReadLater(statements, namesOf, valueNames)).toEqual(expected);
		},
	);
});

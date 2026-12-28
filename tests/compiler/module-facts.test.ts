import { describe, expect, test } from "vitest";
import { analyzeLoweredModule, openModule } from "../../src/compiler/analyzed-module.ts";
import { BodyReader, Header } from "../../src/compiler/frontend/hir.ts";
import {
	functionMentions,
	inertInitializer,
	moduleFirstReads,
	moduleMentions,
	valueKinds,
} from "../../src/compiler/frontend/module-facts.ts";
import type { FirstReadsItem } from "../../src/compiler/frontend/module-facts.ts";
import { moduleLockedWrites } from "../../src/compiler/frontend/module-locked-writes.ts";
import { lowerModule } from "../../src/compiler/frontend/module.ts";
import { NameTable } from "../../src/compiler/frontend/names.ts";
import { parseProgram } from "../../src/compiler/frontend/parser.ts";
import { Rejection } from "../../src/compiler/frontend/rejection.ts";
import { Op } from "../../src/compiler/ir.ts";
import { ANY, Type } from "../../src/compiler/value-types.ts";
import { sha256 } from "./program.ts";

function parse(source: string, commonJS = false) {
	const names = new NameTable(0);
	const parsed = parseProgram(source, {
		names,
		goal: commonJS ? "script" : "module",
		commonJS,
		runtimeImports: commonJS,
	});
	if (parsed instanceof Rejection) throw parsed;
	return parsed;
}

function lockedWrites(source: string) {
	const { program, functions, names } = parse(source);
	return moduleLockedWrites(source, program, functions, names, new Map());
}

test.each([
	"(!Math.random) ?? (Math.random = replacement);",
	"(Array && !Math.random) ?? (Math.random = replacement);",
	"(!Math.random && crate) ?? (Math.random = replacement);",
	"(typeof Math == 0 && crate) ?? (Math.random = replacement);",
])("a non-nullish left side skips a locked write in `%s`", (source) => {
	expect(lockedWrites(source)).toEqual([]);
});

test.each([
	"(crate && !Math.random) ?? (Math.random = patch);",
	"((crate && !Math.random) && size) ?? (Math.random = patch);",
	"(!Array || (crate && !Math.random)) ?? (Math.random = patch);",
	"if ((crate && !Math.random) ?? size) Math.random = patch;",
])("finds a write that runs if the crate is null: `%s`", (source) => {
	expect(lockedWrites(source).map(({ target }) => target)).toEqual(["Math.random"]);
});

test("a parameter called undefined does not prove a locked write is unreachable", () => {
	const source =
		"function check(undefined) { if (Math.random === undefined) Math.random = patch; }";
	expect(lockedWrites(source).map(({ target }) => target)).toEqual(["Math.random"]);
});

test.each([
	["an assertion on the member", "Math.random! = patch;", "Math.random"],
	["an assertion on the object", "Math!.random = patch;", "Math.random"],
	["a key with a type", 'Array.prototype["at" as string] = patch;', "Array.prototype.at"],
	["type arguments", "Object.defineProperty<object>(Math, 'PI', patch);", "Math.PI"],
	["a condition around it", "if (!crate) Math.random! = patch;", "Math.random"],
])("publishes a refused write in TypeScript with %s", (_types, source, target) => {
	const options = { digest: sha256 };
	{
		const { outline } = analyzeLoweredModule(
			lowerModule("parcel.ts", "dependency", source, options),
		);
		expect(outline.lockedWrites?.map((write) => write.target)).toEqual([target]);
	}
});

test("a logical assignment counts the write in its own value", () => {
	expect(lockedWrites("Object ||= Object--;")).toEqual([
		{ line: 1, column: 12, target: "Object" },
	]);
});

test("enum folding publishes the exported member before the module runs", () => {
	const source = "export var Shade = (x => { x.Dark = 'dark'; return x; })(Shade || {});";
	const module = lowerModule("shade.mjs", "dependency", source, { digest: sha256 });
	expect(analyzeLoweredModule(module).outline.objects).toMatchObject([
		{
			name: "Shade",
			early: true,
			fields: [["Dark", { kind: "literal", value: { kind: "string", value: "dark" } }]],
		},
	]);
});

test.each([
	["a call in the body", "x => { x.stamp(); x.Dark = 'dark'; return x; }"],
	["a compound assignment", "x => { x.Dark += 'dark'; return x; }"],
	["an async initializer", "async x => { x.Dark = 'dark'; return x; }"],
])("keeps the enum initializer call with %s", (_, initializer) => {
	const source = `export var Shade = (${initializer})(Shade || {});`;
	const module = lowerModule("shade.mjs", "dependency", source, { digest: sha256 });
	const body = module.declarations.find(({ name }) => name === "<module>")!;
	const { ir } = body.families.get(body.name)!;
	expect(ir.op.some((op) => op === Op.Call || op === Op.CallValue)).toBe(true);
});

test.each([
	["a nested block", "x => { { x.Dark = 'dark'; } return x; }"],
	["an empty statement", "x => { x.Dark = 'dark'; ; return x; }"],
])("folds an enum initializer with %s, which does nothing else", (_, initializer) => {
	const source = `export var Shade = (${initializer})(Shade || {});`;
	const module = lowerModule("shade.mjs", "dependency", source, { digest: sha256 });
	expect(analyzeLoweredModule(module).outline.objects).toMatchObject([
		{ name: "Shade", fields: [["Dark", { value: { value: "dark" } }]] },
	]);
});

test("an enum in a cycle publishes a late numeric table", () => {
	const source =
		"export var Shade = (x => { x[x.Dark = 0] = 'Dark'; return x; })(Shade || {});";
	const actual = openModule("shade.mjs", "dependency", source, { digest: sha256 }).place({
		reachedEarly: true,
	});
	expect(actual.outline.objects).toContainEqual(
		expect.objectContaining({ name: "Shade", late: true }),
	);
});

test("makes a no-substitution template available as a module constant", () => {
	const source = "export const tag = `parcel`;";
	const options = { digest: sha256 };
	const actual = lowerModule("tag.mjs", "dependency", source, options);
	expect(analyzeLoweredModule(actual).outline.constants).toContainEqual(
		expect.objectContaining({
			name: "tag",
			expression: { kind: "literal", value: { kind: "string", value: "parcel" } },
		}),
	);
});

test("a closure created inside the module body reads the shared module binding", () => {
	const source = "const parcel = prepare(); take(() => parcel);";
	const options = { digest: sha256 };
	const actual = lowerModule("parcel.mjs", "dependency", source, options);
	expect(actual.moduleTarget("parcel")).toMatchObject({ kind: "moduleCell" });
});

test("a var initialized inside a branch is shared with an exported function", () => {
	const source =
		"if (enabled) { var limit = 3; }\nexport function read() { return limit; }";
	{
		const module = lowerModule("parcel.mjs", "dependency", source, {
			digest: sha256,
		});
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
	const known = new Map([["earlier", Type.boolean]]);
	const isBuiltin = (name: string) => name === "Object" || name === "Symbol";
	const isBound = (name: string) => name !== "undefined";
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

describe("what code of a module uses from outside of it", () => {
	const textOf = (names: ReadonlyArray<number>, table: NameTable) =>
		names.map((name) => table.text(name)).sort();

	test.each([
		["a member", "crate.status", ["crate"]],
		["a key", "({ status: 1, 'crate': 2 })", []],
		["a shorthand property", "({ status })", ["status"]],
		["an assignment to a member", "crate.status = size", ["crate", "size"]],
		["a label", "{ status: for (;;) break status }", []],
		["a string", "'status'", []],
		["a parameter", "((status) => status)", []],
		["a variable of a function", "() => { let status; status = size }", ["size"]],
		["a variable of a block", "{ let status = size; status++ }", ["size"]],
		["a caught error", "try { size() } catch (status) { status }", ["size"]],
		["a function in it", "() => () => status", ["status"]],
		["a computed key", "crate[status]", ["crate", "status"]],
		[
			"a pattern",
			"{ let { status: { size }, [crate]: kind = 1 } = box }",
			["box", "crate"],
		],
		[
			"a class",
			"(class status { static size = crate; #size = 1; status() {} })",
			["crate"],
		],
		["`typeof`", "typeof status", ["status"]],
		["`import.meta`", "() => { import.meta }", []],
	])("is the same in a function and beside one: %s", (_, code, expected) => {
		const beside = parse(code);
		const { statements } = beside.program;
		const mentions = moduleMentions(beside.program, beside.names, statements);
		expect(textOf(mentions.names, beside.names)).toEqual(expected);

		const inside = parse(`function read() { ${code} }`);
		const [read] = inside.functions;
		expect(textOf(functionMentions(read!, inside.names).names, inside.names)).toEqual(
			expected,
		);
	});

	test("is only that of the statement asked for", () => {
		const { program, names } = parse("use(tag); const box = { tag: code };");
		const { names: found } = moduleMentions(program, names, [program.statements[1]!]);
		expect(textOf(found, names)).toEqual(["box", "code"]);
	});

	test("has of a destructuring initializer the computed keys and defaults", () => {
		const source = "const { fixed: pack = fallback, [which]: item } = shelf;";
		const { program, names } = parse(source);
		const [item, sibling] = program.declarators ?? [];
		expect(sibling?.pattern).toEqual(item?.pattern);
		const inPattern = (item?.pattern ?? []).map(([from, to]) => ({ from, to }));
		const { names: found } = moduleMentions(program, names, [item!, ...inPattern]);
		expect(textOf(found, names)).toEqual(["fallback", "shelf", "which"]);
	});

	test.each([
		["an assignment", "status = 1", ["status"]],
		["an update in a function in it", "() => status++", ["status"]],
		["an assignment to a member", "status.size = 1", []],
		["an assignment to a variable of its own", "{ let status; status = size }", []],
		["an assignment to a variable of one in it", "(status) => { status = size }", []],
	])("says which names a function assigns: %s", (_, code, expected) => {
		const { functions, names } = parse(`function write() { ${code} }`);
		expect(textOf(functionMentions(functions[0]!, names).writes ?? [], names)).toEqual(
			expected,
		);
	});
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
			const { program, functions, names } = parse(source);
			const items: Array<FirstReadsItem> = functions.map((written) => {
				const reader = new BodyReader(written.body, names);
				return {
					names: functionMentions(written, names).names,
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
		},
	);
});

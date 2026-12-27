import { expect, test, vi } from "vitest";
import { PositionName } from "../../src/compiler/abi.ts";
import { isCompileError } from "../../src/compiler/diagnostics.ts";
import { outerNames } from "../../src/compiler/frontend/hir.ts";
import { lowerFunction } from "../../src/compiler/frontend/lower.ts";
import { Op } from "../../src/compiler/ir.ts";
import { locate } from "../../src/compiler/lowered-declaration.ts";
import * as moduleNames from "../../src/compiler/module-names.ts";
import type { ModuleTarget } from "../../src/compiler/module-names.ts";
import { lineStarts } from "../../src/compiler/source-locations.ts";
import { verifySsa } from "../../src/compiler/verify-ssa.ts";
import {
	candidateModule,
	controlModule,
	evaluated,
	loweredByCandidate,
	loweredByControl,
	MODULE,
	parsed,
} from "./frontend-testing.ts";

function namedSites(
	source: string,
	sites: ReadonlyMap<number, string | undefined>,
	order: "source" | "recorded" = "source",
): Array<string> {
	const lines = lineStarts(source);
	const entries = [...sites];
	if (order === "source") entries.sort(([left], [right]) => left - right);
	return entries.map(([offset, name]) => {
		const { line, column } = locate(lines, offset);
		return `${line}:${column + 1} ${name}`;
	});
}

test.each([
	["named members", "a.b(1); a.b.c()", ["1:22 a.b", "1:32 a.b.c"]],
	[
		"computed members",
		'a[b](1); a["b"](); a["b c"](); a[0](1, b)',
		["1:24 a[b]", "1:35 a.b", "1:47 a.b c", "1:55 a[0]"],
	],
	["returned functions", "a(1)(2)(3)", ["1:20 a", "1:24 a(...)", "1:27 a(...)(...)"]],
	[
		"nested arguments and chained members",
		"a.b(1).c(a.d(b)).e()",
		["1:22 a.b", "1:27 a.b(...).c", "1:31 a.d", "1:37 a.b(...).c(...).e"],
	],
	[
		"computed links with calls in the arguments",
		"a[b](1)[0](a[b](2))[b]()",
		["1:24 a[b]", "1:30 a[b](...)[0]", "1:35 a[b]", "1:42 a[b](...)[0](...)[b]"],
	],
	[
		"grouped references and values",
		"(a)(1); (a.b)(1); (a[b])(1); (a + b)(1); (a = b)(1)",
		["1:21 a", "1:31 a.b", "1:44 a[b]", "1:56 (a + b)", "1:68 a"],
	],
	[
		"constructor arguments and constructed receivers",
		"new a.b(1); new a(b(1)); new (a(b))(1); (new a)(1); new a.b(1).c(2)",
		["1:38 b", "1:50 a", "1:67 (intermediate value)", "1:83 (intermediate value).c"],
	],
	[
		"specialized method calls",
		"a.exec(b); a.b().test(1); (a.c).charCodeAt(b)",
		["1:22 a.exec", "1:33 a.b", "1:37 a.b(...).test", "1:52 a.c.charCodeAt"],
	],
	[
		"optional links and optional calls",
		"a?.b(1)?.c?.(2)?.[b](3); a?.(1)?.(2)",
		[
			"1:23 a?.b",
			"1:29 a?.b(...)?.c",
			"1:40 a?.b(...)?.c(...)?.[b]",
			"1:45 a",
			"1:53 a(...)",
		],
	],
	[
		"calls through grouped optional chains and branch values",
		"(a?.b).c(); (a?.())(); (a && b)(); (a ? b : a)(); (a, b)(); (a &&= b)()",
		[
			"1:27 (intermediate value).c",
			"1:33 a",
			"1:39 (intermediate value)",
			"1:51 (a && b)",
			"1:66 (intermediate value)(intermediate value)(intermediate value)",
			"1:76 (a , b)",
			"1:89 a",
		],
	],
	[
		"loop and conditional calls",
		"if (a(1)) for (b(2); b.c(3); b(4)) while (a.b(5)) b(a ? a(6) : b(7), a && b(8))",
		[
			"1:24 a",
			"1:35 b",
			"1:43 b.c",
			"1:49 b",
			"1:64 a.b",
			"1:70 b",
			"1:76 a",
			"1:83 b",
			"1:94 b",
		],
	],
] as const)("names calls at their diagnostic positions for %s", (_, body, expected) => {
	const source = `function f(a, b) { ${body} }`;
	for (const lower of [loweredByCandidate, loweredByControl]) {
		const [fn] = lower(source);
		expect(namedSites(source, fn!.names[PositionName.called])).toEqual(expected);
	}
});

test.each([
	["a call", "a()`x`", ["1:20 a", "1:23 a(...)"]],
	["another tag", "a`x``y`", ["1:20 a", "1:24 a(...)"]],
	["a property of what a call returns", "a().b`x`", ["1:20 a", "1:25 a(...).b"]],
] as const)("names a tag at its template behind %s", (_, body, expected) => {
	const source = `function f(a, b) { ${body} }`;
	const { names } = candidateModule(source).declarations.find(({ name }) => name === "f")!;
	expect(namedSites(source, names[PositionName.called])).toEqual(expected);
});

test("names calls through this and new.target", () => {
	const source = "function f() { this.run(); this(); new.target(); }";
	const expected = ["1:21 this.run", "1:32 this", "1:46 .new.target"];
	for (const lower of [loweredByCandidate, loweredByControl])
		expect(namedSites(source, lower(source)[0]!.names[PositionName.called])).toEqual(
			expected,
		);
});

test("keeps the call names inside nested blocks, class code and closures", () => {
	const source =
		"function f(ready, show) { if (ready) { show(() => { class Parcel { static { show({ [ready]: () => show(ready) }); } } }); } }";
	const expected = ["1:40 show", "1:77 show", "1:99 show"];
	for (const lower of [loweredByCandidate, loweredByControl])
		expect(namedSites(source, lower(source)[0]!.names[PositionName.called])).toEqual(
			expected,
		);
});

const longCases = [
	[
		".property",
		`o${".property".repeat(26)}.prop`,
		(tail: unknown) => ({ property: tail }),
	],
	["[0]", `o${"[0]".repeat(79)}[0`, (tail: unknown) => [tail]],
	[
		".method()",
		`o${".method(...)".repeat(19)}.method(...`,
		(tail: unknown) => ({ method: () => tail }),
	],
	[" + o", `(o${" + o".repeat(59)}  `, (value: unknown) => value],
	[" && o", `(o${" && o".repeat(47)} & `, (value: unknown) => value],
	[", o", `(o${" , o".repeat(59)} ,`, (value: unknown) => value],
] as const;

test.each(longCases)(
	"cuts the name of a long %s callee at 240 characters",
	(link, short, wrap) => {
		const callee = `(o${link.repeat(100)})`;
		const operand = Array.from({ length: 100 }).reduce<unknown>((tail) => wrap(tail), 1);
		for (const lower of [loweredByCandidate, loweredByControl]) {
			const call = `function f(o) { return ${callee}() }`;
			const [calling] = lower(call);
			const site =
				link === ".property" ? call.lastIndexOf("property") : call.lastIndexOf("()");
			expect(calling!.names[PositionName.called].get(site)).toBe(short);
			const [constructing] = lower(`function f(o) { return new ${callee}; }`);
			expect(() => evaluated(constructing!, [operand])).toThrow(
				`${short} is not a constructor`,
			);
		}
	},
);

test("cuts the array callee name before the closing bracket", () => {
	const first = JSON.stringify("item".repeat(59));
	const source = `function collect() { return [${first},"tail"].serve(); }`;
	const expected = [`1:277 ["${"item".repeat(59)}",`];
	for (const lower of [loweredByCandidate, loweredByControl]) {
		expect(namedSites(source, lower(source)[0]!.names[PositionName.called])).toEqual(
			expected,
		);
	}
});

test.each([
	["text()", "1:47 text"],
	["...[text()]", "1:51 text"],
])(
	"records a guarded method's diagnostic name ahead of the name in %s",
	(argument, inner) => {
		const source = `function matches(text) { return /parcel/.test(${argument}); }`;
		for (const lower of [loweredByCandidate, loweredByControl])
			expect(
				namedSites(source, lower(source)[0]!.names[PositionName.called], "recorded"),
			).toEqual(["1:42 /parcel/.test", inner]);
	},
);

test.each([
	[
		'(await import("./catalog.js")).items.find(() => true)',
		"1:92 (intermediate value).items.find",
	],
	["import(request).then(done)", "1:71 import(request).then"],
	["import.meta.url.trim()", "1:71 (intermediate value).url.trim"],
])("renders the diagnostic callee for %s", (value, expected) => {
	const source = `export async function collect(request, done) { return ${value}; }`;
	for (const lower of [candidateModule, controlModule]) {
		const fn = lower(source).declarations.find(({ name }) => name === "collect");
		expect(namedSites(source, fn!.names[PositionName.called])).toEqual([expected]);
	}
});

const typescript = { ...MODULE, dialect: "typescript" } as const;
const typescriptFile = { id: "parcel.ts" };

test.each([
	[
		"function collect(rows: unknown[], use: Function) { for (const item of (rows ?? []) as Array<unknown>) use(item); }",
		"1:72 (rows ?? [])",
	],
	[
		`function collect(rows: unknown, append: (value: unknown) => void) {
		for (const item of (rows ?? []) as Array<unknown>) append(item);
	}`,
		"2:23 (rows ?? [])",
	],
])("locates a grouped iterable before its erased assertion in %s", (source, expected) => {
	for (const lower of [candidateModule, controlModule]) {
		const fn = lower(source, typescript, typescriptFile).declarations.find(
			({ name }) => name === "collect",
		);
		expect(namedSites(source, fn!.names[PositionName.iterated])).toEqual([expected]);
	}
});

function locationsOf(source: string, operation: number) {
	return [candidateModule, controlModule].map((lower) => {
		const { declarations, inputs } = lower(source, typescript, typescriptFile);
		const fn = declarations.find(({ name }) => name === "read" || name === "make")!;
		const { ir } = fn.families.get(fn.name)!;
		return [...ir.op].flatMap((op, index) => {
			if (op !== operation) return [];
			const { line, column } = locate(inputs.lineStarts, ir.position[index]!);
			return [`${line}:${column + 1}`];
		});
	});
}

test("locates a generic arrow closure at its surviving opening parenthesis", () => {
	const source = "function make(value: number) { return <T>(item: T) => [item, value]; }";
	for (const sites of locationsOf(source, Op.Closure)) expect(sites).toEqual(["1:42"]);
});

test.each([
	["(item as Record<string, unknown>)", "1:44"],
	["item!", "1:43"],
])(
	"locates an optional access just after the surviving value of %s",
	(target, expected) => {
		const source = `function read(item: unknown) { return ${target}?.field === "ready"; }`;
		for (const sites of locationsOf(source, Op.IsNullish))
			expect(sites).toEqual([expected]);
	},
);

const before =
	"const late = 1; function callee() {} function hoisted() {} let own; const known = 2; ";
const targets: Readonly<Record<string, ModuleTarget>> = {
	late: { kind: "constant", early: false },
	callee: { kind: "family", family: "callee", early: false, immutable: true },
	hoisted: { kind: "family", family: "hoisted", early: true, immutable: false },
	own: { kind: "moduleLexical" },
	known: { kind: "constant", early: true },
};
const targetOf = (name: string) => targets[name] ?? moduleNames.GLOBAL_MODULE_TARGET;

function rejectionAt(column: number, message: string): string {
	const name = /`([^`]+)`/u.exec(message)?.[1];
	return `1:${column} ${name}`;
}

function controlRejections(source: string): Array<string> {
	const project = vi
		.spyOn(moduleNames, "projectModuleTarget")
		.mockImplementation(targetOf);
	try {
		controlModule(source, MODULE, { before });
		return [];
	} catch (error) {
		if (!isCompileError(error)) throw error;
		return error.diagnostics.map(({ column, message }) => rejectionAt(column, message));
	} finally {
		project.mockRestore();
	}
}

function candidateRejections(source: string): Array<string> {
	const { functions, names } = parsed(source);
	const written = functions[0]!;
	const reports: Array<string> = [];
	const { families } = lowerFunction(written, names, {
		family: "f",
		origin: before.length,
		exported: false,
		fixedBuiltins: true,
		script: false,
		createdRequires: new Map(),
		answers: outerNames(written.body, names).map(targetOf),
		reject: (offset, message) => reports.push(rejectionAt(offset + 1, message)),
	});
	for (const { ir } of families.values()) verifySsa(ir);
	return reports;
}

test.each([
	["a read", "return late", ["1:109 late"]],
	[
		"a read after an earlier constant",
		"return known + (late) - own",
		["1:118 late", "1:126 own"],
	],
	["a typeof operand", "return typeof late + typeof (own)", ["1:116 late", "1:131 own"]],
	[
		"a known late call before its arguments",
		"callee(p(own), p ? late : 2)",
		["1:102 callee"],
	],
	[
		"an indirect call and its arguments",
		"(own)(late, own?.())",
		["1:103 own", "1:108 late", "1:114 own"],
	],
	[
		"a constructor and its argument",
		"return new callee(late)",
		["1:113 callee", "1:120 late"],
	],
	[
		"receivers and a computed key",
		"return late.a + callee[own]",
		["1:109 late", "1:118 callee", "1:125 own"],
	],
	["a grouped assignment target", "(hoisted) = p(1)", ["1:103 hoisted"]],
	["an assignment to the same binding", "own = own", ["1:102 own", "1:108 own"]],
	[
		"updates",
		"own++; --hoisted; late++",
		["1:102 own", "1:102 own", "1:111 hoisted", "1:120 late"],
	],
	[
		"compound and logical assignments",
		"own += late; (hoisted) ??= 1; late &&= own",
		["1:102 own", "1:102 own", "1:109 late", "1:116 hoisted", "1:132 late", "1:141 own"],
	],
	[
		"a nested closure and its enclosing function",
		"const g = () => late; return own + g",
		["1:118 late", "1:131 own"],
	],
] as const)("locates rejected module references in %s", (_, body, expected) => {
	const source = `function f(p) { ${body} }`;
	expect(candidateRejections(source).toSorted()).toEqual(expected.toSorted());
	expect(controlRejections(source).toSorted()).toEqual(expected.toSorted());
});

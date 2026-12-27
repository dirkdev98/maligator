import { spawnSync } from "node:child_process";
import { expect, test } from "vitest";
import { BodyFlag, Header } from "../../src/compiler/frontend/hir.ts";
import { lowerCandidateModule } from "../../src/compiler/frontend/module.ts";
import { NameTable } from "../../src/compiler/frontend/names.ts";
import {
	parseProgram,
	retainParserSourceFacts,
} from "../../src/compiler/frontend/parser.ts";
import { printHir } from "../../src/compiler/frontend/print-hir.ts";
import { ResidentBodies } from "../../src/compiler/frontend/resident.ts";
import { verifyFunction } from "../../src/compiler/frontend/verify-hir.ts";
import { lowerModuleDeclarations } from "../../src/compiler/source.ts";
import { decodeResident, encodeResident } from "../../src/driver/resident-record.ts";
import { firstDifference } from "./frontend-evidence.ts";
import {
	DEEP_TYPE_CASES,
	mixedNesting,
	nestedTypedDefaults,
} from "./frontend-nesting.ts";
import { compareFrontends, parsed } from "./frontend-testing.ts";

test("verifies HIR across 5,001 nested statement, function, class and expression wrappers", () => {
	const { functions, names } = parsed(mixedNesting(5_001));
	verifyFunction(functions[0]!, names);
});

test.for([
	...DEEP_TYPE_CASES,
	{
		name: "5,001 nested erased computed members",
		source: `type Deep = ${"{ [((): ".repeat(5_001)}number${" => 0)()]: number }".repeat(5_001)};
export function entry() { return 7; }`,
		functions: 1,
	},
	{ name: "70 typed arrow defaults", source: nestedTypedDefaults(70), functions: 71 },
	{
		name: "70 typed arrow defaults in classes",
		source: nestedTypedDefaults(70, true),
		functions: 211,
	},
])("lowers $name with a cold 656 KB stack", ({ source, functions }) => {
	const frontend = new URL("../../src/compiler/frontend/", import.meta.url);
	const script = `
		import { lowerCandidateModule } from ${JSON.stringify(new URL("module.ts", frontend).href)};
		import { NameTable } from ${JSON.stringify(new URL("names.ts", frontend).href)};
		import { parseProgram } from ${JSON.stringify(new URL("parser.ts", frontend).href)};
		import { verifyFunction } from ${JSON.stringify(new URL("verify-hir.ts", frontend).href)};
		const source = ${JSON.stringify(source)};
		const parsed = parseProgram(source, {
			goal: "module", dialect: "typescript", names: new NameTable(0),
		});
		if (parsed instanceof Error) throw parsed;
		for (const written of parsed.functions) verifyFunction(written, parsed.names);
		let count = 0;
		const pending = [...parsed.functions];
		while (pending.length > 0) {
			count++;
			pending.push(...pending.pop().functions);
		}
		lowerCandidateModule("nesting.ts", "dependency", source, {});
		console.log(count);
	`;
	const result = spawnSync(
		process.execPath,
		["--stack-size=656", "--no-opt", "--no-maglev", "--input-type=module"],
		{
			input: script,
			encoding: "utf8",
			env: { ...process.env, NODE_OPTIONS: "" },
		},
	);
	expect(result.status, result.stderr).toBe(0);
	expect(result.stdout.trim()).toBe(String(functions));
});

test("keeps dynamic imports in erased computed members out of module records", () => {
	const source = `type Parcel = { [(() => import("erased"))()]: number };
export function entry() { return import("retained"); }`;
	const { program } = parsed(source, {
		goal: "module",
		dialect: "typescript",
		names: new NameTable(0),
	});
	expect(program.dynamicImports?.map(({ specifier }) => specifier)).toEqual(["retained"]);
});

test("retains line starts through a multiline return type probed for an overload", () => {
	const source = "function stamp(): {\r\n  tone: number;\n} {\n  return { tone: 1 };\n}";
	const { program } = parsed(source, {
		goal: "module",
		dialect: "typescript",
		names: new NameTable(0),
	});
	expect([...program.lineStarts]).toEqual([0, 21, 37, 41, 63]);
});

test("preserves the records of a mixed function, class and statement nest", () => {
	expect(compareFrontends(mixedNesting(8)).different).toEqual([]);
});

test("lists empty and nested statements at their own lexical boundaries", () => {
	const source = "function shade(value) { { value.dark = 2; } ; return value; }";
	const { functions, statementBoundaries } = parsed(source, {
		goal: "module",
		names: new NameTable(0),
		statementBoundaries: true,
	});
	const [written] = functions;
	const rows = statementBoundaries!.get(written!.body)!;
	const firstBrace = source.indexOf("{");
	const siblings = rows.filter(([list]) => written!.start + list === firstBrace);
	expect(
		siblings.map(([, start, end]) =>
			source.slice(written!.start + start, written!.start + end),
		),
	).toEqual(["{ value.dark = 2; }", ";", "return value;"]);
	const [, , , from, to] = siblings[1]!;
	expect(from).toBe(to);
});

test("keeps the complete source ranges for grouped invocations and prefix writes", () => {
	const source =
		'function lock() { (Object).defineProperty(Array.prototype, "next", {}); ++Array["prototype"].next; }';
	const { functions, lockedWriteSites } = parsed(source, {
		goal: "module",
		names: new NameTable(0),
		lockedWriteSites: true,
	});
	const [written] = functions;
	expect(
		lockedWriteSites!
			.get(written!.body)!
			.map(([, start, end]) =>
				source.slice(written!.start + start, written!.start + end),
			),
	).toEqual([
		'(Object).defineProperty(Array.prototype, "next", {})',
		'++Array["prototype"].next',
	]);
});

test("rejects a repeated exported var at its second written binding", () => {
	const source = "export var parcel, parcel;";
	const result = parseProgram(source, { goal: "module", names: new NameTable(0) });
	expect(result).toMatchObject({
		kind: "syntax",
		message: "Duplicate export of 'parcel'",
		start: source.lastIndexOf("parcel"),
	});
});

test.each(["from memory", "after restart"] as const)(
	"reuses a function's source facts %s after an outside edit",
	(storage) => {
		const declaration =
			'function shade(value) { (Object).defineProperty(value, "light", {}); }';
		const source = `${declaration}\nlet marker = 0;`;
		const edited = `${declaration}\nlet marker = 1;`;
		const options = {
			goal: "module",
			names: new NameTable(0),
			statementBoundaries: true,
			lockedWriteSites: true,
		} as const;
		const prior = { text: source, options, parsed: parsed(source, options) };
		const before =
			storage === "after restart"
				? decodeResident(encodeResident(prior), new NameTable(1))
				: prior;
		if (storage === "after restart") retainParserSourceFacts(before.parsed);
		const resident = new ResidentBodies(before, edited, before.options);
		const after = parsed(edited, { ...before.options, resident });
		const body = before.parsed.functions[0]!.body;
		expect(after.functions[0]!.body).toBe(body);
		const originalBody = prior.parsed.functions[0]!.body;
		expect(after.statementBoundaries!.get(body)).toEqual(
			prior.parsed.statementBoundaries!.get(originalBody),
		);
		expect(after.lockedWriteSites!.get(body)).toEqual(
			prior.parsed.lockedWriteSites!.get(originalBody),
		);
	},
);

test("keeps a top-level destructuring declaration with no bindings", () => {
	const source = "const limit = 1, {} = null, next = 2; export { limit, next };";
	const expected = lowerModuleDeclarations("entry.mjs", "dependency", source, {});
	const actual = lowerCandidateModule("entry.mjs", "dependency", source, {});
	expect(firstDifference(actual.declarations, expected.declarations)).toBeUndefined();
});

test("retains a parameter separated from the others by a class name", () => {
	const source = "function entry(value = class Marker {}, read) { return () => read; }";
	expect(compareFrontends(source).different).toEqual([]);
});

test("recognizes a TypeScript arrow default that reads the surrounding new.target", () => {
	const source = "function measure() { return (value = new.target) => value; }";
	const { functions, names } = parsed(source, {
		goal: "module",
		dialect: "typescript",
		names: new NameTable(0),
	});
	verifyFunction(functions[0]!, names);
});

test("a typed arrow with a block body can be the consequent of a conditional", () => {
	const source =
		"function choose(flag: boolean) { return flag ? (value: number): number => { return value; } : () => 0; }";
	const options = {
		goal: "module",
		dialect: "typescript",
		names: new NameTable(0),
	} as const;
	const {
		functions: [choose],
		names,
	} = parsed(source, options);
	expect(printHir(choose!.functions[0]!.body, names)).toContain("strict arrow (value)");
	expect(compareFrontends(source, options, { id: "conditional.ts" }).different).toEqual(
		[],
	);
});

test.for(["() => key", "(key) => key", "lookup((key: number) => key)"])(
	"reads the arrow in a computed method key written as %s",
	(key) => {
		const source = `export class Box { [${key}]() {} }`;
		const options = { goal: "module", dialect: "typescript", names: new NameTable(0) } as const;
		const { program, names } = parsed(source, options);
		verifyFunction(program, names);
		expect(
			program.functions.filter(({ body }) => (body[Header.flags]! & BodyFlag.arrow) !== 0),
		).toHaveLength(1);
		const candidate = lowerCandidateModule("computed.ts", "dependency", source, {});
		const control = lowerModuleDeclarations("computed.ts", "dependency", source, {});
		expect(firstDifference(candidate.declarations, control.declarations)).toBeUndefined();
	},
);

test("accepts a TypeScript optional destructuring parameter", () => {
	const { functions, names } = parsed(
		"function show([shade]?: Color) { return shade; }",
		{
			goal: "module",
			dialect: "typescript",
			names: new NameTable(0),
		},
	);
	verifyFunction(functions[0]!, names);
});

test.for([
	["arguments", true],
	['"arguments"', false],
] as const)(
	"a class key named %s has the written arguments binding flag",
	([key, usesArguments]) => {
		const {
			functions: [written],
		} = parsed(`function open() { return class { ${key}; }; }`);
		expect((written!.body[Header.flags]! & BodyFlag.arguments) !== 0).toBe(usesArguments);
	},
);

test.for([
	"interface Parcel {}",
	"type Parcel = number;",
	"declare const parcel: number;",
	"function place(parcel: number): void;",
])("an erased %s keeps a function directive in the prologue", (declaration) => {
	const source = `function receive() { ${declaration}\n"use strict"; return this; }`;
	const options = {
		goal: "script",
		dialect: "typescript",
		names: new NameTable(0),
	} as const;
	const { functions, typeEdits } = parsed(source, options);
	expect((functions[0]!.body[Header.flags]! & BodyFlag.strict) !== 0).toBe(true);
	expect(typeEdits!.render(source).trimEnd()).toMatch(/\n"use strict"; return this; }$/);
	expect(compareFrontends(source, options, { id: "directive.ts" }).different).toEqual([]);
});

test.for(["script", "module"] as const)(
	"a type-only import keeps a %s directive in the prologue",
	(goal) => {
		const source = 'import type {} from "depot";\n"use strict";';
		const { names, program, typeEdits } = parsed(source, {
			goal,
			dialect: "typescript",
			names: new NameTable(0),
		});
		expect(program.directives.map((name) => names.text(name))).toEqual(["use strict"]);
		expect((program.body[Header.flags]! & BodyFlag.strict) !== 0).toBe(true);
		expect(typeEdits!.render(source).trim()).toBe('"use strict";');
	},
);

test.each(["using", "await using"] as const)(
	"rejects an exported %s declaration",
	(keyword) => {
		const result = parseProgram(`export ${keyword} palette = makePalette();`, {
			goal: "module",
			names: new NameTable(0),
		});
		expect(result).toMatchObject({ kind: "syntax" });
	},
);

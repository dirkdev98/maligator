import { readdirSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parseModule, parseScript } from "meriyah";
import type { ESTree } from "meriyah";
import { beforeAll, expect, test } from "vitest";
import { PositionName } from "../../src/compiler/abi.ts";
import { stripCompactTypes } from "../../src/compiler/compact-type-strip.ts";
import { traverseEstree } from "../../src/compiler/estree-traversal.ts";
import { copyOf } from "../../src/compiler/frontend/columns.ts";
import {
	BodyReader,
	Header,
	HirOp,
	outerNames,
} from "../../src/compiler/frontend/hir.ts";
import type { FunctionHir } from "../../src/compiler/frontend/hir.ts";
import { NameTable } from "../../src/compiler/frontend/names.ts";
import { parseProgram } from "../../src/compiler/frontend/parser.ts";
import type { ParsedProgram, ParseOptions } from "../../src/compiler/frontend/parser.ts";
import { Rejection } from "../../src/compiler/frontend/rejection.ts";
import { Scanner } from "../../src/compiler/frontend/scanner.ts";
import { Token } from "../../src/compiler/frontend/tokens.ts";
import { Op } from "../../src/compiler/ir.ts";
import { locate, optimizeDeclaration } from "../../src/compiler/lowered-declaration.ts";
import type { LoweredDeclaration } from "../../src/compiler/lowered-declaration.ts";
import {
	controlModule,
	lowered,
	MODULE,
	SLOPPY,
	withoutReceiver,
} from "./frontend-testing.ts";
import { repositoryRoot } from "./program.ts";

/** A function declaration at the top level of a module. */
interface TopLevelFunction {
	readonly name: string;
	readonly start: number;
	readonly end: number;
	readonly exported: boolean;
}

interface SourceModule {
	readonly file: string;
	readonly text: string;
	/** Where its lines start, by the frontend. */
	readonly lineStarts: Int32Array;
	readonly functions: ReadonlyArray<TopLevelFunction>;
}

type Control = ReturnType<typeof controlModule>;

/** The modules in `src` without their types. */
function sourceModules(): Array<SourceModule> {
	const root = path.join(repositoryRoot, "src");
	return readdirSync(root, { recursive: true, encoding: "utf8" })
		.sort()
		.filter((file) => file.endsWith(".ts") && !file.endsWith(".d.ts"))
		.map((file) => {
			const text = stripCompactTypes(readFileSync(path.join(root, file), "utf8"), file);
			const program = parseModule(text, { ranges: true, next: true });
			const functions = program.body.flatMap((statement) => {
				const declaration = declarationOf(statement);
				if (declaration?.type !== "FunctionDeclaration") return [];
				const { id, start, end } = declaration;
				return [
					{
						name: id!.name,
						start: start!,
						end: end!,
						exported: statement !== declaration,
					},
				];
			});
			return { file, text, lineStarts: lineStartsOf(text, program), functions };
		});
}

/**
 * The lines that the scanner finds in a module that the frontend can't parse as a whole yet.
 * The syntax tree says in its place where a regular expression starts and a template goes on.
 */
function lineStartsOf(text: string, program: ESTree.Program): Int32Array {
	const expressions = new Set<number>();
	const continuations = new Set<number>();
	traverseEstree(program, (node) => {
		if (node.type === "Literal" && "regex" in node) expressions.add(node.start!);
		if (node.type === "TemplateLiteral")
			for (const { end } of node.expressions) continuations.add(text.indexOf("}", end));
		return true;
	});
	const scanner = new Scanner(text, {
		module: true,
		names: new NameTable(0),
		onError: (message, start) => {
			throw new Error(`${message} @${start}`);
		},
	});
	while (scanner.scan() !== Token.EndOfFile)
		if (expressions.has(scanner.tokenStart)) scanner.rescanSlash();
		else if (continuations.has(scanner.tokenStart)) scanner.rescanTemplateContinuation();
	return copyOf(scanner.lineStarts);
}

function declarationOf(statement: ESTree.Node): ESTree.Node | null | undefined {
	return statement.type === "ExportNamedDeclaration" ||
		statement.type === "ExportDefaultDeclaration"
		? statement.declaration
		: statement;
}

/**
 * The module as a script, with spaces for its imports and for the words that export something, so
 * that everything else stays where it is. The names that it imports are global then. A module
 * that needs `import.meta` or `await` outside of functions can't be one.
 */
function asScript(module: SourceModule): SourceModule | undefined {
	const { text, functions } = module;
	let script = text;
	for (const statement of parseModule(text, { ranges: true, next: true }).body) {
		const isModuleOnly = /^(Import|Export)/.test(statement.type);
		if (!isModuleOnly) continue;
		const declaration = declarationOf(statement);
		const end =
			declaration && declaration !== statement ? declaration.start : statement.end;
		const spaces = text.slice(statement.start, end).replaceAll(/[^\n]/g, " ");
		script = script.slice(0, statement.start) + spaces + script.slice(end);
	}
	try {
		parseScript(script, { next: true });
	} catch {
		return undefined;
	}
	return {
		...module,
		text: script,
		functions: functions.map((each) => ({ ...each, exported: false })),
	};
}

/**
 * The record of a function that `program` has alone, in a module with these `lineStarts`. The
 * frontend doesn't read modules yet, so what only a module says is from elsewhere: `start` and
 * `exported` are from the syntax tree, and what its names stand for is from the control. So is
 * `identity`, which nothing computes from a function, but which optimization writes down.
 */
function candidateDeclaration(
	{ functions, names }: ParsedProgram,
	{ name, start, exported }: TopLevelFunction,
	lineStarts: Int32Array,
	control: Control,
	identity: string,
): LoweredDeclaration {
	const [written] = functions as [ParsedProgram["functions"][number]];
	const { families, names: texts } = lowered(written, names, start, control, exported);
	return {
		name,
		identity,
		origin: locate(lineStarts, start),
		start,
		end: start + written.body[Header.length]!,
		families,
		names: texts,
	};
}

/** What differs, besides the identity that the candidate has from the control. */
function beforeDifferences(candidate: LoweredDeclaration, control: LoweredDeclaration) {
	const { families: actual } = candidate;
	const { families: expected } = control;
	const differences: Array<string> = (["name", "origin", "start", "end"] as const).filter(
		(key) => !isDeepStrictEqual(candidate[key], control[key]),
	);
	for (const kind of Object.values(PositionName))
		if (!isDeepStrictEqual(candidate.names[kind], control.names[kind]))
			differences.push(`names[${kind}]`);
	if (!isDeepStrictEqual([...actual.keys()], [...expected.keys()]))
		differences.push("families");
	for (const [family, { ir, ...metadata }] of actual) {
		const reference = expected.get(family);
		if (reference === undefined) continue;
		const { ir: expectedIr, ...expectedMetadata } = reference;
		for (const key of ["owner", "exported", "initializers"] as const)
			if (!isDeepStrictEqual(metadata[key], expectedMetadata[key]))
				differences.push(`${family}.${key}`);
		// Not `sameBody`: it tells two revisions of one family apart by the identity of their
		// table entries, and these two were lowered independently.
		if (!isDeepStrictEqual(ir, expectedIr)) differences.push(`${family}.ir`);
	}
	return differences;
}

/**
 * Aligns unused receiver boxes for families whose candidate does not emit one.
 */
function withoutUnusedReceivers(
	declaration: LoweredDeclaration,
	candidate: LoweredDeclaration,
): LoweredDeclaration {
	const families = new Map(
		Array.from(declaration.families, ([name, family]) => {
			const actual = candidate.families.get(name);
			const ir = actual?.ir.op.includes(Op.This) ? family.ir : withoutReceiver(family.ir);
			return [name, ir === family.ir ? family : { ...family, ir }] as const;
		}),
	);
	const isSame = [...families].every(
		([name, family]) => declaration.families.get(name) === family,
	);
	return isSame ? declaration : { ...declaration, families };
}

let modules: Array<SourceModule>;
beforeAll(() => {
	modules = sourceModules();
});

/** What the code does with a name from outside its function, by the operation for that. */
const USES: ReadonlyMap<number, string> = new Map([
	[HirOp.ReadBinding, "read"],
	[HirOp.ProbeBinding, "typeof"],
	[HirOp.CalleeBinding, "call"],
	[HirOp.DeleteBinding, "delete"],
	[HirOp.WriteBinding, "store"],
	[HirOp.SetBinding, "store"],
	[HirOp.UpdateBinding, "update"],
]);

/**
 * Adds the uses of outer names in a function and in those in it to `uses`, each with what its
 * name stands for, which `answers` says by outer slot.
 */
function collectUses(
	{ body, functions }: FunctionHir,
	names: NameTable,
	answers: ReadonlyArray<string>,
	uses: Set<string>,
): void {
	const reader = new BodyReader(body, names);
	const kindOf = (operand: number) => (operand < 0 ? answers[~operand]! : "local");
	let links: Array<string> = [];
	while (reader.next()) {
		const { op, operand } = reader;
		const use = USES.get(op);
		if (use !== undefined && operand < 0) uses.add(`${use} ${kindOf(operand)}`);
		else if (op === HirOp.Link) links.push(kindOf(operand));
		else if (op === HirOp.Function) {
			collectUses(functions[operand]!, names, links, uses);
			links = [];
		}
	}
}

/**
 * The uses that the compiler has more than a few of. The rest are only in the excerpts and tables
 * of `frontend-lower.test.ts`: `typeof`, `delete` and updates of a name, assignments to what is
 * no cell, a call of a constant and any use of a name in a module that is loaded at run time.
 */
const COMMON_USES = {
	module: [
		"read global",
		"read moduleCell",
		"read constant",
		"read family",
		"read linked",
		"read host",
		"read local",
		"call global",
		"call family",
		"call linked",
		"call host",
		"store moduleCell",
		"store local",
	],
	script: [
		"read global",
		"read moduleCell",
		"read local",
		"call global",
		"store moduleCell",
		"store local",
	],
} as const satisfies Readonly<Record<ParseOptions["goal"], ReadonlyArray<string>>>;

test.for([
	["Module", MODULE, (module: SourceModule) => module],
	["sloppy Script", SLOPPY, asScript],
] as const satisfies ReadonlyArray<
	readonly [string, ParseOptions, (module: SourceModule) => SourceModule | undefined]
>)(
	"in each %s, the records of functions and their optimized results match the control",
	([, options, inGoal]) => {
		let compared = 0;
		let inner = 0;
		let withoutReceivers = 0;
		let mentionsOfReceiver = 0;
		const uses = new Set<string>();
		const differences: Array<unknown> = [];
		for (const { file, text, lineStarts, functions } of modules.flatMap(
			(module) => inGoal(module) ?? [],
		)) {
			const control = controlModule(text, options);
			for (const each of functions) {
				const at = `${file}:${each.start} ${each.name}`;
				const source = text.slice(each.start, each.end);
				const program = parseProgram(source, options);
				if (program instanceof Rejection) {
					if (program.kind !== "unsupported") differences.push([at, program.message]);
					continue;
				}
				const original = control.declarations.find(
					({ name, start }) => name === each.name && start === each.start,
				);
				if (original === undefined) {
					differences.push([at, "the control doesn't have it"]);
					continue;
				}
				const candidate = candidateDeclaration(
					program,
					each,
					lineStarts,
					control,
					original.identity,
				);
				const reference = withoutUnusedReceivers(original, candidate);
				compared++;
				const [written] = program.functions as [ParsedProgram["functions"][number]];
				const answers = outerNames(written.body, program.names).map(
					(name) => control.moduleTarget(name).kind,
				);
				collectUses(written, program.names, answers, uses);
				inner += candidate.families.size - 1;
				if (reference !== original) withoutReceivers++;
				if (options === SLOPPY && /this|super/.test(source)) mentionsOfReceiver++;
				const before = beforeDifferences(candidate, reference);
				const { inputs, describesCalls } = control;
				const actual = optimizeDeclaration(candidate, inputs, describesCalls);
				const expected = optimizeDeclaration(reference, inputs, describesCalls);
				const after = (
					[
						"summaries",
						"lowered",
						"positions",
						"callSites",
						"revisits",
						"growth",
					] as const
				).filter((key) => !isDeepStrictEqual(actual[key], expected[key]));
				if (before.length > 0 || after.length > 0)
					differences.push([at, { before, after }]);
			}
		}
		expect(differences).toEqual([]);
		expect(compared).toBeGreaterThan(0);
		expect([...uses]).toEqual(expect.arrayContaining([...COMMON_USES[options.goal]]));
		expect(inner).toBeGreaterThan(0);
		expect(withoutReceivers).toBeLessThanOrEqual(mentionsOfReceiver);
	},
);

test("most modules are compared as a script too", () => {
	const others = modules.filter((module) => asScript(module) === undefined);
	expect(others.length).toBeLessThan(modules.length / 2);
	for (const { file, text } of others)
		expect(text, file).toMatch(/\bimport\.meta\b|\bawait\b/);
});

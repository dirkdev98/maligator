import { readdirSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parseModule, parseScript } from "meriyah";
import type { ESTree } from "meriyah";
import { beforeAll, expect, test } from "vitest";
import { PositionName } from "../../src/compiler/abi.ts";
import { stripCompactTypes } from "../../src/compiler/compact-type-strip.ts";
import { Header } from "../../src/compiler/frontend/hir.ts";
import { parseProgram } from "../../src/compiler/frontend/parser.ts";
import type { ParsedProgram, ParseOptions } from "../../src/compiler/frontend/parser.ts";
import { Rejection } from "../../src/compiler/frontend/rejection.ts";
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
			const { body } = parseModule(text, { ranges: true, next: true });
			const functions = body.flatMap((statement) => {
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
			return { file, text, functions };
		});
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
function asScript({ file, text, functions }: SourceModule): SourceModule | undefined {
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
		file,
		text: script,
		functions: functions.map((each) => ({ ...each, exported: false })),
	};
}

/** The record of a function that `program` has alone, with the control's answers for its names. */
function candidateDeclaration(
	{ functions, names }: ParsedProgram,
	{ start, exported }: TopLevelFunction,
	control: Control,
	identity: string,
): LoweredDeclaration {
	const [{ body }] = functions as [ParsedProgram["functions"][number]];
	const { ir, names: texts, initializers } = lowered(body, names, start, control);
	return {
		name: ir.name,
		identity,
		origin: locate(control.inputs.lineStarts, start),
		start,
		end: start + body[Header.length]!,
		families: new Map([[ir.name, { ir, owner: null, exported, initializers }]]),
		names: texts,
	};
}

function beforeDifferences(candidate: LoweredDeclaration, control: LoweredDeclaration) {
	const { families: actual } = candidate;
	const { families: expected } = control;
	const differences: Array<string> = (
		["name", "identity", "origin", "start", "end"] as const
	).filter((key) => !isDeepStrictEqual(candidate[key], control[key]));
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
 * The control's record without a receiver that the function never uses, which only the
 * control makes; see `withoutReceiver`.
 */
function withoutUnusedReceiver(declaration: LoweredDeclaration): LoweredDeclaration {
	const root = declaration.families.get(declaration.name)!;
	const ir = withoutReceiver(root.ir);
	if (ir === root.ir) return declaration;
	const families = new Map(declaration.families).set(declaration.name, { ...root, ir });
	return { ...declaration, families };
}

let modules: Array<SourceModule>;
beforeAll(() => {
	modules = sourceModules();
});

test.for([
	["Module", MODULE, (module: SourceModule) => module],
	["sloppy Script", SLOPPY, asScript],
] as const satisfies ReadonlyArray<
	readonly [string, ParseOptions, (module: SourceModule) => SourceModule | undefined]
>)(
	"in each %s, the records of functions and their optimized results match the control",
	([, options, inGoal]) => {
		let compared = 0;
		let outerNames = 0;
		let withoutReceivers = 0;
		let mentionsOfReceiver = 0;
		const differences: Array<unknown> = [];
		for (const { file, text, functions } of modules.flatMap(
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
				const reference = withoutUnusedReceiver(original);
				const candidate = candidateDeclaration(program, each, control, original.identity);
				compared++;
				outerNames += program.functions[0]!.body[Header.outers]!;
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
		expect(outerNames).toBeGreaterThan(0);
		// The candidate rejects a real use of `this` or `super`, so every accepted mention is
		// in a string, a comment or a longer name, where only the control makes the receiver.
		expect(withoutReceivers).toBe(mentionsOfReceiver);
	},
);

test("most modules are compared as a script too", () => {
	const others = modules.filter((module) => asScript(module) === undefined);
	expect(others.length).toBeLessThan(modules.length / 2);
	for (const { file, text } of others)
		expect(text, file).toMatch(/\bimport\.meta\b|\bawait\b/);
});

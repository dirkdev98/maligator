import { readdirSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parseModule, parseScript } from "meriyah";
import type { ESTree } from "meriyah";
import { vi } from "vitest";
import { stripCompactTypes } from "../../src/compiler/compact-type-strip.ts";
import { traverseEstree } from "../../src/compiler/estree-traversal.ts";
import { BodyFlag, BodyReader, Header } from "../../src/compiler/frontend/hir.ts";
import type { SealedBody } from "../../src/compiler/frontend/hir.ts";
import { lowerBody } from "../../src/compiler/frontend/lower.ts";
import type { NameTable } from "../../src/compiler/frontend/names.ts";
import { parseProgram } from "../../src/compiler/frontend/parser.ts";
import type { ParsedProgram, ParseOptions } from "../../src/compiler/frontend/parser.ts";
import { Rejection } from "../../src/compiler/frontend/rejection.ts";
import { verifyHir } from "../../src/compiler/frontend/verify-hir.ts";
import type { FamilyIr } from "../../src/compiler/ir.ts";
import { analyzeModule } from "../../src/compiler/source.ts";
import { SsaBuilder } from "../../src/compiler/ssa.ts";
import { verifySsa } from "../../src/compiler/verify-ssa.ts";
import { repositoryRoot, sha256 } from "./program.ts";

export const MODULE: ParseOptions = { goal: "module" };
export const SLOPPY: ParseOptions = { goal: "script" };

export function parsed(source: string, options = MODULE): ParsedProgram {
	const program = parseProgram(source, options);
	if (program instanceof Rejection)
		throw new Error(`${program.message} at ${program.start}: ${source}`);
	return program;
}

/** The SSA of a body whose function is at offset `origin`, checked at both levels. */
export function lowered(body: SealedBody, names: NameTable, origin: number): FamilyIr {
	verifyHir(body, names);
	const reader = new BodyReader(body, names);
	const ir = lowerBody(body, names, {
		family: reader.name(reader.header(Header.name)),
		origin,
		fixedBuiltins: true,
	});
	verifySsa(ir);
	return ir;
}

/** The functions that `source` declares, in its order, through the new frontend. */
export function loweredByCandidate(source: string, options = MODULE): Array<FamilyIr> {
	const { names, functions } = parsed(source, options);
	return functions.map(({ body, start }) => lowered(body, names, start));
}

/** The same through the production frontend, which leaves them like this before optimizing. */
export function loweredByControl(source: string, options = MODULE): Array<FamilyIr> {
	const finish = vi.spyOn(SsaBuilder.prototype, "finish");
	try {
		analyzeModule("main.js", "dependency", source, {
			digest: sha256,
			...(options.goal === "script"
				? { script: options.strict ? "strict" : "sloppy" }
				: {}),
		});
		return finish.mock.results
			.flatMap((result) => (result.type === "return" ? [result.value] : []))
			.filter(({ kind }) => kind === "function")
			.sort((left, right) => left.entry - right.entry);
	} finally {
		finish.mockRestore();
	}
}

/**
 * Where the control is wrong next to Node, by what tells such a function from its text. The
 * functions that the candidate accepts hold no `this` or `super` outside strings, comments and
 * longer names, so a receiver is never something they need.
 */
const KNOWN_DIFFERENCES = {
	/** It makes a receiver for a sloppy function with one of these words anywhere in it. */
	receiverFromText: (text: string, strict: boolean) =>
		!strict && (text.includes("this") || text.includes("super")),
	/**
	 * Of a legacy decimal it takes the digits before the first 8 or 9 for octal ones when a
	 * fraction follows, and it stops at a separator in the exponent.
	 */
	misreadDecimal: (text: string, strict: boolean) =>
		!strict &&
		numericLiterals(text).some((literal) =>
			/^0+[1-7][0-7]+[89]\d*\.|^0\d*[89]\d*e[+-]?\d+_/i.test(literal),
		),
} as const;

type KnownDifference = keyof typeof KNOWN_DIFFERENCES;

function numericLiterals(text: string): Array<string> {
	const literals: Array<string> = [];
	parseScript(text, {
		onToken: (kind: string, start: number, end: number) => {
			if (kind === "NumericLiteral") literals.push(text.slice(start, end));
		},
	});
	return literals;
}

export interface Comparison {
	/** How many functions both frontends lower to the same. */
	same: number;
	/** How many weren't compared for what the control is known to get wrong. */
	readonly excluded: Record<KnownDifference, number>;
	/** The functions that differ, or that only one frontend has: `<name>@<entry>`. */
	readonly different: Array<string>;
}

/** Compares each declaration in `source` with the same one in the other frontend. */
export function compareFrontends(source: string, options = MODULE): Comparison {
	const identity = ({ name, entry }: FamilyIr) => `${name}@${entry}`;
	const { names, functions } = parsed(source, options);
	const control = new Map(
		loweredByControl(source, options).map((ir) => [identity(ir), ir]),
	);
	const comparison: Comparison = {
		same: 0,
		excluded: { receiverFromText: 0, misreadDecimal: 0 },
		different: [],
	};
	for (const { body, start } of functions) {
		const ir = lowered(body, names, start);
		const expected = control.get(identity(ir));
		control.delete(identity(ir));
		const text = source.slice(start, start + body[Header.length]!);
		const strict = (body[Header.flags]! & BodyFlag.strict) !== 0;
		const known = (Object.keys(KNOWN_DIFFERENCES) as Array<KnownDifference>).find(
			(difference) => KNOWN_DIFFERENCES[difference](text, strict),
		);
		if (expected === undefined) comparison.different.push(identity(ir));
		else if (known !== undefined) comparison.excluded[known]++;
		else if (isDeepStrictEqual(ir, expected)) comparison.same++;
		else comparison.different.push(identity(ir));
	}
	comparison.different.push(...control.keys());
	return comparison;
}

type FunctionNode =
	| ESTree.FunctionDeclaration
	| ESTree.FunctionExpression
	| ESTree.ArrowFunctionExpression;

/** A function of the repository, or code of one, as a declaration that stands alone. */
export interface Excerpt {
	readonly at: string;
	readonly source: string;
}

export interface Excerpts {
	/** Function declarations that need nothing besides what the frontend supports. */
	readonly declarations: Array<Excerpt>;
	/** Arrow functions and function expressions like that, respelled as declarations. */
	readonly functions: Array<Excerpt>;
	/**
	 * The largest expressions of only names, literals and operators, each as what a function
	 * with those names as parameters returns.
	 */
	readonly expressions: Array<Excerpt>;
	/** All other function declarations. */
	readonly others: Array<Excerpt>;
}

/**
 * Sorts the code in `src/<directory>` by whether the frontend supports it, going by the syntax
 * tree of the production parser alone.
 */
export function excerptsOf(directory: string): Excerpts {
	const excerpts: Excerpts = {
		declarations: [],
		functions: [],
		expressions: [],
		others: [],
	};
	const root = path.join(repositoryRoot, "src", directory);
	for (const file of readdirSync(root, { recursive: true, encoding: "utf8" }).sort()) {
		if (!file.endsWith(".ts") || file.endsWith(".d.ts")) continue;
		const text = stripCompactTypes(readFileSync(path.join(root, file), "utf8"), file);
		collect(text, file, excerpts);
	}
	return excerpts;
}

function collect(text: string, file: string, excerpts: Excerpts): void {
	const slice = (node: ESTree.Node) => text.slice(node.start, node.end);
	const covered = new Set<ESTree.Node>();
	traverseEstree(parseModule(text, { ranges: true, next: true }), (node) => {
		const at = `${file}:${node.start}`;
		switch (node.type) {
			case "FunctionDeclaration":
				(isSupported(node) ? excerpts.declarations : excerpts.others).push({
					at,
					source: slice(node),
				});
				break;
			case "ArrowFunctionExpression":
			case "FunctionExpression": {
				if (!isSupported(node)) break;
				const parameters = node.params.map(slice).join(", ");
				const body = slice(node.body!);
				excerpts.functions.push({
					at,
					source: `function f(${parameters}) ${node.body!.type === "BlockStatement" ? body : `{ return ${body}; }`}`,
				});
				break;
			}
			case "BinaryExpression":
			case "UnaryExpression": {
				const names = new Set<string>();
				const isWhole = onlyOperators(node, (name) => names.add(name));
				if (isWhole)
					for (const part of node.type === "UnaryExpression"
						? [node.argument]
						: [node.left, node.right])
						covered.add(part);
				if (covered.has(node)) {
					if (!isWhole) throw new Error(`${at}: a part of an expression with less in it`);
					break;
				}
				if (!isWhole || names.has("arguments")) break;
				excerpts.expressions.push({
					at,
					source: `function ${`at ${at}`.replaceAll(/\W/g, "_")}(${[...names].join(", ")}) { return ${slice(node)}; }`,
				});
			}
		}
	});
}

function isSupported({ params, body, async, ...rest }: FunctionNode): boolean {
	if (async || ("generator" in rest && rest.generator) || !body) return false;
	const names = new Set(
		params.map((param) => (param.type === "Identifier" ? param.name : undefined)),
	);
	const isOwn = (expression: ESTree.Node): boolean => {
		let owns = true;
		return onlyOperators(expression, (name) => (owns &&= names.has(name))) && owns;
	};
	if (names.has(undefined)) return false;
	if (body.type !== "BlockStatement") return isOwn(body);
	return body.body.every(
		(statement) =>
			(statement.type === "ReturnStatement" &&
				(!statement.argument || isOwn(statement.argument))) ||
			(statement.type === "ExpressionStatement" && isOwn(statement.expression)),
	);
}

/** Whether `node` is made of names, primitive literals and unary and binary operators. */
function onlyOperators(node: ESTree.Node, name: (text: string) => void): boolean {
	switch (node.type) {
		case "Identifier":
			name(node.name);
			return true;
		case "Literal":
			return !("regex" in node);
		case "UnaryExpression":
			return onlyOperators(node.argument, name);
		case "BinaryExpression":
			return onlyOperators(node.left, name) && onlyOperators(node.right, name);
		default:
			return false;
	}
}

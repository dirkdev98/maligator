import { readdirSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { runInThisContext } from "node:vm";
import { parseModule, parseScript } from "meriyah";
import type { ESTree } from "meriyah";
import { vi } from "vitest";
import { PositionName } from "../../src/compiler/abi.ts";
import { stripCompactTypes } from "../../src/compiler/compact-type-strip.ts";
import { traverseEstree } from "../../src/compiler/estree-traversal.ts";
import { BodyFlag, BodyReader, Header } from "../../src/compiler/frontend/hir.ts";
import type { SealedBody } from "../../src/compiler/frontend/hir.ts";
import { lowerBody } from "../../src/compiler/frontend/lower.ts";
import type { LoweredBody } from "../../src/compiler/frontend/lower.ts";
import type { NameTable } from "../../src/compiler/frontend/names.ts";
import { parseProgram } from "../../src/compiler/frontend/parser.ts";
import type { ParsedProgram, ParseOptions } from "../../src/compiler/frontend/parser.ts";
import { Rejection } from "../../src/compiler/frontend/rejection.ts";
import { verifyHir } from "../../src/compiler/frontend/verify-hir.ts";
import {
	BINARY_OPERATORS,
	namedKind,
	Op,
	OPERAND_SHAPE,
	OperandColumn,
} from "../../src/compiler/ir.ts";
import type { FamilyIr } from "../../src/compiler/ir.ts";
import { RUNTIME, runtime } from "../../src/compiler/runtime-operations.ts";
import type { RuntimeName } from "../../src/compiler/runtime-operations.ts";
import { analyzeModule } from "../../src/compiler/source.ts";
import { SsaBuilder } from "../../src/compiler/ssa.ts";
import { verifySsa } from "../../src/compiler/verify-ssa.ts";
import { repositoryRoot, sha256 } from "./program.ts";

export const MODULE: ParseOptions = { goal: "module" };
export const SLOPPY: ParseOptions = { goal: "script" };

export function parsed(source: string, options = MODULE): ParsedProgram {
	const program = parseProgram(source, options);
	if (program instanceof Rejection)
		throw new Error(
			`${program.message}: ${source.slice(program.start, program.start + 100)}`,
		);
	return program;
}

/** What a body whose function is at offset `origin` lowers to, checked at both levels. */
export function lowered(body: SealedBody, names: NameTable, origin: number): LoweredBody {
	verifyHir(body, names);
	const reader = new BodyReader(body, names);
	const result = lowerBody(body, names, {
		family: reader.name(reader.header(Header.name)),
		origin,
		fixedBuiltins: true,
	});
	verifySsa(result.ir);
	return result;
}

/** The functions that `source` declares, in its order, through the new frontend. */
export function loweredByCandidate(source: string, options = MODULE): Array<LoweredBody> {
	const { names, functions } = parsed(source, options);
	return functions.map(({ body, start }) => lowered(body, names, start));
}

interface ControlFunction {
	/** Its SSA as the production frontend leaves it before it optimizes that. */
	readonly ir: FamilyIr;
	/**
	 * The names that its position table has after that. The lowering has them first, for each
	 * operation, but keeps them to itself. Only the last function with a name has a table.
	 */
	readonly names: ReadonlyArray<ValueName>;
}

/** How V8 names what an operation uses. */
interface ValueName {
	/** One of `PositionName`. */
	readonly kind: number;
	/** Where the operation is in the module. */
	readonly offset: number;
	readonly text: string;
}

/** The same functions through the production frontend. */
export function loweredByControl(
	source: string,
	options = MODULE,
): Array<ControlFunction> {
	const finish = vi.spyOn(SsaBuilder.prototype, "finish");
	try {
		const module = analyzeModule("main.js", "dependency", source, {
			digest: sha256,
			...(options.goal === "script"
				? { script: options.strict ? "strict" : "sloppy" }
				: {}),
		});
		const functions = finish.mock.results
			.flatMap((result) => (result.type === "return" ? [result.value] : []))
			.filter(({ kind }) => kind === "function")
			.sort((left, right) => left.entry - right.entry);
		const last = new Map(functions.map((ir) => [ir.name, ir]));
		return functions.map((ir) => {
			if (last.get(ir.name) !== ir) return { ir, names: [] };
			const { names, offsets, copied } = module.positions(ir.name);
			// The last rows are of operations that were copied from the functions it calls.
			const own = offsets.length - (copied?.length ?? 0);
			return {
				ir,
				names: names
					.filter(({ row }) => row < own)
					.map(({ row, kind, text }) => ({ kind, offset: offsets[row]!, text })),
			};
		});
	} finally {
		finish.mockRestore();
	}
}

type Evaluate = (...operands: ReadonlyArray<unknown>) => unknown;

/** Node itself computes each operation, from the source of a function that does it. */
const inStrictCode = (source: string) =>
	runInThisContext(`"use strict"; (${source})`) as Evaluate;
const inSloppyCode = (source: string) => runInThisContext(`(${source})`) as Evaluate;

const SET_PROPERTY = "(object, key, value) => { object[key] = value }";
const DELETE_PROPERTY = "(object, key) => delete object[key]";

/** By SSA operation: what it computes from its operands. */
const OPERATORS: ReadonlyMap<number, Evaluate> = new Map<number, Evaluate>([
	...Object.entries(BINARY_OPERATORS).map(
		([operator, op]) => [op, inStrictCode(`(a, b) => a ${operator} b`)] as const,
	),
	[Op.Neg, inStrictCode("(value) => -value")],
	[Op.Not, inStrictCode("(value) => !value")],
	[Op.ToNumber, inStrictCode("(value) => +value")],
	[Op.BitNot, inStrictCode("(value) => ~value")],
	[Op.TypeOf, inStrictCode("(value) => typeof value")],
	[Op.GetNamed, inStrictCode("(object, name) => object[name]")],
	[Op.SetNamed, inStrictCode(SET_PROPERTY)],
	[Op.SetNamedSloppy, inSloppyCode(SET_PROPERTY)],
	[Op.GetElement, inStrictCode("(object, key) => object[key]")],
	[Op.SetElement, inStrictCode(SET_PROPERTY)],
	[Op.SetElementSloppy, inSloppyCode(SET_PROPERTY)],
	[
		Op.PropertyKey,
		inStrictCode(`(object, key) => object === undefined || object === null
			? object[key]
			: Reflect.ownKeys({ [key]: 0 })[0]`),
	],
	[Op.CallValue, inStrictCode("(callee, values) => callee(...values)")],
	[
		Op.CallMethod,
		inStrictCode("(callee, [self, ...values]) => Reflect.apply(callee, self, values)"),
	],
]);

const CALL_WITH_ONE = "(callee, self, value) => Reflect.apply(callee, self, [value])";
const deleteStrict = inStrictCode(DELETE_PROPERTY);
const deleteSloppy = inSloppyCode(DELETE_PROPERTY);

const RUNTIME_OPERATIONS: Partial<Record<RuntimeName, Evaluate>> = {
	bigintLiteral: inStrictCode("(text) => BigInt(text)"),
	stringCodeUnits: inStrictCode(
		"(hex) => String.fromCharCode(...hex.match(/.{4}/g).map((unit) => parseInt(unit, 16)))",
	),
	hasProperty: inStrictCode("(key, object) => key in object"),
	instanceOf: inStrictCode("(value, type) => value instanceof type"),
	toNumeric: inStrictCode("(value) => value++"),
	numericUpdate: inStrictCode(
		"(value, by) => value + (typeof value === 'bigint' ? BigInt(by) : by)",
	),
	deleteProperty: (object, key, strict) =>
		strict ? deleteStrict(object, key) : deleteSloppy(object, key),
	uninitialized: (name) => {
		throw new ReferenceError(`Cannot access '${String(name)}' before initialization`);
	},
	assignConstant: () => {
		throw new TypeError("Assignment to constant variable.");
	},
	// A proxy can be constructed when its target can, which doesn't run for that.
	construct: inStrictCode(`(type, text, ...values) => {
		try {
			new (new Proxy(type, { construct: () => ({}) }))();
		} catch {
			throw new TypeError(text + " is not a constructor");
		}
		return new type(...values);
	}`),
	regexpExecCall: inStrictCode(CALL_WITH_ONE),
	regexpTestCall: inStrictCode(CALL_WITH_ONE),
	stringCharCodeAtCall: inStrictCode(CALL_WITH_ONE),
};

/** Runs a function without branches on `values`, as its SSA says and not its source. */
export function evaluated(
	{ ir, names }: LoweredBody,
	values: ReadonlyArray<unknown>,
): unknown {
	if (ir.blocks > 1) throw new Error(`${ir.name} has branches`);
	const results: Array<unknown> = [];
	for (let index = 0; index < ir.length; index++) {
		const op = ir.op[index]!;
		const a = ir.a[index]!;
		const b = ir.b[index]!;
		const c = ir.c[index]!;
		const list = () => Array.from(ir.operands.subarray(b, b + c), (at) => results[at]);
		const result = (): unknown => {
			const callee = calledValue(ir, index);
			if (callee !== undefined && typeof results[callee] !== "function") {
				const text = names[PositionName.called].get(ir.position[index]!);
				throw new TypeError(`${text} is not a function`);
			}
			switch (op) {
				case Op.Param:
					return values[a];
				case Op.Number:
					return ir.constants[a];
				case Op.String:
					return ir.names[a];
				case Op.Boolean:
					return a === 1;
				case Op.Null:
					return null;
				case Op.Undefined:
					return undefined;
				case Op.Runtime:
					return RUNTIME_OPERATIONS[RUNTIME[a]!.name]!(...list());
				case Op.GetNamed:
				case Op.SetNamed:
				case Op.SetNamedSloppy:
					return OPERATORS.get(op)!(results[a], ir.names[b], results[c]);
				case Op.CallValue:
				case Op.CallMethod:
					return OPERATORS.get(op)!(results[a], list());
				default:
					return OPERATORS.get(op)!(results[a], results[b], results[c]);
			}
		};
		if (op === Op.Return) return results[a];
		results.push(result());
	}
	throw new Error(`${ir.name} doesn't return`);
}

/** The value of the function that the operation at `index` calls, if it calls one. */
function calledValue(ir: FamilyIr, index: number): number | undefined {
	if (namedKind(ir, index) !== PositionName.called) return undefined;
	return ir.op[index] === Op.Runtime ? ir.operands[ir.b[index]!] : ir.a[index];
}

/**
 * The control reads the digits of some legacy decimals wrong, next to Node: before a fraction it
 * takes those up to the first 8 or 9 for octal ones, and it stops at a separator in the exponent.
 */
function hasMisreadDecimal(text: string): boolean {
	return numericLiterals(text).some((literal) =>
		/^0+[1-7][0-7]+[89]\d*\.|^0\d*[89]\d*e[+-]?\d+_/i.test(literal),
	);
}

/**
 * `ir` without the receiver that the control makes at the entry of a sloppy function with the
 * words `this` or `super` anywhere in its text, also where neither is the keyword.
 */
function withoutReceiver(ir: FamilyIr): FamilyIr {
	const count = 2;
	const isMade =
		ir.op[0] === Op.This && ir.op[1] === Op.Runtime && ir.a[1] === runtime("sloppyThis");
	if (!isMade) return ir;
	/** What is left of a column, which can hold values or where a list of them starts. */
	const rest = (name: "a" | "b" | "c") =>
		ir[name].slice(count).map((entry, index) => {
			const shape = OPERAND_SHAPE[ir.op[index + count]!]!;
			if (shape & OperandColumn[name]) return entry - count;
			// The receiver is the first operand in a list, so an operation without one stays at 0.
			return name === "b" && shape & OperandColumn.list ? Math.max(entry - 1, 0) : entry;
		});
	return {
		...ir,
		length: ir.length - count,
		op: ir.op.slice(count),
		a: rest("a"),
		b: rest("b"),
		c: rest("c"),
		position: ir.position.slice(count),
		blockStart: ir.blockStart.map((start) => Math.max(start - count, 0)),
		operands: ir.operands.slice(1).map((value) => value - count),
	};
}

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
	/** How many of those are the same without a receiver that only the control makes. */
	withoutReceiver: number;
	/** How many weren't compared, for a decimal that the control misreads. */
	misreadDecimal: number;
	/** How many names of values the control has for the functions that are the same. */
	names: number;
	/**
	 * The functions that differ, or that only one frontend has: `<name>@<entry>`, and then the
	 * names of values that differ.
	 */
	readonly different: Array<string>;
}

/** Compares each declaration in `source` with the same one in the other frontend. */
export function compareFrontends(source: string, options = MODULE): Comparison {
	const identity = ({ name, entry }: FamilyIr) => `${name}@${entry}`;
	const { names, functions } = parsed(source, options);
	const control = new Map(
		loweredByControl(source, options).map((each) => [identity(each.ir), each]),
	);
	const comparison: Comparison = {
		same: 0,
		withoutReceiver: 0,
		misreadDecimal: 0,
		names: 0,
		different: [],
	};
	for (const { body, start } of functions) {
		const candidate = lowered(body, names, start);
		const { ir } = candidate;
		const expected = control.get(identity(ir));
		control.delete(identity(ir));
		const text = source.slice(start, start + body[Header.length]!);
		const isSloppy = (body[Header.flags]! & BodyFlag.strict) === 0;
		if (expected === undefined) comparison.different.push(identity(ir));
		else if (isSloppy && hasMisreadDecimal(text)) comparison.misreadDecimal++;
		else {
			const isSame = isDeepStrictEqual(ir, expected.ir);
			const isSameButReceiver =
				!isSame &&
				!ir.op.includes(Op.This) &&
				isDeepStrictEqual(ir, withoutReceiver(expected.ir));
			const missing = missingNames(candidate, expected.names);
			if ((isSame || isSameButReceiver) && missing.length === 0) {
				comparison.same++;
				comparison.names += expected.names.length;
				if (isSameButReceiver) comparison.withoutReceiver++;
			} else comparison.different.push([identity(ir), ...missing].join());
		}
	}
	comparison.different.push(...control.keys());
	return comparison;
}

/**
 * The names of the control that `candidate` lacks or has another text for. One that only the
 * candidate has can be of an operation that the control optimized away.
 */
function missingNames(
	{ names }: LoweredBody,
	expected: ReadonlyArray<ValueName>,
): Array<string> {
	return expected.flatMap(({ kind, offset, text }) =>
		names[kind as keyof typeof names].get(offset) === text ? [] : [`${text}@${offset}`],
	);
}

/** A function of the repository, or code of one, as a declaration that stands alone. */
export interface Excerpt {
	readonly at: string;
	readonly source: string;
}

/**
 * The code of the repository, by whether the frontend supports it. Code that uses names from
 * around it is respelled as a declaration with those names as parameters after its own. Of such
 * code, only the first with the same text is here.
 */
export interface Excerpts {
	/** Function declarations that need nothing besides what the frontend supports. */
	readonly declarations: Array<Excerpt>;
	/** All other function declarations, as they are. */
	readonly others: Array<Excerpt>;
	/** Functions of any kind with a supported body, respelled. */
	readonly functions: Array<Excerpt>;
	/** Outside those: the longest runs of supported statements, each as the body of a function. */
	readonly statements: Array<Excerpt>;
	/** Outside all of those: the largest supported expressions, each as what a function returns. */
	readonly expressions: Array<Excerpt>;
}

/** Sorts the code in `src/<directory>`, going by the syntax tree of the production parser. */
export function excerptsOf(directory: string): Excerpts {
	const excerpts: Excerpts = {
		declarations: [],
		others: [],
		functions: [],
		statements: [],
		expressions: [],
	};
	const respelled = new Set<string>();
	const root = path.join(repositoryRoot, "src", directory);
	for (const file of readdirSync(root, { recursive: true, encoding: "utf8" }).sort()) {
		if (!file.endsWith(".ts") || file.endsWith(".d.ts")) continue;
		const text = stripCompactTypes(readFileSync(path.join(root, file), "utf8"), file);
		collect(text, file, excerpts, respelled);
	}
	return excerpts;
}

function collect(
	text: string,
	file: string,
	excerpts: Excerpts,
	respelled: Set<string>,
): void {
	const slice = (node: ESTree.Node) => text.slice(node.start, node.end);
	const covered = new Set<ESTree.Node>();
	/** A function with `parameters` and the code `body` of `nodes`, if that is supported. */
	const excerptOf = (
		nodes: ReadonlyArray<ESTree.Node>,
		body: string,
		parameters: ReadonlyArray<string> = [],
	): Respelled | undefined => {
		const names: Names = { used: new Set(), declared: new Set(parameters) };
		if (!nodes.every((node) => isSupported(node, names))) return undefined;
		if (names.used.has("arguments")) return undefined;
		const outside = [...names.used].filter((name) => !names.declared.has(name));
		const at = `${file}:${nodes[0]!.start}`;
		const name = `at ${at}`.replaceAll(/\W/g, "_");
		const code = `(${[...parameters, ...outside].join(", ")}) ${body}`;
		return {
			at,
			source: `function ${name}${code}`,
			code,
			hasOutside: outside.length > 0,
		};
	};
	const add = (group: Array<Excerpt>, excerpt: Respelled) => {
		if (respelled.has(excerpt.code)) return;
		respelled.add(excerpt.code);
		group.push(excerpt);
	};
	const addRuns = (statements: ReadonlyArray<ESTree.Node>) => {
		let run: Array<ESTree.Node> = [];
		const end = () => {
			const [first] = run;
			if (first === undefined) return;
			const body = `{ ${text.slice(first.start, run.at(-1)!.end)} }`;
			add(excerpts.statements, excerptOf(run, body)!);
			for (const statement of run) covered.add(statement);
			run = [];
		};
		for (const statement of statements)
			if (excerptOf([statement], "") === undefined) end();
			else run.push(statement);
		end();
	};
	traverseEstree(parseModule(text, { ranges: true, next: true }), (node) => {
		if (covered.has(node)) return false;
		switch (node.type) {
			case "FunctionDeclaration":
			case "FunctionExpression":
			case "ArrowFunctionExpression": {
				const { params, body } = node;
				const parameters = params.flatMap((parameter) =>
					parameter.type === "Identifier" ? [parameter.name] : [],
				);
				const isPlain =
					parameters.length === params.length &&
					!node.async &&
					!("generator" in node && node.generator);
				const code =
					body!.type === "BlockStatement" ? slice(body) : `{ return ${slice(body!)}; }`;
				const excerpt = isPlain ? excerptOf([body!], code, parameters) : undefined;
				if (node.type === "FunctionDeclaration")
					(excerpt && !excerpt.hasOutside ? excerpts.declarations : excerpts.others).push(
						{ at: `${file}:${node.start}`, source: slice(node) },
					);
				if (excerpt === undefined) return true;
				add(excerpts.functions, excerpt);
				return false;
			}
			case "Program":
			case "BlockStatement":
			case "StaticBlock":
				addRuns(node.body);
				return true;
			case "SwitchCase":
				addRuns(node.consequent);
				return true;
			case "AssignmentExpression":
			case "BinaryExpression":
			case "CallExpression":
			case "MemberExpression":
			case "NewExpression":
			case "UnaryExpression":
			case "UpdateExpression": {
				const excerpt = excerptOf([node], `{ return ${slice(node)}; }`);
				if (excerpt === undefined) return true;
				add(excerpts.expressions, excerpt);
				return false;
			}
		}
		return true;
	});
}

interface Respelled extends Excerpt {
	/** What follows the name of the function. */
	readonly code: string;
	readonly hasOutside: boolean;
}

interface Names {
	readonly used: Set<string>;
	readonly declared: Set<string>;
}

/** Whether the frontend supports all syntax in `node`, whose names it adds to `names`. */
function isSupported(node: ESTree.Node, names: Names): boolean {
	const all = (...nodes: ReadonlyArray<ESTree.Node | null | undefined>) =>
		nodes.every((child) => !child || isSupported(child, names));
	switch (node.type) {
		case "Identifier":
			names.used.add(node.name);
			return true;
		case "Literal":
			return !("regex" in node);
		case "UnaryExpression":
		case "UpdateExpression":
		case "ReturnStatement":
			return all(node.argument);
		case "BinaryExpression":
			return all(node.left, node.right);
		case "AssignmentExpression":
			return !/^(&&|\|\||\?\?)=$/.test(node.operator) && all(node.left, node.right);
		case "MemberExpression":
			return (
				!node.optional &&
				node.property.type !== "PrivateIdentifier" &&
				all(node.object, node.computed ? node.property : null)
			);
		case "CallExpression":
			return (
				!node.optional &&
				!(node.callee.type === "Identifier" && node.callee.name === "eval") &&
				all(node.callee, ...node.arguments)
			);
		case "NewExpression":
			return all(node.callee, ...node.arguments);
		case "ExpressionStatement":
			return all(node.expression);
		case "EmptyStatement":
			return true;
		case "BlockStatement":
			return all(...node.body);
		case "VariableDeclaration":
			return (
				/^(var|let|const)$/.test(node.kind) &&
				node.declarations.every(({ id, init }) => {
					if (id.type !== "Identifier") return false;
					names.declared.add(id.name);
					return all(init);
				})
			);
		default:
			return false;
	}
}

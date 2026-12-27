import { readdirSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { runInThisContext } from "node:vm";
import { parseModule, parseScript } from "meriyah";
import type { ESTree } from "meriyah";
import { PositionName } from "../../src/compiler/abi.ts";
import { BUILTINS } from "../../src/compiler/builtins.ts";
import { stripCompactTypes } from "../../src/compiler/compact-type-strip.ts";
import { traverseEstree } from "../../src/compiler/estree-traversal.ts";
import {
	BodyFlag,
	BodyReader,
	Header,
	outerNames,
} from "../../src/compiler/frontend/hir.ts";
import type { SealedBody } from "../../src/compiler/frontend/hir.ts";
import { lowerBody } from "../../src/compiler/frontend/lower.ts";
import type { LoweredBody } from "../../src/compiler/frontend/lower.ts";
import { NameTable } from "../../src/compiler/frontend/names.ts";
import { parseProgram } from "../../src/compiler/frontend/parser.ts";
import type { ParsedProgram, ParseOptions } from "../../src/compiler/frontend/parser.ts";
import { Rejection } from "../../src/compiler/frontend/rejection.ts";
import { verifyHir } from "../../src/compiler/frontend/verify-hir.ts";
import {
	BINARY_OPERATORS,
	GlobalRead,
	GlobalWrite,
	namedKind,
	Op,
	OPERAND_SHAPE,
	OperandColumn,
} from "../../src/compiler/ir.ts";
import type { FamilyIr } from "../../src/compiler/ir.ts";
import { GLOBAL_MODULE_TARGET } from "../../src/compiler/module-names.ts";
import type { ModuleTarget } from "../../src/compiler/module-names.ts";
import { RUNTIME, runtime } from "../../src/compiler/runtime-operations.ts";
import type { RuntimeName } from "../../src/compiler/runtime-operations.ts";
import { lowerModuleDeclarations } from "../../src/compiler/source.ts";
import type { AnalyzeOptions } from "../../src/compiler/source.ts";
import { verifySsa } from "../../src/compiler/verify-ssa.ts";
import { repositoryRoot, sha256 } from "./program.ts";

/** The names of every program that a test doesn't give a table of its own. */
const names = new NameTable(0);
export const MODULE: ParseOptions = { goal: "module", names };
export const SLOPPY: ParseOptions = { goal: "script", names };

export function parsed(source: string, options = MODULE): ParsedProgram {
	const program = parseProgram(source, options);
	if (program instanceof Rejection)
		throw new Error(
			`${program.message}: ${source.slice(program.start, program.start + 100)}`,
		);
	return program;
}

/** What a function is in, besides its place in that. */
export interface Surroundings {
	/** The code before it, which only the production frontend reads. */
	readonly before?: string;
	readonly control?: AnalyzeOptions;
}

/** The answers and the options that the production frontend has for a module. */
interface Module {
	readonly moduleTarget: (name: string) => ModuleTarget;
	readonly options: AnalyzeOptions;
}

/** A module that declares nothing. */
const EMPTY: Module = { moduleTarget: () => GLOBAL_MODULE_TARGET, options: {} };

/** What a body whose function is at offset `origin` lowers to, checked at both levels. */
export function lowered(
	body: SealedBody,
	names: NameTable,
	origin: number,
	{ moduleTarget, options }: Module = EMPTY,
): LoweredBody {
	verifyHir(body, names);
	const reader = new BodyReader(body, names);
	const result = lowerBody(body, names, {
		family: reader.name(reader.header(Header.name)),
		origin,
		fixedBuiltins: options.mutablePrimordials !== true,
		script: options.script !== undefined,
		answers: outerNames(body, names).map((name) => moduleTarget(name)),
		reject: (offset, message) => {
			throw new Error(`${message} @${offset}`);
		},
	});
	verifySsa(result.ir);
	return result;
}

/**
 * The functions that `source` declares, in its order, through the new frontend. The production
 * frontend has the answers for the names from outside them.
 */
export function loweredByCandidate(
	source: string,
	options = MODULE,
	around: Surroundings = {},
): Array<LoweredBody> {
	const { names, functions } = parsed(source, options);
	// The production frontend can't take the largest functions, which use no such names.
	const hasOuterNames = functions.some(({ body }) => body[Header.outers]! > 0);
	const module = hasOuterNames ? controlModule(source, options, around) : EMPTY;
	const origin = around.before?.length ?? 0;
	return functions.map(({ body, start }) => lowered(body, names, origin + start, module));
}

type ControlDeclaration = ReturnType<
	typeof lowerModuleDeclarations
>["declarations"][number];

/** What a frontend has for a function before anything optimizes that. */
interface ControlFunction {
	readonly ir: FamilyIr;
	readonly names: ControlDeclaration["names"];
}

/** A module of the production frontend that ends in `source`, which starts at `start`. */
export function controlModule(
	source: string,
	options = MODULE,
	{ before = "", control = {} }: Surroundings = {},
) {
	const analyzeOptions: AnalyzeOptions = {
		digest: sha256,
		...(options.goal === "script"
			? { script: options.strict ? "strict" : "sloppy" }
			: {}),
		...control,
	};
	const text = before + source;
	return {
		...lowerModuleDeclarations("main.js", "dependency", text, analyzeOptions),
		options: analyzeOptions,
		start: before.length,
	};
}

/** The same functions through the production frontend. */
export function loweredByControl(
	source: string,
	options = MODULE,
	around: Surroundings = {},
): Array<ControlFunction> {
	return functionsOf(controlModule(source, options, around));
}

function functionsOf({
	declarations,
	start,
}: ReturnType<typeof controlModule>): Array<ControlFunction> {
	return declarations
		.filter((declaration) => declaration.start >= start)
		.flatMap(({ families, names }) =>
			Array.from(families.values(), ({ ir }) => ({ ir, names })),
		)
		.filter(({ ir }) => ir.kind === "function")
		.sort((left, right) => left.ir.entry - right.ir.entry);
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
	[Op.IsNullish, inStrictCode("(value) => value === undefined || value === null")],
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
	referenceError: (message) => {
		throw new ReferenceError(String(message));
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

/** Those that need the global object of the program: the source of a function that does it. */
const GLOBAL_OPERATIONS: Partial<Record<RuntimeName, string>> = {
	globalObject: "() => globalThis",
	hasGlobal: "(name) => name in globalThis",
	deleteGlobal: "(name) => delete globalThis[name]",
};

/** How many operations `evaluated` runs before it takes a function for one that never ends. */
const STEPS = 100_000;

/**
 * Runs a function on `values`, as its SSA says and not its source. For the names from outside
 * it, `outside` evaluates a script where those are declared.
 */
export function evaluated(
	{ ir, names }: LoweredBody,
	values: ReadonlyArray<unknown>,
	outside: (script: string) => unknown = (script) => runInThisContext(script),
): unknown {
	const inScope = (source: string) => outside(source) as Evaluate;
	const assign = (name: string, value: unknown, isStrict: boolean) =>
		inScope(`${isStrict ? '"use strict"; ' : ""}(value) => { ${name} = value }`)(value);
	const localFunction = (index: number) => {
		const callee = ir.callees[index]!;
		if (callee.kind !== "local") throw new Error(`${ir.name} calls a ${callee.kind}`);
		return inScope(callee.family);
	};
	const results = new Array<unknown>(ir.length);
	let index = 0;
	for (let step = 0; step < STEPS; step++) {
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
				case Op.Runtime: {
					const { name } = RUNTIME[a]!;
					const operation = RUNTIME_OPERATIONS[name] ?? inScope(GLOBAL_OPERATIONS[name]!);
					return operation(...list());
				}
				case Op.Global: {
					const name = ir.names[a]!;
					return outside(
						b === GlobalRead.typeof ? `"${name}" in globalThis ? ${name} : void 0` : name,
					);
				}
				case Op.SetGlobal:
					return assign(ir.names[a]!, results[c], b === GlobalWrite.strict);
				case Op.ModuleRead:
					return outside(ir.names[b]!);
				case Op.ModuleAssign: {
					const [, name, value] = list();
					return assign(name as string, value, true);
				}
				case Op.ConstantRead:
					return outside(ir.constantRefs[a]!.name);
				case Op.FunctionValue:
					return localFunction(a);
				case Op.Call:
					return localFunction(a)(...list());
				case Op.BuiltinCall: {
					const { owner, name } = BUILTINS[a]!;
					return inScope(`${owner}.${name}`)(...list());
				}
				case Op.ToNumber:
					// Unlike the operator, a call of `Number` converts a BigInt.
					return b === 1 ? Number(results[a]) : OPERATORS.get(op)!(results[a]);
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
		switch (op) {
			case Op.Return:
				return results[a];
			case Op.Throw:
				throw results[a];
			case Op.Branch:
				index = ir.blockStart[results[a] ? b : c]!;
				continue;
			case Op.Jump: {
				// The block starts with a phi for each value, all of which get theirs at once.
				const passed = list();
				index = ir.blockStart[a]!;
				for (const value of passed) results[index++] = value;
				continue;
			}
		}
		results[index] = result();
		index++;
	}
	throw new Error(`${ir.name} doesn't return in ${STEPS} steps`);
}

/** The value of the function that the operation at `index` calls, if it calls one. */
function calledValue(ir: FamilyIr, index: number): number | undefined {
	if (namedKind(ir, index) !== PositionName.called) return undefined;
	return ir.op[index] === Op.Runtime ? ir.operands[ir.b[index]!] : ir.a[index];
}

/**
 * The values in the sloppy function `text` that the control reads wrong, next to Node: before a
 * fraction it takes the digits of a legacy decimal up to the first 8 or 9 for octal ones, and it
 * stops at a separator in the exponent.
 */
function misreadDecimals(text: string): ReadonlySet<number> {
	return new Set(
		numericLiterals(text)
			.filter((literal) =>
				/^0+[1-7][0-7]+[89]\d*\.|^0\d*[89]\d*e[+-]?\d+_/i.test(literal),
			)
			.map((literal) => Number(literal.replaceAll("_", ""))),
	);
}

/** Two functions with a mark in place of each of `values` that is another one in the second. */
function withoutMisread(
	first: ControlFunction,
	second: ControlFunction,
	values: ReadonlySet<number>,
): [ControlFunction, ControlFunction] {
	const pairs = Array.from(first.ir.constants, (value, index) => ({
		index,
		value,
		misread: second.ir.constants[index],
	})).filter(({ value, misread }) => values.has(value) && misread !== value);
	const masked = ({ ir, names }: ControlFunction, side: "value" | "misread") => {
		const constants = ir.constants.slice();
		for (const { index } of pairs) constants[index] = 0;
		const text = (from: string | undefined) =>
			pairs.reduce((rest, pair) => rest?.replaceAll(String(pair[side]), "?"), from);
		const kind = (of: ReadonlyMap<number, string | undefined>) =>
			new Map(Array.from(of, ([at, name]) => [at, text(name)] as const));
		return {
			ir: { ...ir, constants, names: ir.names.map((name) => text(name)!) },
			names: { 0: kind(names[0]), 1: kind(names[1]), 2: kind(names[2]) },
		};
	};
	return [masked(first, "value"), masked(second, "misread")];
}

/**
 * `ir` without the object for `this` that the control makes at the entry of a sloppy function.
 * To make it once, before anything else can, the control goes by whether the words `this` or
 * `super` are anywhere in the text. In a string, a comment or a longer name they are no use of
 * it, and the frontend, which reads the code first, makes nothing for them. So this is only for
 * a function that uses neither. Without that object at its entry, `ir` comes back as it is.
 */
export function withoutReceiver(ir: FamilyIr): FamilyIr {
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

/**
 * `source` with another name for its labels called `arguments`, if it has any. The control takes
 * such a name for a use of the arguments, and makes the object of them for it.
 */
function withoutArgumentsLabels(source: string, options: ParseOptions): string {
	if (!/arguments|\\u/.test(source)) return source;
	const isModule = options.goal === "module";
	const parse = isModule ? parseModule : parseScript;
	let text = source;
	const program = parse(source, { ranges: true, next: true, webcompat: !isModule });
	traverseEstree(program, (node) => {
		const isJump = node.type === "BreakStatement" || node.type === "ContinueStatement";
		const label = isJump || node.type === "LabeledStatement" ? node.label : undefined;
		if (label?.name === "arguments") {
			const { start = 0, end = 0 } = label;
			text = `${text.slice(0, start)}${"argumentz".padEnd(end - start)}${text.slice(end)}`;
		}
		return true;
	});
	return text;
}

function numericLiterals(text: string): Array<string> {
	const literals: Array<string> = [];
	parseScript(text, {
		webcompat: true,
		onToken: (kind: string, start: number, end: number) => {
			if (kind === "NumericLiteral") literals.push(text.slice(start, end));
		},
	});
	return literals;
}

interface Match {
	readonly isSame: boolean;
	/** Whether it is the same without a receiver that only the control makes. */
	readonly withoutReceiver: boolean;
	/** Whether it is compared without the decimals that the control misreads. */
	readonly misreadDecimal: boolean;
	/** The names of values that differ. */
	readonly differentNames: ReadonlyArray<string>;
}

/** Compares one function in both frontends. `sloppyText` is its source if it isn't strict. */
export function matchOf(
	candidate: ControlFunction,
	control: ControlFunction,
	sloppyText = "",
): Match {
	const misread = misreadDecimals(sloppyText);
	const [actual, expected] =
		misread.size > 0 ? withoutMisread(candidate, control, misread) : [candidate, control];
	const isSame = isDeepStrictEqual(actual.ir, expected.ir);
	const isSameButReceiver =
		!isSame &&
		!actual.ir.op.includes(Op.This) &&
		isDeepStrictEqual(actual.ir, withoutReceiver(expected.ir));
	const names = differentNames(actual, expected);
	return {
		isSame: (isSame || isSameButReceiver) && names.length === 0,
		withoutReceiver: isSameButReceiver,
		misreadDecimal: misread.size > 0,
		differentNames: names,
	};
}

export interface Comparison {
	/** How many functions both frontends lower to the same. */
	same: number;
	/** How many of those are the same without a receiver that only the control makes. */
	withoutReceiver: number;
	/** How many of those are the same but for a decimal that the control misreads. */
	misreadDecimal: number;
	/** How many of those are the same but for what the control makes for a label. */
	argumentsLabel: number;
	/** How many names of values the functions that are the same have. */
	names: number;
	/**
	 * The functions that differ, or that only one frontend has: `<name>@<entry>`, and then the
	 * names of values that differ.
	 */
	readonly different: Array<string>;
}

/**
 * Compares each declaration in `source` with the same one in the other frontend. A script can
 * declare a name twice. It then only ever runs the last one, which is all that the control has,
 * so the others are only checked.
 */
export function compareFrontends(
	source: string,
	options = MODULE,
	around: Surroundings = {},
): Comparison {
	const identity = ({ name, entry }: FamilyIr) => `${name}@${entry}`;
	const { names, functions } = parsed(source, options);
	const module = controlModule(source, options, around);
	const byIdentity = (of: ReturnType<typeof controlModule>) =>
		new Map(functionsOf(of).map((each) => [identity(each.ir), each]));
	const control = byIdentity(module);
	const relabeled = withoutArgumentsLabels(source, options);
	const controlWithoutLabels =
		relabeled === source
			? control
			: byIdentity(controlModule(relabeled, options, around));
	const declarations = new Map(
		functions.map(({ body, start }) => {
			const result = lowered(body, names, module.start + start, module);
			return [result.ir.name, { result, body, start }];
		}),
	);
	const comparison: Comparison = {
		same: 0,
		withoutReceiver: 0,
		misreadDecimal: 0,
		argumentsLabel: 0,
		names: 0,
		different: [],
	};
	for (const { result, body, start } of declarations.values()) {
		const id = identity(result.ir);
		const original = control.get(id);
		const expected = controlWithoutLabels.get(id);
		control.delete(id);
		if (original === undefined || expected === undefined) {
			comparison.different.push(id);
			continue;
		}
		const isStrict = (body[Header.flags]! & BodyFlag.strict) !== 0;
		const text = source.slice(start, start + body[Header.length]!);
		const match = matchOf(result, expected, isStrict ? "" : text);
		if (!match.isSame) {
			comparison.different.push([id, ...match.differentNames].join());
			continue;
		}
		comparison.same++;
		for (const kind of Object.values(PositionName))
			comparison.names += result.names[kind].size;
		if (match.withoutReceiver) comparison.withoutReceiver++;
		if (match.misreadDecimal) comparison.misreadDecimal++;
		if (!isDeepStrictEqual(original.ir, expected.ir)) comparison.argumentsLabel++;
	}
	comparison.different.push(...control.keys());
	return comparison;
}

/** The names that only one of two functions has, or that have another text in each. */
export function differentNames(
	first: ControlFunction,
	second: ControlFunction,
): Array<string> {
	return Object.values(PositionName).flatMap((kind) => {
		const [left, right] = [first.names[kind], second.names[kind]];
		return [...new Set([...left.keys(), ...right.keys()])]
			.filter((at) => !left.has(at) || !right.has(at) || left.get(at) !== right.get(at))
			.map((at) => `${left.get(at)}/${right.get(at)}@${at}`);
	});
}

/** A function of the repository, or code of one, as a declaration that stands alone. */
export interface Excerpt {
	readonly at: string;
	readonly source: string;
	/** For respelled code: the same with the names from around it left out of its parameters. */
	readonly open?: string;
}

/**
 * The code of the repository, by whether the frontend supports it. Code that uses names from
 * around it is respelled as a declaration with those names as parameters after its own. Of such
 * code, only the first with the same text is here.
 */
export interface Excerpts {
	/** Function declarations that only need what the frontend supports, as they are. */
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
		const context: Context = {
			used: new Set(),
			lexical: new Set(),
			variables: new Set(parameters),
			isInLoop: false,
			labels: [],
		};
		if (!nodes.every((node) => isSupported(node, context))) return undefined;
		const { used, lexical, variables } = context;
		if (used.has("arguments")) return undefined;
		const outside = [...used].filter(
			(name) => !lexical.has(name) && !variables.has(name),
		);
		const at = `${file}:${nodes[0]!.start}`;
		const name = `at ${at}`.replaceAll(/\W/g, "_");
		const code = `(${[...parameters, ...outside].join(", ")}) ${body}`;
		return {
			at,
			source: `function ${name}${code}`,
			open: `function ${name}(${parameters.join(", ")}) ${body}`,
			code,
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
					(excerpt ? excerpts.declarations : excerpts.others).push({
						at: `${file}:${node.start}`,
						source: slice(node),
					});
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
			case "ChainExpression":
			case "ConditionalExpression":
			case "LogicalExpression":
			case "MemberExpression":
			case "NewExpression":
			case "SequenceExpression":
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
}

/** What is around a node in an excerpt, and what is found in it. */
interface Context {
	/** The names that the innermost scope uses, and those that it declares itself. */
	readonly used: Set<string>;
	readonly lexical: Set<string>;
	/** Every `var` and parameter. */
	readonly variables: Set<string>;
	readonly isInLoop: boolean;
	readonly labels: ReadonlyArray<string>;
}

/** Whether the frontend supports all syntax in `node`, whose names it adds to `context`. */
function isSupported(node: ESTree.Node, context: Context): boolean {
	type Children = ReadonlyArray<ESTree.Node | null | undefined>;
	const allIn = (inner: Context, children: Children) =>
		children.every((child) => !child || isSupported(child, inner));
	const all = (...children: Children) => allIn(context, children);
	/** Takes a scope, which hides its own names from what is around it. */
	const scope = (enter: (inner: Context) => boolean) => {
		const inner = { ...context, used: new Set<string>(), lexical: new Set<string>() };
		if (!enter(inner)) return false;
		for (const name of inner.used) if (!inner.lexical.has(name)) context.used.add(name);
		return true;
	};
	switch (node.type) {
		case "Identifier":
			context.used.add(node.name);
			return true;
		case "Literal":
			return !("regex" in node);
		case "UnaryExpression":
		case "UpdateExpression":
		case "ReturnStatement":
		case "ThrowStatement":
			return all(node.argument);
		case "AssignmentExpression":
		case "BinaryExpression":
		case "LogicalExpression":
			return all(node.left, node.right);
		case "ConditionalExpression":
		case "IfStatement":
			return all(node.test, node.consequent, node.alternate);
		case "SequenceExpression":
			return all(...node.expressions);
		case "ChainExpression":
		case "ExpressionStatement":
			return all(node.expression);
		case "MemberExpression":
			return (
				node.property.type !== "PrivateIdentifier" &&
				all(node.object, node.computed ? node.property : null)
			);
		case "CallExpression": {
			const { callee, optional } = node;
			const isEval = callee.type === "Identifier" && callee.name === "eval" && !optional;
			const isMethodOfChain =
				callee.type === "ChainExpression" &&
				callee.expression.type === "MemberExpression";
			return !isEval && !isMethodOfChain && all(callee, ...node.arguments);
		}
		case "NewExpression":
			return all(node.callee, ...node.arguments);
		case "EmptyStatement":
			return true;
		case "BlockStatement":
			return scope((inner) => allIn(inner, node.body));
		case "WhileStatement":
		case "DoWhileStatement":
			return all(node.test) && allIn({ ...context, isInLoop: true }, [node.body]);
		case "ForStatement":
			return scope(
				(inner) =>
					allIn(inner, [node.init, node.test, node.update]) &&
					allIn({ ...inner, isInLoop: true }, [node.body]),
			);
		case "LabeledStatement":
			return allIn({ ...context, labels: [...context.labels, node.label.name] }, [
				node.body,
			]);
		case "BreakStatement":
		case "ContinueStatement":
			return node.label ? context.labels.includes(node.label.name) : context.isInLoop;
		case "VariableDeclaration":
			return (
				/^(var|let|const)$/.test(node.kind) &&
				node.declarations.every(({ id, init }) => {
					if (id.type !== "Identifier") return false;
					(node.kind === "var" ? context.variables : context.lexical).add(id.name);
					return all(init);
				})
			);
		default:
			return false;
	}
}

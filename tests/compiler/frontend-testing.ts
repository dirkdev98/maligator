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
import { planOf } from "../../src/compiler/frontend/closure-plan.ts";
import type { ClosurePlan } from "../../src/compiler/frontend/closure-plan.ts";
import {
	BodyFlag,
	BodyReader,
	Header,
	outerNames,
} from "../../src/compiler/frontend/hir.ts";
import type { FunctionHir } from "../../src/compiler/frontend/hir.ts";
import { lowerFunction } from "../../src/compiler/frontend/lower.ts";
import type { LoweredFunction } from "../../src/compiler/frontend/lower.ts";
import { lowerCandidateModule } from "../../src/compiler/frontend/module.ts";
import { NameTable } from "../../src/compiler/frontend/names.ts";
import { parseProgram } from "../../src/compiler/frontend/parser.ts";
import type { ParsedProgram, ParseOptions } from "../../src/compiler/frontend/parser.ts";
import { Rejection } from "../../src/compiler/frontend/rejection.ts";
import { verifyFunction } from "../../src/compiler/frontend/verify-hir.ts";
import type { ModuleRole } from "../../src/compiler/graph.ts";
import {
	BINARY_OPERATORS,
	forEachValueOperand,
	GlobalRead,
	GlobalWrite,
	namedKind,
	Op,
	OPERAND_SHAPE,
	OperandColumn,
} from "../../src/compiler/ir.ts";
import type { FamilyIr } from "../../src/compiler/ir.ts";
import type { OptimizeDeclarationInputs } from "../../src/compiler/lowered-declaration.ts";
import { GLOBAL_MODULE_TARGET } from "../../src/compiler/module-names.ts";
import type { ModuleTarget } from "../../src/compiler/module-names.ts";
import { RUNTIME, runtime } from "../../src/compiler/runtime-operations.ts";
import type { RuntimeName } from "../../src/compiler/runtime-operations.ts";
import { lowerModuleDeclarations } from "../../src/compiler/source.ts";
import type { AnalyzeOptions } from "../../src/compiler/source.ts";
import { verifySsa } from "../../src/compiler/verify-ssa.ts";
import { firstDifference } from "./frontend-evidence.ts";
import { projectedPlans, topLevelFunctions } from "./frontend-plans.ts";
import { repositoryRoot, sha256 } from "./program.ts";

/** The names of every program that a test doesn't give a table of its own. */
const names = new NameTable(0);
export const MODULE: ParseOptions = { goal: "module", names };
export const SLOPPY: ParseOptions = { goal: "script", names };

export const GOALS = ["module", "commonjs", "sloppy", "strict"] as const;
export type Goal = (typeof GOALS)[number];

export function analyzeOptions(goal: Goal): AnalyzeOptions {
	return {
		digest: sha256,
		...(goal === "commonjs" ? { commonJS: [] } : {}),
		...(goal === "strict" || goal === "sloppy" ? { script: goal } : {}),
	};
}

export function parsed(source: string, options = MODULE): ParsedProgram {
	const program = parseProgram(source, options);
	if (program instanceof Rejection)
		throw new Error(
			`${program.message}: ${source.slice(program.start, program.start + 100)}`,
		);
	return program;
}

export interface PlanTree extends Omit<ClosurePlan, "hoisted" | "visible"> {
	readonly functions: ReadonlyArray<PlanTree>;
}

export function foundPlans({ body, functions }: FunctionHir, names: NameTable): PlanTree {
	const { hoisted: _, visible: _visible, ...plan } = planOf(new BodyReader(body, names));
	return { ...plan, functions: functions.map((each) => foundPlans(each, names)) };
}

/** What a function is in, besides its place in that. */
export interface Surroundings {
	readonly before?: string;
	readonly control?: AnalyzeOptions;
	readonly id?: string;
	readonly role?: ModuleRole;
	readonly program?: ESTree.Program;
}

interface Module {
	readonly moduleTarget: (name: string) => ModuleTarget;
	readonly createdRequireSites: ReadonlyMap<number, string>;
	readonly options: AnalyzeOptions;
	readonly inputs: Pick<
		OptimizeDeclarationInputs,
		"id" | "mutablePrimordials" | "runtimeSource"
	>;
}

/** A module that declares nothing. */
const EMPTY: Module = {
	moduleTarget: () => GLOBAL_MODULE_TARGET,
	createdRequireSites: new Map(),
	options: {},
	inputs: { id: "main.js", mutablePrimordials: false, runtimeSource: false },
};

/** What a function has in the SSA of a frontend, before anything optimizes that. */
export interface Lowered extends LoweredFunction {
	/** That of the function itself, without those in it. */
	readonly ir: FamilyIr;
}

/** What a function at offset `origin` of a module lowers to, checked at both levels. */
export function lowered(
	written: FunctionHir,
	names: NameTable,
	origin: number,
	module: Module = EMPTY,
	exported = false,
): Lowered {
	verifyFunction(written, names);
	const { body } = written;
	const { moduleTarget, options, createdRequireSites, inputs } = module;
	const reader = new BodyReader(body, names);
	const family = reader.name(reader.header(Header.name));
	const result = lowerFunction(written, names, {
		family,
		origin,
		exported,
		fixedBuiltins: !inputs.mutablePrimordials,
		script: options.script !== undefined,
		module: {
			source: inputs.id,
			entry: false,
			runtimeImports: inputs.runtimeSource,
			meta: { kind: "state", slot: 0, hoisted: true, mutable: true },
		},
		evalModuleScope: new Map(),
		answers: outerNames(body, names).map((name) => moduleTarget(name)),
		createdRequires: createdRequireSites,
		reject: (offset, message) => {
			throw new Error(`${message} @${offset}`);
		},
	});
	for (const { ir } of result.families.values()) verifySsa(ir);
	return { ...result, ir: result.families.get(family)!.ir };
}

/** The functions that `source` declares, in source order. */
export function loweredByCandidate(
	source: string,
	options = MODULE,
	around: Surroundings = {},
): Array<Lowered> {
	const { names, functions } = parsed(source, options);
	const needsModule =
		functions.some(
			({ body, functions: written }) => body[Header.outers]! > 0 || written.length > 0,
		) ||
		around.before !== undefined ||
		around.control !== undefined;
	const module = needsModule
		? candidateModule(source, options, around)
		: {
				...EMPTY,
				options: optionsOf(options),
			};
	const origin = around.before?.length ?? 0;
	return functions.map((each) => lowered(each, names, origin + each.start, module));
}

function optionsOf(options: ParseOptions, overrides?: AnalyzeOptions): AnalyzeOptions {
	const goal = options.commonJS
		? "commonjs"
		: options.goal === "module"
			? "module"
			: options.strict
				? "strict"
				: "sloppy";
	return { ...analyzeOptions(goal), ...overrides };
}

export function candidateModule(
	source: string,
	options = MODULE,
	{
		before = "",
		control,
		id = options.dialect === "typescript" ? "main.ts" : "main.js",
		role = "dependency",
	}: Surroundings = {},
) {
	const context = optionsOf(options, control);
	return {
		...lowerCandidateModule(id, role, before + source, context, { names: options.names }),
		options: context,
	};
}

/** A module of the production frontend that ends in `source`, which starts at `start`. */
export function controlModule(
	source: string,
	options = MODULE,
	{
		before = "",
		control = {},
		id = "main.js",
		role = "dependency",
		program,
	}: Surroundings = {},
) {
	const context = optionsOf(options, control);
	const text = before + source;
	let nodes: ReturnType<typeof topLevelFunctions> | undefined;
	const functionAt = (start: number) => {
		nodes ??= topLevelFunctions(
			program ??
				(options.goal === "module"
					? parseModule(text, { ranges: true, next: true })
					: parseScript(text, {
							ranges: true,
							next: true,
							webcompat: true,
							impliedStrict: options.strict === true,
						})),
		);
		return nodes.get(start)!;
	};
	return {
		...lowerModuleDeclarations(id, role, text, context),
		options: context,
		source: id,
		start: before.length,
		plans: (written: FunctionHir, names: NameTable, origin: number) =>
			projectedPlans(written, names, functionAt(origin)),
	};
}

/** The same functions through the production frontend. */
export function loweredByControl(
	source: string,
	options = MODULE,
	around: Surroundings = {},
): Array<Lowered> {
	return functionsOf(controlModule(source, options, around));
}

function functionsOf({
	declarations,
	start,
}: ReturnType<typeof controlModule>): Array<Lowered> {
	return declarations
		.filter((declaration) => declaration.start >= start)
		.flatMap(({ name, families, names }) => {
			const { ir } = families.get(name)!;
			return ir.kind === "function" ? [{ ir, families, names }] : [];
		})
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

/** What a context has for a binding that has no value yet. */
const UNSET = Symbol("unset");

function valueIn(context: unknown, slot: unknown, name: unknown): unknown {
	const value = (context as Array<unknown>)[slot as number];
	return value === UNSET ? uninitialized(name) : value;
}

function uninitialized(name: unknown): never {
	throw new ReferenceError(`Cannot access '${String(name)}' before initialization`);
}

const RUNTIME_OPERATIONS: Partial<Record<RuntimeName, Evaluate>> = {
	newContext: (size) => new Array<unknown>(size as number).fill(UNSET),
	copyContext: (context) => [...(context as Array<unknown>)],
	readContext: valueIn,
	initializeContext: (context, slot, value) => {
		(context as Array<unknown>)[slot as number] = value;
	},
	assignContext: (context, slot, value, name) => {
		valueIn(context, slot, name);
		(context as Array<unknown>)[slot as number] = value;
	},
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
	uninitialized,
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

/**
 * Those that need the global names of the program: the script that does it for `name`. A script
 * finds a `let` or `const` of another one before a property of the global object.
 */
const GLOBAL_OPERATIONS: Partial<Record<RuntimeName, (name: string) => string>> = {
	globalObject: () => "globalThis",
	hasGlobal: (name) => `
		if ("${name}" in globalThis) true;
		else try { ${name}; true } catch (error) { error.message !== "${name} is not defined" }`,
	deleteGlobal: (name) => `delete ${name}`,
};

/** How many operations `evaluated` runs before it takes a function for one that never ends. */
const STEPS = 100_000;

/**
 * Runs a function on `values`, as its SSA says and not its source. For the names from outside
 * it, `outside` evaluates a script where those are declared.
 */
export function evaluated(
	lowered: Lowered,
	values: ReadonlyArray<unknown>,
	outside: (script: string) => unknown = (script) => runInThisContext(script),
): unknown {
	return new Evaluation(lowered, outside).run(lowered.ir, values, new Map(), undefined);
}

/** By the name of a binding: what a function took of it when it was made. */
type Captures = Map<string, unknown>;

class Evaluation {
	readonly #lowered: Lowered;
	readonly #outside: (script: string) => unknown;

	constructor(lowered: Lowered, outside: (script: string) => unknown) {
		this.#lowered = lowered;
		this.#outside = outside;
	}

	#inScope(source: string): Evaluate {
		return this.#outside(source) as Evaluate;
	}

	#assign(name: string, value: unknown, isStrict: boolean): unknown {
		const parameter = name === "value" ? "other" : "value";
		return this.#inScope(
			`${isStrict ? '"use strict"; ' : ""}(${parameter}) => { ${name} = ${parameter} }`,
		)(value);
	}

	/** The function that another one makes, whose code the family `name` has. */
	#closure(name: string, captures: Captures): Evaluate {
		const { ir } = this.#lowered.families.get(name)!;
		const run = (values: ReadonlyArray<unknown>) => this.run(ir, values, captures, made);
		const made: Evaluate = ir.constructible
			? function (...values) {
					return run(values);
				}
			: (...values) => run(values);
		Object.defineProperty(made, "name", { value: ir.functionName });
		return Object.defineProperty(made, "length", { value: ir.functionLength });
	}

	/** Runs the code of `self`, which took `captures` when it was made. */
	run(
		ir: FamilyIr,
		values: ReadonlyArray<unknown>,
		captures: Captures,
		self: Evaluate | undefined,
	): unknown {
		const localFunction = (index: number) => {
			const callee = ir.callees[index]!;
			if (callee.kind !== "local") throw new Error(`${ir.name} calls a ${callee.kind}`);
			return this.#inScope(callee.family);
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
					const text = this.#lowered.names[PositionName.called].get(ir.position[index]!);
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
					case Op.Invocation:
						return self;
					case Op.Captures:
						return new Map<string, unknown>();
					case Op.CaptureStore:
						return (results[c] as Captures).set(ir.bindings[a]!, results[b]);
					case Op.CaptureRead: {
						const name = ir.bindings[a]!;
						if (!captures.has(name)) throw new Error(`${ir.name} has no ${name}`);
						return captures.get(name);
					}
					case Op.Closure:
						return this.#closure(ir.closures[a]!, results[b] as Captures);
					case Op.Runtime: {
						const { name } = RUNTIME[a]!;
						const operation = RUNTIME_OPERATIONS[name];
						if (operation) return operation(...list());
						return this.#outside(GLOBAL_OPERATIONS[name]!(String(list()[0])));
					}
					case Op.Global: {
						const name = ir.names[a]!;
						return this.#outside(
							b === GlobalRead.typeof
								? `typeof ${name} === "undefined" ? void 0 : ${name}`
								: name,
						);
					}
					case Op.SetGlobal:
						return this.#assign(ir.names[a]!, results[c], b === GlobalWrite.strict);
					case Op.ModuleRead:
						return this.#outside(ir.names[b]!);
					case Op.ModuleAssign: {
						const [, name, value] = list();
						return this.#assign(name as string, value, true);
					}
					case Op.ConstantRead:
						return this.#outside(ir.constantRefs[a]!.name);
					case Op.FunctionValue:
						return localFunction(a);
					case Op.Call:
						return localFunction(a)(...list());
					case Op.BuiltinCall: {
						const { owner, name } = BUILTINS[a]!;
						return this.#inScope(`${owner}.${name}`)(...list());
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
}

/** The value of the function that the operation at `index` calls, if it calls one. */
function calledValue(ir: FamilyIr, index: number): number | undefined {
	if (namedKind(ir, index) !== PositionName.called) return undefined;
	return ir.op[index] === Op.Runtime ? ir.operands[ir.b[index]!] : ir.a[index];
}

/** One of the functions of a declaration, with the names of the whole declaration. */
interface Compared {
	readonly ir: FamilyIr;
	readonly names: Lowered["names"];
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
	first: Compared,
	second: Compared,
	values: ReadonlySet<number>,
): [Compared, Compared] {
	const pairs = Array.from(first.ir.constants, (value, index) => ({
		index,
		value,
		misread: second.ir.constants[index],
	})).filter(({ value, misread }) => values.has(value) && misread !== value);
	const masked = ({ ir, names }: Compared, side: "value" | "misread") => {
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
 * Removes an unused entry receiver and its boxing operation. Both entry values can be
 * referenced independently in a function that uses its receiver.
 */
export function withoutReceiver(ir: FamilyIr): FamilyIr {
	const count = 2;
	// A function expression with a name starts with a value for that.
	const at = ir.op[0] === Op.Invocation ? 1 : 0;
	const isMade =
		ir.op[at] === Op.This &&
		ir.op[at + 1] === Op.Runtime &&
		ir.a[at + 1] === runtime("sloppyThis");
	if (!isMade) return ir;
	let used = false;
	for (let index = at + count; index < ir.length && !used; index++) {
		forEachValueOperand(ir, index, (value) => {
			used ||= value === at || value === at + 1;
		});
	}
	if (used) return ir;
	const isLeft = (_: number, index: number) => index < at || index >= at + count;
	const valueLeft = (value: number) => (value < at ? value : value - count);
	/** What is left of a column, which can hold values or where a list of them starts. */
	const rest = (name: "a" | "b" | "c") =>
		ir[name]
			.map((entry, index) => {
				const shape = OPERAND_SHAPE[ir.op[index]!]!;
				if (shape & OperandColumn[name]) return valueLeft(entry);
				// The receiver is the first operand in a list, so an operation without one stays at 0.
				return name === "b" && shape & OperandColumn.list
					? Math.max(entry - 1, 0)
					: entry;
			})
			.filter(isLeft);
	return {
		...ir,
		length: ir.length - count,
		op: ir.op.filter(isLeft),
		a: rest("a"),
		b: rest("b"),
		c: rest("c"),
		position: ir.position.filter(isLeft),
		blockStart: ir.blockStart.map((start) => Math.max(start - count, 0)),
		operands: ir.operands.slice(1).map(valueLeft),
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
export function matchOf(candidate: Compared, control: Compared, sloppyText = ""): Match {
	const misread = misreadDecimals(sloppyText);
	const [actual, expected] =
		misread.size > 0 ? withoutMisread(candidate, control, misread) : [candidate, control];
	const isSame = firstDifference(actual.ir, expected.ir) === undefined;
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
	/** How many declarations both frontends lower to the same, with all functions in them. */
	same: number;
	/** How many functions those are together. */
	functions: number;
	/** How many of those are the same without a receiver that only the control makes. */
	withoutReceiver: number;
	/** How many of those are the same but for a decimal that the control misreads. */
	misreadDecimal: number;
	/** How many of those are the same but for what the control makes for a label. */
	argumentsLabel: number;
	/** How many names of values the declarations have. */
	names: number;
	/**
	 * The functions that differ, or the declarations that only one frontend has:
	 * `<name>@<entry>`, and then the names of values that differ.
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
		functions.map((written) => {
			const result = lowered(written, names, module.start + written.start, module);
			return [result.ir.name, { result, ...written }];
		}),
	);
	const comparison: Comparison = {
		same: 0,
		functions: 0,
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
		const text = isStrict ? "" : source.slice(start, start + body[Header.length]!);
		const matches = [...result.families].map(([family, { ir, owner, initializers }]) => {
			const reference = expected.families.get(family);
			if (reference === undefined || owner !== reference.owner)
				return { different: `${identity(ir)} in ${owner}` };
			if (!isDeepStrictEqual(initializers, reference.initializers))
				return { different: `${identity(ir)} initializers` };

			const match = matchOf(
				{ ir, names: result.names },
				{ ir: reference.ir, names: expected.names },
				text,
			);
			return match.isSame
				? match
				: { different: [identity(ir), ...match.differentNames].join() };
		});
		const different = matches.flatMap((match) =>
			"different" in match ? [match.different] : [],
		);
		const [made, needed] = [result, expected].map(({ families }) => [...families.keys()]);
		if (!isDeepStrictEqual(made, needed))
			different.push(`${id} makes ${made!.join()} and not ${needed!.join()}`);
		if (different.length > 0) {
			comparison.different.push(...different);
			continue;
		}
		const has = (key: "withoutReceiver" | "misreadDecimal") =>
			matches.some((match) => !("different" in match) && match[key]) ? 1 : 0;
		comparison.same++;
		comparison.functions += matches.length;
		comparison.withoutReceiver += has("withoutReceiver");
		comparison.misreadDecimal += has("misreadDecimal");
		if (!isDeepStrictEqual(original.families, expected.families))
			comparison.argumentsLabel++;
		for (const kind of Object.values(PositionName))
			comparison.names += result.names[kind].size;
	}
	comparison.different.push(...control.keys());
	return comparison;
}

/** The names that only one of two functions has, or that have another text in each. */
export function differentNames(first: Compared, second: Compared): Array<string> {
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
			isInBlock: false,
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
	const addRuns = (
		statements: ReadonlyArray<ESTree.Node>,
		isTaken = (_: ESTree.Node) => true,
	) => {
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
			if (isTaken(statement) && excerptOf([statement], "") !== undefined)
				run.push(statement);
			else end();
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
				// Its functions are in groups of their own.
				addRuns(node.body, ({ type }) => type !== "FunctionDeclaration");
				return true;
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
	/** Every `var` and parameter of the function, and the functions that it declares. */
	readonly variables: Set<string>;
	readonly isInBlock: boolean;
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
	const scope = (enter: (inner: Context) => boolean, around: Partial<Context> = {}) => {
		const inner: Context = {
			...context,
			isInBlock: true,
			...around,
			used: new Set(),
			lexical: new Set(),
		};
		if (!enter(inner)) return false;
		const { used, lexical, variables } = inner;
		for (const name of used)
			if (!lexical.has(name) && (variables === context.variables || !variables.has(name)))
				context.used.add(name);
		return true;
	};
	switch (node.type) {
		case "Identifier":
			context.used.add(node.name);
			return true;
		case "FunctionDeclaration":
		case "FunctionExpression":
		case "ArrowFunctionExpression": {
			const { params, body } = node;
			const isDeclaration = node.type === "FunctionDeclaration";
			const isArrow = node.type === "ArrowFunctionExpression";
			const own = isArrow ? undefined : node.id?.name;
			const names = params.flatMap((parameter) =>
				parameter.type === "Identifier" ? [parameter.name] : [],
			);
			// A script gives a function in a block a `var` too, which isn't supported.
			if (isDeclaration && context.isInBlock) return false;
			if (names.length < params.length || node.async || (!isArrow && node.generator))
				return false;
			if (isDeclaration) context.variables.add(own!);
			else if (own !== undefined) names.push(own);
			const statements = body!.type === "BlockStatement" ? body.body : [body!];
			return scope(
				(inner) => allIn(inner, statements) && (isArrow || !inner.used.has("arguments")),
				{ variables: new Set(names), isInBlock: false, isInLoop: false, labels: [] },
			);
		}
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

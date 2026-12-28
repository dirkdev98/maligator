import type { AnalyzeOptions } from "../../src/compiler/analyzed-module.ts";
import { planOf } from "../../src/compiler/frontend/closure-plan.ts";
import type { ClosurePlan } from "../../src/compiler/frontend/closure-plan.ts";
import { BodyReader, Header, outerNames } from "../../src/compiler/frontend/hir.ts";
import type { FunctionHir } from "../../src/compiler/frontend/hir.ts";
import { lowerFunction } from "../../src/compiler/frontend/lower.ts";
import type { LoweredFunction } from "../../src/compiler/frontend/lower.ts";
import { lowerModule } from "../../src/compiler/frontend/module.ts";
import { NameTable } from "../../src/compiler/frontend/names.ts";
import { parseProgram } from "../../src/compiler/frontend/parser.ts";
import type { ParsedProgram, ParseOptions } from "../../src/compiler/frontend/parser.ts";
import { Rejection } from "../../src/compiler/frontend/rejection.ts";
import { verifyFunction } from "../../src/compiler/frontend/verify-hir.ts";
import type { ModuleRole } from "../../src/compiler/graph.ts";
import type { FamilyIr } from "../../src/compiler/ir.ts";
import type {
	LoweredFamily,
	OptimizeDeclarationInputs,
} from "../../src/compiler/lowered-declaration.ts";
import { GLOBAL_MODULE_TARGET } from "../../src/compiler/module-names.ts";
import type { ModuleTarget } from "../../src/compiler/module-names.ts";
import { verifySsa } from "../../src/compiler/verify-ssa.ts";
import { sha256 } from "./program.ts";

export { evaluated } from "./ssa-evaluation.ts";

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

export function closurePlans(
	{ body, functions }: FunctionHir,
	names: NameTable,
): PlanTree {
	const { hoisted: _, visible: _visible, ...plan } = planOf(new BodyReader(body, names));
	return { ...plan, functions: functions.map((each) => closurePlans(each, names)) };
}

/** What a function is in, besides its place in that. */
export interface Surroundings {
	readonly before?: string;
	readonly analysis?: AnalyzeOptions;
	readonly id?: string;
	readonly role?: ModuleRole;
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
	readonly names: LoweredFamily["names"];
}

/** The names that the families of a declaration have at their positions, together. */
export function spellingsOf({ families }: LoweredFunction): LoweredFamily["names"] {
	const joined = (kind: keyof LoweredFamily["names"]) =>
		new Map([...families.values()].flatMap(({ names }) => [...names[kind]]));
	return { 0: joined(0), 1: joined(1), 2: joined(2) };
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
	return { ...result, ir: result.families.get(family)!.ir, names: spellingsOf(result) };
}

/** The functions that `source` declares, in source order. */
export function loweredFunctions(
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
		around.analysis !== undefined;
	const module = needsModule
		? loweredModule(source, options, around)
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

export function loweredModule(
	source: string,
	options = MODULE,
	{
		before = "",
		analysis,
		id = options.dialect === "typescript" ? "main.ts" : "main.js",
		role = "dependency",
	}: Surroundings = {},
) {
	const context = optionsOf(options, analysis);
	return {
		...lowerModule(id, role, before + source, context, { names: options.names }),
		options: context,
	};
}

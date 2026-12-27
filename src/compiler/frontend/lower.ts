import { emitWithObject } from "../dynamic-name-emission.ts";
import { emitDirectEvalCall, testEvalIntrinsic } from "../eval-call-emission.ts";
import { COMMONJS_WRAPPER, CommonJSParameter } from "../graph.ts";
import { GlobalRead, NO_SOURCE, Op } from "../ir.ts";
import { emitParameterInput } from "../invocation-emission.ts";
import { emitEvalRecord, emitSourceBuiltinPublication } from "../module-body-emission.ts";
import type { FamilyIr } from "../ir.ts";
import type { LoweredDeclaration, LoweredFamily } from "../lowered-declaration.ts";
import {
	emitCreatedRequire,
	emitModuleCellInitialize,
	emitModuleNameDelete,
	emitModuleNameRead,
	emitModuleNameWrite,
	emitPlainModuleCall,
	isImmutableGlobal,
	preparePlainModuleCall,
} from "../module-names.ts";
import type { ModuleBinding, RejectName } from "../module-names.ts";
import { singleArgumentMethodCall } from "../runtime-operations.ts";
import type { RuntimeName } from "../runtime-operations.ts";
import { emitRuntime, SsaBuilder } from "../ssa.ts";
import { emitImportMeta } from "../site-emission.ts";
import { planOf } from "./closure-plan.ts";
import type { Cell, ClosurePlan, PlanStep } from "./closure-plan.ts";
import { ControlFlow, UNREAD } from "./control-flow.ts";
import {
	appendArgumentMapping,
	beginArguments,
	finishArguments,
} from "../invocation-emission.ts";
import { emitThrow } from "../protected-regions.ts";
import {
	beginAsync,
	emitAsyncReturn,
	emitGeneratorStart,
	finishAsync,
} from "../suspension-emission.ts";
import type { AsyncEntry } from "../suspension-emission.ts";
import { emitString } from "./emit.ts";
import { sharesParameters } from "./arguments-mapping.ts";
import { Invocation } from "./classes-invocation.ts";
import { EvalLayout } from "./dynamic-scope.ts";
import { DynamicNames } from "./dynamic-scope-names.ts";
import { CallerEnvironment } from "./entries-eval.ts";
import type { CallerName, DynamicName, NameUser } from "./entries-eval.ts";
import { ScriptBody } from "./entries-script.ts";
import { ArrayLiteral } from "./expressions-array.ts";
import { emitArrayRead } from "./expressions-array-methods.ts";
import { isMethod as isObjectMethod, ObjectLiteral } from "./expressions-object.ts";
import { formalParameters } from "./expressions-parameters.ts";
import type { FormalParameters } from "./expressions-parameters.ts";
import { planSpreadCalls, SpreadArguments } from "./expressions-spread.ts";
import type { SpreadCalls } from "./expressions-spread.ts";
import { emitTemplateSite, TemplateLiteral } from "./expressions-template.ts";
import {
	BodyFlag,
	BodyReader,
	Header,
	HirOp,
	isControlFlow,
	LocalKind,
	OPERATIONS,
} from "./hir.ts";
import type { FunctionHir } from "./hir.ts";
import { Locals } from "./locals.ts";
import { emitComputedImport, emitGeneratedCall, emitLiteralImport, generatedCall, planRequireProjection } from "./module-emission.ts";
import type { GeneratedCall, ModuleBodyPlacement, ModulePlacement, RequireProjection } from "./module-emission.ts";
import { emitModuleEnum } from "./module-enums.ts";
import { DEFAULT_LOCAL } from "./module-syntax.ts";
import type { NameTable } from "./names.ts";
import { Rejection } from "./rejection.ts";
import {
	argumentCount,
	canCreateGlobal,
	methodBuiltin,
	seekConsumer,
} from "./outer-uses.ts";
import type { OuterAnswer } from "./outer-uses.ts";
import { patternedFormals, PatternLowering } from "./patterns.ts";
import { Resources } from "./statements.ts";
import { tailCalls } from "./tail-calls.ts";
import type { TailCalls } from "./tail-calls.ts";
import { valueText } from "./value-text.ts";

/** What a function doesn't say of what it becomes, as it depends on the code around it. */
export interface Placement {
	/** The inferred function name of a lifted module constant. */
	readonly functionName?: string;
	readonly module?: ModulePlacement;
	readonly moduleBody?: ModuleBodyPlacement;
	/** Module state, in declaration order, when it is addressable by a direct eval. */
	readonly evalModuleScope?: ReadonlyMap<string, ModuleBinding>;
	/** The name of its own family, which those of the functions in it start with. */
	readonly family: string;
	/** The offset in the module that the positions of the body count from. */
	readonly origin: number;
	/** Whether the module exports it. */
	readonly exported: boolean;
	/** Whether the program can't replace a built-in function in the object that has it. */
	readonly fixedBuiltins: boolean;
	/** Whether the module is a script, whose `var`s and functions `delete` can find. */
	readonly script: boolean;
	/** By outer slot of the body: what its name stands for. See `outerNames`. */
	readonly answers: ReadonlyArray<OuterAnswer>;
	/**
	 * By the offset in the module of a call that makes a `require` function: the file that this
	 * one looks from.
	 */
	readonly createdRequires: ReadonlyMap<number, string>;
	/** Hears of each use of a name that has no lowering, whose SSA then means nothing. */
	readonly reject: RejectName;
}

/** What a function and those in it lower to: a family each, after those that it makes. */
export type LoweredFunction = Pick<LoweredDeclaration, "families" | "names">;

const NO_NAMES: ReadonlyMap<number, string> = new Map();
const NO_INITIALIZERS: LoweredFamily["initializers"] = [];
const NO_SLOTS: ReadonlyArray<number> = [];
const NO_CELLS: ReadonlyArray<Cell> = [];

/** Per opcode: the SSA operation of one that is nothing else. */
const DIRECT = OPERATIONS.map((operation) => operation?.ssa && Op[operation.ssa]);

/** What the stack has for a `BindingTarget` that nothing has to check at the assignment. */
const UNCHECKED = -1;
/** Stands for a local or a position where there is none. */
const NONE = -1;
/** Only what `function` starts can be a constructor, unless it suspends. */
const NOT_CONSTRUCTIBLE =
	BodyFlag.arrow | BodyFlag.async | BodyFlag.generator | BodyFlag.method;

/**
 * Turns a function into SSA, with those in it. Code that makes a function waits until that is
 * lowered, as what it takes from the code around it decides what comes next. They wait without
 * calls inside calls, so functions can nest as deep as the parser lets them.
 */
export function lowerFunction(
	root: FunctionHir,
	names: NameTable,
	placement: Placement,
): LoweredFunction {
	const { family, origin, exported, answers } = placement;
	const outers = root.body[Header.outers]!;
	if (answers.length !== outers)
		throw new Error(`${family}: ${answers.length} answers for ${outers} names`);
	const declaration: Declaration = { names, placement, called: undefined };
	const families = new Map<string, LoweredFamily>();
	let current = new FunctionLowering(declaration, root, { family, origin, answers });
	for (;;) {
		const made = current.run();
		if (made !== undefined) {
			current = made;
			continue;
		}
		const { around } = current;
		families.set(current.family, {
			ir: current.finish(),
			owner: around?.family ?? null,
			exported: around === undefined && exported,
			initializers: NO_INITIALIZERS,
		});
		if (around === undefined) break;
		around.close(current);
		current = around;
	}
	return { families, names: [declaration.called ?? NO_NAMES, declaration.iterated ?? NO_NAMES, NO_NAMES] };
}

/** What a function has in common with those in it. */
interface Declaration {
	readonly names: NameTable;
	readonly placement: Placement;
	/**
	 * By the position of a call: the text of its function. Optimization keeps nearly every call,
	 * so putting this off until something asks would save no texts.
	 */
	called: Map<number, string | undefined> | undefined;
	iterated?: Map<number, string | undefined>;
	/** What the code of a direct `eval` gets from the code that calls it. */
	caller?: CallerEnvironment;
}

/** What the code that makes a function says of it. */
interface Making {
	readonly family: string;
	readonly origin: number;
	readonly answers: ReadonlyArray<OuterAnswer>;
	/** The name that it gets from what it is assigned to, if it has none itself. */
	readonly name?: string;
	readonly method?: boolean;
	/** The slot of the `const` around it that always is this function. */
	readonly constant?: number;
	readonly around?: FunctionLowering;
	readonly parentPc?: number | undefined;
}

/** What a function that ends with calls of itself has for those. */
interface Loop {
	readonly tails: TailCalls;
	/** The block that each round starts with. */
	readonly header: number;
	/** The variables that the parameters of the next round go to. */
	readonly parameters: ReadonlyArray<number>;
}

/**
 * Lowers one function in one walk over its operations, with the SSA value of each operand on a
 * stack. The walk stops at each function that the code makes, and goes on once `close` has that.
 */
class FunctionLowering {
	readonly family: string;
	readonly around: FunctionLowering | undefined;
	readonly #declaration: Declaration;
	readonly #written: FunctionHir;
	readonly #plan: ClosurePlan;
	/** The steps of the plan by the operation that they come before. */
	readonly #steps: ReadonlyMap<number, ReadonlyArray<PlanStep>> | undefined;
	readonly #reader: BodyReader;
	readonly #builder: SsaBuilder;
	readonly #locals: Locals;
	/** The offset in the module that the positions of the body count from. */
	readonly #origin: number;
	readonly #answers: ReadonlyArray<OuterAnswer>;
	readonly #strict: boolean;
	/** Its `BodyFlag` bits. */
	readonly #flags: number;
	readonly #stack: Int32Array;
	#height = 0;
	#invocation: Invocation | undefined;
	/** Whether each parameter has a context of its own that its `arguments` points to. */
	readonly #isMapped: boolean;
	#async: AsyncEntry | undefined;
	#arrays: Array<ArrayLiteral> | undefined;
	#objects: Array<ObjectLiteral> | undefined;
	#templates: Array<TemplateLiteral | Array<number>> | undefined;
	readonly #spreadCalls: SpreadCalls | undefined;
	#spreadArguments: Array<SpreadArguments> | undefined;
	#methodReceivers: Map<number, number> | undefined;
	#readArrays: Map<number, ReadonlyArray<number>> | undefined;
	readonly #formals: (FormalParameters & { readonly bindingEnds?: ReadonlyArray<number> }) | undefined;
	#formalValues: ReadonlyArray<number> | undefined;
	#control: ControlFlow | undefined;
	#patterns: PatternLowering | undefined;
	#resources: Resources | undefined;
	/** By the method that a call is about to use: the operation to use for that instead. */
	#fastCalls: Map<number, RuntimeName> | undefined;
	/** What to call for each `UNREAD` on the stack that is the function of a call. */
	#known: Array<number | GeneratedCall> | undefined;
	/** How many of the steps before the next operation are done, and which one waits for functions. */
	#stepsDone = 0;
	#stepping: PlanStep | undefined;
	/** How many of the functions of that step are there. */
	#batched = 0;
	/** The local that functions wait for until its declaration gives it the last one. */
	#tied = NONE;
	/** What a function that calls itself last goes back to, instead of calling itself. */
	#loop: Loop | undefined;
	/** The families of the functions that it has made, and how many of those have no name. */
	#families: Set<string> | undefined;
	#anonymous = 0;
	readonly #moduleBody: ModuleBodyPlacement | undefined;
	readonly #requireProjection: RequireProjection | undefined;
	#script: ScriptBody | undefined;
	#dynamic: DynamicNames | undefined;
	/** Intrinsic tests paired with the callee values still on the operand stack. */
	#evalTests: Array<number> | undefined;
	readonly #parentPc: number | undefined;
	#user: NameUser | undefined;

	constructor(
		declaration: Declaration,
		written: FunctionHir,
		{ family, origin, answers, name = "", method = false, constant = NONE, around, parentPc }: Making,
	) {
		const reader = new BodyReader(written.body, declaration.names);
		const flags = reader.header(Header.flags);
		const formals = (flags & BodyFlag.parameterPatterns) !== 0 ? patternedFormals(reader)
			: (flags & (BodyFlag.parameterDefaults | BodyFlag.restParameter)) !== 0 ? formalParameters(reader)
				: undefined;
		const parameters = formals?.positions.length ?? reader.header(Header.parameters);
		this.#formals = formals;
		const moduleBody = around === undefined ? declaration.placement.moduleBody : undefined;
		this.#moduleBody = moduleBody;
		const declaredName = reader.name(reader.header(Header.name));
		const wrapper = family === COMMONJS_WRAPPER && around === undefined;
		const builder = new SsaBuilder({
			name: family,
			kind: moduleBody ? "module" : around === undefined ? "function" : "closure",
			params: moduleBody?.script?.layout === undefined ? parameters : 1,
			functionName: wrapper ? "" : declaredName === DEFAULT_LOCAL ? "default" :
				declaredName || (around === undefined ? declaration.placement.functionName : undefined) || name,
			functionLength: formals?.length ?? parameters,
			constructible: !wrapper && !moduleBody && !method && (flags & NOT_CONSTRUCTIBLE) === 0,
			...((flags & BodyFlag.async) !== 0 ? { async: true } : {}),
			...((flags & BodyFlag.generator) !== 0 ? { generator: true } : {}),
			fixedBuiltins: declaration.placement.fixedBuiltins,
			entry: wrapper ? NO_SOURCE : moduleBody?.entry ?? origin + reader.header(Header.entry),
		});
		this.family = family;
		this.around = around;
		this.#parentPc = parentPc;
		this.#declaration = declaration;
		this.#written = written;
		this.#plan = planOf(reader);
		this.#steps = stepsByOperation(this.#plan);
		this.#reader = reader;
		const requireSites = declaration.placement.module?.requireSites?.get(written.body);
		this.#requireProjection = requireSites && planRequireProjection(reader, requireSites, origin);
		this.#spreadCalls = (flags & (BodyFlag.spreadArguments | BodyFlag.chainedMethod | BodyFlag.arrayMethods)) !== 0
			? planSpreadCalls(reader, declaration.placement.fixedBuiltins)
			: undefined;
		this.#builder = builder;
		this.#locals = new Locals(
			builder,
			reader,
			around === undefined ? undefined : around.#builder,
			moduleBody?.script?.declarations !== undefined,
		);
		this.#origin = origin;
		this.#answers = answers;
		this.#strict = (flags & BodyFlag.strict) !== 0;
		this.#flags = flags;
		this.#stack = new Int32Array(reader.header(Header.stack));
		this.#isMapped = this.#sharesParameters();
		this.#start(constant);
	}

	/** Gives the locals their values that have one before any code of the body runs. */
	#start(constant: number): void {
		const reader = this.#reader;
		const builder = this.#builder;
		const locals = this.#locals;
		const cells = this.#ownCells(this.#plan.variables);
		const parameters = this.#formals?.positions.length ?? reader.header(Header.parameters);
		/** Makes the context right before the first of the locals that have a cell in it. */
		const declare = (slot: number) => {
			if (cells[0]?.slot === slot && !locals.hasCell(slot)) locals.enter(cells);
		};
		const last = reader.header(Header.locals) - 1;
		if (last >= 0 && reader.localKind(last) === LocalKind.self) {
			if (this.#plan.visible.length > 0) locals.enter([{ slot: last, captured: 0 }]);
			locals.initialize(last, this.around === undefined && this.#declaration.placement.functionName !== undefined
				? builder.emit(Op.FunctionValue, this.#origin, builder.callee({ kind: "local", family: this.family }))
				: builder.emit(Op.Invocation, this.#origin, 1));
		}
		if ((this.#flags & BodyFlag.boxesReceiver) !== 0) this.invocation.box(this.#origin);
		if (this.#moduleBody?.script !== undefined) {
			const { layout } = this.#moduleBody.script;
			if (layout !== undefined)
				this.#declaration.caller = new CallerEnvironment(builder, layout);
			this.#script = new ScriptBody(
				this.#nameUser, this.#moduleBody.script, this.#declaration.caller,
			);
			if (this.#script.completion !== undefined)
				this.#controlFlow.completion = this.#script.completion;
		}
		if (this.family === COMMONJS_WRAPPER && this.#declaration.placement.module?.entry)
			emitRuntime(builder, "setMainModule", NO_SOURCE, [
				builder.emit(Op.Param, NO_SOURCE, CommonJSParameter.module),
			]);
		if ((this.#flags & BodyFlag.evalParameterVariables) !== 0 ||
			((this.#flags & (BodyFlag.evalBodyVariables | BodyFlag.parameterDefaults)) ===
				BodyFlag.evalBodyVariables))
			this.#openEvalVariables(0);
		const loop = this.#startLoop(constant);
		const values: Array<number> = [];
		const bindingEnds = this.#formals?.bindingEnds;
		for (let slot = 0; slot < parameters; slot++) {
			if (bindingEnds !== undefined) {
				for (let binding = bindingEnds[slot - 1] ?? 0; binding < bindingEnds[slot]!; binding++) declare(binding);
			} else if (this.#isMapped) this.#declareMapped(this.#parameterSlot(slot));
			else declare(this.#parameterSlot(slot));
			const position = this.#origin + (this.#formals?.positions[slot] ?? reader.localPosition(slot));
			const rest = (this.#flags & BodyFlag.restParameter) !== 0 && slot === parameters - 1;
			values.push(
				emitParameterInput(builder, slot, rest, position, loop?.parameters[slot]),
			);
		}
		if ((this.#flags & BodyFlag.arguments) !== 0) this.#makeArguments(values);
		const isGenerator = (this.#flags & BodyFlag.generator) !== 0;
		if ((this.#flags & BodyFlag.async) !== 0 && !isGenerator) this.#startAsync();
		if (this.#formals !== undefined) {
			this.#formalValues = values;
			return;
		}
		for (let slot = 0; slot < parameters; slot++)
			locals.initialize(this.#parameterSlot(slot), values[slot]!);
		if (!isGenerator) this.#hoist();
	}

	/**
	 * Whether the parameters are those that its `arguments` has too, so that a write to one can
	 * be seen in the other.
	 */
	#sharesParameters(): boolean {
		if ((this.#flags & BodyFlag.arguments) === 0 || !this.#hasSloppyArguments) return false;
		if ((this.#flags & (BodyFlag.containsDirectEval | BodyFlag.containsWith)) !== 0)
			return true;
		const reader = this.#reader;
		const array = this.#answers.findIndex(
			(_, slot) => reader.bindingName(~slot) === "Array",
		);
		return sharesParameters(this.#written, this.#declaration.names, {
			fixed: this.#declaration.placement.fixedBuiltins,
			hasArray: array < 0 || this.#answers[array]!.kind === "global",
		});
	}

	/** Only sloppy code with nothing but names for parameters can have those in `arguments`. */
	get #hasSloppyArguments(): boolean {
		return !this.#strict && this.#formals === undefined;
	}

	/** Gives a parameter a context of its own, whose first value the object points to. */
	#declareMapped(slot: number): void {
		const locals = this.#locals;
		if (locals.hasCell(slot)) return;
		const cell = this.#plan.variables.find((each) => each.slot === slot);
		// One that no function uses counts as if code could get at it from the start.
		locals.enter([cell ?? { slot, captured: 0 }]);
	}

	/** Makes the object of the arguments, once all of those are there and before any default. */
	#makeArguments(formals?: ReadonlyArray<number>): void {
		const reader = this.#reader;
		const builder = this.#builder;
		const locals = this.#locals;
		const position = this.#origin;
		const cells = this.#ownCells(this.#plan.variables);
		const inputs = beginArguments(builder, this.#hasSloppyArguments, position,
			this.family === COMMONJS_WRAPPER ? formals : undefined);
		if (this.#isMapped)
			for (let slot = 0; slot < reader.header(Header.parameters); slot++) {
				const isLast = this.#parameterSlot(slot) === slot;
				const context = isLast ? locals.context(slot, position) : undefined;
				appendArgumentMapping(builder, inputs, context, position);
			}
		let slot = 0;
		while (reader.localKind(slot) !== LocalKind.arguments) slot++;
		if (cells[0]?.slot === slot) locals.enter(cells);
		locals.initialize(slot, finishArguments(builder, inputs, position));
	}

	/** Has all that goes wrong from here on reject the promise that the function returns. */
	#startAsync(): void {
		const builder = this.#builder;
		const control = this.#controlFlow;
		const protections = (control.protections ??= []);
		const entry = beginAsync(builder, protections, this.#moduleBody?.entry ?? this.#origin);
		this.#async = entry;
		control.terminalReturn = (value, position) =>
			emitAsyncReturn(builder, protections, entry, value, position);
	}

	/** Gives the `var`s and functions of the function itself their first values. */
	#hoist(bodyScope = 0): void {
		if (this.#script?.isShared) return;
		const builder = this.#builder;
		const locals = this.#locals;
		const { variables, innerVariables } = this.#plan;
		const cells = this.#ownCells(
			bodyScope === 0 ? variables : (innerVariables.get(bodyScope) ?? NO_CELLS),
		);
		const reader = this.#reader;
		const functions = bodyScope === 0 ? undefined : functionDeclarations(reader);
		for (const slot of hoisted(reader, bodyScope)) {
			if (this.#moduleBody?.targets.has(slot)) continue;
			const parameter = bodyScope === 0 || reader.localKind(slot) !== LocalKind.variable ||
				functions?.has(slot)
				? undefined
				: this.#bodyParameter(slot);
			const value = parameter === undefined
				? builder.emit(Op.Undefined, NO_SOURCE)
				: locals.read(locals, parameter, NO_SOURCE);
			if (cells[0]?.slot === slot && !locals.hasCell(slot)) locals.enter(cells);
			locals.initialize(slot, value);
		}
	}

	#bodyParameter(slot: number): number | undefined {
		const reader = this.#reader;
		const binding = reader.localName(slot);
		const formals = reader.header(Header.parameters);
		for (let parameter = 0; parameter < formals; parameter++)
			if (reader.localName(parameter) === binding) return parameter;
		if ((this.#flags & BodyFlag.arguments) !== 0 && reader.bindingName(slot) === "arguments")
			for (let parameter = formals; parameter < reader.header(Header.locals); parameter++)
				if (reader.localKind(parameter) === LocalKind.arguments) return parameter;
		return undefined;
	}

	/** Those of `cells` that aren't a binding of the module. */
	#ownCells(cells: ReadonlyArray<Cell>): ReadonlyArray<Cell> {
		if (this.#isMapped) {
			const parameters = this.#reader.header(Header.parameters);
			return cells.filter(({ slot }) => slot >= parameters);
		}
		const targets = this.#moduleBody?.targets;
		return targets === undefined ? cells : cells.filter(({ slot }) => !targets.has(slot));
	}

	/** What it reads of the call that runs it. */
	get invocation(): Invocation {
		const { around } = this;
		const { placement: { script }, caller } = this.#declaration;
		return (this.#invocation ??= new Invocation({
			around: around?.invocation,
			builder: this.#builder,
			locals: this.#locals,
			flags: this.#flags,
			isProgram: this.#moduleBody !== undefined,
			script,
			caller: caller && {
				receiver: (position) => caller.receiver(this.#nameUser, position),
				newTarget: (position) => caller.newTarget(this.#nameUser, position),
			},
		}));
	}

	/**
	 * Has the calls of itself that a function ends with, if any, go on from here with other
	 * parameters. Strict code can do so any number of times. A function has its own name or that of
	 * the `constant` around it, and everything else can call it by a name that changes.
	 */
	#startLoop(constant: number): Loop | undefined {
		const reader = this.#reader;
		const builder = this.#builder;
		const answers = this.#answers;
		const { around } = this;
		const last = reader.header(Header.locals) - 1;
		const hasOwnName = last >= 0 && reader.localKind(last) === LocalKind.self;
		const moduleConstant = around === undefined && this.#declaration.placement.functionName !== undefined
			? this.family
			: undefined;
		if (!this.#strict || (!hasOwnName && constant === NONE && moduleConstant === undefined))
			return undefined;
		if ((this.#flags & (BodyFlag.async | BodyFlag.generator | BodyFlag.restParameter |
			BodyFlag.containsDirectEval)) !== 0)
			return undefined;
		const spellings = [
			hasOwnName ? reader.bindingName(last) : undefined,
			constant === NONE ? undefined : around!.#reader.bindingName(constant),
			moduleConstant,
		];
		const tails = tailCalls(this.#written, this.#declaration.names, {
			isSpelled: (operand) => spellings.includes(reader.bindingName(operand)),
			isSelf: (operand) => {
				if (operand >= 0) return reader.localKind(operand) === LocalKind.self;
				const answer = answers[~operand]!;
				if (moduleConstant !== undefined && reader.bindingName(operand) === moduleConstant)
					return (answer.kind === "family" && answer.immutable && answer.family === moduleConstant) ||
						(answer.kind === "moduleCell" && !answer.mutable && answer.family === moduleConstant);
				return (
					constant !== NONE &&
					answer.kind === "local" &&
					answer.locals === around!.#locals &&
					answer.slot === constant
				);
			},
		});
		if (tails === undefined) return undefined;
		const parameters: Array<number> = [];
		const inputs = this.#formals?.positions;
		for (let slot = 0; slot < (inputs?.length ?? reader.header(Header.parameters)); slot++) {
			const position = this.#origin + (inputs?.[slot] ?? reader.localPosition(slot));
			const variable = builder.newVariable();
			builder.write(variable, builder.emit(Op.Param, position, slot));
			parameters.push(variable);
		}
		const header = builder.enterLoop(this.#origin);
		this.#loop = { tails, header, parameters };
		return this.#loop;
	}

	/** The local of a parameter: that of the last one with the same name, in sloppy code. */
	#parameterSlot(slot: number): number {
		const reader = this.#reader;
		if (this.#strict) return slot;
		let last = reader.header(Header.parameters) - 1;
		while (reader.localName(last) !== reader.localName(slot)) last--;
		return last;
	}

	/**
	 * Goes on up to the end, or until a function has to be there. Returns that one, which `close`
	 * needs before this can go on again.
	 */
	run(): FunctionLowering | undefined {
		const reader = this.#reader;
		const builder = this.#builder;
		const locals = this.#locals;
		const origin = this.#origin;
		const answers = this.#answers;
		const strict = this.#strict;
		const stack = this.#stack;
		const tails = this.#loop?.tails;
		const { fixedBuiltins, script, reject } = this.#declaration.placement;
		const module = this.#declaration.placement.module;
		const embedBindings = module?.embeds;
		const embeds = embedBindings?.reads.get(this.#written.body);
		const requireProjection = this.#requireProjection;
		if (this.#stepping !== undefined) {
			const next = this.#nextOf(this.#stepping);
			if (next !== undefined) return next;
		}
		const steps = this.#steps;
		const resources = (reader.header(Header.flags) & BodyFlag.resources) === 0 ? undefined
			: (this.#resources ??= new Resources(builder, this.#controlFlow, reader, origin));
		let height = this.#height;
		while (reader.next()) {
			const skip = this.#moduleBody?.skip.get(reader.pc);
			if (skip !== undefined) {
				reader.seek(skip - 1);
				continue;
			}
			const foldedEnum = this.#moduleBody?.enums?.get(reader.pc);
			if (foldedEnum !== undefined) {
				const value = emitModuleEnum(builder, foldedEnum, this.#declaration.names);
				if (foldedEnum.following === undefined) {
					stack[height++] = value;
					reader.seek(foldedEnum.to - 1);
				} else {
					const slot = foldedEnum.declaration.slot;
					const cell = this.#moduleBody?.cells.get(slot);
					if (cell === undefined) locals.assign(locals, slot, value, foldedEnum.position, strict);
					else emitModuleCellInitialize(builder, cell, NO_SOURCE, value);
					reader.seek(foldedEnum.following.to - 1);
				}
				continue;
			}
			const embed = embeds?.get(reader.pc);
			if (embed !== undefined && embedBindings !== undefined) {
				const name = embed.request.local;
				stack[height++] = emitModuleNameRead(builder, embedBindings.target(name), name,
					embed.request.origin.start, GlobalRead.strict, reject);
				reader.seek(embed.end - 1);
				continue;
			}
			const projected = requireProjection?.reads.get(reader.pc);
			if (projected !== undefined) {
				const position = origin + reader.position;
				const target = this.#bindingTarget(projected.slot);
				if (target !== undefined && target.kind !== "local")
					throw new Error("A projected module.require must read the CommonJS wrapper binding");
				if (projected.method) stack[height++] = UNREAD;
				stack[height++] = target === undefined
					? locals.read(locals, projected.slot, position)
					: locals.read(target.locals, target.slot, position);
				reader.seek(projected.end);
				continue;
			}
			if (this.#spreadCalls) {
				let args = this.#spreadArguments?.at(-1);
				if (args?.after === reader.pc) {
					const spread = args.spreadAt;
					if (spread !== undefined)
						this.#nameIterated(
							origin + (!args.plan.directEval &&
								args.plan.firstSpread === args.plan.arguments.length - 1
								? args.plan.position : spread),
							this.#textOf(0),
						);
					args.accept(stack[--height]!, origin);
					if (args.first !== reader.pc) {
						reader.seek(args.first - 1);
						continue;
					}
				}
				const plan = this.#spreadCalls.beforeArguments.get(reader.pc);
				if (plan && plan !== args?.plan) {
					args = new SpreadArguments(
						builder, plan, origin,
						plan.method && !requireProjection?.calls.has(plan.pc) ? stack[height - 2] :
							plan.construct || plan.directEval ? undefined :
								this.#dynamic?.receiver(stack[height - 1]!),
						plan.construct ? this.#textOf(0) : undefined,
					);
					(this.#spreadArguments ??= []).push(args);
					if (args.first !== reader.pc) {
						reader.seek(args.first - 1);
						continue;
					}
				}
				if (args?.first === reader.pc) args.beginArgument();
			}
			const skipArgument = this.#spreadCalls?.skippedArguments.get(reader.pc);
			if (skipArgument !== undefined) {
				stack[height++] = 0;
				reader.seek(skipArgument - 1);
				continue;
			}
			const { op, operand } = reader;
			const due = steps?.get(reader.pc);
			if (due !== undefined) {
				const next = this.#step(due);
				if (next !== undefined) {
					// The operation has its turn after its last step.
					reader.seek(reader.pc - 1);
					this.#height = height;
					return next;
				}
			}
			const position = origin + reader.position;
			const chains = this.#spreadCalls?.methodChains.get(reader.pc);
			if (chains !== undefined) {
				const receivers = (this.#methodReceivers ??= new Map());
				for (let index = chains.length - 1; index >= 0; index--) {
					const { end, position } = chains[index]!;
					const receiver = builder.newVariable();
					builder.write(receiver, builder.emit(Op.Undefined, origin + position));
					receivers.set(end, receiver);
				}
			}
			resources?.enter(reader.pc);
			switch (op) {
				case HirOp.SmallInt:
					stack[height++] = builder.number(operand, position);
					break;
				case HirOp.Number:
					stack[height++] = builder.number(reader.constant(operand), position);
					break;
				case HirOp.String:
					stack[height++] = emitString(builder, this.#declaration.placement.module?.requestLiterals?.get(position) ?? reader.name(operand), position);
					break;
				case HirOp.TemplateString:
					stack[height++] = emitString(builder, reader.name(operand), position);
					break;
				case HirOp.RegExpPattern:
					stack[height++] = emitString(builder, reader.name(operand), position);
					break;
				case HirOp.RegExp:
				case HirOp.RuntimeRegExp:
				case HirOp.SharedRegExp:
				case HirOp.ReceiverRegExp: {
					const pattern = stack[height - 1]!;
					const flags = emitString(builder, reader.name(operand), position);
					const share = op === HirOp.SharedRegExp || op === HirOp.ReceiverRegExp ||
						this.#spreadCalls?.sharedArguments.has(reader.pc);
					stack[height - 1] = fixedBuiltins && share
						? emitRuntime(builder, "regexpShared", position, [
							pattern,
							flags,
							op === HirOp.SharedRegExp ? pattern : stack[height - 3]!,
						])
						: emitRuntime(builder, "regexpLiteral", position, [pattern, flags]);
					break;
				}
				case HirOp.ImportLiteral:
					stack[height++] = emitLiteralImport(builder, reader.name(operand), position);
					break;
				case HirOp.DynamicImport:
				case HirOp.SourceImport:
				case HirOp.DeferImport:
				case HirOp.JsonImport: {
					const placement = this.#declaration.placement.module;
					if (placement === undefined) throw new Error("Missing module import placement");
					const options = operand === 0 ? undefined : stack[--height]!;
					stack[height - 1] = emitComputedImport(builder, placement, op, stack[height - 1]!, options, position);
					break;
				}
				case HirOp.ImportMeta: {
					const placement = this.#declaration.placement.module;
					if (placement?.meta === undefined) throw new Error("Missing import.meta module cell");
					stack[height++] = emitImportMeta(builder, placement.meta, placement.entry, position);
					break;
				}
				case HirOp.BigInt:
					stack[height++] = emitRuntime(builder, "bigintLiteral", position, [
						builder.emit(Op.String, position, builder.propertyName(reader.name(operand))),
					]);
					break;
				case HirOp.Boolean:
					stack[height++] = builder.emit(Op.Boolean, position, operand);
					break;
				case HirOp.Null:
					stack[height++] = builder.emit(Op.Null, position);
					break;
				case HirOp.This:
					stack[height++] = this.invocation.receiver(position);
					break;
				case HirOp.RepeatParameter:
					break;
				case HirOp.NewTarget:

					stack[height++] = this.invocation.newTarget(position);
					break;
				case HirOp.StartGenerator: {
					const control = this.#controlFlow;
					control.generator = (this.#flags & BodyFlag.async) !== 0 ? "async" : "sync";
					emitGeneratorStart(builder, control.protections, position);
					this.#openEvalBodyVariables(reader.position);
					this.#hoist((this.#flags & BodyFlag.parameterDefaults) === 0 ? 0 : reader.position);
					break;
				}
				case HirOp.BeginParameters:
					break;
				case HirOp.ParameterInput:
					stack[height++] = this.#formalValues![operand]!;
					break;
				case HirOp.EndParameters:
					this.#formalValues = undefined;
					if ((this.#flags & BodyFlag.generator) === 0) {
						this.#openEvalBodyVariables(reader.position);
						this.#hoist((this.#flags & BodyFlag.parameterDefaults) === 0 ? 0 : reader.position);
					}
					break;
				case HirOp.Array: {
					const array = new ArrayLiteral(builder, reader, position, fixedBuiltins);
					(this.#arrays ??= []).push(array);
					stack[height++] = 0;
					array.advance(reader);
					break;
				}
				case HirOp.ArrayValue:
				case HirOp.ArraySpread:
					this.#arrays!.at(-1)!.beginItem(op === HirOp.ArraySpread);
					break;
				case HirOp.ArrayHoles: {
					const array = this.#arrays!.at(-1)!;
					array.holes(operand);
					array.advance(reader);
					break;
				}
				case HirOp.EndArrayValue: {
					const array = this.#arrays!.at(-1)!;
					const value = stack[--height]!;
					if (array.spreadsItem) array.spreadItem(value, position, this.#textOf(0));
					else array.value(value);
					array.advance(reader);
					break;
				}
				case HirOp.EndArray: {
					const array = this.#arrays!.pop()!;
					const call = this.#spreadCalls?.readArrays.get(reader.pc);
					if (call === undefined) stack[height - 1] = array.finish();
					else {
						(this.#readArrays ??= new Map()).set(call, array.values);
						stack[height - 1] = UNREAD;
					}
					break;
				}
				case HirOp.Object:
					(this.#objects ??= []).push(new ObjectLiteral(builder, reader, position));
					stack[height++] = 0;
					break;
				case HirOp.ObjectField:
					this.#objects!.at(-1)!.beginField(reader);
					break;
				case HirOp.ObjectName:
					this.#objects!.at(-1)!.name(reader.name(operand), position);
					break;
				case HirOp.ObjectKey:
					this.#objects!.at(-1)!.key(stack[--height]!, position);
					break;
				case HirOp.EndObjectField:
					this.#objects!.at(-1)!.field(operand, stack[--height]!, position);
					break;
				case HirOp.EndObject:
					stack[height - 1] = this.#objects!.pop()!.finish();
					break;
				case HirOp.Template:
					(this.#templates ??= []).push(new TemplateLiteral(builder, reader, position, origin));
					stack[height++] = 0;
					break;
				case HirOp.TaggedTemplate:
				case HirOp.TaggedMethod: {
					const { pc } = reader;
					reader.next();
					const quasi = origin + reader.position - 1;
					reader.seek(pc);
					const cell = this.#declaration.placement.module?.templates?.get(quasi);
					if (cell === undefined)
						throw new Rejection("unsupported", "The tagged template has no rebound site cell", quasi, quasi + 1);
					const template = emitTemplateSite(builder, reader, cell, position, origin);
					(this.#templates ??= []).push([template]);
					stack[height++] = 0;
					break;
				}
				case HirOp.TemplateText:
				case HirOp.TemplateRaw:
				case HirOp.TemplateInvalid:
				case HirOp.TemplateExpression:
					break;
				case HirOp.EndTemplateExpression: {
					const template = this.#templates!.at(-1)!;
					const value = stack[--height]!;
					if (Array.isArray(template)) template.push(value);
					else template.substitution(value, reader, position, origin);
					break;
				}
				case HirOp.EndTemplate:
					stack[height - 1] = (this.#templates!.pop() as TemplateLiteral).finish();
					break;
				case HirOp.EndTaggedTemplate:
				case HirOp.EndTaggedMethod: {
					this.#nameCalled(position, this.#textOf(1));
					const args = this.#templates!.pop() as Array<number>;
					height--;
					const callee = stack[height - 1]!;
					const method = op === HirOp.EndTaggedMethod;
					const object = method ? undefined : this.#dynamic?.receiver(callee);
					if (method) {
						height--;
						args.unshift(stack[height - 1]!);
					} else if (object !== undefined) args.unshift(object);
					stack[height - 1] = builder.emit(
						method || object !== undefined ? Op.CallMethod : Op.CallValue,
						position,
						callee,
						builder.operandList(args),
						args.length,
					);
					break;
				}
				case HirOp.Undefined:
					stack[height++] = builder.emit(Op.Undefined, position);
					break;
				case HirOp.Void:
					stack[height - 1] = builder.emit(Op.Undefined, position);
					break;
				case HirOp.DeleteValue:
					stack[height - 1] = builder.emit(Op.Boolean, position, 1);
					break;
				case HirOp.HasProperty:
				case HirOp.InstanceOf:
					height--;
					stack[height - 1] = emitRuntime(
						builder,
						op === HirOp.InstanceOf ? "instanceOf" : "hasProperty",
						position,
						[stack[height - 1]!, stack[height]!],
					);
					break;
				case HirOp.EvalCallee: {
					const target = this.#answerOf(operand);
					const callee = target?.kind === "dynamic"
						? this.#readDynamic(target, operand, position)
						: this.#readStatic(target, operand, position);
					(this.#evalTests ??= []).push(testEvalIntrinsic(builder, callee, position));
					stack[height++] = callee;
					break;
				}
				case HirOp.ReadBinding:
				case HirOp.PeekBinding:
				case HirOp.ProbeBinding:
				case HirOp.EscapedCalleeBinding:
				case HirOp.CalleeBinding: {
					if (!this.#control?.protections?.length && tails?.has(reader.pc)) {
						stack[height++] = UNREAD;
						break;
					}
					const target = this.#answerOf(operand);
					if (target === undefined) {
						stack[height++] = locals.read(locals, operand, position);
						break;
					}
					if (target.kind === "local") {
						stack[height++] = locals.read(target.locals, target.slot, position);
						break;
					}
					if (target.kind === "dynamic" || target.kind === "caller") {
						stack[height++] = this.#readDynamic(target, operand, position);
						break;
					}
					const name = reader.bindingName(operand);
					const isFixedGlobal = target.kind === "global" && fixedBuiltins;
					let callee: number | GeneratedCall | null | undefined;
					if (op === HirOp.CalleeBinding || op === HirOp.EscapedCalleeBinding) {
						const generated = target.kind === "global" ? module?.generated : undefined;
						const count = this.#knownArgumentCount(isFixedGlobal || generated !== undefined);
						if (count >= 0)
							callee = (generated && generatedCall(generated, name, count)) ?? preparePlainModuleCall(
								builder, target, name, position, count, fixedBuiltins, reject,
							);
					}
					else if (op === HirOp.ReadBinding && isFixedGlobal)
						callee = methodBuiltin(reader, name, this.#spreadCalls?.atCall);
					if (callee === undefined)
						stack[height++] = emitModuleNameRead(
							builder,
							target,
							name,
							position,
							op === HirOp.ProbeBinding ? GlobalRead.typeof : GlobalRead.strict,
							reject,
						);
					else if (callee === null) {
						stack[height++] = builder.emit(Op.Undefined, position);
						seekConsumer(reader);
					} else {
						(this.#known ??= []).push(callee);
						stack[height++] = UNREAD;
					}
					break;
				}
				case HirOp.BindingTarget: {
					const target = this.#answerOf(operand);
					if (target?.kind === "dynamic") {
						stack[height++] = this.#targetDynamic(target, operand, position);
						break;
					}
					let exists = UNCHECKED;
					if (operand < 0 && strict) {
						const name = reader.bindingName(operand);
						if (
							answers[~operand]!.kind === "global" &&
							!isImmutableGlobal(name) &&
							canCreateGlobal(reader, answers)
						)
							exists = emitRuntime(builder, "hasGlobal", position, [
								builder.emit(Op.String, position, builder.propertyName(name)),
							]);
					}
					stack[height++] = exists;
					break;
				}
				case HirOp.DeleteBinding: {
					const answer = this.#answerOf(operand);
					const target = answer?.kind === "dynamic" ? answer.target : answer;
					const deleteStatic = () =>
						target === undefined || target.kind === "local" || target.kind === "caller"
							? builder.emit(Op.Boolean, position, 0)
							: emitModuleNameDelete(
									builder,
									target,
									reader.bindingName(operand),
									origin + positionBefore(reader, 1),
									position,
									script,
								);
					const found = this.#dynamic?.targetOf(stack[height - 1]!)?.found;
					stack[height - 1] = found
						? this.#dynamic!.delete(found, position, deleteStatic)
						: deleteStatic();
					break;
				}
				case HirOp.InitializeBinding: {
					const value = stack[--height]!;
					const storeAt = this.#patterns?.storePosition(position) ?? position;
					const moduleCell = this.#moduleBody?.cells.get(operand);
					if (moduleCell !== undefined)
						emitModuleCellInitialize(builder, moduleCell, NO_SOURCE, value);
					else if (this.#formalValues !== undefined && operand < reader.header(Header.parameters))
						locals.initialize(operand, value);
					else if (
						reader.localKind(operand) === LocalKind.variable ||
						reader.localKind(operand) === LocalKind.arguments
					)
						locals.assign(locals, operand, value, storeAt, strict);
					else locals.initialize(operand, value);
					if (this.#tied === operand) {
						locals.settle(operand);
						this.#tied = NONE;
					}
					break;
				}
				case HirOp.WriteBinding:
				case HirOp.SetBinding:
				case HirOp.UpdateBinding: {
					const value = stack[height - 1]!;
					const storeAt = this.#patterns?.storePosition(position) ?? position;
					const target = this.#answerOf(operand);
					if (target === undefined)
						locals.assign(locals, operand, value, storeAt, strict);
					else if (target.kind === "dynamic")
						this.#writeDynamic(target, operand, value, position, storeAt, stack[height - 2]!);
					else if (target.kind === "caller")
						this.#declaration.caller!.write(this.#nameUser, target.binding, value,
							origin + assignedNamePosition(reader), storeAt);
					else if (target.kind === "local")
						locals.assign(target.locals, target.slot, value, storeAt, strict);
					else {
						const name = reader.bindingName(operand);
						if (op === HirOp.SetBinding && stack[height - 2] !== UNCHECKED)
							emitExistenceCheck(builder, stack[height - 2]!, name, position);
						emitModuleNameWrite(
							builder,
							target,
							name,
							origin + assignedNamePosition(reader),
							position,
							value,
							strict,
							reject,
						);
					}
					if (op !== HirOp.WriteBinding) height--;
					if (op === HirOp.SetBinding) stack[height - 1] = value;
					break;
				}
				case HirOp.BindingName:
					break;
				case HirOp.GetNamed:
					stack[height - 1] = builder.emit(
						Op.GetNamed,
						position,
						stack[height - 1],
						builder.propertyName(reader.name(operand)),
					);
					break;
				case HirOp.PeekNamed: {
					if (stack[height - 1] === UNREAD) {
						stack[height++] = UNREAD;
						break;
					}
					const receiver = this.#methodReceivers?.get(reader.pc + 1);
					if (receiver !== undefined) builder.write(receiver, stack[height - 1]!);
					const name = reader.name(operand);
					const value = builder.emit(
						Op.GetNamed,
						position,
						stack[height - 1],
						builder.propertyName(name),
					);
					const fastCall = receiver === undefined ? singleArgumentMethodCall(name) : undefined;
					if (fastCall) (this.#fastCalls ??= new Map()).set(value, fastCall);
					stack[height++] = value;
					break;
				}
				case HirOp.NamedTarget:
					builder.propertyName(reader.name(operand));
					break;
				case HirOp.SetNamed:
				case HirOp.UpdateNamed: {
					const value = stack[--height]!;
					const result = op === HirOp.SetNamed ? value : stack[--height]!;
					builder.emit(
						strict ? Op.SetNamed : Op.SetNamedSloppy,
						this.#patterns?.storePosition(position) ?? position,
						stack[height - 1],
						builder.propertyName(reader.name(operand)),
						value,
					);
					stack[height - 1] = result;
					break;
				}
				case HirOp.PeekElement: {
					const object = stack[height - 2]!;
					let key = stack[height - 1]!;
					// The key is converted once for the read and the write. A number needs none.
					if (builder.operation(key) !== Op.Number)
						key = builder.emit(Op.PropertyKey, position, object, key);
					stack[height - 1] = key;
					stack[height++] = builder.emit(Op.GetElement, position, object, key);
					break;
				}
				case HirOp.ElementMethod: {
					const receiver = this.#methodReceivers?.get(reader.pc + 1);
					if (receiver !== undefined) builder.write(receiver, stack[height - 2]!);
					stack[height - 1] = builder.emit(
						Op.GetElement,
						position,
						stack[height - 2],
						stack[height - 1],
					);
					break;
				}
				case HirOp.EndMethodChain: {
					const receiver = this.#methodReceivers!.get(reader.pc)!;
					height = this.#controlFlow.lower(height, receiver);
					break;
				}
				case HirOp.SetElement:
				case HirOp.UpdateElement: {
					const value = stack[--height]!;
					const result = op === HirOp.SetElement ? value : stack[--height]!;
					height--;
					builder.emit(
						strict ? Op.SetElement : Op.SetElementSloppy,
						this.#patterns?.storePosition(position) ?? position,
						stack[height - 1],
						stack[height],
						value,
					);
					stack[height - 1] = result;
					break;
				}
				case HirOp.AssignNamed: {
					const value = stack[--height]!;
					builder.emit(
						strict ? Op.SetNamed : Op.SetNamedSloppy,
						position,
						stack[height - 2],
						builder.propertyName(reader.name(operand)),
						value,
					);
					stack[height - 1] = value;
					break;
				}
				case HirOp.AssignElement: {
					const value = stack[--height]!;
					height--;
					builder.emit(
						strict ? Op.SetElement : Op.SetElementSloppy,
						position,
						stack[height - 2],
						stack[height - 1],
						value,
					);
					stack[height - 1] = value;
					break;
				}
				case HirOp.DeleteProperty:
					height--;
					stack[height - 1] = emitRuntime(builder, "deleteProperty", position, [
						stack[height - 1]!,
						stack[height]!,
						builder.emit(Op.Boolean, position, strict ? 1 : 0),
					]);
					break;
				case HirOp.PrefixUpdate:
				case HirOp.PostfixUpdate: {
					const old = emitRuntime(builder, "toNumeric", position, [stack[--height]!]);
					if (op === HirOp.PostfixUpdate) stack[height++] = old;
					stack[height++] = emitRuntime(builder, "numericUpdate", position, [
						old,
						builder.number(operand === 1 ? 1 : -1, position),
					]);
					break;
				}
				case HirOp.EvalCall:
					height -= operand;
					stack[height - 1] = this.#evalCall(position, height, operand);
					break;
				case HirOp.Call:
				case HirOp.CallMethod: {
					if (this.#control?.skipsEntriesCall) break;
					const isMethod = op === HirOp.CallMethod;
					height -= isMethod ? operand + 1 : operand;
					const requireAt = requireProjection?.calls.get(reader.pc);
					if (requireAt !== undefined) {
						stack.copyWithin(height - 1, height, height + operand + 1);
						stack[height - 1] = this.#call(false, origin + requireAt, height, operand, "require");
						break;
					}
					if (!this.#control?.protections?.length && tails?.has(reader.pc)) {
						this.#callItself(position, height, operand);
						break;
					}
					const callee = height - 1;
					const folded = this.#readArrayMethod(position, stack[height + 1]);
					stack[callee] = this.#requiring(
						folded ?? (stack[callee] === UNREAD
							? this.#knownCall(isMethod, position, height, operand)
							: this.#call(isMethod, position, height, operand)),
						position,
					);
					break;
				}
				case HirOp.Link:
					break;
				case HirOp.Function: {
					const { pc } = reader;
					const lifted = this.#moduleBody?.lifted.get(pc);
					if (lifted !== undefined) {
						stack[height++] = builder.emit(Op.FunctionValue, lifted.position,
							builder.callee({ kind: "local", family: lifted.family }));
						break;
					}
					reader.next();
					// The plan says when that of a declaration is made, if it ever is.
					if (reader.op === HirOp.DeclareFunction) {
						const variable = this.#plan.hoisted.get(pc);
						if (variable !== undefined && this.#script?.isShared) {
							const local = reader.operand;
							this.#script.shareBlockFunction(
								reader.bindingName(local), origin + reader.localPosition(local), position,
								() => locals.read(locals, local, position),
							);
						} else if (variable !== undefined) {
							const value = locals.read(locals, reader.operand, position);
							locals.assign(locals, variable, value, position, strict);
						}
						break;
					}
					const tied = reader.op === HirOp.InitializeBinding ? reader.operand : NONE;
					if (tied !== NONE && locals.tie(tied)) this.#tied = tied;
					if (reader.op === HirOp.EndDefault) reader.next();
					const name = assignsFunction(reader.op)
						? reader.bindingName(reader.operand)
						: undefined;
					const constant =
						tied !== NONE && reader.localKind(tied) === LocalKind.const ? tied : NONE;
					reader.seek(pc);
					this.#height = height;
					return this.#make(pc, name, constant);
				}
				case HirOp.ConstructorText:
					stack[height++] = emitString(builder, this.#textOf(operand), position);
					break;
				case HirOp.Construct: {
					const text = stack[--height]!;
					height -= operand;
					stack[height - 1] = emitRuntime(builder, "construct", position, [
						stack[height - 1]!,
						text,
						...valuesOf(stack, height, operand),
					]);
					break;
				}
				case HirOp.SpreadArgument:
				case HirOp.SpreadCallText:
				case HirOp.ArrayMethodText:
					break;
				case HirOp.EvalSpreadCall: {
					const args = this.#spreadArguments!.pop()!;
					stack[height - 1] = this.#evalCall(position, height, operand, args.packed());
					break;
				}
				case HirOp.SpreadCall:
				case HirOp.SpreadMethod:
				case HirOp.SpreadConstruct: {
					const args = this.#spreadArguments!.pop()!;
					const requireAt = requireProjection?.calls.get(reader.pc);
					const text = requireAt === undefined ? this.#textOf(operand) : "require";
					const callee = stack[--height]!;
					const receiver = args.plan.method ? stack[--height]! :
						args.plan.construct ? undefined : this.#dynamic?.receiver(callee);
					stack[height++] = this.#requiring(
						this.#readArrayMethod(position, args.values[0]) ??
							this.#finishSpread(args, callee, requireAt === undefined ? receiver : undefined,
								text, requireAt === undefined ? position : origin + requireAt),
						position,
					);
					break;
				}
				case HirOp.Not: {
					const first = reader.pc;
					while (reader.next() && reader.op === HirOp.Not);
					const end = reader.pc;
					if (isControlFlow(reader.op)) {
						if (this.#controlFlow.negate(end - first)) {
							reader.seek(end - 1);
							break;
						}
					}
					for (let pc = first; pc < end; pc++) {
						reader.seek(pc);
						stack[height - 1] = builder.emit(
							Op.Not,
							origin + reader.position,
							stack[height - 1],
						);
					}
					break;
				}
				case HirOp.Comma:
					height--;
					stack[height - 1] = stack[height]!;
					break;
				case HirOp.Drop:
					height--;
					break;
				case HirOp.LabelName:
					break;
				case HirOp.With:
					this.#dynamicNames.enterObject(
						emitWithObject(builder, stack[--height]!, position),
						reader.position,
					);
					break;
				case HirOp.EndWith:
					this.#dynamic!.leaveObject();
					break;
				case HirOp.DeclareScript:
					this.#script?.declare();
					break;
				case HirOp.Complete:
					this.#script!.complete(stack[--height], position);
					break;
				case HirOp.CompleteEmpty:
					this.#script!.complete(undefined, position);
					break;
				case HirOp.Return: {
					const value = stack[--height]!;
					if (this.#control?.protections?.length || !tails?.has(reader.pc - 1))
						ControlFlow.returnValue(
							this.#control,
							builder,
							value,
							position,
							this.#control?.generator === undefined || !isLeftOut(reader),
						);
					break;
				}
				case HirOp.Throw:
					emitThrow(builder, this.#control?.protections, stack[--height]!, position);
					break;
				case HirOp.ForIn:
				case HirOp.ForOf:
				case HirOp.ForAwaitOf:
					this.#controlFlow.openIteration(fixedBuiltins, (target) => this.#answerOf(target)?.kind === "global");
					break;
				case HirOp.LoopBody:
					if (this.#controlFlow.namesIteration) this.#nameIterated(position, this.#textOf(0));
					this.#controlFlow.enterIteration(stack[--height]!);
					break;
				case HirOp.CallAssignment:
				case HirOp.CallUpdate: {
					const message = op === HirOp.CallAssignment
						? "Invalid left-hand side in assignment"
						: `Invalid left-hand side expression in ${operand & 2 ? "prefix" : "postfix"} operation`;
					emitRuntime(builder, "referenceError", position, [emitString(builder, message, position)]);
					stack[height - 1] = builder.emit(Op.Undefined, position);
					if (op === HirOp.CallAssignment) reader.seek(reader.pc + operand);
					break;
				}
				case HirOp.LoopCallTarget:
					height--;
					emitRuntime(builder, "referenceError", position, [
						emitString(builder, "Invalid left-hand side in for-loop", position),
					]);
					builder.emit(Op.Undefined, position);
					break;
				case HirOp.Using:
				case HirOp.AwaitUsing:
					resources!.register(op === HirOp.Using ? "using" : "await using", stack[height - 1]!, position);
					break;
				case HirOp.EndDisposal:
					resources!.finish();
					break;
				case HirOp.Pattern:
				case HirOp.PatternSource:
				case HirOp.EndPattern:
				case HirOp.ObjectPattern:
				case HirOp.ArrayPattern:
				case HirOp.PatternKey:
				case HirOp.PatternName:
				case HirOp.ComputedPatternKey:
				case HirOp.PatternElement:
				case HirOp.PatternRest:
				case HirOp.PatternHole:
				case HirOp.DefaultValue:
				case HirOp.EndDefault:
					height = (this.#patterns ??= new PatternLowering(builder, reader, stack, {
						origin, locals, flow: this.#controlFlow, fixedBuiltins, answers,
						functions: this.#written.functions,
						isDynamic: (operand) => this.#answerOf(operand)?.kind === "dynamic",
						nameIterated: (at, text) => this.#nameIterated(at, text),
					})).lower(height, position);
					break;
				default: {
					if (isControlFlow(op)) {
						height = this.#controlFlow.lower(height);
						break;
					}
					const code = DIRECT[op];
					if (code === undefined) throw new Error(`HIR operation ${op} has no lowering`);
					if (OPERATIONS[op]!.pops === 1)
						stack[height - 1] = builder.emit(code, position, stack[height - 1]);
					else {
						const right = stack[--height]!;
						stack[height - 1] = builder.emit(code, position, stack[height - 1], right);
					}
				}
			}
		}
		return undefined;
	}

	/** Ends the function, after its last operation, and returns its family. */
	finish(): FamilyIr {
		const builder = this.#builder;
		const publication = this.#moduleBody?.publication;
		if (publication !== undefined && !builder.terminated)
			emitSourceBuiltinPublication(builder, publication.id, () => publication.local === undefined
				? emitModuleNameRead(builder, publication.target, publication.name, NO_SOURCE, GlobalRead.strict, this.#declaration.placement.reject)
				: this.#locals.read(this.#locals, publication.local, NO_SOURCE));
		if (this.#async !== undefined)
			finishAsync(builder, this.#control!.protections!, this.#async);
		this.#script?.finish();
		if (!builder.terminated)
			ControlFlow.returnValue(
				this.#control,
				builder,
				builder.emit(Op.Undefined, NO_SOURCE),
				NO_SOURCE,
				false,
			);
		return builder.finish(this.#strict);
	}

	/** Takes a function that `run` asked for, once that is lowered. */
	close(made: FunctionLowering): void {
		const value = this.#locals.close(made.#locals, made.#origin);
		if (this.#stepping === undefined) {
			this.#stack[this.#height++] = value;
			return;
		}
		const slot = this.#declaredBy(this.#stepping.functions[this.#batched++]!);
		if (this.#script?.isShared && this.#reader.isOwnLocal(slot)) {
			this.#script.addFunction(value, this.#origin + this.#reader.localPosition(slot));
			return;
		}
		this.#locals.declareFunction(slot, value, this.#strict);
	}

	/** Does the steps before an operation. Returns the next function that has to be there for it. */
	#step(due: ReadonlyArray<PlanStep>): FunctionLowering | undefined {
		while (this.#stepsDone < due.length) {
			const step = due[this.#stepsDone++]!;
			const cells = this.#ownCells(step.cells);
			if (cells.length > 0) this.#locals.enter(cells);
			for (const pc of step.functions) this.#locals.tie(this.#declaredBy(pc));
			if (step.functions.length > 0) this.#script?.startFunctions();
			this.#stepping = step;
			this.#batched = 0;
			const next = this.#nextOf(step);
			if (next !== undefined) return next;
		}
		// Code that is written once can be lowered twice.
		this.#stepsDone = 0;
		return undefined;
	}

	/** The next function that a step needs. Without another one the step is done. */
	#nextOf({ functions }: PlanStep): FunctionLowering | undefined {
		const next = functions[this.#batched];
		if (next !== undefined) return this.#make(next);
		for (const pc of functions) this.#locals.settle(this.#declaredBy(pc));
		this.#stepping = undefined;
		return undefined;
	}

	/** The local of the declaration whose `Function` is the operation at `pc`. */
	#declaredBy(pc: number): number {
		const reader = this.#reader;
		const at = reader.pc;
		reader.seek(pc + 1);
		const slot = reader.operand;
		reader.seek(at);
		return slot;
	}

	#bindingTarget(operand: number): OuterAnswer | undefined {
		return operand < 0 ? this.#answers[~operand]! : this.#moduleBody?.targets.get(operand);
	}

	/** The same with the objects of a `with` ahead of it that can have the name. */
	#answerOf(operand: number): OuterAnswer | undefined {
		const target = this.#bindingTarget(operand);
		if (this.#dynamic === undefined) return target;
		return this.#dynamic.answer(
			target,
			operand < 0 ? NONE : this.#reader.localScope(operand),
		);
	}

	get #nameUser(): NameUser {
		return (this.#user ??= {
			builder: this.#builder,
			locals: this.#locals,
			strict: this.#strict,
			reject: this.#declaration.placement.reject,
		});
	}

	get #dynamicNames(): DynamicNames {
		return (this.#dynamic ??= new DynamicNames(this.#nameUser, this.#declaration.caller));
	}

	#openEvalVariables(start: number): void {
		this.#dynamicNames.enterVariables(emitEvalRecord(this.#builder, NO_SOURCE), start);
	}

	#openEvalBodyVariables(start: number): void {
		const separate = BodyFlag.evalBodyVariables | BodyFlag.parameterDefaults;
		if ((this.#flags & separate) === separate) this.#openEvalVariables(start);
	}

	#evalCall(position: number, height: number, count: number, packed?: number): number {
		const builder = this.#builder;
		const callee = this.#stack[height - 1]!;
		return emitDirectEvalCall(
			builder,
			callee,
			this.#dynamic?.receiver(callee),
			this.#evalTests!.pop()!,
			packed === undefined
				? { spread: false, values: valuesOf(this.#stack, height, count) }
				: { spread: true, packed, calleeText: () => emitString(builder, this.#textOf(count), position) },
			position,
			() => this.#evalScope(position),
			() => this.#call(false, position, height, count),
		);
	}

	#evalScope(position: number): readonly [number, number] {
		const layout = new EvalLayout(this.#nameUser, position);
		const { caller, placement } = this.#declaration;
		let invocation = this.#evalInvocationFlags();
		this.#appendEvalFrame(layout, this.#reader.pc, true);
		let at = this.#parentPc ?? 0;
		for (let frame = this.around; frame; frame = frame.around) {
			invocation ??= frame.#evalInvocationFlags();
			frame.#appendEvalFrame(layout, at, false);
			at = frame.#parentPc ?? 0;
		}
		return layout.finish(
			placement.moduleBody?.script?.isEval ? "dynamic"
				: layout.hasWith ? "with"
				: this.#moduleBody === undefined ? "function"
				: placement.script ? "script" : "module",
			placement.script ? undefined : placement.evalModuleScope,
			caller,
			this.#moduleBody !== undefined,
			{
				invocation: this.invocation,
				hasOwn: invocation !== undefined,
				isInitializer: ((invocation ?? 0) & BodyFlag.fieldInitializer) !== 0,
			},
		);
	}

	#evalInvocationFlags(): number | undefined {
		return (this.#flags & BodyFlag.arrow) === 0 && this.#moduleBody === undefined
			? this.#flags : undefined;
	}

	#appendEvalFrame(layout: EvalLayout, at: number, current: boolean): void {
		layout.frame({
			reader: this.#reader, scopes: this.#plan.visible, records: this.#dynamic?.records,
			locals: this.#locals, projected: this.#moduleBody?.targets,
			separateParameterVariables: (this.#flags & BodyFlag.parameterDefaults) !== 0,
		}, at, current);
	}

	/** Reads the name of the current operation, wherever it is without a look at the objects. */
	#readStatic(target: DynamicName["target"], operand: number, position: number): number {
		const locals = this.#locals;
		if (target === undefined) return locals.read(locals, operand, position);
		if (target.kind === "local") return locals.read(target.locals, target.slot, position);
		if (target.kind === "caller")
			return this.#declaration.caller!.read(this.#nameUser, target.binding, position);
		const reader = this.#reader;
		return emitModuleNameRead(
			this.#builder,
			target,
			reader.bindingName(operand),
			position,
			reader.op === HirOp.ProbeBinding ? GlobalRead.typeof : GlobalRead.strict,
			this.#declaration.placement.reject,
		);
	}

	#readDynamic(answer: CallerName | DynamicName, operand: number, position: number): number {
		if (answer.kind === "caller") return this.#readStatic(answer, operand, position);
		const reader = this.#reader;
		const { op } = reader;
		return this.#dynamicNames.read(
			answer,
			reader.bindingName(operand),
			position,
			{
				isUpdate: op === HirOp.PeekBinding,
				isCalled:
					op === HirOp.CalleeBinding || op === HirOp.EscapedCalleeBinding ||
					op === HirOp.EvalCallee || isCalledNext(reader),
			},
			() => this.#readStatic(answer.target, operand, position),
		);
	}

	#targetDynamic(answer: DynamicName, operand: number, position: number): number {
		const builder = this.#builder;
		const reader = this.#reader;
		const name = reader.bindingName(operand);
		const isUnknown =
			this.#strict && answer.target?.kind === "global" && !isImmutableGlobal(name) &&
			canCreateGlobal(reader, this.#answers, true);
		return this.#dynamicNames.target(answer, name, position, isUnknown
			? () => emitRuntime(builder, "hasGlobal", position, [
					builder.emit(Op.String, position, builder.propertyName(name)),
				])
			: undefined);
	}

	/** Assigns `value` to a name that an object may have. `below` is what the stack has under it. */
	#writeDynamic(
		answer: DynamicName, operand: number, value: number, position: number, storeAt: number, below: number,
	): void {
		const { target } = answer;
		const builder = this.#builder;
		const reader = this.#reader;
		const locals = this.#locals;
		const name = reader.bindingName(operand);
		const nameAt = this.#origin + assignedNamePosition(reader);
		const names = this.#dynamicNames;
		const held = reader.op === HirOp.SetBinding ? names.targetOf(below)! : undefined;
		if (held?.exists !== undefined) emitExistenceCheck(builder, held.exists, name, position);
		const isNew = held === undefined && isLoopStore(reader);
		names.write(answer, name, value, storeAt, { found: held?.found, isNew, nameAt }, () => {
			if (target === undefined) locals.assign(locals, operand, value, storeAt, this.#strict);
			else if (target.kind === "local")
				locals.assign(target.locals, target.slot, value, storeAt, this.#strict);
			else if (target.kind === "caller")
				this.#declaration.caller!.write(this.#nameUser, target.binding, value, nameAt, storeAt);
			else
				emitModuleNameWrite(builder, target, name, nameAt, position, value, this.#strict,
					this.#declaration.placement.reject);
		});
	}

	/**
	 * Starts with the function of the operation at `pc`, which can get its `name` from here, or
	 * all of what the `constant` in that slot ever is.
	 */
	#make(pc: number, name?: string, constant = NONE): FunctionLowering {
		const reader = this.#reader;
		const at = reader.pc;
		reader.seek(pc);
		const written = this.#written.functions[reader.operand]!;
		const origin = this.#origin + reader.position;
		let method = false;
		if (this.#objects?.length) {
			reader.next();
			if (reader.op === HirOp.EndObjectField) {
				const child = new BodyReader(written.body, this.#declaration.names);
				method = isObjectMethod(reader.operand);
				name = this.#objects.at(-1)!.functionName(
					reader.operand,
					child.name(child.header(Header.name)) === "",
				);
			}
		}
		const answers: Array<OuterAnswer> = [];
		// Its links are right before it.
		reader.seek(pc - written.body[Header.outers]!);
		for (; reader.pc < pc; reader.next()) {
			const { operand } = reader;
			const answer = this.#answerOf(operand) ?? this.#locals.share(operand);
			answers.push(
				answer.kind === "dynamic" && answer.target === undefined
					? { ...answer, target: this.#locals.share(operand) }
					: answer,
			);
		}
		reader.seek(at);
		const family = this.#familyOf(written, name, method);
		return new FunctionLowering(this.#declaration, written, {
			family,
			origin,
			answers,
			name,
			method,
			constant,
			around: this,
			parentPc: (written.body[Header.flags]! & BodyFlag.containsDirectEval) !== 0 ? pc : undefined,
		});
	}

	/** A new family for a function in this one. */
	#familyOf({ body }: FunctionHir, name: string | undefined, method: boolean): string {
		const reader = new BodyReader(body, this.#declaration.names);
		const isArrow = (reader.header(Header.flags) & BodyFlag.arrow) !== 0;
		const explicit = reader.name(reader.header(Header.name));
		const inferred = isArrow ? name : name || undefined;
		const label = method
			? `<${name ?? ""}>`
			: (explicit || inferred) ?? `<${isArrow ? "arrow" : "function"} ${++this.#anonymous}>`;
		const families = (this.#families ??= new Set());
		const first = `${this.family}/${label}`;
		let family = first;
		for (let number = 2; families.has(family); number++) family = `${first}#${number}`;
		families.add(family);
		return family;
	}

	get #controlFlow(): ControlFlow {
		return (this.#control ??= new ControlFlow(
			this.#builder,
			this.#reader,
			this.#locals,
			this.#origin,
			this.#stack,
			this.#loop?.tails,
		));
	}

	/** How V8 names the value below the last `depth` ones. */
	#textOf(depth: number): string {
		return valueText(this.#reader, depth, this.#origin, this.#declaration.called);
	}

	#nameIterated(at: number, text: string): void {
		const names = (this.#declaration.iterated ??= new Map());
		if (!names.has(at)) names.set(at, text);
		else if (names.get(at) !== text) names.set(at, undefined);
	}

	/** Calls a function that nothing had to read, with `count` arguments from `height` on. */
	#knownCall(isMethod: boolean, position: number, height: number, count: number): number {
		const builder = this.#builder;
		const target = this.#known!.pop()!;
		if (typeof target !== "number") {
			if ("runtime" in target && target.runtime === "jsonModule") {
				const reader = this.#reader;
				const { pc } = reader;
				reader.seek(pc - 1);
				if (count === 1 && reader.op === HirOp.String)
					this.#declaration.placement.module?.validateJson?.(reader.name(reader.operand));
				reader.seek(pc);
			}
			return emitGeneratedCall(builder, target, position, valuesOf(this.#stack, height, count));
		}
		if (!isMethod)
			return emitPlainModuleCall(
				builder,
				target,
				position,
				valuesOf(this.#stack, height, count),
			);
		return builder.emit(
			Op.BuiltinCall,
			position,
			target,
			builder.operandList(valuesOf(this.#stack, height + 1, count)),
			count,
		);
	}

	/** Calls the function below `count` arguments, or the method above its receiver. */
	#call(isMethod: boolean, position: number, height: number, count: number, name = this.#textOf(count)): number {
		const builder = this.#builder;
		const stack = this.#stack;
		this.#nameCalled(position, name);
		const object = isMethod ? undefined : this.#dynamic?.receiver(stack[height - 1]!);
		if (object !== undefined)
			return builder.emit(
				Op.CallMethod,
				position,
				stack[height - 1],
				builder.operandList([object, ...valuesOf(stack, height, count)]),
				count + 1,
			);
		if (!isMethod)
			return builder.emit(
				Op.CallValue,
				position,
				stack[height - 1],
				builder.operandList(valuesOf(stack, height, count)),
				count,
			);
		const receiver = stack[height - 1]!;
		const method = stack[height]!;
		const fastCall = count === 1 ? this.#fastCalls?.get(method) : undefined;
		if (fastCall)
			return emitRuntime(builder, fastCall, position, [
				method,
				receiver,
				stack[height + 1]!,
			]);
		// The receiver goes in front of the arguments, where the method was.
		stack[height] = receiver;
		return builder.emit(
			Op.CallMethod,
			position,
			method,
			builder.operandList(valuesOf(stack, height, count + 1)),
			count + 1,
		);
	}

	#nameCalled(position: number, name: string): void {
		const names = (this.#declaration.called ??= new Map());
		names.set(position, !names.has(position) || names.get(position) === name ? name : undefined);
	}

	#knownArgumentCount(isFixedGlobal: boolean): number {
		const reader = this.#reader;
		if (!this.#spreadCalls) return isFixedGlobal ? argumentCount(reader) : 0;
		const { pc } = reader;
		const count = seekConsumer(reader);
		const spread = this.#spreadCalls.atCall.get(reader.pc);
		reader.seek(pc);
		if (spread && spread.firstSpread !== -1) return -1;
		return isFixedGlobal ? spread?.arguments.length ?? count : 0;
	}

	#finishSpread(
		args: SpreadArguments,
		callee: number,
		receiver: number | undefined,
		text: string,
		position: number,
	): number {
		if (args.plan.firstSpread !== -1) return args.finish(callee, text, this.#origin);
		const builder = this.#builder;
		const values = args.values;
		if (callee === UNREAD) {
			const target = this.#known!.pop()!;
			if (typeof target !== "number") return emitGeneratedCall(builder, target, position, values);
			if (receiver === undefined) return emitPlainModuleCall(builder, target, position, values);
			return builder.emit(Op.BuiltinCall, position, target, builder.operandList(values), values.length);
		}
		this.#nameCalled(position, text);
		if (receiver !== undefined) {
			const fastCall = values.length === 1 ? this.#fastCalls?.get(callee) : undefined;
			if (fastCall) return emitRuntime(builder, fastCall, position, [callee, receiver, values[0]!]);
			values.unshift(receiver);
		}
		return builder.emit(
			receiver === undefined ? Op.CallValue : Op.CallMethod,
			position,
			callee,
			builder.operandList(values),
			values.length,
		);
	}

	#readArrayMethod(position: number, sought: number | undefined): number | undefined {
		const { pc } = this.#reader;
		const values = this.#readArrays?.get(pc);
		if (values === undefined) return undefined;
		this.#readArrays!.delete(pc);
		const read = this.#spreadCalls!.arrayReads.get(pc)!;
		return emitArrayRead(this.#builder, read, values, sought, position, this.#origin);
	}

	/** Goes back to the start with `count` arguments from `height` on for the parameters. */
	#callItself(position: number, height: number, count: number): void {
		const builder = this.#builder;
		const { header, parameters } = this.#loop!;
		for (const [index, variable] of parameters.entries())
			builder.write(
				variable,
				index < count
					? this.#stack[height + index]!
					: builder.emit(Op.Undefined, position),
			);
		builder.jump(header, position);
	}

	/** Has the result of a call look for files from the right place, if it is a `require`. */
	#requiring(value: number, position: number): number {
		const base = this.#declaration.placement.createdRequires.get(position);
		return base === undefined
			? value
			: emitCreatedRequire(this.#builder, position, value, base);
	}
}

function stepsByOperation({
	steps,
}: ClosurePlan): ReadonlyMap<number, ReadonlyArray<PlanStep>> | undefined {
	if (steps.length === 0) return undefined;
	const found = new Map<number, Array<PlanStep>>();
	for (const step of steps) {
		const known = found.get(step.at);
		if (known === undefined) found.set(step.at, [step]);
		else known.push(step);
	}
	return found;
}

/** Whether the current operation takes a value that the source doesn't have. */
function isLeftOut(reader: BodyReader): boolean {
	const { pc } = reader;
	reader.seek(pc - 1);
	const { op } = reader;
	reader.seek(pc);
	return op === HirOp.Undefined;
}

/** Whether an operation that takes a function gives it its name, if it has none. */

function assignsFunction(op: number): boolean {
	return (
		op === HirOp.InitializeBinding || op === HirOp.WriteBinding || op === HirOp.SetBinding
	);
}

function functionDeclarations(reader: BodyReader): ReadonlySet<number> {
	const at = reader.pc;
	const slots = new Set<number>();
	while (reader.next())
		if (reader.op === HirOp.DeclareFunction) slots.add(reader.operand);
	reader.seek(at);
	return slots;
}

/** The locals besides parameters that have a value from the start: `var`s and then functions. */
function hoisted(reader: BodyReader, bodyScope: number): ReadonlyArray<number> {
	if (reader.header(Header.parameters) === reader.header(Header.locals)) return NO_SLOTS;
	const variables: Array<number> = [];
	const functions: Array<number> = [];
	const blockFunctions: Array<number> = [];
	for (
		let slot = reader.header(Header.parameters);
		slot < reader.header(Header.locals);
		slot++
	) {
		const kind = reader.localKind(slot);
		if (kind === LocalKind.variable && (bodyScope === 0 || reader.localScope(slot) === bodyScope))
			variables.push(slot);
		else if (
			kind === LocalKind.function &&
			(bodyScope === 0 ? reader.isOwnLocal(slot) : reader.localScope(slot) === bodyScope)
		)
			functions.push(slot);
		else if (kind === LocalKind.blockFunction) blockFunctions.push(slot);
	}
	// A function that turned out to be a `var` too has a slot from before that one.
	variables.sort(
		(left, right) => reader.localPosition(left) - reader.localPosition(right),
	);
	return [...variables, ...functions, ...blockFunctions];
}

/** Throws unless `exists`, which says whether the global `name` was there before its new value. */
function emitExistenceCheck(
	builder: SsaBuilder,
	exists: number,
	name: string,
	position: number,
): void {
	const missing = builder.newBlock();
	const join = builder.newBlock();
	builder.branch(exists, join, missing, position);
	builder.seal(missing);
	builder.switchTo(missing);
	emitRuntime(builder, "referenceError", position, [
		builder.emit(Op.String, position, builder.propertyName(`${name} is not defined`)),
	]);
	builder.jump(join, position);
	builder.seal(join);
	builder.switchTo(join);
}

/** Whether the value that the current operation reads is what an optional call or a tag calls. */
function isCalledNext(reader: BodyReader): boolean {
	const { pc } = reader;
	reader.next();
	const { op } = reader;
	reader.seek(pc);
	return op === HirOp.Chain || op === HirOp.TaggedTemplate;
}

/** Whether the current operation assigns the value of the next round of a loop. */
function isLoopStore(reader: BodyReader): boolean {
	const { pc } = reader;
	reader.seek(pc - 1);
	if (reader.op === HirOp.BindingName) reader.seek(pc - 2);
	const { op } = reader;
	reader.seek(pc);
	return op === HirOp.LoopValue;
}

/** Where the operation is that comes `count` before the current one. */
function positionBefore(reader: BodyReader, count: number): number {
	const { pc } = reader;
	reader.seek(pc - count);
	const { position } = reader;
	reader.seek(pc);
	return position;
}

/** Where the name is that the current operation assigns, in the function. */
function assignedNamePosition(reader: BodyReader): number {
	const { pc } = reader;
	reader.seek(pc - 1);
	const { op } = reader;
	reader.seek(pc);
	if (op === HirOp.BindingName) return positionBefore(reader, 1);
	// An update comes right after the operation that reads the name.
	const isUpdate = op === HirOp.PrefixUpdate || op === HirOp.PostfixUpdate;
	return isUpdate ? positionBefore(reader, 2) : reader.position;
}

function valuesOf(stack: Int32Array, from: number, count: number): Array<number> {
	const values: Array<number> = [];
	for (let index = from; index < from + count; index++) values.push(stack[index]!);
	return values;
}

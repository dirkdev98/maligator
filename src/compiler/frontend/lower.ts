import type { CaptureBinding } from "../capture-transport.ts";
import {
	emitDerivedReturn,
	emitPrivateHas,
	emitSuperBase,
	emitSuperCall,
} from "../class-emission.ts";
import { emitWithObject } from "../dynamic-name-emission.ts";
import { emitDirectEvalCall, testEvalIntrinsic } from "../eval-call-emission.ts";
import { COMMONJS_WRAPPER, CommonJSParameter } from "../graph.ts";
import { emitParameterInput, emitReceiver } from "../invocation-emission.ts";
import {
	appendArgumentMapping,
	beginArguments,
	finishArguments,
} from "../invocation-emission.ts";
import { GlobalRead, NO_SOURCE, Op } from "../ir.ts";
import type { FamilyIr } from "../ir.ts";
import type { LoweredDeclaration, LoweredFamily } from "../lowered-declaration.ts";
import { emitEvalRecord, emitSourceBuiltinPublication } from "../module-body-emission.ts";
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
import { emitThrow } from "../protected-regions.ts";
import { singleArgumentMethodCall } from "../runtime-operations.ts";
import type { RuntimeName } from "../runtime-operations.ts";
import { emitImportMeta } from "../site-emission.ts";
import { emitRuntime, SsaBuilder } from "../ssa.ts";
import { emitString } from "../string-emission.ts";
import {
	beginAsync,
	emitAsyncReturn,
	emitGeneratorStart,
	finishAsync,
} from "../suspension-emission.ts";
import type { AsyncEntry } from "../suspension-emission.ts";
import { sharesParameters } from "./arguments-mapping.ts";
import { ClassNames } from "./classes-hidden.ts";
import type {
	ClassField,
	ClassFunction,
	FieldCode,
	PrivateScope,
} from "./classes-hidden.ts";
import { Invocation } from "./classes-invocation.ts";
import {
	anonymousValue,
	initializeInstance,
	OpenClass,
	privateNameIn,
	SuperArguments,
} from "./classes-lower.ts";
import type {
	AnonymousValue,
	ClassCode,
	ClassTask,
	InferredName,
	InstanceCode,
} from "./classes-lower.ts";
import { HeldKeys } from "./classes-members.ts";
import { planInModule, planOf } from "./closure-plan.ts";
import type { Cell, ClosurePlan, PlanStep } from "./closure-plan.ts";
import { ControlFlow, UNREAD } from "./control-flow.ts";
import { DynamicNames } from "./dynamic-scope-names.ts";
import { EvalLayout } from "./dynamic-scope.ts";
import { CallerEnvironment } from "./eval-context.ts";
import type { CallerName, DynamicName, NameUser } from "./eval-context.ts";
import { emitArrayRead } from "./expressions-array-methods.ts";
import { ArrayLiteral } from "./expressions-array.ts";
import { isMethod as isObjectMethod, ObjectLiteral } from "./expressions-object.ts";
import { formalParameters } from "./expressions-parameters.ts";
import type { FormalParameters } from "./expressions-parameters.ts";
import { planSpreadCalls, SpreadArguments } from "./expressions-spread.ts";
import type { SpreadCalls } from "./expressions-spread.ts";
import { emitTemplateSite, TemplateLiteral } from "./expressions-template.ts";
import {
	BodyFlag,
	BodyReader,
	functionName,
	Header,
	HirOp,
	isControlFlow,
	LocalKind,
	OPERATIONS,
} from "./hir.ts";
import type { FunctionHir } from "./hir.ts";
import { Locals } from "./locals.ts";
import type { OuterLocal } from "./locals.ts";
import {
	emitComputedImport,
	emitGeneratedCall,
	emitLiteralImport,
	generatedCall,
} from "./module-emission.ts";
import type {
	GeneratedCall,
	ModuleBodyPlacement,
	ModulePlacement,
} from "./module-emission.ts";
import { emitModuleEnum } from "./module-enums.ts";
import { requireReader } from "./module-require.ts";
import { DEFAULT_LOCAL } from "./module-syntax.ts";
import type { NameTable } from "./names.ts";
import {
	argumentCount,
	canCreateGlobal,
	Consumers,
	methodBuiltin,
	seekConsumer,
} from "./outer-uses.ts";
import type { OuterAnswer } from "./outer-uses.ts";
import { patternedFormals, PatternLowering } from "./patterns.ts";
import { Rejection } from "./rejection.ts";
import { Context } from "./resident.ts";
import { ScriptBody } from "./script.ts";
import { Resources } from "./statements.ts";
import { tailCalls } from "./tail-calls.ts";
import type { TailCalls } from "./tail-calls.ts";
import { ValueTexts } from "./value-text.ts";
import { beginBody, newWriter, sealBody } from "./writer.ts";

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
const NO_CLASSES: ReadonlyArray<OpenClass<FunctionLowering>> = [];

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
	const families = new Map<string, LoweredFamily>();
	const declaration: Declaration = {
		family,
		names,
		placement,
		families,
		numbers: new Map([[family, 1]]),
		called: undefined,
		iterated: undefined,
		privates: undefined,
		caller: undefined,
	};
	lowerAll(
		new FunctionLowering(declaration, root, { family, origin, answers }),
		families,
		exported,
	);
	const { called, iterated, privates } = declaration;
	return {
		families,
		names: [called ?? NO_NAMES, iterated ?? NO_NAMES, privates ?? NO_NAMES],
	};
}

/** Lowers `first` and all functions in it to `families`. */
function lowerAll(
	first: FunctionLowering,
	families: Map<string, LoweredFamily>,
	exported: boolean,
): void {
	let current = first;
	for (;;) {
		const made = current.run();
		if (made !== undefined) {
			current = made;
			continue;
		}
		const { around, host } = current;
		if (host !== undefined) {
			current = host;
			continue;
		}
		families.set(current.family, {
			ir: current.finish(),
			owner: around?.family ?? null,
			exported: around === undefined && exported,
			initializers: current.initializers,
		});
		if (current === first) return;
		around!.close(current);
		current = around!;
	}
}

/** What a function has in common with those in it. */
interface Declaration {
	readonly family: string;
	readonly names: NameTable;
	readonly placement: Placement;
	/** Those that are done. */
	readonly families: Map<string, LoweredFamily>;
	/** By the name of each that was started: the last number that another one called so got. */
	readonly numbers: Map<string, number>;
	/**
	 * By the position of a call: the text of its function. Optimization keeps nearly every call,
	 * so putting this off until something asks would save no texts.
	 */
	called: Map<number, string | undefined> | undefined;
	iterated: Map<number, string | undefined> | undefined;
	/** By the position of an access that can fail: the private name that is its key. */
	privates: Map<number, string | undefined> | undefined;
	/** What the code of a direct `eval` gets from the code that calls it. */
	caller: CallerEnvironment | undefined;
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
	/** What it is to the class or object that it is of. */
	readonly member?: ClassFunction;
	readonly value?: FieldValue;
	/**
	 * What it does for the constructor around it: a `super()` in the code of an `eval`, or giving
	 * the object that a `super()` returned its fields.
	 */
	readonly part?: "super" | "fields";
}

/** The code of the fields that a constructor and the arrow functions in it give an object. */
interface FieldCopies {
	/** How many times it is lowered in the declaration. */
	readonly count: number;
	/** Whether each `super()` calls one function with it, instead of having it as its own code. */
	readonly isShared: boolean;
	shared?: CaptureBinding;
}

/**
 * How many times the code of a field with functions can be there. Each class in a field of
 * another one multiplies by the number of its `super()`s, which is only little code at first.
 */
const MAX_FIELD_COPIES = 4;
/**
 * How long the name of a family can be for those in it to start with it. With all of the names
 * around it in each, the names would grow with the square of how deep functions are nested.
 */
const LONGEST_PATH = 1000;

/** What the value of a field has besides its code, which is a part of a constructor. */
interface FieldValue {
	readonly host: FunctionLowering;
	/** The code with the class. */
	readonly scope: PrivateScope;
	readonly inferred: InferredName;
}

/** What the function of a tagged template gets. */
interface TaggedArguments {
	/** Where the template starts. */
	readonly start: number;
	readonly values: Array<number>;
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
class FunctionLowering implements PrivateScope {
	readonly family: string;
	readonly around: FunctionLowering | undefined;
	/** The constructor, or the arrow function in it, that this code of a field is a part of. */
	readonly host: FunctionLowering | undefined;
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
	#strict: boolean;
	/** Its `BodyFlag` bits. */
	readonly #flags: number;
	readonly #stack: Int32Array;
	#height = 0;
	#invocation: Invocation | undefined;
	/** Whether each parameter has a context of its own that its `arguments` points to. */
	readonly #isMapped: boolean;
	#async: AsyncEntry | undefined;
	#arrays: Array<ArrayLiteral | SuperArguments> | undefined;
	#objects: Array<ObjectLiteral> | undefined;
	#templates: Array<TemplateLiteral | TaggedArguments> | undefined;
	readonly #spreadCalls: SpreadCalls | undefined;
	#consumers: Consumers | undefined;
	#spreadArguments: Array<SpreadArguments> | undefined;
	#methodReceivers: Map<number, number> | undefined;
	#readArrays: Map<number, ReadonlyArray<number>> | undefined;
	readonly #formals:
		| (FormalParameters & { readonly bindingEnds?: ReadonlyArray<number> })
		| undefined;
	#formalValues: ReadonlyArray<number> | undefined;
	#control: ControlFlow | undefined;
	#patterns: PatternLowering | undefined;
	#resources: Resources | undefined;
	/** By the method that a call is about to use: the operation to use for that instead. */
	#fastCalls: Map<number, RuntimeName> | undefined;
	/** What to call for each `UNREAD` on the stack that is the function of a call. */
	#known: Array<number | GeneratedCall> | undefined;
	/** By operation: whether something comes before it. See `#dueOperations`. */
	#due: Uint8Array | undefined;
	/** How many of the steps before the next operation are done, and which one waits for functions. */
	#stepsDone = 0;
	#stepping: PlanStep | undefined;
	/** How many of the functions of that step are there. */
	#batched = 0;
	/** The local that functions wait for until its declaration gives it the last one. */
	#tied = NONE;
	#texts: ValueTexts | undefined;
	#parametersByName: ReadonlyMap<number, number> | undefined;
	/** By where a static block starts: the locals of its `var`s. */
	#blockVariables: ReadonlyMap<number, Array<number>> | undefined;
	/** What a function that calls itself last goes back to, instead of calling itself. */
	#loop: Loop | undefined;
	/** How many functions it has made, and how many of those have no name. */
	#made = 0;
	#anonymous = 0;
	readonly #moduleBody: ModuleBodyPlacement | undefined;
	#script: ScriptBody | undefined;
	#dynamic: DynamicNames | undefined;
	/** Intrinsic tests paired with the callee values still on the operand stack. */
	#evalTests: Array<number> | undefined;
	readonly #parentPc: number | undefined;
	#user: NameUser | undefined;
	readonly #member: ClassFunction | undefined;
	readonly #value: FieldValue | undefined;
	/** How many times the declaration has the same code as this. */
	readonly #copies: number;
	readonly #fields: FieldCopies | undefined;
	/** The local with the `this` of a derived constructor. */
	readonly #receiverSlot: number | undefined;
	/** For the code of a constructor: the name that its class has for the code in it. */
	readonly #ownClass: OuterLocal | undefined;
	#names: ClassNames | undefined;
	#classes: Array<OpenClass<FunctionLowering>> | undefined;
	#classCode: ClassCode<FunctionLowering> | undefined;
	#instanceCode: InstanceCode<FunctionLowering> | undefined;
	/** What defines the open classes, and what gives an object its fields, innermost last. */
	#tasks: Array<ClassTask<FunctionLowering>> | undefined;
	/** Whether the innermost of those waits for a function or for the value of a field. */
	#isWaiting = false;
	/** That value, and whether it is a function without a name. */
	#received = 0;
	#receivedKind: AnonymousValue;
	#heldKeys: HeldKeys | undefined;
	#superArguments: Array<SuperArguments> | undefined;

	constructor(
		declaration: Declaration,
		written: FunctionHir,
		{
			family,
			origin,
			answers,
			name = "",
			method = false,
			constant = NONE,
			around,
			parentPc,
			member,
			value,
			part,
		}: Making,
	) {
		const reader = requireReader(
			written.body,
			declaration.names,
			declaration.placement.module?.requireSites?.get(written.body),
		);
		const flags = reader.header(Header.flags);
		const formals =
			(flags & BodyFlag.parameterPatterns) !== 0
				? patternedFormals(reader)
				: (flags & (BodyFlag.parameterDefaults | BodyFlag.restParameter)) !== 0
					? formalParameters(reader)
					: undefined;
		const parameters = formals?.positions.length ?? reader.header(Header.parameters);
		this.#formals = formals;
		const moduleBody =
			around === undefined ? declaration.placement.moduleBody : undefined;
		this.#moduleBody = moduleBody;
		const declaredName = reader.name(reader.header(Header.name));
		const wrapper = family === COMMONJS_WRAPPER && around === undefined;
		const builder =
			value !== undefined
				? value.host.#builder
				: new SsaBuilder({
						name: family,
						kind: moduleBody ? "module" : around === undefined ? "function" : "closure",
						params: moduleBody?.script?.layout === undefined ? parameters : 1,
						functionName: wrapper
							? ""
							: declaredName === DEFAULT_LOCAL
								? "default"
								: declaredName ||
									(around === undefined
										? declaration.placement.functionName
										: undefined) ||
									name,
						functionLength: formals?.length ?? parameters,
						constructible:
							!wrapper && !moduleBody && !method && (flags & NOT_CONSTRUCTIBLE) === 0,
						async: (flags & BodyFlag.async) !== 0,
						generator: (flags & BodyFlag.generator) !== 0,
						classConstructor: member?.constructorKind,
						fixedBuiltins: declaration.placement.fixedBuiltins,
						entry: wrapper
							? NO_SOURCE
							: (moduleBody?.entry ?? origin + reader.header(Header.entry)),
					});
		this.family = family;
		this.around = around;
		this.host = value?.host;
		this.#member = member;
		this.#value = value;
		this.#ownClass = (value === undefined ? member : value.host.#member)?.ownClass;
		this.#receiverSlot =
			(flags & BodyFlag.derivedConstructor) === 0 ? undefined : receiverOf(reader);
		const from = value?.host ?? around;
		const inherited = from === undefined ? undefined : from.#fields;
		const copies =
			value !== undefined ? inherited!.count : from === undefined ? 1 : from.#copies;
		this.#copies = copies;
		this.#fields =
			member?.instance === undefined
				? inherited
				: copiesOf(member, written, declaration.names, copies);
		this.#parentPc = parentPc;
		this.#declaration = declaration;
		this.#written = written;
		const plan =
			this.#receiverSlot === undefined
				? planOf(reader)
				: planWithReceiver(
						planOf(reader),
						reader,
						this.#receiverSlot,
						member,
						this.#fields?.isShared === true,
					);
		this.#plan =
			moduleBody === undefined
				? plan
				: planInModule(
						plan,
						reader,
						moduleBody.skip,
						moduleBody.lexicalVariables,
						moduleBody.script?.isEval === true,
					);
		this.#steps = stepsByOperation(this.#plan);
		this.#reader = reader;
		this.#spreadCalls =
			(flags &
				(BodyFlag.spreadArguments | BodyFlag.chainedMethod | BodyFlag.arrayMethods)) !==
			0
				? planSpreadCalls(reader, declaration.placement.fixedBuiltins)
				: undefined;
		this.#builder = builder;
		this.#locals = new Locals(
			builder,
			reader,
			around === undefined ? undefined : around.#builder,
			moduleBody?.script?.declarations !== undefined,
			value && {
				locals: value.host.#locals,
				isAhead: value.host.#member?.constructorKind === "base",
			},
			moduleBody?.targets,
		);

		this.#origin = origin;
		this.#answers = answers;
		this.#strict = (flags & BodyFlag.strict) !== 0;
		this.#flags = flags;
		this.#stack = new Int32Array(reader.header(Header.stack));
		this.#isMapped = this.#sharesParameters();
		if (value !== undefined) return;
		if (part !== undefined) {
			this.#tasks = [part === "super" ? this.#invokeSuper() : this.#giveFields()];
			this.#isWaiting = true;
		} else if (member?.instance === undefined) this.#start(constant);
		else {
			this.#tasks = [this.#construct(member)];
			this.#isWaiting = true;
		}
	}

	/** Runs what a constructor does around its own code. */
	*#construct({ constructorKind, instance }: ClassFunction): ClassTask<FunctionLowering> {
		const position = this.#origin;
		if (constructorKind === "base")
			yield* initializeInstance(
				this.#instance,
				instance!,
				this.invocation.receiver(position),
			);
		this.#start(NONE);
		const fields = this.#fields!;
		if (fields.isShared) {
			const builder = this.#builder;
			const variable = builder.newVariable();
			builder.write(variable, yield this.#partOf("fields", 1, position));
			fields.shared = { owner: builder, variable, key: "<fields>" };
		}
		const isForwarding = BodyFlag.implicitConstructor | BodyFlag.derivedConstructor;
		if ((this.#flags & isForwarding) !== isForwarding) return;
		const { parent, target } = this.#superTarget(position);
		const values = [this.#builder.emit(Op.Rest, position, 0)];
		const receiver = this.#constructSuper(parent, target, values, "spread", position);
		yield* initializeInstance(this.#instance, instance!, receiver);
	}

	/** Calls the parent that it gets with an array of arguments, for the constructor around it. */
	*#invokeSuper(): ClassTask<FunctionLowering> {
		const { invocation } = this;
		const builder = this.#builder;
		const position = this.#origin;
		const parent = builder.emit(Op.Param, position, 0);
		const values = [builder.emit(Op.Param, position, 1)];
		const target = invocation.newTarget(position);
		const receiver = this.#constructSuper(parent, target, values, "spread", position);
		yield* this.#finishSuper(receiver, position);
		ControlFlow.returnValue(undefined, builder, receiver, position);
	}

	/** Gives the object that it gets the fields of the class of the constructor around it. */
	*#giveFields(): ClassTask<FunctionLowering> {
		const receiver = this.#builder.emit(Op.Param, this.#origin, 0);
		yield* initializeInstance(
			this.#instance,
			this.invocation.constructed.instance!,
			receiver,
		);
	}

	/** Gives the object that the `super()` at `position` returned the fields of its class. */
	*#finishSuper(receiver: number, position: number): ClassTask<FunctionLowering> {
		const shared = this.#fields?.shared;
		if (shared === undefined) {
			yield* initializeInstance(
				this.#instance,
				this.invocation.constructed.instance!,
				receiver,
			);
			return;
		}
		const builder = this.#builder;
		const give = this.#locals.take(shared, position);
		builder.emit(Op.CallValue, position, give, builder.operandList([receiver]), 1);
	}

	#superTarget(position: number): { readonly parent: number; readonly target: number } {
		const { invocation } = this;
		const parent = emitSuperBase(this.#builder, invocation.callee(position), position);
		return { parent, target: invocation.newTarget(position) };
	}

	/** Calls the constructor that a class extends, and has `this` be what that returns. */
	#constructSuper(
		parent: number,
		target: number,
		values: ReadonlyArray<number>,
		mode: SuperArguments["mode"],
		position: number,
	): number {
		const { invocation } = this;
		const receiver = emitSuperCall(
			this.#builder,
			parent,
			target,
			invocation.rawReceiver(position),
			values,
			mode,
			position,
		);
		invocation.bindReceiver(receiver, position);
		return receiver;
	}

	/** Gives the locals their values that have one before any code of the body runs. */
	#start(constant: number): void {
		const reader = this.#reader;
		const builder = this.#builder;
		const locals = this.#locals;
		const cells = this.#ownCells(this.#plan.variables);
		const parameters =
			this.#formals?.positions.length ?? reader.header(Header.parameters);
		/** Makes the context right before the first of the locals that have a cell in it. */
		const declare = (slot: number) => {
			if (cells[0]?.slot === slot && !locals.hasCell(slot)) locals.enter(cells);
		};
		const last = reader.header(Header.locals) - 1;
		if (last >= 0 && reader.localKind(last) === LocalKind.self) {
			if (this.#plan.visible.length > 0) locals.enter([{ slot: last, captured: 0 }]);
			locals.initialize(
				last,
				this.around === undefined &&
					this.#declaration.placement.functionName !== undefined
					? builder.emit(
							Op.FunctionValue,
							this.#origin,
							builder.callee({ kind: "local", family: this.family }),
						)
					: builder.emit(Op.Invocation, this.#origin, 1),
			);
		}
		if (this.#receiverSlot !== undefined) {
			declare(this.#receiverSlot);
			locals.initialize(
				this.#receiverSlot,
				emitReceiver(builder, "direct", this.#origin),
			);
			this.#controlFlow.terminalReturn = (value, position) =>
				emitDerivedReturn(
					builder,
					value,
					this.invocation.rawReceiver(position),
					position,
				);
		}
		if ((this.#flags & BodyFlag.boxesReceiver) !== 0) this.invocation.box(this.#origin);
		if (this.#moduleBody?.script !== undefined) {
			const { layout } = this.#moduleBody.script;
			if (layout !== undefined)
				this.#declaration.caller = new CallerEnvironment(builder, layout);
			this.#script = new ScriptBody(
				this.#nameUser,
				this.#moduleBody.script,
				this.#declaration.caller,
			);
			if (this.#script.completion !== undefined)
				this.#controlFlow.completion = this.#script.completion;
		}
		if (this.family === COMMONJS_WRAPPER && this.#declaration.placement.module?.entry)
			emitRuntime(builder, "setMainModule", NO_SOURCE, [
				builder.emit(Op.Param, NO_SOURCE, CommonJSParameter.module),
			]);
		if (
			(this.#flags & BodyFlag.evalParameterVariables) !== 0 ||
			(this.#flags & (BodyFlag.evalBodyVariables | BodyFlag.parameterDefaults)) ===
				BodyFlag.evalBodyVariables
		)
			this.#openEvalVariables(0);
		const loop = this.#startLoop(constant);
		const values = new Array<number>(parameters);
		const bindingEnds = this.#formals?.bindingEnds;
		const mapped = this.#isMapped
			? new Map(this.#plan.variables.map((cell) => [cell.slot, cell]))
			: undefined;
		for (let slot = 0; slot < parameters; slot++) {
			if (bindingEnds !== undefined) {
				for (
					let binding = bindingEnds[slot - 1] ?? 0;
					binding < bindingEnds[slot]!;
					binding++
				)
					declare(binding);
			} else if (mapped !== undefined)
				this.#declareMapped(this.#parameterSlot(slot), mapped);
			else declare(this.#parameterSlot(slot));
			const position =
				this.#origin + (this.#formals?.positions[slot] ?? reader.localPosition(slot));
			const rest =
				(this.#flags & BodyFlag.restParameter) !== 0 && slot === parameters - 1;
			values[slot] = emitParameterInput(
				builder,
				slot,
				rest,
				position,
				loop?.parameters[slot],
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
		if ((this.#flags & BodyFlag.arguments) === 0 || !this.#hasSloppyArguments)
			return false;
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
	#declareMapped(slot: number, cells: ReadonlyMap<number, Cell>): void {
		const locals = this.#locals;
		// One that no function uses counts as if code could get at it from the start.
		if (!locals.hasCell(slot)) locals.enter([cells.get(slot) ?? { slot, captured: 0 }]);
	}

	/** Makes the object of the arguments, once all of those are there and before any default. */
	#makeArguments(formals?: ReadonlyArray<number>): void {
		const reader = this.#reader;
		const builder = this.#builder;
		const locals = this.#locals;
		const position = this.#origin;
		const cells = this.#ownCells(this.#plan.variables);
		const inputs = beginArguments(
			builder,
			this.#hasSloppyArguments,
			position,
			this.family === COMMONJS_WRAPPER ? formals : undefined,
		);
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
		const entry = beginAsync(
			builder,
			protections,
			this.#moduleBody?.entry ?? this.#origin,
		);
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
			if (
				this.#moduleBody?.targets.has(slot) ||
				this.#moduleBody?.lexicalVariables?.has(slot)
			)
				continue;
			// A function in a block that is called `arguments` leaves that the object until it runs.
			const parameter =
				bodyScope === 0 ||
				reader.localKind(slot) === LocalKind.function ||
				functions?.has(slot)
					? undefined
					: this.#bodyParameter(slot);
			const value =
				parameter === undefined
					? builder.emit(Op.Undefined, NO_SOURCE)
					: locals.read(locals, parameter, NO_SOURCE);
			if (cells[0]?.slot === slot && !locals.hasCell(slot)) locals.enter(cells);
			locals.initialize(slot, value);
		}
	}

	/** Has the function that the local `slot` just got find it there. */
	#settle(slot: number): void {
		if (this.#tied !== slot) return;
		this.#locals.settle(slot);
		this.#tied = NONE;
	}

	#bodyParameter(slot: number): number | undefined {
		const reader = this.#reader;
		const formals = reader.header(Header.parameters);
		const parameter =
			formals === 0 ? undefined : this.#parameters.get(reader.localName(slot));
		if (parameter !== undefined) return parameter;
		if (
			(this.#flags & BodyFlag.arguments) !== 0 &&
			reader.bindingName(slot) === "arguments"
		)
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
		if (this.host !== undefined) return this.host.invocation;
		if (this.#invocation !== undefined) return this.#invocation;
		// Each has that of the function around it, and functions nest deeper than calls can.
		const missing: Array<FunctionLowering> = [];
		let known: Invocation | undefined;
		for (let { around } = this; around !== undefined && known === undefined;) {
			const owner: FunctionLowering = around.host ?? around;
			known = owner.#invocation;
			if (known === undefined) missing.push(owner);
			({ around } = owner);
		}
		for (const each of missing.reverse()) known = each.#invocationIn(known);
		return this.#invocationIn(known);
	}

	#invocationIn(around: Invocation | undefined): Invocation {
		const {
			placement: { script },
			caller,
		} = this.#declaration;
		return (this.#invocation = new Invocation({
			around,
			builder: this.#builder,
			locals: this.#locals,
			flags: this.#flags,
			member: this.#member,
			receiverSlot: this.#receiverSlot,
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
		const moduleConstant =
			around === undefined && this.#declaration.placement.functionName !== undefined
				? this.family
				: undefined;
		if (
			!this.#strict ||
			(!hasOwnName && constant === NONE && moduleConstant === undefined)
		)
			return undefined;
		if (
			(this.#flags &
				(BodyFlag.async |
					BodyFlag.generator |
					BodyFlag.restParameter |
					BodyFlag.containsDirectEval)) !==
			0
		)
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
				if (
					moduleConstant !== undefined &&
					reader.bindingName(operand) === moduleConstant
				)
					return (
						(answer.kind === "family" &&
							answer.immutable &&
							answer.family === moduleConstant) ||
						(answer.kind === "moduleCell" &&
							!answer.mutable &&
							answer.family === moduleConstant)
					);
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
		for (
			let slot = 0;
			slot < (inputs?.length ?? reader.header(Header.parameters));
			slot++
		) {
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
		return this.#parameters.get(reader.localName(slot)) ?? slot;
	}

	/** By name: the last parameter that is called so. */
	get #parameters(): ReadonlyMap<number, number> {
		if (this.#parametersByName !== undefined) return this.#parametersByName;
		const reader = this.#reader;
		const found = new Map<number, number>();
		const count = reader.header(Header.parameters);
		// The name of a class in a default is among them.
		for (let slot = 0; slot < count; slot++)
			if (reader.isOwnLocal(slot)) found.set(reader.localName(slot), slot);
		return (this.#parametersByName = found);
	}

	/**
	 * Goes on up to the end, or until a function has to be there. Returns that one, which `close`
	 * needs before this can go on again.
	 *
	 * The loop itself only has what most functions do. V8 drops the optimized code of a function when
	 * a part of it runs for the first time, so the rest is in methods, each with a kind of operations.
	 */
	run(): FunctionLowering | undefined {
		const reader = this.#reader;
		const builder = this.#builder;
		const origin = this.#origin;
		const stack = this.#stack;
		if (this.#isWaiting) {
			const next = this.#goOn(this.#received);
			if (next !== undefined) return next;
		}
		if (this.#stepping !== undefined) {
			const next = this.#nextOf(this.#stepping);
			if (next !== undefined) return next;
		}
		const resources =
			(reader.header(Header.flags) & BodyFlag.resources) === 0
				? undefined
				: (this.#resources ??= new Resources(
						builder,
						this.#controlFlow,
						reader,
						origin,
						this.#moduleBody,
					));
		const due = (this.#due ??= this.#dueOperations(resources));
		let height = this.#height;
		while (reader.next()) {
			if (due !== undefined && due[reader.pc] !== 0) {
				this.#height = height;
				const next = this.#comeBefore(resources);
				height = this.#height;
				if (next === false) continue;
				if (next !== true) return next;
			}
			const { op, operand } = reader;
			const position = origin + reader.position;
			switch (op) {
				case HirOp.SmallInt:
					stack[height++] = builder.number(operand, position);
					break;
				case HirOp.Number:
					stack[height++] = builder.number(reader.constant(operand), position);
					break;
				case HirOp.Boolean:
					stack[height++] = builder.emit(Op.Boolean, position, operand);
					break;
				case HirOp.Null:
					stack[height++] = builder.emit(Op.Null, position);
					break;
				case HirOp.This:
				case HirOp.DerivedThis:
					stack[height++] = this.invocation.receiver(position);
					break;
				case HirOp.PrivateKey: {
					const name = reader.name(operand);
					stack[height] = this.#held.holdPrivate(
						stack[height - 1] ?? 0,
						name,
						privateNameIn(this, name) ?? this.#declaration.caller!.privateName(name)!,
						isReceiver(reader) ? this.invocation.brand : undefined,
						position,
					);
					height++;
					break;
				}
				case HirOp.RepeatParameter:
					break;
				case HirOp.BeginParameters:
					break;
				case HirOp.ParameterInput:
					stack[height++] = this.#formalValues![operand]!;
					break;
				case HirOp.TemplateText:
				case HirOp.TemplateRaw:
				case HirOp.TemplateInvalid:
				case HirOp.TemplateExpression:
					break;
				case HirOp.Undefined:
					stack[height++] = builder.emit(Op.Undefined, position);
					break;
				case HirOp.Void:
					stack[height - 1] = builder.emit(Op.Undefined, position);
					break;
				case HirOp.DeleteValue:
					stack[height - 1] = builder.emit(Op.Boolean, position, 1);
					break;
				case HirOp.ReadBinding:
				case HirOp.PeekBinding:
				case HirOp.ProbeBinding:
				case HirOp.EscapedCalleeBinding:
				case HirOp.CalleeBinding:
					stack[height++] = this.#readName(op, operand, position);
					break;
				case HirOp.InitializeBinding:
					this.#initialize(operand, stack[--height]!, position);
					break;
				case HirOp.WriteBinding:
				case HirOp.SetBinding:
				case HirOp.UpdateBinding:
					height = this.#assignName(op, operand, position, height);
					break;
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
					const fastCall =
						receiver === undefined ? singleArgumentMethodCall(name) : undefined;
					if (fastCall) (this.#fastCalls ??= new Map()).set(value, fastCall);
					stack[height++] = value;
					break;
				}
				case HirOp.NamedTarget:
					builder.propertyName(reader.name(operand));
					break;
				case HirOp.GetElement: {
					const key = stack[--height]!;
					stack[height - 1] = HeldKeys.isHeld(key)
						? this.#held.read(key, position)
						: builder.emit(Op.GetElement, position, stack[height - 1], key);
					break;
				}
				case HirOp.ElementMethod: {
					const receiver = this.#methodReceivers?.get(reader.pc + 1);
					if (receiver !== undefined) builder.write(receiver, stack[height - 2]!);
					const key = stack[height - 1]!;
					stack[height - 1] = HeldKeys.isHeld(key)
						? this.#held.read(key, position)
						: builder.emit(Op.GetElement, position, stack[height - 2], key);
					break;
				}
				case HirOp.Call:
				case HirOp.CallMethod:
					if (this.#control?.skipsEntriesCall) break;
					height -= op === HirOp.CallMethod ? operand + 1 : operand;
					this.#lowerCall(op === HirOp.CallMethod, position, height, operand);
					break;
				case HirOp.Link:
					break;
				case HirOp.Function: {
					this.#height = height;
					const next = this.#lowerFunction(position);
					if (next !== undefined) return next;
					height = this.#height;
					break;
				}
				case HirOp.SpreadArgument:
				case HirOp.SpreadCallText:
				case HirOp.ArrayMethodText:
					break;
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
				case HirOp.RequireName:
					break;
				case HirOp.Return: {
					const value = stack[--height]!;
					if (this.#control?.protections?.length || !this.#loop?.tails.has(reader.pc - 1))
						ControlFlow.returnValue(
							this.#control,
							builder,
							value,
							position,
							this.#control?.generator === undefined || !isLeftOut(reader),
						);
					break;
				}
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
					height = this.#patternLowering.lower(height, position);
					break;
				case HirOp.String:
				case HirOp.TemplateString:
				case HirOp.RegExpPattern:
				case HirOp.RegExp:
				case HirOp.RuntimeRegExp:
				case HirOp.SharedRegExp:
				case HirOp.ReceiverRegExp:
				case HirOp.BigInt:
				case HirOp.Array:
				case HirOp.ArrayValue:
				case HirOp.ArraySpread:
				case HirOp.ArrayHoles:
				case HirOp.EndArrayValue:
				case HirOp.EndArray:
				case HirOp.Object:
				case HirOp.ObjectField:
				case HirOp.ObjectName:
				case HirOp.ObjectKey:
				case HirOp.EndObjectField:
				case HirOp.EndObject:
				case HirOp.Template:
				case HirOp.TaggedTemplate:
				case HirOp.TaggedMethod:
				case HirOp.EndTemplateExpression:
				case HirOp.EndTemplate:
				case HirOp.EndTaggedTemplate:
				case HirOp.EndTaggedMethod:
					height = this.#lowerLiteral(op, operand, position, height);
					break;
				case HirOp.EvalCallee:
				case HirOp.BindingTarget:
				case HirOp.DeleteBinding:
				case HirOp.SetNamed:
				case HirOp.UpdateNamed:
				case HirOp.PeekElement:
				case HirOp.SetElement:
				case HirOp.UpdateElement:
				case HirOp.AssignNamed:
				case HirOp.AssignElement:
				case HirOp.DeleteProperty:
				case HirOp.HasProperty:
				case HirOp.InstanceOf:
				case HirOp.PrefixUpdate:
				case HirOp.PostfixUpdate:
				case HirOp.ConstructorText:
				case HirOp.Construct:
				case HirOp.EvalCall:
				case HirOp.EvalSpreadCall:
				case HirOp.SpreadCall:
				case HirOp.SpreadMethod:
				case HirOp.SpreadConstruct:
				case HirOp.EndMethodChain:
				case HirOp.FastMethodName:
					height = this.#lowerReference(op, operand, position, height);
					break;
				case HirOp.Class:
				case HirOp.Extends:
				case HirOp.ClassBody:
				case HirOp.EndMemberKey:
				case HirOp.EndStaticField:
				case HirOp.EndStaticBlock:
				case HirOp.EndClass:
				case HirOp.FieldValue:
				case HirOp.SuperTarget:
				case HirOp.SuperCall:
				case HirOp.InheritedSuperCall:
				case HirOp.SuperKey:
				case HirOp.DeleteSuper:
				case HirOp.HasPrivate: {
					this.#height = height;
					const next = this.#lowerClass(op, operand, position);
					if (next !== undefined) return next;
					height = this.#height;
					break;
				}
				case HirOp.ImportLiteral:
				case HirOp.DynamicImport:
				case HirOp.SourceImport:
				case HirOp.DeferImport:
				case HirOp.JsonImport:
				case HirOp.ImportMeta:
				case HirOp.NewTarget:
				case HirOp.StartGenerator:
				case HirOp.EndParameters:
				case HirOp.With:
				case HirOp.EndWith:
				case HirOp.DeclareScript:
				case HirOp.Complete:
				case HirOp.CompleteEmpty:
				case HirOp.Throw:
				case HirOp.ForIn:
				case HirOp.ForOf:
				case HirOp.ForAwaitOf:
				case HirOp.LoopBody:
				case HirOp.CallAssignment:
				case HirOp.CallUpdate:
				case HirOp.LoopCallTarget:
				case HirOp.Using:
				case HirOp.AwaitUsing:
				case HirOp.EndDisposal:
					height = this.#lowerRare(op, operand, position, height);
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

	/** Reads a name, or leaves what a call of it needs to `#known`. */
	#readName(op: number, operand: number, position: number): number {
		const reader = this.#reader;
		const builder = this.#builder;
		const locals = this.#locals;
		const { fixedBuiltins, module, reject } = this.#declaration.placement;
		if (!this.#control?.protections?.length && this.#loop?.tails.has(reader.pc))
			return UNREAD;
		const target = this.#answerOf(operand);
		if (target === undefined) return locals.read(locals, operand, position);
		if (target.kind === "local") return this.#readOuter(target, position);
		if (target.kind === "dynamic" || target.kind === "caller")
			return this.#readDynamic(target, operand, position);
		const name = reader.bindingName(operand);
		const isFixedGlobal = target.kind === "global" && fixedBuiltins;
		let callee: number | GeneratedCall | null | undefined;
		if (op === HirOp.CalleeBinding || op === HirOp.EscapedCalleeBinding) {
			const generated = target.kind === "global" ? module?.generated : undefined;
			const count = this.#knownArgumentCount(isFixedGlobal || generated !== undefined);
			if (count >= 0)
				callee =
					(generated && generatedCall(generated, name, count)) ??
					preparePlainModuleCall(
						builder,
						target,
						name,
						position,
						count,
						fixedBuiltins,
						reject,
					);
		} else if (op === HirOp.ReadBinding && isFixedGlobal)
			callee = methodBuiltin(
				reader,
				(this.#consumers ??= new Consumers()),
				name,
				this.#spreadCalls?.atCall,
			);
		if (callee === undefined)
			return emitModuleNameRead(
				builder,
				target,
				name,
				position,
				op === HirOp.ProbeBinding ? GlobalRead.typeof : GlobalRead.strict,
				reject,
			);
		if (callee === null) {
			const value = builder.emit(Op.Undefined, position);
			seekConsumer(reader);
			return value;
		}
		(this.#known ??= []).push(callee);
		return UNREAD;
	}

	/** Gives a local or a cell of the module its first value. */
	#initialize(operand: number, value: number, position: number): void {
		const reader = this.#reader;
		const builder = this.#builder;
		const locals = this.#locals;
		const origin = this.#origin;
		const { reject } = this.#declaration.placement;
		const storeAt = this.#patterns?.storePosition(position) ?? position;
		const moduleCell = this.#moduleBody?.cells.get(operand);
		// A loop assigns its `var` in each round, like any code after the declaration.
		if (
			moduleCell !== undefined &&
			this.#control?.isInLoopHead &&
			reader.localKind(operand) === LocalKind.variable
		)
			emitModuleNameWrite(
				builder,
				this.#moduleBody!.targets.get(operand)!,
				reader.bindingName(operand),
				origin + loopNamePosition(reader, this.#moduleBody!.repeatedVariables),
				storeAt,
				value,
				this.#strict,
				reject,
			);
		else if (moduleCell !== undefined)
			emitModuleCellInitialize(builder, moduleCell, NO_SOURCE, value);
		// The `var`s of a static block in a default are among the parameters.
		else if (
			this.#formalValues !== undefined &&
			operand < reader.header(Header.parameters) &&
			reader.isOwnLocal(operand)
		)
			locals.initialize(operand, value);
		else if (
			(reader.localKind(operand) === LocalKind.variable &&
				!this.#moduleBody?.lexicalVariables?.has(operand)) ||
			reader.localKind(operand) === LocalKind.arguments
		)
			locals.assign(locals, operand, value, storeAt, this.#strict);
		else locals.initialize(operand, value);
		this.#settle(operand);
	}

	/** Assigns the last value to a name. Returns the height of the stack after that. */
	#assignName(op: number, operand: number, position: number, height: number): number {
		const reader = this.#reader;
		const builder = this.#builder;
		const locals = this.#locals;
		const origin = this.#origin;
		const stack = this.#stack;
		const { reject } = this.#declaration.placement;
		const value = stack[height - 1]!;
		const storeAt = this.#patterns?.storePosition(position) ?? position;
		const target = this.#answerOf(operand);
		if (target === undefined) {
			locals.assign(locals, operand, value, storeAt, this.#strict);
			this.#settle(operand);
		} else if (target.kind === "dynamic")
			this.#writeDynamic(target, operand, value, position, storeAt, stack[height - 2]!);
		else if (target.kind === "caller")
			this.#declaration.caller!.write(
				this.#nameUser,
				target.binding,
				value,
				origin + assignedNamePosition(reader),
				storeAt,
			);
		else if (target.kind === "local")
			locals.assign(target.locals, target.slot, value, storeAt, this.#strict);
		else {
			const name = reader.bindingName(operand);
			if (op === HirOp.SetBinding && stack[height - 2] !== UNCHECKED)
				emitExistenceCheck(builder, stack[height - 2]!, name, storeAt);
			emitModuleNameWrite(
				builder,
				target,
				name,
				origin + assignedNamePosition(reader),
				storeAt,
				value,
				this.#strict,
				reject,
			);
		}
		if (op !== HirOp.WriteBinding) height--;
		if (op === HirOp.SetBinding) stack[height - 1] = value;
		return height;
	}

	/** Calls what is below `count` arguments from `height` on, and leaves the result in its place. */
	#lowerCall(isMethod: boolean, position: number, height: number, count: number): void {
		const reader = this.#reader;
		const stack = this.#stack;
		if (!this.#control?.protections?.length && this.#loop?.tails.has(reader.pc)) {
			this.#callItself(position, height, count);
			return;
		}
		const callee = height - 1;
		const folded = this.#readArrayMethod(position, stack[height + 1]);
		stack[callee] = this.#requiring(
			folded ??
				(stack[callee] === UNREAD
					? this.#knownCall(isMethod, position, height, count)
					: this.#call(isMethod, position, height, count)),
			position,
		);
	}

	/** Returns the function at the current operation, unless something else makes it. */
	#lowerFunction(position: number): FunctionLowering | undefined {
		const reader = this.#reader;
		const builder = this.#builder;
		const locals = this.#locals;
		const origin = this.#origin;
		const { pc } = reader;
		const lifted = this.#moduleBody?.lifted.get(pc);
		if (lifted !== undefined) {
			this.#stack[this.#height++] = builder.emit(
				Op.FunctionValue,
				lifted.position,
				builder.callee({ kind: "local", family: lifted.family }),
			);
			return undefined;
		}
		reader.next();
		// The plan says when that of a declaration is made, if it ever is.
		if (reader.op === HirOp.DeclareFunction) {
			const variable = this.#plan.hoisted.get(pc);
			if (variable !== undefined && this.#script?.isShared) {
				const local = reader.operand;
				this.#script.shareBlockFunction(
					reader.bindingName(local),
					origin + reader.localPosition(local),
					position,
					() => locals.read(locals, local, position),
				);
			} else if (variable !== undefined) {
				const value = locals.read(locals, reader.operand, position);
				locals.assign(locals, variable, value, position, this.#strict);
			}
			return undefined;
		}
		const isResource = skipResource(reader);
		// A `var` can store to the parameter of a `catch`, which finds it like its own.
		const isTied =
			reader.op === HirOp.InitializeBinding ||
			(reader.op === HirOp.WriteBinding &&
				reader.operand >= 0 &&
				reader.localKind(reader.operand) === LocalKind.let &&
				locals.isSet(reader.operand));
		const tied =
			isTied && !this.#moduleBody?.targets.has(reader.operand) ? reader.operand : NONE;
		if (tied !== NONE && locals.tie(tied)) this.#tied = tied;
		const isDefault = reader.op === HirOp.EndDefault;
		if (isDefault) reader.next();
		const name = assignsFunction(reader.op)
			? reader.bindingName(reader.operand)
			: isDefault && this.#isOfParameter(pc)
				? ""
				: this.#fieldName(reader.op)?.name;
		const constant =
			tied !== NONE && !isResource && reader.localKind(tied) === LocalKind.const
				? tied
				: NONE;
		reader.seek(pc);
		return this.#make(pc, name, constant);
	}

	/** Lowers a part of a literal. Returns the height of the stack after that. */
	#lowerLiteral(op: number, operand: number, position: number, height: number): number {
		const reader = this.#reader;
		const builder = this.#builder;
		const origin = this.#origin;
		const stack = this.#stack;
		const { fixedBuiltins } = this.#declaration.placement;
		switch (op) {
			case HirOp.String:
				stack[height++] = emitString(
					builder,
					this.#declaration.placement.module?.requestLiterals?.get(position) ??
						reader.name(operand),
					position,
				);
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
				const share =
					op === HirOp.SharedRegExp ||
					op === HirOp.ReceiverRegExp ||
					this.#spreadCalls?.sharedArguments.has(reader.pc);
				stack[height - 1] =
					fixedBuiltins && share
						? emitRuntime(builder, "regexpShared", position, [
								pattern,
								flags,
								op === HirOp.SharedRegExp ? pattern : stack[height - 3]!,
							])
						: emitRuntime(builder, "regexpLiteral", position, [pattern, flags]);
				break;
			}
			case HirOp.BigInt:
				stack[height++] = emitRuntime(builder, "bigintLiteral", position, [
					builder.emit(Op.String, position, builder.propertyName(reader.name(operand))),
				]);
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
				const array = this.#arrays!.at(-1) as ArrayLiteral;
				array.holes(operand);
				array.advance(reader);
				break;
			}
			case HirOp.EndArrayValue: {
				const array = this.#arrays!.at(-1)!;
				const value = stack[--height]!;
				if (array instanceof SuperArguments && array.spreadsItem)
					this.#nameIterated(array.iteratedAt(position), this.#textOf(0));
				if (array.spreadsItem) array.spreadItem(value, position, this.#textOf(0));
				else array.value(value);
				array.advance(reader);
				break;
			}
			case HirOp.EndArray: {
				const array = this.#arrays!.pop()!;
				if (array instanceof SuperArguments) {
					array.finish();
					break;
				}
				const call = this.#spreadCalls?.readArrays.get(reader.pc);
				if (call === undefined) stack[height - 1] = array.finish();
				else {
					(this.#readArrays ??= new Map()).set(call, array.values);
					stack[height - 1] = UNREAD;
				}
				break;
			}
			case HirOp.Object: {
				const object = new ObjectLiteral(
					builder,
					reader,
					position,
					this.#written.functions,
				);
				if (object.needsHome) object.enableHome(this.#classNames);
				(this.#objects ??= []).push(object);
				stack[height++] = 0;
				break;
			}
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
				(this.#templates ??= []).push(
					new TemplateLiteral(builder, reader, position, origin),
				);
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
					throw new Rejection(
						"unsupported",
						"The tagged template has no rebound site cell",
						quasi,
						quasi + 1,
					);
				const template = emitTemplateSite(builder, reader, cell, position, origin);
				(this.#templates ??= []).push({ start: quasi, values: [template] });
				stack[height++] = 0;
				break;
			}
			case HirOp.EndTemplateExpression: {
				const template = this.#templates!.at(-1)!;
				const value = stack[--height]!;
				if (template instanceof TemplateLiteral)
					template.substitution(value, reader, position, origin);
				else template.values.push(value);
				break;
			}
			case HirOp.EndTemplate:
				stack[height - 1] = (this.#templates!.pop() as TemplateLiteral).finish();
				break;
			case HirOp.EndTaggedTemplate:
			case HirOp.EndTaggedMethod: {
				const { start, values: args } = this.#templates!.pop() as TaggedArguments;
				const text = this.#calleeText(1);
				// A call in the tag can have the same position, which has one name. V8 has every tag
				// where its template starts.
				const known = this.#declaration.called;
				const calledAt =
					known?.has(position) === true && known.get(position) !== text
						? start
						: position;
				this.#nameCalled(calledAt, text);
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
					calledAt,
					callee,
					builder.operandList(args),
					args.length,
				);
				break;
			}
		}
		return height;
	}

	/** Lowers a part of a class, up to the next function that has to be there for it. */
	#lowerClass(
		op: number,
		operand: number,
		position: number,
	): FunctionLowering | undefined {
		const reader = this.#reader;
		const builder = this.#builder;
		const stack = this.#stack;
		const { fixedBuiltins } = this.#declaration.placement;
		let height = this.#height;
		switch (op) {
			case HirOp.Class: {
				const open = new OpenClass(
					this.#classOwner,
					this.#inferredAfter(reader.pc + operand),
					this.#strict,
				);
				(this.#classes ??= []).push(open);
				this.#strict = true;
				stack[height++] = 0;
				break;
			}
			case HirOp.Extends:
				this.#classes!.at(-1)!.parent = stack[--height]!;
				break;
			case HirOp.ClassBody:
			case HirOp.EndMemberKey:
			case HirOp.EndStaticField:
			case HirOp.EndStaticBlock: {
				let value = 0;
				if (op === HirOp.ClassBody)
					(this.#tasks ??= []).push(this.#classes!.at(-1)!.define());
				else if (op !== HirOp.EndStaticBlock) value = stack[--height]!;
				// A class or function that has to be there first comes back to this height.
				this.#height = height;
				const next = this.#goOn(value);
				if (next !== undefined) return next;
				break;
			}
			case HirOp.EndClass: {
				this.#tasks!.pop();
				const { value, isInStrict } = this.#classes!.pop()!;
				this.#strict = isInStrict;
				stack[height - 1] = value;
				break;
			}
			case HirOp.FieldValue: {
				const host = this.host!;
				host.#received = stack[--height]!;
				host.#receivedKind = anonymousValue(reader, (index) => this.#isAnonymous(index));
				break;
			}
			case HirOp.SuperTarget: {
				const inherited = this.#inheritedSuper(position);
				const { parent, target } = inherited ?? this.#superTarget(position);
				stack[height++] = parent;
				stack[height++] = target;
				reader.next();
				const args = new SuperArguments(
					builder,
					reader,
					position,
					fixedBuiltins,
					inherited !== undefined,
				);
				(this.#superArguments ??= []).push(args);
				(this.#arrays ??= []).push(args);
				stack[height++] = 0;
				args.advance(reader);
				break;
			}
			case HirOp.SuperCall: {
				height -= 2;
				const { values, mode } = this.#superArguments!.pop()!;
				const receiver = this.#constructSuper(
					stack[height - 1]!,
					stack[height]!,
					values,
					mode,
					position,
				);
				stack[height - 1] = receiver;
				(this.#tasks ??= []).push(this.#finishSuper(receiver, position));
				this.#height = height;
				const next = this.#goOn(0);
				if (next !== undefined) return next;
				break;
			}
			case HirOp.InheritedSuperCall: {
				height -= 2;
				const {
					values: [args],
				} = this.#superArguments!.pop()!;
				stack[height - 1] = builder.emit(
					Op.CallValue,
					position,
					stack[height],
					builder.operandList([stack[height - 1]!, args!]),
					2,
				);
				break;
			}
			case HirOp.SuperKey: {
				const home = this.#superHome(position);
				stack[height - 1] = this.#held.holdSuper(
					stack[height - 2]!,
					stack[height - 1]!,
					home,
					position,
				);
				break;
			}
			case HirOp.DeleteSuper:
				stack[height - 1] = emitRuntime(builder, "deleteSuper", position, []);
				break;
			case HirOp.HasPrivate: {
				height--;
				const { key, position: at } = this.#held.test(stack[height - 1]!);
				stack[height - 1] = emitPrivateHas(builder, stack[height]!, key, at);
				break;
			}
		}
		this.#height = height;
		return undefined;
	}

	/**
	 * Lowers a use of a reference other than a plain read or call. Returns the height of the stack
	 * after that.
	 */
	#lowerReference(op: number, operand: number, position: number, height: number): number {
		const reader = this.#reader;
		const builder = this.#builder;
		const origin = this.#origin;
		const answers = this.#answers;
		const stack = this.#stack;
		const { script } = this.#declaration.placement;
		switch (op) {
			case HirOp.EvalCallee: {
				const target = this.#answerOf(operand);
				const callee =
					target?.kind === "dynamic"
						? this.#readDynamic(target, operand, position)
						: this.#readStatic(target, operand, position);
				(this.#evalTests ??= []).push(testEvalIntrinsic(builder, callee, position));
				stack[height++] = callee;
				break;
			}
			case HirOp.BindingTarget: {
				const target = this.#answerOf(operand);
				if (target?.kind === "dynamic") {
					stack[height++] = this.#targetDynamic(target, operand, position);
					break;
				}
				let exists = UNCHECKED;
				if (operand < 0 && this.#strict) {
					const name = reader.bindingName(operand);
					if (
						answers[~operand]!.kind === "global" &&
						!isImmutableGlobal(name) &&
						canCreateGlobal(reader, answers, false, this.#moduleBody?.targets)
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
			case HirOp.SetNamed:
			case HirOp.UpdateNamed: {
				const value = stack[--height]!;
				const result = op === HirOp.SetNamed ? value : stack[--height]!;
				builder.emit(
					this.#strict ? Op.SetNamed : Op.SetNamedSloppy,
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
				if (HeldKeys.isHeld(key)) {
					key = this.#held.convert(key, position);
					stack[height - 1] = key;
					stack[height++] = this.#held.read(key, position);
					break;
				}
				// The key is converted once for the read and the write. A number needs none.
				if (builder.operation(key) !== Op.Number)
					key = builder.emit(Op.PropertyKey, position, object, key);
				stack[height - 1] = key;
				stack[height++] = builder.emit(Op.GetElement, position, object, key);
				break;
			}
			case HirOp.SetElement:
			case HirOp.UpdateElement: {
				const value = stack[--height]!;
				const result = op === HirOp.SetElement ? value : stack[--height]!;
				height--;
				this.#setElement(
					stack[height - 1]!,
					stack[height]!,
					value,
					this.#patterns?.storePosition(position) ?? position,
				);
				stack[height - 1] = result;
				break;
			}
			case HirOp.AssignNamed: {
				const value = stack[--height]!;
				builder.emit(
					this.#strict ? Op.SetNamed : Op.SetNamedSloppy,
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
				this.#setElement(stack[height - 2]!, stack[height - 1]!, value, position);
				stack[height - 1] = value;
				break;
			}
			case HirOp.DeleteProperty:
				height--;
				stack[height - 1] = emitRuntime(builder, "deleteProperty", position, [
					stack[height - 1]!,
					stack[height]!,
					builder.emit(Op.Boolean, position, this.#strict ? 1 : 0),
				]);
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
			case HirOp.EvalCall:
				height -= operand;
				stack[height - 1] = this.#evalCall(position, height, operand);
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
				const text = this.#calleeText(operand);
				const callee = stack[--height]!;
				const receiver = args.plan.method
					? stack[--height]!
					: args.plan.construct
						? undefined
						: this.#dynamic?.receiver(callee);
				stack[height++] = this.#requiring(
					this.#readArrayMethod(position, args.values[0]) ??
						this.#finishSpread(args, callee, receiver, text, position),
					position,
				);
				break;
			}
			case HirOp.EndMethodChain: {
				const receiver = this.#methodReceivers!.get(reader.pc)!;
				height = this.#controlFlow.lower(height, receiver);
				break;
			}
			case HirOp.FastMethodName:
				if (operand !== 0 && this.#fastCalls?.has(stack[height - 1]!))
					this.#nameCalled(position, this.#textOf(0));
				break;
		}
		return height;
	}

	/** Lowers what few functions have. Returns the height of the stack after that. */
	#lowerRare(op: number, operand: number, position: number, height: number): number {
		const reader = this.#reader;
		const builder = this.#builder;
		const stack = this.#stack;
		const { fixedBuiltins } = this.#declaration.placement;
		switch (op) {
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
				stack[height - 1] = emitComputedImport(
					builder,
					placement,
					op,
					stack[height - 1]!,
					options,
					position,
				);
				break;
			}
			case HirOp.ImportMeta: {
				const placement = this.#declaration.placement.module;
				if (placement?.meta === undefined)
					throw new Error("Missing import.meta module cell");
				stack[height++] = emitImportMeta(
					builder,
					placement.meta,
					placement.entry,
					position,
				);
				break;
			}
			case HirOp.NewTarget:
				stack[height++] =
					operand === 1
						? builder.emit(Op.Undefined, position)
						: this.invocation.newTarget(position);
				break;
			case HirOp.StartGenerator: {
				const control = this.#controlFlow;
				control.generator = (this.#flags & BodyFlag.async) !== 0 ? "async" : "sync";
				emitGeneratorStart(builder, control.protections, position);
				this.#openEvalBodyVariables(reader.position);
				this.#hoist(
					(this.#flags & BodyFlag.parameterDefaults) === 0 ? 0 : reader.position,
				);
				break;
			}
			case HirOp.EndParameters:
				this.#formalValues = undefined;
				if ((this.#flags & BodyFlag.generator) === 0) {
					this.#openEvalBodyVariables(reader.position);
					this.#hoist(
						(this.#flags & BodyFlag.parameterDefaults) === 0 ? 0 : reader.position,
					);
				}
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
			case HirOp.Throw:
				emitThrow(builder, this.#control?.protections, stack[--height]!, position);
				break;
			case HirOp.ForIn:
			case HirOp.ForOf:
			case HirOp.ForAwaitOf:
				this.#controlFlow.openIteration(
					fixedBuiltins,
					(target) => this.#answerOf(target)?.kind === "global",
				);
				break;
			case HirOp.LoopBody:
				if (this.#controlFlow.namesIteration)
					this.#nameIterated(position, this.#textOf(0));
				this.#controlFlow.enterIteration(stack[--height]!);
				break;
			case HirOp.CallAssignment:
			case HirOp.CallUpdate: {
				const message =
					op === HirOp.CallAssignment
						? "Invalid left-hand side in assignment"
						: `Invalid left-hand side expression in ${operand & 2 ? "prefix" : "postfix"} operation`;
				emitRuntime(builder, "referenceError", position, [
					emitString(builder, message, position),
				]);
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
				this.#resources!.register(
					op === HirOp.Using ? "using" : "await using",
					stack[height - 1]!,
					position,
				);
				break;
			case HirOp.EndDisposal:
				this.#resources!.finish();
				break;
		}
		return height;
	}

	get #patternLowering(): PatternLowering {
		return (this.#patterns ??= new PatternLowering(
			this.#builder,
			this.#reader,
			this.#stack,
			{
				origin: this.#origin,
				locals: this.#locals,
				flow: this.#controlFlow,
				fixedBuiltins: this.#declaration.placement.fixedBuiltins,
				answers: this.#answers,
				functions: this.#written.functions,
				isDynamic: (operand) => this.#answerOf(operand)?.kind === "dynamic",
				nameIterated: (at, text) => this.#nameIterated(at, text),
			},
		));
	}

	/**
	 * Marks the operations that something comes before which the operation itself doesn't say. Most
	 * functions have none, and one that has some looks only there.
	 */
	#dueOperations(resources: Resources | undefined): Uint8Array | undefined {
		const steps = this.#steps;
		const module = this.#moduleBody;
		const embeds = this.#declaration.placement.module?.embeds?.reads.get(
			this.#written.body,
		);
		if (
			steps === undefined &&
			this.#spreadCalls === undefined &&
			resources === undefined &&
			module === undefined &&
			embeds === undefined
		)
			return undefined;
		const due = new Uint8Array(this.#reader.header(Header.operations));
		// An open call compares each operation to where its next argument starts or ends.
		if (this.#spreadCalls !== undefined) return due.fill(1);
		for (const at of [steps, module?.skip, module?.enums, embeds, resources?.starts])
			if (at !== undefined) for (const pc of at.keys()) due[pc] = 1;
		return due;
	}

	/**
	 * Does what comes before the current operation. Returns the next function that has to be there
	 * for it, or else whether the operation still has its turn.
	 */
	#comeBefore(resources: Resources | undefined): FunctionLowering | boolean {
		const reader = this.#reader;
		const builder = this.#builder;
		const locals = this.#locals;
		const origin = this.#origin;
		const stack = this.#stack;
		const { reject } = this.#declaration.placement;
		const skip = this.#moduleBody?.skip.get(reader.pc);
		if (skip !== undefined) {
			reader.seek(skip - 1);
			return false;
		}
		const foldedEnum = this.#moduleBody?.enums?.get(reader.pc);
		if (foldedEnum !== undefined) {
			resources?.enter(reader.pc);
			const value = emitModuleEnum(builder, foldedEnum, this.#declaration.names);
			if (foldedEnum.following === undefined) {
				stack[this.#height++] = value;
				reader.seek(foldedEnum.to - 1);
			} else {
				const slot = foldedEnum.declaration.slot;
				const cell = this.#moduleBody?.cells.get(slot);
				if (cell === undefined)
					locals.assign(locals, slot, value, foldedEnum.position, this.#strict);
				else emitModuleCellInitialize(builder, cell, NO_SOURCE, value);
				reader.seek(foldedEnum.following.to - 1);
			}
			return false;
		}
		if (this.#spreadCalls !== undefined && !this.#passArgument(this.#spreadCalls))
			return false;
		const due = this.#steps?.get(reader.pc);
		if (due !== undefined) {
			const next = this.#step(due, resources);
			if (next !== undefined) {
				// The operation has its turn after its last step.
				reader.seek(reader.pc - 1);
				return next;
			}
		}
		// A block opens before the call that is its first statement does.
		resources?.enter(reader.pc);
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
		const embeds = this.#declaration.placement.module?.embeds;
		const embed = embeds?.reads.get(this.#written.body)?.get(reader.pc);
		if (embed !== undefined && embeds !== undefined) {
			const name = embed.request.local;
			stack[this.#height++] = emitModuleNameRead(
				builder,
				embeds.target(name),
				name,
				embed.request.origin.start,
				GlobalRead.strict,
				reject,
			);
			reader.seek(embed.end - 1);
			return false;
		}
		return true;
	}

	/**
	 * Takes the argument of a spread call that ends before the current operation, and starts the
	 * one that begins with it. Returns whether the operation still has its turn.
	 */
	#passArgument(calls: SpreadCalls): boolean {
		const reader = this.#reader;
		const stack = this.#stack;
		const origin = this.#origin;
		let args = this.#spreadArguments?.at(-1);
		if (args?.after === reader.pc) {
			const spread = args.spreadAt;
			if (spread !== undefined)
				this.#nameIterated(
					origin +
						(!args.plan.directEval &&
						args.plan.firstSpread === args.plan.arguments.length - 1
							? args.plan.position
							: spread),
					this.#textOf(0),
				);
			args.accept(stack[--this.#height]!, origin);
			if (args.first !== reader.pc) {
				reader.seek(args.first - 1);
				return false;
			}
		}
		const written = calls.beforeArguments.get(reader.pc);
		if (written && written.pc !== args?.plan.pc) {
			const height = this.#height;
			const plan =
				written.method || written.construct || written.directEval
					? written
					: (this.#dynamic?.spread(reader, stack[height - 1]!, written) ?? written);
			if (
				plan.method &&
				plan.firstSpread === -1 &&
				plan.arguments.length === 1 &&
				this.#fastCalls?.has(stack[height - 1]!)
			)
				this.#nameCalled(origin + plan.position, this.#textOf(0));
			args = new SpreadArguments(
				this.#builder,
				plan,
				origin,
				plan.method
					? stack[height - 2]
					: plan.construct || plan.directEval
						? undefined
						: this.#dynamic?.receiver(stack[height - 1]!),
				plan.construct ? this.#textOf(0) : undefined,
			);
			(this.#spreadArguments ??= []).push(args);
			if (args.first !== reader.pc) {
				reader.seek(args.first - 1);
				return false;
			}
		}
		if (args?.first === reader.pc) args.beginArgument();
		const skipped = calls.skippedArguments.get(reader.pc);
		if (skipped === undefined) return true;
		stack[this.#height++] = 0;
		reader.seek(skipped - 1);
		return false;
	}

	#setElement(object: number, key: number, value: number, position: number): void {
		if (HeldKeys.isHeld(key)) this.#held.write(key, value, this.#strict, position);
		else
			this.#builder.emit(
				this.#strict ? Op.SetElement : Op.SetElementSloppy,
				position,
				object,
				key,
				value,
			);
	}

	/**
	 * Goes on with the innermost thing that waits, given the `value` that it waits for. Returns the
	 * next function that it needs. Without one, the operations go on from where the reader is.
	 */
	#goOn(value: number): FunctionLowering | undefined {
		const tasks = this.#tasks!;
		const { done, value: wait } = tasks.at(-1)!.next(value);
		this.#isWaiting = false;
		if (done) tasks.pop();
		else if (typeof wait === "number") this.#reader.seek(wait - 1);
		else if (wait !== undefined) {
			this.#isWaiting = true;
			return wait;
		}
		return undefined;
	}

	get classes(): ReadonlyArray<OpenClass<FunctionLowering>> {
		return this.#classes ?? NO_CLASSES;
	}

	get privatesAround(): PrivateScope | undefined {
		return this.#value?.scope ?? this.around;
	}

	get madeAt(): number | undefined {
		return this.#parentPc;
	}

	show(layout: EvalLayout, at: number, isCurrent: boolean): void {
		layout.frame(
			{
				reader: this.#reader,
				scopes: this.#plan.visible,
				records: this.#dynamic?.records,
				locals: this.#locals,
				projected: this.#moduleBody?.targets,
				separateParameterVariables: (this.#flags & BodyFlag.parameterDefaults) !== 0,
				classes: this.classes,
			},
			at,
			isCurrent,
		);
	}

	/** The object that `super` starts from, which the code of an `eval` can have from its caller. */
	#superHome(position: number): number {
		const { invocation } = this;
		return invocation.isOwned
			? invocation.superHome(position)
			: this.#ofCaller(this.#declaration.caller!.layout.superHome!, position);
	}

	/** What a `super()` in the code of an `eval` calls: the constructor and what goes on after it. */
	#inheritedSuper(
		position: number,
	): { readonly parent: number; readonly target: number } | undefined {
		if (this.invocation.isOwned) return undefined;
		const { constructor, invoke } = this.#declaration.caller!.layout.superCall!;
		const parent = emitSuperBase(
			this.#builder,
			this.#ofCaller(constructor, position),
			position,
		);
		return { parent, target: this.#ofCaller(invoke, position) };
	}

	#ofCaller(index: number, position: number): number {
		return this.#declaration.caller!.at(this.#nameUser, index, position);
	}

	/** What the classes in it say of its positions, in the order in which it gets to them. */
	get initializers(): LoweredFamily["initializers"] {
		return this.#names?.initializers ?? NO_INITIALIZERS;
	}

	get #classNames(): ClassNames {
		const owner = this.host ?? this;
		return (owner.#names ??= new ClassNames());
	}

	get #held(): HeldKeys {
		return (this.#heldKeys ??= new HeldKeys(this.#builder, this.#locals, (at, name) => {
			this.#nameValue(
				(this.#declaration.privates ??= new Map<number, string | undefined>()),
				at,
				name,
			);
		}));
	}

	/** What a class in this function needs of it. */
	get #classOwner(): ClassCode<FunctionLowering> {
		return (this.#classCode ??= {
			builder: this.#builder,
			reader: this.#reader,
			locals: this.#locals,
			origin: this.#origin,
			invocation: this.invocation,
			names: this.#classNames,
			member: (pc, label, name, member) =>
				new FunctionLowering(this.#declaration, this.#writtenAt(pc), {
					...this.#codeAt(pc),
					family: this.#familyCalled(label),
					name,
					method: member.constructorKind === undefined,
					around: this,
					parentPc: pc,
					member,
				}),
			field: (pc) => ({
				written: this.#writtenAt(pc),
				...this.#codeAt(pc),
				scope: this,
				pc,
			}),
			isAnonymous: (written) => this.#isAnonymous(written),
			enterBlock: (start) => this.#enterStaticBlock(start),
		});
	}

	/** What the fields of an object need of the code that gives it those. */
	get #instance(): InstanceCode<FunctionLowering> {
		if (this.#instanceCode !== undefined) return this.#instanceCode;
		const value = ({ value, name, key }: ClassField, read: number) => {
			const { written, origin, answers, scope, pc } = value as FieldCode;
			return new FunctionLowering(this.#declaration, written, {
				family: this.family,
				origin,
				answers,
				...(this.around === undefined ? {} : { around: this.around }),
				parentPc: pc,
				value: {
					host: this,
					scope,
					inferred: {
						name,
						key: name === undefined && key !== undefined ? read : undefined,
					},
				},
			});
		};
		const kind = () => this.#receivedKind;
		return (this.#instanceCode = {
			builder: this.#builder,
			locals: this.#locals,
			names: this.#classNames,
			value,
			get anonymous() {
				return kind();
			},
		});
	}

	/** The name of the field whose value ends with the operation `op`, if that is one. */
	#fieldName(op: number): InferredName | undefined {
		if (op === HirOp.FieldValue) return this.#value!.inferred;
		return op === HirOp.EndStaticField ? this.#classes!.at(-1)!.field : undefined;
	}

	/** What a class without a name is called by the operation after its end at `end`. */
	#inferredAfter(end: number): InferredName {
		const reader = this.#reader;
		const at = reader.pc;
		reader.seek(end + 1);
		skipResource(reader);
		if (reader.op === HirOp.EndDefault) reader.next();
		const { op, operand } = reader;
		let name: string | undefined;
		let key: number | undefined;
		if (assignsFunction(op)) {
			name = reader.bindingName(operand);
			if (name === DEFAULT_LOCAL) name = "default";
		} else if (op === HirOp.EndObjectField) {
			const object = this.#objects!.at(-1)!;
			name = object.functionName(operand, false);
			key = object.computedKey;
		} else ({ name, key } = this.#fieldName(op) ?? { name, key });
		reader.seek(at);
		return { name, key };
	}

	#isAnonymous(index: number): boolean {
		const child = new BodyReader(
			this.#written.functions[index]!.body,
			this.#declaration.names,
		);
		return child.name(child.header(Header.name)) === "";
	}

	/** Gives the `var`s of the static block that starts at `start` their first value. */
	#enterStaticBlock(start: number): void {
		const reader = this.#reader;
		const builder = this.#builder;
		const locals = this.#locals;
		const cells = this.#plan.innerVariables.get(start) ?? NO_CELLS;
		const variables = (this.#blockVariables ??= innerVariables(reader));
		for (const slot of inDeclarationOrder(reader, variables.get(start) ?? [])) {
			if (cells[0]?.slot === slot) locals.enter(cells);
			locals.initialize(slot, builder.emit(Op.Undefined, this.#origin + start));
		}
	}

	/** Ends the function, after its last operation, and returns its family. */
	finish(): FamilyIr {
		const builder = this.#builder;
		const publication = this.#moduleBody?.publication;
		if (publication !== undefined && !builder.terminated)
			emitSourceBuiltinPublication(builder, publication.id, () =>
				publication.local === undefined
					? emitModuleNameRead(
							builder,
							publication.target,
							publication.name,
							NO_SOURCE,
							GlobalRead.strict,
							this.#declaration.placement.reject,
						)
					: this.#locals.read(this.#locals, publication.local, NO_SOURCE),
			);
		if (this.#async !== undefined)
			finishAsync(builder, this.#control!.protections!, this.#async);
		this.#script?.finish();
		if (this.#receiverSlot !== undefined && !builder.terminated)
			emitDerivedReturn(
				builder,
				undefined,
				this.invocation.rawReceiver(NO_SOURCE),
				NO_SOURCE,
			);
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
		if (this.#isWaiting) {
			this.#received = value;
			return;
		}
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
	#step(
		due: ReadonlyArray<PlanStep>,
		resources: Resources | undefined,
	): FunctionLowering | undefined {
		while (this.#stepsDone < due.length) {
			const step = due[this.#stepsDone++]!;
			// What a scope disposes of comes after its cells and what is there from its start, and
			// before the functions of its first statement.
			const start =
				resources === undefined
					? 0
					: this.#reader.localScope(
							step.cells[0]?.slot ?? this.#declaredBy(step.functions[0]!),
						);
			resources?.enter(this.#reader.pc, start - 1);
			const cells = this.#ownCells(step.cells);
			if (cells.length > 0) this.#locals.enter(cells);
			if (step.functions.length > 0 && !step.isStart)
				resources?.enter(this.#reader.pc, start);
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
		return operand < 0
			? this.#answers[~operand]!
			: this.#moduleBody?.targets.get(operand);
	}

	/** The same with the objects of a `with` ahead of it that can have the name. */
	#answerOf(operand: number): OuterAnswer | undefined {
		const target = this.#bindingTarget(operand);
		if (this.#dynamic === undefined) return target;
		// A named function expression's own name is outside its variable environment.
		const outside = operand < 0 || this.#reader.localKind(operand) === LocalKind.self;
		return this.#dynamic.answer(
			target,
			outside ? NONE : this.#reader.localScope(operand),
		);
	}

	get #nameUser(): NameUser {
		if (this.#user !== undefined) return this.#user;
		const isStrict = () => this.#strict;
		return (this.#user = {
			builder: this.#builder,
			locals: this.#locals,
			// A class is strict in the middle of code that isn't.
			get strict() {
				return isStrict();
			},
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
				: {
						spread: true,
						packed,
						calleeText: () => emitString(builder, this.#textOf(count), position),
					},
			position,
			() => this.#evalScope(position),
			() => this.#call(false, position, height, count),
		);
	}

	#evalScope(position: number): readonly [number, number] {
		const layout = new EvalLayout(this.#nameUser, position);
		const { caller, placement } = this.#declaration;
		if (
			!placement.script &&
			placement.module !== undefined &&
			placement.evalModuleScope === undefined
		)
			throw new Rejection(
				"unsupported",
				"Direct eval requires the module's live scope",
				position,
				position + 1,
			);
		this.show(layout, this.#reader.pc, true);
		let at = this.madeAt ?? 0;
		for (let scope = this.privatesAround; scope; scope = scope.privatesAround) {
			scope.show(layout, at, false);
			at = scope.madeAt ?? 0;
		}
		return layout.finish(
			placement.moduleBody?.script?.isEval
				? "dynamic"
				: layout.hasWith
					? "with"
					: this.#moduleBody === undefined
						? "function"
						: placement.script
							? "script"
							: "module",
			placement.script ? undefined : placement.evalModuleScope,
			caller,
			this.#moduleBody !== undefined,
			{
				invocation: this.invocation,
				isInitializer: FunctionLowering.#runsForClass(this),
				superInvoker: () => this.#superInvoker(position),
			},
		);
	}

	/** Whether `code` runs as the value of a field or as a static element. */
	static #runsForClass(code: FunctionLowering): boolean {
		for (let at: FunctionLowering | undefined = code; at; at = at.around) {
			if (at.host !== undefined || at.invocation.isStatic) return true;
			if ((at.#flags & BodyFlag.arrow) === 0) return false;
		}
		return false;
	}

	/**
	 * The function that the code of an `eval` calls for a `super()` in it, as only code of the
	 * constructor can give an object its fields.
	 */
	#superInvoker(position: number): number {
		const invoker = this.#partOf("super", 2, position);
		lowerAll(invoker, this.#declaration.families, false);
		return this.#locals.close(invoker.#locals, position);
	}

	/** A function without code in the source, which does a part of what a constructor does. */
	#partOf(
		part: "super" | "fields",
		parameters: number,
		position: number,
	): FunctionLowering {
		const { names } = this.#declaration;
		const writer = newWriter(names);
		beginBody(writer, names.intern(""), position);
		const body = sealBody(writer, {
			flags: BodyFlag.arrow | BodyFlag.strict,
			parameters,
			entry: position,
			end: position,
			functions: 0,
		});
		return new FunctionLowering(
			this.#declaration,
			{ body, functions: [] },
			{
				family: this.#familyCalled(
					part === "super" ? `<eval super ${(this.host ?? this).#made}>` : "<fields>",
				),
				origin: position,
				answers: [],
				around: this,
				part,
			},
		);
	}

	/** Reads a local of a function around this one. A constructor knows its own class without that. */
	#readOuter(target: OuterLocal, position: number): number {
		return target === this.#ownClass
			? this.invocation.callee(position)
			: this.#locals.read(target.locals, target.slot, position);
	}

	/** Reads the name of the current operation, wherever it is without a look at the objects. */
	#readStatic(target: DynamicName["target"], operand: number, position: number): number {
		const locals = this.#locals;
		if (target === undefined) return locals.read(locals, operand, position);
		if (target.kind === "local") return this.#readOuter(target, position);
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

	#readDynamic(
		answer: CallerName | DynamicName,
		operand: number,
		position: number,
	): number {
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
					op === HirOp.CalleeBinding ||
					op === HirOp.EscapedCalleeBinding ||
					op === HirOp.EvalCallee ||
					isCalledNext(reader),
			},
			() => this.#readStatic(answer.target, operand, position),
		);
	}

	#targetDynamic(answer: DynamicName, operand: number, position: number): number {
		const builder = this.#builder;
		const reader = this.#reader;
		const name = reader.bindingName(operand);
		const isUnknown =
			this.#strict &&
			answer.target?.kind === "global" &&
			!isImmutableGlobal(name) &&
			canCreateGlobal(reader, this.#answers, true);
		return this.#dynamicNames.target(
			answer,
			name,
			position,
			isUnknown
				? () =>
						emitRuntime(builder, "hasGlobal", position, [
							builder.emit(Op.String, position, builder.propertyName(name)),
						])
				: undefined,
		);
	}

	/** Assigns `value` to a name that an object may have. `below` is what the stack has under it. */
	#writeDynamic(
		answer: DynamicName,
		operand: number,
		value: number,
		position: number,
		storeAt: number,
		below: number,
	): void {
		const { target } = answer;
		const builder = this.#builder;
		const reader = this.#reader;
		const locals = this.#locals;
		const name = reader.bindingName(operand);
		const nameAt = this.#origin + assignedNamePosition(reader);
		const names = this.#dynamicNames;
		const held = reader.op === HirOp.SetBinding ? names.targetOf(below)! : undefined;
		if (held?.exists !== undefined)
			emitExistenceCheck(builder, held.exists, name, storeAt);
		const isNew = held === undefined && isLoopStore(reader);
		names.write(
			answer,
			name,
			value,
			storeAt,
			{ found: held?.found, isNew, nameAt },
			() => {
				if (target === undefined)
					locals.assign(locals, operand, value, storeAt, this.#strict);
				else if (target.kind === "local")
					locals.assign(target.locals, target.slot, value, storeAt, this.#strict);
				else if (target.kind === "caller")
					this.#declaration.caller!.write(
						this.#nameUser,
						target.binding,
						value,
						nameAt,
						storeAt,
					);
				else
					emitModuleNameWrite(
						builder,
						target,
						name,
						nameAt,
						storeAt,
						value,
						this.#strict,
						this.#declaration.placement.reject,
					);
			},
		);
	}

	/**
	 * Starts with the function of the operation at `pc`, which can get its `name` from here, or
	 * all of what the `constant` in that slot ever is.
	 */
	#make(pc: number, name?: string, constant = NONE): FunctionLowering {
		const reader = this.#reader;
		const at = reader.pc;
		const written = this.#writtenAt(pc);
		let method = false;
		let member: ClassFunction | undefined;
		if (this.#objects?.length) {
			reader.seek(pc + 1);
			if (reader.op === HirOp.EndObjectField) {
				const object = this.#objects.at(-1)!;
				method = isObjectMethod(reader.operand);
				if (method) member = object.member;
				name = object.functionName(
					reader.operand,
					functionName(written.body, this.#declaration.names) === "",
				);
			}
		}
		reader.seek(at);
		const { origin, answers } = this.#codeAt(pc);
		return new FunctionLowering(this.#declaration, written, {
			family: this.#familyOf(written, name, method),
			origin,
			answers,
			name,
			method,
			member,
			constant,
			around: this,
			parentPc:
				(written.body[Header.flags]! & BodyFlag.containsDirectEval) !== 0
					? pc
					: undefined,
		});
	}

	/**
	 * Whether the function made at `pc` is the default of a whole parameter that is a pattern. It
	 * counts as named by that, with nothing.
	 */
	#isOfParameter(pc: number): boolean {
		const reader = this.#reader;
		const at = reader.pc;
		reader.seek(pc - this.#writtenAt(pc).body[Header.outers]! - 2);
		const { op } = reader;
		reader.seek(at);
		return op === HirOp.ParameterInput;
	}

	#writtenAt(pc: number): FunctionHir {
		const reader = this.#reader;
		const at = reader.pc;
		reader.seek(pc);
		const { operand } = reader;
		reader.seek(at);
		return this.#written.functions[operand]!;
	}

	/** Where the function of the operation at `pc` is, and what the names in it stand for. */
	#codeAt(pc: number): Pick<Making, "origin" | "answers"> {
		const reader = this.#reader;
		const at = reader.pc;
		reader.seek(pc);
		const origin = this.#origin + reader.position;
		const count = this.#written.functions[reader.operand]!.body[Header.outers]!;
		const answers = new Array<OuterAnswer>(count);
		// Its links are right before it.
		reader.seek(pc - count);
		for (let slot = 0; slot < count; slot++) {
			const { operand } = reader;
			const answer = this.#answerOf(operand) ?? this.#locals.share(operand);
			answers[slot] =
				answer.kind === "dynamic" && answer.target === undefined
					? { ...answer, target: this.#locals.share(operand) }
					: answer;
			reader.next();
		}
		reader.seek(at);
		return { origin, answers };
	}

	/** A new family for a function in this one. */
	#familyOf({ body }: FunctionHir, name: string | undefined, method: boolean): string {
		const isArrow = (body[Header.flags]! & BodyFlag.arrow) !== 0;
		const explicit = functionName(body, this.#declaration.names);
		const inferred = isArrow ? name : name || undefined;
		const label = method
			? `<${name ?? ""}>`
			: ((explicit || inferred) ??
				`<${isArrow ? "arrow" : "function"} ${++(this.host ?? this).#anonymous}>`);
		return this.#familyCalled(label);
	}

	/**
	 * Names a family that the declaration has none of yet. What a function is called can be any
	 * text, so one named `a/b` starts out with the name of the function `b` in its neighbor `a`.
	 */
	#familyCalled(label: string): string {
		(this.host ?? this).#made++;
		const { family: root, numbers } = this.#declaration;
		const path = this.family.length > LONGEST_PATH ? `${root}/...` : this.family;
		const first = `${path}/${label}`;
		let family = first;
		let number = numbers.get(first) ?? 1;
		while (numbers.has(family)) family = `${first}#${++number}`;
		numbers.set(family, 1);
		// A table of functions can have thousands with one name, and every number before is taken.
		if (family !== first) numbers.set(first, number);
		return family;
	}

	get #controlFlow(): ControlFlow {
		if (this.#control !== undefined) return this.#control;
		const control = new ControlFlow(
			this.#builder,
			this.#reader,
			this.#locals,
			this.#origin,
			this.#stack,
			this.#loop?.tails,
		);
		// What a constructor has around a `super()` is around the fields that come of that too.
		if (this.host !== undefined) control.protections = this.host.#control?.protections;
		return (this.#control = control);
	}

	/** How V8 names the value below the last `depth` ones. */
	#textOf(depth: number): string {
		return (this.#texts ??= new ValueTexts(this.#reader, this.#origin)).at(
			depth,
			this.#declaration.called,
		);
	}

	/** The same for the function of the current operation, for a call of what that returns. */
	#calleeText(depth: number): string {
		return (this.#texts ??= new ValueTexts(this.#reader, this.#origin)).ofCallee(
			depth,
			this.#declaration.called,
		);
	}

	#nameIterated(at: number, text: string): void {
		this.#nameValue(
			(this.#declaration.iterated ??= new Map<number, string | undefined>()),
			at,
			text,
		);
	}

	#nameValue(names: Map<number, string | undefined>, at: number, text: string): void {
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
			return emitGeneratedCall(
				builder,
				target,
				position,
				valuesOf(this.#stack, height, count),
			);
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
	#call(
		isMethod: boolean,
		position: number,
		height: number,
		count: number,
		name = this.#textOf(count),
	): number {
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
		names.set(
			position,
			!names.has(position) || names.get(position) === name ? name : undefined,
		);
	}

	#knownArgumentCount(isFixedGlobal: boolean): number {
		const reader = this.#reader;
		if (!this.#spreadCalls && !isFixedGlobal) return 0;
		const consumers = (this.#consumers ??= new Consumers());
		if (!this.#spreadCalls) return argumentCount(reader, consumers);
		const { pc } = reader;
		const count = consumers.seek(reader);
		const spread = this.#spreadCalls.atCall.get(reader.pc);
		reader.seek(pc);
		if (spread && spread.firstSpread !== -1) return -1;
		return isFixedGlobal ? (spread?.arguments.length ?? count) : 0;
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
			if (typeof target !== "number")
				return emitGeneratedCall(builder, target, position, values);
			if (receiver === undefined)
				return emitPlainModuleCall(builder, target, position, values);
			return builder.emit(
				Op.BuiltinCall,
				position,
				target,
				builder.operandList(values),
				values.length,
			);
		}
		this.#nameCalled(position, text);
		if (receiver !== undefined) {
			const fastCall = values.length === 1 ? this.#fastCalls?.get(callee) : undefined;
			if (fastCall)
				return emitRuntime(builder, fastCall, position, [callee, receiver, values[0]!]);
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

/** The local with the `this` of a derived constructor. */
function receiverOf(reader: BodyReader): number {
	let slot = reader.header(Header.locals) - 1;
	while (reader.localKind(slot) !== LocalKind.receiver) slot--;
	return slot;
}

/**
 * The plan of a derived constructor. One of two `super()`s in it, such as those of an `if`, gives
 * `this` a value where a function in a field can already have the one of the other, so that needs
 * a cell. The parser has the plan before it has the fields.
 */
function planWithReceiver(
	plan: ClosurePlan,
	reader: BodyReader,
	slot: number,
	member: ClassFunction | undefined,
	sharesFields: boolean,
): ClosurePlan {
	const { variables } = plan;
	if (variables.some((cell) => cell.slot === slot)) return plan;
	const isTaken =
		sharesFields ||
		member?.instance?.fields.some(({ value }) =>
			value?.written.functions.some(
				({ body, context = 0 }) =>
					(body[Header.flags]! & BodyFlag.arrow) !== 0 &&
					(context & Context.receiver) !== 0,
			),
		);
	if (isTaken !== true) return plan;
	const { pc } = reader;
	let calls = 0;
	reader.seek(-1);
	while (reader.next()) if (reader.op === HirOp.SuperCall) calls++;
	reader.seek(pc);
	if (calls < 2 && !sharesFields) return plan;
	const cells = [...variables, { slot, captured: 0 }];
	return { ...plan, variables: cells.sort((left, right) => left.slot - right.slot) };
}

/** What becomes of the fields of a class whose constructor `written` is lowered `copies` times. */
function copiesOf(
	{ constructorKind, instance }: ClassFunction,
	written: FunctionHir,
	names: NameTable,
	copies: number,
): FieldCopies {
	const hasFunctions = instance!.fields.some(
		({ value }) => value !== undefined && value.written.functions.length > 0,
	);
	if (constructorKind !== "derived" || !hasFunctions)
		return { count: copies, isShared: false };
	let calls = 0;
	const pending = [written];
	for (const { body, functions } of pending) {
		const reader = new BodyReader(body, names);
		do {
			const { op } = reader;
			if (op === HirOp.SuperCall || op === HirOp.EvalCall || op === HirOp.EvalSpreadCall)
				calls++;
		} while (reader.next());
		for (const inner of functions)
			if ((inner.body[Header.flags]! & BodyFlag.arrow) !== 0) pending.push(inner);
	}
	const count = copies * Math.max(calls, 1);
	const isShared = calls > 1 && count > MAX_FIELD_COPIES;
	return { count: isShared ? copies : count, isShared };
}

/** Whether the object of the access whose key is the current operation is `this`. */
function isReceiver(reader: BodyReader): boolean {
	const { pc } = reader;
	reader.seek(pc - 1);
	if (reader.op === HirOp.Chain || reader.op === HirOp.ChainLink) reader.seek(pc - 2);
	const { op } = reader;
	reader.seek(pc);
	return op === HirOp.This || op === HirOp.DerivedThis;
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

/** Goes from the operation after a value to the one that stores it, and tells if that is a resource. */
function skipResource(reader: BodyReader): boolean {
	const isResource = reader.op === HirOp.Using || reader.op === HirOp.AwaitUsing;
	if (isResource) reader.next();
	return isResource;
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
		if (
			kind === LocalKind.variable &&
			(bodyScope === 0 ? reader.isOwnLocal(slot) : reader.localScope(slot) === bodyScope)
		)
			variables.push(slot);
		else if (
			kind === LocalKind.function &&
			(bodyScope === 0 ? reader.isOwnLocal(slot) : reader.localScope(slot) === bodyScope)
		)
			functions.push(slot);
		else if (kind === LocalKind.blockFunction) blockFunctions.push(slot);
	}
	return [...inDeclarationOrder(reader, variables), ...functions, ...blockFunctions];
}

/** The locals of the `var`s that aren't of the function itself, by where their scope starts. */
function innerVariables(reader: BodyReader): ReadonlyMap<number, Array<number>> {
	const found = new Map<number, Array<number>>();
	for (let slot = 0; slot < reader.header(Header.locals); slot++) {
		if (reader.localKind(slot) !== LocalKind.variable || reader.isOwnLocal(slot))
			continue;
		const scope = reader.localScope(slot);
		const known = found.get(scope);
		if (known === undefined) found.set(scope, [slot]);
		else known.push(slot);
	}
	return found;
}

/**
 * Sorts the `slots` of the `var`s of one scope as its plan has their cells, whose context comes
 * with the first. A function that turned out to be a `var` too has a slot from before that one.
 */
function inDeclarationOrder(
	reader: BodyReader,
	slots: Array<number>,
): ReadonlyArray<number> {
	return slots.sort(
		(left, right) => reader.localPosition(left) - reader.localPosition(right),
	);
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
	// What is left of `module.require` after it became `require` does nothing.
	do reader.next();
	while (reader.op === HirOp.RequireName);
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

/** Where the name is that the current operation declares in the head of a loop, in the function. */
function loopNamePosition(
	reader: BodyReader,
	repeated: ModuleBodyPlacement["repeatedVariables"],
): number {
	const position = assignedNamePosition(reader);
	const { pc } = reader;
	reader.seek(pc - 1);
	const { op } = reader;
	reader.seek(pc);
	if (op !== HirOp.LoopValue) return position;
	// The whole declaration is the position of a store without a pattern, so the name is after it.
	const first = reader.localPosition(reader.operand);
	return first >= position
		? first
		: (repeated?.find(({ slot, start }) => slot === reader.operand && start >= position)
				?.start ?? first);
}

/** Every call makes one, and V8 gives a list that grows from nothing room for 17 values. */
function valuesOf(stack: Int32Array, from: number, count: number): Array<number> {
	const values = new Array<number>(count);
	for (let index = 0; index < count; index++) values[index] = stack[from + index]!;
	return values;
}

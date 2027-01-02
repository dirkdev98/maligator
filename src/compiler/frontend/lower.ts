import { directSource } from "../capture-transport.ts";
import type { CapturedBinding } from "../capture-transport.ts";
import {
	emitDerivedReturn,
	emitPrivateHas,
	emitSuperBase,
	emitSuperCall,
} from "../class-emission.ts";
import { emitWithObject } from "../dynamic-name-emission.ts";
import { emitDirectEvalCall, testEvalIntrinsic } from "../eval-call-emission.ts";
import { COMMONJS_WRAPPER, CommonJSParameter } from "../graph.ts";
import {
	appendArgumentMapping,
	beginArguments,
	emitParameterInput,
	emitReceiver,
	finishArguments,
} from "../invocation-emission.ts";
import { GlobalRead, NO_SOURCE, Op } from "../ir.ts";
import type { FamilyHeader, FamilyIr } from "../ir.ts";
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
import type { RejectName } from "../module-names.ts";
import {
	HOST_IMPORTS,
	hostImportEverywhere,
	isPlatformSourceModule,
	NODE_HOST_NAMESPACE,
} from "../node-host.ts";
import { emitThrow } from "../protected-regions.ts";
import { copyRestArguments } from "../rest-loops.ts";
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
import { hasSloppyArguments, mapsParameters } from "./arguments-mapping.ts";
import { freePrivateNames, readHidden } from "./classes-hidden.ts";
import { Invocation } from "./classes-invocation.ts";
import {
	anonymousValue,
	initializeInstance,
	OpenClass,
	SuperArguments,
} from "./classes-lower.ts";
import type {
	ClassCode,
	ClassTask,
	InferredName,
	InstanceCode,
	OwnClass,
} from "./classes-lower.ts";
import { HeldKeys } from "./classes-members.ts";
import { planInModule, planOf } from "./closure-plan.ts";
import type { Cell, ClosurePlan, PlanStep } from "./closure-plan.ts";
import { ControlFlow, UNREAD } from "./control-flow.ts";
import { DynamicNames } from "./dynamic-scope-names.ts";
import { evalFrame, EvalLayout } from "./dynamic-scope.ts";
import type { CallerName, DynamicName, NameUser } from "./eval-context.ts";
import { emitArrayRead } from "./expressions-array-methods.ts";
import { ArrayLiteral } from "./expressions-array.ts";
import { isMethod as isObjectMethod, ObjectLiteral } from "./expressions-object.ts";
import { formalParameters } from "./expressions-parameters.ts";
import type { FormalParameters } from "./expressions-parameters.ts";
import { literalMethodOwner } from "./expressions-shape.ts";
import { planSpreadCalls, SpreadArguments } from "./expressions-spread.ts";
import type { SpreadCalls } from "./expressions-spread.ts";
import { emitTemplateSite, TemplateLiteral } from "./expressions-template.ts";
import { FamilyState } from "./family-state.ts";
import { addWork } from "./family-work.ts";
import type { FamilyWork } from "./family-work.ts";
import { capturesOf, familyInput, isSameHidden, rebaseInstance } from "./family.ts";
import type {
	CodeSurroundings,
	Constructed,
	EvalFrame,
	FamilyInput,
	FamilyInterface,
	FamilyMember,
	FamilyPart,
	FamilyProduct,
	FieldCode,
	InheritedInvocation,
	InstanceElements,
	MadeFamily,
	ModuleContext,
	OuterLocal,
	OuterPlace,
	PrivateName,
	PrivateNames,
} from "./family.ts";
import {
	BodyFlag,
	BodyReader,
	functionName,
	Header,
	HirOp,
	INVOCATION_FLAGS,
	isControlFlow,
	LocalKind,
	OPERATIONS,
	OuterFlag,
} from "./hir.ts";
import type { FunctionHir } from "./hir.ts";
import { Locals } from "./locals.ts";
import {
	emitComputedImport,
	emitGeneratedCall,
	emitLiteralImport,
	generatedCall,
} from "./module-emission.ts";
import type { GeneratedCall, ModuleBodyPlacement } from "./module-emission.ts";
import { emitModuleEnum } from "./module-enums.ts";
import { DEFAULT_LOCAL } from "./module-syntax.ts";
import type { NameTable } from "./names.ts";
import { namespaceMember } from "./namespace-members.ts";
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
import { ScriptBody } from "./script.ts";
import { Resources } from "./statements.ts";
import { isOnlyTail, selfTails } from "./tail-calls.ts";
import type { TailCalls } from "./tail-calls.ts";
import { ValueTexts } from "./value-text.ts";

/** What a declaration doesn't say of what it becomes, as it depends on the code around it. */
export interface Placement extends Pick<
	ModuleContext,
	"module" | "evalModuleScope" | "fixedBuiltins" | "script" | "createdRequires"
> {
	/** The inferred function name of a lifted module constant. */
	readonly functionName?: string | undefined;
	readonly moduleBody?: ModuleBodyPlacement | undefined;
	/** The name of its own family, which those of the functions in it start with. */
	readonly family: string;
	/** The offset in the module that the positions of the body count from. */
	readonly origin: number;
	/** Whether the module exports it. */
	readonly exported: boolean;
	/** By outer slot of the body: what its name stands for. See `outerNames`. */
	readonly answers: ReadonlyArray<OuterAnswer>;
	/** Hears of each use of a name that has no lowering, whose SSA then means nothing. */
	readonly reject: RejectName;
	/** Hears of each text that the declaration hands to the parser of JSON modules. */
	readonly validateJson?: (text: string) => void;
	/** What to add the work to. */
	readonly work?: FamilyWork | undefined;
}

/** What a function and those in it lower to: a family each, after those that it makes. */
export type LoweredFunction = Pick<LoweredDeclaration, "families">;

const NO_SLOTS: ReadonlyArray<number> = [];
const NO_CELLS: ReadonlyArray<Cell> = [];
const NO_CLASSES: ReadonlyArray<OpenClass> = [];
const NO_ANSWERS: ReadonlyArray<OuterAnswer> = [];
const NO_PRIVATES: PrivateNames = [];
const NO_FIELDS: ReadonlyArray<number> = [];
/** What a slot stands for in a function that never uses it. */
const UNREAD_PLACE: OuterPlace = { kind: "unread" };

/** Per opcode: the SSA operation of one that is nothing else. */
const DIRECT = OPERATIONS.map((operation) => operation?.ssa && Op[operation.ssa]);

/** What the stack has for a `BindingTarget` that nothing has to check at the assignment. */
const UNCHECKED = -1;
/** Stands for a local or a position where there is none. */
const NONE = -1;
/** Only what `function` starts can be a constructor, unless it suspends. */
const NOT_CONSTRUCTIBLE =
	BodyFlag.arrow | BodyFlag.async | BodyFlag.generator | BodyFlag.method;

/** How many parameters a look at each other one still is less work for than a map of them. */
const FEW_PARAMETERS = 16;

/** Turns a function into SSA, with those in it. */
export function lowerFunction(
	root: FunctionHir,
	names: NameTable,
	placement: Placement,
): LoweredFunction {
	const context = moduleContext(placement);
	const products = new Map<string, FamilyProduct>();
	const pending = [declaredFamily(root, names, placement)];
	for (let input = pending.pop(); input !== undefined; input = pending.pop()) {
		const { family } = input.interface;
		if (products.has(family)) throw new Error(`Two functions have the family ${family}`);
		const product = lowerFamily(input, context, names);
		products.set(family, product);
		for (const made of product.made) pending.push(familyInput(input, made, names));
	}
	return joinFamilies(products, placement);
}

/** What all families of a declaration read of the module around it. */
export function moduleContext(placement: Placement): ModuleContext {
	const { module, evalModuleScope, fixedBuiltins, script, createdRequires, moduleBody } =
		placement;
	return {
		module,
		evalModuleScope,
		fixedBuiltins,
		script,
		callerLayout: moduleBody?.script?.layout,
		isEval: moduleBody?.script?.isEval,
		createdRequires,
	};
}

/** The family that a declaration starts with, which no other one makes. */
export function declaredFamily(
	written: FunctionHir,
	names: NameTable,
	{ family, origin, answers, functionName, moduleBody }: Placement,
): FamilyInput {
	const outers = written.body[Header.outers]!;
	if (answers.length !== outers)
		throw new Error(`${family}: ${answers.length} answers for ${outers} names`);
	return {
		interface: {
			family,
			declaration: family,
			captures: [],
			name: "",
			isMethod: false,
			self:
				functionName === undefined
					? undefined
					: { name: family, slot: constantSlot(written, names, family, answers) },
			copies: 1,
			answers,
			privates: NO_PRIVATES,
		},
		written,
		fields: [],
		origin,
		parentOrigin: origin,
		program: moduleBody,
		functionName,
	};
}

/** The outer slot with the lifted constant `family`, if the function that is its value uses that. */
function constantSlot(
	{ body }: FunctionHir,
	names: NameTable,
	family: string,
	answers: ReadonlyArray<OuterAnswer>,
): number | undefined {
	const reader = new BodyReader(body, names);
	const slot = answers.findIndex((_, index) => reader.bindingName(~index) === family);
	const answer = answers[slot];
	const isConstant =
		answer?.kind === "family"
			? answer.immutable && answer.family === family
			: answer?.kind === "moduleCell" && !answer.mutable && answer.family === family;
	return isConstant ? slot : undefined;
}

/** Turns one function into SSA. It says what the functions in it get, and lowers none of them. */
export function lowerFamily(
	input: FamilyInput,
	context: ModuleContext,
	names: NameTable,
): FamilyProduct {
	const { interface: surroundings, written, origin } = input;
	const reader = new BodyReader(written.body, names);
	const formals = formalsOf(reader);
	const builder = new SsaBuilder(headerOf(input, context, reader, formals));
	const family = new FamilyState(input, context, names, builder);
	const code = { written, reader, formals, origin, surroundings };
	const ir = new FunctionLowering(family, code).lower();
	const flags = reader.header(Header.flags);
	const hasOwnArguments = (flags & BodyFlag.arguments) !== 0;
	const hasDynamicScope =
		(flags & (BodyFlag.containsDirectEval | BodyFlag.containsWith)) !== 0;
	return family.finish(hasOwnArguments && !hasDynamicScope ? copyRestArguments(ir) : ir);
}

/**
 * Puts the families of a declaration together by what each one makes, so the order in which they
 * were lowered doesn't matter: each comes after those that it makes, in the order of its code.
 */
export function joinFamilies(
	products: ReadonlyMap<string, FamilyProduct>,
	{ family: root, exported, reject, validateJson, work }: Placement,
): LoweredFunction {
	const found: Array<{ family: string; owner: string | null; product: FamilyProduct }> =
		[];
	const pending: Array<{ family: string; owner: string | null }> = [
		{ family: root, owner: null },
	];
	for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
		const { family, owner } = next;
		const product = products.get(family);
		if (product === undefined) throw new Error(`The family ${family} isn't lowered`);
		found.push({ family, owner, product });
		for (const made of product.made)
			pending.push({ family: made.interface.family, owner: family });
	}
	found.reverse();
	const families = new Map<string, LoweredFamily>();
	for (const { family, owner, product } of found) {
		const { ir, initializers, names, rejections, jsonTexts } = product;
		families.set(family, {
			ir,
			owner,
			exported: owner === null && exported,
			initializers,
			names,
		});
		for (const { offset, message } of rejections) reject(offset, message);
		if (validateJson !== undefined) for (const text of jsonTexts) validateJson(text);
		if (work !== undefined) addWork(work, product.work);
	}
	return { families };
}

/** The inputs of a function whose parameters aren't just names. */
type Formals = FormalParameters & { readonly bindingEnds?: ReadonlyArray<number> };

function formalsOf(reader: BodyReader): Formals | undefined {
	const flags = reader.header(Header.flags);
	if ((flags & BodyFlag.parameterPatterns) !== 0) return patternedFormals(reader);
	return (flags & (BodyFlag.parameterDefaults | BodyFlag.restParameter)) !== 0
		? formalParameters(reader)
		: undefined;
}

function headerOf(
	{ interface: given, origin, program, functionName: constantName }: FamilyInput,
	{ fixedBuiltins }: ModuleContext,
	reader: BodyReader,
	formals: Formals | undefined,
): FamilyHeader {
	const { family, owner, name, isMethod, member } = given;
	const flags = reader.header(Header.flags);
	const parameters = formals?.positions.length ?? reader.header(Header.parameters);
	const isWrapper = family === COMMONJS_WRAPPER;
	const declaredName = reader.name(reader.header(Header.name));
	return {
		name: family,
		kind: program ? "module" : owner === undefined ? "function" : "closure",
		params: program?.script?.layout === undefined ? parameters : 1,
		functionName: isWrapper
			? ""
			: declaredName === DEFAULT_LOCAL
				? "default"
				: declaredName || constantName || name,
		functionLength: formals?.length ?? parameters,
		constructible:
			!isWrapper && !program && !isMethod && (flags & NOT_CONSTRUCTIBLE) === 0,
		async: (flags & BodyFlag.async) !== 0,
		generator: (flags & BodyFlag.generator) !== 0,
		classConstructor: member?.constructorKind,
		fixedBuiltins,
		entry: isWrapper
			? NO_SOURCE
			: (program?.entry ?? origin + reader.header(Header.entry)),
	};
}

/** The operations that one walk goes over: those of the function, or of the value of a field. */
interface FamilyCode {
	readonly written: FunctionHir;
	readonly reader: BodyReader;
	readonly formals?: Formals | undefined;
	/** The offset in the module that the positions of the body count from. */
	readonly origin: number;
	readonly surroundings: CodeSurroundings;
	readonly field?: RunningField;
}

/** The field that some code is the value of, which is a part of the function that gives it. */
interface RunningField {
	/** Its index in `FamilyInput.fields`. */
	readonly index: number;
	readonly host: FunctionLowering;
	readonly inferred: InferredName;
}

/** What the code that makes a function says of it besides what its own HIR does. */
interface Making {
	/** What to call its family. */
	readonly label: string;
	/** The name that it gets from what it is assigned to, if it has none itself. */
	readonly name?: string | undefined;
	readonly isMethod: boolean;
	readonly member?: FamilyMember | undefined;
	/** For a constructor. */
	readonly ownClass?: OwnClass | undefined;
	/** The slot of the `const` that always is this function. */
	readonly constant?: number;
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
 * stack. A function that the code makes is a closure over bindings that are there then, and an
 * interface that says the rest to whoever lowers it.
 */
class FunctionLowering {
	readonly #family: FamilyState;
	readonly #written: FunctionHir;
	readonly #plan: ClosurePlan;
	/** The steps of the plan by the operation that they come before. */
	readonly #steps: ReadonlyMap<number, ReadonlyArray<PlanStep>> | undefined;
	readonly #reader: BodyReader;
	readonly #builder: SsaBuilder;
	readonly #locals: Locals;
	/** The offset in the module that the positions of the body count from. */
	readonly #origin: number;
	readonly #surroundings: CodeSurroundings;
	readonly #answers: ReadonlyArray<OuterAnswer>;
	#outerPrivates: ReadonlyMap<string, PrivateName> | undefined;
	#strict: boolean;
	/** Its `BodyFlag` bits. */
	readonly #flags: number;
	readonly #stack: Int32Array;
	#height = 0;
	#ownInvocation: Invocation | undefined;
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
	readonly #formals: Formals | undefined;
	#formalValues: ReadonlyArray<number> | undefined;
	#control: ControlFlow | undefined;
	#patterns: PatternLowering | undefined;
	/** What a function with `using` declarations has of those. */
	#resources: Resources | undefined;
	/** By the method that a call is about to use: the operation to use for that instead. */
	#fastCalls: Map<number, RuntimeName> | undefined;
	/** The reads of `concat` from the texts that `#isText` knows. */
	#textMethods: Set<number> | undefined;
	/** What `#joinText` made. */
	#joined: Set<number> | undefined;
	/** What to call for each `UNREAD` on the stack that is the function of a call. */
	#known: Array<number | GeneratedCall> | undefined;
	/** The local that functions wait for until its declaration gives it the last one. */
	#tied = NONE;
	#texts: ValueTexts | undefined;
	#parametersByName: ReadonlyMap<number, number> | undefined;
	/** By where a static block starts: the locals of its `var`s. */
	#blockVariables: ReadonlyMap<number, Array<number>> | undefined;
	/** What a function that calls itself last goes back to, instead of calling itself. */
	#loop: Loop | undefined;
	readonly #moduleBody: ModuleBodyPlacement | undefined;
	#script: ScriptBody | undefined;
	#dynamic: DynamicNames | undefined;
	/** Intrinsic tests paired with the callee values still on the operand stack. */
	#evalTests: Array<number> | undefined;
	#user: NameUser | undefined;
	readonly #field: RunningField | undefined;
	/** What the code is worth if it is that of a field. */
	#fieldResult: ReturnType<InstanceCode["run"]> | undefined;
	/** The local with the `this` of a derived constructor. */
	readonly #receiverSlot: number | undefined;
	#classes: Array<OpenClass> | undefined;
	#classCode: ClassCode | undefined;
	#instanceCode: InstanceCode | undefined;
	/** What defines the open classes, innermost last. */
	#tasks: Array<ClassTask> | undefined;
	#heldKeys: HeldKeys | undefined;
	#superArguments: Array<SuperArguments> | undefined;

	constructor(
		family: FamilyState,
		{ written, reader, formals, origin, surroundings, field }: FamilyCode,
	) {
		const { input, context, builder, captures, work } = family;
		const { member } = input.interface;
		const { program } = input;
		const flags = reader.header(Header.flags);
		this.#family = family;
		this.#written = written;
		this.#reader = reader;
		this.#builder = builder;
		this.#formals = formals;
		this.#origin = origin;
		this.#surroundings = surroundings;
		this.#answers = surroundings.answers;
		this.#field = field;
		this.#moduleBody = program;
		this.#receiverSlot =
			(flags & BodyFlag.derivedConstructor) === 0 ? undefined : receiverOf(reader);
		const plan =
			this.#receiverSlot === undefined
				? planOf(reader)
				: planWithReceiver(
						planOf(reader),
						reader,
						this.#receiverSlot,
						input.fields,
						family.sharesFields,
					);
		this.#plan =
			program === undefined
				? plan
				: planInModule(
						plan,
						reader,
						program.skip,
						program.lexicalVariables,
						program.script?.isEval === true,
					);
		this.#steps = stepsByOperation(this.#plan);
		this.#spreadCalls =
			(flags &
				(BodyFlag.spreadArguments | BodyFlag.chainedMethod | BodyFlag.arrayMethods)) !==
			0
				? planSpreadCalls(reader, context.fixedBuiltins)
				: undefined;
		this.#locals = new Locals(builder, reader, captures, work, {
			sharesVariables: program?.script?.declarations !== undefined,
			host: field && {
				locals: field.host.#locals,
				isAhead: member?.constructorKind === "base",
			},
			elsewhere: program?.targets,
			hoistedTo:
				this.#plan.hoisted.size === 0 ? undefined : new Set(this.#plan.hoisted.values()),
		});
		this.#strict = (flags & BodyFlag.strict) !== 0;
		this.#flags = flags;
		this.#stack = new Int32Array(reader.header(Header.stack));
		this.#isMapped = mapsParameters(
			written,
			family.names,
			this.#answers,
			context.fixedBuiltins,
		);
	}

	/** Lowers the function as a whole. */
	lower(): FamilyIr {
		const { part, member } = this.#family.input.interface;
		if (part === "super") this.#invokeSuper();
		else if (part === "fields") this.#giveFields();
		else if (member?.instance !== undefined) this.#construct(member.instance);
		else this.#start();
		this.#run();
		return this.#finish();
	}

	/** Does what a constructor does around its own code. */
	#construct(instance: InstanceElements): void {
		const family = this.#family;
		const { member } = family.input.interface;
		const position = this.#origin;
		if (member!.constructorKind === "base")
			initializeInstance(this.#instance, instance, this.#invocation.receiver(position));
		this.#start();
		if (family.sharesFields) {
			const give = this.#makePart("fields", position);
			const { reference } = family.captures.declare("<fields>", directSource(give));
			family.constructed = { copies: family.constructed!.copies, shared: reference };
		}
		const isForwarding = BodyFlag.implicitConstructor | BodyFlag.derivedConstructor;
		if ((this.#flags & isForwarding) !== isForwarding) return;
		const { parent, target } = this.#superTarget(position);
		const values = [this.#builder.emit(Op.Rest, position, 0)];
		this.#constructSuper(parent, target, values, "spread", position);
	}

	/** Calls the parent that it gets with an array of arguments, for the constructor around it. */
	#invokeSuper(): void {
		const builder = this.#builder;
		const position = this.#origin;
		const parent = builder.emit(Op.Param, position, 0);
		const values = [builder.emit(Op.Param, position, 1)];
		const target = this.#invocation.newTarget(position);
		const receiver = this.#constructSuper(parent, target, values, "spread", position);
		ControlFlow.returnValue(undefined, builder, receiver, position);
	}

	/** Gives the object that it gets the fields of the class of the constructor around it. */
	#giveFields(): void {
		const receiver = this.#builder.emit(Op.Param, this.#origin, 0);
		initializeInstance(this.#instance, this.#family.constructed!.instance!, receiver);
	}

	#superTarget(position: number): { readonly parent: number; readonly target: number } {
		const invocation = this.#invocation;
		const parent = emitSuperBase(this.#builder, invocation.callee(position), position);
		return { parent, target: invocation.newTarget(position) };
	}

	/**
	 * Calls the constructor that a class extends, has `this` be what that returns and gives it the
	 * fields of the class.
	 */
	#constructSuper(
		parent: number,
		target: number,
		values: ReadonlyArray<number>,
		mode: SuperArguments["mode"],
		position: number,
	): number {
		const invocation = this.#invocation;
		const { captures, constructed } = this.#family;
		const builder = this.#builder;
		const receiver = emitSuperCall(
			builder,
			parent,
			target,
			invocation.rawReceiver(position),
			values,
			mode,
			position,
		);
		invocation.bindReceiver(receiver, position);
		const { shared, instance } = constructed!;
		if (shared === undefined) initializeInstance(this.#instance, instance!, receiver);
		else {
			const give = captures.read(shared, position);
			builder.emit(Op.CallValue, position, give, builder.operandList([receiver]), 1);
		}
		return receiver;
	}

	/** Gives the locals their values that have one before any code of the body runs. */
	#start(): void {
		const { input, caller, context } = this.#family;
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
				input.functionName !== undefined
					? builder.emit(
							Op.FunctionValue,
							this.#origin,
							builder.callee({ kind: "local", family: input.interface.family }),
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
					this.#invocation.rawReceiver(position),
					position,
				);
		}
		if ((this.#flags & BodyFlag.boxesReceiver) !== 0) this.#invocation.box(this.#origin);
		if (this.#moduleBody?.script !== undefined) {
			this.#script = new ScriptBody(this.#nameUser, this.#moduleBody.script, caller);
			if (this.#script.completion !== undefined)
				this.#controlFlow.completion = this.#script.completion;
		}
		if (this.#isWrapper && context.module?.entry)
			emitRuntime(builder, "setMainModule", NO_SOURCE, [
				builder.emit(Op.Param, NO_SOURCE, CommonJSParameter.module),
			]);
		if (
			(this.#flags & BodyFlag.evalParameterVariables) !== 0 ||
			(this.#flags & (BodyFlag.evalBodyVariables | BodyFlag.parameterDefaults)) ===
				BodyFlag.evalBodyVariables
		)
			this.#openEvalVariables(0);
		const loop = this.#startLoop();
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
		// Of parameters with one name the last one is the local, which gets one value.
		for (let slot = 0; slot < parameters; slot++)
			if (this.#parameterSlot(slot) === slot) locals.initialize(slot, values[slot]!);
		if (!isGenerator) this.#hoist();
	}

	/** Whether it is what runs a CommonJS module. */
	get #isWrapper(): boolean {
		return this.#family.input.interface.family === COMMONJS_WRAPPER;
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
			hasSloppyArguments(this.#flags),
			position,
			this.#isWrapper ? formals : undefined,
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
		const { work } = this.#family;
		if (!locals.hasHoisted) {
			work.skippedHoistSearches++;
			return;
		}
		work.hoistSearches++;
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
			if (cells[0]?.slot === slot && !locals.hasCell(slot)) locals.enter(cells);
			if (locals.awaitFunction(slot)) continue;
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
					: locals.read(parameter, NO_SOURCE);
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
	get #invocation(): Invocation {
		if (this.#field !== undefined) return this.#field.host.#invocation;
		if (this.#ownInvocation !== undefined) return this.#ownInvocation;
		const { input, context, builder, captures, caller } = this.#family;
		const { member, invocation } = input.interface;
		return (this.#ownInvocation = new Invocation({
			builder,
			captures,
			locals: this.#locals,
			flags: this.#flags,
			isProgram: input.program !== undefined,
			script: context.script,
			member,
			inherited: invocation,
			receiverSlot: this.#receiverSlot,
			caller: caller && {
				receiver: (position) => caller.receiver(this.#nameUser, position),
				newTarget: (position) => caller.newTarget(this.#nameUser, position),
			},
		}));
	}

	/**
	 * Has the calls of itself that a function ends with, if any, go on from here with other
	 * parameters. Strict code can do so any number of times.
	 */
	#startLoop(): Loop | undefined {
		const reader = this.#reader;
		const builder = this.#builder;
		const { names, input } = this.#family;
		const tails = selfTails(this.#written, names, input.interface.self);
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
		if (this.#strict) return slot;
		const reader = this.#reader;
		const count = reader.header(Header.parameters);
		const name = reader.localName(slot);
		if (count > FEW_PARAMETERS) return this.#parameters.get(name) ?? slot;
		for (let last = count - 1; last > slot; last--)
			if (reader.isOwnLocal(last) && reader.localName(last) === name) return last;
		return slot;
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
	 * Lowers all operations.
	 *
	 * The loop itself only has what most functions do. V8 drops the optimized code of a function when
	 * a part of it runs for the first time, so the rest is in methods, each with a kind of operations.
	 */
	#run(): void {
		const reader = this.#reader;
		const builder = this.#builder;
		const origin = this.#origin;
		const stack = this.#stack;
		if ((this.#flags & BodyFlag.resources) !== 0)
			this.#resources = new Resources(
				builder,
				this.#controlFlow,
				reader,
				origin,
				this.#moduleBody,
			);
		const due = this.#dueOperations();
		let height = 0;
		while (reader.next()) {
			if (due !== undefined && due[reader.pc] !== 0) {
				this.#height = height;
				const hasTurn = this.#comeBefore();
				height = this.#height;
				if (!hasTurn) continue;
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
					stack[height++] = this.#invocation.receiver(position);
					break;
				case HirOp.PrivateKey:
					stack[height] = this.#holdPrivateKey(
						stack[height - 1] ?? 0,
						reader.name(operand),
						position,
					);
					height++;
					break;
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
				case HirOp.CalleeBinding: {
					const read = this.#readName(op, operand, position);
					if (typeof read === "number") stack[height++] = read;
					else {
						stack[height++] = read[0];
						stack[height++] = read[1];
					}
					break;
				}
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
				case HirOp.GetNamed: {
					const name = reader.name(operand);
					stack[height - 1] = builder.emit(
						Op.GetNamed,
						position,
						this.#literalPrototype(stack[height - 1]!, name, position),
						builder.propertyName(name),
					);
					break;
				}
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
					if (name === "concat" && this.#isText(stack[height - 1]!))
						(this.#textMethods ??= new Set()).add(value);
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
					const value = this.#lowerFunction(position);
					if (value !== undefined) stack[height++] = value;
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
				case HirOp.HasPrivate:
					height = this.#lowerClass(op, operand, position, height);
					break;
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
	}

	/** Reads a name, or leaves what a call of it needs to `#known`. */
	#readName(
		op: number,
		operand: number,
		position: number,
	): number | readonly [number, number] {
		const reader = this.#reader;
		const builder = this.#builder;
		const locals = this.#locals;
		const { context, reject } = this.#family;
		const { fixedBuiltins, module } = context;
		const embed = module?.embeds?.get(position);
		if (embed !== undefined) {
			reader.seek(embed.end - 1);
			const { target, name, at } = embed;
			return emitModuleNameRead(builder, target, name, at, GlobalRead.strict, reject);
		}
		if (!this.#control?.protections?.length && this.#loop?.tails.has(reader.pc))
			return UNREAD;
		const target = this.#answerOf(operand);
		if (target === undefined) return locals.read(operand, position);
		if (target.kind === "local") return this.#readOuter(target, position);
		if (target.kind === "dynamic" || target.kind === "caller")
			return this.#readDynamic(target, operand, position);
		if (op === HirOp.ReadBinding) {
			const { pc } = reader;
			if (
				target.kind === "linked" &&
				target.ref.namespace &&
				!target.ref.deferred &&
				!isPlatformSourceModule(target.ref.specifier!)
			) {
				const { specifier } = target.ref;
				const member = namespaceMember(reader, (this.#consumers ??= new Consumers()));
				if (member !== undefined) {
					const at = this.#origin + member.at;
					const receiver = member.method
						? builder.emit(
								Op.ConstantRead,
								position,
								builder.constantRef({
									specifier,
									name: member.name,
									namespace: true,
									receiver: true,
								}),
							)
						: undefined;
					const value = builder.emit(
						Op.ConstantRead,
						at,
						builder.constantRef({ specifier, name: member.name, optional: true }),
					);
					return receiver === undefined ? value : [receiver, value];
				}
			} else if (target.kind === "host") {
				const host = HOST_IMPORTS[target.slot]!;
				if (host.imported === NODE_HOST_NAMESPACE) {
					const member = namespaceMember(reader);
					if (member !== undefined && member.name !== NODE_HOST_NAMESPACE) {
						const slot = hostImportEverywhere(host.specifier, member.name);
						if (slot >= 0) {
							const at = this.#origin + member.at;
							return emitRuntime(builder, "hostRead", at, [builder.number(slot, at)]);
						}
					}
					reader.seek(pc);
				}
			}
		}
		const name = reader.bindingName(operand);
		const isFixedGlobal = target.kind === "global" && fixedBuiltins;
		let callee: number | GeneratedCall | null | undefined;
		if (op === HirOp.CalleeBinding) {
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
		const { reject } = this.#family;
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
			locals.assign(operand, value, storeAt, this.#strict);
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
		const { reject, caller } = this.#family;
		const value = stack[height - 1]!;
		const storeAt = this.#patterns?.storePosition(position) ?? position;
		const target = this.#answerOf(operand);
		if (target === undefined) {
			locals.assign(operand, value, storeAt, this.#strict);
			this.#settle(operand);
		} else if (target.kind === "dynamic")
			this.#writeDynamic(target, operand, value, position, storeAt, stack[height - 2]!);
		else if (target.kind === "caller")
			caller!.write(
				this.#nameUser,
				target.binding,
				value,
				origin + assignedNamePosition(reader),
				storeAt,
			);
		else if (target.kind === "local")
			locals.assignOuter(target, value, storeAt, this.#strict);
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

	/** Makes the closure of the function at the current operation, unless something else does. */
	#lowerFunction(position: number): number | undefined {
		const reader = this.#reader;
		const builder = this.#builder;
		const locals = this.#locals;
		const origin = this.#origin;
		const { pc } = reader;
		const lifted = this.#moduleBody?.lifted.get(pc);
		if (lifted !== undefined)
			return builder.emit(
				Op.FunctionValue,
				lifted.position,
				builder.callee({ kind: "local", family: lifted.family }),
			);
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
					() => locals.read(local, position),
				);
			} else if (variable !== undefined) {
				const value = locals.read(reader.operand, position);
				locals.assign(variable, value, position, this.#strict);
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
		const { fixedBuiltins, module } = this.#family.context;
		switch (op) {
			case HirOp.String:
				stack[height++] = emitString(
					builder,
					module?.requestLiterals?.get(position) ?? reader.name(operand),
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
					this.#family.nameIterated(array.iteratedAt(position), this.#textOf(0));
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
					this.#objects?.at(-1)?.spreadInto(reader.pc),
				);
				if (object.needsHome) {
					const { classNames, captures } = this.#family;
					object.enableHome(classNames, captures);
				}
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
			case HirOp.EndObject: {
				const object = this.#objects!.pop()!;
				stack[height - 1] = object.isSpread ? UNREAD : object.finish();
				break;
			}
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
				const cell = module?.templates?.get(quasi);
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
				const known = this.#family.called;
				const calledAt =
					known?.has(position) === true && known.get(position) !== text
						? start
						: position;
				this.#family.nameCalled(calledAt, text);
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

	/**
	 * Lowers a part of a class, which can move the reader to its next one. Returns the height of
	 * the stack after that.
	 */
	#lowerClass(op: number, operand: number, position: number, height: number): number {
		const reader = this.#reader;
		const builder = this.#builder;
		const stack = this.#stack;
		const { fixedBuiltins } = this.#family.context;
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
				const { value: next } = this.#tasks!.at(-1)!.next(value);
				if (typeof next === "number") reader.seek(next - 1);
				break;
			}
			case HirOp.EndClass: {
				this.#tasks!.pop();
				const { value, isInStrict } = this.#classes!.pop()!;
				this.#strict = isInStrict;
				stack[height - 1] = value;
				break;
			}
			case HirOp.FieldValue:
				this.#fieldResult = {
					value: stack[--height]!,
					anonymous: anonymousValue(reader, (index) => this.#isAnonymous(index)),
				};
				break;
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
				stack[height - 1] = this.#constructSuper(
					stack[height - 1]!,
					stack[height]!,
					values,
					mode,
					position,
				);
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
		return height;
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
								this.#family.context.script,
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
					this.#family.nameCalled(position, this.#textOf(0));
				break;
		}
		return height;
	}

	/** Lowers what few functions have. Returns the height of the stack after that. */
	#lowerRare(op: number, operand: number, position: number, height: number): number {
		const reader = this.#reader;
		const builder = this.#builder;
		const stack = this.#stack;
		const { fixedBuiltins, module: placement } = this.#family.context;
		switch (op) {
			case HirOp.ImportLiteral:
				stack[height++] = emitLiteralImport(builder, reader.name(operand), position);
				break;
			case HirOp.DynamicImport:
			case HirOp.SourceImport:
			case HirOp.DeferImport:
			case HirOp.JsonImport: {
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
			case HirOp.ImportMeta:
				if (placement?.meta === undefined)
					throw new Error("Missing import.meta module cell");
				stack[height++] = emitImportMeta(
					builder,
					placement.meta,
					placement.entry,
					position,
				);
				break;
			case HirOp.NewTarget:
				stack[height++] =
					operand === 1
						? builder.emit(Op.Undefined, position)
						: this.#invocation.newTarget(position);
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
					this.#family.nameIterated(position, this.#textOf(0));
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
				fixedBuiltins: this.#family.context.fixedBuiltins,
				answers: this.#answers,
				functions: this.#written.functions,
				isDynamic: (operand) => this.#answerOf(operand)?.kind === "dynamic",
				nameIterated: (at, text) => this.#family.nameIterated(at, text),
			},
		));
	}

	/**
	 * Marks the operations that something comes before which the operation itself doesn't say. Most
	 * functions have none, and one that has some looks only there.
	 */
	#dueOperations(): Uint8Array | undefined {
		const steps = this.#steps;
		const resources = this.#resources;
		const module = this.#moduleBody;
		if (
			steps === undefined &&
			this.#spreadCalls === undefined &&
			resources === undefined &&
			module === undefined
		)
			return undefined;
		const due = new Uint8Array(this.#reader.header(Header.operations));
		// An open call compares each operation to where its next argument starts or ends.
		if (this.#spreadCalls !== undefined) return due.fill(1);
		for (const at of [steps, module?.skip, module?.enums, resources?.starts])
			if (at !== undefined) for (const pc of at.keys()) due[pc] = 1;
		return due;
	}

	/** Does what comes before the current operation. Returns whether that still has its turn. */
	#comeBefore(): boolean {
		const reader = this.#reader;
		const resources = this.#resources;
		const builder = this.#builder;
		const skip = this.#moduleBody?.skip.get(reader.pc);
		if (skip !== undefined) {
			reader.seek(skip - 1);
			return false;
		}
		const foldedEnum = this.#moduleBody?.enums?.get(reader.pc);
		if (foldedEnum !== undefined) {
			resources?.enter(reader.pc);
			const value = emitModuleEnum(builder, foldedEnum, this.#family.names);
			if (foldedEnum.following === undefined) {
				this.#stack[this.#height++] = value;
				reader.seek(foldedEnum.to - 1);
			} else {
				const slot = foldedEnum.declaration.slot;
				const cell = this.#moduleBody?.cells.get(slot);
				if (cell === undefined)
					this.#locals.assign(slot, value, foldedEnum.position, this.#strict);
				else emitModuleCellInitialize(builder, cell, NO_SOURCE, value);
				reader.seek(foldedEnum.following.to - 1);
			}
			return false;
		}
		if (this.#spreadCalls !== undefined && !this.#passArgument(this.#spreadCalls))
			return false;
		const steps = this.#steps?.get(reader.pc);
		if (steps !== undefined) for (const step of steps) this.#take(step);
		// A block opens before the call that is its first statement does.
		resources?.enter(reader.pc);
		const chains = this.#spreadCalls?.methodChains.get(reader.pc);
		if (chains !== undefined) {
			const receivers = (this.#methodReceivers ??= new Map());
			for (let index = chains.length - 1; index >= 0; index--) {
				const { end, position } = chains[index]!;
				const receiver = builder.newVariable();
				builder.write(receiver, builder.emit(Op.Undefined, this.#origin + position));
				receivers.set(end, receiver);
			}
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
				this.#family.nameIterated(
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
				this.#family.nameCalled(origin + plan.position, this.#textOf(0));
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

	/** What a direct `eval` in the operation at `at`, or in a function that it makes, can name here. */
	#frame(at: number, isCurrent: boolean): EvalFrame {
		return evalFrame(
			{
				reader: this.#reader,
				scopes: this.#plan.visible,
				records: this.#dynamic?.records,
				locals: this.#locals,
				projected: this.#moduleBody?.targets,
				separateParameterVariables: (this.#flags & BodyFlag.parameterDefaults) !== 0,
				classes: this.#classes ?? NO_CLASSES,
			},
			at,
			isCurrent,
		);
	}

	/** The object that `super` starts from, which the code of an `eval` can have from its caller. */
	#superHome(position: number): number {
		const invocation = this.#invocation;
		return invocation.isOwned
			? invocation.superHome(position)
			: this.#ofCaller(this.#family.caller!.layout.superHome!, position);
	}

	/** What a `super()` in the code of an `eval` calls: the constructor and what goes on after it. */
	#inheritedSuper(
		position: number,
	): { readonly parent: number; readonly target: number } | undefined {
		if (this.#invocation.isOwned) return undefined;
		const { constructor, invoke } = this.#family.caller!.layout.superCall!;
		const parent = emitSuperBase(
			this.#builder,
			this.#ofCaller(constructor, position),
			position,
		);
		return { parent, target: this.#ofCaller(invoke, position) };
	}

	#ofCaller(index: number, position: number): number {
		return this.#family.caller!.at(this.#nameUser, index, position);
	}

	get #held(): HeldKeys {
		return (this.#heldKeys ??= new HeldKeys(this.#builder, (at, name) =>
			this.#family.namePrivate(at, name),
		));
	}

	/** Holds the private `name` as the key of an access to `object`, for that access. */
	#holdPrivateKey(object: number, name: string, position: number): number {
		const { builder, captures, caller } = this.#family;
		const held = this.#held;
		const found = this.#privateName(name);
		if (found === undefined)
			return held.holdPrivate(
				object,
				name,
				caller!.privateName(name)!,
				(constant) => caller!.readConstant(this.#nameUser, constant, position),
				false,
				position,
			);
		const brand = isReceiver(this.#reader) ? this.#invocation.brand : undefined;
		return held.holdPrivate(
			object,
			name,
			found,
			(hidden) => readHidden(builder, captures, hidden, position),
			brand !== undefined && isSameHidden(brand, found.key),
			position,
			found.key.constant,
		);
	}

	/** What a private name stands for, unless only the caller of an `eval` has a class with it. */
	#privateName(name: string): PrivateName | undefined {
		const classes = this.#classes ?? NO_CLASSES;
		for (let index = classes.length - 1; index >= 0; index--) {
			const found = classes[index]!.privates.get(name);
			if (found !== undefined) return found;
		}
		return (this.#outerPrivates ??= new Map(this.#surroundings.privates)).get(name);
	}

	/** What a class in this function needs of it. */
	get #classOwner(): ClassCode {
		const { builder, captures, classNames, input } = this.#family;
		return (this.#classCode ??= {
			builder,
			reader: this.#reader,
			captures,
			locals: this.#locals,
			origin: this.#origin,
			parentOrigin: input.origin,
			invocation: this.#invocation,
			names: classNames,
			owner: this.#moduleBody?.runsOnceAs,
			member: (pc, label, name, member, ownClass) => {
				const isMethod = member.constructorKind === undefined;
				return this.#makeFunction(pc, { label, name, isMethod, member, ownClass });
			},
			writtenAt: (pc) => this.#writtenAt(pc),
			field: (pc, index, ownClass) => {
				const written = this.#written.functions[this.#writtenAt(pc)]!;
				const start = this.#positionAt(pc) - input.origin;
				return { index, start, ...this.#surroundingsAt(pc, written, ownClass) };
			},
			isAnonymous: (written) => this.#isAnonymous(written),
			enterBlock: (start) => this.#enterStaticBlock(start),
		});
	}

	/** What the fields of an object need of the code that gives it those. */
	get #instance(): InstanceCode {
		const { builder, captures, classNames, input } = this.#family;
		const { fields, parentOrigin } = input;
		return (this.#instanceCode ??= {
			builder,
			captures,
			names: classNames,
			parentOrigin,
			endOf: ({ index, start }) =>
				parentOrigin + start + fields[index]!.body[Header.length]!,
			run: (value, inferred) => this.#runField(value, inferred),
		});
	}

	#runField(value: FieldCode, inferred: InferredName): ReturnType<InstanceCode["run"]> {
		const { input, names } = this.#family;
		const written = input.fields[value.index]!;
		const code = new FunctionLowering(this.#family, {
			written,
			reader: new BodyReader(written.body, names),
			origin: input.parentOrigin + value.start,
			surroundings: value,
			field: { index: value.index, host: this, inferred },
		});
		code.#run();
		return code.#fieldResult!;
	}

	/** The name of the field whose value ends with the operation `op`, if that is one. */
	#fieldName(op: number): InferredName | undefined {
		if (op === HirOp.FieldValue) return this.#field!.inferred;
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
		return functionName(this.#written.functions[index]!.body, this.#family.names) === "";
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

	/** Ends the function, after its last operation. */
	#finish(): FamilyIr {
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
							this.#family.reject,
						)
					: this.#locals.read(publication.local, NO_SOURCE),
			);
		if (this.#async !== undefined)
			finishAsync(builder, this.#control!.protections!, this.#async);
		this.#script?.finish();
		if (this.#receiverSlot !== undefined && !builder.terminated)
			emitDerivedReturn(
				builder,
				undefined,
				this.#invocation.rawReceiver(NO_SOURCE),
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

	/** Does what the plan has ahead of an operation. */
	#take({ cells: planned, functions, isStart }: PlanStep): void {
		const locals = this.#locals;
		const resources = this.#resources;
		const { pc } = this.#reader;
		// What a scope disposes of comes after its cells and what is there from its start, and
		// before the functions of its first statement.
		const start =
			resources === undefined
				? 0
				: this.#reader.localScope(planned[0]?.slot ?? this.#declaredBy(functions[0]!));
		resources?.enter(pc, start - 1);
		const cells = this.#ownCells(planned);
		// Nothing else starts at this operation, since what it tests comes before it.
		if (cells.length > 0) locals.enter(cells, this.#reader.op === HirOp.Switch);
		if (functions.length === 0) return;
		if (!isStart) resources?.enter(pc, start);
		for (const each of functions) locals.tie(this.#declaredBy(each));
		this.#script?.startFunctions();
		for (const each of functions) {
			const value = this.#make(each);
			const slot = this.#declaredBy(each);
			if (this.#script?.isShared && this.#reader.isOwnLocal(slot))
				this.#script.addFunction(value, this.#origin + this.#reader.localPosition(slot));
			else locals.declareFunction(slot, value, this.#strict);
		}
		for (const each of functions) locals.settle(this.#declaredBy(each));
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
		const { builder, captures, reject } = this.#family;
		return (this.#user = {
			builder,
			captures,
			// A class is strict in the middle of code that isn't.
			get strict() {
				return isStrict();
			},
			reject,
		});
	}

	get #dynamicNames(): DynamicNames {
		return (this.#dynamic ??= new DynamicNames(this.#nameUser, this.#family.caller));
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
		const { caller, context } = this.#family;
		const { script, module, evalModuleScope, isEval } = context;
		const invocation = this.#invocation;
		if (!script && module !== undefined && evalModuleScope === undefined)
			throw new Rejection(
				"unsupported",
				"Direct eval requires the module's live scope",
				position,
				position + 1,
			);
		layout.frame(this.#frame(this.#reader.pc, true));
		for (const frame of this.#surroundings.eval ?? []) layout.frame(frame);
		return layout.finish(
			isEval
				? "dynamic"
				: layout.hasWith
					? "with"
					: this.#moduleBody === undefined
						? "function"
						: script
							? "script"
							: "module",
			script ? undefined : evalModuleScope,
			caller,
			this.#moduleBody !== undefined,
			{
				invocation,
				isInitializer: this.#runsForClass,
				// Only code of the constructor can give an object its fields.
				superInvoker: () => this.#makePart("super", position),
			},
		);
	}

	/** Whether the code runs as the value of a field or as a static element. */
	get #runsForClass(): boolean {
		return this.#field !== undefined || this.#invocation.isInitializer;
	}

	/** Makes the closure of a function without code in the source, for the constructor around it. */
	#makePart(part: FamilyPart, position: number): number {
		const family = this.#family;
		const { input, made, constructed } = family;
		const { fields } = input;
		const invocation = this.#invocation;
		let invocationOfPart: InheritedInvocation | undefined;
		if (part === "super")
			invocationOfPart = invocation.inherit(
				INVOCATION_FLAGS,
				this.#constructedFor(INVOCATION_FLAGS),
				false,
			);
		else {
			const { copies, instance } = constructed!;
			let flags = 0;
			for (const { body } of fields) flags |= body[Header.flags]! & INVOCATION_FLAGS;
			const usesClass = instance!.fields.some(({ value }) =>
				value?.answers.some((answer) => placeOf(answer)?.kind === "callee"),
			);
			invocationOfPart = {
				...invocation.inherit(flags, undefined, false),
				...(usesClass ? { callee: invocation.sharedCallee } : {}),
				constructed: {
					copies,
					instance: rebaseInstance(instance!, input.parentOrigin, input.origin),
				},
			};
		}
		return this.#close(
			{
				label: part === "super" ? `<eval super ${made.length}>` : "<fields>",
				isMethod: false,
			},
			{
				part,
				invocation: invocationOfPart,
				callerEnvironment: this.#callerFor(
					undefined,
					invocationOfPart?.constructed?.instance,
					fields,
				),
				answers: NO_ANSWERS,
				privates: NO_PRIVATES,
			},
			{},
			position,
		);
	}

	/** Reads a local of a function around this one. A constructor is the class of that name itself. */
	#readOuter(target: OuterLocal, position: number): number {
		return target.at.kind === "callee"
			? this.#invocation.callee(position)
			: this.#locals.readOuter(target, position);
	}

	/** Reads the name of the current operation, wherever it is without a look at the objects. */
	#readStatic(target: DynamicName["target"], operand: number, position: number): number {
		if (target === undefined) return this.#locals.read(operand, position);
		if (target.kind === "local") return this.#readOuter(target, position);
		if (target.kind === "caller")
			return this.#family.caller!.read(this.#nameUser, target.binding, position);
		const reader = this.#reader;
		return emitModuleNameRead(
			this.#builder,
			target,
			reader.bindingName(operand),
			position,
			reader.op === HirOp.ProbeBinding ? GlobalRead.typeof : GlobalRead.strict,
			this.#family.reject,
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
					op === HirOp.CalleeBinding || op === HirOp.EvalCallee || isCalledNext(reader),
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
				if (target === undefined) locals.assign(operand, value, storeAt, this.#strict);
				else if (target.kind === "local")
					locals.assignOuter(target, value, storeAt, this.#strict);
				else if (target.kind === "caller")
					this.#family.caller!.write(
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
						this.#family.reject,
					);
			},
		);
	}

	/**
	 * Makes the closure of the function of the operation at `pc`, which can get its `name` from
	 * here, or all of what the `constant` in that slot ever is.
	 */
	#make(pc: number, name?: string, constant = NONE): number {
		const reader = this.#reader;
		const at = reader.pc;
		const { body } = this.#written.functions[this.#writtenAt(pc)]!;
		const ownName = functionName(body, this.#family.names);
		let isMethod = false;
		let member: FamilyMember | undefined;
		if (this.#objects?.length) {
			reader.seek(pc + 1);
			if (reader.op === HirOp.EndObjectField) {
				const object = this.#objects.at(-1)!;
				isMethod = isObjectMethod(reader.operand);
				if (isMethod) member = { home: object.home };
				name = object.functionName(reader.operand, ownName === "");
			}
		}
		reader.seek(at);
		const isArrow = (body[Header.flags]! & BodyFlag.arrow) !== 0;
		const inferred = isArrow ? name : name || undefined;
		const label = isMethod
			? `<${name ?? ""}>`
			: ((ownName || inferred) ??
				`<${isArrow ? "arrow" : "function"} ${this.#family.nextAnonymous()}>`);
		return this.#makeFunction(pc, { label, name, isMethod, member, constant });
	}

	/** Makes the closure of the function of the operation at `pc`, which `making` tells more of. */
	#makeFunction(pc: number, making: Making): number {
		const { input, names } = this.#family;
		const { ownClass, constant = NONE } = making;
		const index = this.#writtenAt(pc);
		const { functions } = this.#written;
		const written = functions[index]!;
		const flags = written.body[Header.flags]!;
		const surroundings = this.#surroundingsAt(pc, written, ownClass?.local ?? NONE);
		const invocation =
			(flags & BodyFlag.arrow) === 0
				? undefined
				: this.#invocation.inherit(
						flags,
						this.#constructedFor(flags),
						this.#runsForClass,
					);
		let self: FamilyInterface["self"];
		if (constant !== NONE) {
			const slot = this.#linkTo(constant, pc, surroundings.answers);
			self = { name: this.#reader.bindingName(constant), slot };
			if (slot !== undefined) {
				// Without calls of itself but for those that become a jump, it needs no copy of itself.
				const tails = selfTails(written, names, self);
				if (tails !== undefined && isOnlyTail(written, names, slot, tails))
					surroundings.answers[slot] = unread(this.#reader, constant);
			}
		}
		const member = memberOf(making.member, flags);
		// A constructor without a `super()` never has an object to give the fields to.
		const fields = member?.instance?.fields.length === 0 ? NO_FIELDS : ownClass?.fields;
		const isOutside =
			(flags & BodyFlag.arrow) !== 0 &&
			invocation === undefined &&
			(flags & INVOCATION_FLAGS) !== 0;
		const instance = member?.instance ?? invocation?.constructed?.instance;
		const fieldsOfInstance =
			member?.instance === undefined
				? input.fields
				: (fields ?? NO_FIELDS).map((each) => functions[each]!);
		return this.#close(
			making,
			{
				self,
				member,
				invocation,
				callerEnvironment: isOutside
					? this.#family.callerBinding
					: this.#callerFor({ written, surroundings }, instance, fieldsOfInstance),
				...surroundings,
			},
			{ function: index, field: this.#field?.index, fields },
			this.#positionAt(pc),
		);
	}

	/** Makes the closure of a family at `position`, and has the rest of it wait for a lowering. */
	#close(
		{ label, name = "", isMethod }: Pick<Making, "label" | "name" | "isMethod">,
		given: Omit<
			FamilyInterface,
			"family" | "declaration" | "owner" | "captures" | "name" | "isMethod" | "copies"
		>,
		source: Pick<MadeFamily, "function" | "field" | "fields">,
		position: number,
	): number {
		const { input, captures, constructed, made } = this.#family;
		const { family: owner, declaration, copies } = input.interface;
		const family = this.#family.nameOf(label);
		const held = capturesOf(given);
		made.push({
			// Written out, as every function of the program gets one and a copy costs far more.
			interface: {
				family,
				declaration,
				owner,
				captures: held,
				name,
				isMethod,
				self: given.self,
				member: given.member,
				invocation: given.invocation,
				callerEnvironment: given.callerEnvironment,
				copies: this.#field === undefined ? copies : constructed!.copies,
				part: given.part,
				answers: given.answers,
				privates: given.privates,
				eval: given.eval,
			},
			function: source.function,
			field: source.field,
			fields: source.fields,
			start: position - input.origin,
		});
		return captures.close(family, held, position);
	}

	/**
	 * What a `super()` in an arrow function with the `BodyFlag` bits `flags` does with the object
	 * that it gets, if it has one and the constructor around it is that of a class that has a parent.
	 */
	#constructedFor(flags: number): Constructed | undefined {
		const { input, constructed } = this.#family;
		if (
			(flags & BodyFlag.superCall) === 0 ||
			this.#runsForClass ||
			constructed === undefined ||
			input.interface.member?.constructorKind === "base"
		)
			return undefined;
		const { instance } = constructed;
		return instance === undefined
			? constructed
			: {
					...constructed,
					instance: rebaseInstance(instance, input.parentOrigin, input.origin),
				};
	}

	/**
	 * How a function gets to the caller of the `eval` that has it, if its own code or that of the
	 * fields that it gives has a use for that.
	 */
	#callerFor(
		code: { written: FunctionHir; surroundings: CodeSurroundings } | undefined,
		instance: InstanceElements | undefined,
		fields: ReadonlyArray<FunctionHir>,
	): CapturedBinding | undefined {
		const { callerBinding, names } = this.#family;
		if (callerBinding === undefined) return undefined;
		const isNeeded =
			(code !== undefined && usesCaller(code.written, code.surroundings, names)) ||
			instance?.fields.some(
				({ value }) =>
					value !== undefined && usesCaller(fields[value.index]!, value, names),
			);
		return isNeeded ? callerBinding : undefined;
	}

	/**
	 * Whether the function made at `pc` is the default of a whole parameter that is a pattern. It
	 * counts as named by that, with nothing.
	 */
	#isOfParameter(pc: number): boolean {
		const reader = this.#reader;
		const at = reader.pc;
		const { body } = this.#written.functions[this.#writtenAt(pc)]!;
		reader.seek(pc - body[Header.outers]! - 2);
		const { op } = reader;
		reader.seek(at);
		return op === HirOp.ParameterInput;
	}

	/** The index of the function that the operation at `pc` makes. */
	#writtenAt(pc: number): number {
		const reader = this.#reader;
		const at = reader.pc;
		reader.seek(pc);
		const { operand } = reader;
		reader.seek(at);
		return operand;
	}

	/** Where the operation at `pc` is in the module. */
	#positionAt(pc: number): number {
		const reader = this.#reader;
		const at = reader.pc;
		reader.seek(pc);
		const { position } = reader;
		reader.seek(at);
		return this.#origin + position;
	}

	/**
	 * What the function `written` of the operation at `pc` gets from the code around it. It is the
	 * constructor of the class in the local `ownClass`, or the value of a field of that.
	 */
	#surroundingsAt(
		pc: number,
		written: FunctionHir,
		ownClass: number,
	): CodeSurroundings & { readonly answers: Array<OuterAnswer> } {
		const { names, caller } = this.#family;
		const reader = this.#reader;
		const at = reader.pc;
		const child = new BodyReader(written.body, names);
		const count = child.header(Header.outers);
		const answers = new Array<OuterAnswer>(count);
		// Its links are right before it.
		reader.seek(pc - count);
		for (let slot = 0; slot < count; slot++) {
			const isUsed = (child.outerFlags(slot) & OuterFlag.used) !== 0;
			answers[slot] = this.#answerFor(reader.operand, isUsed, ownClass);
			reader.next();
		}
		reader.seek(at);
		const hasEval = (child.header(Header.flags) & BodyFlag.containsDirectEval) !== 0;
		const { privates: around, eval: frames = [] } = this.#surroundings;
		const isInClass =
			this.#classes !== undefined || around.length > 0 || caller !== undefined;
		return {
			answers,
			privates: isInClass ? this.#privatesFor(written) : NO_PRIVATES,
			eval: hasEval ? [this.#frame(pc, false), ...frames] : undefined,
		};
	}

	/** What the binding `operand` of this code is for a function that is made now. */
	#answerFor(operand: number, isUsed: boolean, ownClass: number): OuterAnswer {
		const answer = this.#answerOf(operand);
		if (!isUsed) {
			const isLocal =
				answer === undefined ||
				answer.kind === "local" ||
				answer.kind === "dynamic" ||
				answer.kind === "caller";
			return isLocal ? unread(this.#reader, operand) : answer;
		}
		if (answer === undefined) return this.#shareLocal(operand, ownClass);
		if (answer.kind === "local") return this.#passOn(answer);
		if (answer.kind !== "dynamic") return answer;
		const { target } = answer;
		if (target === undefined)
			return { ...answer, target: this.#shareLocal(operand, ownClass) };
		return target.kind === "local" ? { ...answer, target: this.#passOn(target) } : answer;
	}

	#shareLocal(slot: number, ownClass: number): OuterLocal {
		if (slot !== ownClass)
			return this.#locals.share(slot, this.#origin + this.#reader.position);
		return { ...unread(this.#reader, slot), at: { kind: "callee" } };
	}

	/** The same local for a function in this one, which isn't the class that this one is. */
	#passOn(outer: OuterLocal): OuterLocal {
		return outer.at.kind === "callee"
			? { ...outer, at: { kind: "value", binding: this.#invocation.sharedCallee } }
			: outer;
	}

	/** The outer slot in which the function made at `pc` has the local `slot`, if it uses that. */
	#linkTo(
		slot: number,
		pc: number,
		answers: ReadonlyArray<OuterAnswer>,
	): number | undefined {
		const reader = this.#reader;
		const at = reader.pc;
		let found: number | undefined;
		reader.seek(pc - answers.length);
		for (const [index, answer] of answers.entries()) {
			// An object of a `with` around it can have the name instead.
			if (reader.operand === slot && answer.kind === "local") found = index;
			reader.next();
		}
		reader.seek(at);
		return found;
	}

	/** The private names of the classes here that a function uses. Any others are the caller's. */
	#privatesFor(written: FunctionHir): PrivateNames {
		const found: Array<readonly [string, PrivateName]> = [];
		for (const name of freePrivateNames(written, this.#family.names)) {
			const known = this.#privateName(name);
			if (known !== undefined) found.push([name, known]);
		}
		return found.length === 0 ? NO_PRIVATES : found;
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
		if (this.#field !== undefined)
			control.protections = this.#field.host.#control?.protections;
		return (this.#control = control);
	}

	/** How V8 names the value below the last `depth` ones. */
	#textOf(depth: number): string {
		return (this.#texts ??= new ValueTexts(this.#reader, this.#origin)).at(
			depth,
			this.#family.called,
		);
	}

	/** The same for the function of the current operation, for a call of what that returns. */
	#calleeText(depth: number): string {
		return (this.#texts ??= new ValueTexts(this.#reader, this.#origin)).ofCallee(
			depth,
			this.#family.called,
		);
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
					this.#family.jsonTexts.push(reader.name(reader.operand));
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
		this.#family.nameCalled(position, name);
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
		if (this.#textMethods?.has(method)) return this.#joinText(position, height, count);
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

	/** Whether a value is a literal or what `#joinText` made of one. */
	#isText(value: number): boolean {
		return (
			this.#family.context.fixedBuiltins &&
			(this.#joined?.has(value) === true || this.#builder.operation(value) === Op.String)
		);
	}

	/**
	 * Calls `concat` on a literal by adding each argument to the text. Compilers that target
	 * ES5 write a template as `"".concat(a, "-").concat(b)`, and the additions let the whole
	 * chain be joined at once.
	 */
	#joinText(position: number, height: number, count: number): number {
		const builder = this.#builder;
		let text = this.#stack[height - 1]!;
		for (const value of valuesOf(this.#stack, height + 1, count)) {
			const part = emitRuntime(builder, "templatePart", position, [value]);
			text = builder.emit(Op.Add, position, text, part);
		}
		(this.#joined ??= new Set()).add(text);
		return text;
	}

	/** What to read a member from: of an empty literal its prototype, which calls know by its path. */
	#literalPrototype(object: number, name: string, position: number): number {
		const builder = this.#builder;
		if (!this.#family.context.fixedBuiltins || object === UNREAD) return object;
		const op = builder.operation(object);
		if (op !== Op.Object && op !== Op.Array) return object;
		const owner = literalMethodOwner(this.#reader, this.#reader.pc - 1, name);
		if (owner === undefined) return object;
		return builder.emit(
			Op.GetNamed,
			position,
			builder.emit(Op.Global, position, builder.propertyName(owner), GlobalRead.strict),
			builder.propertyName("prototype"),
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
		this.#family.nameCalled(position, text);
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
		const base = this.#family.context.createdRequires.get(position);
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
	fields: ReadonlyArray<FunctionHir>,
	sharesFields: boolean,
): ClosurePlan {
	const { variables } = plan;
	if (variables.some((cell) => cell.slot === slot)) return plan;
	const taken = BodyFlag.arrow | BodyFlag.readsReceiver;
	const isTaken =
		sharesFields ||
		fields.some(({ functions }) =>
			functions.some(({ body }) => (body[Header.flags]! & taken) === taken),
		);
	if (!isTaken) return plan;
	const { pc } = reader;
	let calls = 0;
	reader.seek(-1);
	while (reader.next()) if (reader.op === HirOp.SuperCall) calls++;
	reader.seek(pc);
	if (calls < 2 && !sharesFields) return plan;
	const cells = [...variables, { slot, captured: 0 }];
	return { ...plan, variables: cells.sort((left, right) => left.slot - right.slot) };
}

/** The binding `operand` of the function of `reader` for one in it that has no use of it. */
function unread(reader: BodyReader, operand: number): OuterLocal {
	return {
		kind: "local",
		name: reader.bindingName(operand),
		local: operand < 0 ? LocalKind.variable : reader.localKind(operand),
		at: UNREAD_PLACE,
	};
}

/** Where the local is that an outer name stands for, unless an object has the name. */
function placeOf(answer: OuterAnswer): OuterPlace | undefined {
	const target = answer.kind === "dynamic" ? answer.target : answer;
	return target?.kind === "local" ? target.at : undefined;
}

/** What a function with the `BodyFlag` bits `flags` has of what it is to its class or object. */
function memberOf(
	member: FamilyMember | undefined,
	flags: number,
): FamilyMember | undefined {
	if (member === undefined) return undefined;
	const { constructorKind, home, brand, instance } = member;
	if (constructorKind === "derived") {
		const constructs = BodyFlag.superCall | BodyFlag.implicitConstructor;
		return (flags & constructs) !== 0
			? member
			: { ...member, instance: { position: instance!.position, fields: [] } };
	}
	if (constructorKind !== undefined) return member;
	const usesHome = (flags & BodyFlag.superProperty) !== 0;
	return usesHome || brand !== undefined
		? { home: usesHome ? home : undefined, brand }
		: undefined;
}

/** Whether the code of an `eval` in `written` gets something from the caller of that. */
function usesCaller(
	written: FunctionHir,
	{ answers, privates }: CodeSurroundings,
	names: NameTable,
): boolean {
	return (
		(written.body[Header.flags]! & BodyFlag.containsDirectEval) !== 0 ||
		freePrivateNames(written, names).size > privates.length ||
		answers.some(
			(answer) =>
				answer.kind === "caller" ||
				(answer.kind === "dynamic" &&
					(answer.target?.kind === "caller" ||
						answer.records.some(({ at }) => typeof at === "number"))),
		)
	);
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

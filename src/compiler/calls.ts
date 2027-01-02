import { FamilyAnalysis, OptionalRevisits } from "./analysis.ts";
import { BUILTINS, builtinIdentity, GLOBAL_FUNCTIONS, recordFields } from "./builtins.ts";
import { familyBytes, FRAME_BYTES, MOVE_BYTES, operationBytes } from "./code-size.ts";
import type { ContractOrigins, ContractTargets } from "./contracts.ts";
import {
	feedsLoop,
	firstArgument,
	isProtected,
	refusedCopies,
	varyingArguments,
} from "./copies.ts";
import type { CopyableBody } from "./copies.ts";
import { argumentUse, definedNames, Demands, MAX_FIELDS } from "./demand.ts";
import type { ArgumentUse, CarriedDemand, Demand, Hand } from "./demand.ts";
import { directEntryOf } from "./direct-entry.ts";
import type { DirectEntry } from "./direct-entry.ts";
import { isConstruct } from "./effects.ts";
import {
	accessedField,
	carriedFields,
	definedFieldName,
	isLiteral,
	ITERATED,
	iteratedFields,
	literalNames,
	namesKey,
} from "./fields.ts";
import { GETTER, getterReads } from "./getter-reads.ts";
import { CommonJSParameter, COMMONJS_WRAPPER } from "./graph.ts";
import {
	cellSlot,
	FamilyFlag,
	fillsReceiver,
	forEachValueOperand,
	hasFamilyFlag,
	isArrayIndex,
	isConstant,
	hasLoop,
	isBinary,
	isComparison,
	isSettledCell,
	LAST_OP,
	lacksFamilyFlag,
	Op,
} from "./ir.ts";
import type { FamilyIr, Signature } from "./ir.ts";
import { numberEntry } from "./kind-entry.ts";
import { asksKind, lateUse } from "./late-objects.ts";
import { describeLayouts } from "./layouts.ts";
import type { FamilyLayouts } from "./layouts.ts";
import { LOCKED_FUNCTIONS } from "./locked-members.generated.ts";
import { PASSED_NAMES, passedLiteral } from "./passed-literals.ts";
import { standsIn } from "./replaced-functions.ts";
import { runtime } from "./runtime-operations.ts";
import { numberAt } from "./turns.ts";
import { kindsByOperation } from "./types.ts";
import {
	DeclarationCaptures,
	Fate,
	SOURCE_ALTERNATIVES,
	SOURCE_PATH_LENGTH,
} from "./value-answers.ts";
import type { ValueSource, ValueSources } from "./value-answers.ts";
import { ANY, Type } from "./value-types.ts";
import { ViewReader } from "./view-places.ts";
import type { FamilyViews } from "./view-places.ts";
import { expectedView } from "./views.ts";

/**
 * Which function a call reaches, and what that function returns.
 *
 * Each declaration describes its own part once, from its optimized SSA: where the
 * callee of each call comes from, what it stores in bindings, exports and members, and
 * what its families return. Resolving a call walks those descriptions through the
 * modules they name. Most candidates are guesses that generated code checks: a store
 * this cannot see, or a prototype changed while the program runs, only makes the check
 * fail. The parts that no check covers, `exact` origins and results, hold for certain.
 */

/**
 * Where a value comes from: a root, a letter of `Root` before what it names, then each
 * step taken from it on a line of its own. One string per path, because paths are
 * mostly looked up and stored: `"fStore\nnew\n.at"` is a method of a new `Store`.
 */
export type Origin = string;

export const Root = {
	/** A candidate builtin by its path from the global object. */
	builtin: "#",
	/** A closure over a family of the module, or the family's own function. */
	function: "f",
	/** An object literal, by its place among those of its family, or CommonJS `exports`. */
	object: "o",
	/** The CommonJS `module` object. */
	module: "m",
	/** The value of a CommonJS `require` of a literal specifier. */
	require: "r",
	/** An imported name, a tab, and the specifier. */
	import: "i",
	namespace: "n",
	/** A top-level binding of the module, by its cell. */
	slot: "s",
	/** Whatever the module stores under this member name, for an object nothing is known of. */
	member: "u",
	/**
	 * Whatever the program stores as a function under this name, for a method whose other origins
	 * lead nowhere.
	 */
	method: "d",
} as const;
type RootLetter = (typeof Root)[keyof typeof Root];

/** `new` for an instance the value constructs, `()` for what a call of it gives, or a member. */
export type Step = "new" | "()" | `.${string}`;

/** What a value can be besides an object of the origins that are known of it, as bits. */
export const Gap = {
	/** `null`, `undefined` or `false`. */
	unset: 1,
	/** Certainly something else that is no object, such as a number. */
	other: 2,
	/** Something of which nothing is known. */
	unknown: 4,
} as const;

export const EXPORTS: Origin = `${Root.object}exports`;

export function stepOf(origin: Origin, next: Step): Origin {
	return `${origin}\n${next}`;
}

/** The root of an origin, which is all of it when no step follows. */
export function rootOf(origin: Origin): Origin {
	const end = origin.indexOf("\n");
	return end < 0 ? origin : origin.slice(0, end);
}

/** The imported name and specifier an import root names. */
export function importOf(root: Origin): readonly [imported: string, specifier: string] {
	const tab = root.indexOf("\t");
	return [root.slice(1, tab), root.slice(tab + 1)];
}

/**
 * The kinds a result can have, as `Type` bits, and those of the fields of an object
 * nothing else refers to yet. A field is listed only while the object defines it itself.
 * `view` is the `TypedArrayKind` it most likely is, a guess that each access checks.
 */
export interface ResultFact {
	readonly kinds: number;
	readonly fields?: Readonly<Record<string, number>>;
	readonly view?: number;
}

/** The family's own result facts and the callees whose results contribute to them. */
export interface FamilyResult extends ResultFact {
	/** Callees whose results it returns unread. */
	readonly calls?: ReadonlyArray<Origin>;
	/** Classes whose new instances it returns. */
	readonly constructs?: ReadonlyArray<Origin>;
	/** Callees whose results it uses before returning them, so only their kinds hold. */
	readonly reads?: ReadonlyArray<Origin>;
	/**
	 * Every path returns an object literal of plain data properties that nothing else
	 * reads or writes, or the result of one of `calls` as it is, all of functions in the
	 * module. So a private entry can return the fields alone, as long as those functions make
	 * a record too.
	 */
	readonly record?: MadeRecord;
}

export interface MadeRecord {
	/** The machine code of an entry that returns the fields, by estimate. */
	readonly bytes: number;
	/** All of its literals have the same names in the same order: that of `fields`. */
	readonly alike?: true;
	/** How many parameters such an entry takes, unless the family needs an argument vector. */
	readonly parameters?: number;
	/** Per field of its literals: the parameters that have to be Numbers for it to be one. */
	readonly numbers?: Readonly<Record<string, ParameterSet>>;
}

/**
 * An object literal of plain data properties that some paths return and that nothing else gets.
 * The others may return anything. So a private entry can return either the fields or a value,
 * and tell which.
 */
export interface PartialRecord {
	/** In the order of the literal. */
	readonly names: ReadonlyArray<string>;
	/** The machine code of such an entry, by estimate. */
	readonly bytes: number;
	/** How many parameters it takes, unless the family needs an argument vector. */
	readonly parameters?: number;
}

/** What a call's own family does with the result, so that nothing else becomes a dependency. */
export interface ConsumedResult {
	readonly kinds?: true;
	/** It indexes the result or reads its length. */
	readonly view?: true;
	readonly fields?: ReadonlyArray<string>;
	/**
	 * The other names it reads of the result. Reading one the object doesn't define itself
	 * may run a getter, which gets the object and can change any of its fields. So the kinds
	 * of `fields` hold only while the object defines every name that is read.
	 */
	readonly others?: ReadonlyArray<string>;
	/**
	 * The fields that are all it asks of the result, apart from what `hands` do. A call whose
	 * callee the language doesn't fix hands its result to no other one.
	 */
	readonly demand?: Demand;
	/** The calls that get the result too: the function each calls, and as which argument. */
	readonly hands?: ReadonlyArray<readonly [callee: Origin, argument: number]>;
	/** Some path needs the object itself, which takes all of its fields to make there. */
	readonly whole?: true;
	/** It also asks what kind of value it got, which the fields alone don't tell. */
	readonly tested?: true;
	/** A name of its `demand` that the object lacks reads as `undefined`, unless all have it. */
	readonly closed?: true;
	/**
	 * It only returns the result, so its own entry for fields asks for those that its callers
	 * ask of it.
	 */
	readonly returned?: true;
	/**
	 * A handler may run when the call throws. The call then ends its block, so nothing after it
	 * there can read a second field that an entry returns.
	 */
	readonly handled?: true;
	/** A loop of the family makes the call that has a `demand` again. */
	readonly repeats?: true;
}

/** The calls of a family that ask the same: one callee, and one use of its result. */
export interface CallRequest {
	readonly callee: ReadonlyArray<Origin>;
	/** The language fixes the callee, so only its result and its body are asked for. */
	readonly exact?: true;
	/** The loaded callee follows this exact origin and still supplies its own environment. */
	readonly certain?: true;
	/** They are a `new` of the callee, which can only take a copy of its body. */
	readonly constructs?: true;
	/** They are reads of a property that may run a getter, which can only take a copy of its body. */
	readonly reads?: true;
	/** The named method follows the arguments received at known local calls. */
	readonly receiverGuess?: true;
	readonly consumes?: ConsumedResult;
	/**
	 * Per argument: the parameters of the calling family that have to be Numbers for it to
	 * be one, or `NEVER`. Left out when that says nothing about any argument.
	 */
	readonly numbers?: ReadonlyArray<ParameterSet>;
	/** Per argument: the record it is, or null. Left out when no argument is one. */
	readonly records?: ReadonlyArray<PassedRecord | null>;
	/** Per argument that is a function which the family makes there: the parameter and its name. */
	readonly makes?: ReadonlyArray<readonly [parameter: number, family: string]>;
	/** None of its calls can take a copy of the callee's body, so none depends on it. */
	readonly kept?: true;
	/** The parameters that get a constant from none of the calls that can. */
	readonly varying?: ParameterSet;
	/** A loop of the family repeats one of the calls that can, or works on what a `new` makes. */
	readonly repeated?: true;
}

/**
 * An argument that a caller can pass by its fields: a literal of data properties
 * with those names, which the caller itself only reads, writes and passes to such calls, one
 * of its own parameters when that comes by its fields, or the result of a call. That is one
 * when its function makes a record and all the other calls that get it take fields.
 */
export type PassedRecord =
	| {
			readonly names: ReadonlyArray<string>;
			/** Per name, like the `numbers` of a request. Left out when none may be a Number. */
			readonly numbers?: ReadonlyArray<ParameterSet>;
			/** It is one literal with these names in this order, which only this call gets. */
			readonly sole?: true;
			/** An object without any other name, as `isMissing` in `fields.ts` has it. */
			readonly closed?: true;
	  }
	| { readonly parameter: number }
	/** The requests of the family whose results it can be. */
	| { readonly made: ReadonlyArray<number> };

/**
 * The objects that a family may get as arguments and that it needs itself on some paths only, or
 * on none in case `ArgumentUses` has no `bytes` for them.
 */
export interface ReceivedRecords {
	readonly parameters: ReadonlyArray<{
		readonly parameter: number;
		/** The names that it reads. */
		readonly names: ReadonlyArray<string>;
		/** Some path needs the object itself. Left out when it does nothing but read those. */
		readonly needed?: true;
	}>;
	/** The machine code of an entry that makes them from their fields, by estimate. */
	readonly bytes: number;
	/** How many parameters the family has. */
	readonly count: number;
}

/** What a family does with its arguments. */
export interface ArgumentUses {
	/** Per parameter, null when the family may keep an object it gets there. */
	readonly parameters: ReadonlyArray<ParameterUse | null>;
	/**
	 * The machine code of an entry that takes the fields of some of them, by estimate. Left
	 * out when the family can't have one.
	 */
	readonly bytes?: number;
}

export interface ParameterUse extends Omit<ArgumentUse, "calls"> {
	readonly calls?: ReadonlyArray<readonly [callee: Origin, argument: number]>;
}

/**
 * A function with more parameters than this gets no entry of its own convention. One that
 * takes records apart can get more arguments.
 */
export const SIGNATURE_PARAMETERS = 4;
/** The same for one that makes the objects again which it gets the fields of. */
const RECEIVED_PARAMETERS = 8;

/** Parameters of a family, a bit each, and then the fields it reads of some: `readFields`. */
export type ParameterSet = number;
/** The set of a value that is no Number whatever the parameters are. */
export const NEVER: ParameterSet = -1;

/** What a family's code saves once some of its parameters are known to be Numbers. */
export interface NumericUse {
	readonly parameters: number;
	/** The operations of its body that leave code behind, which a second copy repeats. */
	readonly operations: number;
	/** Its machine code, by estimate, when every parameter that can make a difference is a Number. */
	readonly bytes: number;
	/** The parameters that conversions read, each set in no particular order. */
	readonly converts: ReadonlyArray<ParameterSet>;
	/** Those of `converts` that a loop repeats. Left out when none does. */
	readonly loops?: ReadonlyArray<ParameterSet>;
	/** The parameters that have to be Numbers for every result to be one. */
	readonly returns?: ParameterSet;
}

/**
 * Per request of a family, those for callbacks last, the operations in its optimized SSA
 * that make the call. They stay with that SSA: an outline holds what other modules or a
 * later build may ask.
 */
export type CallSites = ReadonlyArray<ReadonlyArray<number>>;

/** What one declaration, or a whole module, stores where other code can read it. */
export interface CallDefinitions {
	/** Per cell: where its value comes from, and whether it holds that for certain. */
	readonly slots: ReadonlyArray<readonly [slot: number, value: Found, exact: boolean]>;
	readonly members: ReadonlyArray<readonly [object: Origin, name: string, value: Found]>;
	/**
	 * The `Gap` of what is stored or returned, by the steps from an object, a function or a slot
	 * to it. Without steps it is that of the slot itself.
	 */
	readonly gaps?: ReadonlyArray<
		readonly [from: Origin, gap: number, steps: ReadonlyArray<Step>]
	>;
	/** Per class: the class it extends. */
	readonly parents: ReadonlyArray<readonly [family: string, parent: Origin]>;
	/** Per member name: the instances stored under it. */
	readonly instances: ReadonlyArray<readonly [name: string, value: Found]>;
	/** Per member name: the functions stored under it, whatever object has the member. */
	readonly methods: ReadonlyArray<readonly [name: string, value: Found]>;
	/** Per function whose calls give a value of its own: where that comes from. */
	readonly returns: ReadonlyArray<readonly [family: string, value: Found]>;
}

/** The object that a method is called on, or the prototype of that. */
export type MemberPlace = "receiver" | "prototype";

/** A family's part of its declaration's description. */
export interface FamilyCalls {
	readonly numberEntry?: Signature;
	readonly direct?: DirectEntry;
	/** A class constructor, which a call without `new` never enters. */
	readonly needsNew?: true;
	/** As `fillsReceiver` says. */
	readonly fills?: true;
	/** Which object has it where a call reads it as a member, when the module stores it in one. */
	readonly place?: MemberPlace;
	/** It runs direct `eval`, which can store to any binding of the module. */
	readonly evaluates?: true;
	readonly requests?: ReadonlyArray<CallRequest>;
	/**
	 * What builtins ask of the callbacks it passes them. No call here depends on the answer,
	 * since a builtin finds the entries of a callback through its definition row.
	 */
	readonly callbacks?: ReadonlyArray<CallRequest>;
	readonly result?: FamilyResult;
	/** Left out when `result` has a `record` whose literals are alike, which says more. */
	readonly partial?: PartialRecord;
	/** In a class without a parent: the fields each instance has once constructed. */
	readonly instance?: Readonly<Record<string, number>>;
	readonly numeric?: NumericUse;
	readonly arguments?: ArgumentUses;
	readonly received?: ReceivedRecords;
	/** Where it puts typed arrays and takes them from, in a module that can make one. */
	readonly views?: FamilyViews;
	/** The fields of the objects it makes and of those it gets. */
	readonly layouts?: FamilyLayouts;
	/** Named reads that most likely find their data on an ordinary prototype. */
	readonly inheritedReads?: ReadonlyArray<string>;
	/** Its body, when a caller can gain by a copy of it. */
	readonly copy?: CopyableBody;
	/** The same for a caller that makes a function which the body calls, as `runs` has it. */
	readonly runner?: CopyableBody;
	/** In the family that stands for the declaration. */
	readonly definitions?: CallDefinitions;
}

/** More origins than are worth following, which leaves a value without a candidate. */
export const SEVERAL = "several";
/** Every origin a value is known to have, which may leave out ones nothing is known of. */
export type Found = ReadonlyArray<Origin> | typeof SEVERAL;

const NONE: ReadonlyArray<Origin> = [];
const GUARDED_ALTERNATIVES = 4;

/** What describing a family finds for the callee of one call. */
export type CalleeFound =
	/** The one function the language fixes. */
	| "exact"
	/** The one function the value holds on every path: a closure, or a binding stored once. */
	| "certain"
	/** Origins to resolve. */
	| "origins"
	/** More origins than it follows. */
	| "several"
	/** None at all. */
	| "none"
	/** A construction that no copy can take. */
	| "refused";

type CallObserver = (ir: FamilyIr, call: number, found: CalleeFound) => void;

let observer: CallObserver | undefined;

/** Diagnostic mode: tells what the callee of every described call comes to from now on. */
export function observeCalls(observe: CallObserver | undefined): void {
	observer = observe;
}

type ResultObserver = (
	ir: FamilyIr,
	outcome:
		| "passed private call"
		| "passed read call"
		| "unproven callee"
		| "unsupported return"
		| "unrestricted return"
		| "undefined only"
		| "no returning path",
	value?: number,
) => void;

let resultObserver: ResultObserver | undefined;

/** Diagnostic mode: reports why a result is dropped or how it gains a call edge. */
export function observeResults(observe: ResultObserver | undefined): void {
	resultObserver = observe;
}

export function join(left: Found, right: Found): Found {
	if (left === SEVERAL || right === SEVERAL) return SEVERAL;
	if (left.length === 0 || left === right)
		return right.length > GUARDED_ALTERNATIVES ? SEVERAL : right;
	if (right.length === 0) return left.length > GUARDED_ALTERNATIVES ? SEVERAL : left;
	const joined = [...left];
	for (const origin of right) if (!joined.includes(origin)) joined.push(origin);
	return joined.length > GUARDED_ALTERNATIVES ? SEVERAL : joined;
}

/** Whether a value is the function whose body has it, which a named expression calls itself by. */
function isRunningFunction(ir: FamilyIr, value: number): boolean {
	return ir.op[value] === Op.Invocation && ir.a[value] === 1;
}

/** The root for `name`, or nothing for a name that holds what separates the parts of an origin. */
function rooted(letter: RootLetter, name: string): ReadonlyArray<Origin> {
	return name.includes("\n") ? NONE : [letter + name];
}

function imported(specifier: string, name: string): ReadonlyArray<Origin> {
	return name.includes("\t") ? NONE : rooted(Root.import, `${name}\t${specifier}`);
}

function step(found: Found, next: Step): Found {
	if (found === SEVERAL || found.length === 0 || next.includes("\n")) return NONE;
	const [only] = found;
	if (found.length === 1) return isLongest(only!) ? NONE : [stepOf(only!, next)];
	return found
		.filter((origin) => !isLongest(origin))
		.map((origin) => stepOf(origin, next));
}

function isLongest(origin: Origin): boolean {
	let steps = 0;
	for (let at = origin.indexOf("\n"); at >= 0; at = origin.indexOf("\n", at + 1)) steps++;
	return steps >= SOURCE_PATH_LENGTH;
}

/** The origin of a value that can have no other. */
function onlyOrigin(found: Found): Origin | undefined {
	return found !== SEVERAL && found.length === 1 ? found[0] : undefined;
}

/** The families of one top-level declaration, by name, and the family creating each closure. */
export type Declaration = ReadonlyMap<string, DeclaredFamily>;

export interface DeclaredFamily {
	readonly ir: FamilyIr;
	readonly owner: string | null;
	readonly revisits: OptionalRevisits;
}

/** What the reader keeps about one family of the declaration. */
interface Body {
	readonly name: string;
	readonly ir: FamilyIr;
	/** The family that creates it, whose capture vector it reads. */
	readonly owner: string | null;
	readonly origins: Map<number, Found>;
	exactOrigins?: Map<number, Origin | undefined>;
	parameterOrigins?: Map<number, Found>;
	builtins?: Map<number, string>;
	/** A literal's place among those of its family, which edits elsewhere in it leave alone. */
	readonly literals: Map<number, number>;
	sources?: ValueSources;
	/** Its call operations. */
	readonly calls: Array<number>;
	evaluates: boolean;
}

interface LocalCall {
	readonly body: Body;
	readonly site: number;
}

interface Store {
	readonly body: Body;
	readonly object: number;
	readonly value: number;
}

/** A store to a numbered cell, `assigned` when it is not what initializes the cell. */
interface CellStore extends Store {
	readonly slot: number;
	readonly assigned: boolean;
}

interface Description {
	readonly calls: { -readonly [Part in keyof FamilyCalls]: FamilyCalls[Part] };
	readonly sites: CallSites;
}

/**
 * Describes the calls of one declaration, by family. `getters` has the names that its
 * module gives a getter.
 */
export function describeCalls(
	declaration: Declaration,
	getters: ReadonlyArray<string> = [],
): Map<string, { readonly calls: FamilyCalls; readonly sites: CallSites }> & {
	readonly contractOrigins: ContractOrigins;
	/** The functions that a call gets where the declaration makes them. */
	readonly passed: ReadonlySet<string>;
} {
	const reader = new CallOrigins(declaration);
	const described = new Map<string, Description>();
	const requested: Array<CallRequest> = [];
	for (const body of reader.bodies) {
		const { ir } = body;
		const isClass = ir.classConstructor !== undefined;
		const { revisits } = declaration.get(body.name)!;
		const analysis = FamilyAnalysis.begin(ir, "calls", revisits);
		const uses = argumentsOf(body, analysis, revisits);
		const returns = new Returns(analysis);
		const passedOn = isClass ? NO_CALLS : callsPassedOn(analysis, returns);
		const numbersIn = new NumberNeeds(analysis, body.name, uses, revisits);
		const numeric = numericUseOf(body, analysis, numbersIn);
		const views = new ViewReader(
			ir,
			() => analysis.sources,
			(value) => reader.contextIdentity(body, value),
		);
		const { requests, sites } = requestsOf(
			reader,
			body,
			analysis,
			uses,
			numbersIn,
			numeric !== undefined && (numeric.converts.length > 0 || numeric.returns! > 0),
			passedOn,
			revisits,
			views,
			getters,
		);
		const result = isClass
			? undefined
			: (suspendedResult(ir) ??
				resultOf(reader, body, analysis, returns, passedOn, numbersIn, revisits));
		const partial =
			isClass || result?.record?.alike ? undefined : partialRecord(body, analysis);
		const instance = isClass ? instanceOf(analysis) : undefined;
		const received = receivedRecords(body, analysis, uses);
		const places = views.describe(sites);
		const layouts = describeLayouts(
			analysis,
			(value) => reader.originOf(body, value),
			(literal) => reader.literalOrigin(body, literal),
		);
		analysis.handOver();
		const passed = callbacksOf(reader, body, revisits);
		const callbacks = passed.map(({ request }) => request);
		const direct = directEntryOf(ir);
		const specialized = body.evaluates ? undefined : numberEntry(ir, direct);
		const numericResult = result?.calls === undefined && result?.kinds === Type.number;
		const calls: Description["calls"] = {
			...(specialized === undefined
				? {}
				: {
						numberEntry: { ...specialized, returns: numericResult ? Type.number : ANY },
					}),
			...(direct === undefined ? {} : { direct }),
			needsNew: isClass ? true : undefined,
			fills: !body.evaluates && fillsReceiver(ir) ? true : undefined,
			place: reader.placeOf(body),
			evaluates: body.evaluates ? true : undefined,
			requests: requests.length > 0 ? requests : undefined,
			callbacks: callbacks.length > 0 ? callbacks : undefined,
			result,
			partial,
			instance,
			numeric,
			arguments: uses,
			received,
			views: places,
			layouts,
			copy: undefined,
			definitions: undefined,
		};
		described.set(body.name, {
			calls,
			sites: [...sites, ...passed.map(({ at }) => [at])],
		});
		for (const request of requests) requested.push(request);
		for (const request of callbacks) requested.push(request);
	}
	const inherited = reader.inheritedData(described.values());
	if (inherited.size > 0) {
		for (const body of reader.bodies) {
			const names = [...inherited].filter((name) => body.ir.names.includes(name));
			if (names.length > 0) described.get(body.name)!.calls.inheritedReads = names;
		}
	}
	const definitions = reader.definitions(requested);
	const [first] = described.values();
	if (definitions !== undefined && first !== undefined)
		first.calls.definitions = definitions;
	for (const [name, { calls }] of described)
		if (Object.values(calls).every((part) => part === undefined)) described.delete(name);
	const contractOrigins: ContractOrigins = (ir, site, revisits) =>
		reader.contractAt(ir, site, revisits);
	const passed = new Set(
		requested.flatMap(({ makes = [] }) => makes.map(([, family]) => family)),
	);
	return Object.assign(described, { contractOrigins, passed });
}

/** The runtime operations that move, store or create what a call may reach. */
const Runtime = {
	assignContext: runtime("assignContext"),
	classLink: runtime("classLink"),
	cloneObject: runtime("cloneObject"),
	literalDefine: runtime("literalDefine"),
	construct: runtime("construct"),
	constructIterable: runtime("constructIterable"),
	constructSpread: runtime("constructSpread"),
	copyContext: runtime("copyContext"),
	defineField: runtime("defineField"),
	definePropertyFields: runtime("definePropertyFields"),
	defineMethod: runtime("defineMethod"),
	defineGetter: runtime("defineGetter"),
	defineSetter: runtime("defineSetter"),
	definePrivate: runtime("definePrivate"),
	directEval: runtime("directEval"),
	initializeContext: runtime("initializeContext"),
	loadPrivate: runtime("loadPrivate"),
	newContext: runtime("newContext"),
	privateName: runtime("privateName"),
	readContext: runtime("readContext"),
	requireThis: runtime("requireThis"),
	sloppyThis: runtime("sloppyThis"),
	storePrivate: runtime("storePrivate"),
	superConstruct: runtime("superConstruct"),
	superConstructIterable: runtime("superConstructIterable"),
	superConstructSpread: runtime("superConstructSpread"),
	superGet: runtime("superGet"),
} as const;

/** Compact receivers can supply array or string length and function metadata outside their shape. */
const EXOTIC_OWN_NAMES: ReadonlySet<string> = new Set([
	"length",
	"name",
	"prototype",
	"caller",
	"arguments",
]);

const DESCRIPTOR = BUILTINS.find(
	({ record }) => record?.operation === "definePropertyFields",
)!.record!;

/** The operations `#file` handles. The scan over all others stays small, so V8 compiles it once. */
const FILED = new Uint8Array(LAST_OP + 1);
for (const op of [
	Op.Call,
	Op.CallValue,
	Op.CallMethod,
	Op.GetNamed,
	Op.Global,
	Op.SetNamed,
	Op.SetNamedSloppy,
	Op.Object,
	Op.ModuleInitialize,
	Op.ModuleAssign,
	Op.Runtime,
])
	FILED[op] = 1;

/**
 * Where a cycle is cut, the best places first. A step from a value takes all that the value
 * has, and one from a cut only what that has without steps. So a cycle is cut at its cells,
 * at its joins when it has no cell, and at every value when it has neither.
 */
const Cut = { cell: 0, join: 1, value: 2 } as const;

/** A value, or a cell by its stores, as a search follows it. */
interface Followed {
	readonly from:
		| { readonly body: Body; readonly value: number }
		| {
				readonly stores: ReadonlyArray<Store>;
				/** Whether it is the `this` of a method, which the objects of the stores hold. */
				readonly receives: boolean;
		  };
	/** Where its value can come from. Only a value has them. */
	sources: ReadonlyArray<ValueSource>;
	/** The next of its sources or stores, and what the one before it still waits for. */
	next: number;
	waiting: Wait | undefined;
	/** How many the search had begun before it, or `UNBEGUN`. */
	place: number;
	/** The place of the earliest begun one that it leads to, or `SETTLED`. */
	lowest: number;
	/** What it found, without all that the unfinished ones it read still add. */
	found: Found;
	/** The unfinished ones whose origins are all its own too. */
	reads: Array<Followed>;
	/** Whether a step was left out, since what it is taken from isn't finished. */
	skipped: boolean;
	/** Whether what it found is its answer. */
	finished: boolean;
}

const UNBEGUN = -1;
/** Above every place: it leads to nothing that is unfinished. */
const SETTLED = Infinity;

/** What has to be followed first, and what its reader takes from it when that isn't all. */
interface Wait {
	readonly on: Followed;
	readonly take: Take | undefined;
}
type Take = (found: Found) => Found | Wait;

function isWait(part: Found | Wait): part is Wait {
	return typeof part === "object" && "on" in part;
}

/** What was followed to answer one question. */
interface Search {
	readonly values: Map<Body, Map<number, Followed>>;
	readonly cells: Map<ReadonlyArray<Store>, Followed>;
	/** The unfinished ones, in the order in which they were met. */
	readonly begun: Array<Followed>;
	/** Whether its answers hold for every reader. */
	readonly keeps: boolean;
	readonly quota: Quota | undefined;
	/** The search that this is a part of, whose finished ones it reads. */
	readonly outer: Search | undefined;
}

interface Quota {
	readonly revisits: OptionalRevisits;
	readonly joinsRead: Set<Body>;
	exhausted: boolean;
}

function newSearch(keeps: boolean, quota?: Quota, outer?: Search): Search {
	return { values: new Map(), cells: new Map(), begun: [], keeps, quota, outer };
}

function cutOf({ from }: Followed): number {
	if ("stores" in from) return from.receives ? Cut.join : Cut.cell;
	return from.body.ir.op[from.value] === Op.Phi ? Cut.join : Cut.value;
}

/** What a search that `search` is a part of finished. */
function finishedOutside(
	search: Search,
	look: (outer: Search) => Followed | undefined,
): Followed | undefined {
	for (let at = search.outer; at !== undefined; at = at.outer) {
		const found = look(at);
		if (found?.finished) return found;
	}
	return undefined;
}

const PROTOTYPE = "\n.prototype";

function unbegun(from: Followed["from"]): Followed {
	return {
		from,
		sources: [],
		next: 0,
		waiting: undefined,
		place: UNBEGUN,
		lowest: SETTLED,
		found: NONE,
		reads: [],
		skipped: false,
		finished: false,
	};
}

/** What a method stored on `objects` gets as `this`: for a prototype, an instance. */
function receiversOn(objects: Found): Found {
	if (objects === SEVERAL || !objects.some((origin) => origin.endsWith(PROTOTYPE)))
		return objects;
	const receivers = objects.map((origin) =>
		origin.endsWith(PROTOTYPE)
			? stepOf(origin.slice(0, -PROTOTYPE.length), "new")
			: origin,
	);
	return [...new Set(receivers)];
}

/** Adds `found`, which `reader` read as a whole, to what that has. */
function joinRead({ from, found: known }: Followed, found: Found): Found {
	return join(known, "stores" in from && from.receives ? receiversOn(found) : found);
}

/** Gives each of `cycle` what the ones it read have, which can lead back to itself. */
function shareFound(cycle: ReadonlyArray<Followed>): void {
	const readers = new Map<Followed, Array<Followed>>();
	for (const node of cycle)
		for (const read of node.reads) {
			const known = readers.get(read);
			if (known === undefined) readers.set(read, [node]);
			else known.push(node);
		}
	const pending = new Set(cycle);
	for (const node of pending) {
		pending.delete(node);
		for (const reader of readers.get(node) ?? []) {
			const found = joinRead(reader, node.found);
			if (found.length === reader.found.length) continue;
			reader.found = found;
			pending.add(reader);
		}
	}
}

/** The object that a method of a class is stored on, as a key. */
const homeOf = ({ body, object }: Store): string => `${object} ${body.name}`;

/** The function that a class stores, by name. */
function functionStored({ body: { ir }, value }: Store): string | undefined {
	return ir.op[value] === Op.Closure ? ir.closures[ir.a[value]!] : undefined;
}

/** Reads the origins of values across the families of one declaration. */
class CallOrigins {
	readonly bodies: ReadonlyArray<Body>;
	readonly #byName = new Map<string, Body>();
	readonly #captures = new DeclarationCaptures(this.#byName, (body) =>
		this.#sourcesOf(body),
	);
	#search = newSearch(true);
	/** What the cells have that a search finished. */
	readonly #cells = new Map<ReadonlyArray<Store>, Found>();
	#namedStores = 0;
	readonly #stores = new Map<string, Array<Store>>();
	/** The accessors that object literals and `Object.defineProperty` give a name. */
	readonly #getters: Array<Store & { readonly name: string }> = [];
	/** Those of classes. */
	readonly #classGetters: Array<Store & { readonly name: string }> = [];
	readonly #classMethods: Array<Store> = [];
	readonly #prototypeData = new Set<string>();
	readonly #ownDescriptorData = new Set<string>();
	/** The names that a class has a setter for. */
	readonly #setters = new Set<string>();
	/** Per function that a class has as a method or an accessor: the object it is stored on. */
	#homes: ReadonlyMap<string, string> | undefined;
	#contexts: ReadonlyArray<CellStore> | undefined;
	readonly #contextWriters = new Set<Body>();
	#contextStoresCount = 0;
	readonly #slots: Array<CellStore> = [];
	readonly #privates: Array<Store & { key: number }> = [];
	readonly #parents: Array<Store> = [];
	/** The values that a copy of `object` gets under the names that it may have had. */
	readonly #overrides: Array<Store & { readonly name: string }> = [];
	#contextCells: ReadonlyMap<string, ReadonlyArray<CellStore>> | undefined;
	#privateCells: ReadonlyMap<Origin, ReadonlyArray<Store>> | undefined;
	#links: ReadonlyMap<Origin, Store> | undefined;
	#methodStores: Map<Body, Array<Store>> | undefined;
	#prototypes: Set<Origin> | undefined;
	#exactContexts: ReadonlyMap<string, ReadonlyArray<CellStore>> | null | undefined;
	#calledCells: ReadonlySet<string> | undefined;
	#callers: ReadonlyMap<string, ReadonlyArray<LocalCall>> | undefined;
	#instances: ReadonlyMap<string, ReadonlyArray<Store>> | undefined;

	constructor(declaration: Declaration) {
		for (const [name, { ir, owner }] of declaration)
			this.#byName.set(name, {
				name,
				ir,
				owner,
				origins: new Map(),
				literals: new Map(),
				calls: [],
				evaluates: false,
			});
		this.bodies = [...this.#byName.values()];
		for (const body of this.bodies) this.#collect(body);
	}

	contractAt(
		ir: FamilyIr,
		site: number,
		revisits: OptionalRevisits,
	): ContractTargets | undefined {
		const body = this.#byName.get(ir.name);
		if (body?.ir !== ir || !revisits.spend()) return undefined;
		const op = ir.op[site]!;
		if (op === Op.Call) {
			const ref = ir.callees[ir.a[site]!]!;
			if (ref.kind === "import" && isBuiltin(ref.specifier)) return undefined;
			const named = calledFamily(ir, site);
			return named === undefined ? undefined : [named];
		}
		const first = ir.operands[ir.b[site]!]!;
		let value: number;
		switch (op) {
			case Op.GetNamed:
				if (ir.names[ir.b[site]!] !== "prototype") return undefined;
				value = ir.a[site]!;
				break;
			case Op.CallValue:
			case Op.CallMethod:
				value = ir.a[site]!;
				break;
			case Op.GuardedCallValue:
			case Op.GuardedCallMethod:
				value = first;
				break;
			case Op.Runtime:
				if (!isConstruct(ir, site)) return undefined;
				value = first;
				break;
			default:
				return undefined;
		}

		const found = this.#exactOrigins(body, value, revisits);
		if (found === SEVERAL || found.length === 0) return undefined;
		const origin = onlyOrigin(found);
		if (
			(op === Op.Runtime || op === Op.GetNamed) &&
			origin?.startsWith(Root.function) &&
			this.#byName.get(origin.slice(1))?.ir.classConstructor !== undefined
		)
			return Object.assign([...found], { classPrototype: true as const });
		return op === Op.GetNamed ? undefined : found;
	}

	/**
	 * What a read of `name` asks for that may run a getter: the code of a class mostly reads its
	 * own objects, and any other code asks for all that have the name. That code most likely finds
	 * a field where something stores one by the name, instead of a setter taking what is stored.
	 */
	gettersFor(body: Body, name: string): ReadonlyArray<Origin> {
		const homes = (this.#homes ??= this.#findHomes());
		let within: Body | undefined = body;
		while (within !== undefined && !homes.has(within.name))
			within = within.owner === null ? undefined : this.#byName.get(within.owner);
		const home = within && homes.get(within.name);
		const own = this.#classGetters.flatMap((getter) =>
			home !== undefined && getter.name === name && homeOf(getter) === home
				? (functionStored(getter) ?? [])
				: [],
		);
		if (own.length > 0) return own.map((family): Origin => `${Root.function}${family}`);
		return this.#stores.has(name) && !this.#setters.has(name)
			? NONE
			: rooted(Root.method, GETTER + name);
	}

	#findHomes(): ReadonlyMap<string, string> {
		const homes = new Map<string, string>();
		const stores = [...this.#classGetters, ...this.#classMethods];
		for (const store of stores) {
			const family = functionStored(store);
			if (family !== undefined) homes.set(family, homeOf(store));
		}
		return homes;
	}

	/** Files every store of a family under what it stores to, and lists its calls. */
	#collect(body: Body): void {
		const { op, length } = body.ir;
		for (let index = 0; index < length; index++)
			if (FILED[op[index]!] === 1) this.#file(body, index);
	}

	#store(name: string, body: Body, object: number, value: number): void {
		this.#namedStores++;
		const known = this.#stores.get(name);
		const entry = { body, object, value };
		if (known === undefined) this.#stores.set(name, [entry]);
		else known.push(entry);
	}

	#override(body: Body, copy: number, key: number, value: number): void {
		const { ir } = body;
		if (ir.op[copy] !== Op.Runtime || ir.a[copy] !== Runtime.cloneObject) return;
		const name = stringAt(ir, key);
		const object = ir.operands[ir.b[copy]!]!;
		if (name !== undefined) this.#overrides.push({ body, object, name, value });
	}

	#file(body: Body, index: number): void {
		const { ir } = body;
		const { operands } = ir;
		const op = ir.op[index]!;
		switch (op) {
			case Op.Call:
			case Op.CallValue:
			case Op.CallMethod:
				body.calls.push(index);
				this.#fileDefined(body, index);
				break;
			case Op.GetNamed:
			case Op.Global: {
				const name = ir.names[op === Op.GetNamed ? ir.b[index]! : ir.a[index]!]!;
				const path =
					op === Op.GetNamed
						? builtinMemberPath(ir, ir.a[index]!, name)
						: `${GLOBAL_FUNCTIONS}.${name}`;
				if (path !== undefined && builtinIdentity(path) !== undefined)
					(body.builtins ??= new Map()).set(index, path);
				break;
			}
			case Op.SetNamed:
			case Op.SetNamedSloppy:
				this.#store(ir.names[ir.b[index]!]!, body, ir.a[index]!, ir.c[index]!);
				break;
			case Op.Object: {
				const start = ir.b[index]!;
				body.literals.set(index, body.literals.size);
				ir.literals[ir.a[index]!]!.forEach(({ kind, name }, entry) => {
					const value = operands[start + entry]!;
					if (kind === "data") this.#store(name, body, index, value);
					else if (kind === "getter")
						this.#getters.push({ body, object: index, name, value });
				});
				break;
			}
			case Op.ModuleInitialize:
			case Op.ModuleAssign: {
				const start = ir.b[index]!;
				const assigned = op === Op.ModuleAssign;
				this.#slots.push({
					body,
					object: index,
					slot: cellSlot(numberAt(ir, operands[start]!)),
					value: operands[start + (assigned ? 2 : 1)]!,
					assigned,
				});
				break;
			}
			case Op.Runtime: {
				const start = ir.b[index]!;
				const first = operands[start]!;
				const second = operands[start + 1]!;
				const third = operands[start + 2]!;
				switch (ir.a[index]) {
					case Runtime.defineMethod:
					case Runtime.defineField: {
						const name = stringAt(ir, second);
						if (name !== undefined) this.#store(name, body, first, third);
						this.#override(body, first, second, third);
						if (ir.a[index] === Runtime.defineMethod)
							this.#classMethods.push({ body, object: first, value: third });
						break;
					}
					case Runtime.definePropertyFields: {
						const name = stringAt(ir, second);
						if (name === undefined) break;
						const recipe = numberAt(ir, third);
						if (recordFields(DESCRIPTOR, recipe < 0 ? ~recipe : recipe).includes("value"))
							this.#fileDescriptorData(ir, first, name);
						break;
					}
					case Runtime.defineGetter: {
						const name = stringAt(ir, second);
						if (name !== undefined)
							this.#classGetters.push({ body, object: first, name, value: third });
						break;
					}
					case Runtime.defineSetter: {
						const name = stringAt(ir, second);
						if (name !== undefined) this.#setters.add(name);
						this.#classMethods.push({ body, object: first, value: third });
						break;
					}
					case Runtime.definePrivate:
					case Runtime.storePrivate:
						this.#privates.push({ body, object: first, key: second, value: third });
						break;
					case Runtime.initializeContext:
					case Runtime.assignContext:
						this.#contextWriters.add(body);
						this.#contextStoresCount++;
						break;
					case Runtime.construct:
						body.calls.push(index);
						break;
					case Runtime.directEval:
						body.evaluates = true;
						break;
					case Runtime.classLink:
						this.#parents.push({ body, object: first, value: third });
						break;
					case Runtime.literalDefine:
						this.#override(body, first, second, third);
						break;
					case Runtime.cloneObject:
						for (let at = 2; at < ir.c[index]!; at += 2)
							this.#override(
								body,
								index,
								operands[start + at]!,
								operands[start + at + 1]!,
							);
						break;
				}
			}
		}
	}

	/**
	 * Transpilers pass on the export of another module by a getter on their own `exports`.
	 * An explicit data descriptor also tells which guard a read should try first.
	 */
	#fileDefined(body: Body, call: number): void {
		const { ir } = body;
		const method = ir.a[call]!;
		if (
			ir.op[method] !== Op.GetNamed ||
			ir.names[ir.b[method]!] !== "defineProperty" ||
			ir.op[ir.a[method]!] !== Op.Global ||
			ir.names[ir.a[ir.a[method]!]!] !== "Object" ||
			ir.c[call] !== 4
		)
			return;
		const [, object, key, descriptor] = ir.operands.subarray(ir.b[call]);
		const name = stringAt(ir, key!);
		if (name === undefined || ir.op[descriptor!] !== Op.Object) return;
		const first = ir.b[descriptor!]!;
		const fields = ir.literals[ir.a[descriptor!]!]!;
		if (fields.some(({ kind, name }) => kind === "data" && name === "value"))
			this.#fileDescriptorData(ir, object!, name);
		fields.forEach(({ kind, name: part }, entry) => {
			if (kind === "data" && part === "get")
				this.#getters.push({
					body,
					object: object!,
					name,
					value: ir.operands[first + entry]!,
				});
		});
	}

	#fileDescriptorData(ir: FamilyIr, object: number, name: string): void {
		if (!isPrototypeRead(ir, object)) this.#ownDescriptorData.add(name);
		else if (!EXOTIC_OWN_NAMES.has(name) && !isArrayIndex(name))
			this.#prototypeData.add(name);
	}

	/** Prefer inherited reads only when the declaration shows no own field with the same name. */
	inheritedData(described: Iterable<Description>): ReadonlySet<string> {
		const names = this.#prototypeData;
		if (names.size === 0) return names;
		for (const name of names) {
			if (
				this.#ownDescriptorData.has(name) ||
				this.#stores
					.get(name)
					?.some(({ body, object }) => !isPrototypeRead(body.ir, object))
			)
				names.delete(name);
		}
		for (const {
			calls: { layouts },
		} of described) {
			if (names.size === 0) break;
			for (const added of layouts?.adds ?? [])
				if (typeof added === "string") names.delete(added);
			for (const [, fields] of layouts?.literals ?? [])
				for (const name of fields) names.delete(name);
			for (const fields of layouts?.copies ?? [])
				for (const name of fields) names.delete(name);
		}
		return names;
	}

	/** A guarded method can use the arguments at known local calls of its enclosing family. */
	methodOnParameter(body: Body, call: number): Found {
		const { ir } = body;
		if (ir.op[call] !== Op.CallMethod) return NONE;
		const read = ir.a[call]!;
		const receiver = ir.a[read]!;
		if (ir.op[read] !== Op.GetNamed || ir.op[receiver] !== Op.Param) return NONE;
		const name = ir.names[ir.b[read]!]!;
		if (name !== "length" && !BUILTIN_METHODS.has(name)) return NONE;
		const parameter = ir.a[receiver]!;
		const expected = (body.parameterOrigins ??= new Map<number, Found>());
		let from = expected.get(parameter);
		if (from === undefined) {
			from = this.#argumentOrigins(body, receiver);
			expected.set(parameter, from);
		}
		return step(from, `.${name}`);
	}

	#argumentOrigins(body: Body, receiver: number): Found {
		const callers = (this.#callers ??= this.#localCallers());
		const pending = [{ body, value: receiver }];
		let from: Found = NONE;
		for (let index = 0; index < pending.length; index++) {
			const { body, value } = pending[index]!;
			if (body.ir.op[value] !== Op.Param) {
				from = join(from, this.originOf(body, value));
				if (from === SEVERAL) return NONE;
				continue;
			}
			const parameter = body.ir.a[value]!;
			for (const { body: caller, site } of callers.get(body.name) ?? []) {
				const ir = caller.ir;
				if (parameter >= ir.c[site]!) continue;
				const input = ir.operands[ir.b[site]! + parameter]!;
				if (pending.some(({ body, value }) => body === caller && value === input))
					continue;
				if (pending.length >= SOURCE_ALTERNATIVES) return NONE;
				pending.push({ body: caller, value: input });
			}
		}
		return from;
	}

	#localCallers(): ReadonlyMap<string, ReadonlyArray<LocalCall>> {
		const callers = new Map<string, Array<LocalCall>>();
		for (const body of this.bodies) {
			const { ir } = body;
			for (const site of body.calls) {
				const op = ir.op[site]!;
				const target =
					op === Op.Call
						? calledFamily(ir, site)
						: op === Op.CallValue
							? this.certainCallee(body, ir.a[site]!)
							: undefined;
				if (target?.startsWith(Root.function) !== true) continue;
				const name = target.slice(1);
				if (!this.#byName.has(name)) continue;
				const known = callers.get(name);
				if (known === undefined) callers.set(name, [{ body, site }]);
				else known.push({ body, site });
			}
		}
		return callers;
	}

	/** The origin of an object literal, which names its place in the family. */
	literalOrigin(body: Body, literal: number): Origin {
		return `${Root.object}${body.name}@${body.literals.get(literal)!}`;
	}

	#sourcesOf(body: Body): ValueSources {
		return (body.sources ??= FamilyAnalysis.answer(body.ir, "calls", "sources"));
	}

	/**
	 * Guarded call guesses use the known members of a partially known set.
	 *
	 * An answer is the same whoever asks first. A search follows each value and each cell
	 * once, down to what they read, and what leads back to itself is finished as a whole:
	 * where a cycle is entered depends on the reader, and what the cycle consists of doesn't.
	 * Answers are kept for the declaration, so the time is that of its size.
	 */
	originOf(body: Body, value: number): Found {
		const op = body.ir.op[value]!;
		if (isConstant(op) || op === Op.String) return NONE;
		return (
			body.origins.get(value) ??
			this.#within(newSearch(true), () => this.#find(body, value))
		);
	}

	/**
	 * `originOf`, unless that takes more than is left of `revisits`. It neither reads nor
	 * keeps an answer of another search, so that what it finds depends on its quota alone.
	 */
	originWithin(body: Body, value: number, revisits: OptionalRevisits): Found | undefined {
		const quota: Quota = { revisits, joinsRead: new Set(), exhausted: false };
		const found = this.#within(newSearch(false, quota), () => this.#find(body, value));
		return quota.exhausted ? undefined : found;
	}

	#within<Result>(search: Search, run: () => Result): Result {
		const outer = this.#search;
		this.#search = search;
		try {
			return run();
		} finally {
			this.#search = outer;
		}
	}

	#pay(cost: number): boolean {
		const { quota } = this.#search;
		if (quota === undefined) return true;
		if (!quota.exhausted && !quota.revisits.spend(cost)) quota.exhausted = true;
		return !quota.exhausted;
	}

	/** A declaration index costs its logical scan even when a previous reader built it. */
	#index<Index>(cost: number, build: () => Index): Index | undefined {
		return this.#pay(cost) ? build() : undefined;
	}

	/** What the current search finds for a value. */
	#find(body: Body, value: number): Found {
		const part = this.#valueOf(body, value);
		return isWait(part) ? this.#follow(part.on) : part;
	}

	/** Every origin of a value, or what `take` makes of them. */
	#valueOf(body: Body, value: number, take?: Take): Found | Wait {
		const search = this.#search;
		const known = search.quota === undefined ? body.origins.get(value) : undefined;
		if (known !== undefined) return take === undefined ? known : take(known);
		let on =
			search.values.get(body)?.get(value) ??
			finishedOutside(search, ({ values }) => values.get(body)?.get(value));
		if (on === undefined) {
			on = unbegun({ body, value });
			const values = search.values.get(body);
			if (values === undefined) search.values.set(body, new Map([[value, on]]));
			else values.set(value, on);
		}
		return { on, take };
	}

	/** Every origin the values stored in a cell have. */
	#storedAt(stores: ReadonlyArray<Store>): Found | Wait {
		if (!this.#pay(stores.length) || stores.length === 0) return NONE;
		// The cell of one store is the value it stores.
		if (stores.length === 1) return this.#valueOf(stores[0]!.body, stores[0]!.value);
		return this.#cellOf(stores, false);
	}

	/** What a cell has, or, when `receives`, the `this` of the method that `stores` store. */
	#cellOf(stores: ReadonlyArray<Store>, receives: boolean): Found | Wait {
		const search = this.#search;
		const known = search.quota === undefined ? this.#cells.get(stores) : undefined;
		if (known !== undefined) return known;
		let on =
			search.cells.get(stores) ??
			finishedOutside(search, ({ cells }) => cells.get(stores));
		if (on === undefined) {
			on = unbegun({ stores, receives });
			search.cells.set(stores, on);
		}
		return { on, take: undefined };
	}

	/**
	 * Follows `first` and all that it leads to. The path is a list, since one through the
	 * bindings of a large function is longer than the stack of the compiler is deep.
	 */
	#follow(first: Followed): Found {
		const { quota } = this.#search;
		const path: Array<Followed> = [];
		while (!first.finished) {
			if (path.length === 0) path.push(first);
			const node = path.at(-1)!;
			if (node.place === UNBEGUN) this.#begin(node);
			const ahead = this.#proceed(node);
			if (quota?.exhausted) return NONE;
			if (ahead !== undefined) {
				path.push(ahead);
				continue;
			}
			path.pop();
			if (node.lowest < node.place) continue;
			const again = this.#finishFrom(node);
			if (again !== undefined) path.push(again);
		}
		return first.found;
	}

	#begin(node: Followed): void {
		const { begun, quota } = this.#search;
		node.place = begun.length;
		node.lowest = SETTLED;
		node.next = 0;
		node.waiting = undefined;
		node.found = NONE;
		node.reads = [];
		node.skipped = false;
		begun.push(node);
		if ("stores" in node.from) return;
		const { body, value } = node.from;
		const local = this.#sourcesOf(body);
		if (quota !== undefined && !quota.joinsRead.has(body) && local.isJoin(value)) {
			if (!this.#pay(body.ir.blocks)) return;
			quota.joinsRead.add(body);
		}
		const sources =
			quota === undefined ? local.of(value) : local.of(value, quota.revisits);
		if (sources === undefined) quota!.exhausted = true;
		else {
			node.sources = sources.members;
			if (sources.overflow) node.found = SEVERAL;
		}
	}

	/** Joins what a node consists of, up to a part that has to be followed first. */
	#proceed(node: Followed): Followed | undefined {
		const { quota } = this.#search;
		while (!quota?.exhausted) {
			// Several origins make the rest of its parts irrelevant, but only when all of them
			// come from finished ones. How much an unfinished one has by now depends on where
			// the search began, and with that so would the cycles that the rest is a part of.
			if (node.found === SEVERAL && node.lowest === SETTLED) return undefined;
			let part = node.waiting ?? this.#partOf(node);
			node.waiting = undefined;
			if (part === undefined) return undefined;
			while (isWait(part)) {
				const { on, take }: Wait = part;
				if (on.finished) part = take === undefined ? on.found : take(on.found);
				else if (on.place === UNBEGUN) {
					node.waiting = part;
					return on;
				} else {
					node.lowest = Math.min(node.lowest, on.lowest, on.place);
					if (take === undefined) node.reads.push(on);
					else node.skipped = true;
					part = take === undefined ? on.found : NONE;
				}
			}
			node.found = joinRead(node, part);
		}
		return undefined;
	}

	#partOf(node: Followed): Found | Wait | undefined {
		const { from, sources } = node;
		const at = node.next++;
		if ("stores" in from) {
			const store = from.stores[at];
			return store === undefined
				? undefined
				: this.#valueOf(store.body, from.receives ? store.object : store.value);
		}
		const source = sources[at];
		return source === undefined ? undefined : this.#translate(from.body, source);
	}

	/**
	 * Finishes `first`, or the cycle it is the earliest of: all that lead to each other and to
	 * nothing else that is unfinished. The places where the cycle is cut get their answer, and
	 * the rest is followed again from those once something reads it. Returns what to follow
	 * next, when that isn't what waited for `first`.
	 *
	 * A step that is taken in a cycle, as by `node = node.next`, is taken once, from what the
	 * cycle has without such steps. Taken from its own result it would go on until the
	 * longest path, and stop elsewhere for each place where a search can begin.
	 */
	#finishFrom(first: Followed): Followed | undefined {
		const { begun } = this.#search;
		if (first.lowest === SETTLED) {
			begun.length = first.place;
			this.#finish(first);
			return undefined;
		}
		const cycle = begun.splice(first.place);
		const ranks = cycle.map(cutOf);
		const best = ranks.reduce((least, rank) => Math.min(least, rank));
		const cuts = cycle.filter((_, at) => ranks[at] === best);
		const [only] = cuts;
		const ordered = cuts.length === 1;
		// The origins of a single one are in the order of its own sources, so begin there.
		if (ordered && only !== first) {
			for (const node of cycle) node.place = UNBEGUN;
			return only;
		}
		shareFound(cycle);
		if (cycle.some(({ skipped }) => skipped)) {
			this.#takeSteps(cuts);
			shareFound(cycle);
		}
		for (const node of cycle) node.place = UNBEGUN;
		for (const node of cuts) {
			// The search met several in an order that depends on where it began.
			if (!ordered && node.found !== SEVERAL) node.found = node.found.toSorted();
			this.#finish(node);
		}
		return undefined;
	}

	/** Follows each of `cuts` again, with what they all have now as their answers. */
	#takeSteps(cuts: ReadonlyArray<Followed>): void {
		const search = this.#search;
		for (const node of cuts) node.finished = true;
		const found = this.#within(newSearch(false, search.quota, search), () =>
			cuts.map((node) => this.#follow({ ...node, place: UNBEGUN, finished: false })),
		);
		for (const [at, node] of cuts.entries()) {
			node.finished = false;
			node.found = found[at]!;
		}
	}

	#finish(node: Followed): void {
		const { from, found } = node;
		node.finished = true;
		if (!this.#search.keeps) return;
		if ("stores" in from) this.#cells.set(from.stores, found);
		else from.body.origins.set(from.value, found);
	}

	/**
	 * Builds a declaration index in a search of its own. A reader that the index itself asks
	 * finds it empty, so nothing that this search finds is kept.
	 */
	#fill<Key, Entry>(fill: (index: Map<Key, Entry>) => void): Map<Key, Entry> {
		const index = new Map<Key, Entry>();
		this.#within(newSearch(false), () => fill(index));
		return index;
	}

	#translate(body: Body, source: ValueSource): Found | Wait {
		const { ir } = body;
		switch (source.kind) {
			case "parameter":
				if (body.name !== COMMONJS_WRAPPER) return NONE;
				if (source.parameter === CommonJSParameter.exports) return [EXPORTS];
				return source.parameter === CommonJSParameter.module ? [Root.module] : NONE;
			case "receiver":
				return this.#receiverOf(body);
			case "function":
				return rooted(Root.function, source.family);
			case "object":
				return rooted(Root.object, this.literalOrigin(body, source.site).slice(1));
			case "import": {
				const { specifier, name, namespace, dynamic } = source;
				if (specifier === null || dynamic || isBuiltin(specifier)) return NONE;
				return namespace ? rooted(Root.namespace, specifier) : imported(specifier, name);
			}
			case "module":
				return [`${Root.slot}${cellSlot(source.cell)}`];
			case "capture":
				return this.#storedAt(this.#captures.writes(body, source.binding));
			case "context":
				return this.#storedInContext(body, source.context, source.key);
			case "member": {
				if (source.computed) return NONE;
				const path = body.builtins?.get(source.site);
				if (path !== undefined) return rooted(Root.builtin, path);
				return this.#valueOf(body, source.object, (object) =>
					object.length === 0
						? this.#memberOfUnknown(source.name)
						: step(object, `.${source.name}`),
				);
			}
			default: {
				const value = source.site;
				const b = ir.b[value]!;
				const path = body.builtins?.get(value);
				if (path !== undefined) return rooted(Root.builtin, path);
				if (ir.op[value] === Op.CallValue) {
					const specifier = ir.c[value] === 1 ? stringAt(ir, ir.operands[b]!) : undefined;
					if (specifier !== undefined && this.#isRequire(body, ir.a[value]!))
						return isBuiltin(specifier) ? NONE : rooted(Root.require, specifier);
				}
				if (ir.op[value] === Op.Call) {
					const called = calledFamily(ir, value);
					return called === undefined ? NONE : step([called], "()");
				}
				if (ir.op[value] === Op.CallValue || ir.op[value] === Op.CallMethod)
					return this.#valueOf(body, ir.a[value]!, (callee) => step(callee, "()"));
				if (isRunningFunction(ir, value)) return rooted(Root.function, body.name);
				return ir.op[value] === Op.Runtime ? this.#readRuntime(body, value) : NONE;
			}
		}
	}

	#captureStores(body: Body, read: number): ReadonlyArray<Store> {
		return this.#captures.writes(body, body.ir.bindings[body.ir.a[read]!]!);
	}

	/** Every origin the values of `stores` have. */
	#joined(stores: ReadonlyArray<Store>): Found {
		let found: Found = NONE;
		for (const { body, value } of stores) {
			if (found === SEVERAL) break;
			found = join(found, this.originOf(body, value));
		}
		return found;
	}

	#readRuntime(body: Body, value: number): Found | Wait {
		const { ir } = body;
		const start = ir.b[value]!;
		const operand = (entry: number) => ir.operands[start + entry]!;
		switch (ir.a[value]) {
			case Runtime.construct:
			case Runtime.constructIterable:
			case Runtime.constructSpread:
				return this.#valueOf(body, operand(0), (callee) => step(callee, "new"));
			case Runtime.newContext:
			case Runtime.privateName:
				return rooted(Root.object, `${body.name}#${value}`);
			case Runtime.copyContext:
			case Runtime.requireThis:
			case Runtime.sloppyThis:
				return this.#valueOf(body, operand(0));
			case Runtime.loadPrivate:
				return this.#storedInPrivate(body, operand(1));
			case Runtime.superConstruct:
			case Runtime.superConstructIterable:
			case Runtime.superConstructSpread:
				return this.#receiverOf(body);
			case Runtime.superGet: {
				const member = stringAt(ir, operand(1));
				if (member === undefined) return NONE;
				return this.#valueOf(body, operand(2), (found) => {
					const receiver = onlyOrigin(found);
					if (!receiver?.startsWith(Root.function)) return NONE;
					const root = rootOf(receiver);
					const link = this.#linkOf(root);
					if (link === undefined) return NONE;
					return this.#valueOf(link.body, link.value, (parent) =>
						step(receiver === root ? parent : step(parent, "new"), `.${member}`),
					);
				});
			}
			default:
				return NONE;
		}
	}

	/** The first store that gives the class with this root a parent. */
	#linkOf(root: Origin): Store | undefined {
		return this.#index(this.#parents.length, () => this.#classLinks().get(root));
	}

	#classLinks(): ReadonlyMap<Origin, Store> {
		if (this.#links === undefined) {
			this.#links = new Map();
			this.#links = this.#fill<Origin, Store>((links) => {
				for (const link of this.#parents) {
					const child = onlyOrigin(this.#find(link.body, link.object));
					if (child !== undefined && !links.has(rootOf(child)))
						links.set(rootOf(child), link);
				}
			});
		}
		return this.#links;
	}

	/**
	 * The function a value holds for certain: a closure, or a binding whose only store
	 * is the initialization that reads and calls wait for.
	 */
	exactOf(from: Body, value: number): Origin | undefined {
		const known = from.exactOrigins;
		return known?.has(value)
			? known.get(value)
			: onlyOrigin(this.#exactOrigins(from, value));
	}

	/** The exact result is usable only for a complete function origin. */
	certainCallee(body: Body, value: number): Origin | undefined {
		const { ir } = body;
		if (ir.op[value] === Op.Closure || isRunningFunction(ir, value))
			return this.exactOf(body, value);
		if (ir.fixedBuiltins && (ir.op[value] === Op.GetNamed || ir.op[value] === Op.Global))
			return this.exactOf(body, value);
		if (
			ir.op[value] !== Op.CaptureRead &&
			(ir.op[value] !== Op.Runtime || ir.a[value] !== Runtime.readContext)
		)
			return undefined;
		const known = (body.exactOrigins ??= new Map<number, Origin | undefined>());
		if (!known.has(value)) known.set(value, onlyOrigin(this.#exactOrigins(body, value)));
		return known.get(value);
	}

	/** Unlike a guarded guess, every branch of an exact origin must account for its value. */
	#exactOrigins(from: Body, first: number, revisits?: OptionalRevisits): Found {
		let pending: Array<{ body: Body; value: number; depth: number }> | undefined;
		let followed: Map<Body, Set<number>> | undefined;
		let inspected: Set<Body> | undefined;
		let result: Found = NONE;
		let body = from;
		let value = first;
		let depth = 0;
		for (let next = 0; ; next++) {
			for (;;) {
				const { ir } = body;
				if (revisits !== undefined && (depth >= SOURCE_PATH_LENGTH || !revisits.spend()))
					return NONE;
				const op = ir.op[value]!;
				if (
					op === Op.Phi ||
					(op === Op.Runtime &&
						ir.a[value] === Runtime.requireThis &&
						revisits !== undefined)
				) {
					const leaves = this.#sourcesOf(body);
					const sources =
						revisits === undefined ? leaves.of(value) : leaves.of(value, revisits);
					if (
						sources === undefined ||
						sources.unknown ||
						sources.overflow ||
						sources.members.length === 0 ||
						(revisits === undefined && sources.members.length !== 1)
					)
						return NONE;
					for (let at = 1; at < sources.members.length; at++)
						(pending ??= []).push({ body, value: sources.members[at]!.site, depth });
					value = sources.members[0]!.site;
					continue;
				}

				let stores: ReadonlyArray<Store> | undefined;
				switch (op) {
					case Op.GetNamed:
					case Op.Global: {
						if (!ir.fixedBuiltins) return NONE;
						const path = body.builtins?.get(value);
						if (path === undefined) return NONE;
						result = join(result, rooted(Root.builtin, path));
						break;
					}
					case Op.Closure:
					case Op.FunctionValue:
					case Op.ModuleRead:
					case Op.ConstantRead: {
						if (op === Op.ModuleRead && !isSettledCell(ir.c[value]!)) return NONE;
						if (op === Op.ConstantRead && ir.constantRefs[ir.a[value]!]!.namespace)
							return NONE;
						const callee = op === Op.FunctionValue ? ir.callees[ir.a[value]!] : undefined;
						const origin =
							op === Op.Closure
								? rooted(Root.function, ir.closures[ir.a[value]!]!)
								: callee?.kind === "local"
									? rooted(Root.function, callee.family)
									: revisits !== undefined &&
										  callee?.kind === "import" &&
										  !isBuiltin(callee.specifier)
										? imported(callee.specifier, callee.imported)
										: this.originOf(body, value);
						if (origin === SEVERAL || origin.length !== 1) return NONE;
						result = join(result, origin);
						break;
					}
					case Op.Invocation:
						if (!isRunningFunction(ir, value)) return NONE;
						result = join(result, rooted(Root.function, body.name));
						break;
					case Op.CaptureRead: {
						const owner = body.owner === null ? undefined : this.#byName.get(body.owner);
						if (owner !== undefined && revisits !== undefined) {
							inspected ??= new Set([from]);
							if (!inspected.has(owner)) {
								if (!revisits.spend(owner.ir.length + owner.ir.operands.length))
									return NONE;
								inspected.add(owner);
							}
						}
						stores = this.#captureStores(body, value);
						break;
					}
					case Op.Runtime: {
						if (ir.a[value] !== Runtime.readContext) return NONE;
						// Only a cell can lead back to a reader. Copies always walk to a maker.
						followed ??= new Map<Body, Set<number>>();
						let values = followed.get(body);
						if (values === undefined) followed.set(body, (values = new Set<number>()));
						if (values.has(value)) return NONE;
						values.add(value);
						const start = ir.b[value]!;
						const object = this.contextIdentity(body, ir.operands[start]!);
						if (object === undefined) return NONE;
						if (
							revisits !== undefined &&
							!revisits.spend(this.bodies.length + this.#contextStoresCount)
						)
							return NONE;
						const slot = numberAt(ir, ir.operands[start + 1]!);
						const cell = `${object}@${slot}`;
						const cells = this.#contextsForProof()?.get(cell);
						const only = cells && this.#onlyStore(cell, cells);
						if (only === undefined) return NONE;
						stores = [only];
						break;
					}
					default:
						return NONE;
				}
				if (stores === undefined) break;
				if (stores.length !== 1) return NONE;
				({ body, value } = stores[0]!);
				depth++;
			}
			if (result === SEVERAL) return NONE;
			const source = pending?.[next];
			if (source === undefined) return result;
			({ body, value, depth } = source);
		}
	}

	/**
	 * Everything the declaration stores that a path can reach, in a stable order. No
	 * other declaration can name an object literal, so what one holds is left out when
	 * neither `requests` nor another definition leads to it.
	 */
	definitions(requests: ReadonlyArray<CallRequest>): CallDefinitions | undefined {
		const slots = new Map<number, { value: Found; exact: boolean }>();
		const gaps = new Map<Origin, Map<number, Set<Step>>>();
		const addGap = (from: Origin, gap: number, next?: Step) => {
			if (gap === 0) return;
			let steps = gaps.get(from);
			if (steps === undefined) gaps.set(from, (steps = new Map<number, Set<Step>>()));
			let same = steps.get(gap);
			if (same === undefined) steps.set(gap, (same = new Set<Step>()));
			if (next !== undefined) same.add(next);
		};
		for (const { body, slot, value, assigned } of this.#slots) {
			// Another function can read a variable before the first assignment to it.
			const before = assigned ? Gap.unknown : 0;
			addGap(`${Root.slot}${slot}`, before | this.#gapOf(body, value));
			const known = slots.get(slot);
			slots.set(slot, {
				value: join(known?.value ?? NONE, this.originOf(body, value)),
				exact:
					known === undefined && !assigned && this.exactOf(body, value) !== undefined,
			});
		}
		const members = new Map<Origin, { object: Origin; name: string; value: Found }>();
		for (const [name, stores] of this.#stores) {
			if (name.includes("\n")) continue;
			for (const store of stores) {
				const value = this.originOf(store.body, store.value);
				const objects = this.originOf(store.body, store.object);
				if (objects === SEVERAL) continue;
				const gap = this.#gapOf(store.body, store.value);
				for (const object of objects) {
					addGap(object, gap, `.${name}`);
					if (value.length === 0) continue;
					const key = stepOf(object, `.${name}`);
					const known = members.get(key)?.value ?? NONE;
					members.set(key, { object, name, value: join(known, value) });
				}
			}
		}
		// A copy keeps the slots of what it is of, so it takes part in what those can hold.
		for (const { body, object, name, value } of this.#overrides) {
			const objects = this.originOf(body, object);
			if (objects === SEVERAL) continue;
			const gap = isConstant(body.ir.op[value]!) ? this.#gapOf(body, value) : Gap.other;
			for (const object of objects) addGap(object, gap, `.${name}`);
		}
		const parents: Array<readonly [string, Origin]> = [];
		for (const { body, object, value } of this.#parents) {
			const child = onlyOrigin(this.originOf(body, object));
			const parent = onlyOrigin(this.originOf(body, value));
			if (child?.startsWith(Root.function) && parent !== undefined)
				parents.push([rootOf(child).slice(1), parent]);
		}
		const instances = [...this.#instanceStores()].map(
			([name, stores]) => [name, this.#joined(stores)] as const,
		);

		const methods: Array<readonly [string, Found]> = [];
		for (const [name, stores] of this.#stores) {
			if (name.includes("\n") || BUILTIN_METHODS.has(name)) continue;
			const functions = stores.reduce<Found>((all, { body, value }) => {
				const found = this.originOf(body, value);
				return join(all, found === SEVERAL ? found : found.filter(isFunctionRoot));
			}, NONE);
			if (functions.length > 0) methods.push([name, functions]);
		}
		const getters = new Map<string, Found>();
		for (const { body, name, value } of this.#classGetters) {
			const getter = onlyOrigin(this.originOf(body, value));
			if (getter === undefined || !isFunctionRoot(getter) || name.includes("\n"))
				continue;
			getters.set(name, join(getters.get(name) ?? NONE, [getter]));
		}
		for (const [name, found] of getters) methods.push([GETTER + name, found]);

		for (const { body, object, name, value } of this.#getters) {
			if (name.includes("\n")) continue;
			const getter = onlyOrigin(this.originOf(body, value));
			const target = onlyOrigin(this.originOf(body, object));
			if (
				getter === undefined ||
				target === undefined ||
				members.has(stepOf(target, `.${name}`))
			)
				continue;
			members.set(stepOf(target, `.${name}`), {
				object: target,
				name,
				value: step([getter], "()"),
			});
		}
		const returns = this.bodies.flatMap((body) => {
			const found = this.#returnedBy(body);
			if (found.length === 0) return [];
			let gap = 0;
			for (let index = 0; index < body.ir.length; index++)
				if (body.ir.op[index] === Op.Return) gap |= this.#gapOf(body, body.ir.a[index]!);
			addGap(Root.function + body.name, gap, "()");
			return [[body.name, found] as const];
		});

		const literals = new Map<Origin, Array<Found>>();
		const reached = new Set<Origin>([EXPORTS]);
		const reach = (found: Found) => {
			if (found === SEVERAL) return;
			for (const origin of found)
				if (origin.startsWith(Root.object)) reached.add(rootOf(origin));
		};
		for (const { object, value } of members.values()) {
			const root = rootOf(object);
			if (!root.startsWith(Root.object)) reach(value);
			else if (literals.has(root)) literals.get(root)!.push(value);
			else literals.set(root, [value]);
		}
		for (const { callee } of requests) reach(callee);
		for (const { value } of slots.values()) reach(value);
		for (const [, value] of instances) reach(value);
		for (const [, value] of returns) reach(value);
		for (const literal of reached) literals.get(literal)?.forEach(reach);

		const isReached = (object: Origin) =>
			!object.startsWith(Root.object) || reached.has(rootOf(object));
		const kept = [...members.values()].filter(({ object }) => isReached(object));
		const keptGaps = [...gaps].flatMap(([from, steps]) =>
			isReached(from)
				? [...steps].map(([gap, same]) => [from, gap, [...same]] as const)
				: [],
		);
		return slots.size +
			kept.length +
			keptGaps.length +
			parents.length +
			instances.length +
			methods.length +
			returns.length ===
			0
			? undefined
			: {
					slots: [...slots].map(([slot, { value, exact }]) => [slot, value, exact]),
					members: kept.map(({ object, name, value }) => [object, name, value]),
					...(keptGaps.length === 0 ? {} : { gaps: keptGaps }),
					parents,
					instances,
					methods,
					returns,
				};
	}

	/** The `Gap` of a value, going by the ways that lead to it in its declaration. */
	#gapOf(body: Body, value: number, seen = new Map<Body, Set<number>>()): number {
		let values = seen.get(body);
		if (values === undefined) seen.set(body, (values = new Set()));
		if (values.has(value)) return 0;
		values.add(value);
		const { ir } = body;
		let gap = 0;
		switch (ir.op[value]) {
			case Op.Null:
			case Op.Undefined:
				return Gap.unset;
			case Op.Boolean:
				return ir.a[value] === 0 ? Gap.unset : Gap.other;
			case Op.String:
				return Gap.other;
			case Op.Phi: {
				const { members, unknown } = this.#sourcesOf(body).of(value);
				if (unknown) gap = Gap.unknown;
				for (const { site } of members) gap |= this.#gapOf(body, site, seen);
				return gap;
			}
			case Op.CaptureRead: {
				const stores = this.#captureStores(body, value);
				for (const store of stores) gap |= this.#gapOf(store.body, store.value, seen);
				return stores.length === 0 ? Gap.unknown : gap;
			}
			case Op.Runtime: {
				if (ir.a[value] !== Runtime.readContext) break;
				const [context, slot] = ir.operands.subarray(ir.b[value]);
				const object = this.contextIdentity(body, context!);
				const cell = `${object}@${numberAt(ir, slot!)}`;
				const stores =
					object === undefined ? undefined : this.#contextsForProof()?.get(cell);
				if (stores === undefined) return Gap.unknown;
				for (const store of stores)
					gap |=
						(store.assigned ? Gap.unknown : 0) |
						this.#gapOf(store.body, store.value, seen);
				return gap;
			}
		}
		if (((kindsByOperation(ir, value) ?? Type.object) & Type.object) === 0)
			return Gap.other;
		return this.originOf(body, value).length === 0 ? Gap.unknown : 0;
	}

	/** Where what a call of a function gives comes from. */
	#returnedBy(body: Body): Found {
		const { ir } = body;
		if (ir.async || ir.generator || ir.classConstructor !== undefined) return NONE;
		let found: Found = NONE;
		for (let index = 0; index < ir.length && found !== SEVERAL; index++)
			if (ir.op[index] === Op.Return)
				found = join(found, this.originOf(body, ir.a[index]!));
		return found;
	}

	/** `require` itself, which only the wrapper of a CommonJS module receives. */
	#isRequire(body: Body, value: number): boolean {
		const pending = [{ body, value }];
		for (const { body, value } of pending) {
			if (!this.#pay(1)) return false;
			const sources = this.#sourcesOf(body).of(value);
			if (sources.unknown || pending.length > SOURCE_ALTERNATIVES) return false;
			for (const source of sources.members) {
				if (source.kind === "parameter") {
					if (
						body.name !== COMMONJS_WRAPPER ||
						source.parameter !== CommonJSParameter.require
					)
						return false;
				} else if (source.kind === "capture") {
					const stores = this.#captures.writes(body, source.binding);
					if (
						stores.length === 0 ||
						pending.length + stores.length > SOURCE_ALTERNATIVES ||
						!this.#pay(stores.length)
					)
						return false;
					pending.push(...stores);
				} else return false;
			}
		}
		return true;
	}

	#memberOfUnknown(name: string): Found {
		return this.#index(this.#namedStores, () => this.#instanceStores().has(name))
			? rooted(Root.member, name)
			: NONE;
	}

	/** The stores of a new instance, by member name. */
	#instanceStores(): ReadonlyMap<string, ReadonlyArray<Store>> {
		if (this.#instances !== undefined) return this.#instances;
		const instances = new Map<string, ReadonlyArray<Store>>();
		for (const [name, stores] of this.#stores) {
			const found = stores.filter(({ body, value }) =>
				this.#sourcesOf(body)
					.of(value)
					.members.some(({ site }) => isConstruct(body.ir, site)),
			);
			if (found.length > 0) instances.set(name, found);
		}
		return (this.#instances = instances);
	}

	/**
	 * The object a family's `this` most likely is: an instance of its class, or the
	 * object it was stored on.
	 */
	#receiverOf(body: Body): Found | Wait {
		const isClass = body.ir.classConstructor !== undefined;
		const stores = isClass
			? undefined
			: this.#index(this.#namedStores + this.#privates.length, () =>
					this.#storesOfMethods().get(body),
				);
		if (stores !== undefined) return this.#cellOf(stores, true);
		return isClass || body.ir.constructible
			? step(rooted(Root.function, body.name), "new")
			: NONE;
	}

	/** Where a call finds the method of a family, by all that the module stores it in. */
	placeOf(body: Body): MemberPlace | undefined {
		let place: MemberPlace | undefined;
		for (const store of this.#storesOfMethods().get(body) ?? []) {
			const objects = this.originOf(store.body, store.object);
			if (objects.length === 0) return undefined;
			for (const object of objects) {
				const isPrototype = object.endsWith(PROTOTYPE) || this.#isPrototype(object);
				const found = isPrototype ? "prototype" : "receiver";
				if (place !== undefined && place !== found) return undefined;
				place = found;
			}
		}
		return place;
	}

	/** Whether the module makes an object the `prototype` of a function, as older classes do. */
	#isPrototype(object: Origin): boolean {
		this.#prototypes ??= new Set(
			(this.#stores.get("prototype") ?? []).flatMap((store) =>
				this.originOf(store.body, store.value),
			),
		);
		return this.#prototypes.has(object);
	}

	/** The stores of each closure that isn't a class to a member of some object. */
	#storesOfMethods(): ReadonlyMap<Body, ReadonlyArray<Store>> {
		if (this.#methodStores !== undefined) return this.#methodStores;
		const methods = (this.#methodStores = new Map<Body, Array<Store>>());
		for (const stores of [...this.#stores.values(), this.#privates])
			for (const store of stores) {
				const { ir } = store.body;
				if (ir.op[store.value] !== Op.Closure) continue;
				const method = this.#byName.get(ir.closures[ir.a[store.value]!]!);
				if (method === undefined || method.ir.classConstructor !== undefined) continue;
				const known = methods.get(method);
				if (known === undefined) methods.set(method, [store]);
				else known.push(store);
			}
		return methods;
	}

	#contextWrites(): ReadonlyArray<CellStore> {
		return (this.#contexts ??= [...this.#contextWriters].flatMap((body) =>
			this.#sourcesOf(body).contextWrites.map((write) => ({ body, ...write })),
		));
	}

	/** The defining site of a binding context across immutable capture vectors. */
	contextIdentity(body: Body, value: number): Origin | undefined {
		const roots = this.#captures.contexts(body, value);
		if (roots?.length !== 1) return undefined;
		const [root] = roots;
		return rooted(Root.object, `${root!.body.name}#${root!.site}`)[0];
	}

	/** Every possible store must be filed under its actual context before a read proves identity. */
	#contextsForProof(): ReadonlyMap<string, ReadonlyArray<CellStore>> | undefined {
		if (this.#exactContexts !== undefined) return this.#exactContexts ?? undefined;
		this.#exactContexts = null;
		for (const body of this.bodies)
			if (
				body.evaluates ||
				(hasFamilyFlag(body.ir, FamilyFlag.contextAccesses) &&
					this.#sourcesOf(body).mappedArguments.length !== 0)
			)
				return undefined;
		const contexts = new Map<string, Array<CellStore>>();
		for (const store of this.#contextWrites()) {
			const root = this.contextIdentity(store.body, store.object);
			if (root === undefined) return undefined;
			const key = `${root}@${store.slot}`;
			const known = contexts.get(key);
			if (known === undefined) contexts.set(key, [store]);
			else known.push(store);
		}
		return (this.#exactContexts = contexts);
	}

	/** The store of the one value that code can find in a cell, as far as it can tell. */
	#onlyStore(cell: string, stores: ReadonlyArray<CellStore>): CellStore | undefined {
		if (stores.length > 2) return undefined;
		const first = stores.find(({ assigned }) => !assigned);
		if (first === undefined || stores.length === 1) return first;
		// What the first call of a function puts in its place can stand for it from the start.
		const second = stores.find((store) => store !== first)!;
		const { body, value } = second;
		if (functionStored(first) !== body.name) return undefined;
		const name = functionStored(second);
		const replacement = name === undefined ? undefined : this.#byName.get(name);
		return replacement !== undefined &&
			standsIn(body.ir, value, replacement.ir) &&
			this.#cellsOnlyCalled().has(cell)
			? second
			: undefined;
	}

	/** The cells of contexts that are read, and only for the function that a call calls. */
	#cellsOnlyCalled(): ReadonlySet<string> {
		if (this.#calledCells !== undefined) return this.#calledCells;
		const called = new Set<string>();
		const others = new Set<string>();
		this.#calledCells = called;
		for (const body of this.bodies) {
			const { ir } = body;
			if (lacksFamilyFlag(ir, FamilyFlag.contextReads)) continue;
			const cells = new Map<number, string>();
			for (const [slot, site] of this.#sourcesOf(body).contextReads) {
				const object = this.contextIdentity(body, ir.operands[ir.b[site]!]!);
				// It can be a read of any cell.
				if (object === undefined) return (this.#calledCells = new Set());
				cells.set(site, `${object}@${slot}`);
				(ir.a[site] === Runtime.readContext ? called : others).add(`${object}@${slot}`);
			}
			for (let index = 0; index < ir.length; index++)
				forEachValueOperand(ir, index, (value, slot) => {
					const cell = cells.get(value);
					if (cell !== undefined && !(ir.op[index] === Op.CallValue && slot === "a"))
						others.add(cell);
				});
		}
		for (const cell of others) called.delete(cell);
		return called;
	}

	#storedInContext(body: Body, context: number, slot: number): Found | Wait {
		const cells = this.#index(this.#contextStoresCount, () => this.#indexContexts());
		if (cells === undefined) return NONE;
		return this.#valueOf(body, context, (found) => {
			const only = onlyOrigin(found);
			if (only === undefined) return NONE;
			return this.#storedAt(
				cells.get(`${rootOf(only)}@${numberAt(body.ir, slot)}`) ?? [],
			);
		});
	}

	#indexContexts(): ReadonlyMap<string, ReadonlyArray<CellStore>> {
		const exact = this.#contextsForProof();
		if (exact !== undefined) return exact;
		if (this.#contextCells === undefined) {
			this.#contextCells = new Map();
			this.#contextCells = this.#fill<string, Array<CellStore>>((cells) => {
				for (const store of this.#contextWrites()) {
					const found = onlyOrigin(this.#find(store.body, store.object));
					if (found === undefined) continue;
					const key = `${rootOf(found)}@${store.slot}`;
					const known = cells.get(key);
					if (known === undefined) cells.set(key, [store]);
					else known.push(store);
				}
			});
		}
		return this.#contextCells;
	}

	#storedInPrivate(body: Body, key: number): Found | Wait {
		const cells = this.#index(this.#privates.length, () => this.#indexPrivates());
		if (cells === undefined) return NONE;
		return this.#valueOf(body, key, (found) => {
			const only = onlyOrigin(found);
			return only === undefined ? NONE : this.#storedAt(cells.get(rootOf(only)) ?? []);
		});
	}

	#indexPrivates(): ReadonlyMap<Origin, ReadonlyArray<Store>> {
		if (this.#privateCells === undefined) {
			this.#privateCells = new Map();
			this.#privateCells = this.#fill<Origin, Array<Store>>((cells) => {
				for (const store of this.#privates) {
					const found = onlyOrigin(this.#find(store.body, store.key));
					if (found === undefined) continue;
					const known = cells.get(rootOf(found));
					if (known === undefined) cells.set(rootOf(found), [store]);
					else known.push(store);
				}
			});
		}
		return this.#privateCells;
	}
}

/** Whether a specifier names a runtime module, which has no compiled family to call. */
function isBuiltin(specifier: string): boolean {
	return specifier.startsWith("node:");
}

const BUILTIN_MEMBER_NAMES = new Set<string>([
	...BUILTINS.filter(({ owner }) => owner !== GLOBAL_FUNCTIONS).map(({ name }) => name),
	"apply",
]);

function builtinMemberPath(
	ir: FamilyIr,
	receiver: number,
	name: string,
): string | undefined {
	if (!BUILTIN_MEMBER_NAMES.has(name)) return undefined;
	const prototype =
		ir.op[receiver] === Op.GetNamed && ir.names[ir.b[receiver]!] === "prototype";
	const owner = prototype ? ir.a[receiver]! : receiver;
	if (ir.op[owner] !== Op.Global) return undefined;
	const path = `${ir.names[ir.a[owner]!]!}${prototype ? ".prototype" : ""}.${name}`;
	return builtinIdentity(path) === undefined ? undefined : path;
}

function isPrototypeRead(ir: FamilyIr, value: number): boolean {
	return ir.op[value] === Op.GetNamed && ir.names[ir.b[value]!] === "prototype";
}

function stringAt(ir: FamilyIr, value: number): string | undefined {
	return ir.op[value] === Op.String ? ir.names[ir.a[value]!] : undefined;
}

/** The function a `Call` names, whose callee the language fixes. */
function calledFamily(ir: FamilyIr, call: number): Origin | undefined {
	const callee = ir.callees[ir.a[call]!]!;
	if (callee.kind === "symbol") return undefined;
	return callee.kind === "local"
		? rooted(Root.function, callee.family)[0]
		: imported(callee.specifier, callee.imported)[0];
}

/**
 * What a method call asks for where the origins of the method lead to no function: the ones
 * that the program stores under its name.
 */
function methodOfUnknown(ir: FamilyIr, call: number): ReadonlyArray<Origin> {
	const method = ir.a[call]!;
	if (ir.op[call] !== Op.CallMethod || ir.op[method] !== Op.GetNamed) return NONE;
	const name = ir.names[ir.b[method]!]!;
	return BUILTIN_METHODS.has(name) || ir.op[ir.a[method]!] === Op.Global
		? NONE
		: rooted(Root.method, name);
}

/**
 * The names of methods that built-in objects have. A call by one of them most likely reaches a
 * built-in, which has code of its own that a guess would be in the way of.
 */
const BUILTIN_METHODS: ReadonlySet<string> = new Set([
	...[...LOCKED_FUNCTIONS].flatMap(([path, names]) =>
		path.endsWith(".prototype") ? names.split(" ") : [],
	),
	...["next", "return", "throw"],
]);

/** Whether an origin is a function, or a binding that can hold one. */
function isFunctionRoot(origin: Origin): boolean {
	const letter = origin[0]!;
	return (
		(letter === Root.function || letter === Root.slot || letter === Root.import) &&
		rootOf(origin) === origin
	);
}

function requestsOf(
	reader: CallOrigins,
	body: Body,
	analysis: FamilyAnalysis,
	uses: ArgumentUses | undefined,
	numbersIn: NumberNeeds,
	specializes: boolean,
	passedOn: ReadonlySet<number>,
	revisits: OptionalRevisits,
	views: ViewReader,
	getters: ReadonlyArray<string>,
): { requests: Array<CallRequest>; sites: Array<Array<number>> } {
	const { ir } = body;
	const requests: Array<CallRequest> = [];
	const sites: Array<Array<number>> = [];
	const known = new Map<string, Array<number>>();
	const refuses = refusedCopies(ir, () => analysis);
	const mayTake = (call: number, argument: number) =>
		argument < SIGNATURE_PARAMETERS && callsLocal(ir, call);
	const demands = new Demands(analysis, revisits, mayTake);
	const late = new LateUses(analysis, mayTake);
	const numberOf = (value: number) => {
		const needs = numbersIn.of(value);
		return needs === 0 || (specializes && passesOn(needs)) ? needs : NEVER;
	};
	const recordsIn = new PrivateRecords(analysis, revisits, demands, late, numberOf);
	for (const index of body.calls) {
		const exact = ir.op[index] === Op.Call;
		const constructs = isConstruct(ir, index);
		if (constructs && refuses(index) !== undefined) {
			observer?.(ir, index, "refused");
			continue;
		}
		const value = constructs ? ir.operands[ir.b[index]!]! : ir.a[index]!;
		const proven = exact ? undefined : reader.certainCallee(body, value);
		const named = exact ? calledFamily(ir, index) : proven;
		let callee: Found = NONE;
		let receiverGuess = false;
		if (named !== undefined) callee = [named];
		else if (!exact) {
			callee = reader.originOf(body, value);
			if (callee.length === 0) {
				callee = reader.methodOnParameter(body, index);
				receiverGuess = callee.length > 0;
			}
			if (callee !== SEVERAL) callee = [...callee, ...methodOfUnknown(ir, index)];
		}
		const certain = proven === undefined ? undefined : true;
		if (callee === SEVERAL || callee.length === 0) {
			observer?.(ir, index, callee === SEVERAL ? "several" : "none");
			continue;
		}
		observer?.(ir, index, exact ? "exact" : certain ? "certain" : "origins");
		if (constructs) {
			const key = `new ${certain === true ? "!" : ""}${JSON.stringify(callee)}`;
			const same = known.get(key);
			if (same !== undefined) same.push(index);
			else {
				const at = [index];
				known.set(key, at);
				sites.push(at);
				requests.push({ callee, constructs, ...(certain ? { certain } : {}) });
			}
			continue;
		}
		const numbers = numbersPassed(ir, numbersIn, index, specializes);
		const records = exact
			? recordsPassed(analysis, recordsIn, uses, index, numberOf)
			: literalsPassed(analysis, index, numberOf);
		const asked = passedOn.has(index)
			? RETURNED
			: (consumedResult(analysis, index, demands, late) ??
				(records !== undefined && isUnused(analysis, index) ? NO_FIELDS : undefined));
		const consumes =
			(asked?.demand ?? asked?.returned) !== undefined && isProtected(ir, index)
				? { ...asked, handled: true as const }
				: asked;
		const makes = functionsPassed(ir, index);
		// One answer serves every call of a request, so calls share one only when all they ask
		// is equal, and whether they need a guard. The usual request is its one origin, which
		// starts with a letter.
		const key =
			callee.length === 1 &&
			consumes === undefined &&
			numbers === undefined &&
			records === undefined &&
			makes === undefined
				? exact
					? `!${callee[0]!}`
					: certain
						? `=${callee[0]!}`
						: callee[0]!
				: // A record names the one call that makes it.
					JSON.stringify([
						callee,
						exact,
						certain,
						consumes,
						numbers,
						records,
						makes,
						...(consumes?.hands === undefined && !consumes?.whole ? [] : [index]),
					]);
		const identity = receiverGuess ? `~${key}` : key;
		const same = known.get(identity);
		if (same !== undefined) {
			same.push(index);
			continue;
		}
		const at = [index];
		known.set(identity, at);
		sites.push(at);
		requests.push({
			callee,
			...(exact ? { exact } : {}),
			...(certain ? { certain } : {}),
			...(receiverGuess ? { receiverGuess: true } : {}),
			...(consumes === undefined ? {} : { consumes }),
			...(numbers === undefined ? {} : { numbers }),
			...(records === undefined ? {} : { records }),
			...(makes === undefined ? {} : { makes }),
		});
	}
	for (const [name, reads] of getterReads(ir, getters)) {
		const callee = reader.gettersFor(body, name);
		if (callee.length === 0) continue;
		sites.push(reads);
		requests.push({ callee, reads: true });
	}
	for (const [index, at] of sites.entries()) {
		const taking = at.filter((call) => refuses(call) === undefined);
		const varying = taking.reduce((all, call) => all & varyingArguments(ir, call), -1);
		const repeated =
			hasLoop(ir) &&
			taking.some(
				(call) =>
					analysis.repeats[analysis.blockOf[call]!] === 1 || feedsLoop(analysis, call),
			);
		if (taking.length === 0) requests[index] = { ...requests[index]!, kept: true };
		else if (varying !== 0 || repeated)
			requests[index] = {
				...requests[index]!,
				...(varying === 0 ? {} : { varying }),
				...(repeated ? { repeated } : {}),
			};
	}
	// A call of the function itself counts even then: it has to reach the same entry.
	const itself = Root.function + body.name;
	const asks = requests.map(
		({ callee, exact, consumes, numbers, records, kept, reads }, index) =>
			!(reads && kept) &&
			(!(
				exact &&
				kept &&
				callee[0] !== itself &&
				consumes === undefined &&
				numbers === undefined &&
				records === undefined
			) ||
				views.passesAny(sites, index)),
	);
	const asking = sites.filter((_, index) => asks[index]);
	return {
		requests: namingMakers(
			requests.filter((_, index) => asks[index]),
			asking,
		),
		sites: asking,
	};
}

/** The requests with each call that makes a record replaced by the place of its request. */
function namingMakers(
	requests: Array<CallRequest>,
	sites: CallSites,
): Array<CallRequest> {
	const isMade = (record: PassedRecord | null) => record !== null && "made" in record;
	if (!requests.some(({ records }) => records?.some(isMade))) return requests;
	const places = new Map(sites.map(([first], place) => [first, place]));
	return requests.map((request) =>
		request.records?.some(isMade)
			? {
					...request,
					records: request.records.map((record) =>
						record !== null && "made" in record
							? { made: record.made.map((call) => places.get(call)!) }
							: record,
					),
				}
			: request,
	);
}

/**
 * How many Numbers a builtin passes its callback first when the elements are Numbers, for
 * those that take a Number back. Any other gains nothing from an entry of its own kind:
 * every function takes its first arguments in registers.
 */
const NUMBER_CALLBACKS: ReadonlyMap<string, number> = new Map([
	["reduce", 3],
	["reduceRight", 3],
	["sort", 2],
	["toSorted", 2],
]);

/**
 * One request per call that passes its first argument to a method of `NUMBER_CALLBACKS`.
 * An entry for a callback is optional, so finding where the argument comes from takes
 * from the family's revisits, and a call that needs more than are left asks for nothing.
 */
function callbacksOf(
	reader: CallOrigins,
	body: Body,
	revisits: OptionalRevisits,
): Array<{ readonly at: number; readonly request: CallRequest }> {
	const { ir } = body;
	const passed: Array<{ at: number; request: CallRequest }> = [];
	for (const index of body.calls) {
		if (ir.op[index] !== Op.CallMethod || ir.c[index]! < 2) continue;
		const method = ir.a[index]!;
		if (ir.op[method] !== Op.GetNamed) continue;
		const numbers = NUMBER_CALLBACKS.get(ir.names[ir.b[method]!]!);
		if (numbers === undefined) continue;
		if (revisits.left === 0) break;
		const callee = reader.originWithin(body, ir.operands[ir.b[index]! + 1]!, revisits);
		if (callee === undefined || callee === SEVERAL || callee.length === 0) continue;
		passed.push({
			at: index,
			request: {
				callee,
				consumes: { kinds: true },
				numbers: new Array<ParameterSet>(numbers).fill(0),
			},
		});
	}
	return passed;
}

/** How many operations a value is followed through before it counts as no Number. */
const NUMBER_TRACE = 32;
/** The set of a value that is a Number when the family's own result is. */
const OWN_RESULT: ParameterSet = 1 << 30;
/** The fields in a `ParameterSet`, which fill what the others leave. */
const READ_FIELDS: ParameterSet = OWN_RESULT - (1 << SIGNATURE_PARAMETERS);
const TO_NUMERIC = runtime("toNumeric");
const NUMERIC_UPDATE = runtime("numericUpdate");

/**
 * The parameters that have to be Numbers for a value of a family to be one: the union of
 * what the operations it is computed from need. The types of the family once those
 * parameters are known say at least as much, since each rule here is one of `typeOf` or
 * weaker.
 *
 * Each value is asked about once. The kinds of what it is computed from often settle it: a
 * Number whatever the parameters are needs none of them, and what never is one can't become
 * one. Following any other input visits its operation again, for an entry that is optional,
 * so a value that needs more than is left of the family's revisits counts as no Number.
 */
class NumberNeeds {
	readonly #analysis: FamilyAnalysis;
	readonly #family: string;
	readonly #uses: ArgumentUses | undefined;
	#fields: ReadonlyMap<string, ParameterSet> | undefined;
	readonly #known = new Map<number, ParameterSet>();
	readonly #revisits: OptionalRevisits;

	constructor(
		analysis: FamilyAnalysis,
		family: string,
		uses: ArgumentUses | undefined,
		revisits: OptionalRevisits,
	) {
		this.#analysis = analysis;
		this.#family = family;
		this.#uses = uses;
		this.#revisits = revisits;
	}

	of(value: number): ParameterSet {
		let needs = this.#known.get(value);
		if (needs === undefined) this.#known.set(value, (needs = this.#follow(value)));
		return needs;
	}

	#follow(value: number): ParameterSet {
		const { ir } = this.#analysis;
		const isNumber = (item: number) => kindsOf(this.#analysis, item) === Type.number;
		let needs = 0;
		const pending = [value];
		const follow = (input: number) => {
			if (!isNumber(input) && !pending.includes(input)) pending.push(input);
		};
		for (const item of pending) {
			if (item !== value) {
				const known = this.#known.get(item);
				if (known === NEVER) return NEVER;
				if (known !== undefined) {
					needs |= known;
					continue;
				}
				if ((kindsOf(this.#analysis, item) & Type.number) === 0) return NEVER;
				if (!this.#revisits.spend()) return NEVER;
			}
			if (pending.length > NUMBER_TRACE) return NEVER;
			const op = ir.op[item]!;
			const a = ir.a[item]!;
			const b = ir.b[item]!;
			if (op === Op.Param) needs |= 1 << a;
			else if (op === Op.GetNamed || op === Op.GetElement || op === Op.Element) {
				const field = this.#fieldOf(item);
				if (field === undefined) return NEVER;
				needs |= field;
			} else if (op === Op.Phi) {
				const { phiStart, phiValues } = this.#analysis.phis;
				const start = phiStart[item]!;
				const end = phiStart[item + 1]!;
				if (end - start > NUMBER_TRACE) return NEVER;
				for (let entry = start; entry < end; entry++) follow(phiValues[entry]!);
			} else if (op === Op.Neg || op === Op.BitNot) follow(a);
			else if (op === Op.Runtime && (a === TO_NUMERIC || a === NUMERIC_UPDATE))
				follow(ir.operands[b]!);
			else if (op === Op.Call && callsFamily(ir, item, this.#family)) needs |= OWN_RESULT;
			else if (isBinary(op) && !isComparison(op) && op !== Op.ShiftRightUnsigned) {
				// `-` and the others throw for a Number and a BigInt, so one Number decides it.
				if (op !== Op.Add && (isNumber(b) || isNumber(a))) continue;
				follow(a);
				follow(b);
			} else if (!isNumber(item)) return NEVER;
		}
		return needs;
	}

	/** The bit of the field that a value reads of a parameter. */
	#fieldOf(value: number): ParameterSet | undefined {
		const { ir } = this.#analysis;
		const isElement = ir.op[value] === Op.Element;
		const from = ir.a[value]!;
		const parameter = isElement && iteratedFields(ir, from) ? ir.a[from]! : from;
		if (ir.op[parameter] !== Op.Param) return undefined;
		const name = isElement ? String(ir.b[value]!) : accessedField(ir, value);
		this.#fields ??= readFields(this.#uses);
		return name === undefined
			? undefined
			: this.#fields.get(fieldKey(ir.a[parameter]!, name));
	}
}

/** Whether an operation calls a function of its module that the language fixes. */
function callsLocal(ir: FamilyIr, index: number): boolean {
	return ir.op[index] === Op.Call && ir.callees[ir.a[index]!]!.kind === "local";
}

function callsFamily(ir: FamilyIr, call: number, family: string): boolean {
	const callee = ir.callees[ir.a[call]!]!;
	return callee.kind === "local" && callee.family === family;
}

/** Per argument of a call, what makes it a Number; undefined when nothing does. */
function numbersPassed(
	ir: FamilyIr,
	numbersIn: NumberNeeds,
	call: number,
	specializes: boolean,
): Array<ParameterSet> | undefined {
	const receiver = ir.op[call] === Op.CallMethod ? 1 : 0;
	const count = Math.min(ir.c[call]! - receiver, SIGNATURE_PARAMETERS);
	let passed: Array<ParameterSet> | undefined;
	for (let entry = 0; entry < count; entry++) {
		const needs = numbersIn.of(ir.operands[ir.b[call]! + receiver + entry]!);
		if (needs === 0 || (specializes && passesOn(needs)))
			(passed ??= new Array(count).fill(NEVER))[entry] = needs;
	}
	return passed;
}

/**
 * The literals among the arguments of a call that code has to find the callee of; undefined when
 * there are none. The call still gets the object when it turns out to be of another function.
 */
function literalsPassed(
	analysis: FamilyAnalysis,
	call: number,
	numbersOf: (value: number) => ParameterSet,
): Array<PassedRecord | null> | undefined {
	const { ir } = analysis;
	if (lacksFamilyFlag(ir, FamilyFlag.objects)) return undefined;
	const first = firstArgument(ir, call);
	const count = Math.min(ir.b[call]! + ir.c[call]! - first, RECEIVED_PARAMETERS);
	let passed: Array<PassedRecord | null> | undefined;
	for (let at = 0; at < count; at++) {
		const record = literalRecord(analysis, call, ir.operands[first + at]!, numbersOf);
		if (record !== undefined) (passed ??= new Array(count).fill(null))[at] = record;
	}
	return passed;
}

function literalRecord(
	analysis: FamilyAnalysis,
	call: number,
	value: number,
	numbersOf: (value: number) => ParameterSet,
): PassedRecord | undefined {
	const { ir } = analysis;
	const literal = passedLiteral(analysis, call, value);
	if (literal === undefined) return undefined;
	const { names, isSole, isClosed } = literal;
	const numbers = names.map((_, field) => numbersOf(ir.operands[ir.b[value]! + field]!));
	return {
		names,
		...(numbers.every((needs) => needs === NEVER) ? {} : { numbers }),
		...(isSole ? { sole: true } : {}),
		...(isClosed ? { closed: true } : {}),
	};
}

/** The records among the arguments of a call; undefined when there are none. */
function recordsPassed(
	analysis: FamilyAnalysis,
	known: PrivateRecords,
	uses: ArgumentUses | undefined,
	call: number,
	numbersOf: (value: number) => ParameterSet,
): Array<PassedRecord | null> | undefined {
	const { ir } = analysis;
	const count = Math.min(ir.c[call]!, RECEIVED_PARAMETERS);
	let passed: Array<PassedRecord | null> | undefined;
	for (let entry = 0; entry < count; entry++) {
		const value = ir.operands[ir.b[call]! + entry]!;
		if (entry >= SIGNATURE_PARAMETERS) {
			const record = literalRecord(analysis, call, value, numbersOf);
			if (record !== undefined) (passed ??= new Array(count).fill(null))[entry] = record;
			continue;
		}
		const parameter = ir.a[value]!;
		const use = ir.op[value] === Op.Param ? uses?.parameters[parameter] : undefined;
		const record = known.recordOf(value);
		if (record !== undefined)
			(passed ??= new Array(count).fill(null))[entry] =
				"names" in record && ir.op[value] === Op.Object
					? (literalRecord(analysis, call, value, numbersOf) ?? record)
					: record;
		else if (uses?.bytes !== undefined && use && readsAlone(use))
			(passed ??= new Array(count).fill(null))[entry] = { parameter };
	}
	return passed;
}

/**
 * The literals and results of calls, and the joins of either, of which a family uses nothing
 * but fields, apart from the calls that get one. Reading the inputs of a join takes one of its
 * revisits.
 */
class PrivateRecords {
	readonly #analysis: FamilyAnalysis;
	readonly #revisits: OptionalRevisits;
	readonly #demands: Demands;
	readonly #late: LateUses;
	/** What makes a value a Number, for those that callees may be told about. */
	readonly #numbersOf: (value: number) => ParameterSet;
	readonly #records = new Map<number, PassedRecord | undefined>();
	/** Per literal: what it holds, which every join that takes it shares. */
	readonly #literals = new Map<number, HeldFields | undefined>();

	constructor(
		analysis: FamilyAnalysis,
		revisits: OptionalRevisits,
		demands: Demands,
		late: LateUses,
		numbersOf: (value: number) => ParameterSet,
	) {
		this.#analysis = analysis;
		this.#revisits = revisits;
		this.#demands = demands;
		this.#late = late;
		this.#numbersOf = numbersOf;
	}

	/**
	 * The names that a value defines whichever literal it is, and the kinds of those, or the
	 * calls that make it.
	 */
	recordOf(value: number): PassedRecord | undefined {
		if (!this.#records.has(value)) {
			const held = this.#heldBy(value) ?? this.#heldUntilMade(value);
			this.#records.set(value, held ? this.#passed(held) : this.#madeBy(value));
		}
		return this.#records.get(value);
	}

	/** The calls that a value comes from, when it comes from nothing else. */
	#madeBy(value: number): PassedRecord | undefined {
		const { ir } = this.#analysis;
		const found = new Set([value]);
		const made: Array<number> = [];
		for (const site of found)
			if (ir.op[site] === Op.Phi) {
				if (!this.#revisits.spend()) return undefined;
				this.#analysis.visitPhi(site, (input) => {
					found.add(input);
					return true;
				});
			} else if (
				callsLocal(ir, site) &&
				(this.#demands.carried(site) ?? (site === value && this.#late.of(site)))
			)
				made.push(site);
			else return undefined;
		return made.length === 0 ? undefined : { made };
	}

	/** What a literal holds that gets its object late: its own fields, since nothing stores to it. */
	#heldUntilMade(value: number): ReadonlyArray<HeldFields> | undefined {
		const { ir } = this.#analysis;
		const fields = isLiteral(ir.op[value]!) ? definedFields(ir, value) : undefined;
		if (fields === undefined) return undefined;
		const isHeld = this.#late.of(value)?.names.every((name) => fields.has(name));
		return isHeld === true ? [heldFields(fields, countsIn(fields), false)] : undefined;
	}

	#passed(held: ReadonlyArray<HeldFields>): PassedRecord {
		const names = [...held.at(-1)!.fields.keys()];
		// A field holds one of the values that are stored to it anywhere, in whatever order.
		const numbers = names.map((name) =>
			held.reduce<ParameterSet>(
				(needs, { fields }) => union(needs, this.#needsOf(fields.get(name)!)),
				0,
			),
		);
		return { names, ...(numbers.every((needs) => needs === NEVER) ? {} : { numbers }) };
	}

	#needsOf(field: HeldField): ParameterSet {
		return (field.needs ??= field.values.reduce<ParameterSet>(
			(needs, value) => union(needs, this.#numbersOf(value)),
			0,
		));
	}

	/** What a record can hold: that of each literal it may be, and what its join stores last. */
	#heldBy(value: number): ReadonlyArray<HeldFields> | undefined {
		const { ir } = this.#analysis;
		if (isLiteral(ir.op[value]!)) {
			const literal = this.#literalAt(value);
			return literal === undefined || literal.isJoined ? undefined : [literal];
		}
		if (ir.op[value] !== Op.Phi) return undefined;
		const { phis } = this.#analysis;
		const first = phis.phiValues[phis.phiStart[value]!]!;
		if (!isLiteral(ir.op[first]!) || !this.#revisits.spend()) return undefined;
		const literals = new Map<number, HeldFields>();
		const counts = new Set<string>();
		let names: ReadonlyArray<string> = [];
		let isPrivate = true;
		this.#analysis.visitPhi(value, (input) => {
			if (literals.has(input)) return true;
			const literal = isLiteral(ir.op[input]!) ? this.#literalAt(input) : undefined;
			if (literal === undefined) return (isPrivate = false);
			names =
				literals.size === 0
					? [...literal.fields.keys()]
					: names.filter((name) => literal.fields.has(name));
			for (const name of literal.counts) counts.add(name);
			literals.set(input, literal);
			return true;
		});
		if (!isPrivate) return undefined;
		const stored = this.#withStores(
			value,
			new Map(names.map((name) => [name, []])),
			counts,
		);
		return stored === undefined || stored.isJoined
			? undefined
			: [...literals.values(), stored];
	}

	#literalAt(literal: number): HeldFields | undefined {
		if (!this.#literals.has(literal)) {
			const fields = definedFields(this.#analysis.ir, literal);
			this.#literals.set(
				literal,
				fields && this.#withStores(literal, fields, countsIn(fields)),
			);
		}
		return this.#literals.get(literal);
	}

	/**
	 * Adds what the family stores to the fields, if nothing keeps it from passing them. A
	 * store through another join goes unseen, but the record of one stays an object.
	 */
	#withStores(
		value: number,
		fields: LiteralFields,
		counts: ReadonlySet<string>,
	): HeldFields | undefined {
		const { ir, fates } = this.#analysis;
		let isJoined = false;
		for (const { site, flags, name } of fates.of(value)) {
			const isWrite = (flags & Fate.write) !== 0;
			const elements =
				(flags & Fate.iterates) !== 0 ? iteratedFields(ir, site) : undefined;
			if (elements !== undefined) {
				if (![...elements, ITERATED].every((element) => fields.has(element)))
					return undefined;
			} else if (name !== undefined && (flags & Fate.helper) === 0) {
				const stored = fields.get(name);
				// A count can't be passed on once a write changed it.
				if (stored === undefined || (isWrite && counts.has(name))) return undefined;
				if (isWrite) stored.push(ir.c[site]!);
			} else if ((flags & Fate.transfer) !== 0) isJoined = true;
			else if (ir.op[site] !== Op.Call && (flags & Fate.nullish) === 0) return undefined;
		}
		return heldFields(fields, counts, isJoined);
	}
}

/** The records that calls get the fields of before some path makes the object, each found once. */
class LateUses {
	readonly #analysis: FamilyAnalysis;
	readonly #revisits: OptionalRevisits;
	readonly #mayTake: (call: number, argument: number) => boolean;
	readonly #known = new Map<number, CarriedDemand | undefined>();

	constructor(
		analysis: FamilyAnalysis,
		mayTake: (call: number, argument: number) => boolean,
	) {
		this.#analysis = analysis;
		this.#revisits = OptionalRevisits.forLate(analysis.ir);
		this.#mayTake = mayTake;
	}

	of(value: number): CarriedDemand | undefined {
		if (!this.#known.has(value)) this.#known.set(value, this.#find(value, false));
		return this.#known.get(value);
	}

	/** The same for the result of a call that can also be another value, as the family asks. */
	whenTested(call: number): CarriedDemand | undefined {
		return this.#find(call, true);
	}

	/** The same for a result that is only read behind a join, such as that of `?? {}`. */
	whenJoined(call: number): CarriedDemand | undefined {
		const { ir, fates } = this.#analysis;
		const names = new Set<string>();
		const joined = new Set([call]);
		for (const value of joined) {
			for (const { site, flags, name } of fates.of(value)) {
				if (!this.#revisits.spend()) return undefined;
				if (name !== undefined && (flags & (Fate.write | Fate.helper)) === 0)
					names.add(name);
				else if (
					(flags & (Fate.nullish | Fate.transfer)) === 0 &&
					!asksKind(ir, site, flags)
				)
					return undefined;
			}
			for (const phi of fates.takers(value)) joined.add(phi);
		}
		return names.size === 0 ? undefined : { names: [...names].toSorted(), hands: [] };
	}

	#find(value: number, mayBeOther: boolean): CarriedDemand | undefined {
		const { ir, fates } = this.#analysis;
		if (ir.op[value] === Op.Phi) return undefined;
		const passed = new Map<number, Array<Hand>>();
		const refused = new Set<number>();
		for (const { site, argument } of fates.of(value)) {
			if (ir.op[site] !== Op.Call) continue;
			if (!this.#mayTake(site, argument)) {
				refused.add(site);
				continue;
			}
			const hands = passed.get(site);
			if (hands === undefined) passed.set(site, [[site, argument]]);
			else hands.push([site, argument]);
		}
		const use = lateUse(
			this.#analysis,
			value,
			this.#revisits,
			(call) => !refused.has(call),
			mayBeOther,
		);
		return (
			use && {
				names: use.names.toSorted(),
				hands: [...use.calls].flatMap((call) => passed.get(call) ?? []),
			}
		);
	}
}

/** Per name: the values that a record may hold there. */
type LiteralFields = Map<string, Array<number>>;

interface HeldField {
	readonly values: ReadonlyArray<number>;
	/** What makes each of them a Number, once something asked. */
	needs?: ParameterSet;
}

interface HeldFields {
	readonly fields: ReadonlyMap<string, HeldField>;
	/** The names that no operand of the literal holds. */
	readonly counts: ReadonlySet<string>;
	/** Whether a phi takes the record. */
	readonly isJoined: boolean;
}

function heldFields(
	fields: LiteralFields,
	counts: ReadonlySet<string>,
	isJoined: boolean,
): HeldFields {
	return {
		fields: new Map([...fields].map(([name, values]) => [name, { values }])),
		counts,
		isJoined,
	};
}

/** The fields of a literal that none of its operands is the value of. */
function countsIn(fields: LiteralFields): ReadonlySet<string> {
	return new Set([...fields.keys()].filter((name) => fields.get(name)!.length === 0));
}

/**
 * The fields of a literal that defines all of them as plain data. What an array has besides
 * its elements is none of its operands, so nothing is listed for it.
 */
function definedFields(ir: FamilyIr, literal: number): LiteralFields | undefined {
	const names = definedNames(ir, literal);
	if (names === undefined) return undefined;
	const count = ir.c[literal]!;
	const fields: LiteralFields = new Map(
		names.map((name, at) => [
			name,
			at < count ? [ir.operands[ir.b[literal]! + at]!] : [],
		]),
	);
	return ir.op[literal] === Op.Object && fields.size > PASSED_NAMES ? undefined : fields;
}

/** Whether a value is a Number once some parameters are, whatever the family returns. */
function passesOn(needs: ParameterSet): boolean {
	return needs !== NEVER && (needs & OWN_RESULT) === 0;
}

/** A longer body never has enough callers in its module to be worth a second copy. */
const NUMERIC_OPERATIONS = 128;

const LEAVES_CODE = new Uint8Array(LAST_OP + 1).fill(1);
for (const op of [
	Op.Param,
	Op.Phi,
	Op.Number,
	Op.Boolean,
	Op.Undefined,
	Op.Null,
	Op.Jump,
])
	LEAVES_CODE[op] = 0;

/**
 * Whether a function can have an entry that gets each argument by itself. One that can
 * observe its argument vector or how it was called keeps the public entry alone.
 */
function takesRegisters(body: Body): boolean {
	const { ir } = body;
	return (
		ir.params <= SIGNATURE_PARAMETERS &&
		ir.classConstructor === undefined &&
		seesArgumentsAlone(body)
	);
}

/** Whether what a function does with its arguments follows from the uses of its parameters. */
function seesArgumentsAlone({ name, ir, evaluates }: Body): boolean {
	return (
		ir.kind !== "module" &&
		name !== COMMONJS_WRAPPER &&
		!evaluates &&
		!ir.async &&
		!ir.generator &&
		!hasFamilyFlag(ir, FamilyFlag.rest) &&
		!hasFamilyFlag(ir, FamilyFlag.invocation)
	);
}

/** What a function does with its arguments, or undefined when it may keep each of them. */
function argumentsOf(
	body: Body,
	analysis: FamilyAnalysis,
	revisits: OptionalRevisits,
): ArgumentUses | undefined {
	const { ir } = body;
	if (ir.params === 0 || !seesArgumentsAlone(body)) return undefined;
	const parameters: Array<ParameterUse | null> = Array.from(
		{ length: ir.params },
		() => ({ reads: [] }),
	);
	for (let index = 0; index < ir.blockStart[1]!; index++) {
		if (ir.op[index] !== Op.Param) continue;
		parameters[ir.a[index]!] = null;
		const use = argumentUse(analysis, index, revisits);
		if (use === undefined) continue;
		const { calls: given, ...own } = use;
		const calls: Array<readonly [Origin, number]> = [];
		for (const [call, argument] of given) {
			const callee = calledFamily(ir, call);
			if (callee !== undefined) calls.push([callee, argument]);
		}
		if (calls.length === given.length)
			parameters[ir.a[index]!] = { ...own, ...(calls.length === 0 ? {} : { calls }) };
	}
	if (parameters.every((use) => use === null)) return undefined;
	const canTake =
		parameters.some(
			(use) =>
				use !== null &&
				readsAlone(use) &&
				(use.reads.length > 0 || use.calls !== undefined),
		) && takesRegisters(body);
	return { parameters, ...(canTake ? { bytes: familyBytes(ir) } : {}) };
}

/**
 * The fields that a function reads of arguments it has no other use for, each with its bit
 * in a `ParameterSet`. Every reader of a summary finds the same ones, as far as there is
 * room.
 */
export function readFields(
	uses: ArgumentUses | undefined,
): ReadonlyMap<string, ParameterSet> {
	const fields = new Map<string, ParameterSet>();
	if (uses?.bytes === undefined) return fields;
	let bit = 1 << SIGNATURE_PARAMETERS;
	for (const [parameter, use] of uses.parameters.entries()) {
		if (use === null || !readsAlone(use)) continue;
		for (const name of use.reads) {
			if (bit === OWN_RESULT) return fields;
			fields.set(fieldKey(parameter, name), bit);
			bit <<= 1;
		}
	}
	return fields;
}

/** Whether a set asks for more than parameters. */
export function readsFields(needs: ParameterSet): boolean {
	return needs !== NEVER && (needs & READ_FIELDS) !== 0;
}

export function fieldKey(parameter: number, name: string): string {
	return `${parameter}.${name}`;
}

/** Whether a function does nothing with an argument that its fields alone can't stand for. */
export function readsAlone({ writes, returns, compares, joins }: ParameterUse): boolean {
	return writes === undefined && !returns && !compares && !joins;
}

/**
 * The parameters whose object a function needs on some paths only, or that it also asks what kind
 * of value they are. An entry that makes the object from its fields can then leave it out.
 */
function receivedRecords(
	body: Body,
	analysis: FamilyAnalysis,
	uses: ArgumentUses | undefined,
): ReceivedRecords | undefined {
	const { ir } = body;
	if (
		ir.params === 0 ||
		ir.params > RECEIVED_PARAMETERS ||
		ir.classConstructor !== undefined ||
		!seesArgumentsAlone(body)
	)
		return undefined;
	let late: LateUses | undefined;
	const parameters: Array<ReceivedRecords["parameters"][number]> = [];
	for (let index = 0; index < ir.blockStart[1]!; index++) {
		if (ir.op[index] !== Op.Param) continue;
		const parameter = ir.a[index]!;
		const use = uses?.parameters[parameter];
		if (use && readsAlone(use) && use.calls === undefined) {
			if (uses.bytes === undefined && use.reads.length > 0)
				parameters.push({ parameter, names: use.reads });
			continue;
		}
		const names = readsField(analysis, index)
			? (late ??= new LateUses(analysis, () => false)).whenTested(index)?.names
			: undefined;
		if (names !== undefined && names.length > 0)
			parameters.push({ parameter, names, needed: true });
	}
	return parameters.length === 0
		? undefined
		: { parameters, bytes: familyBytes(ir), count: ir.params };
}

/** Whether a family reads a field of a value by its name. */
function readsField({ fates }: FamilyAnalysis, value: number): boolean {
	for (const { flags, name } of fates.of(value))
		if (name !== undefined && (flags & (Fate.write | Fate.helper)) === 0) return true;
	return false;
}

/**
 * What a function saves with Numbers for parameters.
 */
function numericUseOf(
	body: Body,
	{ repeats, blockOf }: FamilyAnalysis,
	numbersIn: NumberNeeds,
): NumericUse | undefined {
	const { name, ir } = body;
	if (ir.length > NUMERIC_OPERATIONS || !takesRegisters(body)) return undefined;
	const converts = new Set<ParameterSet>();
	const looped = new Set<ParameterSet>();
	const calls: Array<number> = [];
	let operations = 0;
	let bytes = FRAME_BYTES;
	let returns: ParameterSet = ir.op.includes(Op.Return) ? 0 : NEVER;
	for (let index = 0; index < ir.length; index++) {
		const op = ir.op[index]!;
		if (LEAVES_CODE[op] === 1) operations++;
		if (op === Op.Call && callsFamily(ir, index, name)) calls.push(index);
		let needs = NEVER;
		if (op === Op.Return) {
			if (returns !== NEVER) returns = union(returns, numbersIn.of(ir.a[index]!));
		} else if (convertsOperands(op)) {
			needs = numbersIn.of(ir.a[index]!);
			if (needs !== NEVER && isBinary(op))
				needs = union(needs, numbersIn.of(ir.b[index]!));
			if (needs > 0) converts.add(needs);
			if (needs > 0 && repeats[blockOf[index]!] === 1) looped.add(needs);
		}
		bytes += operationBytes(op, needs !== NEVER && !readsFields(needs));
	}
	if (returns !== NEVER && (returns & OWN_RESULT) !== 0)
		returns = closeOverCalls(ir, numbersIn, returns & ~OWN_RESULT, calls, [...converts]);
	const withResult = (sets: ReadonlySet<ParameterSet>) => {
		const known = new Set<ParameterSet>();
		for (const needs of sets)
			if ((needs & OWN_RESULT) === 0) known.add(needs);
			else if (returns !== NEVER) known.add((needs & ~OWN_RESULT) | returns);
		return known;
	};
	const known = withResult(converts);
	if (known.size === 0 && returns === NEVER) return undefined;
	return {
		parameters: ir.params,
		operations,
		bytes,
		converts: [...known],
		...(looped.size === 0 ? {} : { loops: [...withResult(looped)] }),
		...(returns === NEVER ? {} : { returns }),
	};
}

function union(left: ParameterSet, right: ParameterSet): ParameterSet {
	return left === NEVER || right === NEVER ? NEVER : left | right;
}

/**
 * Widens what a result needs until each call the family makes of itself passes Numbers
 * where the family was given them, so that its own entry answers those calls too.
 */
function closeOverCalls(
	ir: FamilyIr,
	numbersIn: NumberNeeds,
	needs: ParameterSet,
	calls: ReadonlyArray<number>,
	converts: ReadonlyArray<ParameterSet>,
): ParameterSet {
	const argument = (call: number, at: number) => {
		const passed =
			at < ir.c[call]! ? numbersIn.of(ir.operands[ir.b[call]! + at]!) : NEVER;
		return passesOn(passed) ? passed : NEVER;
	};
	let closed = needs;
	for (let before = 0; before !== closed;) {
		before = closed;
		for (const call of calls)
			for (let at = 0; at < SIGNATURE_PARAMETERS; at++)
				if ((before & (1 << at)) !== 0) closed = union(closed, argument(call, at));
		if (closed === NEVER) return NEVER;
	}
	// Without a Number to pass, a call of itself asks for nothing and gets the public entry.
	if (closed === 0) return NEVER;
	const others = converts.reduce((all, set) => all | set, 0) & ~closed & ~OWN_RESULT;
	for (const call of calls)
		for (let at = 0; at < SIGNATURE_PARAMETERS; at++) {
			if ((others & (1 << at)) === 0) continue;
			const passed = argument(call, at);
			if (passed === NEVER || (passed & ~(closed | (1 << at))) !== 0) return NEVER;
		}
	return closed;
}

/** Whether an operation's code gets shorter once the kinds of its operand are known. */
function convertsOperands(op: number): boolean {
	return (
		isBinary(op) ||
		op === Op.Neg ||
		op === Op.BitNot ||
		op === Op.ToNumber ||
		op === Op.Not ||
		op === Op.Branch
	);
}

function consumedResult(
	analysis: FamilyAnalysis,
	call: number,
	demands: Demands,
	late: LateUses,
): ConsumedResult | undefined {
	const { ir, fates } = analysis;
	let kinds = false;
	let view = false;
	let onlyFields = true;
	const converted = new Set<string>();
	const names = new Set<string>();
	for (const { site: user, flags } of fates.of(call)) {
		if (convertsOperands(ir.op[user]!)) kinds = true;
		if (
			ir.a[user] === call &&
			(ir.op[user] === Op.GetElement ||
				ir.op[user] === Op.SetElement ||
				ir.op[user] === Op.SetElementSloppy ||
				(ir.op[user] === Op.GetNamed && ir.names[ir.b[user]!] === "length"))
		)
			view = true;
		if ((flags & Fate.nullish) !== 0) continue;
		if (ir.op[user] !== Op.GetNamed) {
			onlyFields = false;
			continue;
		}
		const name = ir.names[ir.b[user]!]!;
		names.add(name);
		for (const { site } of fates.of(user))
			if (convertsOperands(ir.op[site]!)) converted.add(name);
	}
	const reads = onlyFields && converted.size > 0;
	const isLocal = callsLocal(ir, call);
	const carried = isLocal || names.size > 0 ? demands.carried(call) : undefined;
	let demanded = carried ?? (isLocal || names.size > 0 ? late.of(call) : undefined);
	const tested =
		demanded !== undefined
			? undefined
			: fates.takers(call).length > 0
				? late.whenJoined(call)
				: names.size > 0
					? late.whenTested(call)
					: undefined;
	demanded ??= tested;
	if (!isLocal && demanded !== undefined && demanded.hands.length > 0)
		demanded = undefined;
	if (!kinds && !view && !reads && demanded === undefined) return undefined;
	const others = [...names].filter((name) => !converted.has(name));
	return {
		...(kinds ? { kinds: true } : {}),
		...(view ? { view: true } : {}),
		...(reads ? { fields: [...converted].sort() } : {}),
		...(reads && others.length > 0 ? { others: others.sort() } : {}),
		...(demanded === undefined ? {} : { demand: demanded.names }),
		...(demanded === undefined || demanded.hands.length === 0
			? {}
			: { hands: demanded.hands.map(([to, at]) => [calledFamily(ir, to)!, at]) }),
		...(demanded === undefined || carried === demanded ? {} : { whole: true }),
		...(demanded === undefined || tested === undefined ? {} : { tested: true }),
		...(demanded === undefined || !ir.fixedBuiltins || (isLocal && carried === demanded)
			? {}
			: { closed: true }),
		...(demanded !== undefined && analysis.repeats[analysis.blockOf[call]!] === 1
			? { repeats: true }
			: {}),
	};
}

/** The functions that a family makes to pass them to a call, by parameter. */
function functionsPassed(ir: FamilyIr, call: number): CallRequest["makes"] {
	if (lacksFamilyFlag(ir, FamilyFlag.closures)) return undefined;
	const first = firstArgument(ir, call);
	const count = ir.b[call]! + ir.c[call]! - first;
	let makes: Array<readonly [parameter: number, family: string]> | undefined;
	for (let parameter = 0; parameter < count; parameter++) {
		const value = ir.operands[first + parameter]!;
		if (ir.op[value] === Op.Closure)
			(makes ??= []).push([parameter, ir.closures[ir.a[value]!]!]);
	}
	return makes;
}

/** Calling an async function or a generator returns its promise or iterator. */
function suspendedResult(ir: FamilyIr): FamilyResult | undefined {
	return ir.async || ir.generator ? { kinds: Type.object } : undefined;
}

/** Joins two results: every kind either has, and the fields both define. */
export function joinResults(left: ResultFact, right: ResultFact): ResultFact {
	if (left.kinds === 0) return right;
	if (right.kinds === 0) return left;
	const kinds = left.kinds | right.kinds;
	const { view } = left;
	const own = { kinds, ...(view === undefined || view !== right.view ? {} : { view }) };
	if (left.fields === undefined || right.fields === undefined) return own;
	const fields: Record<string, number> = {};
	for (const [name, kind] of Object.entries(left.fields))
		if (Object.hasOwn(right.fields, name)) fields[name] = kind | right.fields[name]!;
	return { ...own, fields };
}

/** Nothing returned yet: the bottom that a recursion starts from. */
export const NOTHING: ResultFact = { kinds: 0 };
export const UNKNOWN_RESULT: ResultFact = { kinds: ANY };

/** The kinds of a value. Those of a whole family are inferred only when it takes that. */
function kindsOf(analysis: FamilyAnalysis, value: number): number {
	return kindsByOperation(analysis.ir, value) ?? analysis.types[value]!;
}

const NO_CALLS: ReadonlySet<number> = new Set();
const RETURNED: ConsumedResult = { returned: true };
/** Of a result that nothing uses, which an entry for fields can give as well. */
const NO_FIELDS: ConsumedResult = { demand: [] };

function isUnused({ fates }: FamilyAnalysis, value: number): boolean {
	return fates.count(value) === 0;
}

/**
 * The calls whose results a family only returns, in case it returns nothing but those of
 * functions in its module and literals.
 */
function callsPassedOn(analysis: FamilyAnalysis, returns: Returns): ReadonlySet<number> {
	const { ir } = analysis;
	if (lacksFamilyFlag(ir, FamilyFlag.calls)) return NO_CALLS;
	const returned = new Set<number>();
	for (let block = 0; block < ir.blocks; block++) {
		const last = ir.blockStart[block + 1]! - 1;
		if (ir.op[last] === Op.Return) returned.add(ir.a[last]!);
	}
	const calls = new Set<number>();
	for (const value of returned)
		if (ir.op[value] === Op.Phi)
			analysis.visitPhi(value, (input) => {
				returned.add(input);
				return true;
			});
		else if (callsLocal(ir, value)) calls.add(value);
		else if (ir.op[value] !== Op.Object) return NO_CALLS;
	for (const call of calls) if (!returns.only(call)) return NO_CALLS;
	return calls;
}

/** What a family returns, or undefined when that says nothing. */
function resultOf(
	reader: CallOrigins,
	body: Body,
	analysis: FamilyAnalysis,
	returns: Returns,
	passedOn: ReadonlySet<number>,
	numbersIn: NumberNeeds,
	revisits: OptionalRevisits,
): FamilyResult | undefined {
	const { ir } = body;
	const calls: Array<Origin> = [];
	const constructs: Array<Origin> = [];
	let reads: Array<Origin> | undefined;
	let passesPrivateCall = false;
	const values: Array<number> = [];
	const returned = new Set<number>();
	/** The values that meet at phis before one is returned. */
	let joined = 0;
	for (let block = 0; block < ir.blocks; block++) {
		const last = ir.blockStart[block + 1]! - 1;
		if (ir.op[last] === Op.Return) returned.add(ir.a[last]!);
	}
	for (const value of returned) {
		const op = ir.op[value]!;
		switch (op) {
			case Op.Phi: {
				const { phiStart, phiValues } = analysis.phis;
				for (let entry = phiStart[value]!; entry < phiStart[value + 1]!; entry++)
					returned.add(phiValues[entry]!);
				joined += phiStart[value + 1]! - phiStart[value]!;
				continue;
			}
			case Op.Runtime: {
				if (ir.a[value] !== Runtime.construct || !returns.only(value)) break;
				const callee = reader.exactOf(body, ir.operands[ir.b[value]!]!);
				if (callee === undefined) break;
				constructs.push(callee);
				continue;
			}
			// An imported callee is a value until the family is linked. A method is looked up
			// on its receiver, so its callee is proven only when a binding holds it.
			case Op.Call:
			case Op.CallMethod:
			case Op.CallValue: {
				const callee =
					op === Op.Call
						? calledFamily(ir, value)
						: op === Op.CallMethod
							? reader.certainCallee(body, ir.a[value]!)
							: reader.exactOf(body, ir.a[value]!);
				if (callee === undefined) {
					resultObserver?.(ir, "unproven callee", value);
					return undefined;
				}
				if (returns.only(value)) {
					calls.push(callee);
					passesPrivateCall ||= op === Op.CallMethod;
				} else (reads ??= []).push(callee);
				continue;
			}
			case Op.Param:
			case Op.This:
			case Op.GetElement:
			case Op.GetNamed:
				resultObserver?.(ir, "unsupported return", value);
				return undefined;
		}
		values.push(value);
	}
	// Most families return something no description covers, so the types come last.
	let known = NOTHING;
	let record =
		reads === undefined && calls.length === passedOn.size && constructs.length === 0;
	for (const value of values) {
		const kinds = kindsOf(analysis, value);
		const view = expectedView(ir, value);
		if (kinds === ANY && view < 0) {
			resultObserver?.(ir, "unrestricted return", value);
			return undefined;
		}
		const fields = isLiteral(ir.op[value]!)
			? literalFields(analysis, returns, value)
			: undefined;
		record &&= fields !== undefined && isUnwritten(analysis, value);
		known = joinResults(known, {
			kinds,
			...(fields === undefined ? {} : { fields }),
			...(view < 0 ? {} : { view }),
		});
	}
	// Most functions return nothing, and no caller's code gets shorter for knowing it.
	if (
		known.kinds === Type.undefined &&
		calls.length + constructs.length === 0 &&
		reads === undefined
	) {
		resultObserver?.(ir, "undefined only");
		return undefined;
	}
	if (resultObserver !== undefined) {
		if (passesPrivateCall) resultObserver(ir, "passed private call");
		if (reads !== undefined) resultObserver(ir, "passed read call");
		if (returned.size === 0) resultObserver(ir, "no returning path");
	}
	// An entry that returns the fields looks at each input of a phi once per field, which
	// is paid here, since a chosen entry has to finish.
	const carried = joined * carriedFields(Object.keys(known.fields ?? {})).length;
	record &&=
		(known.kinds === Type.object || values.length === 0) && revisits.spend(carried);
	return {
		...known,
		...(calls.length > 0 ? { calls } : {}),
		...(constructs.length > 0 ? { constructs } : {}),
		...(reads === undefined ? {} : { reads }),
		...(record
			? {
					record: {
						bytes: familyBytes(ir) + carried * MOVE_BYTES,
						...(areAlike(ir, values) ? { alike: true } : {}),
						...(takesRegisters(body)
							? { parameters: ir.params, ...numbersMade(ir, values, numbersIn) }
							: {}),
					},
				}
			: {}),
	};
}

/** The literal that most of the returns of a family give, when nothing else gets that object. */
function partialRecord(
	body: Body,
	{ ir, fates, phis }: FamilyAnalysis,
): PartialRecord | undefined {
	if (
		lacksFamilyFlag(ir, FamilyFlag.objects) ||
		ir.async ||
		ir.generator ||
		ir.kind === "module"
	)
		return undefined;
	const returned = new Set<number>();
	for (let block = 0; block < ir.blocks; block++) {
		const last = ir.blockStart[block + 1]! - 1;
		if (ir.op[last] === Op.Return) returned.add(ir.a[last]!);
	}
	const shapes = new Map<string, { names: ReadonlyArray<string>; count: number }>();
	let most: PartialRecord["names"] | undefined;
	let count = 0;
	for (const value of returned) {
		if (ir.op[value] === Op.Phi) {
			for (let at = phis.phiStart[value]!; at < phis.phiStart[value + 1]!; at++)
				returned.add(phis.phiValues[at]!);
			continue;
		}
		const names = ir.op[value] === Op.Object ? literalNames(ir, value) : undefined;
		if (names === undefined || names.length === 0 || names.length > MAX_FIELDS) continue;
		const isOwn = [...fates.of(value)].every(
			({ site, flags, name }) =>
				(flags & (Fate.transfer | Fate.nullish)) !== 0 ||
				ir.op[site] === Op.Return ||
				(name !== undefined && (flags & Fate.helper) === 0 && names.includes(name)),
		);
		if (!isOwn) continue;
		const key = namesKey(names);
		const shape = shapes.get(key) ?? { names, count: 0 };
		shapes.set(key, shape);
		shape.count++;
		// An early return is often the special case with less to say.
		if (
			shape.count > count ||
			(shape.count === count && names.length >= (most?.length ?? 0))
		)
			({ names: most, count } = shape);
	}
	return most === undefined || new Set(most).size < most.length
		? undefined
		: {
				names: most,
				bytes: familyBytes(ir),
				...(takesRegisters(body) ? { parameters: ir.params } : {}),
			};
}

function areAlike(ir: FamilyIr, literals: ReadonlyArray<number>): boolean {
	const shapes = literals.map((literal) => JSON.stringify(definedNames(ir, literal)));
	return shapes.every((shape) => shape === shapes[0]);
}

/** What makes the fields of literals Numbers, for those that parameters can make one. */
function numbersMade(
	ir: FamilyIr,
	literals: ReadonlyArray<number>,
	numbersIn: NumberNeeds,
): Pick<MadeRecord, "numbers"> {
	const needed = new Map<string, ParameterSet>();
	for (const literal of literals)
		for (const [at, name] of literalNames(ir, literal)!.entries()) {
			const needs = numbersIn.of(ir.operands[ir.b[literal]! + at]!);
			const known = needed.get(name) ?? 0;
			needed.set(name, passesOn(needs) ? union(known, needs) : NEVER);
		}
	const numbers = [...needed].filter(([, needs]) => needs !== NEVER);
	return numbers.length === 0 ? {} : { numbers: Object.fromEntries(numbers) };
}

/** Whether a literal keeps the fields it was made with, given that `literalFields` holds. */
function isUnwritten({ ir, fates }: FamilyAnalysis, literal: number): boolean {
	for (const { site, flags } of fates.of(literal))
		if (
			!(
				(flags & (Fate.read | Fate.iterates | Fate.transfer)) !== 0 ||
				ir.op[site] === Op.Return
			)
		)
			return false;
	return true;
}

/**
 * Which values the family only returns, directly or through phis. The first value that
 * meets a phi has each use and input of the phis looked at once, and that answers for
 * every other one.
 */
class Returns {
	readonly #analysis: FamilyAnalysis;
	/** The phis that something reads before they are returned, or that lead to one. */
	#read: ReadonlySet<number> | undefined;

	constructor(analysis: FamilyAnalysis) {
		this.#analysis = analysis;
	}

	/** Whether nothing reads `value` before the family returns it. */
	only(value: number): boolean {
		const { ir, fates } = this.#analysis;
		for (const { site, flags } of fates.of(value))
			if ((flags & Fate.transfer) === 0 && ir.op[site] !== Op.Return) return false;
		return this.behind(value);
	}

	/** The same for what the phis that take `value` do with it. */
	behind(value: number): boolean {
		const { ir, fates, phis } = this.#analysis;
		const takers = fates.takers(value);
		if (takers.length === 0) return true;
		if (this.#read === undefined) {
			const read = new Set<number>();
			for (let phi = 0; phi < ir.length; phi++) {
				if (ir.op[phi] !== Op.Phi) continue;
				for (const { site, flags } of fates.of(phi)) {
					if ((flags & Fate.transfer) !== 0 || ir.op[site] === Op.Return) continue;
					read.add(phi);
					break;
				}
			}
			for (const phi of read)
				for (let at = phis.phiStart[phi]!; at < phis.phiStart[phi + 1]!; at++)
					if (ir.op[phis.phiValues[at]!] === Op.Phi) read.add(phis.phiValues[at]!);
			this.#read = read;
		}
		return takers.every((taker) => ir.op[taker] === Op.Phi && !this.#read!.has(taker));
	}
}

/**
 * The kinds of a literal's own fields when the family returns it, or
 * undefined when other code may have changed them: the object is handed on, or it
 * defines a member whose code runs when the object is read or written.
 */
function literalFields(
	analysis: FamilyAnalysis,
	returns: Returns,
	literal: number,
): Record<string, number> | undefined {
	const { ir } = analysis;
	const names = definedNames(ir, literal);
	if (names === undefined) return undefined;
	const fields: Record<string, number> = {};
	for (const [entry, name] of names.entries())
		fields[name] =
			entry < ir.c[literal]!
				? kindsOf(analysis, ir.operands[ir.b[literal]! + entry]!)
				: name === ITERATED
					? Type.undefined
					: Type.number;
	return fieldsAfterStores(analysis, returns, [literal], fields);
}

/**
 * Widens `fields` with every store of the family to an object, whose reads are
 * `objects`. A store to another name says nothing: a setter it inherits may run.
 */
function fieldsAfterStores(
	analysis: FamilyAnalysis,
	returns: Returns,
	objects: Iterable<number>,
	fields: Record<string, number>,
): Record<string, number> | undefined {
	const { ir, fates } = analysis;
	for (const object of objects) {
		let isTaken = false;
		for (const { site, name, flags } of fates.of(object)) {
			if (ir.op[site] === Op.Return) continue;
			if (name !== undefined) {
				if (!Object.hasOwn(fields, name)) return undefined;
				if ((flags & Fate.write) !== 0) {
					if (name === "length" && Object.hasOwn(fields, ITERATED)) return undefined;
					const written =
						(flags & Fate.helper) === 0 ? ir.c[site]! : ir.operands[ir.b[site]! + 2]!;
					fields[name]! |= analysis.kindsIn(written, analysis.blockOf[site]!);
				}
			} else if ((flags & Fate.iterates) !== 0) {
				if (iteratedFields(ir, site) === undefined || !Object.hasOwn(fields, ITERATED))
					return undefined;
			} else if ((flags & Fate.transfer) !== 0) isTaken = true;
			else return undefined;
		}
		if (isTaken && !returns.behind(object)) return undefined;
	}
	return fields;
}

const CONSTRUCTS_PARENT: ReadonlySet<number> = new Set([
	Runtime.superConstruct,
	Runtime.superConstructIterable,
	Runtime.superConstructSpread,
]);

/** The fields a class without a parent declares, with every kind its constructor stores. */
function instanceOf(analysis: FamilyAnalysis): Record<string, number> | undefined {
	const { ir } = analysis;
	const fields: Record<string, number> = {};
	const objects: Array<number> = [];
	for (let index = 0; index < ir.length; index++) {
		const op = ir.op[index];
		if (op === Op.This) objects.push(index);
		else if (op === Op.Return) {
			const returned = ir.op[ir.a[index]!];
			if (returned !== Op.Undefined && returned !== Op.This) return undefined;
		} else if (op === Op.Runtime) {
			const name = ir.a[index];
			if (CONSTRUCTS_PARENT.has(name!)) return undefined;
			if (name !== Runtime.defineField) continue;
			const field = definedFieldName(ir, index);
			if (field === undefined) return undefined;
			fields[field] =
				(fields[field] ?? 0) |
				analysis.kindsIn(ir.operands[ir.b[index]! + 2]!, analysis.blockOf[index]!);
		}
	}
	return Object.keys(fields).length === 0
		? undefined
		: fieldsAfterStores(analysis, new Returns(analysis), objects, fields);
}

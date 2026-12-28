import { FamilyAnalysis } from "./analysis.ts";
import type { OptionalRevisits } from "./analysis.ts";
import { familyBytes, FRAME_BYTES, MOVE_BYTES, operationBytes } from "./code-size.ts";
import { refusedCopies, varyingArguments } from "./copies.ts";
import type { CopyableBody } from "./copies.ts";
import { argumentUse, definedNames, Demands, onlyRefusesNullish } from "./demand.ts";
import type { ArgumentUse, CarriedDemand, Demand, Hand } from "./demand.ts";
import { isConstruct } from "./effects.ts";
import {
	accessedField,
	carriedFields,
	isLiteral,
	ITERATED,
	iteratedFields,
	literalNames,
	writesProperty,
} from "./fields.ts";
import { CommonJSParameter, COMMONJS_WRAPPER } from "./graph.ts";
import {
	cellSlot,
	FamilyFlag,
	hasFamilyFlag,
	isBinary,
	isComparison,
	lacksFamilyFlag,
	LAST_OP,
	Op,
} from "./ir.ts";
import type { FamilyIr } from "./ir.ts";
import { lateUse } from "./late-objects.ts";
import { runtime } from "./runtime-operations.ts";
import { kindsByOperation } from "./types.ts";
import { ANY, Type } from "./value-types.ts";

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
	/** Whatever the classes of the module have as a method of this name, for such an object. */
	method: "d",
} as const;
type RootLetter = (typeof Root)[keyof typeof Root];

/** `new` for an instance the value constructs, or a member name after a dot. */
export type Step = "new" | `.${string}`;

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

/** A longer path is a chain no program resolves in practice, or one that grows in a loop. */
const PATH_LIMIT = 6;

/**
 * The kinds a result can have, as `Type` bits, and those of the fields of an object
 * nothing else refers to yet. A field is listed only while the object defines it itself.
 */
export interface ResultFact {
	readonly kinds: number;
	readonly fields?: Readonly<Record<string, number>>;
}

/** The results a family returns itself, and the calls whose results it returns unread. */
export interface FamilyResult extends ResultFact {
	readonly calls?: ReadonlyArray<Origin>;
	/** Classes whose new instances it returns. */
	readonly constructs?: ReadonlyArray<Origin>;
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

/** What a call's own family does with the result, so that nothing else becomes a dependency. */
export interface ConsumedResult {
	readonly kinds?: true;
	readonly fields?: ReadonlyArray<string>;
	/**
	 * The other names it reads of the result. Reading one the object doesn't define itself
	 * may run a getter, which gets the object and can change any of its fields. So the kinds
	 * of `fields` hold only while the object defines every name that is read.
	 */
	readonly others?: ReadonlyArray<string>;
	/**
	 * Of a function of the same module: the fields that are all it asks of the result, apart
	 * from what `hands` do.
	 */
	readonly demand?: Demand;
	/** The calls that get the result too: the function each calls, and as which argument. */
	readonly hands?: ReadonlyArray<readonly [callee: Origin, argument: number]>;
	/** Some path needs the object itself, which takes all of its fields to make there. */
	readonly whole?: true;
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
	/** They are a `new` of the callee, which can only take a copy of its body. */
	readonly constructs?: true;
	readonly consumes?: ConsumedResult;
	/**
	 * Per argument: the parameters of the calling family that have to be Numbers for it to
	 * be one, or `NEVER`. Left out when that says nothing about any argument.
	 */
	readonly numbers?: ReadonlyArray<ParameterSet>;
	/** Per argument: the record it is, or null. Left out when no argument is one. */
	readonly records?: ReadonlyArray<PassedRecord | null>;
	/** None of its calls can take a copy of the callee's body, so none depends on it. */
	readonly kept?: true;
	/** The parameters that get a constant from none of the calls that can. */
	readonly varying?: ParameterSet;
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
	  }
	| { readonly parameter: number }
	/** The requests of the family whose results it can be. */
	| { readonly made: ReadonlyArray<number> };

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
	/** Per class: the class it extends. */
	readonly parents: ReadonlyArray<readonly [family: string, parent: Origin]>;
	/** Per member name: the instances stored under it. */
	readonly instances: ReadonlyArray<readonly [name: string, value: Found]>;
}

/** A family's part of its declaration's description. */
export interface FamilyCalls {
	/** A class constructor, which a call without `new` never enters. */
	readonly needsNew?: true;
	/** It runs direct `eval`, which can store to any binding of the module. */
	readonly evaluates?: true;
	readonly requests?: ReadonlyArray<CallRequest>;
	/**
	 * What builtins ask of the callbacks it passes them. No call here depends on the answer,
	 * since a builtin finds the entries of a callback through its definition row.
	 */
	readonly callbacks?: ReadonlyArray<CallRequest>;
	readonly result?: FamilyResult;
	/** In a class without a parent: the fields each instance has once constructed. */
	readonly instance?: Readonly<Record<string, number>>;
	readonly numeric?: NumericUse;
	readonly arguments?: ArgumentUses;
	/** Its body, when a caller can gain by a copy of it. */
	readonly copy?: CopyableBody;
	/** In the family that stands for the declaration. */
	readonly definitions?: CallDefinitions;
}

/** More origins than are worth following, which leaves a value without a candidate. */
export const SEVERAL = "several";
/** Every origin a value is known to have, which may leave out ones nothing is known of. */
export type Found = ReadonlyArray<Origin> | typeof SEVERAL;

const NONE: ReadonlyArray<Origin> = [];
const ALTERNATIVES = 4;

/**
 * What describing a family finds for the callee of one call: the one function the language
 * fixes, origins to resolve, more origins than it follows, none at all, or a construction
 * that no copy can take.
 */
export type CalleeFound = "exact" | "origins" | "several" | "none" | "refused";

type CallObserver = (ir: FamilyIr, call: number, found: CalleeFound) => void;

let observer: CallObserver | undefined;

/** Diagnostic mode: tells what the callee of every described call comes to from now on. */
export function observeCalls(observe: CallObserver | undefined): void {
	observer = observe;
}

export function join(left: Found, right: Found): Found {
	if (left === SEVERAL || right === SEVERAL) return SEVERAL;
	if (left.length === 0 || left === right) return right;
	if (right.length === 0) return left;
	const joined = [...left];
	for (const origin of right) if (!joined.includes(origin)) joined.push(origin);
	return joined.length > ALTERNATIVES ? SEVERAL : joined;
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
	return steps >= PATH_LIMIT;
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
	/** A literal's place among those of its family, which edits elsewhere in it leave alone. */
	readonly literals: Map<number, number>;
	/** The stores to its capture vector, by binding. */
	readonly captures: Map<string, Array<Store>>;
	/** Its call operations. */
	readonly calls: Array<number>;
	evaluates: boolean;
	/** Whether its phis count as looked at, which the first search that meets one pays for. */
	joinsRead: boolean;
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

/** Describes the calls of one declaration, by family. */
export function describeCalls(
	declaration: Declaration,
): Map<string, { readonly calls: FamilyCalls; readonly sites: CallSites }> {
	const reader = new OriginReader(declaration);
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
		const { requests, sites } = requestsOf(
			reader,
			body,
			analysis,
			uses,
			numbersIn,
			numeric !== undefined && (numeric.converts.length > 0 || numeric.returns! > 0),
			passedOn,
			revisits,
		);
		const result = isClass
			? undefined
			: (suspendedResult(ir) ??
				resultOf(reader, body, analysis, returns, passedOn, numbersIn, revisits));
		const instance = isClass ? instanceOf(analysis) : undefined;
		analysis.handOver();
		const passed = callbacksOf(reader, body, revisits);
		const callbacks = passed.map(({ request }) => request);
		const calls: Description["calls"] = {
			needsNew: isClass ? true : undefined,
			evaluates: body.evaluates ? true : undefined,
			requests: requests.length > 0 ? requests : undefined,
			callbacks: callbacks.length > 0 ? callbacks : undefined,
			result,
			instance,
			numeric,
			arguments: uses,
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
	const definitions = reader.definitions(requested);
	const [first] = described.values();
	if (definitions !== undefined && first !== undefined)
		first.calls.definitions = definitions;
	for (const [name, { calls }] of described)
		if (Object.values(calls).every((part) => part === undefined)) described.delete(name);
	return described;
}

/** The runtime operations that move, store or create what a call may reach. */
const Runtime = {
	assignContext: runtime("assignContext"),
	classLink: runtime("classLink"),
	construct: runtime("construct"),
	constructIterable: runtime("constructIterable"),
	constructSpread: runtime("constructSpread"),
	copyContext: runtime("copyContext"),
	defineField: runtime("defineField"),
	defineMethod: runtime("defineMethod"),
	definePrivate: runtime("definePrivate"),
	directEval: runtime("directEval"),
	initializeContext: runtime("initializeContext"),
	loadPrivate: runtime("loadPrivate"),
	newContext: runtime("newContext"),
	privateName: runtime("privateName"),
	rawContext: runtime("rawContext"),
	readContext: runtime("readContext"),
	requireThis: runtime("requireThis"),
	sloppyThis: runtime("sloppyThis"),
	storePrivate: runtime("storePrivate"),
	superConstruct: runtime("superConstruct"),
	superConstructIterable: runtime("superConstructIterable"),
	superConstructSpread: runtime("superConstructSpread"),
	superGet: runtime("superGet"),
} as const;

/** The operations `#file` handles. The scan over all others stays small, so V8 compiles it once. */
const FILED = new Uint8Array(LAST_OP + 1);
for (const op of [
	Op.Call,
	Op.CallValue,
	Op.CallMethod,
	Op.SetNamed,
	Op.SetNamedSloppy,
	Op.Object,
	Op.CaptureStore,
	Op.ModuleInitialize,
	Op.ModuleAssign,
	Op.Runtime,
])
	FILED[op] = 1;

/** Reads the origins of values across the families of one declaration. */
class OriginReader {
	readonly bodies: ReadonlyArray<Body>;
	readonly #byName = new Map<string, Body>();
	readonly #stores = new Map<string, Array<Store>>();
	readonly #contexts: Array<CellStore> = [];
	readonly #slots: Array<CellStore> = [];
	readonly #privates: Array<Store & { key: number }> = [];
	readonly #parents: Array<Store> = [];
	#contextCells: Map<string, Array<CellStore>> | undefined;
	#privateCells: Map<Origin, Array<Store>> | undefined;
	#links: Map<Origin, Store> | undefined;
	#receivers: Map<Body, Found> | undefined;
	#contextsSeen: boolean | undefined;
	#instances: ReadonlyMap<string, ReadonlyArray<Store>> | undefined;
	/** What the search that runs may still look at, when its answer can be left out. */
	#revisits: OptionalRevisits | undefined;
	/** Whether that search ran out, so that what it was working on may be incomplete. */
	#stopped = false;

	constructor(declaration: Declaration) {
		for (const [name, { ir, owner }] of declaration)
			this.#byName.set(name, {
				name,
				ir,
				owner,
				origins: new Map(),
				literals: new Map(),
				captures: new Map(),
				calls: [],
				evaluates: false,
				joinsRead: false,
			});
		this.bodies = [...this.#byName.values()];
		for (const body of this.bodies) this.#collect(body);
	}

	/** Files every store of a family under what it stores to, and lists its calls. */
	#collect(body: Body): void {
		const { op, length } = body.ir;
		for (let index = 0; index < length; index++)
			if (FILED[op[index]!] === 1) this.#file(body, index);
	}

	#store(name: string, body: Body, object: number, value: number): void {
		const known = this.#stores.get(name);
		const entry = { body, object, value };
		if (known === undefined) this.#stores.set(name, [entry]);
		else known.push(entry);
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
				break;
			case Op.SetNamed:
			case Op.SetNamedSloppy:
				this.#store(ir.names[ir.b[index]!]!, body, ir.a[index]!, ir.c[index]!);
				break;
			case Op.Object: {
				const start = ir.b[index]!;
				body.literals.set(index, body.literals.size);
				ir.literals[ir.a[index]!]!.forEach(({ kind, name }, entry) => {
					if (kind === "data") this.#store(name, body, index, operands[start + entry]!);
				});
				break;
			}
			case Op.CaptureStore: {
				const binding = ir.bindings[ir.a[index]!]!;
				const known = body.captures.get(binding);
				const entry = { body, object: ir.c[index]!, value: ir.b[index]! };
				if (known === undefined) body.captures.set(binding, [entry]);
				// Each closure gets a vector of its own, nearly always of the same values.
				else if (known.at(-1)!.value !== entry.value) known.push(entry);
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
						break;
					}
					case Runtime.initializeContext:
					case Runtime.assignContext:
						this.#contexts.push({
							body,
							object: first,
							slot: numberAt(ir, second),
							value: third,
							assigned: ir.a[index] === Runtime.assignContext,
						});
						break;
					case Runtime.definePrivate:
					case Runtime.storePrivate:
						this.#privates.push({ body, object: first, key: second, value: third });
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
				}
			}
		}
	}

	/** Where a value comes from. */
	originOf(body: Body, value: number): Found {
		if (!this.#mayLook()) return NONE;
		const known = body.origins.get(value);
		if (known !== undefined) return known;
		// A value that depends on itself adds nothing to what its other sources say.
		body.origins.set(value, NONE);
		const found = this.#read(body, value);
		if (this.#stopped) body.origins.delete(value);
		else if (found !== NONE) body.origins.set(value, found);
		return found;
	}

	/**
	 * `originOf` for an answer that can be left out. It takes each look from `revisits`
	 * before it is made, and answers nothing when they end first. Only what the search had
	 * finished by then is kept.
	 */
	originWithin(body: Body, value: number, revisits: OptionalRevisits): Found | undefined {
		this.#revisits = revisits;
		const found = this.originOf(body, value);
		const stopped = this.#stopped;
		this.#revisits = undefined;
		this.#stopped = false;
		return stopped ? undefined : found;
	}

	/** Pays for looking at that many operations or stores. */
	#mayLook(visits = 1): boolean {
		if (!this.#stopped && this.#revisits?.spend(visits) === false) this.#stopped = true;
		return !this.#stopped;
	}

	#read(body: Body, value: number): Found {
		const { ir } = body;
		const a = ir.a[value]!;
		const b = ir.b[value]!;
		switch (ir.op[value]) {
			case Op.Param:
				if (body.name !== COMMONJS_WRAPPER) return NONE;
				if (a === CommonJSParameter.exports) return [EXPORTS];
				return a === CommonJSParameter.module ? [Root.module] : NONE;
			case Op.Phi: {
				if (!body.joinsRead && !this.#mayLook(ir.blocks)) return NONE;
				body.joinsRead = true;
				// Followed after the visit, so that a chain of phis takes no more stack.
				const inputs: Array<number> = [];
				FamilyAnalysis.visitPhi(ir, "calls", value, (input) => inputs.push(input) > 0);
				let found: Found = NONE;
				for (const input of inputs) {
					if (found === SEVERAL || this.#stopped) break;
					found = join(found, this.originOf(body, input));
				}
				return found;
			}
			case Op.This:
				return this.#receiverOf(body);
			case Op.Closure:
				return rooted(Root.function, ir.closures[a]!);
			case Op.FunctionValue: {
				const callee = ir.callees[a]!;
				return callee.kind === "local" ? rooted(Root.function, callee.family) : NONE;
			}
			case Op.Object:
				return rooted(Root.object, `${body.name}@${body.literals.get(value)!}`);
			case Op.ConstantRead: {
				const { specifier, name, namespace, dynamic } = ir.constantRefs[a]!;
				if (specifier === null || dynamic || isBuiltin(specifier)) return NONE;
				return namespace ? rooted(Root.namespace, specifier) : imported(specifier, name);
			}
			case Op.ModuleRead:
				return [`${Root.slot}${cellSlot(ir.c[value]!)}`];
			case Op.CaptureRead:
				return this.#storedAt(this.#captureStores(body, value));
			case Op.GetNamed: {
				const name = ir.names[b]!;
				const object = this.originOf(body, a);
				return object.length === 0
					? this.#memberOfUnknown(name)
					: step(object, `.${name}`);
			}
			case Op.CallValue: {
				const specifier = ir.c[value] === 1 ? stringAt(ir, ir.operands[b]!) : undefined;
				return specifier !== undefined &&
					!isBuiltin(specifier) &&
					this.#isRequire(body, a)
					? rooted(Root.require, specifier)
					: NONE;
			}
			case Op.Runtime:
				return this.#readRuntime(body, value);
			default:
				return NONE;
		}
	}

	/** The stores to the owner's binding that a `CaptureRead` reads. */
	#captureStores({ ir, owner }: Body, read: number): ReadonlyArray<Store> {
		const captures = owner === null ? undefined : this.#byName.get(owner)?.captures;
		return captures?.get(ir.bindings[ir.a[read]!]!) ?? [];
	}

	/** Every origin the values of `stores` have. */
	#storedAt(stores: ReadonlyArray<Store>): Found {
		let found: Found = NONE;
		for (const { body, value } of stores) {
			if (found === SEVERAL || this.#stopped) break;
			found = join(found, this.originOf(body, value));
		}
		return found;
	}

	#readRuntime(body: Body, value: number): Found {
		const { ir } = body;
		const start = ir.b[value]!;
		const operand = (entry: number) => ir.operands[start + entry]!;
		switch (ir.a[value]) {
			case Runtime.construct:
			case Runtime.constructIterable:
			case Runtime.constructSpread:
				return step(this.originOf(body, operand(0)), "new");
			case Runtime.newContext:
			case Runtime.privateName:
				return rooted(Root.object, `${body.name}#${value}`);
			case Runtime.copyContext:
			case Runtime.requireThis:
			case Runtime.sloppyThis:
				return this.originOf(body, operand(0));
			case Runtime.readContext:
			case Runtime.rawContext:
				return this.#storedAt(this.#contextStores(body, operand(0), operand(1)));
			case Runtime.loadPrivate:
				return this.#storedAt(this.#privateStores(body, operand(1)));
			case Runtime.superConstruct:
			case Runtime.superConstructIterable:
			case Runtime.superConstructSpread:
				return this.#receiverOf(body);
			case Runtime.superGet: {
				const member = stringAt(ir, operand(1));
				const receiver = onlyOrigin(this.originOf(body, operand(2)));
				if (member === undefined || receiver?.startsWith(Root.function) !== true)
					return NONE;
				const root = rootOf(receiver);
				const link = this.#linkOf(root);
				if (link === undefined) return NONE;
				const parent = this.originOf(link.body, link.value);
				return step(receiver === root ? parent : step(parent, "new"), `.${member}`);
			}
			default:
				return NONE;
		}
	}

	/** The first store that gives the class with this root a parent. */
	#linkOf(root: Origin): Store | undefined {
		if (this.#links === undefined) {
			this.#links = new Map();
			for (const link of this.#parents) {
				const child = onlyOrigin(this.originOf(link.body, link.object));
				if (this.#stopped) return (this.#links = undefined);
				if (child !== undefined && !this.#links.has(rootOf(child)))
					this.#links.set(rootOf(child), link);
			}
		}
		return this.#links.get(root);
	}

	/**
	 * The function a value holds for certain: a closure, or a binding whose only store
	 * is the initialization that reads and calls wait for.
	 */
	exactOf(from: Body, value: number): Origin | undefined {
		let body = from;
		// Bindings that are initialized with each other lead back here, and hold nothing.
		const followed = new Set<Store>();
		for (;;) {
			const { ir } = body;
			let stores: ReadonlyArray<Store>;
			switch (ir.op[value]) {
				case Op.Closure:
				case Op.FunctionValue:
				case Op.ModuleRead:
				case Op.ConstantRead:
					return onlyOrigin(this.originOf(body, value));
				case Op.CaptureRead:
					// Each closure of the owner took a value of its own.
					stores = this.#captureStores(body, value);
					break;
				case Op.Runtime: {
					if (ir.a[value] !== Runtime.readContext || !this.#seesContexts())
						return undefined;
					const start = ir.b[value]!;
					const cells = this.#contextStores(
						body,
						ir.operands[start]!,
						ir.operands[start + 1]!,
					);
					if (cells[0]?.assigned) return undefined;
					stores = cells;
					break;
				}
				default:
					return undefined;
			}
			const [store] = stores;
			if (store === undefined || stores.length > 1 || followed.has(store))
				return undefined;
			followed.add(store);
			({ body, value } = store);
		}
	}

	/**
	 * Everything the declaration stores that a path can reach, in a stable order. No
	 * other declaration can name an object literal, so what one holds is left out when
	 * neither `requests` nor another definition leads to it.
	 */
	definitions(requests: ReadonlyArray<CallRequest>): CallDefinitions | undefined {
		const slots = new Map<number, { value: Found; exact: boolean }>();
		for (const { body, slot, value, assigned } of this.#slots) {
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
				if (value.length === 0) continue;
				const objects = this.originOf(store.body, store.object);
				if (objects === SEVERAL) continue;
				for (const object of objects) {
					const key = stepOf(object, `.${name}`);
					const known = members.get(key)?.value ?? NONE;
					members.set(key, { object, name, value: join(known, value) });
				}
			}
		}
		const parents: Array<readonly [string, Origin]> = [];
		for (const { body, object, value } of this.#parents) {
			const child = onlyOrigin(this.originOf(body, object));
			const parent = onlyOrigin(this.originOf(body, value));
			if (child?.startsWith(Root.function) && parent !== undefined)
				parents.push([rootOf(child).slice(1), parent]);
		}
		const instances = [...this.#instanceStores()].map(
			([name, stores]) => [name, this.#storedAt(stores)] as const,
		);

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
		for (const literal of reached) literals.get(literal)?.forEach(reach);

		const kept = [...members.values()].filter(
			({ object }) => !object.startsWith(Root.object) || reached.has(rootOf(object)),
		);
		return slots.size + kept.length + parents.length + instances.length === 0
			? undefined
			: {
					slots: [...slots].map(([slot, { value, exact }]) => [slot, value, exact]),
					members: kept.map(({ object, name, value }) => [object, name, value]),
					parents,
					instances,
				};
	}

	/** `require` itself, which only the wrapper of a CommonJS module receives. */
	#isRequire(body: Body, value: number): boolean {
		if (!this.#mayLook()) return false;
		const { ir } = body;
		if (ir.op[value] === Op.Param)
			return body.name === COMMONJS_WRAPPER && ir.a[value] === CommonJSParameter.require;
		if (ir.op[value] !== Op.CaptureRead) return false;
		const stores = this.#captureStores(body, value);
		return (
			stores.length > 0 &&
			stores.every((store) => this.#isRequire(store.body, store.value))
		);
	}

	#memberOfUnknown(name: string): Found {
		return this.#instanceStores().has(name) ? rooted(Root.member, name) : NONE;
	}

	/** The stores of a new instance, by member name. */
	#instanceStores(): ReadonlyMap<string, ReadonlyArray<Store>> {
		if (this.#instances !== undefined) return this.#instances;
		const instances = new Map<string, ReadonlyArray<Store>>();
		for (const [name, stores] of this.#stores) {
			const found = stores.filter(({ body, value }) => isConstructed(body, value, 0));
			if (found.length > 0) instances.set(name, found);
		}
		return (this.#instances = instances);
	}

	/**
	 * The object a family's `this` most likely is: an instance of its class, or the
	 * object it was stored on.
	 */
	#receiverOf(body: Body): Found {
		const isClass = body.ir.classConstructor !== undefined;
		const found = isClass ? undefined : this.#allReceivers()?.get(body);
		if (found !== undefined) return found;
		return isClass || body.ir.constructible
			? step(rooted(Root.function, body.name), "new")
			: NONE;
	}

	/** The objects that methods were stored on, unless the search ends before all are known. */
	#allReceivers(): ReadonlyMap<Body, Found> | undefined {
		if (this.#receivers !== undefined) return this.#receivers;
		this.#receivers = new Map();
		for (const stores of [...this.#stores.values(), this.#privates])
			for (const store of stores) {
				this.#receive(store);
				if (this.#stopped) return (this.#receivers = undefined);
			}
		return this.#receivers;
	}

	#receive({ body, object, value }: Store): void {
		if (!this.#mayLook()) return;
		const { ir } = body;
		if (ir.op[value] !== Op.Closure) return;
		const method = this.#byName.get(ir.closures[ir.a[value]!]!);
		if (method === undefined || method.ir.classConstructor !== undefined) return;
		const stored = this.originOf(body, object);
		const owners =
			stored === SEVERAL
				? stored
				: stored.map((origin) =>
						origin.endsWith("\n.prototype")
							? stepOf(origin.slice(0, origin.lastIndexOf("\n")), "new")
							: origin,
					);
		this.#receivers!.set(method, join(this.#receivers!.get(method) ?? NONE, owners));
	}

	/** Whether every store to a context is filed under it, so that none can be missing. */
	#seesContexts(): boolean {
		return (this.#contextsSeen ??= this.#contexts.every(
			({ body, object }) => onlyOrigin(this.originOf(body, object)) !== undefined,
		));
	}

	#contextStores(body: Body, context: number, slot: number): ReadonlyArray<CellStore> {
		if (this.#contextCells === undefined) {
			this.#contextCells = new Map();
			for (const store of this.#contexts) {
				const found = onlyOrigin(this.originOf(store.body, store.object));
				if (this.#stopped) {
					this.#contextCells = undefined;
					return [];
				}
				if (found === undefined) continue;
				const key = `${rootOf(found)}@${store.slot}`;
				const known = this.#contextCells.get(key);
				if (known === undefined) this.#contextCells.set(key, [store]);
				else known.push(store);
			}
		}
		const found = onlyOrigin(this.originOf(body, context));
		if (found === undefined) return [];
		return this.#contextCells.get(`${rootOf(found)}@${numberAt(body.ir, slot)}`) ?? [];
	}

	#privateStores(body: Body, key: number): ReadonlyArray<Store> {
		if (this.#privateCells === undefined) {
			this.#privateCells = new Map();
			for (const store of this.#privates) {
				const found = onlyOrigin(this.originOf(store.body, store.key));
				if (this.#stopped) {
					this.#privateCells = undefined;
					return [];
				}
				if (found === undefined) continue;
				const known = this.#privateCells.get(rootOf(found));
				if (known === undefined) this.#privateCells.set(rootOf(found), [store]);
				else known.push(store);
			}
		}
		const found = onlyOrigin(this.originOf(body, key));
		return (
			(found === undefined ? undefined : this.#privateCells.get(rootOf(found))) ?? []
		);
	}
}

/** Whether `value` is, or may be through a phi, the result of a `new`. */
function isConstructed(body: Body, value: number, depth: number): boolean {
	const { ir } = body;
	if (ir.op[value] === Op.Phi) {
		if (depth === 3) return false;
		body.joinsRead = true;
		let found = false;
		FamilyAnalysis.visitPhi(ir, "calls", value, (input) => {
			found = isConstructed(body, input, depth + 1);
			return !found;
		});
		return found;
	}
	return isConstruct(ir, value);
}

/** Whether a specifier names a runtime module, which has no compiled family to call. */
function isBuiltin(specifier: string): boolean {
	return specifier.startsWith("node:");
}

function numberAt(ir: FamilyIr, value: number): number {
	return ir.op[value] === Op.Number ? ir.constants[ir.a[value]!]! : NaN;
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
 * What a method call of an object nothing is known of asks for: a copy of each method that
 * it can reach, when that may save it an object that it makes to pass.
 */
function methodOfUnknown(
	reader: OriginReader,
	body: Body,
	call: number,
	refuses: ReturnType<typeof refusedCopies>,
): Found | undefined {
	const { ir } = body;
	const method = ir.a[call]!;
	if (ir.op[call] !== Op.CallMethod || ir.op[method] !== Op.GetNamed) return undefined;
	const start = ir.b[call]!;
	const passed = ir.operands.subarray(start + 1, start + ir.c[call]!);
	return passed.some((value) => isLiteral(ir.op[value]!)) &&
		refuses(call) === undefined &&
		reader.originOf(body, method).length === 0
		? rooted(Root.method, ir.names[ir.b[method]!]!)
		: undefined;
}

function requestsOf(
	reader: OriginReader,
	body: Body,
	analysis: FamilyAnalysis,
	uses: ArgumentUses | undefined,
	numbersIn: NumberNeeds,
	specializes: boolean,
	passedOn: ReadonlySet<number>,
	revisits: OptionalRevisits,
): { requests: Array<CallRequest>; sites: Array<Array<number>> } {
	const { ir } = body;
	const requests: Array<CallRequest> = [];
	const sites: Array<Array<number>> = [];
	const known = new Map<string, Array<number>>();
	const refuses = refusedCopies(ir, () => analysis);
	const mayTake = (call: number, argument: number) =>
		argument < SIGNATURE_PARAMETERS && callsLocal(ir, call);
	const demands = new Demands(analysis, revisits, mayTake);
	const late = new LateUses(analysis, revisits, mayTake);
	const recordsIn = new PrivateRecords(analysis, revisits, demands, late, (value) => {
		const needs = numbersIn.of(value);
		return needs === 0 || (specializes && passesOn(needs)) ? needs : NEVER;
	});
	for (const index of body.calls) {
		const exact = ir.op[index] === Op.Call;
		const constructs = isConstruct(ir, index);
		if (constructs && refuses(index) !== undefined) {
			observer?.(ir, index, "refused");
			continue;
		}
		const named = exact ? calledFamily(ir, index) : undefined;
		const callee = exact
			? named === undefined
				? NONE
				: [named]
			: (methodOfUnknown(reader, body, index, refuses) ??
				reader.originOf(body, constructs ? ir.operands[ir.b[index]!]! : ir.a[index]!));
		if (callee === SEVERAL || callee.length === 0) {
			observer?.(ir, index, callee === SEVERAL ? "several" : "none");
			continue;
		}
		observer?.(ir, index, exact ? "exact" : "origins");
		if (constructs) {
			const key = `new ${JSON.stringify(callee)}`;
			const same = known.get(key);
			if (same !== undefined) same.push(index);
			else {
				const at = [index];
				known.set(key, at);
				sites.push(at);
				requests.push({ callee, constructs });
			}
			continue;
		}
		const numbers = numbersPassed(ir, numbersIn, index, specializes);
		const records = exact ? recordsPassed(ir, recordsIn, uses, index) : undefined;
		const asked = passedOn.has(index)
			? RETURNED
			: (consumedResult(analysis, index, demands, late) ??
				(records !== undefined && isUnused(analysis, index) ? NO_FIELDS : undefined));
		const consumes =
			(asked?.demand ?? asked?.returned) !== undefined && refuses(index) === "handler"
				? { ...asked, handled: true as const }
				: asked;
		// One answer serves every call of a request, so calls share one only when all they ask
		// is equal, and whether they need a guard. The usual request is its one origin, which
		// starts with a letter.
		const key =
			callee.length === 1 &&
			consumes === undefined &&
			numbers === undefined &&
			records === undefined
				? exact
					? `!${callee[0]!}`
					: callee[0]!
				: // A record names the one call that makes it.
					JSON.stringify([
						callee,
						exact,
						consumes,
						numbers,
						records,
						...(consumes?.hands === undefined && !consumes?.whole ? [] : [index]),
					]);
		const same = known.get(key);
		if (same !== undefined) {
			same.push(index);
			continue;
		}
		const at = [index];
		known.set(key, at);
		sites.push(at);
		requests.push({
			callee,
			...(exact ? { exact } : {}),
			...(consumes === undefined ? {} : { consumes }),
			...(numbers === undefined ? {} : { numbers }),
			...(records === undefined ? {} : { records }),
		});
	}
	for (const [index, at] of sites.entries()) {
		const taking = at.filter((call) => refuses(call) === undefined);
		const varying = taking.reduce((all, call) => all & varyingArguments(ir, call), -1);
		if (taking.length === 0) requests[index] = { ...requests[index]!, kept: true };
		else if (varying !== 0) requests[index] = { ...requests[index]!, varying };
	}
	// A call of the function itself counts even then: it has to reach the same entry.
	const itself = Root.function + body.name;
	const asks = requests.map(
		({ callee, exact, consumes, numbers, records, kept }) =>
			!(
				exact &&
				kept &&
				callee[0] !== itself &&
				consumes === undefined &&
				numbers === undefined &&
				records === undefined
			),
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
	reader: OriginReader,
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
				const end = phiStart[item + 1]!;
				if (end - phiStart[item]! > NUMBER_TRACE) return NEVER;
				for (let entry = phiStart[item]!; entry < end; entry++) follow(phiValues[entry]!);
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

/** The most names of an object literal that are worth telling the functions it is passed to. */
const PASSED_NAMES = 16;

/** The records among the arguments of a call; undefined when there are none. */
function recordsPassed(
	ir: FamilyIr,
	known: PrivateRecords,
	uses: ArgumentUses | undefined,
	call: number,
): Array<PassedRecord | null> | undefined {
	const count = Math.min(ir.c[call]!, SIGNATURE_PARAMETERS);
	let passed: Array<PassedRecord | null> | undefined;
	for (let entry = 0; entry < count; entry++) {
		const value = ir.operands[ir.b[call]! + entry]!;
		const parameter = ir.a[value]!;
		const use = ir.op[value] === Op.Param ? uses?.parameters[parameter] : undefined;
		const record = known.recordOf(value);
		if (record !== undefined) (passed ??= new Array(count).fill(null))[entry] = record;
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
		for (const item of found)
			if (ir.op[item] === Op.Phi) {
				if (!this.#revisits.spend()) return undefined;
				this.#analysis.visitPhi(item, (input) => {
					found.add(input);
					return true;
				});
			} else if (
				callsLocal(ir, item) &&
				(this.#demands.carried(item) ?? (item === value && this.#late.of(item)))
			)
				made.push(item);
			else return undefined;
		return { made };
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
		const names = [...held.at(-1)!.fields.keys()].sort();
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
		const { ir, uses } = this.#analysis;
		let isJoined = false;
		for (let at = uses.userStart[value]!; at < uses.userStart[value + 1]!; at++) {
			const user = uses.users[at]!;
			const op = ir.op[user]!;
			const isWrite = writesProperty(op);
			const name = accessedField(ir, user);
			const elements = iteratedFields(ir, user);
			if (elements !== undefined) {
				if (![...elements, ITERATED].every((element) => fields.has(element)))
					return undefined;
			} else if (name !== undefined && !(isWrite && ir.c[user] === value)) {
				const stored = fields.get(name);
				// A count can't be passed on once a write changed it.
				if (stored === undefined || (isWrite && counts.has(name))) return undefined;
				if (isWrite) stored.push(ir.c[user]!);
			} else if (op === Op.Jump) isJoined = true;
			else if (op !== Op.Call && !onlyRefusesNullish(ir, user)) return undefined;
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
		revisits: OptionalRevisits,
		mayTake: (call: number, argument: number) => boolean,
	) {
		this.#analysis = analysis;
		this.#revisits = revisits;
		this.#mayTake = mayTake;
	}

	of(value: number): CarriedDemand | undefined {
		if (!this.#known.has(value)) this.#known.set(value, this.#find(value));
		return this.#known.get(value);
	}

	#find(value: number): CarriedDemand | undefined {
		const { ir } = this.#analysis;
		if (ir.op[value] === Op.Phi) return undefined;
		const hands: Array<Hand> = [];
		const use = lateUse(this.#analysis, value, this.#revisits, (call) => {
			for (let at = 0; at < ir.c[call]!; at++) {
				if (ir.operands[ir.b[call]! + at] !== value) continue;
				if (!this.#mayTake(call, at)) return false;
				hands.push([call, at]);
			}
			return true;
		});
		return use && { names: use.names.toSorted(), hands };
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
	const { ir, uses } = analysis;
	let kinds = false;
	let onlyFields = true;
	const converted = new Set<string>();
	const names = new Set<string>();
	for (let at = uses.userStart[call]!; at < uses.userStart[call + 1]!; at++) {
		const user = uses.users[at]!;
		if (convertsOperands(ir.op[user]!)) kinds = true;
		if (onlyRefusesNullish(ir, user)) continue;
		if (ir.op[user] !== Op.GetNamed) {
			onlyFields = false;
			continue;
		}
		const name = ir.names[ir.b[user]!]!;
		names.add(name);
		for (let read = uses.userStart[user]!; read < uses.userStart[user + 1]!; read++)
			if (convertsOperands(ir.op[uses.users[read]!]!)) converted.add(name);
	}
	const reads = onlyFields && converted.size > 0;
	const carried = callsLocal(ir, call) ? demands.carried(call) : undefined;
	const demanded = carried ?? (callsLocal(ir, call) ? late.of(call) : undefined);
	if (!kinds && !reads && demanded === undefined) return undefined;
	const others = [...names].filter((name) => !converted.has(name));
	return {
		...(kinds ? { kinds: true } : {}),
		...(reads ? { fields: [...converted].sort() } : {}),
		...(reads && others.length > 0 ? { others: others.sort() } : {}),
		...(demanded === undefined ? {} : { demand: demanded.names }),
		...(demanded === undefined || demanded.hands.length === 0
			? {}
			: { hands: demanded.hands.map(([to, at]) => [calledFamily(ir, to)!, at]) }),
		...(carried === demanded ? {} : { whole: true }),
		...(demanded !== undefined && analysis.repeats[analysis.blockOf[call]!] === 1
			? { repeats: true }
			: {}),
	};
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
	if (left.fields === undefined || right.fields === undefined) return { kinds };
	const fields: Record<string, number> = {};
	for (const [name, kind] of Object.entries(left.fields))
		if (Object.hasOwn(right.fields, name)) fields[name] = kind | right.fields[name]!;
	return { kinds, fields };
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

function isUnused({ uses }: FamilyAnalysis, value: number): boolean {
	return uses.userStart[value] === uses.userStart[value + 1];
}

/**
 * The calls whose results a family only returns, in case it returns nothing but those of
 * functions in its module and literals.
 */
function callsPassedOn(analysis: FamilyAnalysis, returns: Returns): ReadonlySet<number> {
	const { ir } = analysis;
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
	reader: OriginReader,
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
	const values: Array<number> = [];
	const returned = new Set<number>();
	/** The values that meet at phis before one is returned. */
	let joined = 0;
	for (let block = 0; block < ir.blocks; block++) {
		const last = ir.blockStart[block + 1]! - 1;
		if (ir.op[last] === Op.Return) returned.add(ir.a[last]!);
	}
	for (const value of returned) {
		switch (ir.op[value]) {
			case Op.Phi: {
				const { phiStart, phiValues } = analysis.phis;
				for (let entry = phiStart[value]!; entry < phiStart[value + 1]!; entry++)
					returned.add(phiValues[entry]!);
				joined += phiStart[value + 1]! - phiStart[value]!;
				continue;
			}
			case Op.Call: {
				const callee = calledFamily(ir, value);
				if (callee === undefined || !returns.only(value)) return undefined;
				calls.push(callee);
				continue;
			}
			case Op.Runtime: {
				if (ir.a[value] !== Runtime.construct || !returns.only(value)) break;
				const callee = reader.exactOf(body, ir.operands[ir.b[value]!]!);
				if (callee === undefined) break;
				constructs.push(callee);
				continue;
			}
			// An imported callee is a value until the family is linked.
			case Op.CallValue: {
				const callee = reader.exactOf(body, ir.a[value]!);
				if (callee === undefined || !returns.only(value)) return undefined;
				calls.push(callee);
				continue;
			}
			case Op.Param:
			case Op.This:
			case Op.CallMethod:
			case Op.CaptureRead:
			case Op.GetElement:
			case Op.GetNamed:
				return undefined;
		}
		values.push(value);
	}
	// Most families return something no description covers, so the types come last.
	let known = NOTHING;
	let record = calls.length === passedOn.size && constructs.length === 0;
	for (const value of values) {
		const kinds = kindsOf(analysis, value);
		if (kinds === ANY) return undefined;
		const fields = isLiteral(ir.op[value]!)
			? literalFields(analysis, returns, value)
			: undefined;
		record &&= fields !== undefined && isUnwritten(analysis, value);
		known = joinResults(known, { kinds, ...(fields === undefined ? {} : { fields }) });
	}
	// Most functions return nothing, and no caller's code gets shorter for knowing it.
	if (known.kinds === Type.undefined && calls.length + constructs.length === 0)
		return undefined;
	// An entry that returns the fields looks at each input of a phi once per field, which
	// is paid here, since a chosen entry has to finish.
	const carried = joined * carriedFields(Object.keys(known.fields ?? {})).length;
	record &&=
		(known.kinds === Type.object || values.length === 0) && revisits.spend(carried);
	return {
		...known,
		...(calls.length > 0 ? { calls } : {}),
		...(constructs.length > 0 ? { constructs } : {}),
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
function isUnwritten({ ir, uses }: FamilyAnalysis, literal: number): boolean {
	for (let at = uses.userStart[literal]!; at < uses.userStart[literal + 1]!; at++) {
		const op = ir.op[uses.users[at]!]!;
		if (
			op !== Op.Return &&
			op !== Op.GetNamed &&
			op !== Op.GetElement &&
			op !== Op.Destructure &&
			op !== Op.Jump
		)
			return false;
	}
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
		const { ir, uses } = this.#analysis;
		let isTaken = false;
		for (let at = uses.userStart[value]!; at < uses.userStart[value + 1]!; at++) {
			const op = ir.op[uses.users[at]!];
			if (op === Op.Jump) isTaken = true;
			else if (op !== Op.Return) return false;
		}
		return !isTaken || this.behind(value);
	}

	/** The same for what the phis that take `value` do with it. */
	behind(value: number): boolean {
		const { takerStart, takers } = this.#analysis.takers;
		this.#read ??= this.#findRead();
		for (let at = takerStart[value]!; at < takerStart[value + 1]!; at++)
			if (this.#read.has(takers[at]!)) return false;
		return true;
	}

	#findRead(): ReadonlySet<number> {
		const { ir } = this.#analysis;
		const read = new Set<number>();
		if (lacksFamilyFlag(ir, FamilyFlag.phis)) return read;
		const { uses } = this.#analysis;
		for (let block = 0; block < ir.blocks; block++)
			for (let phi = ir.blockStart[block]!; ir.op[phi] === Op.Phi; phi++)
				for (let at = uses.userStart[phi]!; at < uses.userStart[phi + 1]!; at++) {
					const op = ir.op[uses.users[at]!];
					if (op === Op.Jump || op === Op.Return) continue;
					read.add(phi);
					break;
				}
		if (read.size === 0) return read;
		const { phis } = this.#analysis;
		for (const phi of read)
			for (let entry = phis.phiStart[phi]!; entry < phis.phiStart[phi + 1]!; entry++)
				if (ir.op[phis.phiValues[entry]!] === Op.Phi) read.add(phis.phiValues[entry]!);
		return read;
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
	const { ir, uses } = analysis;
	const seen = new Set(objects);
	for (const object of seen) {
		let isTaken = false;
		for (let at = uses.userStart[object]!; at < uses.userStart[object + 1]!; at++) {
			const user = uses.users[at]!;
			switch (ir.op[user]) {
				case Op.Return:
					break;
				case Op.GetNamed:
				case Op.GetElement: {
					const name = accessedField(ir, user);
					if (name === undefined || !Object.hasOwn(fields, name)) return undefined;
					break;
				}
				case Op.Destructure:
					if (iteratedFields(ir, user) === undefined) return undefined;
					break;
				case Op.SetNamed:
				case Op.SetNamedSloppy:
				case Op.SetElement:
				case Op.SetElementSloppy: {
					const name = accessedField(ir, user);
					if (
						name === undefined ||
						ir.c[user] === object ||
						!Object.hasOwn(fields, name) ||
						(name === "length" && Object.hasOwn(fields, ITERATED))
					)
						return undefined;
					fields[name]! |= analysis.types[ir.c[user]!]!;
					break;
				}
				case Op.Runtime:
					if (
						ir.a[user] !== Runtime.defineField ||
						ir.operands[ir.b[user]! + 2] === object
					)
						return undefined;
					break;
				case Op.Jump:
					isTaken = true;
					break;
				default:
					return undefined;
			}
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
			const field = stringAt(ir, ir.operands[ir.b[index]! + 1]!);
			if (field === undefined) return undefined;
			fields[field] =
				(fields[field] ?? 0) | analysis.types[ir.operands[ir.b[index]! + 2]!]!;
		}
	}
	return Object.keys(fields).length === 0
		? undefined
		: fieldsAfterStores(analysis, new Returns(analysis), objects, fields);
}

import { FamilyAnalysis } from "./analysis.ts";
import { EXPORTS, importOf, Root, rootOf, stepOf } from "./calls.ts";
import type { Declaration, Origin } from "./calls.ts";
import { CommonJSParameter, COMMONJS_WRAPPER } from "./graph.ts";
import {
	cellSlot,
	forEachValueOperand,
	FamilyFlag,
	lacksFamilyFlag,
	GlobalRead,
	isBinary,
	Op,
} from "./ir.ts";
import type { FamilyIr, OperandSlot } from "./ir.ts";
import { isBinding, localeMethods, mayNameLocaleMethod } from "./locale-methods.ts";
import { LOCKED_MEMBERS } from "./locked-members.generated.ts";
import { GLOBAL_OBJECT } from "./member-installers.ts";
import {
	canonicalHostSpecifier,
	hostImportSlot,
	NODE_HOST_NAMESPACE,
	sourceNodeModule,
} from "./node-host.ts";
import { isOriginal, Known, UNKNOWN } from "./origins.ts";
import type { Found } from "./origins.ts";
import { Operand, runtime } from "./runtime-operations.ts";
import { kindsByOperation } from "./types.ts";
import {
	DeclarationCaptures,
	Fate,
	SOURCE_ALTERNATIVES,
	SOURCE_PATH_LENGTH,
} from "./value-answers.ts";
import type { ValueFates, ValueSource, ValueSources } from "./value-answers.ts";
import { ANY, Type } from "./value-types.ts";

/**
 * Where the global object and `Intl` go, so that a program links only what it can read
 * of them.
 *
 * Each declaration describes its own part once, from its optimized SSA: what it does with
 * the object where it obtains it, and what it would do with a value that reaches it from
 * another declaration or module. `global-reach.ts` joins those descriptions. Unlike the
 * candidates of `calls.ts`, which generated code checks, nothing checks these answers at
 * run time, so a use nobody described always counts as one that lets the value escape.
 */

/** Line and column of a use, counted from the origin of its declaration. */
export type At = readonly [family: string, line: number, column: number];

/** The name under which a CommonJS module stores a value that replaces its exports. */
export const WHOLE = "";
/** The name that stands for every symbol. */
export const SYMBOL_NAME = "@@";
/** The method name that stands for one nobody knows. */
export const ANY_METHOD = "*";

/** What happens to a value; zero when it can end up anywhere. */
export type Uses = ReadonlyArray<Use> | 0;

export type Use =
	/** The names in `name` are read or written, and what a read gives can end up anywhere. */
	| readonly [kind: ".", name: string, result: Uses]
	/** A method of that name is called on it, which gets it as `this`. */
	| readonly [kind: "(", name: string]
	/** A read or write whose key the program decides. */
	| readonly [kind: "[", key: Found, at?: At]
	/** Something is stored under a name. */
	| readonly [kind: "=", name: string, value: Found]
	/** A property that another use names is deleted, or gets something nobody can call. */
	| readonly [kind: "~"]
	| readonly [kind: "call", args: ReadonlyArray<Found>, result: Uses]
	| readonly [
			kind: "argument",
			index: number,
			callee: Found,
			args: ReadonlyArray<Found>,
			/** Whether anything uses the result, which for some built-ins is their first argument. */
			result: boolean,
			at?: At,
	  ]
	| readonly [kind: "this", callee: Found, at?: At]
	/** It is handed to `call`, `apply` or `bind` of a function that may have its own. */
	| readonly [kind: "through", callee: Found, at?: At]
	/** It is tested with `instanceof` of something that may be a class with its own test. */
	| readonly [kind: "test", type: Found, at?: At]
	/** It is stored in a cell, exported or returned. */
	| readonly [kind: ">", place: Place, at?: At]
	| readonly [kind: "!", why: string, at?: At];

/**
 * Where a value waits for other declarations to read it: an `Origin` for bindings,
 * imports, `require` results and exports, or `RETURNED` and the function.
 */
export type Place = string;
export const RETURNED = "return ";
/** The global object as the place that holds a value, where any code can find it. */
const STORED_GLOBALLY: Place = Known.global;

/** What a function that other declarations can name does with what they pass it. */
export interface FunctionFlow {
	/** Per parameter it reads. A missing entry past the end reads as an unread one. */
	readonly parameters?: ReadonlyArray<Uses>;
	/** It reads its arguments as a list from this index on. */
	readonly rest?: number;
	readonly receiver?: Uses;
	/** What its own declaration does with the function itself. */
	readonly self?: Uses;
	/** It may have a `call`, `apply` or `bind` of its own. */
	readonly ownCaller?: true;
	/** What a call of it gives, when that can be a function. */
	readonly gives?: Found;
}

export interface ValueFlow {
	/** What becomes of the objects where this declaration obtains them. */
	readonly global?: ReadonlyArray<Use>;
	readonly intl?: ReadonlyArray<Use>;
	/** What it does with values that come from elsewhere, by place. */
	readonly reads?: Readonly<Record<Place, Uses>>;
	/** Calls of a method by a computed name, when other declarations tell what it can be. */
	readonly methods?: ReadonlyArray<readonly [receiver: Found, key: Found, at: At]>;
	/** What it stores in the cells of the module. */
	readonly stores?: Readonly<Record<Place, Found>>;
	readonly functions?: Readonly<Record<string, FunctionFlow>>;
	/**
	 * It gets hold of modules without naming them: `own` those that it names elsewhere,
	 * which are all that a computed `require` finds, or `any` through `require.cache` and
	 * the links between CommonJS modules.
	 */
	readonly loads?: "own" | "any";
}

/** A use of one of the objects by itself, for `languageMembers` and the globals. */
export interface NamedUse {
	/** Null when nothing limits what is read. */
	readonly name: string | null;
	readonly family: string;
	readonly index: number;
	readonly why?: string;
}

export interface DescribedFlow {
	readonly flow: ValueFlow | undefined;
	readonly global: ReadonlyArray<NamedUse>;
	readonly intl: ReadonlyArray<NamedUse>;
	/** The locale methods that calls by a computed name can reach. */
	readonly methods: ReadonlyArray<NamedUse>;
}

/** The names of the global object under which it holds itself. */
const ITSELF: ReadonlySet<string> = new Set(["globalThis", "global"]);
export function namesGlobalObject(name: string): boolean {
	return ITSELF.has(name);
}
/** What of the global object is followed further. */
function isFollowed(name: string): boolean {
	return name === "Intl" || ITSELF.has(name);
}

const Runtime = {
	arrayLoop: runtime("arrayLoop"),
	argumentsObject: runtime("argumentsObject"),
	assignContext: runtime("assignContext"),
	callIterable: runtime("callIterable"),
	callSpread: runtime("callSpread"),
	cloneObject: runtime("cloneObject"),
	construct: runtime("construct"),
	deleteGlobal: runtime("deleteGlobal"),
	countedCall: runtime("countedCall"),
	deleteProperty: runtime("deleteProperty"),
	directEval: runtime("directEval"),
	forInHas: runtime("forInHas"),
	forInKeys: runtime("forInKeys"),
	getIterator: runtime("getIterator"),
	getPrototype: runtime("getPrototype"),
	globalObject: runtime("globalObject"),
	hasProperty: runtime("hasProperty"),
	initializeContext: runtime("initializeContext"),
	instanceOf: runtime("instanceOf"),
	iteratedCall: runtime("iteratedCall"),
	iteratorStep: runtime("iteratorStep"),
	key: runtime("key"),
	objectRest: runtime("objectRest"),
	objectSpread: runtime("objectSpread"),
	rawContext: runtime("rawContext"),
	readContext: runtime("readContext"),
	requireCommonJS: runtime("requireCommonJS"),
	requireDestructurable: runtime("requireDestructurable"),
	requireThis: runtime("requireThis"),
	scriptDeclarations: runtime("scriptDeclarations"),
	sloppyThis: runtime("sloppyThis"),
	templateConcat: runtime("templateConcat"),
	snapshotCommonJSExport: runtime("snapshotCommonJSExport"),
} as const;

/** Built-in functions that read or write one named property of their first argument. */
export const KEYED: ReadonlyMap<string, "read" | "define" | "set"> = new Map([
	["Object.defineProperty", "define"],
	["Object.getOwnPropertyDescriptor", "read"],
	["Object.hasOwn", "read"],
	["Reflect.defineProperty", "define"],
	["Reflect.deleteProperty", "read"],
	["Reflect.get", "read"],
	["Reflect.getOwnPropertyDescriptor", "read"],
	["Reflect.has", "read"],
	["Reflect.set", "set"],
]);

/** Built-in functions that write to their first argument and return it. */
export const RETURNS_TARGET: ReadonlySet<string> = new Set([
	"Object.assign",
	"Object.defineProperty",
]);

/** Built-in functions that read no property of their argument and don't pass it on. */
export const HARMLESS: ReadonlySet<string> = new Set([
	"Array.isArray",
	"Boolean",
	"Object.getPrototypeOf",
	"Object.is",
	"Object.isExtensible",
	"Reflect.getPrototypeOf",
	"Reflect.isExtensible",
]);

/** Built-ins that only read their first argument, under any name, and don't give it back. */
const LOOKING: ReadonlySet<string> = new Set([
	"JSON.stringify",
	"Object.entries",
	"Object.getOwnPropertyDescriptors",
	"Object.getOwnPropertyNames",
	"Object.getOwnPropertySymbols",
	"Object.isFrozen",
	"Object.isSealed",
	"Object.keys",
	"Object.values",
	"Reflect.ownKeys",
]);
/** Those that keep their argument from changing, and give it back. */
const RESTRICTING: ReadonlySet<string> = new Set([
	"Object.freeze",
	"Object.preventExtensions",
	"Object.seal",
]);

/** The methods every object inherits: what they read of their receiver. */
const INHERITED: ReadonlyMap<string, "nothing" | "key" | "all"> = new Map([
	["__defineGetter__", "all"],
	["__defineSetter__", "all"],
	["__lookupGetter__", "all"],
	["__lookupSetter__", "all"],
	["hasOwnProperty", "key"],
	["isPrototypeOf", "nothing"],
	["propertyIsEnumerable", "key"],
	["toString", "nothing"],
	["valueOf", "all"],
]);

/** Whether a member of an object leads back to it, or reads it under another name. */
export function readsReceiver(name: string): boolean {
	const inherited = INHERITED.get(name);
	return name === "__proto__" || inherited === "all" || inherited === "key";
}

/** What `FlowReader` does with an operation when it scans a function. */
const Scan = { skip: 0, collect: 1, input: 2, runtime: 3 } as const;
const SCANNED = new Uint8Array(256);
for (const op of [
	Op.Global,
	Op.GetElement,
	Op.PresentElement,
	Op.SetGlobal,
	Op.Closure,
	Op.Invocation,
	Op.FunctionValue,
	Op.Call,
	Op.ConstantRead,
	Op.ModuleRead,
	Op.ModuleInitialize,
	Op.ModuleAssign,
])
	SCANNED[op] = Scan.collect;
for (const op of [Op.Param, Op.Rest, Op.This]) SCANNED[op] = Scan.input;
SCANNED[Op.Runtime] = Scan.runtime;
const SCANNED_RUNTIME = new Uint8Array(256);
for (const code of [
	Runtime.globalObject,
	Runtime.sloppyThis,
	Runtime.directEval,
	Runtime.scriptDeclarations,
])
	SCANNED_RUNTIME[code] = Scan.collect;
/** How many functions a search may be in the middle of, which bounds the stack it needs. */
const TRAVEL_DEPTH = 100;
/** How far the results of calls are followed into further calls. */
const NESTING = 3;

interface Body {
	readonly name: string;
	readonly ir: FamilyIr;
	readonly owner: string | null;
	/** Where its values start in the numbering of the declaration's. */
	readonly base: number;
	/** The operations that read what a call passes: its parameters, their rest and `this`. */
	readonly inputs: Array<number>;
	sources?: ValueSources;
	fates?: ValueFates;
}

/**
 * A value of one family: its number in the declaration. The numbers after the last one
 * stand for groups: all stores of a captured variable, or all reads of it. Every read
 * leads to each store and every store to each read, so a search that lists them at each
 * step takes time that grows with their product. It goes through a group once instead.
 */
type Value = number;

/** What a value can be. */
interface Answer {
	/** Empty when nothing is stored in a variable but what was read from it. */
	readonly found: Found;
	/** How many values below itself it read, without end when it was refused one. */
	readonly reach: number;
}

/** Values that all lead to each other, as far as a search knows, and so have one answer. */
interface Ring {
	/** Where its values start among those without an answer. */
	readonly start: number;
	readonly origins: Set<Origin>;
	reach: number;
}

type Members = ReadonlyArray<readonly [name: string, value: Value]>;

interface Site {
	readonly body: Body;
	readonly index: number;
	/** Nothing when the arguments come as a list. */
	readonly args: ReadonlyArray<Value> | undefined;
}

interface UseSite {
	readonly body: Body;
	readonly index: number;
}

type RawUse = UseSite &
	(
		| { readonly kind: "."; readonly name: string; readonly result?: Value }
		| { readonly kind: "("; readonly name: string }
		| { readonly kind: "["; readonly key: Found }
		| { readonly kind: "="; readonly name: string; readonly value: Found }
		| { readonly kind: "~" }
		| { readonly kind: "call"; readonly site: Site }
		| {
				readonly kind: "argument";
				readonly argument: number;
				readonly callee: Found;
				/** The first of them, which are all that a description of the call tells. */
				readonly args: ReadonlyArray<Value>;
		  }
		| { readonly kind: "this" | "through" | "test"; readonly callee: Found }
		| { readonly kind: ">"; readonly place: Place }
		| { readonly kind: "!"; readonly why: string }
	);

/**
 * A kind of use that ends a search, with what the searches before found out about it. That
 * holds for every later one, because none of them starts while another is unfinished.
 */
interface Sought {
	readonly accepts: (use: RawUse) => boolean;
	/** The values that lead to such a use, so that reaching one ends a search as well. */
	readonly leading: Set<Value>;
	/** Those that lead to none, unless a search needs their other uses. */
	readonly settled?: Set<Value>;
}

/** What the declaration does with one of its functions. */
interface Travel {
	readonly uses: ReadonlyArray<RawUse>;
	readonly sites: ReadonlyArray<Site>;
	/** Whether every call of it is among `sites`. */
	readonly closed: boolean;
	readonly escapes: boolean;
}

/** How functions pass values through what they share, which few declarations need to know. */
interface SharedAccesses {
	/** Per captured binding, which is the owner, a tab, and the name. */
	/** Per slot number: the operations on it. */
	readonly contextStores: Map<number, Array<Value>>;
	readonly contextReads: Map<number, Array<Value>>;
	/** The contexts that an `arguments` object reads and writes parameters in. */
	readonly mapped: Array<Value>;
}

/** The accesses of one slot number, which many contexts share, by the context they reach. */
interface ContextIndex {
	readonly byContext: ReadonlyMap<Value, ReadonlyArray<Value>>;
	/** Those that can reach any context. */
	readonly anywhere: ReadonlyArray<Value>;
}

const NOWHERE: Travel = { uses: [], sites: [], closed: false, escapes: true };

/** Describes what one declaration does with the values that `ValueFlow` is about. */
export function describeFlow(
	declaration: Declaration,
	place: (offset: number) => readonly [line: number, column: number],
	/** The program can replace the built-ins, so the name of one tells nothing. */
	mutablePrimordials: boolean,
): DescribedFlow {
	return new FlowReader(declaration, place, mutablePrimordials).describe();
}

class FlowReader {
	readonly #bodies: Array<Body> = [];
	readonly #byName = new Map<string, Body>();
	readonly #captures = new DeclarationCaptures(this.#byName, (body) =>
		this.#sourcesIn(body),
	);
	/** Where the last value was, since the next one is mostly there too. */
	#lastBody: Body | undefined;
	readonly #place: (offset: number) => readonly [line: number, column: number];
	/** Per function of the declaration: the values that hold it, before anything moves them. */
	readonly #functions = new Map<string, Array<Value>>();
	readonly #directCalls = new Map<string, Array<Site>>();
	#shared: SharedAccesses | undefined;
	readonly #accessed = new Map<ReadonlyArray<Value>, ContextIndex>();
	readonly #contexts = new Map<Value, ReadonlySet<Value> | undefined>();
	/** What a value can be, for one that read everything below it that it asked for. */
	readonly #answers = new Map<Value, Answer>();
	/** The same for a value that was refused one, by the value and the depth it was at. */
	readonly #refused = new Map<number, Answer>();
	/** The values of each group, whose numbers start at `#firstGroup`. */
	readonly #members: Array<ReadonlyArray<Value>> = [];
	readonly #groups = new Map<ReadonlyArray<unknown>, Value>();
	readonly #firstGroup: Value;
	readonly #lost: Sought = { accepts: isLost, leading: new Set() };
	readonly #called: Sought = {
		accepts: isCall,
		leading: new Set(),
		settled: new Set(),
	};
	/** How many values the one being followed is below the one that was asked for. */
	#depth = 0;
	/** How many values below itself the one being followed has read so far. */
	#reach = 0;
	/** Per object literal that something followed a value into: what it exports, if it does. */
	readonly #exported = new Map<Value, Members | undefined>();
	#travelDepth = 0;
	readonly #travels = new Map<string, Travel | undefined>();
	readonly #global: Array<Value> = [];
	readonly #intl: Array<Value> = [];
	readonly #sloppyThis: Array<Value> = [];
	readonly #reads = new Map<Place, Array<Value>>();
	readonly #importedCalls = new Map<Place, Array<Site>>();
	readonly #stores = new Map<Place, Array<Value>>();
	readonly #elementReads: Array<UseSite> = [];
	readonly #assignedGlobals: Array<readonly [name: string, value: Value]> = [];
	/** The functions that what is described so far names, which need a description too. */
	readonly #named = new Set<string>();
	/** Per function: the values of its `return` statements. */
	readonly #returnValues = new Map<string, Array<Value>>();
	#evaluates = false;
	readonly #mutable: boolean;
	/** Null when they can be any. */
	#mappedContexts: ReadonlySet<Value> | null | undefined;

	constructor(
		declaration: Declaration,
		place: (offset: number) => readonly [line: number, column: number],
		mutablePrimordials: boolean,
	) {
		this.#place = place;
		this.#mutable = mutablePrimordials;
		let base = 0;
		for (const [name, { ir, owner }] of declaration) {
			const body: Body = { name, ir, owner, base, inputs: [] };
			this.#bodies.push(body);
			this.#byName.set(name, body);
			base += ir.length;
		}
		this.#firstGroup = base;
		for (const body of this.#bodies) this.#scan(body);
	}

	describe(): DescribedFlow {
		if (this.#evaluates) return { flow: undefined, global: [], intl: [], methods: [] };
		const names = { global: new Array<NamedUse>(), intl: new Array<NamedUse>() };
		const left = { global: new Array<Use>(), intl: new Array<Use>() };
		if (this.#global.length > 0)
			this.#settle("global", this.#follow(this.#global), names, left);
		if (this.#intl.length > 0)
			this.#settle("intl", this.#follow(this.#intl), names, left);
		for (const [name, value] of this.#assignedGlobals) {
			const found = this.#originOf(value);
			if (found.some(mayGive)) left.global.push(["=", name, this.#name(found)]);
		}
		for (const value of this.#sloppyThis)
			// Nobody knows what such a call gets, so only what it spells counts.
			for (const use of this.#follow([value]))
				if (use.kind === "." || use.kind === "=")
					names.global.push({
						name: namesGlobalObject(use.name) ? null : use.name,
						family: use.body.name,
						index: use.index,
					});

		const places = new Map<Place, Uses>();
		const wrapper = this.#byName.get(COMMONJS_WRAPPER);
		const loads = wrapper && this.#readCommonJS(wrapper, places);
		for (const [at, values] of this.#reads)
			places.set(at, both(places.get(at), this.#fateOf(values, 0, true)));
		for (const [at, sites] of this.#importedCalls)
			places.set(
				at,
				both(
					places.get(at),
					this.#usesOf(
						sites.map((site) => ({
							kind: "call",
							body: site.body,
							index: site.index,
							site,
						})),
						0,
						true,
					),
				),
			);

		// The entry of `exports` also tells that the module is a CommonJS one, and that of a
		// `require` tells an unused result from one that nothing describes.
		const reads: Record<Place, Uses> = {};
		for (const [at, uses] of places)
			if (at === EXPORTS || at.startsWith(Root.require) || !isUnread(uses))
				reads[at] = uses;

		const stores: Record<Place, Found> = {};
		for (const [at, values] of this.#stores)
			stores[at] = this.#name(joined(values.map((value) => this.#originOf(value))));

		const methods = this.#computedMethods();

		const functions: Record<string, FunctionFlow> = {};
		for (const { name, ir } of this.#bodies)
			if (ir.kind === "function") this.#named.add(name);
		this.#named.delete(COMMONJS_WRAPPER);
		// Describing a function can name others.
		for (const name of this.#named)
			functions[name] = this.#functionFlow(this.#byName.get(name)!);
		const flow: ValueFlow = {
			...(left.global.length > 0 ? { global: left.global } : {}),
			...(left.intl.length > 0 ? { intl: left.intl } : {}),
			...(isEmpty(reads) ? {} : { reads }),
			...(methods.open.length > 0 ? { methods: methods.open } : {}),
			...(isEmpty(stores) ? {} : { stores }),
			...(isEmpty(functions) ? {} : { functions }),
			...(loads === undefined ? {} : { loads }),
		};
		return {
			flow: isEmpty(flow) ? undefined : flow,
			...names,
			methods: methods.reached,
		};
	}

	/**
	 * The locale methods that calls such as `value[key]()` can reach. Reading a method
	 * without calling it here selects none: an indexed read can give anything, and a method
	 * that arrives somewhere without its service throws.
	 */
	#computedMethods(): {
		readonly reached: ReadonlyArray<NamedUse>;
		readonly open: ReadonlyArray<readonly [receiver: Found, key: Found, at: At]>;
	} {
		const reached: Array<NamedUse> = [];
		const open: Array<readonly [receiver: Found, key: Found, at: At]> = [];
		for (const { body, index } of this.#elementReads) {
			const { ir, base } = body;
			const key = this.#originOf(base + ir.b[index]!);
			if (!mayNameLocaleMethod(key) || !this.#isCalled(base + index)) continue;
			const receiver = this.#originOf(base + ir.a[index]!);
			const names = localeMethods(receiver, key);
			if (names.size === 0) continue;
			if (receiver.some(isBinding) || key.some(isBinding))
				open.push([receiver, key, this.#at({ body, index })]);
			else
				for (const name of names)
					reached.push({ name, family: body.name, index, why: COMPUTED_METHOD });
		}
		return { reached, open };
	}

	/** Whether it is called on something. Every locale method throws without a receiver. */
	#isCalled(method: Value): boolean {
		// Most elements are only read, which a look at their users tells without following them.
		const body = this.#bodyOf(method);
		const own = method - body.base;
		for (const { site } of this.#fatesIn(body).of(own))
			if (!isPlainRead(body.ir, site, own))
				return this.#follow([method], this.#called) === undefined;
		return false;
	}

	/** Splits the uses of an object into the names it is read for and what others decide. */
	#settle(
		object: "global" | "intl",
		uses: ReadonlyArray<RawUse>,
		names: Record<"global" | "intl", Array<NamedUse>>,
		left: Record<"global" | "intl", Array<Use>>,
	): void {
		for (const use of uses) {
			const { index } = use;
			const family = use.body.name;
			if (use.kind === "=" && use.name === SYMBOL_NAME) {
				if (use.value.some(mayGive))
					left[object].push(["=", use.name, this.#name(use.value)]);
				continue;
			}
			switch (use.kind) {
				case ".":
					if (object === "global" && isFollowed(use.name)) {
						const next = use.name === "Intl" ? "intl" : "global";
						if (use.name !== GLOBAL_OBJECT)
							names.global.push({ name: use.name, family, index });
						if (use.result === undefined)
							names[next].push({ name: null, family, index, why: "read indirectly" });
						else this.#settle(next, this.#follow([use.result]), names, left);
					} else names[object].push({ name: use.name, family, index });
					break;
				case "=":
					names[object].push({ name: use.name, family, index });
					if (use.value.some(mayGive))
						left[object].push(["=", use.name, this.#name(use.value)]);
					break;
				case "(":
					left[object].push(["(", use.name]);
					break;
				case "call":
					// Only a `call` that the program gave the object can run.
					left[object].push(["(", "call"]);
					break;
				case "through":
				case "test":
					left[object].push([use.kind, use.callee, this.#at(use)]);
					break;
				case "[":
					if (use.key.includes(Known.unknown))
						names[object].push({ name: null, family, index, why: "computed name" });
					else left[object].push(["[", use.key, this.#at(use)]);
					break;
				case "argument":
					if (use.callee.some(isOpaque))
						names[object].push({
							name: null,
							family,
							index,
							why: `argument ${use.argument + 1} of ${describedCallee(use.callee)}`,
						});
					else
						left[object].push([
							"argument",
							use.argument,
							use.callee,
							this.#argumentsFor(use.callee, use.args),
							this.#hasResult(use),
							this.#at(use),
						]);
					break;
				case "this":
					if (use.callee.includes(Known.unknown))
						names[object].push({
							name: null,
							family,
							index,
							why: "`this` of a function nobody knows",
						});
					else left[object].push(["this", use.callee, this.#at(use)]);
					break;
				case ">":
					if (use.place === STORED_GLOBALLY)
						names[object].push({
							name: null,
							family,
							index,
							why: "stored on the global object",
						});
					else left[object].push([">", use.place, this.#at(use)]);
					break;
				case "!":
					names[object].push({ name: null, family, index, why: use.why });
					break;
			}
		}
	}

	/**
	 * What else a callee gets that only the program can tell to be a built-in, since then
	 * the other arguments say what it reads. Nothing for one the declaration knows.
	 */
	#argumentsFor(callee: Found, args: ReadonlyArray<Value>): ReadonlyArray<Found> {
		return callee.every((origin) => origin.startsWith(Root.function))
			? []
			: args.map((value, index) =>
					index === 2 && !this.#isOnlyUse(value)
						? UNKNOWN
						: this.#name(this.#originOf(value)),
				);
	}

	/**
	 * Whether nothing but its one user gets hold of a value. An object that something else
	 * gets too can have changed since the literal that made it.
	 */
	#isOnlyUse(value: Value): boolean {
		const body = this.#bodyOf(value);
		const own = value - body.base;
		if (body.ir.op[own] !== Op.Object)
			return !this.#originOf(value).includes(Known.record);
		return this.#fatesIn(body).count(own) === 1;
	}

	/** Marks the functions of the declaration that a description names. */
	#name(found: Found): Found {
		for (const origin of found) {
			const target = this.#localFunction(origin);
			if (target !== undefined) this.#named.add(target.name);
		}
		return found;
	}

	#at({ body: { name, ir }, index }: UseSite): At {
		return [name, ...this.#place(positionOf(ir, index))];
	}

	/** What a CommonJS module does with its own exports and with those of others. */
	#readCommonJS(wrapper: Body, reads: Map<Place, Uses>): ValueFlow["loads"] {
		let loads: ValueFlow["loads"];
		const parameters: Array<Array<Value>> = [[], [], []];
		const { ir, base } = wrapper;
		for (const index of wrapper.inputs) {
			if (ir.op[index] === Op.Param) parameters[ir.a[index]!]?.push(base + index);
			else if (ir.op[index] === Op.Rest) return "any";
			// `this` is `exports` at the top level.
			else if (ir.op[index] === Op.This)
				parameters[CommonJSParameter.exports]!.push(base + index);
		}
		let exported: Uses = this.#fateOf(parameters[CommonJSParameter.exports]!, 0, true);
		for (const use of this.#follow(parameters[CommonJSParameter.module]!)) {
			if (use.kind === "." && use.name === "exports")
				exported = both(
					exported,
					use.result === undefined ? 0 : this.#fateOf([use.result], 0, true),
				);
			else if (use.kind === "=" && use.name === "exports")
				exported = both(exported, this.#wholeExports(use));
			else if (use.kind !== "." || LEADING_TO_MODULES.has(use.name)) {
				exported = 0;
				loads = "any";
			}
		}
		reads.set(EXPORTS, exported);
		for (const use of this.#follow(parameters[CommonJSParameter.require]!)) {
			const specifier =
				use.kind === "call" && use.site.args?.length === 1
					? this.#originOf(use.site.args[0]!)
					: undefined;
			if (specifier?.length === 1 && specifier[0]!.startsWith(Known.text)) {
				const request = specifier[0]!.slice(1);
				if (isHostModule(request)) continue;
				const at = Root.require + request;
				const site = (use as RawUse & { kind: "call" }).site;
				reads.set(at, both(reads.get(at), this.#resultUses(site, 0, true)));
			} else if (use.kind === "call") loads ??= "own";
			else if ((use.kind !== "." && use.kind !== "(") || use.name !== "resolve")
				loads = "any";
		}
		return loads;
	}

	/** The members of an object literal that becomes `module.exports`, or the value itself. */
	#wholeExports(use: RawUse & { kind: "=" }): Uses {
		const { body, index } = use;
		const stored = body.ir.op[index] === Op.SetNamed ? body.ir.c[index]! : undefined;
		if (stored === undefined) return 0;
		const members = this.#ownExports(body, stored);
		return members === undefined
			? [["=", WHOLE, this.#name(use.value)]]
			: members.map(([name, value]) => ["=", name, this.#name(this.#originOf(value))]);
	}

	/** The members of an object literal whose only use is to become `module.exports`. */
	#ownExports(body: Body, literal: number): Members | undefined {
		const value = body.base + literal;
		if (!this.#exported.has(value))
			this.#exported.set(value, this.#findOwnExports(body, literal));
		return this.#exported.get(value);
	}

	#findOwnExports(body: Body, literal: number): Members | undefined {
		const { ir, base } = body;
		if (ir.op[literal] !== Op.Object) return undefined;
		const user = this.#fatesIn(body).onlySite(literal);
		if (user === undefined) return undefined;
		if (!isNamedStore(ir.op[user]!) || ir.names[ir.b[user]!] !== "exports")
			return undefined;
		if (!isOnly(this.#originOf(base + ir.a[user]!), Root.module)) return undefined;
		const definitions = ir.literals[ir.a[literal]!]!;
		if (definitions.some(({ kind }) => kind !== "data")) return undefined;
		return definitions.map(({ name }, entry) => [
			name,
			base + ir.operands[ir.b[literal]! + entry]!,
		]);
	}

	#functionFlow(body: Body): FunctionFlow {
		const { ir, name } = body;
		const parameters: Array<Uses> = [];
		let rest: number | undefined;
		const receivers: Array<Value> = [];
		for (const index of body.inputs) {
			const op = ir.op[index];
			if (op === Op.Param) {
				const at = ir.a[index]!;
				while (parameters.length <= at) parameters.push([]);
				parameters[at] = both(
					parameters[at],
					this.#fateOf([body.base + index], 0, false),
				);
			} else if (op === Op.Rest) rest = Math.min(rest ?? Infinity, ir.a[index]!);
			else if (op === Op.This) receivers.push(body.base + index);
		}
		while (parameters.length > 0 && isUnread(parameters.at(-1)!)) parameters.pop();
		const receiver = this.#fateOf(receivers, 0, false);
		const self = this.#usesOf(this.#travelOf(name).uses, 0, true);
		const gives = this.#resultOf(body);
		return {
			...(parameters.length > 0 ? { parameters } : {}),
			...(rest === undefined ? {} : { rest }),
			...(isUnread(receiver) ? {} : { receiver }),
			...(isUnread(self) ? {} : { self }),
			...(this.#ownsCaller(body) ? { ownCaller: true as const } : {}),
			...(!gives.includes(Known.unknown) && gives.some(mayCall)
				? { gives: this.#name(gives) }
				: {}),
		};
	}

	/** What happens to the value that `seeds` hold, in the form of `#usesOf`. */
	#fateOf(seeds: ReadonlyArray<Value>, depth: number, nested: boolean): Uses {
		const uses = this.#follow(seeds, this.#lost);
		return uses === undefined ? 0 : this.#usesOf(uses, depth, nested);
	}

	/** The form other modules see: without positions, and zero once anything is lost. */
	#usesOf(uses: ReadonlyArray<RawUse>, depth: number, nested: boolean): Uses {
		const kept = new Map<string, Use>();
		const keep = (use: Use) =>
			kept.set(uses.length === 1 ? "" : JSON.stringify(use), use);
		for (const use of uses) {
			if (isLost(use)) return 0;
			switch (use.kind) {
				case ".":
					keep([
						".",
						use.name,
						(nested || isFollowed(use.name)) &&
						use.result !== undefined &&
						depth < NESTING
							? this.#fateOf([use.result], depth + 1, nested)
							: 0,
					]);
					break;
				case "[":
					keep(["[", use.key]);
					break;
				case "=":
					keep(["=", use.name, this.#name(use.value.map(shortened))]);
					break;
				case "~":
					keep(["~"]);
					break;
				case "(":
					keep(["(", use.name]);
					break;
				case "argument":
					keep([
						"argument",
						use.argument,
						use.callee,
						this.#argumentsFor(use.callee, use.args),
						this.#hasResult(use),
					]);
					break;
				case "this":
				case "through":
				case "test":
					keep([use.kind, use.callee]);
					break;
				case "call": {
					const result = this.#resultUses(use.site, depth, nested);
					const args = (use.site.args ?? []).map((value) =>
						this.#name(this.#originOf(value)),
					);
					const tells = args.some((found) => !found.includes(Known.unknown));
					if (use.site.args === undefined || (result === 0 && !tells)) return 0;
					keep(["call", args, result]);
					break;
				}
				case ">":
					keep([">", use.place]);
					break;
			}
		}
		return [...kept.values()];
	}

	#hasResult({ body, index }: UseSite): boolean {
		return this.#follow([body.base + index]).length > 0;
	}

	#resultUses({ body, index }: Site, depth: number, nested: boolean): Uses {
		if (depth >= NESTING) return 0;
		return this.#fateOf([body.base + index], depth + 1, nested);
	}

	/** Apart from the work on what it finds, since an engine optimizes a small loop cheaply. */
	#scan(body: Body): void {
		const { op, a, length } = body.ir;
		for (let index = 0; index < length; index++) {
			let scanned = SCANNED[op[index]!];
			if (scanned === Scan.runtime) scanned = SCANNED_RUNTIME[a[index]!];
			if (scanned === Scan.collect) this.#collect(body, index);
			else if (scanned === Scan.input) body.inputs.push(index);
		}
	}

	/** Files what the families of the declaration store, create and read from elsewhere. */
	#collect(body: Body, index: number): void {
		const { ir, base, name } = body;
		const { op, a, b, c, operands } = ir;
		const value = base + index;
		switch (op[index]) {
			case Op.Global: {
				if (b[index] === GlobalRead.typeof) break;
				const global = ir.names[a[index]!]!;
				if (ITSELF.has(global)) this.#global.push(value);
				else if (global === "Intl") this.#intl.push(value);
				break;
			}
			case Op.GetElement:
			case Op.PresentElement:
				this.#elementReads.push({ body, index });
				break;
			case Op.SetGlobal:
				this.#assignedGlobals.push([ir.names[a[index]!]!, base + c[index]!]);
				break;
			case Op.Closure:
				file(this.#functions, ir.closures[a[index]!]!, value);
				break;
			case Op.Invocation:
				if (a[index] === 1) file(this.#functions, name, value);
				break;
			case Op.FunctionValue: {
				const callee = ir.callees[a[index]!]!;
				if (callee.kind !== "local") break;
				if (this.#byName.has(callee.family)) file(this.#functions, callee.family, value);
				else file(this.#reads, Root.function + callee.family, value);
				break;
			}
			case Op.Call: {
				const callee = ir.callees[a[index]!]!;
				const site: Site = {
					body,
					index,
					args: listOf(ir, index, base),
				};
				if (callee.kind === "import")
					file(this.#importedCalls, importRoot(callee.imported, callee.specifier), site);
				else if (callee.kind === "local")
					if (this.#byName.has(callee.family))
						file(this.#directCalls, callee.family, site);
					else file(this.#importedCalls, Root.function + callee.family, site);
				break;
			}
			case Op.ConstantRead: {
				const { specifier, name: imported, namespace } = ir.constantRefs[a[index]!]!;
				if (specifier !== null)
					file(
						this.#reads,
						namespace ? Root.namespace + specifier : importRoot(imported, specifier),
						value,
					);
				break;
			}
			case Op.ModuleRead:
				file(this.#reads, slotPlace(ir.c[index]!), value);
				break;
			case Op.ModuleInitialize:
			case Op.ModuleAssign: {
				const cell = slotPlace(numberAt(ir, operands[b[index]!]!));
				const stored = operands[b[index]! + (op[index] === Op.ModuleAssign ? 2 : 1)]!;
				file(this.#stores, cell, base + stored);
				// The code that makes an object can go on with it without a read of the cell.
				if (op[stored] === Op.Object && !this.#isOnlyUse(base + stored))
					file(this.#reads, cell, base + stored);
				break;
			}
			case Op.Runtime:
				if (a[index] === Runtime.directEval) this.#evaluates = true;
				else if (a[index] === Runtime.scriptDeclarations)
					this.#declareGlobals(body, index);
				else if (
					a[index] === Runtime.globalObject ||
					op[operands[b[index]!]!] === Op.Undefined
				)
					this.#global.push(value);
				else if (name !== COMMONJS_WRAPPER) this.#sloppyThis.push(value);
		}
	}

	/** The functions of a script become properties of the global object. */
	#declareGlobals({ ir, base }: Body, index: number): void {
		const operands = listOf(ir, index);
		for (const [at, value] of operands.entries())
			if (ir.op[value] === Op.String && ir.op[operands[at + 1]!] === Op.FunctionValue)
				this.#assignedGlobals.push([ir.names[ir.a[value]!]!, base + operands[at + 1]!]);
	}

	#sharedAccesses(): SharedAccesses {
		if (this.#shared !== undefined) return this.#shared;
		const shared: SharedAccesses = {
			contextStores: new Map(),
			contextReads: new Map(),
			mapped: [],
		};
		for (const body of this.#bodies) {
			const { ir, base } = body;
			if (lacksFamilyFlag(ir, FamilyFlag.contextAccesses)) continue;
			const sources = this.#sourcesIn(body);
			for (const { slot, site } of sources.contextWrites)
				file(shared.contextStores, slot, base + site);
			for (const [slot, site] of sources.contextReads)
				file(shared.contextReads, slot, base + site);
			for (const context of sources.mappedArguments) shared.mapped.push(base + context);
		}
		this.#shared = shared;
		return shared;
	}

	#bodyOf(value: Value): Body {
		const last = this.#lastBody;
		if (last !== undefined && value >= last.base && value < last.base + last.ir.length)
			return last;
		let low = 0;
		let high = this.#bodies.length - 1;
		while (low < high) {
			const middle = (low + high + 1) >> 1;
			if (this.#bodies[middle]!.base <= value) low = middle;
			else high = middle - 1;
		}
		return (this.#lastBody = this.#bodies[low]!);
	}

	#sourcesIn(body: Body): ValueSources {
		return (body.sources ??= FamilyAnalysis.answer(body.ir, "calls", "sources"));
	}

	#fatesIn(body: Body): ValueFates {
		return (body.fates ??= FamilyAnalysis.answer(body.ir, "calls", "fates"));
	}

	/**
	 * Every use of the value that `seeds` hold, wherever the declaration moves it, or
	 * undefined as soon as one of them is what is `sought`.
	 */
	#follow(seeds: ReadonlyArray<Value>): ReadonlyArray<RawUse>;
	#follow(seeds: ReadonlyArray<Value>, sought: Sought): ReadonlyArray<RawUse> | undefined;
	#follow(
		seeds: ReadonlyArray<Value>,
		sought?: Sought,
	): ReadonlyArray<RawUse> | undefined {
		const uses: Array<RawUse> = [];
		/** The values it reached, each with the one that led there. */
		const seen = new Map<Value, Value | undefined>();
		/** The value that leads to what is sought. */
		let leading: Value | undefined;
		const reachFrom = (from: Value | undefined, value: Value) => {
			if (sought?.leading.has(value) === true) leading ??= from ?? value;
			if (leading !== undefined) return;
			if (seen.has(value) || sought?.settled?.has(value) === true) return;
			seen.set(value, from);
			// At once and not in its turn, which keeps the uses in the order of the operations.
			for (const member of this.#membersOf(value) ?? []) reachFrom(value, member);
		};
		for (const seed of seeds) reachFrom(undefined, seed);
		let described = 0;
		for (const value of seen.keys()) {
			if (leading !== undefined) break;
			if (this.#membersOf(value) !== undefined) continue;
			const body = this.#bodyOf(value);
			const own = value - body.base;
			const { ir } = body;
			const fates = this.#fatesIn(body);
			const reach = (next: Value) => reachFrom(value, next);
			let isPassed = false;
			for (const { site, slot, flags, name, operand } of fates.of(own)) {
				const op = ir.op[site]!;
				if ((flags & ~(Fate.identity | Fate.compares)) === 0 || op === Op.CodeUnit)
					continue;
				if ((flags & Fate.transfer) !== 0) {
					if (!isPassed) for (const taker of fates.takers(own)) reach(body.base + taker);
					isPassed = true;
				} else if (op === Op.CaptureStore) {
					if (slot !== "b") continue;
					const reads = this.#captures.reads(body, ir.bindings[ir.a[site]!]!);
					if (reads.length > 0)
						reach(this.#groupOf(reads, ([reader, read]) => reader.base + read));
				} else if (op === Op.GetNamed)
					uses.push({
						body,
						index: site,
						kind: ".",
						name: name!,
						result: body.base + site,
					});
				else this.#use(body, site, slot, flags, operand, uses, reach);
				if (sought === undefined) continue;
				for (; described < uses.length; described++)
					if (sought.accepts(uses[described]!)) leading ??= value;
				if (leading !== undefined) break;
			}
		}
		if (sought !== undefined && leading !== undefined) {
			for (let at: Value | undefined = leading; at !== undefined; at = seen.get(at))
				sought.leading.add(at);
			return undefined;
		}
		const settled = sought?.settled;
		if (settled !== undefined) for (const value of seen.keys()) settled.add(value);
		return uses;
	}

	/** Files one use of a value, or moves on to the values that get it. */
	#use(
		body: Body,
		index: number,
		slot: OperandSlot,
		flags: number,
		operand: number,
		uses: Array<RawUse>,
		reach: (value: Value) => void,
	): void {
		const { ir, base } = body;
		const at = { body, index };
		const lose = (why: string) => uses.push({ body, index, kind: "!", why });
		switch (ir.op[index]) {
			case Op.SetNamed:
			case Op.SetNamedSloppy: {
				const name = ir.names[ir.b[index]!]!;
				if (slot === "a" && name === "__proto__") lose(REPARENTED);
				else if (slot === "a")
					uses.push({
						...at,
						kind: "=",
						name,
						value: this.#originOf(base + ir.c[index]!),
					});
				else this.#stored(this.#originOf(base + ir.a[index]!), name, at, uses);
				return;
			}
			case Op.GetElement:
			case Op.UnitElement:
			case Op.PresentElement:
				if (slot === "a") this.#keyed(base + ir.b[index]!, base + index, at, uses);
				else lose(AS_KEY);
				return;
			case Op.SetElement:
			case Op.SetElementSloppy:
				if (slot === "c") lose("stored under a computed name");
				else if (slot === "a")
					this.#defined(
						base + ir.b[index]!,
						this.#originOf(base + ir.c[index]!),
						at,
						uses,
					);
				else lose(AS_KEY);
				return;
			case Op.ModuleInitialize:
			case Op.ModuleAssign:
				uses.push({
					...at,
					kind: ">",
					place: slotPlace(numberAt(ir, ir.operands[ir.b[index]!]!)),
				});
				return;
			case Op.SetGlobal:
				uses.push({ ...at, kind: ">", place: STORED_GLOBALLY });
				return;
			case Op.Object: {
				const members = this.#ownExports(body, index);
				if (members === undefined) return void lose("stored in an object");
				if (typeof slot !== "object") return;
				const [name] = members[slot.list - ir.b[index]!]!;
				uses.push({ ...at, kind: ">", place: stepOf(EXPORTS, `.${name}`) });
				return;
			}
			case Op.Array:
				return void lose("stored in an array");
			case Op.Return:
				return void this.#returned(body, index, slot, uses, reach);
			case Op.Throw:
				return void lose("thrown");
			case Op.Call: {
				if (typeof slot !== "object") return void lose("passed on");
				const callee = ir.callees[ir.a[index]!]!;
				const found =
					callee.kind === "local"
						? [Root.function + callee.family]
						: callee.kind === "import"
							? [importRoot(callee.imported, callee.specifier)]
							: UNKNOWN;
				this.#passed(found, slot.list - ir.b[index]!, 0, base + index, at, uses, reach);
				return;
			}
			case Op.CallValue: {
				if (slot === "a") {
					const args = listOf(ir, index, base);
					uses.push({ ...at, kind: "call", site: { body, index, args } });
					return;
				}
				if (typeof slot !== "object") return void lose("passed on");
				this.#passed(
					this.#originOf(base + ir.a[index]!),
					slot.list - ir.b[index]!,
					0,
					base + index,
					at,
					uses,
					reach,
				);
				return;
			}
			case Op.CallMethod:
				this.#methodCall(body, index, slot, uses, reach);
				return;
			case Op.Runtime:
				this.#runtimeUse(body, index, slot, flags, operand, uses, reach);
				return;
			case Op.BuiltinCall:
				if ((operand & ~Operand.reads) !== 0) lose("converted or copied");
				return;
			case Op.Await:
				return void lose("awaited");
			default:
				return void lose("converted or copied");
		}
	}

	#returned(
		body: Body,
		index: number,
		slot: OperandSlot,
		uses: Array<RawUse>,
		reach: (value: Value) => void,
	): void {
		const { ir } = body;
		const lose = (why: string) => uses.push({ body, index, kind: "!", why });
		if (ir.kind === "module" || body.name === COMMONJS_WRAPPER) return;
		if (ir.async || ir.generator || ir.classConstructor !== undefined || slot !== "a")
			return void lose("returned");
		const travel = this.#travelOf(body.name);
		for (const { body: caller, index: call } of travel.sites) reach(caller.base + call);
		if (travel.escapes) lose("returned to unknown callers");
		else if (!travel.closed)
			uses.push({ body, index, kind: ">", place: RETURNED + body.name });
	}

	#stored(object: Found, name: string, at: UseSite, uses: Array<RawUse>): void {
		if (isOnly(object, EXPORTS))
			uses.push({ ...at, kind: ">", place: stepOf(EXPORTS, `.${name}`) });
		else if (isOnly(object, Root.module) && name === "exports")
			uses.push({ ...at, kind: ">", place: EXPORTS });
		else if (isOnly(object, Known.global))
			uses.push({ ...at, kind: ">", place: STORED_GLOBALLY });
		else uses.push({ ...at, kind: "!", why: "stored in an object" });
	}

	/** A read of `object[key]`, whose result is `result`. */
	#keyed(
		keyValue: Value,
		result: Value | undefined,
		at: UseSite,
		uses: Array<RawUse>,
	): void {
		const key = this.#originOf(keyValue);
		const names = namesOf(key);
		for (const name of names)
			if (name !== SYMBOL_NAME)
				uses.push({
					...at,
					kind: ".",
					name,
					...(result === undefined ? {} : { result }),
				});
		if (names.length < key.length && key.some((found) => found !== Known.primitive))
			uses.push({ ...at, kind: "[", key });
	}

	#methodCall(
		body: Body,
		index: number,
		slot: OperandSlot,
		uses: Array<RawUse>,
		reach: (value: Value) => void,
	): void {
		const { ir, base } = body;
		const at = { body, index };
		const method = ir.a[index]!;
		if (slot === "a") {
			const args = listOf(ir, index, base).slice(1);
			uses.push({ body, index, kind: "call", site: { body, index, args } });
			return;
		}
		const operandAt = (entry: number): Value | undefined =>
			entry < ir.c[index]! ? base + ir.operands[ir.b[index]! + entry]! : undefined;
		if (typeof slot !== "object") {
			uses.push({ ...at, kind: "!", why: "passed on" });
			return;
		}
		const position = slot.list - ir.b[index]!;
		const receiver = operandAt(0)!;
		const isMember = ir.op[method] === Op.GetNamed && base + ir.a[method]! === receiver;
		const name = isMember ? ir.names[ir.b[method]!]! : undefined;
		if (position > 0) {
			// `f.call(object)` passes its arguments on to `f`, and `f.bind` keeps them for it.
			if (name !== undefined && CALLING_MEMBERS.has(name)) {
				const called = this.#originOf(receiver);
				if (called.every((origin) => this.#inheritsCaller(origin, name))) {
					const others = called.filter(
						(origin) =>
							!this.#isClosed(origin) &&
							!(origin.startsWith(Known.builtin) && isOriginal(origin.slice(1))),
					);
					if (others.length > 0) uses.push({ ...at, kind: "through", callee: others });
					if (name === "apply" && position > 1)
						uses.push({ ...at, kind: "!", why: "spread into arguments" });
					else if (name === "bind" && position > 1)
						uses.push({ ...at, kind: "!", why: "bound as an argument" });
					else if (position === 1) this.#received(called, operandAt(2), at, uses, reach);
					else this.#passed(called, position - 2, 2, base + index, at, uses, reach);
					return;
				}
			}
			this.#passed(
				this.#originOf(base + method),
				position - 1,
				1,
				base + index,
				at,
				uses,
				reach,
			);
			return;
		}
		if (name !== undefined) {
			// A function that is called through its own `call`.
			if (name === "call")
				uses.push({
					...at,
					kind: "call",
					site: { body, index, args: listOf(ir, index, base).slice(2) },
				});
			else this.#invoked(name, operandAt(1), at, uses);
			return;
		}
		if (ir.op[method] === Op.GetElement && base + ir.a[method]! === receiver) {
			const key = this.#originOf(base + ir.b[method]!);
			const names = namesOf(key);
			for (const known of names) this.#invoked(known, operandAt(1), at, uses);
			if (names.length < key.length) this.#invoked(ANY_METHOD, operandAt(1), at, uses);
			return;
		}
		this.#received(this.#originOf(base + method), operandAt(1), at, uses, reach);
	}

	/** A method of the value is called: one that every object inherits, unless it has its own. */
	#invoked(
		name: string,
		argument: Value | undefined,
		at: UseSite,
		uses: Array<RawUse>,
	): void {
		const inherited = INHERITED.get(name);
		if (inherited === "all")
			return void uses.push({ ...at, kind: "!", why: `read by \`${name}\`` });
		if (this.#mutable)
			uses.push({ ...at, kind: "!", why: "read by a method the program can replace" });
		if (inherited === "key" && argument !== undefined)
			this.#keyed(argument, undefined, at, uses);
		uses.push({ ...at, kind: "(", name });
	}

	/** Whether its declaration sees everything that happens to a function. */
	#isClosed(origin: Origin): boolean {
		const target = this.#localFunction(origin);
		return target !== undefined && this.#travelOf(target.name).closed;
	}

	/**
	 * Whether `name`, a member that calls a function, can be the one all functions inherit.
	 * What other declarations decide is left to `through`.
	 */
	#inheritsCaller(origin: Origin, name: string): boolean {
		if (origin === Known.unknown || !isFunction(origin)) return false;
		if (origin.startsWith(Known.builtin))
			return !this.#mutable && !isOriginal(`${origin.slice(1)}.${name}`);
		const target = this.#localFunction(origin);
		return target === undefined || !this.#ownsCaller(target);
	}

	/** Whether its declaration may give a function its own `call`, `apply` or `bind`. */
	#ownsCaller({ name, ir }: Body): boolean {
		// A class can have static methods of those names, and the inherited ones can't call it.
		if (ir.classConstructor !== undefined) return true;
		const { uses, escapes } = this.#travelOf(name);
		return escapes || uses.some((use) => use.kind === "=" && setsCaller(use.name));
	}

	/**
	 * Whether `instanceof` a value only walks prototypes, and runs no test of a class. What
	 * other declarations decide is left to `test`.
	 */
	#testsPrototype(origin: Origin): boolean {
		if (origin.startsWith(Known.builtin)) return isOriginal(origin.slice(1));
		const target = this.#localFunction(origin);
		return target !== undefined && this.#isClosed(origin) && !this.#ownsCaller(target);
	}

	/** The value is the receiver of a call of `callee`, whose first argument is `argument`. */
	#received(
		callee: Found,
		argument: Value | undefined,
		at: UseSite,
		uses: Array<RawUse>,
		reach: (value: Value) => void,
	): void {
		const others: Array<Origin> = [];
		for (const origin of callee) {
			if (!isFunction(origin)) continue;
			const target = this.#localFunction(origin);
			if (target !== undefined) {
				const { ir, base } = target;
				for (const read of target.inputs) if (ir.op[read] === Op.This) reach(base + read);
				continue;
			}
			// With mutable built-ins no origin names a method of `Object.prototype`.
			const method = origin.startsWith("#Object.prototype.")
				? origin.slice(18)
				: undefined;
			const inherited = method === undefined ? undefined : INHERITED.get(method);
			if (inherited === "nothing") continue;
			if (inherited === "key") {
				if (argument !== undefined) this.#keyed(argument, undefined, at, uses);
			} else others.push(inherited === "all" ? Known.unknown : origin);
		}
		if (others.length > 0) uses.push({ ...at, kind: "this", callee: others });
	}

	/** The value is argument `argument` of a call of `callee`, whose own arguments start at `skip`. */
	#passed(
		callee: Found,
		argument: number,
		skip: number,
		result: Value,
		at: UseSite,
		uses: Array<RawUse>,
		reach: (value: Value) => void,
	): void {
		const { body, index } = at;
		const others: Array<Origin> = [];
		const argumentAt = (position: number): Value | undefined =>
			position + skip < body.ir.c[index]!
				? body.base + body.ir.operands[body.ir.b[index]! + position + skip]!
				: undefined;
		for (const origin of callee) {
			if (!isFunction(origin)) continue;
			const target = this.#localFunction(origin);
			if (target !== undefined) {
				const { ir, base } = target;
				for (const read of target.inputs)
					if (ir.op[read] === Op.Param && ir.a[read] === argument) reach(base + read);
					else if (ir.op[read] === Op.Rest && ir.a[read]! <= argument)
						uses.push({ ...at, kind: "!", why: "collected into an argument list" });
				continue;
			}
			const builtin = origin.startsWith(Known.builtin) ? origin.slice(1) : undefined;
			if (builtin !== undefined && HARMLESS.has(builtin)) continue;
			// It only writes to its target, under names that the other arguments decide.
			if (builtin === "Object.assign" && argument === 0) {
				uses.push({ ...at, kind: "=", name: ANY_METHOD, value: UNKNOWN });
				reach(result);
				continue;
			}
			const original = builtin !== undefined && isOriginal(builtin) ? builtin : "";
			if (argument === 0 && RESTRICTING.has(original)) {
				reach(result);
				continue;
			}
			const key = argumentAt(1);
			if (
				argument === 0
					? LOOKING.has(original) &&
						// A function there gets the object it replaces something in.
						!(
							original === "JSON.stringify" &&
							key !== undefined &&
							this.#originOf(key).some((origin) => origin !== Known.primitive)
						)
					: original === "Object.assign"
			) {
				uses.push({ ...at, kind: "[", key: UNKNOWN });
				continue;
			}
			const reads = builtin === undefined ? undefined : KEYED.get(builtin);
			if (reads === undefined || argument !== 0 || key === undefined) {
				others.push(origin);
				continue;
			}
			if (reads === "read") {
				this.#keyed(key, builtin === "Reflect.get" ? result : undefined, at, uses);
				if (builtin === "Reflect.deleteProperty") uses.push({ ...at, kind: "~" });
				continue;
			}
			const written = argumentAt(2);
			this.#defined(
				key,
				reads === "set"
					? written === undefined
						? [Known.primitive]
						: this.#originOf(written)
					: this.#describedBy(written, at, uses, reach),
				at,
				uses,
			);
			if (builtin !== undefined && RETURNS_TARGET.has(builtin)) reach(result);
		}
		if (others.length > 0)
			uses.push({
				...at,
				kind: "argument",
				argument,
				callee: others,
				args: [0, 1, 2].flatMap((position) => argumentAt(position) ?? []),
			});
	}

	#defined(keyValue: Value, value: Found, at: UseSite, uses: Array<RawUse>): void {
		const key = this.#originOf(keyValue);
		const names = namesOf(key);
		for (const name of names)
			if (name === "__proto__") uses.push({ ...at, kind: "!", why: REPARENTED });
			else uses.push({ ...at, kind: "=", name, value });
		if (names.length === key.length) return;
		uses.push({ ...at, kind: "[", key });
		if (value.some(mayGive)) uses.push({ ...at, kind: "=", name: ANY_METHOD, value });
		else uses.push({ ...at, kind: "~" });
	}

	/** What a property descriptor makes of a name: its value, or what its accessors get as `this`. */
	#describedBy(
		descriptor: Value | undefined,
		at: UseSite,
		uses: Array<RawUse>,
		reach: (value: Value) => void,
	): Found {
		if (descriptor === undefined) return [Known.primitive];
		const opaque = (): Found => {
			uses.push({ ...at, kind: "!", why: "given a property that may have an accessor" });
			return UNKNOWN;
		};
		const body = this.#bodyOf(descriptor);
		const { ir, base } = body;
		const literal = descriptor - base;
		if (ir.op[literal] !== Op.Object) return opaque();
		// Another use can add an accessor, or replace one.
		if (this.#fatesIn(body).count(literal) !== 1) return opaque();
		const values: Array<Found> = [];
		for (const [entry, { kind, name }] of ir.literals[ir.a[literal]!]!.entries()) {
			if (kind !== "data") return opaque();
			const found = this.#originOf(base + ir.operands[ir.b[literal]! + entry]!);
			if (name === "value") values.push(found);
			if ((name !== "get" && name !== "set") || !found.some(mayCall)) continue;
			this.#received(found, undefined, at, uses, reach);
			if (name === "get") values.push(this.#gives(found));
		}
		return values.length === 0 ? [Known.primitive] : joined(values);
	}

	/** What calling one of `functions` gives. */
	#gives(functions: Found): Found {
		return joined(
			functions.map((origin) => {
				const target = this.#localFunction(origin);
				return target === undefined
					? [Known.result + origin.slice(1)]
					: this.#resultOf(target);
			}),
		);
	}

	#resultOf(body: Body): Found {
		if (body.ir.async || body.ir.generator) return UNKNOWN;
		const returned = this.#returnedBy(body);
		return returned.length === 0
			? [Known.primitive]
			: joined(returned.map((value) => this.#originOf(value)));
	}

	#returnedBy({ name, ir, base }: Body): ReadonlyArray<Value> {
		let returned = this.#returnValues.get(name);
		if (returned === undefined) {
			returned = [];
			for (let index = 0; index < ir.length; index++)
				if (ir.op[index] === Op.Return) returned.push(base + ir.a[index]!);
			this.#returnValues.set(name, returned);
		}
		return returned;
	}

	#runtimeUse(
		body: Body,
		index: number,
		slot: OperandSlot,
		flags: number,
		behavior: number,
		uses: Array<RawUse>,
		reach: (value: Value) => void,
	): void {
		const { ir, base } = body;
		const at = { body, index };
		const start = ir.b[index]!;
		const position = typeof slot === "object" ? slot.list - start : -1;
		const operand = (entry: number) => base + ir.operands[start + entry]!;
		switch (ir.a[index]) {
			case Runtime.requireDestructurable:
			case Runtime.arrayLoop:
			case Runtime.getPrototype:
			case Runtime.requireCommonJS:
				return;
			case Runtime.instanceOf: {
				// The constructor's own `Symbol.hasInstance` gets it as `this`.
				if (position !== 0) return this.#invoked(SYMBOL_NAME, undefined, at, uses);
				const others = this.#originOf(operand(1)).filter(
					(origin) => !this.#testsPrototype(origin),
				);
				if (others.length > 0) uses.push({ ...at, kind: "test", callee: others });
				return;
			}
			case Runtime.sloppyThis:
			case Runtime.requireThis:
				reach(base + index);
				return;
			case Runtime.hasProperty:
				if (position === 1) this.#keyed(operand(0), undefined, at, uses);
				else uses.push({ ...at, kind: "!", why: AS_KEY });
				return;
			case Runtime.deleteProperty:
				if (position === 0) {
					this.#keyed(operand(1), undefined, at, uses);
					uses.push({ ...at, kind: "~" });
				} else uses.push({ ...at, kind: "!", why: AS_KEY });
				return;
			case Runtime.cloneObject:
			case Runtime.forInHas:
			case Runtime.forInKeys:
			case Runtime.objectRest:
			case Runtime.objectSpread:
				// Those that get the copy, or have the names, only find what it holds.
				if (position === (ir.a[index] === Runtime.objectSpread ? 1 : 0))
					uses.push({ ...at, kind: "[", key: UNKNOWN });
				else uses.push({ ...at, kind: "!", why: "converted or copied" });
				return;
			case Runtime.initializeContext:
			case Runtime.assignContext:
				if (position === 2)
					this.#toContext(operand(0), numberAt(ir, operand(1) - base), at, uses, reach);
				return;
			case Runtime.construct:
			case Runtime.countedCall:
			case Runtime.iteratedCall:
				if (position >= 2)
					this.#passed(
						this.#originOf(operand(0)),
						position - 2,
						2,
						base + index,
						at,
						uses,
						reach,
					);
				else
					uses.push({
						...at,
						kind: "!",
						why: ir.a[index] === Runtime.construct ? "constructed" : "passed on",
					});
				return;
			case Runtime.getIterator:
				uses.push({ ...at, kind: "!", why: ITERATED });
				return;
			case Runtime.callIterable:
			case Runtime.callSpread:
				if (position === 0)
					uses.push({ ...at, kind: "call", site: { body, index, args: undefined } });
				else if (position === 1) {
					const method = operand(0) - base;
					if (ir.op[method] === Op.GetNamed && base + ir.a[method]! === operand(1)) {
						const name = ir.names[ir.b[method]!]!;
						if (readsReceiver(name)) uses.push({ ...at, kind: "!", why: "passed on" });
						else this.#invoked(name, undefined, at, uses);
					} else uses.push({ ...at, kind: "this", callee: UNKNOWN });
				} else uses.push({ ...at, kind: "!", why: "spread into arguments" });
				return;
			default:
				if ((behavior & ~Operand.reads) !== 0)
					uses.push({ ...at, kind: "!", why: "converted or copied" });
		}
	}

	#toContext(
		context: Value,
		slot: number,
		at: UseSite,
		uses: Array<RawUse>,
		reach: (value: Value) => void,
	): void {
		const roots = this.#contextsOf(context);
		if (roots === undefined) {
			uses.push({ ...at, kind: "!", why: "stored in an unknown scope" });
			return;
		}
		if (this.#isMapped(roots))
			uses.push({ ...at, kind: "!", why: "stored in `arguments` with its parameter" });
		const reads = this.#sharedAccesses().contextReads.get(slot);
		if (reads === undefined) return;
		const { byContext, anywhere } = this.#accessesOf(reads);
		if (anywhere.length > 0) reach(this.#groupOf(anywhere, itself));
		for (const root of roots) {
			const read = byContext.get(root);
			if (read !== undefined) reach(this.#groupOf(read, itself));
		}
	}

	/** Whether `arguments` reads and writes what one of these contexts holds. */
	#isMapped(roots: ReadonlySet<Value>): boolean {
		if (this.#mappedContexts === undefined) {
			const contexts = this.#sharedAccesses().mapped.map((value) =>
				this.#contextsOf(value),
			);
			this.#mappedContexts = contexts.includes(undefined)
				? null
				: new Set(contexts.flatMap((mapped) => [...mapped!]));
		}
		if (this.#mappedContexts === null) return true;
		for (const root of roots) if (this.#mappedContexts.has(root)) return true;
		return false;
	}

	#accessesOf(accesses: ReadonlyArray<Value>): ContextIndex {
		let index = this.#accessed.get(accesses);
		if (index === undefined) {
			const byContext = new Map<Value, Array<Value>>();
			const anywhere: Array<Value> = [];
			for (const access of accesses) {
				const { ir, base } = this.#bodyOf(access);
				const start = ir.b[access - base]!;
				const value = isContextRead(ir.a[access - base]!)
					? access
					: base + ir.operands[start + 2]!;
				const roots = this.#contextsOf(base + ir.operands[start]!);
				if (roots === undefined) anywhere.push(value);
				else for (const root of roots) file(byContext, root, value);
			}
			index = { byContext, anywhere };
			this.#accessed.set(accesses, index);
		}
		return index;
	}

	/** The contexts a value can be, where a copy counts as the one it copies. */
	#contextsOf(value: Value): ReadonlySet<Value> | undefined {
		if (this.#contexts.has(value)) return this.#contexts.get(value);
		const body = this.#bodyOf(value);
		const roots = this.#captures.contexts(body, value - body.base);
		const found =
			roots === undefined
				? undefined
				: new Set(roots.map(({ body, site }) => body.base + site));
		this.#contexts.set(value, found);
		return found;
	}

	/** The number that stands for all of `accesses`, a list that is the same one each time. */
	#groupOf<Access>(
		accesses: ReadonlyArray<Access>,
		valueOf: (access: Access) => Value,
	): Value {
		if (accesses.length === 1) return valueOf(accesses[0]!);
		let group = this.#groups.get(accesses);
		if (group === undefined) {
			group = this.#firstGroup + this.#members.length;
			this.#members.push(accesses.map(valueOf));
			this.#groups.set(accesses, group);
		}
		return group;
	}

	/** Nothing for the number of a single value. */
	#membersOf(value: Value): ReadonlyArray<Value> | undefined {
		return value < this.#firstGroup ? undefined : this.#members[value - this.#firstGroup];
	}

	/** The values a copy or a captured binding passes on. */
	#inputsOf(body: Body, index: number): ReadonlyArray<Value> | undefined {
		const { ir, base } = body;
		if (ir.op[index] === Op.Phi) {
			const found = this.#sourcesIn(body).of(index);
			return found.unknown ? undefined : found.members.map(({ site }) => base + site);
		}
		if (ir.op[index] === Op.CaptureRead) {
			const writes = this.#captures.writes(body, ir.bindings[ir.a[index]!]!);
			if (writes.length === 0) return [];
			return [this.#groupOf(writes, ({ body, value }) => body.base + value)];
		}
		return undefined;
	}

	/**
	 * Everything a value can be, as far as `SOURCE_PATH_LENGTH` values below it tell.
	 *
	 * An answer depends on the value and on how far below it the search may still go, and
	 * on nothing else, so every reader gets the same one and each is worked out once.
	 * Following a value again for each path that leads to it takes time that grows with the
	 * number of paths, which doubles with every sum of two earlier sums. A value that reads
	 * itself is followed down to the limit like any other, where it is unknown.
	 */
	#originOf(value: Value): Found {
		if (this.#depth > SOURCE_PATH_LENGTH) {
			this.#reach = Infinity;
			return UNKNOWN;
		}
		const left = SOURCE_PATH_LENGTH - this.#depth;
		let answer = this.#answerOf(value, left);
		if (answer === undefined) {
			const outer = this.#reach;
			this.#depth++;
			answer = this.#read(value, left);
			this.#depth--;
			this.#reach = outer;
		}
		this.#reach = Math.max(this.#reach, answer.reach + 1);
		// Nothing stores to a binding that only unseen code sets.
		return answer.found.length === 0 ? UNKNOWN : answer.found;
	}

	/** What is known of a value for a search that may go `left` values further. */
	#answerOf(value: Value, left: number): Answer | undefined {
		const answer = this.#answers.get(value);
		return answer !== undefined && answer.reach <= left
			? answer
			: this.#refused.get(placeOf(value, left));
	}

	/** Files the answer that `values` share for the searches it holds for. */
	#keep(values: ReadonlyArray<Value>, left: number, answer: Answer): Answer {
		for (const value of values)
			if (answer.reach === Infinity) this.#refused.set(placeOf(value, left), answer);
			else this.#answers.set(value, answer);
		return answer;
	}

	/**
	 * Answers a value and every value that passes something on to it, all of which the
	 * search may follow equally far. Those that lead to each other hold the same, so they
	 * share an answer: one search per value would go through all of them each time.
	 *
	 * The search is depth first and closes a ring once nothing in it leads further back
	 * (Gabow's algorithm). It keeps its own stack, since copies make chains of any length.
	 */
	#read(value: Value, left: number): Answer {
		this.#reach = 0;
		const first = this.#originsAt(value);
		if (first.length === 1 && typeof first[0] === "string")
			return this.#keep([value], left, { found: [first[0]], reach: this.#reach });
		/** The values without an answer, each of which leads to the one that is followed. */
		const open: Array<Value> = [];
		const places = new Map<Value, number>();
		const path: Array<{ entries: Iterator<Origin | Value>; readonly place: number }> = [];
		const rings: Array<Ring> = [];
		const enter = (entered: Value, entries: ReadonlyArray<Origin | Value>) => {
			const place = open.length;
			places.set(entered, place);
			open.push(entered);
			path.push({ entries: entries.values(), place });
			rings.push({ start: place, origins: new Set(), reach: this.#reach });
		};
		enter(value, first);
		for (;;) {
			const { entries, place } = path.at(-1)!;
			let ring = rings.at(-1)!;
			const entry = entries.next();
			if (entry.done === true) {
				path.pop();
				if (ring.start !== place) continue;
				rings.pop();
				const answer = this.#keep(open.splice(place), left, {
					found: [...ring.origins].sort(),
					reach: ring.reach,
				});
				if (rings.length === 0) return answer;
				ring = rings.at(-1)!;
				join(ring, answer.found, answer.reach);
			} else if (typeof entry.value === "string") ring.origins.add(entry.value);
			else {
				const known = this.#answerOf(entry.value, left);
				const back = places.get(entry.value);
				if (known !== undefined) join(ring, known.found, known.reach);
				else if (back === undefined) {
					this.#reach = 0;
					enter(entry.value, this.#originsAt(entry.value));
				} else
					while (ring.start > back) {
						const { origins, reach } = rings.pop()!;
						ring = rings.at(-1)!;
						join(ring, origins, reach);
					}
			}
			if (ring.origins.size > SOURCE_ALTERNATIVES || ring.origins.has(Known.unknown))
				return this.#keep(open, left, {
					found: UNKNOWN,
					reach: rings.reduce((most, { reach }) => Math.max(most, reach), 0),
				});
		}
	}

	#originsAt(value: Value): ReadonlyArray<Origin | Value> {
		const members = this.#membersOf(value);
		if (members !== undefined) return members;
		const body = this.#bodyOf(value);
		const index = value - body.base;
		const local = this.#sourcesIn(body).of(index);
		if (local.unknown) return UNKNOWN;
		return local.members.flatMap((source) => {
			const origins = this.#resolveSource(body, source);
			return origins.length === 0 ? UNKNOWN : origins;
		});
	}

	/** Interprets a local source under the declaration's own call and import paths. */
	#resolveSource(body: Body, source: ValueSource): ReadonlyArray<Origin | Value> {
		const { ir, base } = body;
		const index = source.site;
		const a = ir.a[index]!;
		const b = ir.b[index]!;
		switch (source.kind) {
			case "capture":
				return this.#inputsOf(body, index) ?? UNKNOWN;
			case "context":
				return source.raw
					? UNKNOWN
					: this.#contextInputs(body, source.context, source.key);
			case "function":
				return spelled(Root.function + source.family);
			case "import": {
				const { specifier, name, namespace, dynamic } = source;
				if (dynamic) return UNKNOWN;
				if (specifier === null) return spelled(Known.constant + name);
				return spelled(
					namespace ? Root.namespace + specifier : importRoot(name, specifier),
				);
			}
			case "module":
				return [slotPlace(source.cell)];
			case "global":
				return [this.#globalNamed(source.name)];
			case "text":
				return spelled(Known.text + source.name);
			case "parameter":
				return (
					this.#elementOf(body, source.parameter) ??
					this.#argumentsOf(body, source.parameter)
				);
			case "receiver":
				return body.name === COMMONJS_WRAPPER ? [EXPORTS] : UNKNOWN;
			case "member": {
				const { object, name } = source;
				if (ir.op[index] !== Op.GetNamed) return UNKNOWN;
				if (ir.op[object] === Op.Object || ir.op[object] === Op.Array)
					return ir.op[object] === Op.Object &&
						INHERITED.has(name) &&
						!this.#mutable &&
						!ir.literals[ir.a[object]!]!.some((entry) => entry.name === name)
						? [`#Object.prototype.${name}`]
						: UNKNOWN;
				return this.#originOf(base + object).map((origin) =>
					origin === Known.global ? this.#globalNamed(name) : member(origin, name),
				);
			}
			case "opaque":
			case "callee":
				return UNKNOWN;
		}
		switch (ir.op[index]) {
			case Op.Number:
			case Op.Undefined:
			case Op.Null:
			case Op.Boolean:
			case Op.Not:
			case Op.IsNullish:
			case Op.TypeofIs:
			case Op.StrictEq:
			case Op.StrictNe:
			case Op.Eq:
			case Op.Ne:
				return [Known.primitive];
			case Op.Object:
				return ir.literals[a]!.every(
					({ kind, name }) => kind === "data" && name !== "get" && name !== "set",
				)
					? [Known.record]
					: UNKNOWN;
			case Op.Add:
				return concatenated(this.#originOf(base + a), this.#originOf(base + b));
			case Op.Invocation:
				return a === 1 ? spelled(Root.function + body.name) : UNKNOWN;
			case Op.Call: {
				const callee = ir.callees[a]!;
				return callee.kind === "local"
					? this.#gives([Root.function + callee.family])
					: UNKNOWN;
			}
			case Op.CallValue: {
				const callee = this.#originOf(base + a);
				if (isOnly(callee, `${Known.builtin}Symbol`)) return [Known.symbol];
				// Calling anything but a function throws.
				const called = callee.filter(isFunction);
				if (called.every((origin) => origin.startsWith(Root.function)))
					return this.#gives(called);
				if (!isOnly(callee, REQUIRE) || ir.c[index] !== 1) return UNKNOWN;
				const [specifier] = this.#originOf(base + ir.operands[b]!);
				return specifier!.startsWith(Known.text)
					? [Root.require + specifier!.slice(1)]
					: UNKNOWN;
			}
			case Op.CallMethod: {
				const callee = this.#originOf(base + a);
				if (isOnly(callee, `${Known.builtin}Symbol.for`)) return [Known.symbol];
				// A static built-in ignores `this`, so binding one gives the same function.
				const bound =
					callee.length === 1 && callee[0]!.endsWith(".bind")
						? callee[0]!.slice(0, -5)
						: "";
				return /^#(?:Object|Reflect)\.\w+$/.test(bound) && isOriginal(bound.slice(1))
					? [bound]
					: UNKNOWN;
			}
			case Op.Runtime:
				return this.#readRuntime(body, index);
			default:
				// What is left without kinds of its own is arithmetic.
				return ofKinds(kindsByOperation(ir, index) ?? Type.number | Type.bigint);
		}
	}

	/**
	 * What the global object holds under a name. One name after another makes the path of an
	 * origin, so a name with a dot can't be part of it.
	 */
	#globalNamed(name: string): Origin {
		if (ITSELF.has(name)) return Known.global;
		return /[.\n]/.test(name) ||
			INHERITED.has(name) ||
			(this.#mutable && LOCKED_MEMBERS.has(name))
			? Known.unknown
			: Known.builtin + name;
	}

	/** Composes helper results that depend on the declaration. */
	#readRuntime(body: Body, index: number): ReadonlyArray<Origin | Value> {
		const { ir, base } = body;
		const start = ir.b[index]!;
		switch (ir.a[index]) {
			case Runtime.sloppyThis:
				return ir.op[ir.operands[start]!] === Op.Undefined
					? [Known.global]
					: [base + ir.operands[start]!];
			case Runtime.requireThis:
				return [base + ir.operands[start]!];
			case Runtime.globalObject:
				return [Known.global];
			case Runtime.iteratorStep: {
				const iterator = ir.operands[start]!;
				const isIterator =
					ir.op[iterator] === Op.Runtime && ir.a[iterator] === Runtime.getIterator;
				return (
					(isIterator
						? this.#elementsOf(base + ir.operands[ir.b[iterator]!]!, ELEMENT_READERS)
						: undefined) ?? UNKNOWN
				);
			}
			case Runtime.templateConcat:
				return concatenated(
					this.#originOf(base + ir.operands[start]!),
					this.#originOf(base + ir.operands[start + 1]!),
				);
			case Runtime.requireCommonJS:
				return [EXPORTS];
			case Runtime.snapshotCommonJSExport:
				return spelled(ir.names[ir.a[ir.operands[start + 1]!]!]!)[0] === Known.unknown
					? UNKNOWN
					: [stepOf(EXPORTS, `.${ir.names[ir.a[ir.operands[start + 1]!]!]!}`)];
		}
		return ofKinds(kindsByOperation(ir, index) ?? ANY);
	}

	#contextInputs(body: Body, context: number, key: number): ReadonlyArray<Value> | Found {
		const slot = numberAt(body.ir, key);
		const roots = this.#contextsOf(body.base + context);
		if (roots === undefined || this.#isMapped(roots)) return UNKNOWN;
		const stores = this.#sharedAccesses().contextStores.get(slot);
		if (stores === undefined) return UNKNOWN;
		const { byContext, anywhere } = this.#accessesOf(stores);
		if (anywhere.length > 0) return UNKNOWN;
		const values: Array<Value> = [];
		for (const root of roots) {
			const stored = byContext.get(root);
			if (stored !== undefined) values.push(this.#groupOf(stored, itself));
		}
		return values.length > 0 ? values : UNKNOWN;
	}

	/** The values an array literal holds, when nothing but `reads` gets hold of the array. */
	#elementsOf(
		array: Value,
		reads: ReadonlySet<string>,
	): ReadonlyArray<Value> | undefined {
		if (this.#mutable) return undefined;
		const seen = new Set([array]);
		const literals: Array<Value> = [];
		for (const value of seen) {
			const members = this.#membersOf(value);
			if (members !== undefined) {
				for (const member of members) seen.add(member);
				continue;
			}
			const body = this.#bodyOf(value);
			const index = value - body.base;
			const inputs =
				this.#inputsOf(body, index) ??
				(body.ir.op[index] === Op.Runtime && body.ir.a[index] === Runtime.readContext
					? this.#contextInputs(
							body,
							body.ir.operands[body.ir.b[index]!]!,
							body.ir.operands[body.ir.b[index]! + 1]!,
						)
					: undefined);
			if (body.ir.op[index] === Op.Array) literals.push(value);
			else if (inputs === undefined) return undefined;
			else
				for (const input of inputs)
					if (typeof input === "number") seen.add(input);
					else return undefined;
		}
		const elements: Array<Value> = [];
		for (const literal of literals) {
			const isRead = this.#follow([literal]).every(
				(use) =>
					(use.kind === "." && (reads.has(use.name) || use.name === "length")) ||
					(use.kind === "(" && reads.has(use.name) && this.#keepsArray(use)) ||
					(use.kind === "!" && use.why === ITERATED && reads.has(ITERATED)),
			);
			if (!isRead) return undefined;
			const body = this.#bodyOf(literal);
			for (const element of listOf(body.ir, literal - body.base))
				elements.push(body.base + element);
		}
		return elements;
	}

	/** Whether a callback leaves out the array, which comes after the element and its index. */
	#keepsArray({ body: { ir, base }, index }: UseSite): boolean {
		const callback = ir.op[index] === Op.CallMethod ? listOf(ir, index)[1] : undefined;
		return (
			callback !== undefined &&
			this.#originOf(base + callback).every((origin) => {
				const target = this.#localFunction(origin);
				return target?.inputs.every(
					(input) =>
						target.ir.op[input] !== Op.Rest &&
						(target.ir.op[input] !== Op.Param || target.ir.a[input]! < 2),
				);
			})
		);
	}

	/** What a callback gets as its first argument from a method that only reads its array. */
	#elementOf(body: Body, parameter: number): ReadonlyArray<Value> | undefined {
		const created = this.#functions.get(body.name) ?? [];
		if (parameter !== 0 || created.length !== 1) return undefined;
		const maker = this.#bodyOf(created[0]!);
		const own = created[0]! - maker.base;
		const call = this.#fatesIn(maker).onlySite(own);
		if (call === undefined) return undefined;
		const { ir, base } = maker;
		if (ir.op[call] !== Op.CallMethod || ir.op[ir.a[call]!] !== Op.GetNamed)
			return undefined;
		const list = listOf(ir, call);
		return list[1] === own &&
			list[0] === ir.a[ir.a[call]!] &&
			ELEMENT_READERS.has(ir.names[ir.b[ir.a[call]!]!]!)
			? this.#elementsOf(base + list[0]!, ELEMENT_READERS)
			: undefined;
	}

	/** What a function gets for a parameter, from its callers when all of them are known. */
	#argumentsOf(body: Body, parameter: number): ReadonlyArray<Origin | Value> {
		const { name, ir } = body;
		if (name === COMMONJS_WRAPPER)
			return parameter === CommonJSParameter.exports
				? [EXPORTS]
				: parameter === CommonJSParameter.module
					? [Root.module]
					: parameter === CommonJSParameter.require
						? [REQUIRE]
						: UNKNOWN;
		if (ir.kind === "module") return UNKNOWN;
		const travel = this.#travelOf(name);
		if (travel.escapes) return UNKNOWN;
		if (!travel.closed) return [`${Known.parameter}${parameter}\t${name}`];
		const values: Array<Origin | Value> = [];
		for (const { args } of travel.sites) {
			if (args === undefined) return UNKNOWN;
			values.push(args[parameter] ?? Known.primitive);
		}
		return values;
	}

	#localFunction(origin: Origin): Body | undefined {
		return origin.startsWith(Root.function)
			? this.#byName.get(origin.slice(1))
			: undefined;
	}

	#travelOf(name: string): Travel {
		if (this.#travels.has(name)) return this.#travels.get(name) ?? NOWHERE;
		if (this.#travelDepth === TRAVEL_DEPTH) return NOWHERE;
		this.#travels.set(name, undefined);
		this.#travelDepth++;
		// Every reader gets this answer, so the search for it goes as far as one from the top
		// and not as far as the reader that asks first has left.
		const depth = this.#depth;
		const reach = this.#reach;
		this.#depth = 0;
		const uses = this.#follow(this.#functions.get(name) ?? []);
		this.#depth = depth;
		this.#reach = reach;
		this.#travelDepth--;
		const sites = [...(this.#directCalls.get(name) ?? [])];
		let closed = this.#byName.get(name)!.ir.kind === "closure";
		let escapes = false;
		for (const use of uses)
			if (use.kind === "call") sites.push(use.site);
			else if (use.kind === "." && !LEAKING_MEMBERS.has(use.name)) continue;
			else if (use.kind === "=") continue;
			else if (use.kind === ">" && use.place !== STORED_GLOBALLY) closed = false;
			else if (use.kind === "through" || use.kind === "test") closed = false;
			else if (use.kind === "argument" && !use.callee.some(isOpaque)) closed = false;
			else escapes = true;
		const travel = { uses, sites, closed: closed && !escapes, escapes };
		this.#travels.set(name, travel);
		return travel;
	}
}

const ITERATED = "iterated";
/** A key is converted to a name, and its own conversion gets it as `this`. */
const AS_KEY = "used as a computed name";
const REPARENTED = "given another prototype";
export const COMPUTED_METHOD = "a method called by a computed name";
/** The array methods that pass each element to a callback first, and only read the array. */
const ELEMENT_READERS: ReadonlySet<string> = new Set([
	"every",
	"filter",
	"find",
	"findIndex",
	"flatMap",
	"forEach",
	"map",
	"some",
	ITERATED,
]);

/** The members of a function that call it, or bind it to a receiver. */
const CALLING_MEMBERS: ReadonlySet<string> = new Set(["apply", "bind", "call"]);

/**
 * Whether storing under a name can give a function a member that the engine or a caller runs
 * in the place of an inherited one: `call`, `apply`, `bind` or the test of `instanceof`.
 */
export function setsCaller(name: string): boolean {
	return name === ANY_METHOD || name === SYMBOL_NAME || CALLING_MEMBERS.has(name);
}

/** Members of a function that lead back to it, or call it in a way nobody describes. */
export const LEAKING_MEMBERS: ReadonlySet<string> = new Set([
	"apply",
	"bind",
	"constructor",
	"prototype",
	"valueOf",
]);

/** Members of a CommonJS `module` through which code finds other modules. */
const LEADING_TO_MODULES: ReadonlySet<string> = new Set([
	"children",
	"constructor",
	"parent",
	"require",
]);

/** The `require` of a CommonJS module. */
const REQUIRE: Origin = `${Known.parameter}require`;

export function file<K, V>(lists: Map<K, Array<V>>, key: K, entry: V): void {
	const known = lists.get(key);
	if (known === undefined) lists.set(key, [entry]);
	else known.push(entry);
}

function isContextRead(operation: number): boolean {
	return operation === Runtime.readContext || operation === Runtime.rawContext;
}

function isEmpty(record: object): boolean {
	for (const _ in record) return false;
	return true;
}

/** Whether the runtime itself answers a `require`, so that no module of the program does. */
function isHostModule(request: string): boolean {
	return (
		hostImportSlot(canonicalHostSpecifier(request), NODE_HOST_NAMESPACE) >= 0 &&
		sourceNodeModule(request) === undefined
	);
}

/** Whether an operation only reads `value`, or calls a method of it other than those of functions. */
function isPlainRead(ir: FamilyIr, index: number, value: number): boolean {
	switch (ir.op[index]) {
		case Op.GetNamed:
			return !CALLING_MEMBERS.has(ir.names[ir.b[index]!]!);
		case Op.CallMethod: {
			const method = ir.a[index]!;
			const list = listOf(ir, index);
			return (
				method !== value &&
				list.indexOf(value, 1) < 0 &&
				ir.op[method] === Op.GetNamed &&
				ir.a[method] === value
			);
		}
		case Op.StrictEq:
		case Op.StrictNe:
		case Op.Eq:
		case Op.Ne:
		case Op.TypeOf:
		case Op.TypeofIs:
		case Op.Branch:
		case Op.Not:
		case Op.IsNullish:
		case Op.CodeUnit:
			return true;
		default:
			return isBinary(ir.op[index]!);
	}
}

/** Whether a use calls a function with a receiver, or may lead to such a call. */
function isCall(use: RawUse): boolean {
	return (
		(use.kind === "call" && use.body.ir.op[use.index] !== Op.CallValue) ||
		(use.kind === "(" && CALLING_MEMBERS.has(use.name)) ||
		(use.kind === "argument" &&
			use.argument === 0 &&
			(use.callee.includes("#Reflect.apply") || isNamedApply(use)))
	);
}

/** Whether a call is of a method `apply`, whose origin mutable built-ins leave unknown. */
function isNamedApply({ body: { ir }, index }: UseSite): boolean {
	const method = ir.a[index]!;
	return (
		ir.op[index] === Op.CallMethod &&
		ir.op[method] === Op.GetNamed &&
		ir.names[ir.b[method]!] === "apply"
	);
}

/** Whether a use lets a value end up where nobody describes it. */
function isLost(use: RawUse): boolean {
	switch (use.kind) {
		case "!":
			return true;
		case "argument":
			return use.callee.some(isOpaque);
		case "this":
			return use.callee.includes(Known.unknown);
		case ">":
			return use.place === STORED_GLOBALLY;
		default:
			return false;
	}
}

/** The number of a value for a search that may go `left` values below it. */
function placeOf(value: Value, left: number): number {
	return value * (SOURCE_PATH_LENGTH + 1) + left;
}

function itself(value: Value): Value {
	return value;
}

function join(ring: Ring, origins: Iterable<Origin>, reach: number): void {
	for (const origin of origins) ring.origins.add(origin);
	ring.reach = Math.max(ring.reach, reach);
}

function isUnread(uses: Uses): boolean {
	return uses !== 0 && uses.length === 0;
}

export function both(left: Uses | undefined, right: Uses): Uses {
	if (left === undefined || right === 0) return right;
	if (left === 0) return 0;
	return left.length === 0 ? right : [...left, ...right];
}

function joined(lists: ReadonlyArray<Found>): Found {
	const origins = new Set(lists.flat());
	return origins.size > SOURCE_ALTERNATIVES || origins.has(Known.unknown)
		? UNKNOWN
		: [...origins].sort();
}

function ofKinds(kinds: number): Found {
	if (kinds === 0 || (kinds & Type.object) !== 0) return UNKNOWN;
	const isOther = (kinds & ~(Type.string | Type.symbol)) !== 0;
	return [
		...((kinds & Type.string) !== 0 ? [Known.string] : []),
		...((kinds & Type.symbol) !== 0 ? [Known.symbol] : []),
		...(isOther ? [Known.primitive] : []),
	];
}

/** An origin made of a name of the program. A line feed separates the steps of an origin. */
function spelled(origin: Origin): Found {
	return origin.includes("\n") ? UNKNOWN : [origin];
}

function isString(origin: Origin): boolean {
	return origin.startsWith(Known.text) || origin.startsWith(Known.string);
}

/** What `left + right` gives. */
function concatenated(left: Found, right: Found): Found {
	const isNumeric = (found: Found) => found.every((origin) => origin === Known.primitive);
	if (isNumeric(left) && isNumeric(right)) return [Known.primitive];
	const start = left.length === 1 && isString(left[0]!) ? left[0]!.slice(1) : "";
	// A line feed separates the steps of an origin.
	const text = Known.string + start.split("\n", 1)[0]!;
	return left.every(isString) || right.every(isString) ? [text] : [text, Known.primitive];
}

function isOnly(found: Found, origin: Origin): boolean {
	return found.length === 1 && found[0] === origin;
}

/** Whether calling a value can run code of the program. */
function mayCall(origin: Origin): boolean {
	const letter = origin[0]!;
	return (
		letter !== Known.text &&
		letter !== Known.string &&
		letter !== Known.symbol &&
		letter !== Known.primitive &&
		letter !== Known.record &&
		(letter !== Known.builtin || !isOriginal(origin.slice(1)))
	);
}

/** Origins are stored, and no key of interest is long. */
function shortened(origin: Origin): Origin {
	return origin.length > 100 && origin.startsWith(Known.text)
		? Known.string + origin.slice(1, 65).split("\n", 1)[0]!
		: origin;
}

/** Whether a value or one of its members can be a function of the program. */
function mayGive(origin: Origin): boolean {
	return mayCall(origin) || origin === Known.record;
}

function isFunction(origin: Origin): boolean {
	return mayCall(origin) || origin.startsWith(Known.builtin);
}

function describedCallee(callee: Found): string {
	const builtin = callee.find((origin) => origin.startsWith(Known.builtin));
	return builtin === undefined
		? "a function nobody knows"
		: `the built-in \`${builtin.slice(1)}\``;
}

/** Whether what a callee does with an argument is lost already. */
function isOpaque(origin: Origin): boolean {
	return (
		!mayCall(origin) ||
		origin.startsWith(Known.builtin) ||
		origin === Known.unknown ||
		origin === Known.global
	);
}

/** The names a key spells, as far as the declaration knows them. */
function namesOf(key: Found): ReadonlyArray<string> {
	return key.flatMap((origin) => {
		const text = keyName(origin);
		return text === undefined ? [] : [text];
	});
}

/**
 * The members of `Symbol` that no program can change. A program can add others, whose values
 * may be the names of globals.
 */
const WELL_KNOWN_SYMBOLS: ReadonlySet<Origin> = new Set(
	[
		"asyncDispose",
		"asyncIterator",
		"dispose",
		"hasInstance",
		"isConcatSpreadable",
		"iterator",
		"match",
		"matchAll",
		"replace",
		"search",
		"species",
		"split",
		"toPrimitive",
		"toStringTag",
		"unscopables",
	].map((name) => `${Known.builtin}Symbol.${name}`),
);

/** The property an origin names as a key. */
export function keyName(origin: Origin): string | undefined {
	if (origin.startsWith(Known.text)) return origin.slice(1);
	return origin === Known.symbol || WELL_KNOWN_SYMBOLS.has(origin)
		? SYMBOL_NAME
		: undefined;
}

function member(origin: Origin, name: string): Origin {
	if (name.includes("\n")) return Known.unknown;
	if (origin.startsWith(Known.builtin))
		return name.includes(".") ? Known.unknown : `${origin}.${name}`;
	if (origin === Root.module) return name === "exports" ? EXPORTS : Known.unknown;
	const letter = rootOf(origin)[0];
	return origin === EXPORTS || letter === Root.require || letter === Root.namespace
		? stepOf(origin, `.${name}`)
		: Known.unknown;
}

function importRoot(name: string, specifier: string): Origin {
	return `${Root.import}${name}\t${specifier}`;
}
export { importOf };

/** A complement marks a cell that reads as undefined while it is empty. */
export function slotPlace(cell: number): Place {
	return `${Root.slot}${cellSlot(cell)}`;
}

/** Where an operation comes from: some that move a value have only the value's own place. */
export function positionOf(ir: FamilyIr, index: number): number {
	let position = ir.position[index]!;
	forEachValueOperand(ir, index, (value) => {
		if (position < 0) position = ir.position[value]!;
	});
	return position;
}

function numberAt(ir: FamilyIr, value: number): number {
	return ir.op[value] === Op.Number ? ir.constants[ir.a[value]!]! : NaN;
}

/** The values in the operand list of an operation, each raised by `base`. */
function listOf(ir: FamilyIr, index: number, base = 0): ReadonlyArray<number> {
	const list: Array<number> = [];
	const start = ir.b[index]!;
	for (let at = start; at < start + ir.c[index]!; at++)
		list.push(base + ir.operands[at]!);
	return list;
}

function isNamedStore(op: number): boolean {
	return op === Op.SetNamed || op === Op.SetNamedSloppy;
}

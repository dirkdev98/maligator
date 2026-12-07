import type { Role } from "./inputs.ts";

type Kind = "function" | "constructor" | "static" | "method" | "get" | "set";
type Section =
	| "fundamental"
	| "numeric"
	| "text"
	| "indexed"
	| "keyed"
	| "structured"
	| "control"
	| "reflect";

interface Behavior {
	newTarget?: Role;
	result?: string;
	state?: string;
	fresh?: boolean;
	async?: boolean;
	consume?: boolean;
	// The raw result differs between runs or engines, so `result` must project it to a
	// stable value.
	volatile?: boolean;
}
interface Member extends Behavior {
	section: Section;
	owner: string;
	key: string;
	kind: Kind;
	receiver?: Role;
	args: Array<Role>;
	id: string;
	excluded?: string;
	extension?: true;
}
export const builtinMembers: Array<Member> = [];

// These prototypes have no global binding. The coverage probe reflects on the same
// owners in Node, independently of the manifest's member names and argument roles.
export const intrinsicOwners: Record<string, string> = {
	"GeneratorFunction.prototype": "Object.getPrototypeOf(function*(){})",
	"AsyncGeneratorFunction.prototype": "Object.getPrototypeOf(async function*(){})",
	"AsyncFunction.prototype": "Object.getPrototypeOf(async function(){})",
	TypedArray: "Object.getPrototypeOf(Uint8Array)",
	"TypedArray.prototype": "Object.getPrototypeOf(Uint8Array.prototype)",
	"ArrayIterator.prototype": "Object.getPrototypeOf([].values())",
	"StringIterator.prototype": 'Object.getPrototypeOf(""[Symbol.iterator]())',
	"RegExpStringIterator.prototype": 'Object.getPrototypeOf("".matchAll(/a/g))',
	"MapIterator.prototype": "Object.getPrototypeOf(new Map().entries())",
	"SetIterator.prototype": "Object.getPrototypeOf(new Set().values())",
	"IteratorHelper.prototype": "Object.getPrototypeOf([].values().take(1))",
	"WrapForValidIterator.prototype": "Object.getPrototypeOf(Iterator.from({next(){}}))",
	"Generator.prototype": "Object.getPrototypeOf((function*(){}).prototype)",
	"AsyncGenerator.prototype": "Object.getPrototypeOf((async function*(){}).prototype)",
	"AsyncIterator.prototype":
		"Object.getPrototypeOf(Object.getPrototypeOf((async function*(){}).prototype))",
};

function owner(section: Section, name: string, receiver?: Role, defaults: Behavior = {}) {
	function add(
		keys: string,
		args: Array<Role> = [],
		behavior: Behavior = {},
		excluded?: string,
		extension?: true,
	) {
		for (const entry of keys.split(" ")) {
			const [prefix, memberKey] = entry.split(":");
			const key = memberKey ?? prefix!;
			let kind: Kind =
				name === "globalThis"
					? "function"
					: name.endsWith(".prototype")
						? "method"
						: "static";
			if (prefix === "new") kind = "constructor";
			if (memberKey && (prefix === "get" || prefix === "set")) kind = prefix;
			const path = `${name}.${key}`;
			const id = kind === "get" || kind === "set" ? `${kind} ${path}` : path;
			builtinMembers.push({
				section,
				owner: name,
				key,
				kind,
				receiver,
				args,
				id,
				...defaults,
				...behavior,
				excluded,
				extension,
			});
		}
	}
	return Object.assign(add, {
		exclude(keys: string, reason: string, extension?: true) {
			add(keys, [], {}, reason, extension);
		},
	});
}

const dynamic = "Source compilation runs in the dedicated eval correctness families.";
const localized =
	"The host locale, collation data or time zone name can change the result.";
export const oracleUnavailable =
	"The pinned Node oracle does not expose this standard method.";
const extension = "This descriptor is an engine extension outside ECMA-262.";
const seq = { consume: true };
const fresh = { fresh: true };
const times = { result: "result.getTime()" };
const errorFields = {
	result:
		"[result.name,result.message,result.cause,result.errors,result.error,result.suppressed]",
};
const collection = { result: "Array.from(result)" };
const bytes = { result: "Array.from(new Uint8Array(result))" };
const size = { result: "result.byteLength" };
const identity = { result: "result === r" };

function constructor(
	section: Section,
	name: string,
	args: Array<Role>,
	behavior: Behavior = {},
	reason?: string,
) {
	owner(section, "globalThis")(`new:${name}`, args, behavior, reason);
	if (name !== "Proxy" && name !== "Iterator")
		owner(section, `${name}.prototype`)("new:constructor", args, behavior, reason);
}

const global = owner("fundamental", "globalThis");
global("isFinite isNaN", ["number"]);
global("parseFloat", ["decimal"]);
global("parseInt", ["decimal", "radix"]);
global("encodeURI encodeURIComponent decodeURI decodeURIComponent escape unescape", [
	"text",
]);
global.exclude("eval", dynamic);
constructor("fundamental", "Function", [], {}, dynamic);
constructor("fundamental", "Object", ["object"]);
constructor("fundamental", "Boolean", ["value"], { result: "result.valueOf()" });
constructor("fundamental", "Symbol", ["text"]);
const object = owner("fundamental", "Object");
object("assign", ["object", "object"], fresh);
object("create", ["proto", "descriptors"]);
object("defineProperty", ["object", "key", "descriptor"], fresh);
object("defineProperties", ["object", "descriptors"], fresh);
object("getOwnPropertyDescriptor", ["object", "key"]);
object(
	"getOwnPropertyDescriptors getOwnPropertyNames getOwnPropertySymbols keys entries values",
	["object"],
);
object("hasOwn", ["object", "key"]);
object("is", ["value", "value"]);
object("isExtensible isFrozen isSealed", ["object"]);
object("preventExtensions seal freeze", ["object"], {
	fresh: true,
	result: "[Object.isExtensible(result),Object.isSealed(result),Object.isFrozen(result)]",
});
object("getPrototypeOf", ["object"], { result: "result === Object.prototype" });
object("setPrototypeOf", ["object", "proto"], {
	fresh: true,
	result: "Object.getPrototypeOf(result) === a1",
});
object("fromEntries", ["entries"]);
object("groupBy", ["iterable", "predicate"]);
const objectPrototype = owner("fundamental", "Object.prototype", "object");
objectPrototype("hasOwnProperty propertyIsEnumerable", ["key"]);
objectPrototype("isPrototypeOf", ["object"]);
objectPrototype("toString toLocaleString valueOf");
objectPrototype("__defineGetter__ __defineSetter__", ["key", "effect"], {
	fresh: true,
	state:
		'typeof Object.getOwnPropertyDescriptor(r,a0)?.get + "/" + typeof Object.getOwnPropertyDescriptor(r,a0)?.set',
});
objectPrototype("__lookupGetter__ __lookupSetter__", ["key"], {
	result: "typeof result",
});
objectPrototype("get:__proto__", [], { result: "result === Object.prototype" });
objectPrototype("set:__proto__", ["proto"], {
	fresh: true,
	state: "Object.getPrototypeOf(r) === a0",
});
owner("fundamental", "Function")("prototype");
const functionPrototype = owner("fundamental", "Function.prototype", "callable");
functionPrototype("apply", ["object", "array"]);
functionPrototype("call", ["object", "value"]);
functionPrototype("bind", ["object", "value"], { result: "result()" });
// Builds without retained source text return the NativeFunction form.
functionPrototype("toString", [], {
	result: 'result.includes("return") || result.includes("[native code]")',
	volatile: true,
});
functionPrototype("@hasInstance", ["object"]);
functionPrototype.exclude(
	"get:arguments set:arguments get:caller set:caller",
	"The host may expose restricted caller and arguments properties.",
	true,
);
owner("fundamental", "Boolean.prototype", "bool")("toString valueOf");
owner("fundamental", "Symbol")("for", ["text"]);
owner("fundamental", "Symbol")("keyFor", ["symbol"]);
const symbolPrototype = owner("fundamental", "Symbol.prototype", "symbol");
symbolPrototype("get:description toString valueOf");
symbolPrototype("@toPrimitive", ["hint"]);
for (const name of [
	"Error",
	"EvalError",
	"RangeError",
	"ReferenceError",
	"SyntaxError",
	"TypeError",
	"URIError",
])
	constructor("fundamental", name, ["errorMessage", "errorOptions"], errorFields);
constructor(
	"fundamental",
	"AggregateError",
	["iterable", "errorMessage", "errorOptions"],
	errorFields,
);
constructor(
	"fundamental",
	"SuppressedError",
	["value", "value", "errorMessage"],
	errorFields,
);
const error = owner("fundamental", "Error");
error("isError", ["errorBrand"]);
error.exclude("captureStackTrace prepareStackTrace", extension, true);
owner("fundamental", "Error.prototype", "error")("toString");

constructor("numeric", "Number", ["number"], { result: "result.valueOf()" });
constructor("numeric", "BigInt", ["integerText"]);
const num = owner("numeric", "Number");
num("isFinite isInteger isNaN isSafeInteger", ["number"]);
num("parseFloat", ["decimal"]);
num("parseInt", ["decimal", "radix"]);
const numberPrototype = owner("numeric", "Number.prototype", "number");
numberPrototype("toExponential toFixed toPrecision", ["digits"]);
numberPrototype("toString", ["radix"]);
numberPrototype("valueOf");
numberPrototype.exclude("toLocaleString", localized);
owner("numeric", "BigInt")("asIntN asUintN", ["length", "bigint"]);
const big = owner("numeric", "BigInt.prototype", "bigint");
big("toString", ["radix"]);
big("valueOf");
big.exclude("toLocaleString", localized);
const math = owner("numeric", "Math");
math("abs ceil clz32 floor f16round fround round sign trunc", ["number"]);
math("imul min max", ["number", "number"]);
// Only the special-value branches have an exact cross-engine result for these functions.
math("acos acosh log log10 log2", ["exactOne"]);
math("asin asinh atan atanh cbrt cos cosh exp expm1 log1p sin sinh sqrt tan tanh", [
	"exactZero",
]);
math("atan2", ["exactZero", "exactOne"]);
math("pow", ["number", "exactZero"]);
math("hypot", ["exactZero", "exactZero"]);
math("random", [], {
	result: 'typeof result === "number" && result >= 0 && result < 1',
	volatile: true,
});
math.exclude("sumPrecise", oracleUnavailable);
constructor("numeric", "Date", ["iso"], times);
const date = owner("numeric", "Date");
date("now", [], { result: "Number.isSafeInteger(result)", volatile: true });
date("parse", ["iso"]);
date("UTC", ["length", "index", "index"]);
const datePrototype = owner("numeric", "Date.prototype", "date");
datePrototype(
	"getTime getTimezoneOffset getYear valueOf toISOString toUTCString toGMTString toJSON",
);
for (const prefix of ["", "UTC"]) {
	for (const part of [
		"Date",
		"Day",
		"FullYear",
		"Hours",
		"Milliseconds",
		"Minutes",
		"Month",
		"Seconds",
	])
		datePrototype(`get${prefix}${part}`);
	for (const part of [
		"Date",
		"FullYear",
		"Hours",
		"Milliseconds",
		"Minutes",
		"Month",
		"Seconds",
	])
		datePrototype(`set${prefix}${part}`, ["index"], {
			fresh: true,
			state: "r.getTime()",
		});
}
datePrototype("setTime setYear", ["number"], { fresh: true, state: "r.getTime()" });
datePrototype("@toPrimitive", ["hint"]);
owner("numeric", "Date.prototype", "invalidDate")("toString toDateString toTimeString");
datePrototype.exclude("toLocaleString toLocaleDateString toLocaleTimeString", localized);
datePrototype.exclude(
	"toTemporalInstant",
	"Temporal integration is outside this edition of clause 19.",
	true,
);

constructor("text", "String", ["text"], { result: "result.valueOf()" });
const str = owner("text", "String");
str("fromCharCode fromCodePoint", ["index", "length"]);
str("raw", ["template", "text"]);
const stringPrototype = owner("text", "String.prototype", "string");
stringPrototype("at charAt charCodeAt codePointAt", ["index"]);
stringPrototype("concat anchor fontcolor fontsize link", ["text"]);
stringPrototype("endsWith includes indexOf lastIndexOf startsWith", ["text", "index"]);
stringPrototype("slice substr substring", ["index", "index"]);
stringPrototype("repeat", ["length"]);
stringPrototype("padStart padEnd", ["length", "text"]);
stringPrototype("replace replaceAll", ["regexp", "replacement"]);
stringPrototype("match search", ["regexp"]);
stringPrototype("matchAll", ["regexp"], seq);
stringPrototype("split", ["regexp", "length"]);
stringPrototype("normalize", ["form"]);
stringPrototype(
	"big blink bold fixed italics small strike sub sup isWellFormed toWellFormed trim trimStart trimLeft trimEnd trimRight toLowerCase toUpperCase toString valueOf",
);
stringPrototype("@iterator", [], seq);
stringPrototype.exclude("localeCompare toLocaleLowerCase toLocaleUpperCase", localized);
constructor("text", "RegExp", ["pattern", "flags"], {
	result: "[result.source,result.flags]",
});
const re = owner("text", "RegExp");
re("escape", ["text"]);
re("get:@species", [], { result: "result === RegExp" });
for (const key of [
	"input",
	"$_",
	"lastMatch",
	"$&",
	"lastParen",
	"$+",
	"leftContext",
	"$`",
	"rightContext",
	"$'",
	...Array.from({ length: 9 }, (_, i) => `$${i + 1}`),
])
	re.exclude(`get:${key} set:${key}`, extension, true);
const regexpPrototype = owner("text", "RegExp.prototype", "regexp");
regexpPrototype("exec test @match @search", ["string"], {
	fresh: true,
	state: "r.lastIndex",
});
regexpPrototype("@replace", ["string", "replacement"], fresh);
regexpPrototype("@split", ["string", "length"]);
regexpPrototype("@matchAll", ["string"], { ...fresh, ...seq });
regexpPrototype(
	"get:dotAll get:flags get:global get:hasIndices get:ignoreCase get:multiline get:source get:sticky get:unicode get:unicodeSets toString",
);
regexpPrototype("compile", ["pattern", "flags"], {
	fresh: true,
	result: "[r.source,r.flags]",
});

constructor("indexed", "Array", ["length"]);
const arr = owner("indexed", "Array");
arr("isArray", ["arrayBrand"]);
arr("from", ["iterable", "callback"]);
arr("fromAsync", ["iterable", "callback"], { async: true });
arr("of", ["value", "value"]);
arr("get:@species", [], { result: "result === Array" });
const typed = owner("indexed", "TypedArray");
typed("from", ["iterable", "callback"]);
typed("of", ["value", "value"]);
typed("get:@species", [], { result: "result === Uint8Array" });
owner("indexed", "TypedArray.prototype")("new:constructor");
for (const name of [
	"Int8Array",
	"Uint8Array",
	"Uint8ClampedArray",
	"Int16Array",
	"Uint16Array",
	"Int32Array",
	"Uint32Array",
	"Float16Array",
	"Float32Array",
	"Float64Array",
	"BigInt64Array",
	"BigUint64Array",
])
	constructor("indexed", name, [name.startsWith("Big") ? "bigs" : "array"]);
for (const name of ["Array", "TypedArray"]) {
	const prototype = owner(
		"indexed",
		`${name}.prototype`,
		name === "Array" ? "speciesArray" : "typed",
	);
	const mutated = { fresh: true, state: "r" };
	prototype("at", ["index"]);
	prototype("copyWithin", ["index", "index", "index"], mutated);
	prototype("fill", ["value", "index", "length"], mutated);
	prototype("every filter find findIndex findLast findLastIndex some", ["predicate"]);
	prototype("forEach map", ["callback"]);
	prototype("includes indexOf lastIndexOf", ["value", "index"]);
	prototype("join", ["text"]);
	prototype("keys entries values @iterator", [], seq);
	prototype("reduce reduceRight", ["reducer", "value"]);
	prototype("reverse", [], mutated);
	prototype("sort", ["comparator"], mutated);
	prototype("slice", ["index", "length"]);
	prototype("toReversed toString");
	prototype("toSorted", ["comparator"]);
	prototype("with", ["index", "value"]);
	prototype.exclude("toLocaleString", localized);
	if (name === "Array") {
		prototype("concat", ["array"]);
		prototype("flat", ["length"]);
		prototype("flatMap", ["flatMapper"]);
		prototype("pop shift", [], mutated);
		prototype("push unshift", ["value"], mutated);
		prototype("splice", ["index", "length", "value"], mutated);
		prototype("toSpliced", ["index", "length", "value"]);
	} else {
		prototype("get:buffer", [], bytes);
		prototype("get:byteLength get:byteOffset get:length get:@toStringTag");
		prototype("set", ["array", "offset"], mutated);
		prototype("subarray", ["index", "length"]);
	}
}
const uint8 = owner("indexed", "Uint8Array");
uint8("fromBase64", ["base64"]);
uint8("fromHex", ["hex"]);
const uint8Prototype = owner("indexed", "Uint8Array.prototype", "bytes");
uint8Prototype("toBase64 toHex");
uint8Prototype("setFromBase64", ["base64"], { fresh: true, state: "r" });
uint8Prototype("setFromHex", ["hex"], { fresh: true, state: "r" });

for (const name of ["Map", "WeakMap", "Set", "WeakSet"]) {
	const weak = name.startsWith("Weak");
	const map = name.endsWith("Map");
	const key = weak ? "token" : "value";
	const role = map ? (weak ? "weakMap" : "map") : weak ? "weakSet" : "set";
	const args: Array<Role> = [
		map ? (weak ? "weakEntries" : "entries") : weak ? "tokens" : "iterable",
	];
	const state = weak
		? map
			? "[r.get(token),r.get(otherToken)]"
			: "[r.has(token),r.has(otherToken)]"
		: "Array.from(r)";
	constructor(
		"keyed",
		name,
		args,
		weak ? { result: state.replaceAll("r.", "result.") } : collection,
	);
	const prototype = owner("keyed", `${name}.prototype`, role);
	const mutation = { fresh: true, state };
	prototype("has", [key]);
	prototype("delete", [key], mutation);
	if (map) {
		prototype("get", [key]);
		prototype("set", [key, "value"], { ...mutation, ...identity });
		prototype("getOrInsert", [key, "value"], mutation);
		prototype("getOrInsertComputed", [key, weak ? "effect" : "callback"], mutation);
	} else prototype("add", [key], { ...mutation, ...identity });
	if (!weak) {
		owner("keyed", name)("get:@species", [], { result: `result === ${name}` });
		prototype("get:size");
		prototype("clear", [], mutation);
		prototype("keys entries values @iterator", [], seq);
		prototype("forEach", ["effect"]);
	}
}
owner("keyed", "Map")("groupBy", ["iterable", "predicate"], collection);
const set = owner("keyed", "Set.prototype", "set");
set("difference intersection symmetricDifference union", ["set"], collection);
set("isSubsetOf isSupersetOf isDisjointFrom", ["set"]);
constructor("keyed", "WeakRef", ["token"], { result: "result.deref() === a0" });
owner("keyed", "WeakRef.prototype", "weakRef")("deref", [], {
	result: "result === token",
});
constructor("keyed", "FinalizationRegistry", ["effect"], {
	result: "result instanceof FinalizationRegistry",
});
const registry = owner("keyed", "FinalizationRegistry.prototype", "registry");
registry("register", ["token", "value", "token"], {
	fresh: true,
	state: "r.unregister(a2)",
});
registry("unregister", ["token"], { fresh: true });

for (const name of ["ArrayBuffer", "SharedArrayBuffer"]) {
	constructor("structured", name, ["length", "bufferOptions"], size);
	owner("structured", name)("get:@species", [], { result: `result === ${name}` });
	const prototype = owner(
		"structured",
		`${name}.prototype`,
		name === "ArrayBuffer" ? "bufferState" : "shared",
	);
	prototype("get:byteLength get:maxByteLength");
	prototype("slice", ["index", "length"], bytes);
	if (name === "ArrayBuffer") {
		prototype("get:detached get:resizable");
		prototype("resize", ["length"], { fresh: true, state: "r.byteLength" });
		prototype("transfer transferToFixedLength", ["length"], {
			fresh: true,
			state: "r.byteLength",
			...bytes,
		});
	} else {
		prototype("get:growable");
		prototype("grow", ["growLength"], { fresh: true, state: "r.byteLength" });
	}
}
owner("structured", "ArrayBuffer")("isView", ["viewBrand"]);
constructor("structured", "DataView", ["buffer", "offset", "length"], {
	result: "[result.byteOffset,result.byteLength]",
});
const dataView = owner("structured", "DataView.prototype", "view");
dataView("get:buffer", [], bytes);
dataView("get:byteLength get:byteOffset");
for (const type of [
	"Int8",
	"Uint8",
	"Int16",
	"Uint16",
	"Int32",
	"Uint32",
	"Float16",
	"Float32",
	"Float64",
	"BigInt64",
	"BigUint64",
]) {
	dataView(`get${type}`, type.endsWith("8") ? ["offset"] : ["offset", "bool"]);
	const args: Array<Role> = [
		"offset",
		type.startsWith("Big") ? "bigint" : type.startsWith("Float") ? "floatStore" : "value",
	];
	if (!type.endsWith("8")) args.push("bool");
	dataView(`set${type}`, args, {
		fresh: true,
		state: "Array.from(new Uint8Array(r.buffer))",
	});
}
const atom = owner("structured", "Atomics");
atom("load", ["atomic", "index"]);
atom("add and exchange or store sub xor", ["atomic", "index", "value"], {
	fresh: true,
	state: "a0",
});
atom("compareExchange", ["atomic", "index", "value", "value"], {
	fresh: true,
	state: "a0",
});
atom("isLockFree", ["lockSize"]);
atom.exclude(
	"wait",
	"The host decides whether the main agent can suspend, even with a zero timeout.",
);
atom("waitAsync", ["atomic", "index", "value", "zero"]);
atom("notify", ["atomic", "index", "length"]);
atom("pause");
const json = owner("structured", "JSON");
json("parse", ["json", "reviver"]);
json("rawJSON", ["json"], { result: "result.rawJSON" });
json("isRawJSON", ["rawJSON"]);
json("stringify", ["object", "reviver", "length"]);

constructor("control", "Promise", ["executor"], { async: true });
const promise = owner("control", "Promise");
promise("all allSettled any race", ["iterable"], { async: true });
promise("resolve", ["value"], { async: true });
promise("reject", ["error"], { async: true });
promise("try", ["callback", "value"], { async: true });
promise("withResolvers", [], {
	result:
		"[typeof result.resolve,typeof result.reject,result.promise instanceof Promise]",
});
promise("get:@species", [], { result: "result === Promise" });
const promisePrototype = owner("control", "Promise.prototype", "promise", {
	async: true,
});
promisePrototype("then", ["callback", "effect"]);
promisePrototype("catch finally", ["effect"]);
constructor("control", "Iterator", [], {
	newTarget: "iteratorConstructor",
	result: "Object.getPrototypeOf(result) === newTarget.prototype",
});
const iter = owner("control", "Iterator");
iter("from concat", ["iterable"], seq);
iter.exclude("zip zipKeyed", oracleUnavailable);
const iteratorPrototype = owner("control", "Iterator.prototype", "iterator", fresh);
iteratorPrototype("get:constructor", [], { result: "result === Iterator" });
iteratorPrototype("set:constructor", ["value"], { state: "r.constructor" });
iteratorPrototype("get:@toStringTag");
iteratorPrototype("set:@toStringTag", ["text"], { state: "r[Symbol.toStringTag]" });
iteratorPrototype("reduce", ["reducer", "value"]);
iteratorPrototype("toArray @dispose");
iteratorPrototype("forEach", ["effect"]);
iteratorPrototype("some every find", ["predicate"]);
iteratorPrototype("map", ["callback"], seq);
iteratorPrototype("filter", ["predicate"], seq);
iteratorPrototype("flatMap", ["flatMapper"], seq);
iteratorPrototype("take drop", ["length"], seq);
iteratorPrototype("@iterator", [], identity);
iteratorPrototype.exclude("chunks windows includes join", oracleUnavailable);
for (const [name, role] of [
	["ArrayIterator", "iterator"],
	["StringIterator", "stringIterator"],
	["MapIterator", "mapIterator"],
	["SetIterator", "setIterator"],
	["RegExpStringIterator", "matchIterator"],
	["IteratorHelper", "helper"],
	["WrapForValidIterator", "wrapped"],
] as const) {
	const prototype = owner("control", `${name}.prototype`, role, fresh);
	prototype("next");
	if (name === "IteratorHelper" || name === "WrapForValidIterator") prototype("return");
}
for (const name of ["Generator", "AsyncGenerator"]) {
	const prototype = owner(
		"control",
		`${name}.prototype`,
		name === "Generator" ? "generator" : "asyncGenerator",
		{ fresh: true, async: name === "AsyncGenerator" },
	);
	prototype("next return", ["value"]);
	prototype("throw", ["error"]);
}
const asyncIterator = owner("control", "AsyncIterator.prototype", "asyncGenerator", {
	async: true,
	fresh: true,
});
asyncIterator("@asyncIterator", [], identity);
asyncIterator("@asyncDispose");
for (const name of ["AsyncFunction", "GeneratorFunction", "AsyncGeneratorFunction"])
	owner("control", `${name}.prototype`).exclude("new:constructor", dynamic);
owner("control", "ForInIterator.prototype").exclude(
	"next",
	"The language keeps the for-in iterator internal.",
);
owner("control", "AsyncFromSyncIterator.prototype").exclude(
	"next return throw",
	"The language wraps synchronous iterators internally and exposes no reference to the wrapper.",
);
for (const name of ["DisposableStack", "AsyncDisposableStack"]) {
	const async = name.startsWith("Async");
	constructor("control", name, [], { result: "result.disposed" });
	const prototype = owner(
		"control",
		`${name}.prototype`,
		async ? "asyncStack" : "stack",
		fresh,
	);
	prototype("get:disposed");
	prototype("use", ["resource"], { result: "result === a0" });
	prototype("adopt", ["value", "effect"]);
	prototype("defer", ["effect"]);
	prototype("move", [], { result: "[r.disposed,result.disposed]" });
	prototype(async ? "disposeAsync @asyncDispose" : "dispose @dispose", [], {
		async,
		state: "r.disposed",
	});
}

constructor("reflect", "Proxy", ["object", "handler"], { result: "result.x" });
owner("reflect", "Proxy")("revocable", ["object", "handler"], {
	result: "result.proxy.x",
});
const reflect = owner("reflect", "Reflect");
reflect("apply", ["callable", "object", "array"]);
reflect("construct", ["constructor", "array"]);
reflect("defineProperty", ["object", "key", "descriptor"], { fresh: true, state: "a0" });
reflect("deleteProperty", ["object", "key"], { fresh: true, state: "a0" });
reflect("get has getOwnPropertyDescriptor", ["object", "key"]);
reflect("getPrototypeOf", ["object"], { result: "result === Object.prototype" });
reflect("isExtensible ownKeys", ["object"]);
reflect("preventExtensions", ["object"], {
	fresh: true,
	state: "Object.isExtensible(a0)",
});
reflect("set", ["object", "key", "value"], { fresh: true, state: "a0" });
reflect("setPrototypeOf", ["object", "proto"], {
	fresh: true,
	state: "Object.getPrototypeOf(a0) === a1",
});

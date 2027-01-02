import { runInThisContext } from "node:vm";
import { PositionName, ScriptDeclaration } from "../../src/compiler/abi.ts";
import { BUILTINS } from "../../src/compiler/builtins.ts";
import type { EvalScopeLayout } from "../../src/compiler/eval-scope.ts";
import type { ConstantExpression } from "../../src/compiler/facts.ts";
import type { LoweredFunction } from "../../src/compiler/frontend/lower.ts";
import {
	COMMONJS_WRAPPER,
	MODULE_BODY,
	MODULE_INSTANTIATE,
} from "../../src/compiler/graph.ts";
import {
	BINARY_OPERATORS,
	cellKinds,
	cellSlot,
	GlobalRead,
	GlobalWrite,
	isConstantPrivateName,
	isFilledCell,
	namesPrivateField,
	nameSites,
	Op,
	ResumeMode,
	Suspension,
} from "../../src/compiler/ir.ts";
import type { FamilyIr, LiteralProperty } from "../../src/compiler/ir.ts";
import type { LoweredDeclaration } from "../../src/compiler/lowered-declaration.ts";
import { RUNTIME } from "../../src/compiler/runtime-operations.ts";
import type { RuntimeName } from "../../src/compiler/runtime-operations.ts";
import { Type } from "../../src/compiler/value-types.ts";

/** The code of each function that a run made, as the function itself has other source text. */
export const codeOf = new WeakMap<object, FamilyIr>();

/** Says that a function has an operation which can't be run here. */
export class Unsupported extends Error {}

type Evaluated = LoweredFunction & { readonly ir: FamilyIr };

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
	[Op.ToString, inStrictCode("(value) => `${value}`")],
	[
		Op.CallMethod,
		inStrictCode("(callee, [self, ...values]) => Reflect.apply(callee, self, values)"),
	],
]);

const CALL_WITH_ONE = "(callee, self, value) => Reflect.apply(callee, self, [value])";
const deleteStrict = inStrictCode(DELETE_PROPERTY);
const deleteSloppy = inSloppyCode(DELETE_PROPERTY);

/** What a binding has before its value, and what an iterator that is done gives. */
const UNSET = Symbol("unset");

function valueIn(context: unknown, slot: unknown, name: unknown): unknown {
	const value = (context as Array<unknown>)[slot as number];
	return value === UNSET ? uninitialized(name) : value;
}

function uninitialized(name: unknown): never {
	if (typeof name !== "string")
		throw new Error("a use that nothing checks comes too early");
	throw new ReferenceError(`Cannot access '${name}' before initialization`);
}

const getIterator = inStrictCode(`(iterable) => {
	const iterator = iterable[Symbol.iterator]();
	if (Object(iterator) !== iterator)
		throw new TypeError("Result of the Symbol.iterator method is not an object");
	return { iterator, next: iterator.next };
}`);
const stepIterator = inStrictCode(`({ iterator, next }, done) => {
	const result = Reflect.apply(next, iterator, []);
	if (Object(result) !== result) throw new TypeError("Iterator result is not an object");
	return result.done ? done : result.value;
}`);
const closeIterator = inStrictCode(`({ iterator }) => {
	const close = iterator.return;
	if (close === undefined || close === null) return;
	const result = Reflect.apply(close, iterator, []);
	if (Object(result) !== result) throw new TypeError("Iterator result is not an object");
}`);
const iterateRest = (record: unknown): Array<unknown> => {
	const rest: Array<unknown> = [];
	for (;;) {
		const value = stepIterator(record, UNSET);
		if (value === UNSET) return rest;
		rest.push(value);
	}
};

const ITERATION: Partial<Record<RuntimeName, Evaluate>> = {
	getIterator,
	iteratorStep: (record) => stepIterator(record, UNSET),
	iteratorSkip: (record) => stepIterator(record, UNSET),
	iteratorRest: iterateRest,
	iteratorClose: closeIterator,
	iteratorCloseQuietly: (record) => {
		try {
			closeIterator(record);
		} catch {
			// The exception that ends the iteration is the one that goes on.
		}
	},
	iteratorInvoke: (record, mode, value, hasValue) => {
		const { iterator, next } = record as { iterator: Iterator<unknown>; next: Evaluate };
		const method =
			mode === ResumeMode.next
				? next
				: iterator[mode === ResumeMode.throw ? "throw" : "return"];
		if (mode !== ResumeMode.next && (method === undefined || method === null))
			return UNSET;
		return Reflect.apply(method as Evaluate, iterator, hasValue ? [value] : []);
	},
	iteratorResult: (result) => {
		if (Object(result) !== result)
			throw new TypeError("Iterator result is not an object");
		return result;
	},
	missingIteratorThrow: () => {
		throw new TypeError("The iterator does not provide a 'throw' method");
	},
	forInKeys: inStrictCode(`(object) => {
		const keys = [];
		for (const key in object) keys.push(key);
		return keys;
	}`),
	forInHas: inStrictCode("(object, _, key) => key in Object(object)"),
	requireDestructurable: inStrictCode("(value) => { const {} = value; }"),
	objectRest: inStrictCode(`(source, ...names) => {
		const rest = { ...source };
		for (const name of names) delete rest[name];
		return rest;
	}`),
	arrayAppend: inStrictCode("(array, ...values) => { array.push(...values); }"),
	arrayAppendHoles: inStrictCode("(array, count) => { array.length += count; }"),
	arraySpread: (array, iterable) => {
		(array as Array<unknown>).push(...iterateRest(getIterator(iterable)));
	},
	callSpread: inStrictCode(
		"(callee, self, values) => Reflect.apply(callee, self, values)",
	),
	callIterable: inStrictCode(
		"(callee, self, _, iterable, ...values) => Reflect.apply(callee, self, [...values, ...iterable])",
	),
	constructSpread: inStrictCode("(type, _, values) => new type(...values)"),
	constructIterable: inStrictCode(
		"(type, _, iterable, ...values) => new type(...values, ...iterable)",
	),
	objectSpread: inStrictCode(`(object, source) => {
		for (const [key, value] of Object.entries({ ...source }))
			Object.defineProperty(object, key, {
				value, writable: true, enumerable: true, configurable: true,
			});
	}`),
	templatePart: inStrictCode('(value) => typeof value === "number" ? value : `${value}`'),
	templateLength: () => 0,
	templateConcat: inStrictCode('(...parts) => parts.join("")'),
};

/** Defines a property like a class or literal does, and names a function that has none after it. */
const defineProperty = inStrictCode(`(object, key, part, value, enumerable, isNamed) => {
	if (typeof value === "function" && isNamed) {
		const name = typeof key === "symbol" ? "[" + key.description + "]" : String(key);
		Object.defineProperty(value, "name", {
			value: part === "value" ? name : part + " " + name,
			configurable: true,
		});
	}
	Object.defineProperty(object, key, {
		[part]: value,
		enumerable,
		configurable: true,
		...(part === "value" ? { writable: true } : {}),
	});
}`);
const construct = inStrictCode(
	"(parent, target, _, ...values) => Reflect.construct(parent, values, target)",
);

const CLASSES: Partial<Record<RuntimeName, Evaluate>> = {
	classHeritage: inStrictCode(
		"(parent) => parent === null ? null : (class extends parent {}, parent.prototype)",
	),
	classLink: inStrictCode(`(type, prototype, parent, heritage) => {
		if (parent !== null) Object.setPrototypeOf(type, parent);
		Object.setPrototypeOf(prototype, heritage);
	}`),
	defineMethod: (object, key, value) =>
		defineProperty(object, key, "value", value, false, true),
	defineGetter: (object, key, value) =>
		defineProperty(object, key, "get", value, false, true),
	defineSetter: (object, key, value) =>
		defineProperty(object, key, "set", value, false, true),
	defineField: (object, key, value) =>
		typeof key === "string" && isConstantPrivateName(key)
			? definePrivate(object, key, value)
			: defineProperty(object, key, "value", value, true),
	literalDefine: (object, key, value, kind) =>
		defineProperty(
			object,
			key,
			kind === 1 ? "get" : kind === 2 ? "set" : "value",
			value,
			true,
			kind !== 0,
		),
	literalProto: inStrictCode(`(object, value) => {
		if (value === null || Object(value) === value) Object.setPrototypeOf(object, value);
	}`),
	key: inStrictCode("(value) => Reflect.ownKeys({ [value]: 0 })[0]"),
	getPrototype: inStrictCode("(object) => Object.getPrototypeOf(object)"),
	superConstruct: construct,
	superConstructSpread: (parent, target, self, values) =>
		construct(parent, target, self, ...(values as Array<unknown>)),
	superConstructIterable: (parent, target, self, iterable, ...values) =>
		construct(parent, target, self, ...values, ...iterateRest(getIterator(iterable))),
	bindThis: (context, slot, value) => {
		const values = context as Array<unknown>;
		if (values[slot as number] !== UNSET)
			throw new ReferenceError("Super constructor may only be called once");
		values[slot as number] = value;
	},
	requireThis: (value) => {
		if (value !== UNSET) return value;
		throw new ReferenceError("Must call super constructor in derived class");
	},
	derivedReturn: (value, self) => {
		if (Object(value) === value) return value;
		if (value === undefined) return self;
		throw new TypeError("Derived constructors may only return object or undefined");
	},
	superGet: inStrictCode("(object, key, self) => Reflect.get(object, key, self)"),
	superSet: inStrictCode(`(object, key, self, value, isStrict) => {
		if (!Reflect.set(object, key, value, self) && isStrict)
			throw new TypeError("Cannot assign to read only property");
	}`),
	privateName: () => new WeakMap<object, unknown>(),
	definePrivate,
	hasPrivate: (object, name) => {
		if (Object(object) !== object) throw new TypeError("Cannot use 'in' operator");
		return privateValues(name).has(object as object);
	},
	requirePrivate: privateValue,
	loadPrivate: privateValue,
	storePrivate,
	refusePrivate: () => {
		throw new TypeError("A private method or accessor can't be used like this");
	},
};

const constantPrivateValues = new Map<string, WeakMap<object, unknown>>();

/** What each object has under a private name, which is a value or a constant. */
function privateValues(name: unknown): WeakMap<object, unknown> {
	if (typeof name !== "string") return name as WeakMap<object, unknown>;
	let values = constantPrivateValues.get(name);
	if (values === undefined)
		constantPrivateValues.set(name, (values = new WeakMap<object, unknown>()));
	return values;
}

function definePrivate(object: unknown, name: unknown, value: unknown): void {
	const values = privateValues(name);
	if (values.has(object as object))
		throw new TypeError("Cannot initialize a private member twice");
	values.set(object as object, value);
}

function privateValue(object: unknown, name: unknown): unknown {
	const values = privateValues(name);
	if (!values.has(object as object))
		throw new TypeError(
			"Cannot use a private member of an object whose class did not declare it",
		);
	return values.get(object as object);
}

function storePrivate(object: unknown, name: unknown, value: unknown): void {
	privateValue(object, name);
	privateValues(name).set(object as object, value);
}

const makeArguments = {
	sloppy: inSloppyCode("function () { return arguments; }"),
	strict: inStrictCode("function () { return arguments; }"),
};

const DYNAMIC_NAMES: Partial<Record<RuntimeName, Evaluate>> = {
	sloppyThis: inStrictCode(
		"(value) => value === undefined || value === null ? globalThis : Object(value)",
	),
	argumentsObject: (values, isSloppy, callee, ...contexts) => {
		const kind = isSloppy ? "sloppy" : "strict";
		const made = makeArguments[kind](...(values as Array<unknown>)) as object;
		if (isSloppy)
			Object.defineProperty(made, "callee", {
				value: callee,
				writable: true,
				configurable: true,
			});
		for (const [index, context] of contexts.entries()) {
			if (context === undefined || index >= (values as Array<unknown>).length) continue;
			const variable = context as Array<unknown>;
			Object.defineProperty(made, index, {
				enumerable: true,
				configurable: true,
				get: () => variable[0],
				set: (value) => {
					variable[0] = value;
				},
			});
		}
		return made;
	},
	withObject: inStrictCode(`(value) => {
		if (value !== undefined && value !== null) return Object(value);
		throw new TypeError("Cannot convert undefined or null to object");
	}`),
	withHasBinding: inStrictCode(
		"(object, name) => name in object && !object[Symbol.unscopables]?.[name]",
	),
	withGetBinding: inStrictCode(`(object, name, isStrict) => {
		if (name in object || !isStrict) return object[name];
		throw new ReferenceError(name + " is not defined");
	}`),
	withSetBinding: inStrictCode(`(object, name, value, isStrict) => {
		if (!(name in object) && isStrict) throw new ReferenceError(name + " is not defined");
		if (!Reflect.set(object, name, value, object) && isStrict)
			throw new TypeError("Cannot assign to read only property");
	}`),
	isEvalIntrinsic: inStrictCode("(value) => value === eval"),
	regexpLiteral: inStrictCode("(source, flags) => new RegExp(source, flags)"),
	regexpShared: inStrictCode("(source, flags) => new RegExp(source, flags)"),
};

interface Resource {
	readonly value: unknown;
	readonly dispose: Evaluate;
}

const disposeMethod = inStrictCode(`(value) => {
	if (value === null || value === undefined) return undefined;
	if (Object(value) !== value) throw new TypeError("A resource has to be an object");
	const dispose = value[Symbol.dispose];
	if (typeof dispose !== "function") throw new TypeError("A resource has no way to dispose of it");
	return dispose;
}`);

const DISPOSAL: Partial<Record<RuntimeName, Evaluate>> = {
	newDisposeCapability: () => [],
	addDisposableResource: (resources, value, isAsync) => {
		if (isAsync) throw new Unsupported("await using");
		const dispose = disposeMethod(value) as Evaluate | undefined;
		if (dispose !== undefined) (resources as Array<Resource>).push({ value, dispose });
	},
	disposeScope: (resources, hasError, error) => {
		let failure = hasError ? { error } : undefined;
		const before = failure;
		for (const { value, dispose } of (resources as Array<Resource>).toReversed())
			try {
				Reflect.apply(dispose, value, []);
			} catch (thrown) {
				failure = {
					error: failure === undefined ? thrown : suppressedError(thrown, failure.error),
				};
			}
		// What went wrong before goes on from the code that asks for this.
		if (failure !== undefined && failure !== before) throw failure.error;
	},
};
const suppressedError = inStrictCode(
	"(error, suppressed) => new SuppressedError(error, suppressed)",
);

/** The code that the direct `eval` of a written program has: a name, alone or in one operation. */
const EVALUATED = /^(typeof )?(\w+)(?: = (\d+))?$/;

/** Does what direct `eval` does with `text`, for a caller that describes its scopes like this. */
function evaluateInScope(
	text: string,
	{ environments, strict }: EvalScopeLayout,
	live: ReadonlyArray<unknown>,
	outside: (script: string) => unknown,
): unknown {
	const [, isTypeof, name, assigned] = EVALUATED.exec(text) ?? [];
	if (name === undefined) throw new Unsupported(`eval of ${text}`);
	for (const { bindings, object, variables } of environments) {
		for (const index of [object, variables]) {
			if (index === undefined) continue;
			const holder = live[index] as Record<string, unknown> | undefined;
			if (holder === undefined || !(name in holder)) continue;
			if (assigned !== undefined) return (holder[name] = Number(assigned));
			return isTypeof ? typeof holder[name] : holder[name];
		}
		const binding = bindings.find((each) => each.name === name);
		if (binding === undefined) continue;
		const { kind, location } = binding;
		if (location.kind === "value")
			return isTypeof ? typeof live[location.index] : live[location.index];
		if (location.kind !== "cell")
			throw new Unsupported(`eval of a name that is ${location.kind}`);
		const context = live[location.index] as Array<unknown>;
		const value = valueIn(context, location.slot, name);
		if (assigned === undefined) return isTypeof ? typeof value : value;
		if (kind === "mutable") return (context[location.slot] = Number(assigned));
		if (kind === "function-name" && !strict) return Number(assigned);
		throw new TypeError("Assignment to constant variable.");
	}
	return outside(text);
}

const RUNTIME_OPERATIONS: Partial<Record<RuntimeName, Evaluate>> = {
	...DISPOSAL,
	...ITERATION,
	...CLASSES,
	...DYNAMIC_NAMES,
	rawContext: (context, slot) => (context as Array<unknown>)[slot as number],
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

/** What the code of a function gives when it waits, and gets when it goes on. */
interface Suspended {
	readonly kind: number;
	readonly value: unknown;
}
interface Resumption {
	readonly mode: number;
	readonly value: unknown;
}
type Steps = Generator<Suspended, unknown, Resumption>;

/** What went wrong in code that ran after it waited, so with no caller to throw to. */
export const lateFailures: Array<unknown> = [];

interface Promises {
	make(): {
		readonly promise: object;
		readonly resolve: (value: unknown) => void;
		readonly reject: (error: unknown) => void;
	};
	wait(value: unknown, next: Evaluate, fail: Evaluate): void;
	asyncIterator(iterable: unknown): unknown;
}

/** The jobs of a promise are for the realm that made the functions in them. */
const PROMISES = `({
	make() {
		let settle;
		const promise = new Promise((resolve, reject) => { settle = { resolve, reject }; });
		return { promise, ...settle };
	},
	wait(value, next, fail) {
		Promise.resolve(value).then((value) => { next(value); }, (error) => { fail(error); });
	},
	asyncIterator(iterable) {
		const method = iterable[Symbol.asyncIterator];
		if (method !== undefined && method !== null) {
			const iterator = Reflect.apply(method, iterable, []);
			if (Object(iterator) !== iterator) throw new TypeError("not an iterator");
			return { iterator, next: iterator.next };
		}
		const iterator = iterable[Symbol.iterator]();
		if (Object(iterator) !== iterator) throw new TypeError("not an iterator");
		const { next } = iterator;
		const settled = (call, closes) => new Promise((resolve, reject) => {
			const result = call();
			if (Object(result) !== result) throw new TypeError("not a result");
			const { done, value } = result;
			const close = (error) => {
				if (!done && closes) try { iterator.return?.(); } catch {}
				reject(error);
			};
			let wrapped;
			try { wrapped = Promise.resolve(value); } catch (error) { return close(error); }
			wrapped.then((value) => { resolve({ value, done: !!done }); }, close);
		});
		const waiting = {
			next: (...values) => settled(() => Reflect.apply(next, iterator, values), true),
			return(...values) {
				const { return: close } = iterator;
				if (close === undefined || close === null)
					return Promise.resolve({ value: values[0], done: true });
				return settled(() => Reflect.apply(close, iterator, values), false);
			},
		};
		return { iterator: waiting, next: waiting.next };
	},
})`;

/** By the generator that a call gave: what goes on with its code. */
const generators = new WeakMap<object, (mode: number, value: unknown) => unknown>();
const resumeGenerator = (generator: object, mode: number, value: unknown) => {
	const goOn = generators.get(generator);
	if (goOn === undefined) throw new TypeError("not a generator");
	return goOn(mode, value);
};
const GENERATOR = {
	next(value: unknown) {
		return resumeGenerator(this, ResumeMode.next, value);
	},
	throw(error: unknown) {
		return resumeGenerator(this, ResumeMode.throw, error);
	},
	return(value: unknown) {
		return resumeGenerator(this, ResumeMode.return, value);
	},
	[Symbol.iterator]() {
		return this;
	},
};

/** The generator for code that has made its parameters and waits for the first `next`. */
function generatorFor(steps: Steps, prototype: unknown): object {
	let state: "start" | "waiting" | "running" | "done" = "start";
	const generator = Object.create(
		typeof prototype === "object" && prototype !== null ? prototype : GENERATOR,
	) as object;
	generators.set(generator, (mode, value) => {
		if (state === "running") throw new TypeError("Generator is already running");
		if (state === "start" && mode !== ResumeMode.next) state = "done";
		if (state === "done") {
			if (mode === ResumeMode.throw) throw value;
			return { value: mode === ResumeMode.return ? value : undefined, done: true };
		}
		state = "running";
		let next: IteratorResult<Suspended, unknown> | undefined;
		try {
			next = steps.next({ mode, value });
		} finally {
			state = next === undefined || next.done === true ? "done" : "waiting";
		}
		if (next.done === true) return { value: next.value, done: true };
		// What a `yield*` gets is passed on as it is.
		const { kind, value: given } = next.value;
		return kind === Suspension.delegate ? given : { value: given, done: false };
	});
	return generator;
}

/** How many operations `evaluated` runs before it takes a function for one that never ends. */
const STEPS = 100_000;

/**
 * Runs a function on `values`, as its SSA says and not its source. For the names from outside
 * it, `outside` evaluates a script where those are declared.
 */
export function evaluated(
	lowered: Evaluated,
	values: ReadonlyArray<unknown>,
	outside: (script: string) => unknown = runInThisContext,
): unknown {
	return new Evaluation(lowered, outside).make(lowered.ir, new Map())(...values);
}

/** What code can do to the variables of the module around it. */
interface ModuleState {
	/** By slot: the value of each cell that has one. */
	readonly cells: Map<number, unknown>;
	/** The one object of each function that the module declares. */
	readonly functions: Map<string, Evaluate>;
	readonly constant: (name: string) => unknown;
}

/**
 * Runs the code of a file whose `constants` have these values, where its other names are those of
 * scripts. Each read of a cell also has to fit what the read says of the cell, which is what
 * later passes go by. `wrapper` is what a CommonJS file gets, the first of which is its `this`.
 */
export function evaluateFile(
	declarations: ReadonlyArray<LoweredDeclaration>,
	constants: ReadonlyMap<string, ConstantExpression>,
	wrapper?: ReadonlyArray<unknown>,
): void {
	const families = new Map(declarations.flatMap((each) => [...each.families]));
	const constant = (name: string): unknown =>
		constantValue(constants.get(name)!, constant);
	const state = {
		cells: new Map<number, unknown>(),
		functions: new Map<string, Evaluate>(),
		constant,
	};
	const entries = wrapper ? [COMMONJS_WRAPPER] : [MODULE_INSTANTIATE, MODULE_BODY];
	for (const name of entries) {
		const ir = families.get(name)?.ir;
		if (ir === undefined) continue;
		const evaluation = new Evaluation({ ir, families }, runInThisContext, state);
		Reflect.apply(evaluation.make(ir, new Map()), wrapper?.[0], wrapper ?? []);
	}
}

/**
 * Declares what a script or an `eval` does on the global object, and tells it with `allow` which
 * functions in blocks do.
 */
function declareInScript(
	declared: ReadonlyArray<unknown>,
	allow: (name: string, value: unknown) => void,
): void {
	for (let at = 0; at < declared.length; at += 3) {
		const [kind, name, value] = declared.slice(at) as [number, string, unknown];
		if (kind === ScriptDeclaration.let || kind === ScriptDeclaration.const) continue;
		const isFunction = kind === ScriptDeclaration.function;
		if (isFunction || !Object.hasOwn(globalThis, name))
			Object.defineProperty(globalThis, name, {
				value: isFunction ? value : undefined,
				writable: true,
				enumerable: true,
				configurable: true,
			});
		if (kind === ScriptDeclaration.blockFunction) allow(name, value);
	}
}

function constantValue(
	expression: ConstantExpression,
	constant: (name: string) => unknown,
): unknown {
	const valueOf = (part: ConstantExpression) => constantValue(part, constant);
	switch (expression.kind) {
		case "literal": {
			const { value } = expression;
			if (value.kind === "undefined") return undefined;
			if (value.kind === "null") return null;
			return value.kind === "number" ? Number(value.value) : value.value;
		}
		case "read":
			if (expression.specifier !== null) throw new Unsupported("an imported constant");
			return constant(expression.name);
		case "unary":
			return inStrictCode(`(value) => ${expression.operator}value`)(
				valueOf(expression.argument),
			);
		case "binary":
			return inStrictCode(`(left, right) => left ${expression.operator} right`)(
				valueOf(expression.left),
				valueOf(expression.right),
			);
		case "conditional":
			return valueOf(expression.test)
				? valueOf(expression.then)
				: valueOf(expression.otherwise);
	}
}

/** Says that the records claim something of a value that isn't so when they run. */
export class BrokenClaim extends Error {}

function readCell(
	cells: ReadonlyMap<number, unknown>,
	cell: number,
	name: string,
): unknown {
	const slot = cellSlot(cell);
	const value = cells.get(slot);
	if (!cells.has(slot)) {
		if (isFilledCell(cell)) throw new BrokenClaim(`${name} has no value yet`);
		if (cell >= 0) uninitialized(name);
	}
	if ((typeOf(value) & cellKinds(cell)) === 0)
		throw new BrokenClaim(`${name} is a ${typeof value}`);
	return value;
}

function typeOf(value: unknown): number {
	if (value === null) return Type.null;
	const type = typeof value;
	return type === "function" ? Type.object : Type[type];
}

/** How a function was called: with what for `this` and `new.target`. */
interface Invoked {
	readonly callee: Evaluate;
	readonly self: unknown;
	readonly target: unknown;
}

/** A call that an async function gives its result for. */
interface Activation extends Invoked {
	result: ReturnType<Promises["make"]> | undefined;
}

const realms = new WeakMap<object, Promises>();

/** What makes promises in the realm where `outside` evaluates scripts. */
function promisesOf(outside: (script: string) => unknown): Promises {
	let promises = realms.get(outside);
	if (promises === undefined)
		realms.set(outside, (promises = outside(PROMISES) as Promises));
	return promises;
}

/** By the name of a binding: what a function took of it when it was made. */
type Captures = Map<string, unknown>;

class Evaluation {
	readonly #lowered: Evaluated;
	readonly #outside: (script: string) => unknown;

	readonly #module: ModuleState | undefined;

	constructor(
		lowered: Evaluated,
		outside: (script: string) => unknown,
		module?: ModuleState,
	) {
		this.#lowered = lowered;
		this.#outside = outside;
		this.#module = module;
	}

	get #promises(): Promises {
		return promisesOf(this.#outside);
	}

	/** The function that a declaration of the module makes, or a script outside of it. */
	#declared(family: string): Evaluate {
		if (this.#module === undefined) return this.#inScope(family);
		let made = this.#module.functions.get(family);
		if (made === undefined) {
			made = this.make(this.#lowered.families.get(family)!.ir, new Map());
			this.#module.functions.set(family, made);
		}
		return made;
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

	/** The function with the code `ir` that took `captures`. */
	make(ir: FamilyIr, captures: Captures): Evaluate {
		const run = (
			self: unknown,
			target: unknown,
			values: ReadonlyArray<unknown>,
		): unknown => this.run(ir, values, captures, { callee: made, self, target });
		// A method has the `this` of its call and can't be constructed, like all but the functions
		// and classes that a program can write with their keyword.
		const forms: Readonly<Record<"function" | "method", Evaluate>> = {
			function: function (this: unknown, ...values) {
				if (new.target === undefined) {
					if (ir.classConstructor === undefined) return run(this, undefined, values);
					throw new TypeError(
						`Class constructor ${ir.functionName} cannot be invoked without 'new'`,
					);
				}
				const isDerived = ir.classConstructor === "derived";
				const result = run(isDerived ? UNSET : this, new.target, values);
				return result === UNSET ? CLASSES.requireThis!(UNSET) : result;
			},
			method(this: unknown, ...values) {
				return run(this, undefined, values);
			},
		};
		const made = ir.constructible ? forms.function : forms.method;
		codeOf.set(made, ir);
		if (ir.generator)
			Object.defineProperty(made, "prototype", {
				value: Object.create(GENERATOR),
				writable: true,
			});
		Object.defineProperty(made, "name", { value: ir.functionName, configurable: true });
		return Object.defineProperty(made, "length", { value: ir.functionLength });
	}

	/** Calls a function that took `captures` when it was made. */
	run(
		ir: FamilyIr,
		values: ReadonlyArray<unknown>,
		captures: Captures,
		invoked: Invoked,
	): unknown {
		const activation: Activation = { ...invoked, result: undefined };
		const steps = this.#steps(ir, values, captures, activation);
		const first = steps.next();
		if (first.done === true) return first.value;
		if (ir.async && ir.generator) throw new Unsupported("an async generator");
		if (ir.generator)
			return generatorFor(steps, Reflect.get(invoked.callee, "prototype"));
		this.#wait(steps, first.value);
		return activation.result!.promise;
	}

	/** Goes on with the code of an async function when what it waits for is settled. */
	#wait(steps: Steps, { value: awaited }: Suspended): void {
		const goOn = (mode: number) => (value: unknown) => {
			try {
				const next = steps.next({ mode, value });
				if (next.done !== true) this.#wait(steps, next.value);
			} catch (error) {
				lateFailures.push(error);
			}
		};
		const fail = goOn(ResumeMode.throw);
		try {
			this.#promises.wait(awaited, goOn(ResumeMode.next), fail);
		} catch (error) {
			fail(error);
		}
	}

	/** The code of a function, which stops where it waits for something. */
	*#steps(
		ir: FamilyIr,
		values: ReadonlyArray<unknown>,
		captures: Captures,
		activation: Activation,
	): Steps {
		const { callee: called, self, target } = activation;
		const localFunction = (index: number) => {
			const callee = ir.callees[index]!;
			if (callee.kind !== "local") throw new Error(`${ir.name} calls a ${callee.kind}`);
			return this.#declared(callee.family);
		};
		const results = new Array<unknown>(ir.length);
		let pending: { readonly thrown: unknown } | undefined;
		let mode: number = ResumeMode.next;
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
					const { names } = this.#lowered.families.get(ir.name)!;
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
					case Op.This:
						return self;
					case Op.Invocation:
						return a === 0 ? target : called;
					case Op.ResumeMode:
						return mode;
					case Op.Rest:
						return values.slice(a);
					case Op.Array:
						return list();
					case Op.Object:
						return literal(ir.literals[a]!, list());
					case Op.IsEmpty:
						return results[a] === UNSET;
					case Op.Destructure:
						return destructured(results[a], b, c);
					case Op.Element:
						return (results[a] as Array<unknown>)[b];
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
						return this.make(
							this.#lowered.families.get(ir.closures[a]!)!.ir,
							results[b] as Captures,
						);
					case Op.Runtime: {
						const { name } = RUNTIME[a]!;
						if (name === "scriptDeclarations") {
							const [, ...declared] = list();
							const { cells } = this.#module!;
							return declareInScript(declared, (_, flag) => {
								cells.set(flag as number, true);
							});
						}
						if (name === "evalDeclarations") {
							const [allowed, ...declared] = list();
							return declareInScript(declared, (declaredName) => {
								Reflect.set(allowed as object, declaredName, true);
							});
						}
						if (name === "directEval") {
							const [text, isSpread, layout, live] = list();
							if (isSpread) throw new Unsupported("a spread in an eval");
							if (typeof text !== "string") return text;
							return evaluateInScope(
								text,
								JSON.parse(layout as string) as EvalScopeLayout,
								live as ReadonlyArray<unknown>,
								this.#outside,
							);
						}
						if (name === "asyncStart") {
							activation.result = this.#promises.make();
							return activation.result.promise;
						}
						if (name === "asyncResolve") return activation.result!.resolve(list()[1]);
						if (name === "asyncReject") return activation.result!.reject(list()[1]);
						if (name === "getAsyncIterator")
							return this.#promises.asyncIterator(list()[0]);
						const operation = RUNTIME_OPERATIONS[name];
						if (operation) return operation(...list());
						const global = GLOBAL_OPERATIONS[name];
						if (global === undefined) throw new Unsupported(name);
						return this.#outside(global(String(list()[0])));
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
					case Op.ModuleRead: {
						const name = ir.names[b]!;
						if (this.#module === undefined) return this.#outside(name);
						return readCell(this.#module.cells, c, name);
					}
					case Op.ModuleInitialize: {
						const [slot, value] = list();
						return this.#module!.cells.set(storedSlot(slot), value);
					}
					case Op.ModuleAssign: {
						const [slot, name, value] = list();
						if (this.#module === undefined)
							return this.#assign(name as string, value, true);
						const { cells } = this.#module;
						const at = storedSlot(slot);
						if ((slot as number) >= 0 && !cells.has(at)) uninitialized(name);
						return cells.set(at, value);
					}
					case Op.ConstantRead: {
						const { name } = ir.constantRefs[a]!;
						return this.#module === undefined
							? this.#outside(name)
							: this.#module.constant(name);
					}
					case Op.FunctionValue:
						return localFunction(a);
					case Op.Call:
						return localFunction(a)(...list());
					case Op.BuiltinCall: {
						const { owner, name } = BUILTINS[a]!;
						return this.#inScope(`${owner}.${name}`)(...list());
					}
					case Op.GuessNumber:
					case Op.GuessString:
						return results[a];
					case Op.ToNumber:
						// Unlike the operator, a call of `Number` converts a BigInt.
						return b === 1 ? Number(results[a]) : OPERATORS.get(op)!(results[a]);
					case Op.GetNamed:
					case Op.SetNamed:
						if (namesPrivateField(ir, index))
							return op === Op.GetNamed
								? privateValue(results[a], ir.names[b])
								: storePrivate(results[a], ir.names[b], results[c]);
						return OPERATORS.get(op)!(results[a], ir.names[b], results[c]);
					case Op.SetNamedSloppy:
						return OPERATORS.get(op)!(results[a], ir.names[b], results[c]);
					case Op.CallValue:
					case Op.CallMethod:
						return OPERATORS.get(op)!(results[a], list());
					default: {
						const operator = OPERATORS.get(op);
						if (operator === undefined) throw new Unsupported(`operation ${op}`);
						return operator(results[a], results[b], results[c]);
					}
				}
			};
			switch (op) {
				case Op.Return:
					return results[a];
				case Op.Throw:
					throw results[a];
				case Op.Check:
					index = ir.blockStart[pending === undefined ? b : c]!;
					continue;
				case Op.Exception:
					results[index++] = pending!.thrown;
					pending = undefined;
					continue;
				case Op.Branch:
					index = ir.blockStart[results[a] ? b : c]!;
					continue;
				case Op.Await: {
					const resumed: Resumption = yield { kind: b, value: results[a] };
					({ mode } = resumed);
					const isThrown = b === Suspension.await && mode === ResumeMode.throw;
					if (isThrown && !isProtected(ir, index)) throw resumed.value;
					if (isThrown) pending = { thrown: resumed.value };
					results[index++] = resumed.value;
					continue;
				}
				case Op.Jump: {
					// The block starts with a phi for each value, all of which get theirs at once.
					const passed = list();
					index = ir.blockStart[a]!;
					for (const value of passed) results[index++] = value;
					continue;
				}
			}
			try {
				results[index] = result();
			} catch (thrown) {
				const isOurs = thrown instanceof BrokenClaim || thrown instanceof Unsupported;
				if (isOurs || !isProtected(ir, index)) throw thrown;
				pending = { thrown };
			}
			index++;
		}
		throw new Error(`${ir.name} doesn't return in ${STEPS} steps`);
	}
}

/** The slot that a store names, whose sign says whether a `var` or a function has it. */
function storedSlot(slot: unknown): number {
	return (slot as number) < 0 ? ~(slot as number) : (slot as number);
}

/** Whether the block of the operation at `index` goes on to a handler when that throws. */
function isProtected(ir: FamilyIr, index: number): boolean {
	let end = index;
	while (!TERMINATORS.has(ir.op[end]!)) end++;
	return ir.op[end] === Op.Check;
}

const TERMINATORS: ReadonlySet<number> = new Set([
	Op.Return,
	Op.Throw,
	Op.Branch,
	Op.Jump,
	Op.Check,
]);

function literal(
	properties: ReadonlyArray<LiteralProperty>,
	values: ReadonlyArray<unknown>,
): object {
	const made = {};
	for (const [index, { kind, name }] of properties.entries()) {
		const value = values[index];
		if (kind === "prototype") CLASSES.literalProto!(made, value);
		else
			defineProperty(
				made,
				name,
				kind === "getter" ? "get" : kind === "setter" ? "set" : "value",
				value,
				true,
				kind !== "data",
			);
	}
	return made;
}

/** The elements that an array pattern takes, where `holes` has a bit per one that it skips. */
function destructured(iterable: unknown, holes: number, count: number): Array<unknown> {
	const record = getIterator(iterable);
	const elements: Array<unknown> = [];
	for (let index = 0; index < count; index++) {
		const value = stepIterator(record, UNSET);
		if (value === UNSET) return elements;
		elements.push(((holes >>> index) & 1) === 1 ? undefined : value);
	}
	closeIterator(record);
	return elements;
}

/** The value of the function that the operation at `index` calls, if it calls one. */
function calledValue(ir: FamilyIr, index: number): number | undefined {
	if (!nameSites(ir, index).some(({ kind }) => kind === PositionName.called))
		return undefined;
	return ir.op[index] === Op.Runtime ? ir.operands[ir.b[index]!] : ir.a[index];
}

import { MODULE_IMAGE_HEADER, MODULE_IMAGE_REFERENCE } from "./abi.ts";
import { BUILTINS, recordFields } from "./builtins.ts";
import { literalNames } from "./fields.ts";
import type { ConstantValue } from "./folding.ts";
import { CommonJSParameter } from "./graph.ts";
import { evaluatePrimitive, isPrimitive, literal } from "./initializers/primitive.ts";
import { UNRESOLVED, walkInitialization } from "./initializers/walk.ts";
import { FamilyFlag, hasFamilyFlag, isArrayIndex, isConstant, Op } from "./ir.ts";
import type { CalleeRef, FamilyIr, UseIndex } from "./ir.ts";
import { LOCKED_FUNCTIONS } from "./locked-members.generated.ts";
import {
	guardDescriptorCaptures,
	MODULE_DATA_ACCESSOR,
	MODULE_DATA_EXISTING,
	MODULE_DATA_ASSIGNMENT,
	moduleDataPrimitive,
	moduleDataProperty,
	ModuleData,
} from "./module-data.ts";
import { runtime } from "./runtime-operations.ts";

const DEFINE_PROPERTY = runtime("definePropertyFields");
const DESCRIPTOR = BUILTINS.find(
	({ record }) => record?.operation === "definePropertyFields",
)!.record!;
const WRITABLE = 1;
const ENUMERABLE = 2;
const CONFIGURABLE = 4;
const DATA_FLAGS = WRITABLE | ENUMERABLE | CONFIGURABLE;
const FOR_IN_KEYS = runtime("forInKeys");
const FOR_IN_HAS = runtime("forInHas");
const GET_ITERATOR = runtime("getIterator");
const ITERATOR_STEP = runtime("iteratorStep");
const ITERATED_CALL = runtime("iteratedCall");
const CONSTRUCT = runtime("construct");
const CONSTRUCT_COLLECTION = runtime("constructModuleCollection");
const ARRAY_APPEND = runtime("arrayAppend");
const CHAR_CODE_AT = runtime("stringCharCodeAtCall");
const NEW_CONTEXT = runtime("newContext");
const INITIALIZE_CONTEXT = runtime("initializeContext");
const ASSIGN_CONTEXT = runtime("assignContext");
const READ_CONTEXT = runtime("readContext");
const TO_NUMERIC = runtime("toNumeric");
const NUMERIC_UPDATE = runtime("numericUpdate");
const UNINITIALIZED = Symbol();
const OBJECT_PROTOTYPE = new Set([
	"__proto__",
	...LOCKED_FUNCTIONS.get("Object.prototype")!.split(" "),
]);

export type InitializerValue = ConstantValue | GraphNode;
type Value = InitializerValue;
type SlotValue = Value | typeof UNINITIALIZED;

interface Environment {
	readonly kind: "environment";
	readonly names: ReadonlyArray<string>;
	readonly values: Array<Value>;
}

interface Accessor {
	readonly get: Value;
	readonly set: Value;
}

interface BorrowedCaptures {
	readonly kind: "borrowedCaptures";
	readonly source: number;
}

interface DenseArray {
	readonly kind: "array";
	readonly values: Array<Value>;
}

interface Collection {
	readonly kind: "collection";
	readonly map: boolean;
	readonly entries: Map<Value, Value>;
}

type GraphNode =
	| { readonly kind: "input"; readonly source: number; readonly callable?: true }
	| { readonly kind: "inputProperty"; readonly source: number; readonly property: string }
	| DenseArray
	| Collection
	| {
			readonly kind: "builtin";
			readonly name: string;
	  }
	| { readonly kind: "iterator"; source: DenseArray | undefined; index: number }
	| {
			readonly kind: "object";
			readonly nullPrototype?: true;
			readonly fields: Map<string, Value>;
			flags?: Map<string, number>;
			accessors?: Map<string, Accessor>;
			readonly existingKeys?: ReadonlySet<string>;
	  }
	| Environment
	| BorrowedCaptures
	| { readonly kind: "context"; readonly values: Array<SlotValue> }
	| {
			readonly kind: "closure";
			readonly symbol: string;
			readonly captures: Environment | BorrowedCaptures | undefined;
	  };

const OBJECT_BUILTIN: GraphNode = { kind: "builtin", name: "Object" };
const KEYS_BUILTIN: GraphNode = { kind: "builtin", name: "Object.keys" };
const CREATE_BUILTIN: GraphNode = { kind: "builtin", name: "Object.create" };
const DEFINE_PROPERTY_BUILTIN: GraphNode = {
	kind: "builtin",
	name: "Object.defineProperty",
};
const FOR_EACH_BUILTIN: GraphNode = { kind: "builtin", name: "Array.prototype.forEach" };
const MAP_BUILTIN: GraphNode = { kind: "builtin", name: "Map" };
const SET_BUILTIN: GraphNode = { kind: "builtin", name: "Set" };
const GLOBAL_BUILTINS = new Map<string, GraphNode>([
	["Object", OBJECT_BUILTIN],
	["Map", MAP_BUILTIN],
	["Set", SET_BUILTIN],
]);
const MAP_MEMBERS = new Map<string, GraphNode>(
	["set", "get", "has", "delete", "clear"].map((name) => [
		name,
		{ kind: "builtin", name: `Map.${name}` },
	]),
);
const SET_MEMBERS = new Map<string, GraphNode>(
	["add", "has", "delete", "clear"].map((name) => [
		name,
		{ kind: "builtin", name: `Set.${name}` },
	]),
);
const ARRAY_PUSH: GraphNode = { kind: "builtin", name: "push" };
const STRING_MEMBERS = new Map<string, Extract<GraphNode, { kind: "builtin" }>>(
	[
		"charCodeAt",
		"endsWith",
		"indexOf",
		"lastIndexOf",
		"slice",
		"split",
		"startsWith",
		"toLowerCase",
		"toUpperCase",
	].map((name) => [name, { kind: "builtin", name }]),
);

export interface PreparedGraph {
	readonly data: string;
	readonly references: ReadonlyArray<string>;
	readonly kind?: "exports" | "value" | "exportRegions";
}

export function moduleImageHeader(image: PreparedGraph | undefined): number {
	if (image === undefined || (image.references.length === 0 && image.kind === undefined))
		return 0;
	return MODULE_IMAGE_HEADER + image.references.length * MODULE_IMAGE_REFERENCE;
}

interface PreparedRoot extends PreparedGraph {
	readonly publication: number;
}

const MAX_OPERATIONS = 512;
const MAX_DEPTH = 24;
const MAX_CALL_DEPTH = 8;

/** Finds local bodies that the initializer can call before publishing its graph. */
export function initializerCallbacks(ir: FamilyIr): ReadonlyArray<string> | undefined {
	if (!ir.fixedBuiltins || !hasFamilyFlag(ir, FamilyFlag.closures)) return undefined;
	const callbacks = new Set<string>();
	if (ir.length > MAX_OPERATIONS) {
		for (let index = 0; index < ir.length; index++) {
			if (ir.op[index] !== Op.CallValue || ir.c[index] !== 2) continue;
			const callee = ir.a[index]!;
			const source = ir.operands[ir.b[index]! + 1]!;
			if (ir.op[callee] === Op.Closure && isWideInitializerObject(ir, source))
				callbacks.add(ir.closures[ir.a[callee]!]!);
		}
		return callbacks.size === 0 ? undefined : [...callbacks];
	}
	for (let index = 0; index < ir.length; index++) {
		const op = ir.op[index];
		let callback: number;
		if (op === Op.CallValue) callback = ir.a[index]!;
		else if (op === Op.Call) {
			const callee = ir.callees[ir.a[index]!]!;
			if (callee.kind === "local") callbacks.add(callee.family);
			continue;
		} else if (op === Op.CallMethod && ir.c[index]! >= 2) {
			const method = ir.a[index]!;
			if (ir.op[method] !== Op.GetNamed || ir.names[ir.b[method]!] !== "forEach")
				continue;
			callback = ir.operands[ir.b[index]! + 1]!;
		} else continue;
		if (ir.op[callback] === Op.Closure) callbacks.add(ir.closures[ir.a[callback]!]!);
	}
	return callbacks.size === 0 ? undefined : [...callbacks];
}

function isNode(value: unknown): value is GraphNode {
	return value !== null && typeof value === "object";
}

function isEnvironment(value: Value): boolean {
	return (
		isNode(value) &&
		(value.kind === "environment" ||
			value.kind === "context" ||
			value.kind === "iterator" ||
			value.kind === "borrowedCaptures")
	);
}

function prepareRoot(
	root: Value,
	publication: number,
	kind?: PreparedGraph["kind"],
	inputs = new Map<number, number>(),
	shared?: ReadonlySet<InitializerValue>,
	guards: ReadonlyArray<readonly [number, number]> = [],
): PreparedRoot | undefined {
	if (!isNode(root) || isEnvironment(root)) return undefined;
	let data = new ModuleData();
	const earlyClosures = new Set<GraphNode>();
	const references = new Map<string, number>();
	const active = new Set<GraphNode>();
	const saved = new Map<GraphNode, number>();
	function inputSlot(source: number): number | undefined {
		let slot = inputs.get(source);
		if (slot === undefined && inputs.size < 256) {
			slot = inputs.size;
			inputs.set(source, slot);
		}
		return slot;
	}
	function emitSlot(value: SlotValue, depth: number): boolean {
		if (value === UNINITIALIZED) {
			data.uninitializedSlot();
			return true;
		}
		if (isNode(value) && value.kind === "context") data.contextSlot();
		return emit(value, depth);
	}
	function emit(value: Value, depth: number): boolean {
		if (!isNode(value)) {
			return data.primitive(value);
		}
		if (value.kind === "iterator" || value.kind === "builtin") return false;
		if (
			value.kind === "input" ||
			value.kind === "borrowedCaptures" ||
			value.kind === "inputProperty"
		) {
			if (kind !== "value" && kind !== "exportRegions") return false;
			const slot = inputSlot(value.source);
			if (slot === undefined) return false;
			if (value.kind === "inputProperty") data.inputProperty(slot, value.property);
			else data.input(slot, value.kind === "borrowedCaptures");
			return true;
		}
		if (depth > MAX_DEPTH) return false;
		const previous = saved.get(value);
		if (previous !== undefined) {
			// Environment cells and the original exports object exist before their fields are decoded.
			if (active.has(value) && value.kind === "closure") earlyClosures.add(value);
			if (
				active.has(value) &&
				value.kind !== "closure" &&
				value.kind !== "environment" &&
				value.kind !== "context" &&
				!(value === root && (kind === "exports" || kind === "exportRegions"))
			)
				return false;
			data.reference(previous);
			return true;
		}
		active.add(value);
		if (shared === undefined || shared.has(value)) saved.set(value, data.save());
		let ok: boolean;
		if (value.kind === "closure") {
			let reference = references.get(value.symbol);
			if (reference === undefined) {
				reference = references.size;
				references.set(value.symbol, reference);
			}
			data.closure(reference, earlyClosures.has(value));
			ok = emit(value.captures, depth + 1);
		} else if (value.kind === "object") {
			if (value.nullPrototype) data.nullPrototype();
			const fields = [...value.fields.keys()];
			const property = (index: number) => {
				const key = fields[index]!;
				const accessor = value.accessors?.get(key);
				return accessor === undefined
					? emit(value.fields.get(key), depth + 1)
					: emit(accessor.get, depth + 1) && emit(accessor.set, depth + 1);
			};
			ok =
				fields.every(moduleDataProperty) &&
				(value.flags === undefined
					? data.object(fields, property)
					: data.describedObject(
							fields,
							(key) =>
								(value.flags?.get(key) ?? DATA_FLAGS) |
								(value.existingKeys?.has(key) ? MODULE_DATA_EXISTING : 0),
							property,
							value === root && kind === "exportRegions",
						));
		} else if (value.kind === "collection") {
			data.collection(value.map, value.entries.size);
			ok = true;
			for (const [key, element] of value.entries) {
				if (value.map) data.array(2);
				if (!emit(key, depth + 1) || (value.map && !emit(element, depth + 1))) {
					ok = false;
					break;
				}
			}
		} else if (value.kind === "array") {
			data.array(value.values.length);
			ok = value.values.every((entry) => emit(entry, depth + 1));
		} else {
			data.environment(value.values.length);
			ok = value.values.every((entry) => emitSlot(entry, depth + 1));
		}
		active.delete(value);
		return ok;
	}
	if (!emit(root, 0)) return undefined;
	if (earlyClosures.size > 0) {
		data = new ModuleData();
		references.clear();
		saved.clear();
		if (!emit(root, 0)) return undefined;
	}
	let encoded = data.finish(Infinity)!;
	if (guards.length > 0) {
		const captured: Array<readonly [number, number]> = [];
		for (const [source, capture] of guards) {
			const slot = inputSlot(source);
			if (slot === undefined) return undefined;
			captured.push([slot, capture]);
		}
		encoded = guardDescriptorCaptures(captured) + encoded;
	}
	return {
		data: encoded,
		references: [...references.keys()],
		publication,
		...(kind === undefined ? {} : { kind }),
	};
}

/** Encodes the closed allocations of a literal whose other operands remain runtime inputs. */
export function encodeInitializerLiteral(
	value: InitializerValue,
	shared: ReadonlySet<InitializerValue>,
): { readonly data: string; readonly inputs: ReadonlyArray<number> } | undefined {
	const inputs = new Map<number, number>();
	const prepared = prepareRoot(value, -1, "value", inputs, shared);
	return prepared === undefined
		? undefined
		: { data: prepared.data, inputs: [...inputs.keys()] };
}

/** The ordinary allocations have the same a priori fields in every installation. */
export function initializerFields(
	ir: FamilyIr,
	index: number,
): ReadonlyArray<string> | undefined {
	if (ir.op[index] === Op.Array) return [];
	const names = literalNames(ir, index);
	return names !== undefined &&
		new Set(names).size === names.length &&
		names.every(moduleDataProperty)
		? names
		: undefined;
}

export function initializerAllocation(
	array: boolean,
	names: ReadonlyArray<string>,
	values: Array<InitializerValue>,
): InitializerValue {
	return array
		? { kind: "array", values }
		: { kind: "object", fields: new Map(names.map((name, at) => [name, values[at]])) };
}

interface Evaluation {
	readonly symbol: (callee: CalleeRef) => string | undefined;
	readonly closureSymbol: (family: string) => string;
	readonly body: (symbol: string) => FamilyIr | undefined;
	readonly charge: (units: number) => boolean;
	readonly fixedBuiltins: boolean;
	readonly captureOwner?: (vector: number) => number | undefined;
}

const UNAVAILABLE = Symbol();
const CJS_MODULE = Symbol();
const ITERATOR_DONE = Symbol();
type FrameValue = Value | typeof UNAVAILABLE | typeof CJS_MODULE | typeof ITERATOR_DONE;

function visible(value: FrameValue | typeof UNRESOLVED): value is Value {
	return (
		value !== UNRESOLVED &&
		value !== UNAVAILABLE &&
		value !== CJS_MODULE &&
		value !== ITERATOR_DONE
	);
}

function objectKey(value: FrameValue | typeof UNRESOLVED): string | undefined {
	return isPrimitive(value) ? String(value) : undefined;
}

function readsOwn(
	value: Value,
	name: string,
	fixedBuiltins: boolean,
): Value | typeof UNRESOLVED {
	if (value === OBJECT_BUILTIN && fixedBuiltins) {
		if (name === "keys") return KEYS_BUILTIN;
		if (name === "create") return CREATE_BUILTIN;
		if (name === "defineProperty") return DEFINE_PROPERTY_BUILTIN;
	}
	if (isNode(value) && fixedBuiltins) {
		if (value.kind === "array" && name === "forEach") return FOR_EACH_BUILTIN;
		if (value.kind === "array" && name === "push") return ARRAY_PUSH;
		if (value.kind === "collection") {
			if (name === "size") return value.entries.size;
			return (value.map ? MAP_MEMBERS : SET_MEMBERS).get(name) ?? UNRESOLVED;
		}
	}
	if (typeof value === "string" && fixedBuiltins) {
		const method = STRING_MEMBERS.get(name);
		if (method !== undefined) return method;
	}
	if (typeof value === "string" || (isNode(value) && value.kind === "array")) {
		const entries = typeof value === "string" ? value : value.values;
		if (name === "length") return entries.length;
		if (isArrayIndex(name) && Number(name) < entries.length) return entries[Number(name)];
	}
	if (!isNode(value) || value.kind !== "object") return UNRESOLVED;
	if (value.accessors?.has(name)) return UNRESOLVED;
	if (value.fields.has(name)) return value.fields.get(name);
	if (value.existingKeys !== undefined) return UNRESOLVED;
	return value.nullPrototype || (fixedBuiltins && !OBJECT_PROTOTYPE.has(name))
		? undefined
		: UNRESOLVED;
}

function writesOwn(
	target: Value,
	name: string,
	value: Value,
	fixedBuiltins: boolean,
): boolean {
	if (isEnvironment(value)) return false;
	if (isNode(target) && target.kind === "object") {
		if (((target.flags?.get(name) ?? DATA_FLAGS) & WRITABLE) === 0) return false;
		if (!target.fields.has(name)) {
			if (!target.nullPrototype && (!fixedBuiltins || OBJECT_PROTOTYPE.has(name)))
				return false;
			target.flags?.set(name, DATA_FLAGS | MODULE_DATA_ASSIGNMENT);
		}
		target.fields.set(name, value);
		return true;
	}
	if (isNode(target) && target.kind === "array" && isArrayIndex(name)) {
		const index = Number(name);
		if (
			index < target.values.length ||
			(index === target.values.length && fixedBuiltins)
		) {
			target.values[index] = value;
			return true;
		}
	}
	return false;
}

interface Publication {
	index: number;
	root: Value;
}

function evaluate(
	ir: FamilyIr,
	args: ReadonlyArray<FrameValue>,
	captures: Environment | undefined,
	receiver: FrameValue,
	ev: Evaluation,
	depth: number,
	publication?: Publication,
): FrameValue | typeof UNRESOLVED {
	if (depth > MAX_CALL_DEPTH || !ev.charge(ir.length)) return UNRESOLVED;
	const values = new Array<FrameValue | typeof UNRESOLVED>(ir.length).fill(UNRESOLVED);
	return walkInitialization(
		ir,
		{
			values,
			charge: ev.charge,
			branch: (value) => (visible(value) ? Boolean(value) : UNRESOLVED),
		},
		initializationStep(
			ir,
			(index) => values[index]!,
			args,
			captures,
			receiver,
			ev,
			depth,
			publication,
		),
	);
}

type ReadValue = (index: number) => FrameValue | typeof UNRESOLVED;

function initializationStep(
	ir: FamilyIr,
	read: ReadValue,
	args: ReadonlyArray<FrameValue>,
	captures: Environment | undefined,
	receiver: FrameValue,
	ev: Evaluation,
	depth: number,
	publication?: Publication,
): (index: number) => FrameValue | typeof UNRESOLVED {
	const run = (
		symbol: string,
		parameters: ReadonlyArray<Value>,
		target = receiver,
		env?: Environment,
	) => {
		const body = ev.body(symbol);
		// Copy bodies do not carry the family names in the caller's closure namespace.
		return body === undefined || hasFamilyFlag(body, FamilyFlag.closures)
			? UNRESOLVED
			: evaluate(body, parameters, env, target, ev, depth + 1);
	};
	function parameters(b: number, c: number): Array<Value> | undefined {
		if (!ev.charge(c)) return undefined;
		const entries: Array<Value> = [];
		for (let at = b; at < b + c; at++) {
			const value = read(ir.operands[at]!);
			if (!visible(value) || isEnvironment(value)) return undefined;
			entries.push(value);
		}
		return entries;
	}
	return (index: number): FrameValue | typeof UNRESOLVED => {
		const op = ir.op[index]!;
		const a = ir.a[index]!;
		const b = ir.b[index]!;
		const c = ir.c[index]!;
		const constant = literal(ir, index);
		if (constant !== UNRESOLVED) return constant;
		const left = read(a);
		const right = read(b);
		if (publication !== undefined && publication.index !== -1 && op !== Op.Return)
			return UNRESOLVED;
		switch (op) {
			case Op.Param:
				return args[a];
			case Op.This:
				return receiver;
			case Op.Global:
				return ev.fixedBuiltins
					? (GLOBAL_BUILTINS.get(ir.names[a]!) ?? UNRESOLVED)
					: UNRESOLVED;
			case Op.Return:
				return c === 0 && visible(left) && !isEnvironment(left) ? left : UNRESOLVED;
			case Op.Array:
			case Op.Object: {
				const entries = parameters(b, c);
				if (entries === undefined) return UNRESOLVED;
				const names = initializerFields(ir, index);
				return names === undefined
					? UNRESOLVED
					: initializerAllocation(op === Op.Array, names, entries);
			}
			case Op.GetNamed:
			case Op.GetElement: {
				const name = op === Op.GetNamed ? ir.names[b]! : objectKey(right);
				return visible(left) && name !== undefined
					? readsOwn(left, name, ev.fixedBuiltins)
					: UNRESOLVED;
			}
			case Op.SetNamed:
			case Op.SetNamedSloppy:
			case Op.SetElement:
			case Op.SetElementSloppy: {
				const named = op === Op.SetNamed || op === Op.SetNamedSloppy;
				const name = named ? ir.names[b]! : objectKey(right);
				const stored = read(c);
				if (
					name === undefined ||
					!visible(stored) ||
					isEnvironment(stored) ||
					!ev.charge(Math.ceil(name.length / 16))
				)
					return UNRESOLVED;
				if (
					left === CJS_MODULE &&
					name === "exports" &&
					publication !== undefined &&
					named
				) {
					publication.index = index;
					publication.root = stored;
					return stored;
				}
				return visible(left) && writesOwn(left, name, stored, ev.fixedBuiltins)
					? stored
					: UNRESOLVED;
			}
			case Op.IsEmpty:
				if (left === ITERATOR_DONE) return true;
				return visible(left) && (!isNode(left) || left.kind !== "input")
					? false
					: UNRESOLVED;
			case Op.PropertyKey:
				return visible(left) &&
					left !== null &&
					left !== undefined &&
					(!isNode(left) || left.kind !== "input") &&
					isPrimitive(right)
					? String(right)
					: UNRESOLVED;
			case Op.StrictEq:
			case Op.StrictNe:
				return visible(left) &&
					visible(right) &&
					!isEnvironment(left) &&
					!isEnvironment(right) &&
					(!isNode(left) || left.kind !== "input") &&
					(!isNode(right) || right.kind !== "input")
					? op === Op.StrictEq
						? left === right
						: left !== right
					: UNRESOLVED;
			case Op.Captures: {
				const names = ir.vectors[a]!;
				if (!ev.charge(names.length)) return UNRESOLVED;
				return {
					kind: "environment",
					names,
					values: new Array<Value>(names.length).fill(undefined),
				};
			}
			case Op.Runtime:
				return evaluateRuntime(ir, a, b, c, read, ev);
			case Op.CaptureStore: {
				const vector = read(c);
				if (!isNode(vector) || vector.kind !== "environment" || !visible(right))
					return UNRESOLVED;
				if (isNode(right) && right.kind === "environment") return UNRESOLVED;
				const slot = vector.names.indexOf(ir.bindings[a]!);
				if (slot >= 0) vector.values[slot] = right;
				return undefined;
			}
			case Op.CaptureRead:
				return captures !== undefined && b < captures.values.length
					? captures.values[b]
					: UNRESOLVED;
			case Op.Closure: {
				const symbol = ev.closureSymbol(ir.closures[a]!);
				if (isNode(right) && right.kind === "environment")
					return {
						kind: "closure",
						symbol,
						captures: right.names.length === 0 ? undefined : right,
					};
				const owner = ev.captureOwner?.(b);
				return owner === undefined
					? UNRESOLVED
					: {
							kind: "closure",
							symbol,
							captures: { kind: "borrowedCaptures", source: owner },
						};
			}
			case Op.Call: {
				const callee = ir.callees[a]!;
				if (
					callee.kind === "symbol" &&
					(callee.entry !== undefined ||
						callee.fields !== undefined ||
						callee.direct !== undefined)
				)
					return UNRESOLVED;
				const symbol = ev.symbol(callee);
				const given = symbol === undefined ? undefined : parameters(b, c);
				return symbol !== undefined && given !== undefined
					? run(symbol, given, UNAVAILABLE)
					: UNRESOLVED;
			}
			case Op.CallValue:
			case Op.CallMethod:
			case Op.GuardedCallValue:
			case Op.GuardedCallMethod: {
				const guarded = op === Op.GuardedCallValue || op === Op.GuardedCallMethod;
				const method = op === Op.CallMethod || op === Op.GuardedCallMethod;
				const loaded = guarded ? read(ir.operands[b]!) : left;
				const given = parameters(b + Number(guarded), c - Number(guarded));
				if (given === undefined) return UNRESOLVED;
				const target = method ? given.shift() : UNAVAILABLE;
				if (guarded) {
					const callee = ir.callees[a]!;
					if (
						callee.kind !== "symbol" ||
						callee.constructs ||
						callee.entry ||
						callee.fields ||
						callee.direct
					)
						return UNRESOLVED;
					if (callee.environment) {
						if (!isNode(loaded) || loaded.kind !== "environment") return UNRESOLVED;
						return run(
							callee.symbol,
							given,
							isNode(target) ? target : UNAVAILABLE,
							loaded,
						);
					}
				}
				if (!isNode(loaded) || (loaded.kind !== "closure" && loaded.kind !== "builtin"))
					return UNRESOLVED;
				if (loaded === KEYS_BUILTIN) return enumerableKeys(given[0], ev.charge);
				if (loaded === CREATE_BUILTIN)
					return given[0] === null && given[1] === undefined
						? { kind: "object", nullPrototype: true, fields: new Map() }
						: UNRESOLVED;
				if (loaded === DEFINE_PROPERTY_BUILTIN) {
					const [object, key, recipe] = given;
					if (
						!isNode(recipe) ||
						recipe.kind !== "object" ||
						recipe.accessors?.size ||
						recipe.existingKeys !== undefined
					)
						return UNRESOLVED;
					return defineInitializerProperty(
						object,
						objectKey(key),
						recipe.fields,
						ev.charge,
					);
				}
				if (loaded === ARRAY_PUSH && isNode(target) && target.kind === "array")
					return target.values.push(...given);
				if (loaded.kind === "builtin" && typeof target === "string")
					return stringCall(loaded, target, given, ev.charge);
				if (loaded.kind === "builtin" && isNode(target) && target.kind === "collection")
					return collectionCall(loaded, target, given);
				if (loaded === FOR_EACH_BUILTIN) {
					const [callback, thisValue] = given;
					if (
						!isNode(target) ||
						target.kind !== "array" ||
						!isNode(callback) ||
						callback.kind !== "closure"
					)
						return UNRESOLVED;
					if (callback.captures?.kind === "borrowedCaptures") return UNRESOLVED;
					const length = target.values.length;
					for (let at = 0; at < length; at++) {
						const result = run(
							callback.symbol,
							[target.values[at], at, target],
							isNode(thisValue) && !isEnvironment(thisValue) ? thisValue : UNAVAILABLE,
							callback.captures,
						);
						if (result === UNRESOLVED) return result;
					}
					return undefined;
				}
				if (loaded.kind !== "closure" || loaded.captures?.kind === "borrowedCaptures")
					return UNRESOLVED;
				return run(
					loaded.symbol,
					given,
					isNode(target) ? target : UNAVAILABLE,
					loaded.captures,
				);
			}
			default:
				return evaluatePrimitive(op, left, right, b, c, ev.charge);
		}
	};
}

function stringCall(
	method: Extract<GraphNode, { kind: "builtin" }>,
	receiver: string,
	args: ReadonlyArray<FrameValue | typeof UNRESOLVED>,
	charge: Evaluation["charge"],
): Value | typeof UNRESOLVED {
	if (STRING_MEMBERS.get(method.name) !== method || !args.every(isPrimitive))
		return UNRESOLVED;
	const [first, second] = args;
	const work = receiver.length + (typeof first === "string" ? first.length : 0);
	if (!charge(1 + Math.ceil(work / 16))) return UNRESOLVED;
	const index = second === undefined ? undefined : Number(second);
	switch (method.name) {
		case "charCodeAt":
			return receiver.charCodeAt(Number(first));
		case "endsWith":
			return receiver.endsWith(String(first), index);
		case "indexOf":
			return receiver.indexOf(String(first), index);
		case "lastIndexOf":
			return receiver.lastIndexOf(String(first), index);
		case "slice":
			return receiver.slice(Number(first), index);
		case "startsWith":
			return receiver.startsWith(String(first), index);
		case "split": {
			const values =
				first === undefined
					? index !== undefined && index >>> 0 === 0
						? []
						: [receiver]
					: receiver.split(String(first), index);
			return charge(values.length) ? { kind: "array", values } : UNRESOLVED;
		}
		case "toLowerCase":
			return moduleDataPrimitive(receiver) ? receiver.toLowerCase() : UNRESOLVED;
		case "toUpperCase":
			return moduleDataPrimitive(receiver) ? receiver.toUpperCase() : UNRESOLVED;
		default:
			return UNRESOLVED;
	}
}

function knownCollectionKey(value: Value): boolean {
	return (
		!isNode(value) ||
		(value.kind !== "input" && value.kind !== "inputProperty" && !isEnvironment(value))
	);
}

function collectionCall(
	method: Extract<GraphNode, { kind: "builtin" }>,
	target: Collection,
	args: ReadonlyArray<Value>,
): Value | typeof UNRESOLVED {
	const key = args[0];
	if (!knownCollectionKey(key)) return UNRESOLVED;
	const separator = method.name.indexOf(".");
	if (method.name.slice(0, separator) !== (target.map ? "Map" : "Set")) return UNRESOLVED;
	switch (method.name.slice(separator + 1)) {
		case "set":
		case "add":
			target.entries.set(key, target.map ? args[1] : undefined);
			return target;
		case "get":
			return target.entries.get(key);
		case "has":
			return target.entries.has(key);
		case "delete":
			return target.entries.delete(key);
		case "clear":
			target.entries.clear();
			return undefined;
		default:
			return UNRESOLVED;
	}
}

function constructCollection(
	constructor: GraphNode,
	iterable: FrameValue | typeof UNRESOLVED,
	charge: Evaluation["charge"],
): Collection | typeof UNRESOLVED {
	const map = constructor === MAP_BUILTIN;
	const entries = new Map<Value, Value>();
	if (iterable !== null && iterable !== undefined) {
		if (!isNode(iterable) || iterable.kind !== "array" || !charge(iterable.values.length))
			return UNRESOLVED;
		for (const item of iterable.values) {
			if (map && (!isNode(item) || item.kind !== "array" || item.values.length !== 2))
				return UNRESOLVED;
			const pair = map && isNode(item) && item.kind === "array" ? item.values : [item];
			if (!knownCollectionKey(pair[0])) return UNRESOLVED;
			entries.set(pair[0], pair[1]);
		}
	}
	return { kind: "collection", map, entries };
}

function enumerableKeys(
	value: unknown,
	charge: Evaluation["charge"],
): Value | typeof UNRESOLVED {
	if (
		!isNode(value) ||
		value.kind !== "object" ||
		value.existingKeys !== undefined ||
		!charge(value.fields.size)
	)
		return UNRESOLVED;
	const indexes: Array<string> = [];
	const names: Array<string> = [];
	for (const name of value.fields.keys()) {
		if (((value.flags?.get(name) ?? DATA_FLAGS) & ENUMERABLE) === 0) continue;
		(isArrayIndex(name) ? indexes : names).push(name);
	}
	indexes.sort((left, right) => Number(left) - Number(right));
	return { kind: "array", values: [...indexes, ...names] };
}

function defineInitializerProperty(
	receiver: FrameValue | typeof UNRESOLVED,
	key: string | undefined,
	fields: Iterable<readonly [string, FrameValue | typeof UNRESOLVED]>,
	charge: Evaluation["charge"],
): Value | typeof UNRESOLVED {
	if (
		!isNode(receiver) ||
		receiver.kind !== "object" ||
		key === undefined ||
		!moduleDataProperty(key) ||
		receiver.fields.has(key) ||
		!charge(1 + Math.ceil(key.length / 16))
	)
		return UNRESOLVED;
	const existing = receiver.existingKeys?.has(key) === true;
	let flags = existing ? DATA_FLAGS : 0;
	let value: Value = undefined;
	let hasValue = false;
	let getter: Value = undefined;
	let setter: Value = undefined;
	let data = false;
	let accessor = false;
	for (const [name, given] of fields) {
		if (!visible(given) || isEnvironment(given)) return UNRESOLVED;
		if (
			(name === "writable" || name === "enumerable" || name === "configurable") &&
			isNode(given) &&
			(given.kind === "input" || given.kind === "inputProperty")
		)
			return UNRESOLVED;
		switch (name) {
			case "writable":
				data = true;
				flags = given ? flags | WRITABLE : flags & ~WRITABLE;
				break;
			case "enumerable":
				flags = given ? flags | ENUMERABLE : flags & ~ENUMERABLE;
				break;
			case "configurable":
				flags = given ? flags | CONFIGURABLE : flags & ~CONFIGURABLE;
				break;
			case "value":
				data = true;
				hasValue = true;
				value = given;
				break;
			case "get":
			case "set":
				if (
					given !== undefined &&
					(!isNode(given) ||
						(given.kind !== "closure" &&
							given.kind !== "inputProperty" &&
							!(given.kind === "input" && given.callable)))
				)
					return UNRESOLVED;
				accessor = true;
				if (name === "get") getter = given;
				else setter = given;
				break;
			default:
				return UNRESOLVED;
		}
	}
	if ((data && accessor) || (existing && !accessor && !hasValue)) return UNRESOLVED;
	if (accessor) {
		flags = (flags & ~WRITABLE) | MODULE_DATA_ACCESSOR;
		(receiver.accessors ??= new Map()).set(key, { get: getter, set: setter });
	}
	receiver.fields.set(key, value);
	(receiver.flags ??= new Map()).set(key, flags);
	return receiver;
}

function evaluateRuntime(
	ir: FamilyIr,
	op: number,
	start: number,
	count: number,
	read: ReadValue,
	ev: Evaluation,
): FrameValue | typeof UNRESOLVED {
	const first = read(ir.operands[start]!);
	const second = read(ir.operands[start + 1]!);
	if (op === ITERATED_CALL)
		return first === KEYS_BUILTIN
			? enumerableKeys(read(ir.operands[start + 2]!), ev.charge)
			: UNRESOLVED;
	if (op === ARRAY_APPEND && isNode(first) && first.kind === "array") {
		if (!ev.charge(count)) return UNRESOLVED;
		const additions: Array<Value> = [];
		for (let at = 1; at < count; at++) {
			const value = read(ir.operands[start + at]!);
			if (!visible(value) || isEnvironment(value)) return UNRESOLVED;
			additions.push(value);
		}
		first.values.push(...additions);
		return undefined;
	}
	if (
		(op === CONSTRUCT || op === CONSTRUCT_COLLECTION) &&
		(first === MAP_BUILTIN || first === SET_BUILTIN)
	) {
		const iterable =
			op === CONSTRUCT_COLLECTION
				? second
				: count > 2
					? read(ir.operands[start + 2]!)
					: undefined;
		return constructCollection(first, iterable, ev.charge);
	}
	if (
		op === CHAR_CODE_AT &&
		isNode(first) &&
		first.kind === "builtin" &&
		typeof second === "string"
	)
		return stringCall(first, second, [read(ir.operands[start + 2]!)], ev.charge);
	if (op === GET_ITERATOR)
		return ev.fixedBuiltins && isNode(first) && first.kind === "array"
			? { kind: "iterator", source: first, index: 0 }
			: UNRESOLVED;
	if (op === ITERATOR_STEP) {
		if (!isNode(first) || first.kind !== "iterator") return UNRESOLVED;
		const source = first.source;
		if (source === undefined || first.index === source.values.length) {
			first.source = undefined;
			return ITERATOR_DONE;
		}
		return source.values[first.index++];
	}
	if (op === FOR_IN_KEYS || op === FOR_IN_HAS) {
		if (!ev.fixedBuiltins || !isNode(first) || first.kind !== "object") return UNRESOLVED;
		if (op === FOR_IN_HAS) {
			const key = read(ir.operands[start + 2]!);
			return typeof key === "string" && isNode(second) && second.kind === "array"
				? first.fields.has(key)
				: UNRESOLVED;
		}
		return enumerableKeys(first, ev.charge);
	}
	if (op === DEFINE_PROPERTY) {
		const recipe = read(ir.operands[start + 2]!);
		if (
			!ev.fixedBuiltins ||
			typeof second !== "string" ||
			typeof recipe !== "number" ||
			!Number.isInteger(recipe) ||
			recipe < 0 ||
			recipe >= 1 << (3 * DESCRIPTOR.fields.length)
		)
			return UNRESOLVED;
		const fields = recordFields(DESCRIPTOR, recipe);
		if (fields.length !== count - 3 || !ev.charge(fields.length)) return UNRESOLVED;
		const values = fields.map(
			(name, field) => [name, read(ir.operands[start + 3 + field]!)] as const,
		);
		return defineInitializerProperty(first, second, values, ev.charge);
	}
	if (op === NEW_CONTEXT) {
		if (
			typeof first !== "number" ||
			!Number.isInteger(first) ||
			first <= 0 ||
			first > MAX_OPERATIONS ||
			!ev.charge(first)
		)
			return UNRESOLVED;
		return { kind: "context", values: new Array<SlotValue>(first).fill(UNINITIALIZED) };
	}
	if (op === TO_NUMERIC && isPrimitive(first)) return Number(first);
	if (op === NUMERIC_UPDATE && typeof first === "number" && typeof second === "number")
		return first + second;
	if (op !== INITIALIZE_CONTEXT && op !== ASSIGN_CONTEXT && op !== READ_CONTEXT)
		return UNRESOLVED;
	if (
		!isNode(first) ||
		first.kind !== "context" ||
		typeof second !== "number" ||
		!Number.isInteger(second) ||
		second < 0 ||
		second >= first.values.length
	)
		return UNRESOLVED;
	const previous = first.values[second];
	if (op === READ_CONTEXT) return previous === UNINITIALIZED ? UNRESOLVED : previous;
	const stored = read(ir.operands[start + 2]!);
	if (
		(op === ASSIGN_CONTEXT && previous === UNINITIALIZED) ||
		!visible(stored) ||
		isEnvironment(stored)
	)
		return UNRESOLVED;
	first.values[second] = stored;
	return undefined;
}

/** Recognizes offers with enough known fields to pay for scanning a large caller. */
export function isWideInitializerObject(ir: FamilyIr, index: number): boolean {
	return ir.op[index] === Op.Object && ir.c[index]! >= 16 && ir.c[index]! <= 16_384;
}

function descriptorRecord(
	caller: FamilyIr,
	source: number,
	member?: (operand: number) => InitializerValue | typeof UNRESOLVED,
): Extract<GraphNode, { kind: "object" }> | undefined {
	const names = initializerFields(caller, source);
	if (names === undefined || !names.every(moduleDataProperty)) return undefined;
	const fields = new Map<string, Value>();
	for (const [index, property] of names.entries()) {
		const operand = caller.operands[caller.b[source]! + index]!;
		const value = literal(caller, operand);
		if (value !== UNRESOLVED) fields.set(property, value);
		else if (member !== undefined) {
			const resolved = member(operand);
			if (resolved === UNRESOLVED) return undefined;
			fields.set(property, resolved);
		} else if (
			caller.op[operand] === Op.Closure ||
			caller.op[operand] === Op.FunctionValue
		)
			fields.set(property, { kind: "inputProperty", source, property });
		else return undefined;
	}
	return { kind: "object", fields };
}

/** Evaluates a local descriptor helper over a literal with existing callable members. */
export function graphDescriptorCall(
	caller: FamilyIr,
	callee: FamilyIr,
	target: number,
	source: number,
	closureSymbol: Evaluation["closureSymbol"],
	capture:
		| {
				readonly owner: number;
				readonly names: ReadonlyArray<string>;
				readonly guards: ReadonlyArray<number>;
		  }
		| undefined,
	member?: (operand: number) => InitializerValue | typeof UNRESOLVED,
): PreparedRegion | undefined {
	const sourceObject = descriptorRecord(caller, source, member);
	if (sourceObject === undefined) return undefined;
	const initial: GraphNode = {
		kind: "object",
		fields: new Map(),
		existingKeys: new Set(),
	};
	const captures: Environment | undefined =
		capture === undefined
			? undefined
			: {
					kind: "environment",
					names: capture.names,
					values: capture.names.map((_, slot) =>
						capture.guards.includes(slot) ? DEFINE_PROPERTY_BUILTIN : undefined,
					),
				};
	let work = 128 + sourceObject.fields.size * 40;
	const result = evaluate(
		callee,
		[initial, sourceObject],
		captures,
		UNAVAILABLE,
		{
			symbol: () => undefined,
			closureSymbol,
			body: () => undefined,
			fixedBuiltins: true,
			charge: (units) => (work -= units) >= 0,
		},
		0,
	);
	if (result === UNRESOLVED || !initial.accessors?.size || initial.fields.size < 16)
		return undefined;
	const inputs = new Map<number, number>();
	const guards = capture?.guards.map((slot) => [capture.owner, slot] as const);
	const image = prepareRoot(initial, -1, "exportRegions", inputs, undefined, guards);
	return image === undefined
		? undefined
		: { ...image, from: -1, end: -1, root: target, inputs: [...inputs.keys()] };
}

/** Evaluates a loop left by inlining a descriptor helper into its caller. */
export function graphDescriptorLoop(
	ir: FamilyIr,
	start: { readonly block: number; readonly index: number },
	source: number,
	target: number,
	closureSymbol: Evaluation["closureSymbol"],
	take: (block: number) => "enter" | "stop" | "reject",
): PreparedRegion | undefined {
	const sourceObject = descriptorRecord(ir, source);
	if (sourceObject === undefined) return undefined;
	const initial: GraphNode = {
		kind: "object",
		fields: new Map(),
		existingKeys: new Set(),
	};
	const values = new Array<FrameValue | typeof UNRESOLVED>(ir.length).fill(UNRESOLVED);
	values[source] = sourceObject;
	values[target] = initial;
	let work = 128 + sourceObject.fields.size * 40;
	const charge = (units: number) => (work -= units) >= 0;
	const read: ReadValue = (index) => {
		const value = values[index];
		if (value !== UNRESOLVED) return value!;
		const constant = literal(ir, index);
		if (constant !== UNRESOLVED) return constant;
		if (ir.op[index] === Op.GetNamed && ir.op[ir.a[index]!] === Op.Global)
			return readsOwn(
				GLOBAL_BUILTINS.get(ir.names[ir.a[ir.a[index]!]!]!),
				ir.names[ir.b[index]!]!,
				true,
			);
		return UNRESOLVED;
	};
	const step = initializationStep(
		ir,
		read,
		[],
		undefined,
		UNAVAILABLE,
		{
			symbol: () => undefined,
			closureSymbol,
			body: () => undefined,
			fixedBuiltins: true,
			charge,
		},
		0,
	);
	const expected = walkInitialization(
		ir,
		{
			values,
			first: start,
			take,
			complete: () => true,
			charge,
			branch: (value) => (visible(value) ? Boolean(value) : UNRESOLVED),
		},
		(index) => (index < 0 ? initial : step(index)),
	);
	if (expected !== initial || !initial.accessors?.size || initial.fields.size < 16)
		return undefined;
	const inputs = new Map<number, number>();
	const image = prepareRoot(initial, -1, "exportRegions", inputs);
	return image === undefined
		? undefined
		: { ...image, from: start.index, end: -1, root: target, inputs: [...inputs.keys()] };
}

/** Evaluates private allocations and capture writes before a single CommonJS publication. */
export function closedCommonJSGraph(
	ir: FamilyIr,
	closureSymbol: (name: string) => string,
	body: Evaluation["body"],
	symbol: Evaluation["symbol"],
): PreparedRoot | undefined {
	if (
		ir.length > MAX_OPERATIONS ||
		!hasFamilyFlag(ir, FamilyFlag.closures) ||
		(hasFamilyFlag(ir, FamilyFlag.globals) &&
			(ir.fixedBuiltins !== true ||
				ir.op
					.subarray(0, ir.length)
					.some(
						(op, index) =>
							op === Op.Global && !GLOBAL_BUILTINS.has(ir.names[ir.a[index]!]!),
					)))
	)
		return undefined;
	const publication: Publication = { index: -1, root: undefined };
	const exports: GraphNode = { kind: "object", fields: new Map(), flags: new Map() };
	const args = new Array<FrameValue>(5).fill(UNAVAILABLE);
	args[CommonJSParameter.exports] = ir.fixedBuiltins === true ? exports : UNAVAILABLE;
	args[CommonJSParameter.module] = CJS_MODULE;
	let work = MAX_OPERATIONS * 4;
	const result = evaluate(
		ir,
		args,
		undefined,
		UNAVAILABLE,
		{
			symbol,
			closureSymbol,
			body,
			charge: (units) => (work -= units) >= 0,
			fixedBuiltins: ir.fixedBuiltins === true,
		},
		0,
		publication,
	);
	if (result !== undefined) return undefined;
	if (exports.fields.size !== 0)
		return publication.index < 0 && exports.accessors?.size
			? prepareRoot(exports, -1, "exports")
			: undefined;
	if (
		publication.index < 0 ||
		ir.op.some(
			(op, index) => op === Op.Param && ir.a[index] === CommonJSParameter.exports,
		)
	)
		return undefined;
	return prepareRoot(publication.root, publication.index);
}

export function evaluateFreshStores(
	ir: FamilyIr,
	root: number,
	first: number,
	end: number,
	charge: Evaluation["charge"],
):
	| {
			readonly data: string;
			readonly stores: ReadonlyArray<number>;
	  }
	| undefined {
	const target: GraphNode = { kind: "object", fields: new Map() };
	const stores = new Map<number, Value>();
	const read: ReadValue = (index) =>
		index === root ? target : stores.has(index) ? stores.get(index) : literal(ir, index);
	const step = initializationStep(
		ir,
		read,
		[],
		undefined,
		UNAVAILABLE,
		{
			symbol: () => undefined,
			closureSymbol: () => "",
			body: () => undefined,
			charge,
			fixedBuiltins: ir.fixedBuiltins === true,
		},
		0,
	);
	let at = first;
	for (; at < end; at++) {
		if (!charge(1)) return undefined;
		const op = ir.op[at]!;
		if (literal(ir, at) !== UNRESOLVED) continue;
		const named = op === Op.SetNamed || op === Op.SetNamedSloppy;
		if (
			(!named && op !== Op.SetElement && op !== Op.SetElementSloppy) ||
			ir.a[at] !== root
		)
			break;
		const result = step(at);
		if (!visible(result)) break;
		stores.set(at, result);
	}
	if (stores.size < 16) return undefined;
	const prepared = prepareRoot(target, -1);
	return prepared === undefined
		? undefined
		: { data: prepared.data, stores: [...stores.keys()] };
}

interface PreparedRegion extends PreparedGraph {
	readonly root: number;
	readonly from: number;
	readonly end: number;
	readonly inputs: ReadonlyArray<number>;
	readonly deferred?: ReadonlyArray<number>;
}

export function isInitializerBirth(ir: FamilyIr, index: number): boolean {
	const op = ir.op[index]!;
	return (
		op === Op.Captures ||
		op === Op.Object ||
		(op === Op.Runtime && ir.a[index] === NEW_CONTEXT)
	);
}

/** Prepare a graph whose unknown inputs are already available at its first operation. */
export function graphRegion(
	ir: FamilyIr,
	from: number,
	limit: number,
	uses: UseIndex,
	closureSymbol: Evaluation["closureSymbol"],
	exports?: {
		readonly root: number;
		readonly existingKeys: ReadonlySet<string>;
		readonly captureOwner: (vector: number) => number | undefined;
	},
): PreparedRegion | undefined {
	const target: GraphNode | undefined =
		exports === undefined
			? undefined
			: {
					kind: "object",
					fields: new Map(),
					flags: new Map(),
					existingKeys: exports.existingKeys,
				};
	const values = new Map<number, FrameValue>();
	const inputs = new Map<number, GraphNode>();
	const read: ReadValue = (index) => {
		if (index === exports?.root && target !== undefined) return target;
		const constant = literal(ir, index);
		if (constant !== UNRESOLVED) return constant;
		if (index >= from) return values.has(index) ? values.get(index)! : UNRESOLVED;
		if (!inputs.has(index)) inputs.set(index, { kind: "input", source: index });
		return inputs.get(index)!;
	};
	let work = MAX_OPERATIONS * 4;
	const charge = (units: number) => (work -= units) >= 0;
	const step = initializationStep(
		ir,
		read,
		[],
		undefined,
		UNAVAILABLE,
		{
			symbol: () => undefined,
			body: () => undefined,
			closureSymbol,
			fixedBuiltins: ir.fixedBuiltins === true,
			...(exports === undefined ? {} : { captureOwner: exports.captureOwner }),
			charge,
		},
		0,
	);

	let end = from;
	for (; end < limit && charge(1); end++) {
		const op = ir.op[end]!;
		if (
			op === Op.Param ||
			op === Op.Phi ||
			op === Op.Call ||
			op === Op.CallMethod ||
			op === Op.CallValue ||
			op === Op.This
		)
			break;
		const value = step(end);
		if (value === UNRESOLVED) break;
		values.set(end, value);
	}
	let root = -1;
	let removed = 0;
	for (let index = from; index < end; index++) {
		const op = ir.op[index]!;
		if (op === Op.String || isConstant(op)) continue;
		removed++;
		const external = uses.users
			.subarray(uses.userStart[index], uses.userStart[index + 1])
			.some((use) => use < from || use >= end);
		if (!external) continue;
		if (root !== -1) return undefined;
		root = index;
	}
	if (removed < 6) return undefined;
	if (target !== undefined) {
		if (root >= 0 || target.fields.size < 2 || !target.accessors?.size) return undefined;
		root = exports!.root;
	}
	if (root < 0) return undefined;
	const value = target ?? values.get(root);
	if (!visible(value) || !isNode(value) || value.kind === "input") return undefined;
	const slots = new Map<number, number>();
	const prepared = prepareRoot(
		value,
		root,
		target === undefined ? "value" : "exportRegions",
		slots,
	);
	if (
		prepared === undefined ||
		prepared.references.length === 0 ||
		removed - slots.size < 6 ||
		prepared.data.length > removed * 24
	)
		return undefined;
	return { ...prepared, from, root, end, inputs: [...slots.keys()] };
}

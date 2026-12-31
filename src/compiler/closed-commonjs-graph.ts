import { MODULE_IMAGE_HEADER, MODULE_IMAGE_REFERENCE } from "./abi.ts";
import { literalNames } from "./fields.ts";
import type { ConstantValue } from "./folding.ts";
import { evaluatePrimitive, isPrimitive, literal } from "./initializers/primitive.ts";
import { UNRESOLVED, walkInitialization } from "./initializers/walk.ts";
import { FamilyFlag, hasFamilyFlag, isArrayIndex, Op } from "./ir.ts";
import type { CalleeRef, FamilyIr } from "./ir.ts";
import { LOCKED_FUNCTIONS } from "./locked-members.generated.ts";
import { moduleDataProperty, ModuleData } from "./module-data.ts";
import { runtime } from "./runtime-operations.ts";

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

type Value = ConstantValue | GraphNode;
type SlotValue = Value | typeof UNINITIALIZED;

interface Environment {
	readonly kind: "environment";
	readonly names: ReadonlyArray<string>;
	readonly values: Array<Value>;
}

type GraphNode =
	| { readonly kind: "array"; readonly values: Array<Value> }
	| { readonly kind: "object"; readonly fields: Map<string, Value> }
	| Environment
	| { readonly kind: "context"; readonly values: Array<SlotValue> }
	| {
			readonly kind: "closure";
			readonly symbol: string;
			readonly captures: Environment | undefined;
	  };

export interface PreparedGraph {
	readonly data: string;
	readonly references: ReadonlyArray<string>;
}

export function moduleImageHeader(references: number): number {
	return references === 0 ? 0 : MODULE_IMAGE_HEADER + references * MODULE_IMAGE_REFERENCE;
}

interface PreparedRoot extends PreparedGraph {
	readonly publication: number;
}

const MAX_OPERATIONS = 512;
const MAX_DEPTH = 24;
const MAX_CALL_DEPTH = 8;

function isNode(value: unknown): value is GraphNode {
	return value !== null && typeof value === "object";
}

function isEnvironment(value: Value): boolean {
	return isNode(value) && (value.kind === "environment" || value.kind === "context");
}

function prepareRoot(root: Value, publication: number): PreparedRoot | undefined {
	if (!isNode(root) || isEnvironment(root)) return undefined;
	const data = new ModuleData();
	const references = new Map<string, number>();
	const active = new Set<GraphNode>();
	const saved = new Map<GraphNode, number>();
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
		if (depth > MAX_DEPTH || active.has(value)) return false;
		const previous = saved.get(value);
		if (previous !== undefined) {
			data.reference(previous);
			return true;
		}
		active.add(value);
		saved.set(value, data.save());
		let ok: boolean;
		if (value.kind === "closure") {
			let reference = references.get(value.symbol);
			if (reference === undefined) {
				reference = references.size;
				references.set(value.symbol, reference);
			}
			data.closure(reference);
			ok = emit(value.captures, depth + 1);
		} else if (value.kind === "object") {
			const fields = [...value.fields.keys()];
			ok =
				fields.every(moduleDataProperty) &&
				data.object(fields, (index) => emit(value.fields.get(fields[index]!), depth + 1));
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
	const encoded = data.finish(Infinity)!;
	return { data: encoded, references: [...references.keys()], publication };
}

interface Evaluation {
	readonly symbol: (callee: CalleeRef) => string | undefined;
	readonly closureSymbol: (family: string) => string;
	readonly body: (symbol: string) => FamilyIr | undefined;
	readonly charge: (units: number) => boolean;
	readonly fixedBuiltins: boolean;
}

const UNAVAILABLE = Symbol();
const CJS_MODULE = Symbol();
type FrameValue = Value | typeof UNAVAILABLE | typeof CJS_MODULE;

function visible(value: FrameValue | typeof UNRESOLVED): value is Value {
	return value !== UNRESOLVED && value !== UNAVAILABLE && value !== CJS_MODULE;
}

function objectKey(value: FrameValue | typeof UNRESOLVED): string | undefined {
	return isPrimitive(value) ? String(value) : undefined;
}

function readsOwn(
	value: Value,
	name: string,
	fixedBuiltins: boolean,
): Value | typeof UNRESOLVED {
	if (typeof value === "string" || (isNode(value) && value.kind === "array")) {
		const entries = typeof value === "string" ? value : value.values;
		if (name === "length") return entries.length;
		if (isArrayIndex(name) && Number(name) < entries.length) return entries[Number(name)];
	}
	if (!isNode(value) || value.kind !== "object") return UNRESOLVED;
	if (value.fields.has(name)) return value.fields.get(name);
	return fixedBuiltins && !OBJECT_PROTOTYPE.has(name) ? undefined : UNRESOLVED;
}

function writesOwn(
	target: Value,
	name: string,
	value: Value,
	fixedBuiltins: boolean,
): boolean {
	if (isEnvironment(value)) return false;
	if (isNode(target) && target.kind === "object") {
		if (!target.fields.has(name) && (!fixedBuiltins || OBJECT_PROTOTYPE.has(name)))
			return false;
		target.fields.set(name, value);
		return true;
	}
	if (
		isNode(target) &&
		target.kind === "array" &&
		isArrayIndex(name) &&
		Number(name) < target.values.length
	) {
		target.values[Number(name)] = value;
		return true;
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
	const run = (
		symbol: string,
		parameters: ReadonlyArray<Value>,
		target = receiver,
		env?: Environment,
	) => {
		const body = ev.body(symbol);
		return body === undefined
			? UNRESOLVED
			: evaluate(body, parameters, env, target, ev, depth + 1);
	};
	function parameters(b: number, c: number): Array<Value> | undefined {
		if (!ev.charge(c)) return undefined;
		const entries: Array<Value> = [];
		for (let at = b; at < b + c; at++) {
			const value = values[ir.operands[at]!]!;
			if (!visible(value) || isEnvironment(value)) return undefined;
			entries.push(value);
		}
		return entries;
	}
	return walkInitialization<FrameValue>(
		ir,
		{
			values,
			charge: ev.charge,
			branch: (value) => (visible(value) ? Boolean(value) : UNRESOLVED),
		},
		(index): FrameValue | typeof UNRESOLVED => {
			const op = ir.op[index]!;
			const a = ir.a[index]!;
			const b = ir.b[index]!;
			const c = ir.c[index]!;
			const left = values[a]!;
			const right = values[b]!;
			const constant = literal(ir, index);
			if (constant !== UNRESOLVED) return constant;
			if (publication !== undefined && publication.index !== -1 && op !== Op.Return)
				return UNRESOLVED;
			switch (op) {
				case Op.Param:
					return args[a];
				case Op.This:
					return receiver;
				case Op.Return:
					return c === 0 && visible(left) && !isEnvironment(left) ? left : UNRESOLVED;
				case Op.Array:
				case Op.Object: {
					const entries = parameters(b, c);
					if (entries === undefined) return UNRESOLVED;
					if (op === Op.Array) return { kind: "array", values: entries };
					const names = literalNames(ir, index);
					if (names === undefined || !names.every(moduleDataProperty)) return UNRESOLVED;
					return {
						kind: "object",
						fields: new Map(names.map((name, at) => [name, entries[at]])),
					};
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
					const stored = values[c]!;
					if (name === undefined || !visible(stored) || isEnvironment(stored))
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
				case Op.PropertyKey:
					return visible(left) &&
						left !== null &&
						left !== undefined &&
						isPrimitive(right)
						? String(right)
						: UNRESOLVED;
				case Op.StrictEq:
				case Op.StrictNe:
					return visible(left) &&
						visible(right) &&
						!isEnvironment(left) &&
						!isEnvironment(right)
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
					return evaluateRuntime(ir, a, b, values, ev.charge);
				case Op.CaptureStore: {
					const vector = values[c]!;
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
					if (!isNode(right) || right.kind !== "environment") return UNRESOLVED;
					return {
						kind: "closure",
						symbol: ev.closureSymbol(ir.closures[a]!),
						captures: right.names.length === 0 ? undefined : right,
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
				case Op.CallMethod: {
					if (!isNode(left) || left.kind !== "closure") return UNRESOLVED;
					const given = parameters(b, c);
					if (given === undefined) return UNRESOLVED;
					const target = op === Op.CallMethod ? given.shift() : UNAVAILABLE;
					return run(
						left.symbol,
						given,
						isNode(target) ? target : UNAVAILABLE,
						left.captures,
					);
				}
				default:
					return evaluatePrimitive(op, left, right, b, c, ev.charge);
			}
		},
	);
}

function evaluateRuntime(
	ir: FamilyIr,
	op: number,
	start: number,
	values: ReadonlyArray<FrameValue | typeof UNRESOLVED>,
	charge: (units: number) => boolean,
): Value | typeof UNRESOLVED {
	const first = values[ir.operands[start]!]!;
	const second = values[ir.operands[start + 1]!]!;
	if (op === NEW_CONTEXT) {
		if (
			typeof first !== "number" ||
			!Number.isInteger(first) ||
			first <= 0 ||
			first > MAX_OPERATIONS ||
			!charge(first)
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
	const stored = values[ir.operands[start + 2]!]!;
	if (
		(op === ASSIGN_CONTEXT && previous === UNINITIALIZED) ||
		!visible(stored) ||
		isEnvironment(stored)
	)
		return UNRESOLVED;
	first.values[second] = stored;
	return undefined;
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
		hasFamilyFlag(ir, FamilyFlag.globals)
	)
		return undefined;
	const publication: Publication = { index: -1, root: undefined };
	const args = [UNAVAILABLE, UNAVAILABLE, CJS_MODULE, UNAVAILABLE, UNAVAILABLE] as const;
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
	if (result !== undefined || publication.index < 0) return undefined;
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
	function input(index: number) {
		return stores.has(index) ? stores.get(index) : literal(ir, index);
	}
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
		const b = ir.b[at]!;
		const name = named ? ir.names[b]! : objectKey(input(b));
		const value = input(ir.c[at]!);
		if (
			name === undefined ||
			value === UNRESOLVED ||
			!charge(Math.ceil(name.length / 16)) ||
			!writesOwn(target, name, value, ir.fixedBuiltins === true)
		)
			break;
		stores.set(at, value);
	}
	if (stores.size < 16) return undefined;
	const prepared = prepareRoot(target, -1);
	return prepared === undefined
		? undefined
		: { data: prepared.data, stores: [...stores.keys()] };
}

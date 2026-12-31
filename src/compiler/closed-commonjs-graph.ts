import { MODULE_IMAGE_HEADER, MODULE_IMAGE_REFERENCE } from "./abi.ts";
import { literalNames } from "./fields.ts";
import type { ConstantValue } from "./folding.ts";
import { CommonJSParameter } from "./graph.ts";
import { evaluatePrimitive, isPrimitive, literal } from "./initializers/primitive.ts";
import { UNRESOLVED, walkInitialization } from "./initializers/walk.ts";
import { FamilyFlag, hasFamilyFlag, isArrayIndex, isConstant, Op } from "./ir.ts";
import type { CalleeRef, FamilyIr, UseIndex } from "./ir.ts";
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

export type InitializerValue = ConstantValue | GraphNode;
type Value = InitializerValue;
type SlotValue = Value | typeof UNINITIALIZED;

interface Environment {
	readonly kind: "environment";
	readonly names: ReadonlyArray<string>;
	readonly values: Array<Value>;
}

type GraphNode =
	| { readonly kind: "input"; readonly source: number }
	| { readonly kind: "array"; readonly values: Array<Value> }
	| {
			readonly kind: "object";
			readonly fields: Map<string, Value>;
	  }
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
	readonly kind?: "value";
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

function isNode(value: unknown): value is GraphNode {
	return value !== null && typeof value === "object";
}

function isEnvironment(value: Value): boolean {
	return isNode(value) && (value.kind === "environment" || value.kind === "context");
}

function prepareRoot(
	root: Value,
	publication: number,
	kind?: PreparedGraph["kind"],
	inputs = new Map<number, number>(),
	shared?: ReadonlySet<InitializerValue>,
): PreparedRoot | undefined {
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
		if (value.kind === "input") {
			if (kind !== "value") return false;
			let slot = inputs.get(value.source);
			if (slot === undefined) {
				if (inputs.size === 256) return false;
				slot = inputs.size;
				inputs.set(value.source, slot);
			}
			data.input(slot);
			return true;
		}
		if (depth > MAX_DEPTH || active.has(value)) return false;
		const previous = saved.get(value);
		if (previous !== undefined) {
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
			data.closure(reference);
			ok = emit(value.captures, depth + 1);
		} else if (value.kind === "object") {
			const fields = [...value.fields.keys()];
			const property = (index: number) =>
				emit(value.fields.get(fields[index]!), depth + 1);
			ok = fields.every(moduleDataProperty) && data.object(fields, property);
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
	};
}

function evaluateRuntime(
	ir: FamilyIr,
	op: number,
	start: number,
	count: number,
	read: ReadValue,
	ev: Evaluation,
): Value | typeof UNRESOLVED {
	const first = read(ir.operands[start]!);
	const second = read(ir.operands[start + 1]!);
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
	const args = new Array<FrameValue>(5).fill(UNAVAILABLE);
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
): PreparedRegion | undefined {
	const values = new Map<number, FrameValue>();
	const inputs = new Map<number, GraphNode>();
	const read: ReadValue = (index) => {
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
	if (root < 0 || removed < 6) return undefined;
	const value = values.get(root);
	if (!visible(value) || !isNode(value) || value.kind === "input") return undefined;
	const slots = new Map<number, number>();
	const prepared = prepareRoot(value, root, "value", slots);
	if (
		prepared === undefined ||
		prepared.references.length === 0 ||
		removed - slots.size < 6 ||
		prepared.data.length > removed * 24
	)
		return undefined;
	return { ...prepared, from, root, end, inputs: [...slots.keys()] };
}

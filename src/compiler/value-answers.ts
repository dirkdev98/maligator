import type { FamilyAnalysis, OptionalRevisits } from "./analysis.ts";
import { BUILTINS, builtinOperandUse } from "./builtins.ts";
import { accessedField, definedFieldName, writesProperty } from "./fields.ts";
import {
	FamilyFlag,
	hasFamilyFlag,
	lacksFamilyFlag,
	Op,
	OPERAND_SHAPE,
	OperandColumn,
	SHORT_LIST,
	Suspension,
} from "./ir.ts";
import type {
	CalleeRef,
	FamilyIr,
	OperandSlot,
	PhiIndex,
	TakerIndex,
	UseIndex,
} from "./ir.ts";
import { CONTEXT_ROOT_WORK } from "./limits.ts";
import {
	ANY_OPERAND,
	Effect,
	Operand,
	operandUse,
	resultIsFresh,
	runtime,
	runtimeEffects,
} from "./runtime-operations.ts";
import { kindsByOperation } from "./types.ts";
import { ANY, NULLISH, Type } from "./value-types.ts";

/** Bounds the fan-out of a single source before declaration readers join it with other families. */
export const SOURCE_ALTERNATIVES = 24;
/** A longer path is a chain no program resolves in practice, or one that grows in a loop. */
export const SOURCE_PATH_LENGTH = 6;

type ValueWork =
	| "sources.joins"
	| "sources.bindings"
	| "fates.rows"
	| "fates.uses"
	| "fates.transfers";

let observeWork: ((what: ValueWork, visits: number, bytes: number) => void) | undefined;

/** Measures deferred work, which can run after the analysis that built the answer. */
export function observeValueWork(observe: typeof observeWork): void {
	observeWork = observe;
}

type Source<Kind extends string, Fields = object> = {
	readonly kind: Kind;
	readonly site: number;
} & Readonly<Fields>;

export type ValueSource =
	| Source<"function", { family: string }>
	| Source<"callee", { callee: CalleeRef }>
	| Source<"object" | "array" | "class" | "fresh">
	| Source<"parameter", { parameter: number }>
	| Source<"receiver" | "call">
	| Source<"capture", { binding: string }>
	| Source<"context", { context: number; key: number; raw: boolean }>
	| Source<"module", { cell: number }>
	| Source<
			"import",
			{ specifier: string | null; name: string; namespace: boolean; dynamic: boolean }
	  >
	| Source<"member", { object: number; name: string; computed?: true }>
	| Source<"global" | "text", { name: string }>
	| Source<"operation" | "opaque">;

/** Members name concrete sites or a deferred input. Unknown means there may also be other sources. */
export interface SourceSet {
	readonly members: ReadonlyArray<ValueSource>;
	readonly unknown: boolean;
	readonly overflow: boolean;
}

const UNKNOWN: SourceSet = { members: [], unknown: true, overflow: false };
const OVERFLOW: SourceSet = { members: [], unknown: true, overflow: true };
const EMPTY: ReadonlyArray<never> = [];
const NO_TAKERS = new Int32Array();

export interface CaptureWrite {
	readonly site: number;
	readonly vector: number;
	readonly value: number;
}

export interface ContextWrite {
	readonly site: number;
	readonly object: number;
	readonly slot: number;
	readonly value: number;
	readonly assigned: boolean;
}

interface BindingSites {
	readonly visits: number;
	readonly bytes: number;
	readonly reads: ReadonlyArray<number>;
	readonly captures: ReadonlyMap<string, ReadonlyArray<CaptureWrite>>;
	readonly vectors: ReadonlyMap<number, ReadonlyMap<string, CaptureWrite | undefined>>;
	readonly contextReads: ReadonlyArray<readonly [slot: number, site: number]>;
	readonly contextWrites: ReadonlyArray<ContextWrite>;
	readonly mappedArguments: ReadonlyArray<number>;
	readonly evaluates: boolean;
}

const CONTEXT_IN = runtime("initializeContext");
const CONTEXT_SET = runtime("assignContext");
const CONTEXT_READ = runtime("readContext");
const CONTEXT_SEAL = runtime("readSealedContext");
const CONTEXT_RAW = runtime("rawContext");
const CONTEXT_NEW = runtime("newContext");
const CONTEXT_COPY = runtime("copyContext");
const DIRECT_EVAL = runtime("directEval");
const ARGUMENTS_OBJECT = runtime("argumentsObject");
const REQUIRE_THIS = runtime("requireThis");
const SLOPPY_THIS = runtime("sloppyThis");
const REFUSE_NULLISH = runtime("requireDestructurable");
const DEFINE_FIELD = runtime("defineField");
const GET_ITERATOR = runtime("getIterator");
const CONSTRUCT_RUNTIME = new Set([
	runtime("construct"),
	runtime("constructSpread"),
	runtime("constructIterable"),
	runtime("superConstruct"),
	runtime("superConstructSpread"),
	runtime("superConstructIterable"),
]);
const CALL_RUNTIME = new Set([
	runtime("callSpread"),
	runtime("callIterable"),
	runtime("countedCall"),
	runtime("iteratedCall"),
]);

/** The value operand is only checked for null and undefined. */
export function onlyRefusesNullish(
	ir: Pick<FamilyIr, "op" | "a">,
	index: number,
): boolean {
	return ir.op[index] === Op.Runtime && ir.a[index] === REFUSE_NULLISH;
}

function directSource(ir: FamilyIr, site: number, op = ir.op[site]): ValueSource {
	const a = ir.a[site]!;
	switch (op) {
		case Op.Param:
			return { kind: "parameter", site, parameter: a };
		case Op.This:
			return { kind: "receiver", site };
		case Op.Closure: {
			const family = ir.closures[a]!;
			return { kind: "function", site, family };
		}
		case Op.FunctionValue: {
			const callee = ir.callees[a]!;
			return callee.kind === "local"
				? { kind: "function", site, family: callee.family }
				: { kind: "callee", site, callee };
		}
		case Op.Object:
			return { kind: "object", site };
		case Op.Array:
		case Op.Rest:
			return { kind: "array", site };
		case Op.Call:
		case Op.CallValue:
		case Op.CallMethod:
		case Op.GuardedCallValue:
		case Op.GuardedCallMethod:
			return { kind: "call", site };
		case Op.CaptureRead:
			return { kind: "capture", site, binding: ir.bindings[a]! };
		case Op.ModuleRead:
			return { kind: "module", site, cell: ir.c[site]! };
		case Op.ConstantRead: {
			const { specifier, name, namespace, dynamic } = ir.constantRefs[a]!;
			return {
				kind: "import",
				site,
				specifier,
				name,
				namespace: namespace === true,
				dynamic: dynamic === true,
			};
		}
		case Op.GetNamed:
			return { kind: "member", site, object: a, name: ir.names[ir.b[site]!]! };
		case Op.GetElement: {
			const name = accessedField(ir, site, op);
			return name === undefined
				? { kind: "opaque", site }
				: { kind: "member", site, object: a, name, computed: true };
		}
		case Op.Global:
			return { kind: "global", site, name: ir.names[a]! };
		case Op.String:
			return { kind: "text", site, name: ir.names[a]! };
		case Op.Runtime:
			if (a === CONTEXT_READ || a === CONTEXT_RAW)
				return {
					kind: "context",
					site,
					context: ir.operands[ir.b[site]!]!,
					key: ir.operands[ir.b[site]! + 1]!,
					raw: a === CONTEXT_RAW,
				};
			if (CONSTRUCT_RUNTIME.has(a)) return { kind: "class", site };
			if (CALL_RUNTIME.has(a)) return { kind: "call", site };
			if (resultIsFresh(a)) return { kind: "fresh", site };
			return { kind: "operation", site };
		case Op.Exception:
		case Op.Restore:
		case Op.Resumed:
		case Op.Element:
		case Op.UnitElement:
		case Op.PresentElement:
			return { kind: "opaque", site };
		default:
			return { kind: "operation", site };
	}
}

/** The normal result of a receiver initialization check is its original receiver. */
function checkedReceiver(ir: FamilyIr, value: number): number {
	while (ir.op[value] === Op.Runtime && ir.a[value] === REQUIRE_THIS)
		value = ir.operands[ir.b[value]!]!;
	return value;
}

/** Sources contain local definitions only. Declaration readers substitute captures and other inputs. */
export class ValueSources {
	readonly #ir: FamilyIr;
	readonly #readPhis: (() => PhiIndex) | undefined;
	#joins: Map<number, SourceSet> | undefined;
	#joinVisits = 0;
	#joinBytes = 0;
	#bindings: BindingSites | undefined;

	constructor(ir: FamilyIr, readPhis?: () => PhiIndex) {
		this.#ir = ir;
		this.#readPhis = readPhis;
	}

	get visits(): number {
		return this.#joinVisits + (this.#bindings?.visits ?? 0);
	}

	get bytes(): number {
		return 80 + this.#joinBytes + (this.#bindings?.bytes ?? 0);
	}

	get captureReads(): BindingSites["reads"] {
		return hasFamilyFlag(this.#ir, FamilyFlag.captureReads)
			? this.#bindingSites().reads
			: EMPTY;
	}

	get contextReads(): BindingSites["contextReads"] {
		return hasFamilyFlag(this.#ir, FamilyFlag.contextReads)
			? this.#bindingSites().contextReads
			: EMPTY;
	}

	get contextWrites(): BindingSites["contextWrites"] {
		return hasFamilyFlag(this.#ir, FamilyFlag.contextAccesses)
			? this.#bindingSites().contextWrites
			: EMPTY;
	}

	get mappedArguments(): BindingSites["mappedArguments"] {
		return hasFamilyFlag(this.#ir, FamilyFlag.contextAccesses)
			? this.#bindingSites().mappedArguments
			: EMPTY;
	}

	get evaluates(): boolean {
		return (
			hasFamilyFlag(this.#ir, FamilyFlag.contextAccesses) &&
			this.#bindingSites().evaluates
		);
	}

	#bindingSites(): BindingSites {
		if (this.#bindings !== undefined) return this.#bindings;
		const bindings = bindingSites(this.#ir);
		observeWork?.("sources.bindings", bindings.visits, bindings.bytes);
		return (this.#bindings = bindings);
	}

	of(value: number): SourceSet;
	of(value: number, revisits: OptionalRevisits): SourceSet | undefined;
	of(value: number, revisits?: OptionalRevisits): SourceSet | undefined {
		const { op, a, b, operands, length } = this.#ir;
		for (;;) {
			if (revisits !== undefined && revisits.left < 1) return undefined;
			if (value < 0 || value >= length) {
				revisits?.spend();
				return UNKNOWN;
			}
			const operation = op[value]!;
			if (operation === Op.Phi) {
				const joins = (this.#joins ??= new Map<number, SourceSet>());
				let joined = joins.get(value);
				if (joined === undefined) {
					const cost = gatherSources(this.#ir, this.#readPhis!(), value, joins);
					observeWork?.("sources.joins", cost.visits, cost.bytes);
					this.#joinVisits += cost.visits;
					this.#joinBytes += cost.bytes;
					joined = joins.get(value)!;
				}
				const cost = joined.overflow
					? SOURCE_ALTERNATIVES + 1
					: Math.max(1, joined.members.length);
				return revisits?.spend(cost) === false ? undefined : joined;
			}
			revisits?.spend();
			if (operation === Op.Runtime && a[value] === REQUIRE_THIS) {
				value = operands[b[value]!]!;
				continue;
			}
			const member = directSource(this.#ir, value, operation);
			return member.kind === "opaque"
				? UNKNOWN
				: { members: [member], unknown: false, overflow: false };
		}
	}

	isJoin(value: number): boolean {
		return this.#readPhis !== undefined && this.#ir.op[value] === Op.Phi;
	}

	captures(binding: string): ReadonlyArray<CaptureWrite> {
		if (lacksFamilyFlag(this.#ir, FamilyFlag.captureStores)) return EMPTY;
		return this.#bindingSites().captures.get(binding) ?? EMPTY;
	}

	captureAt(vector: number, binding: string): CaptureWrite | undefined {
		if (lacksFamilyFlag(this.#ir, FamilyFlag.captureStores)) return undefined;
		return this.#bindingSites().vectors.get(vector)?.get(binding);
	}
}

function bindingSites(ir: FamilyIr): BindingSites {
	const captures = new Map<string, Array<CaptureWrite>>();
	const vectors = new Map<number, Map<string, CaptureWrite | undefined>>();
	const reads: Array<number> = [];
	const contextReads: Array<readonly [slot: number, site: number]> = [];
	const contextWrites: Array<ContextWrite> = [];
	const mappedArguments: Array<number> = [];
	let evaluates = false;
	let visits = ir.length;
	let bytes = 160;
	for (let site = 0; site < ir.length; site++) {
		switch (ir.op[site]) {
			case Op.CaptureRead:
				reads.push(site);
				bytes += 8;
				break;
			case Op.CaptureStore: {
				const binding = ir.bindings[ir.a[site]!]!;
				const vector = ir.c[site]!;
				const write = { site, vector, value: ir.b[site]! };
				let stores = captures.get(binding);
				if (stores === undefined) captures.set(binding, (stores = []));
				stores.push(write);
				let byName = vectors.get(vector);
				if (byName === undefined)
					vectors.set(vector, (byName = new Map<string, CaptureWrite | undefined>()));
				byName.set(binding, byName.has(binding) ? undefined : write);
				bytes += 64;
				break;
			}
			case Op.Runtime: {
				const operation = ir.a[site]!;
				const start = ir.b[site]!;
				if (operation === DIRECT_EVAL) evaluates = true;
				else if (operation === ARGUMENTS_OBJECT) {
					for (let at = 3; at < ir.c[site]!; at++) {
						const context = ir.operands[start + at]!;
						visits++;
						if (ir.op[context] !== Op.Undefined) mappedArguments.push(context);
					}
				} else if (
					operation === CONTEXT_READ ||
					operation === CONTEXT_SEAL ||
					operation === CONTEXT_RAW ||
					operation === CONTEXT_IN ||
					operation === CONTEXT_SET
				) {
					const key = ir.operands[start + 1]!;
					const slot = ir.op[key] === Op.Number ? ir.constants[ir.a[key]!]! : NaN;
					if (
						operation === CONTEXT_READ ||
						operation === CONTEXT_SEAL ||
						operation === CONTEXT_RAW
					)
						contextReads.push([slot, site]);
					else
						contextWrites.push({
							site,
							slot,
							object: ir.operands[start]!,
							value: ir.operands[start + 2]!,
							assigned: operation === CONTEXT_SET,
						});
				}
				break;
			}
		}
	}
	return {
		captures,
		vectors,
		reads,
		contextReads,
		contextWrites,
		mappedArguments,
		evaluates,
		visits,
		bytes:
			bytes +
			contextReads.length * 32 +
			contextWrites.length * 72 +
			mappedArguments.length * 8,
	};
}

export function buildValueSources(
	analysis: Pick<FamilyAnalysis, "ir" | "readLater">,
): ValueSources {
	const { ir } = analysis;
	return new ValueSources(
		ir,
		hasFamilyFlag(ir, FamilyFlag.phis) ? analysis.readLater("phis") : undefined,
	);
}

/** Settles the queried join and the joins that feed it as a bounded union. */
function gatherSources(
	ir: FamilyIr,
	{ phiStart, phiValues }: PhiIndex,
	root: number,
	joins: Map<number, SourceSet>,
): { visits: number; bytes: number } {
	let visits = 0;
	let bytes = 0;
	const pending = new Set([root]);
	const users = new Map<number, Array<number>>();
	const atoms = new Map<number, ValueSource>();
	const known = new Map<number, Map<number, ValueSource>>();
	const work = new Set<number>();
	const unknown = new Set<number>();
	const saturated = new Set<number>();
	const merge = (into: Map<number, ValueSource>, from: Iterable<ValueSource>) => {
		for (const origin of from) {
			into.set(origin.site, origin);
			if (into.size > SOURCE_ALTERNATIVES) return true;
		}
		return false;
	};
	for (const site of pending) {
		const members = new Map<number, ValueSource>();
		known.set(site, members);
		for (let at = phiStart[site]!; at < phiStart[site + 1]!; at++) {
			visits++;
			const input = checkedReceiver(ir, phiValues[at]!);
			if (phiStart[input] !== phiStart[input + 1]) {
				const cached = joins.get(input);
				if (cached !== undefined) {
					if (cached.unknown) unknown.add(site);
					if (cached.overflow || (!saturated.has(site) && merge(members, cached.members)))
						saturated.add(site);
				} else {
					pending.add(input);
					const next = users.get(input);
					if (next === undefined) users.set(input, [site]);
					else next.push(site);
				}
			} else if (!saturated.has(site)) {
				let origin = atoms.get(input);
				if (origin === undefined) atoms.set(input, (origin = directSource(ir, input)));
				if (origin.kind === "opaque") unknown.add(site);
				else {
					members.set(input, origin);
					if (members.size > SOURCE_ALTERNATIVES) saturated.add(site);
				}
			}
		}
		if (members.size > 0 || saturated.has(site)) work.add(site);
	}
	for (const site of work) {
		work.delete(site);
		const members = known.get(site)!;
		const overflow = saturated.has(site);
		for (const next of users.get(site) ?? EMPTY) {
			visits++;
			if (saturated.has(next)) continue;
			const to = known.get(next)!;
			const before = to.size;
			if (overflow || merge(to, members.values())) saturated.add(next);
			if (before !== to.size || saturated.has(next)) work.add(next);
		}
	}
	for (const [site, members] of known)
		if (members.size === 0 || saturated.has(site)) unknown.add(site);
	for (const site of unknown)
		for (const next of users.get(site) ?? EMPTY) {
			visits++;
			unknown.add(next);
		}
	for (const [site, members] of known) {
		const found = saturated.has(site)
			? OVERFLOW
			: {
					members: [...members.values()].sort((one, other) => one.site - other.site),
					unknown: unknown.has(site),
					overflow: false,
				};
		joins.set(site, found);
		bytes += 64 + found.members.length * 40;
	}
	return { visits, bytes };
}

export const Fate = {
	identity: 1 << 0,
	compares: 1 << 1,
	read: 1 << 2,
	write: 1 << 3,
	computed: 1 << 4,
	iterates: 1 << 5,
	converts: 1 << 6,
	callee: 1 << 7,
	handoff: 1 << 8,
	receiver: 1 << 9,
	returns: 1 << 10,
	throws: 1 << 11,
	suspends: 1 << 12,
	keeps: 1 << 13,
	helper: 1 << 14,
	builtin: 1 << 15,
	nullish: 1 << 16,
	transfer: 1 << 17,
	unknown: 1 << 18,
	operandResult: 1 << 19,
	reenters: 1 << 20,
	constructs: 1 << 21,
	awaits: 1 << 22,
	yields: 1 << 23,
} as const;

// Each filed use puts its fate flags in the low bits and its helper operand contract above them.
const FATE_BITS = 24;
const FATE_MASK = (1 << FATE_BITS) - 1;
if (Object.values(Fate).some((fate) => (fate & ~FATE_MASK) !== 0))
	throw new Error("a fate does not fit below the operand contract of a filed use");

export interface ValueUse {
	readonly site: number;
	readonly slot: OperandSlot;
	readonly flags: number;
	readonly name: string | undefined;
	/** Argument position excludes the callee and receiver, or is -1. */
	readonly argument: number;
	/** The runtime or builtin operand contract, where one applies. */
	readonly operand: number;
}

const A = -1;
const B = -2;
const C = -3;

function helperFlags(operand: number, effects: number): number {
	return (
		((effects & Effect.reenters) === 0 ? 0 : Fate.reenters) |
		((operand & Operand.converts) === 0 ? 0 : Fate.converts) |
		((operand & Operand.keeps) === 0 ? 0 : Fate.keeps) |
		((operand & Operand.returns) === 0 ? 0 : Fate.operandResult) |
		((operand & Operand.calls) === 0 ? 0 : Fate.handoff) |
		((operand & Operand.changes) === 0 ? 0 : Fate.write)
	);
}

function helperOperand(ir: FamilyIr, site: number, op: number, slot: number): number {
	if (op === Op.Runtime) return operandUse(ir.a[site]!, slot - ir.b[site]!);
	if (op === Op.BuiltinCall) return builtinOperandUse(ir.a[site]!, slot - ir.b[site]!);
	if (op === Op.MathCall)
		return ir.fixedBuiltins
			? builtinOperandUse(ir.a[site]!, slot - ir.b[site]!)
			: ANY_OPERAND;
	return 0;
}

function callArgument(ir: FamilyIr, site: number, op: number, slot: number): number {
	if (slot < 0) return -1;
	switch (op) {
		case Op.Call:
		case Op.CallValue:
			return slot - ir.b[site]!;
		case Op.CallMethod:
		case Op.GuardedCallValue:
			return slot - ir.b[site]! - 1;
		case Op.GuardedCallMethod:
			return Math.max(-1, slot - ir.b[site]! - 2);
		default:
			return -1;
	}
}

function suspensionFate(kind: number): number {
	if (kind === Suspension.await) return Fate.awaits;
	if (kind === Suspension.yield || kind === Suspension.delegate) return Fate.yields;
	return 0;
}

function flagsOf(
	ir: FamilyIr,
	site: number,
	op: number,
	slot: number,
	operand: number,
): number {
	const isWrite = writesProperty(op);
	if (isWrite || op === Op.GetNamed || op === Op.GetElement) {
		if (slot === C) return Fate.keeps;
		if (slot === B) return Fate.converts;
		return (
			(isWrite ? Fate.write : Fate.read) |
			(op === Op.GetElement || op === Op.SetElement || op === Op.SetElementSloppy
				? Fate.computed
				: 0)
		);
	}
	if (op >= Op.Add && op <= Op.Ge) return Fate.converts;
	switch (op) {
		case Op.Branch:
		case Op.TypeOf:
		case Op.TypeofIs:
		case Op.Not:
		case Op.IsNullish:
		case Op.IsEmpty:
		case Op.IsCallee:
		case Op.IsBuiltin:
		case Op.Int32Of:
		case Op.OnlyUnit:
			return Fate.identity;
		case Op.StrictEq:
		case Op.StrictNe: {
			const other = (slot === A ? ir.b : ir.a)[site]!;
			return ((kindsByOperation(ir, other) ?? ANY) & Type.object) === 0
				? Fate.identity
				: Fate.identity | Fate.compares;
		}
		case Op.Eq:
		case Op.Ne: {
			const other = (slot === A ? ir.b : ir.a)[site]!;
			return ((kindsByOperation(ir, other) ?? ANY) & ~NULLISH) === 0
				? Fate.identity
				: Fate.identity | Fate.converts;
		}
		case Op.Neg:
		case Op.ToNumber:
		case Op.ToString:
		case Op.BitNot:
			return Fate.converts;
		case Op.PropertyKey:
			return slot === A ? Fate.identity : Fate.converts;
		case Op.CodeUnit:
			return slot === A ? Fate.read | Fate.computed : Fate.identity;
		case Op.PresentElement:
		case Op.UnitElement:
			return slot === A ? Fate.read | Fate.computed : Fate.converts;
		case Op.Jump:
			return Fate.transfer;
		case Op.Return:
			return Fate.returns;
		case Op.Throw:
			return Fate.throws;
		case Op.Await:
			return Fate.suspends | suspensionFate(ir.b[site]!);
		case Op.Suspend:
			return (
				Fate.suspends |
				(slot === ir.b[site]
					? suspensionFate(ir.a[site]! & ((1 << Suspension.kindBits) - 1))
					: 0)
			);
		case Op.Destructure:
			return Fate.iterates;
		case Op.Call:
			return Fate.handoff;
		case Op.CallValue:
			return slot === A ? Fate.callee : Fate.handoff;
		case Op.CallMethod:
			return slot === A
				? Fate.callee
				: slot === ir.b[site]
					? Fate.receiver | Fate.handoff
					: Fate.handoff;
		case Op.GuardedCallValue:
		case Op.GuardedCallMethod:
			if (slot === ir.b[site]) return Fate.callee;
			return op === Op.GuardedCallMethod && slot === ir.b[site]! + 1
				? Fate.receiver | Fate.handoff
				: Fate.handoff;
		case Op.Object:
		case Op.Array:
		case Op.Closure:
		case Op.CaptureStore:
		case Op.ModuleAssign:
		case Op.ModuleInitialize:
		case Op.SetGlobal:
			return Fate.keeps;
		case Op.Runtime: {
			const operation = ir.a[site]!;
			if (operation === REFUSE_NULLISH) return Fate.identity | Fate.nullish | Fate.helper;
			const uses = helperFlags(operand, runtimeEffects(operation));
			if (operation === GET_ITERATOR) return Fate.iterates | Fate.helper | uses;
			if (operation === REQUIRE_THIS || operation === SLOPPY_THIS)
				return Fate.identity | Fate.helper | uses;
			if (operation === DEFINE_FIELD && slot === ir.b[site])
				return Fate.write | Fate.helper | uses;
			if (slot === ir.b[site]) {
				if (CONSTRUCT_RUNTIME.has(operation)) return Fate.constructs | Fate.helper | uses;
				if (CALL_RUNTIME.has(operation)) return Fate.callee | Fate.helper | uses;
			}
			return Fate.helper | uses;
		}
		case Op.MathCall:
		case Op.BuiltinCall:
			return (
				Fate.builtin |
				helperFlags(
					operand,
					op === Op.MathCall && !ir.fixedBuiltins
						? Effect.reenters
						: (BUILTINS[ir.a[site]!]?.effects ?? Effect.reenters),
				)
			);
		default:
			return Fate.unknown;
	}
}

/** Individual operand effects and the SSA names that can carry them forward. */
export class ValueFates {
	readonly #ir: FamilyIr;
	readonly #userStart: Int32Array;
	readonly #users: Int32Array;
	readonly #readTakers: (() => TakerIndex) | undefined;
	#transfers: Pick<TakerIndex, "takers" | "takerStart"> | undefined;
	#rows: Int32Array | undefined;
	#names: Map<number, string> | undefined;
	#longLists: Map<number, Map<number, Array<number>>> | undefined;
	#bytes = 144;

	constructor(ir: FamilyIr, uses: UseIndex, readTakers: (() => TakerIndex) | undefined) {
		this.#ir = ir;
		this.#userStart = uses.userStart.slice();
		this.#users = uses.users.slice();
		this.#bytes += this.#userStart.byteLength + this.#users.byteLength;
		this.#readTakers = readTakers;
	}

	get bytes(): number {
		return this.#bytes;
	}

	*of(value: number): Iterable<ValueUse> {
		const first = this.#userStart[value]!;
		const end = this.#userStart[value + 1]!;
		if (!(first < end)) return;
		const rows = (this.#rows ??= this.#makeRows());
		for (let at = first; at < end; at++) {
			const row = at * 3;
			if (rows[row] === 0) this.#file(value, this.#users[at]!, at, end);
			const flags = rows[row]! & FATE_MASK;
			const slot = rows[row + 1]!;
			yield {
				site: this.#users[at]!,
				slot: slot === A ? "a" : slot === B ? "b" : slot === C ? "c" : { list: slot },
				flags,
				name: (flags & (Fate.read | Fate.write)) === 0 ? undefined : this.#names?.get(at),
				argument: rows[row + 2]!,
				operand: rows[row]! >>> FATE_BITS,
			};
		}
	}

	#makeRows(): Int32Array {
		const rows = new Int32Array(this.#users.length * 3);
		this.#bytes += rows.byteLength;
		observeWork?.("fates.rows", 0, rows.byteLength);
		return rows;
	}

	#file(value: number, site: number, at: number, end: number): void {
		const { op, a, b, c, operands } = this.#ir;
		const code = op[site]!;
		observeWork?.("fates.uses", 1, 0);
		const shape = OPERAND_SHAPE[code]!;
		// The use index lists repeated occurrences in operand order.
		if ((shape & OperandColumn.a) !== 0 && a[site] === value)
			this.#fileSlot(at++, site, code, A);
		if ((shape & OperandColumn.b) !== 0 && b[site] === value)
			this.#fileSlot(at++, site, code, B);
		if ((shape & OperandColumn.c) !== 0 && c[site] === value)
			this.#fileSlot(at++, site, code, C);
		if ((shape & OperandColumn.list) === 0 || at === end || this.#users[at] !== site)
			return;
		const first = b[site]!;
		const length = c[site]!;
		// A remaining occurrence in a one-entry list can only be in that entry.
		if (length === 1) this.#fileSlot(at, site, code, first);
		else if (length > SHORT_LIST) {
			for (const slot of this.#longList(site, first, length).get(value) ?? EMPTY)
				this.#fileSlot(at++, site, code, slot);
		} else {
			for (let slot = first; slot < first + length; slot++)
				if (operands[slot] === value) this.#fileSlot(at++, site, code, slot);
		}
	}

	#fileSlot(at: number, site: number, op: number, slot: number): void {
		const ir = this.#ir;
		const operand = helperOperand(ir, site, op, slot);
		const flags = flagsOf(ir, site, op, slot, operand);
		const name =
			(flags & (Fate.read | Fate.write)) === 0
				? undefined
				: op === Op.Runtime && ir.a[site] === DEFINE_FIELD && slot === ir.b[site]
					? definedFieldName(ir, site)
					: accessedField(ir, site, op);
		if (name !== undefined) {
			(this.#names ??= new Map<number, string>()).set(at, name);
			this.#bytes += 48 + 2 * name.length;
		}
		const rows = this.#rows!;
		const row = at * 3;
		rows[row] = flags | (operand << FATE_BITS);
		rows[row + 1] = slot;
		rows[row + 2] = callArgument(ir, site, op, slot);
	}

	#longList(site: number, first: number, length: number): Map<number, Array<number>> {
		const lists = (this.#longLists ??= new Map<number, Map<number, Array<number>>>());
		const known = lists.get(site);
		if (known !== undefined) return known;
		const { operands } = this.#ir;
		const slots = new Map<number, Array<number>>();
		for (let slot = first; slot < first + length; slot++) {
			const value = operands[slot]!;
			const positions = slots.get(value);
			if (positions === undefined) slots.set(value, [slot]);
			else positions.push(slot);
		}
		lists.set(site, slots);
		const bytes = 64 + slots.size * 64 + length * 8;
		this.#bytes += bytes;
		observeWork?.("fates.uses", length, bytes);
		return slots;
	}

	count(value: number): number {
		return this.#userStart[value + 1]! - this.#userStart[value]!;
	}

	onlySite(value: number): number | undefined {
		return this.count(value) === 1 ? this.#users[this.#userStart[value]!] : undefined;
	}

	takers(value: number): Int32Array {
		if (this.#readTakers === undefined) return NO_TAKERS;
		let transfers = this.#transfers;
		if (transfers === undefined) {
			const { takers, takerStart } = this.#readTakers();
			transfers = this.#transfers = {
				takers: takers.slice(),
				takerStart: takerStart.slice(),
			};
			const bytes = takers.byteLength + takerStart.byteLength;
			this.#bytes += bytes;
			observeWork?.("fates.transfers", 0, bytes);
		}
		const { takers, takerStart } = transfers;
		return takers.length === 0
			? takers
			: takers.subarray(takerStart[value], takerStart[value + 1]);
	}
}

export function buildValueFates(
	analysis: Pick<FamilyAnalysis, "ir" | "uses" | "readLater">,
): ValueFates {
	const { ir, uses } = analysis;
	const transfers =
		hasFamilyFlag(ir, FamilyFlag.phis) || hasFamilyFlag(ir, FamilyFlag.suspend);
	return new ValueFates(ir, uses, transfers ? analysis.readLater("takers") : undefined);
}

interface CapturingFamily {
	readonly name: string;
	readonly owner: string | null;
	readonly ir: FamilyIr;
}

interface DeclarationWrite<Family> {
	readonly body: Family;
	readonly object: number;
	readonly value: number;
}

interface ContextRoot<Family> {
	readonly body: Family;
	readonly site: number;
}

/** Joins capture reads to the maker's stores without retaining another family's answers in SSA. */
export class DeclarationCaptures<Family extends CapturingFamily> {
	readonly #families: ReadonlyMap<string, Family>;
	readonly #sources: (body: Family) => ValueSources;
	readonly #writes = new Map<
		Family,
		Map<string, ReadonlyArray<DeclarationWrite<Family>>>
	>();
	#reads: Map<Family, Map<string, Array<readonly [Family, number]>>> | undefined;
	#contexts:
		| Map<Family, Map<number, ReadonlyArray<ContextRoot<Family>> | undefined>>
		| undefined;

	constructor(
		families: ReadonlyMap<string, Family>,
		sources: (body: Family) => ValueSources,
	) {
		this.#families = families;
		this.#sources = sources;
	}

	writes(body: Family, binding: string): ReadonlyArray<DeclarationWrite<Family>> {
		const owner = body.owner === null ? undefined : this.#families.get(body.owner);
		if (owner === undefined) return EMPTY;
		let bindings = this.#writes.get(owner);
		if (bindings === undefined)
			this.#writes.set(
				owner,
				(bindings = new Map<string, ReadonlyArray<DeclarationWrite<Family>>>()),
			);
		const known = bindings.get(binding);
		if (known !== undefined) return known;
		const values = new Set<number>();
		const found: Array<DeclarationWrite<Family>> = [];
		for (const { vector, value } of this.#sources(owner).captures(binding)) {
			if (values.has(value)) continue;
			values.add(value);
			found.push({ body: owner, object: vector, value });
		}
		bindings.set(binding, found);
		return found;
	}

	/** All possible allocations, treating a copied loop context as part of the same root. */
	contexts(body: Family, value: number): ReadonlyArray<ContextRoot<Family>> | undefined {
		const contexts = (this.#contexts ??= new Map<
			Family,
			Map<number, ReadonlyArray<ContextRoot<Family>> | undefined>
		>());
		let known = contexts.get(body);
		if (known === undefined)
			contexts.set(
				body,
				(known = new Map<number, ReadonlyArray<ContextRoot<Family>> | undefined>()),
			);
		if (known.has(value)) return known.get(value);
		const roots = this.#findContexts(body, value);
		known.set(value, roots);
		return roots;
	}

	#findContexts(
		body: Family,
		site: number,
	): ReadonlyArray<ContextRoot<Family>> | undefined {
		const { ir } = body;
		if (ir.op[site] === Op.Runtime && ir.a[site] === CONTEXT_NEW) return [{ body, site }];
		const roots: Array<ContextRoot<Family>> = [];
		const pending: Array<ContextRoot<Family>> = [{ body, site }];
		const visited = new Map<Family, Set<number>>();
		for (const { body, site } of pending) {
			const { ir } = body;
			let seen = visited.get(body);
			if (seen === undefined) visited.set(body, (seen = new Set()));
			if (seen.has(site)) continue;
			seen.add(site);
			const op = ir.op[site];
			if (op === Op.Runtime && ir.a[site] === CONTEXT_NEW) roots.push({ body, site });
			else if (op === Op.Runtime && ir.a[site] === CONTEXT_COPY)
				pending.push({ body, site: ir.operands[ir.b[site]!]! });
			else if (op === Op.CaptureRead) {
				const stores = this.writes(body, ir.bindings[ir.a[site]!]!);
				if (stores.length === 0 || pending.length + stores.length > CONTEXT_ROOT_WORK)
					return undefined;
				for (const store of stores) pending.push({ body: store.body, site: store.value });
			} else if (op === Op.Phi) {
				const found = this.#sources(body).of(site);
				if (
					found.unknown ||
					found.overflow ||
					found.members.length === 0 ||
					pending.length + found.members.length > CONTEXT_ROOT_WORK
				)
					return undefined;
				for (const source of found.members) pending.push({ body, site: source.site });
			} else return undefined;
			if (pending.length > CONTEXT_ROOT_WORK) return undefined;
		}
		return roots.length === 0 ? undefined : roots;
	}

	reads(owner: Family, binding: string): ReadonlyArray<readonly [Family, number]> {
		if (this.#reads === undefined) {
			this.#reads = new Map();
			for (const body of this.#families.values()) {
				const maker = body.owner === null ? undefined : this.#families.get(body.owner);
				if (maker === undefined || lacksFamilyFlag(body.ir, FamilyFlag.captureReads))
					continue;
				const sources = this.#sources(body);
				for (const site of sources.captureReads) {
					const binding = body.ir.bindings[body.ir.a[site]!]!;
					let names = this.#reads.get(maker);
					if (names === undefined)
						this.#reads.set(
							maker,
							(names = new Map<string, Array<readonly [Family, number]>>()),
						);
					const reads = names.get(binding);
					if (reads === undefined) names.set(binding, [[body, site]]);
					else reads.push([body, site]);
				}
			}
		}
		return this.#reads.get(owner)?.get(binding) ?? EMPTY;
	}
}

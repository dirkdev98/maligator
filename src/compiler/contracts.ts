import { OptionalRevisits } from "./analysis.ts";
import type { FamilyAnalysis } from "./analysis.ts";
import { builtinOperandUse, builtinResultIsFresh } from "./builtins.ts";
import type { Origin } from "./calls.ts";
import { effectsOf } from "./effects.ts";
import { writesProperty } from "./fields.ts";
import {
	definesValue,
	forEachValueOperand,
	indexPhis,
	Op,
	savedOperands,
	savedValue,
} from "./ir.ts";
import type { FamilyIr, OperandSlot } from "./ir.ts";
import { CONTRACT_CHECK_WORK, CONTRACT_WORK } from "./limits.ts";
import {
	ANY_OPERAND,
	Effect,
	Operand,
	operandUse,
	resultIsFresh,
	runtime,
	UNKNOWN,
} from "./runtime-operations.ts";
import type { ValueFates } from "./value-answers.ts";
import { ANY, NULLISH, PRIMITIVE, Type } from "./value-types.ts";

export interface ContractResult {
	/** Directly returned incoming values, as a 32-bit mask starting with the receiver. */
	readonly returns: number;
	/** Other incoming aliases cannot be excluded. */
	readonly returnsUnknown?: true;
	/** Every normal result is a newly made object without any other holder at return. */
	readonly fresh?: true;
}

export interface ContractCallee {
	readonly origins: ReadonlyArray<Origin>;
	readonly constructs?: true;
	/** At least one of these dispatches feeds another operation. */
	readonly resultUsed?: true;
	/** Both indices start with the receiver. The last incoming index can represent extra arguments. */
	readonly hands: ReadonlyArray<readonly [parameter: number, position: number]>;
}

export interface FamilyContract extends ContractResult {
	/** Effects of the body's own operations. A call still needs its entry check and roots. */
	readonly effects: number;
	/** An operation can run code the callee edges do not name. */
	readonly open?: true;
	/** Local uses of incoming values, starting with the receiver. */
	readonly operands: ReadonlyArray<number>;
	/** Uses of any argument past the formal parameter vector. */
	readonly extra: number;
	readonly callees: ReadonlyArray<ContractCallee>;
	/** An ordinary function's result when used as a constructor. */
	readonly constructed?: ContractResult;
}

/** Complete declaration-scope origins for the dispatch at this site. */
export type ContractOrigins = (
	ir: FamilyIr,
	site: number,
	revisits: OptionalRevisits,
) => ReadonlyArray<Origin> | undefined;

export interface ContractIssue {
	readonly field: keyof FamilyContract | "quota";
	readonly site?: number;
	readonly operand?: number;
}

export interface ContractWork {
	readonly family: string;
	readonly phase: "derive" | "check";
	readonly visits: number;
	readonly outcome: "complete" | "quota" | "rejected";
}

let observer: ((work: ContractWork) => void) | undefined;

export function observeContracts(
	observe: ((work: ContractWork) => void) | undefined,
): void {
	observer = observe;
}

const REQUIRE_THIS = runtime("requireThis");
const SLOPPY_THIS = runtime("sloppyThis");
const ARGUMENTS_OBJECT = runtime("argumentsObject");
const DEFINE_FIELD = runtime("defineField");
const DEFINE_PRIVATE = runtime("definePrivate");
const STORE_PRIVATE = runtime("storePrivate");
const INIT_CONTEXT = runtime("initializeContext");
const ASSIGN_CONTEXT = runtime("assignContext");
const APPEND = runtime("arrayAppend");
const CONSTRUCT = runtime("construct");
const DIRECT_EVAL = runtime("directEval");

const LEAKS = 1;
const RETURNED = 2;
const INSPECTS = 4;
const OUTSIDE = -1;

interface UseRow {
	readonly mask: number;
	readonly reach?: number;
	readonly holder?: number;
	readonly result?: true;
}

const UNUSED: UseRow = { mask: 0 };
const PUBLISHED: UseRow = { mask: Operand.keeps, reach: LEAKS };
const OPAQUE: UseRow = { mask: ANY_OPERAND, reach: LEAKS | INSPECTS };
const RETURN: UseRow = { mask: Operand.returns, reach: RETURNED };
const HAND: UseRow = { mask: 0, reach: LEAKS | INSPECTS };
const CALLEE: UseRow = { mask: Operand.calls, reach: LEAKS | INSPECTS };

function incoming(ir: FamilyIr, site: number): number | undefined {
	if (ir.op[site] === Op.Param) return ir.a[site]! + 1;
	if (ir.op[site] === Op.This) return 0;
	return undefined;
}

function freshObject(ir: FamilyIr, site: number): boolean {
	switch (ir.op[site]) {
		case Op.Array:
		case Op.Object:
		case Op.Rest:
		case Op.Closure:
			return true;
		case Op.Runtime:
			return resultIsFresh(ir.a[site]!);
		case Op.BuiltinCall:
			return builtinResultIsFresh(ir.a[site]!);
		default:
			return false;
	}
}

function localHolder(ir: FamilyIr, site: number): boolean {
	return ir.op[site] === Op.Captures || freshObject(ir, site);
}

function isNamed(op: number): boolean {
	return op === Op.GetNamed || op === Op.SetNamed || op === Op.SetNamedSloppy;
}

function isTransfer(op: number): boolean {
	return op === Op.Jump || op === Op.Branch || op === Op.Check;
}

function isKnownDataName(ir: FamilyIr, root: number, key: number): boolean {
	const name = ir.names[key];
	if (ir.op[root] === Op.Object)
		return (
			ir.literals[ir.a[root]!]!.every(({ kind }) => kind === "data") &&
			ir.literals[ir.a[root]!]!.some((property) => property.name === name)
		);
	return (
		name === "length" &&
		(ir.op[root] === Op.Rest ||
			(ir.op[root] === Op.Runtime && ir.a[root] === ARGUMENTS_OBJECT))
	);
}

function isDataIdentity(op: number): boolean {
	return (
		isTransfer(op) ||
		op === Op.Return ||
		op === Op.StrictEq ||
		op === Op.StrictNe ||
		op === Op.TypeOf ||
		op === Op.TypeofIs ||
		op === Op.Not ||
		op === Op.IsNullish ||
		op === Op.IsEmpty ||
		op === Op.IsCallee
	);
}

function dispatch(ir: FamilyIr, site: number): boolean {
	switch (ir.op[site]) {
		case Op.Call:
		case Op.CallValue:
		case Op.CallMethod:
		case Op.GuardedCallValue:
		case Op.GuardedCallMethod:
			return true;
		case Op.Runtime:
			return ir.a[site] === CONSTRUCT;
		default:
			return false;
	}
}

/** The dispatch row uses call coordinates: -1 is the callee and -2 is metadata. */
function positionOf(ir: FamilyIr, site: number, slot: OperandSlot): number {
	if (typeof slot === "string") return -1;
	const offset = slot.list - ir.b[site]!;
	switch (ir.op[site]) {
		case Op.CallMethod:
			return offset;
		case Op.GuardedCallValue:
			return offset === 0 ? -1 : offset;
		case Op.GuardedCallMethod:
			return offset - 1;
		case Op.Runtime:
			return offset === 0 ? -1 : offset === 1 ? -2 : offset - 1;
		default:
			return offset + 1;
	}
}

function literalContents(ir: FamilyIr, site: number): number | undefined {
	if (ir.op[site] === Op.Rest) return ir.a[site]!;
	if (ir.op[site] === Op.Runtime && ir.a[site] === ARGUMENTS_OBJECT) return 0;
	return undefined;
}

function dynamicBindings(ir: FamilyIr, site: number): boolean {
	return ir.op[site] === Op.Runtime && ir.a[site] === DIRECT_EVAL;
}

/** A row describes direct uses and when they expose a holder's contents to other operations. */
function useRow(
	ir: FamilyIr,
	site: number,
	slot: OperandSlot,
	own: boolean,
	known: boolean,
	types: Uint8Array,
	operand?: number,
): UseRow {
	const op = ir.op[site]!;
	if (dispatch(ir, site)) {
		const position = positionOf(ir, site, slot);
		return position === -2 ? UNUSED : position === -1 ? CALLEE : known ? HAND : OPAQUE;
	}
	if (op === Op.Return)
		return slot === "a" ? (ir.async || ir.generator ? PUBLISHED : RETURN) : PUBLISHED;
	if (op === Op.Throw) return OPAQUE;
	if (op === Op.Await || op === Op.Suspend || op === Op.Destructure) return OPAQUE;
	if (isNamed(op) || op === Op.GetElement || writesProperty(op)) {
		if (slot === "a")
			return {
				mask: writesProperty(op) ? Operand.changes : Operand.reads,
				reach: own ? (writesProperty(op) ? 0 : INSPECTS) : LEAKS | INSPECTS,
			};
		if (slot === "b") return { mask: Operand.converts, reach: LEAKS | INSPECTS };
		return own
			? { mask: 0, holder: ir.a[site]! }
			: { mask: Operand.keeps, reach: LEAKS | INSPECTS };
	}
	if (
		(op >= Op.Add && op <= Op.Ge) ||
		op === Op.Neg ||
		op === Op.BitNot ||
		op === Op.ToNumber ||
		op === Op.ToString ||
		(op === Op.PropertyKey && slot === "b") ||
		((op === Op.Eq || op === Op.Ne) &&
			(types[(slot === "a" ? ir.b : ir.a)[site]!]! & ~NULLISH) !== 0)
	)
		return { mask: Operand.converts, reach: LEAKS | INSPECTS };
	if (op === Op.Object || op === Op.Array || op === Op.Closure)
		return { mask: 0, holder: site };
	if (op === Op.CaptureStore)
		return slot === "b" ? { mask: 0, holder: ir.c[site]! } : UNUSED;
	if (op === Op.ModuleInitialize || op === Op.ModuleAssign || op === Op.SetGlobal)
		return PUBLISHED;
	if (op === Op.CodeUnit || op === Op.UnitElement || op === Op.PresentElement)
		return slot === "a"
			? { mask: Operand.reads, reach: op === Op.CodeUnit ? 0 : LEAKS | INSPECTS }
			: op === Op.CodeUnit
				? UNUSED
				: { mask: Operand.converts, reach: LEAKS | INSPECTS };
	if (op === Op.Runtime || op === Op.BuiltinCall || op === Op.MathCall) {
		const operation = ir.a[site]!;
		const start = ir.b[site]!;
		if (typeof slot === "string") return OPAQUE;
		const position = slot.list - start;
		if (op === Op.Runtime) {
			if (operation === REQUIRE_THIS || operation === SLOPPY_THIS)
				return { mask: 0, result: true };
			if (
				position === 2 &&
				(operation === INIT_CONTEXT ||
					operation === ASSIGN_CONTEXT ||
					operation === DEFINE_PRIVATE ||
					operation === STORE_PRIVATE)
			)
				return { mask: 0, holder: ir.operands[start]! };
			if (operation === ARGUMENTS_OBJECT && position !== 1)
				return { mask: 0, holder: site };
			if (position > 0 && operation === APPEND)
				return { mask: 0, holder: ir.operands[start]! };
		}
		const mask =
			operand ??
			(op === Op.Runtime
				? operandUse(operation, position)
				: op === Op.MathCall && !ir.fixedBuiltins
					? ANY_OPERAND
					: builtinOperandUse(operation, position));
		if (mask === ANY_OPERAND) return OPAQUE;
		return {
			mask: mask & ~Operand.returns,
			reach:
				((mask & (Operand.keeps | Operand.calls | Operand.converts)) !== 0 ? LEAKS : 0) |
				((mask & (Operand.reads | Operand.changes | Operand.calls | Operand.converts)) !==
				0
					? INSPECTS
					: 0),
			...((mask & Operand.returns) !== 0 && definesValue(op) ? { result: true } : {}),
		};
	}
	if (isDataIdentity(op) || op === Op.PropertyKey || op === Op.Eq || op === Op.Ne)
		return UNUSED;
	return OPAQUE;
}

function directMutation(ir: FamilyIr, site: number): number | undefined {
	if (writesProperty(ir.op[site]!)) return ir.a[site]!;
	if (
		ir.op[site] === Op.Runtime &&
		(ir.a[site] === APPEND ||
			ir.a[site] === DEFINE_FIELD ||
			ir.a[site] === DEFINE_PRIVATE ||
			ir.a[site] === STORE_PRIVATE)
	)
		return ir.operands[ir.b[site]!]!;
	return undefined;
}

function localWrite(
	ir: FamilyIr,
	roots: ReadonlySet<number>,
	reach: (root: number) => number,
): boolean {
	return (
		roots.size > 0 &&
		!roots.has(OUTSIDE) &&
		[...roots].every(
			(root) =>
				incoming(ir, root) !== undefined ||
				(localHolder(ir, root) && (reach(root) & (LEAKS | RETURNED)) === 0),
		)
	);
}

/** Control transfers use barriers in effectsOf so that dead-code elimination keeps them. */
function effectRow(
	ir: FamilyIr,
	site: number,
	types: Uint8Array,
	own: boolean,
	known: boolean,
) {
	const op = ir.op[site]!;
	if (isTransfer(op) || op === Op.Return) return 0;
	if (op === Op.Throw) return Effect.throws;
	if (known) {
		// Looking up the prototype for construction precedes entering the compiled callee.
		return op === Op.Runtime
			? Effect.reads | Effect.throws | Effect.collects | Effect.reenters
			: 0;
	}
	if (op === Op.PropertyKey && (types[ir.b[site]!]! & Type.object) === 0)
		return Effect.throws | Effect.collects;
	if (
		(op === Op.Eq || op === Op.Ne) &&
		((types[ir.a[site]!]! & ~NULLISH) === 0 || (types[ir.b[site]!]! & ~NULLISH) === 0)
	)
		return 0;
	const effects = effectsOf(ir, site, {
		isPrimitive: (value) => ((types[value] || ANY) & ~PRIMITIVE) === 0,
		mayBeString: (value) => ((types[value] || ANY) & Type.string) !== 0,
		isOwnData: () => own,
	});
	const unary =
		op === Op.Neg || op === Op.BitNot || op === Op.ToNumber || op === Op.ToString;
	const binary = op >= Op.Add && op <= Op.Ne;
	const cannotConvertObject = (value: number) =>
		((types[value] || ANY) & Type.object) === 0;
	return (unary || binary) &&
		cannotConvertObject(ir.a[site]!) &&
		(!binary || cannotConvertObject(ir.b[site]!))
		? effects & ~Effect.reenters
		: effects;
}

interface ResultState {
	count: number;
	returns: number;
	unknown: boolean;
	fresh: boolean;
}

function resultAnswer({ count, returns, unknown, fresh }: ResultState): ContractResult {
	return {
		returns,
		...(unknown ? { returnsUnknown: true } : {}),
		...(count > 0 && fresh ? { fresh: true } : {}),
	};
}

function conservative(ir: FamilyIr): FamilyContract {
	return {
		effects: UNKNOWN,
		open: true,
		operands: Array.from({ length: ir.params + 1 }, () => ANY_OPERAND),
		extra: ANY_OPERAND,
		returns: 0,
		returnsUnknown: true,
		callees: [],
		...(ir.constructible && ir.classConstructor === undefined
			? { constructed: { returns: 0, returnsUnknown: true } }
			: {}),
	};
}

function bodyCost(ir: FamilyIr): number {
	return ir.length + ir.operands.length + ir.params;
}

class ContractBudget extends OptionalRevisits {
	exhausted = false;

	override spend(visits = 1): boolean {
		const paid = super.spend(visits);
		this.exhausted ||= !paid;
		return paid;
	}
}

interface Edge {
	callee: ContractCallee;
	resultUsed: boolean;
	hands: Map<number, Set<number>>;
}

function forwardNames(
	fates: ValueFates,
	root: number,
	budget: OptionalRevisits,
): ReadonlySet<number> | undefined {
	const names = new Set([root]);
	for (const value of names) {
		const next = fates.takers(value);
		if (!budget.spend(next.length)) return undefined;
		for (const alias of next) names.add(alias);
	}
	return names;
}

const OUTSIDE_ROOTS: ReadonlySet<number> = new Set([OUTSIDE]);

/** Derives the local terms of a call-graph contract from the revision owned by analysis. */
export function deriveFamilyContract(
	analysis: FamilyAnalysis,
	resolve?: ContractOrigins,
): FamilyContract {
	const { ir } = analysis;
	const budget = new ContractBudget(CONTRACT_WORK);
	const report = (outcome: ContractWork["outcome"]) =>
		observer?.({
			family: ir.name,
			phase: "derive",
			visits: CONTRACT_WORK - budget.left,
			outcome,
		});
	if (ir.params >= 32 || !budget.spend(bodyCost(ir))) {
		report("quota");
		return conservative(ir);
	}
	const contract = derive(analysis, budget, resolve);
	report(contract === undefined ? "quota" : "complete");
	return contract ?? conservative(ir);
}

function derive(
	analysis: FamilyAnalysis,
	budget: ContractBudget,
	resolve: ContractOrigins | undefined,
): FamilyContract | undefined {
	const { ir, types } = analysis;
	const sourceRoots = new Map<number, ReadonlySet<number>>();
	const bases = (value: number): ReadonlySet<number> => {
		const previous = sourceRoots.get(value);
		if (previous !== undefined) return previous;
		const set = analysis.sources.of(value, budget);
		if (set === undefined) return OUTSIDE_ROOTS;
		const roots = new Set(set.members.map(({ site }) => site));
		if (set.unknown || set.overflow || roots.size === 0) roots.add(OUTSIDE);
		sourceRoots.set(value, roots);
		return roots;
	};

	const operandMasks = new Array<number>(ir.params + 2).fill(0);
	const extra = operandMasks.length - 1;
	const own = new Set<number>();
	let evaluates = false;
	const calls = new Map<number, Edge>();
	const edges = new Map<string, Edge>();
	const roots = new Map<number, { mask: number; reach: number; holders: Set<number> }>();
	for (let site = 0; site < ir.length; site++) {
		const op = ir.op[site]!;
		evaluates ||= dynamicBindings(ir, site);
		if (incoming(ir, site) !== undefined || localHolder(ir, site))
			roots.set(site, { mask: 0, reach: 0, holders: new Set() });
		if (dispatch(ir, site)) {
			const origins = resolve?.(ir, site, budget);
			if (origins === undefined || origins.length === 0) continue;
			const names = [...new Set(origins)].sort();
			const constructs = op === Op.Runtime;
			const key = JSON.stringify([constructs, names]);
			let edge = edges.get(key);
			if (edge === undefined) {
				edge = {
					callee: {
						origins: names,
						...(constructs ? { constructs: true } : {}),
						hands: [],
					},
					resultUsed: false,
					hands: new Map(),
				};
				edges.set(key, edge);
			}
			edge.resultUsed ||= analysis.fates.count(site) !== 0;
			calls.set(site, edge);
		}
	}
	if (evaluates) operandMasks.fill(ANY_OPERAND);
	const fates = roots.size === 0 ? undefined : analysis.fates;
	for (const root of roots.keys()) {
		if (
			evaluates ||
			(ir.op[root] !== Op.Object && literalContents(ir, root) === undefined)
		)
			continue;
		const aliases = forwardNames(fates!, root, budget);
		if (aliases === undefined) return undefined;
		const named: Array<number> = [];
		let safe = true;
		for (const alias of aliases) {
			if (!budget.spend(fates!.count(alias))) return undefined;
			for (const { site, slot } of fates!.of(alias)) {
				const op = ir.op[site]!;
				if (isDataIdentity(op)) continue;
				if (
					isNamed(op) &&
					ir.op[root] === Op.Object &&
					!budget.spend(ir.literals[ir.a[root]!]!.length)
				)
					return undefined;
				if (
					!isNamed(op) ||
					slot !== "a" ||
					!isKnownDataName(ir, root, ir.b[site]!) ||
					(writesProperty(op) && ir.op[root] !== Op.Object) ||
					!bases(ir.a[site]!).has(root) ||
					bases(ir.a[site]!).size !== 1
				)
					safe = false;
				else named.push(site);
			}
		}
		if (safe) for (const site of named) own.add(site);
	}

	for (const [root, row] of roots) {
		const parameter = incoming(ir, root);
		const pending = new Set([root]);
		for (const alias of pending) {
			const takers = fates!.takers(alias);
			if (!budget.spend(takers.length + fates!.count(alias))) return undefined;
			for (const taker of takers) pending.add(taker);
			for (const { site, slot, operand } of fates!.of(alias)) {
				const edge = calls.get(site);
				const use = useRow(
					ir,
					site,
					slot,
					own.has(site),
					edge !== undefined,
					types,
					operand,
				);
				row.mask |= use.mask;
				row.reach |= use.reach ?? 0;
				if (use.result) pending.add(site);
				if (use.holder !== undefined) {
					const holders = bases(use.holder);
					if (!budget.spend(holders.size)) return undefined;
					for (const holder of holders) {
						if (roots.has(holder) && localHolder(ir, holder)) row.holders.add(holder);
						else {
							row.reach |= LEAKS;
							row.mask |= Operand.keeps;
						}
					}
				}
				if (edge !== undefined && parameter !== undefined) {
					const position = positionOf(ir, site, slot);
					if (position >= 0) {
						const input = Math.min(parameter, extra);
						let positions = edge.hands.get(input);
						if (positions === undefined) edge.hands.set(input, (positions = new Set()));
						positions.add(position);
					}
				}
			}
		}
	}

	const reach = new Map<number, number>();
	for (const [root, row] of roots) {
		let mask = row.mask;
		let escapes = evaluates ? LEAKS | INSPECTS : row.reach;
		const holders = new Set(row.holders);
		for (const holder of holders) {
			const next = roots.get(holder)!;
			if (!budget.spend(1 + next.holders.size)) return undefined;
			if (next.reach !== 0) {
				escapes |= LEAKS;
				mask |= (next.reach & INSPECTS) !== 0 ? ANY_OPERAND : Operand.keeps;
			}
			for (const parent of next.holders) holders.add(parent);
		}
		reach.set(root, escapes);
		const parameter = incoming(ir, root);
		if (parameter !== undefined) operandMasks[Math.min(parameter, extra)]! |= mask;
		const from = literalContents(ir, root);
		if (from !== undefined && escapes !== 0) {
			const contents =
				(escapes & INSPECTS) !== 0 || mask === ANY_OPERAND ? ANY_OPERAND : Operand.keeps;
			for (let at = from + 1; at <= extra; at++) operandMasks[at]! |= contents;
		}
	}

	const suspended = ir.async === true || ir.generator === true;
	if (suspended) for (let at = 0; at <= extra; at++) operandMasks[at]! |= Operand.keeps;
	let effects = suspended ? UNKNOWN : 0;
	let open = suspended;
	const result: ResultState = { count: 0, returns: 0, unknown: false, fresh: true };
	const constructed: ResultState = { ...result };
	for (let site = 0; site < ir.length; site++) {
		let row = effectRow(ir, site, types, own.has(site), calls.has(site));
		const object = directMutation(ir, site);
		if (
			object !== undefined &&
			localWrite(ir, bases(object), (root) => reach.get(root) ?? LEAKS)
		)
			row &= ~Effect.writes;
		effects |= row;
		open ||= (row & Effect.reenters) !== 0;
		if (ir.op[site] !== Op.Return || suspended) continue;
		const roots = bases(ir.a[site]!);
		const kinds = types[ir.a[site]!] || ANY;
		let aliases = 0;
		let unknown = false;
		let fresh = kinds === Type.object;
		for (const source of roots) {
			const parameter = incoming(ir, source);
			if (parameter !== undefined && parameter < 32) aliases |= 1 << parameter;
			else if (
				source === OUTSIDE ||
				(!freshObject(ir, source) && ((types[source] || ANY) & Type.object) !== 0)
			)
				unknown = true;
			fresh &&= freshObject(ir, source) && ((reach.get(source) ?? LEAKS) & LEAKS) === 0;
		}
		const record = (state: ResultState, construct: boolean) => {
			state.count++;
			state.returns |= aliases;
			state.unknown ||= unknown;
			state.fresh &&= fresh;
			if (construct && (kinds & ~Type.object) !== 0) {
				state.returns |= 1;
				operandMasks[0]! |= Operand.returns;
				if (ir.classConstructor === "derived") state.unknown = true;
			}
		};
		record(result, ir.classConstructor !== undefined);
		if (ir.constructible && ir.classConstructor === undefined) record(constructed, true);
	}
	if (budget.exhausted) return undefined;
	return {
		effects,
		...(open ? { open: true } : {}),
		operands: operandMasks.slice(0, extra),
		extra: operandMasks[extra]!,
		...resultAnswer(result),
		...(ir.constructible && ir.classConstructor === undefined
			? { constructed: resultAnswer(constructed) }
			: {}),
		callees: [...edges.values()].map(({ callee, hands, resultUsed }) => ({
			...callee,
			...(resultUsed ? { resultUsed: true } : {}),
			hands: [...hands]
				.sort(([left], [right]) => left - right)
				.flatMap(([parameter, positions]) =>
					[...positions]
						.sort((a, b) => a - b)
						.map((position) => [parameter, position] as const),
				),
		})),
	};
}

const CHECK_LIMIT = new Error("family contract check quota");

/** Checks an upper bound against raw body operands and independently reconstructed transfers. */
export function checkFamilyContract(
	analysis: FamilyAnalysis,
	contract: FamilyContract,
	resolve?: ContractOrigins,
): ReadonlyArray<ContractIssue> {
	const { ir } = analysis;
	const generalResult = (result: ContractResult | undefined) =>
		result?.returnsUnknown === true && !result.fresh;
	const ordinaryConstructor = ir.constructible && ir.classConstructor === undefined;
	if (
		contract.effects === UNKNOWN &&
		contract.open &&
		contract.extra === ANY_OPERAND &&
		contract.operands.length === ir.params + 1 &&
		contract.operands.every((mask) => mask === ANY_OPERAND) &&
		generalResult(contract) &&
		(!ordinaryConstructor || generalResult(contract.constructed)) &&
		contract.callees.length === 0
	) {
		observer?.({ family: ir.name, phase: "check", visits: 0, outcome: "complete" });
		return [];
	}
	if (ir.params >= 32 || bodyCost(ir) > CONTRACT_WORK) {
		observer?.({ family: ir.name, phase: "check", visits: 0, outcome: "rejected" });
		return [{ field: "quota" }];
	}
	let visits = bodyCost(ir);
	const charge = (steps = 1) => {
		visits += steps;
		if (visits > CONTRACT_CHECK_WORK) throw CHECK_LIMIT;
	};
	try {
		const issues = audit(analysis, contract, resolve, charge);
		observer?.({
			family: ir.name,
			phase: "check",
			visits,
			outcome: issues.length === 0 ? "complete" : "rejected",
		});
		return issues;
	} catch (error) {
		if (error !== CHECK_LIMIT) throw error;
		observer?.({ family: ir.name, phase: "check", visits, outcome: "quota" });
		return [{ field: "quota" }];
	}
}

function audit(
	{ ir, types }: FamilyAnalysis,
	contract: FamilyContract,
	resolve: ContractOrigins | undefined,
	charge: (steps?: number) => void,
): ReadonlyArray<ContractIssue> {
	const issues: Array<ContractIssue> = [];
	const refused = new Set<string>();
	const fail = (field: ContractIssue["field"], site?: number, operand?: number) => {
		const key = `${field}/${operand ?? ""}`;
		if (refused.has(key)) return;
		refused.add(key);
		issues.push({
			field,
			...(site === undefined ? {} : { site }),
			...(operand === undefined ? {} : { operand }),
		});
	};
	const verifyUse = (parm: number, mask: number, site?: number) => {
		if (parm >= contract.operands.length) {
			if ((mask & ~contract.extra) !== 0) fail("extra", site, parm);
		} else if ((mask & ~contract.operands[parm]!) !== 0) fail("operands", site, parm);
	};
	if (contract.operands.length !== ir.params + 1) fail("operands");

	const { phiStart, phiValues } = indexPhis(ir);
	const saved = savedOperands(ir);
	const inputs = new Map<number, Array<{ site: number; slot: OperandSlot }>>();
	const forwarded = new Map<number, Array<number>>();
	const calls = new Map<number, ContractCallee>();
	const budget = new OptionalRevisits(CONTRACT_WORK);
	budget.spend(bodyCost(ir));
	let evaluates = false;
	for (let site = 0; site < ir.length; site++) {
		evaluates ||= dynamicBindings(ir, site);
		if (dispatch(ir, site)) {
			const origins = resolve?.(ir, site, budget);
			if (origins !== undefined && origins.length > 0) {
				const targets = new Set(origins);
				const edge = contract.callees.find((candidate) => {
					charge();
					if (
						(candidate.constructs === true) !== (ir.op[site] === Op.Runtime) ||
						candidate.origins.length !== targets.size
					)
						return false;
					charge(candidate.origins.length + targets.size);
					return (
						new Set(candidate.origins).size === targets.size &&
						candidate.origins.every((origin) => targets.has(origin))
					);
				});
				if (edge === undefined) fail("callees", site);
				else calls.set(site, edge);
			}
		}
		forEachValueOperand(ir, site, (value, slot) => {
			const locations = inputs.get(value);
			const location = { site, slot };
			if (locations === undefined) inputs.set(value, [location]);
			else locations.push(location);
			const row = useRow(ir, site, slot, false, calls.has(site), types);
			if (row.result) {
				const predecessors = forwarded.get(site);
				if (predecessors === undefined) forwarded.set(site, [value]);
				else predecessors.push(value);
			}
		});
	}

	for (const [site, edge] of calls)
		if (!edge.resultUsed && inputs.has(site)) fail("callees", site);

	const originsOf = (allowResults: boolean) => {
		const known = new Map<number, ReadonlySet<number>>();
		return (value: number): ReadonlySet<number> => {
			const answer = known.get(value);
			if (answer !== undefined) return answer;
			const work = new Set([value]);
			const leaves = new Set<number>();
			for (const candidate of work) {
				charge();
				if (ir.op[candidate] === Op.Phi) {
					charge(phiStart[candidate + 1]! - phiStart[candidate]!);
					for (let at = phiStart[candidate]!; at < phiStart[candidate + 1]!; at++)
						work.add(phiValues[at]!);
				} else if (ir.op[candidate] === Op.Runtime && ir.a[candidate] === REQUIRE_THIS)
					work.add(ir.operands[ir.b[candidate]!]!);
				else {
					leaves.add(candidate);
					if (allowResults) {
						const additional = forwarded.get(candidate);
						if (additional !== undefined) {
							charge(additional.length);
							for (const input of additional) work.add(input);
						}
						if (saved !== undefined && ir.op[candidate] === Op.Restore)
							work.add(savedValue(ir, saved, candidate));
					}
				}
			}
			if (leaves.size === 0) leaves.add(OUTSIDE);
			known.set(value, leaves);
			return leaves;
		};
	};
	const bases = originsOf(false);
	const influences = originsOf(true);
	const dirty = new Set<number>();
	const named: Array<readonly [number, number]> = [];
	for (const [value, locations] of inputs) {
		for (const { site, slot } of locations) {
			const op = ir.op[site]!;
			if (isDataIdentity(op)) continue;
			const origins = influences(value);
			for (const root of origins) {
				charge();
				if (!localHolder(ir, root)) continue;
				if (isNamed(op) && ir.op[root] === Op.Object)
					charge(ir.literals[ir.a[root]!]!.length);
				if (
					isNamed(op) &&
					slot === "a" &&
					bases(value).size === 1 &&
					bases(value).has(root) &&
					isKnownDataName(ir, root, ir.b[site]!) &&
					(!writesProperty(op) || ir.op[root] === Op.Object)
				)
					named.push([site, root]);
				else dirty.add(root);
			}
		}
	}
	const own = new Set(
		evaluates ? [] : named.filter(([, root]) => !dirty.has(root)).map(([site]) => site),
	);

	const holds = new Map<number, Set<number>>();
	const reaches = new Map<number, number>();
	const sink = (value: number, extra: number) =>
		reaches.set(value, (reaches.get(value) ?? 0) | extra);
	for (const [value, locations] of inputs) {
		for (const { site, slot } of locations) {
			charge();
			const edge = calls.get(site);
			const row = useRow(ir, site, slot, own.has(site), edge !== undefined, types);
			const holders = row.holder === undefined ? undefined : bases(row.holder);
			for (const source of influences(value)) {
				charge();
				const parameter = incoming(ir, source);
				if (parameter !== undefined) verifyUse(parameter, row.mask, site);
				if (row.reach !== undefined && row.reach !== 0) sink(source, row.reach);
				if (holders !== undefined)
					for (const holder of holders) {
						charge();
						if (localHolder(ir, holder)) {
							let contents = holds.get(holder);
							if (contents === undefined) holds.set(holder, (contents = new Set()));
							contents.add(source);
						} else {
							sink(source, LEAKS);
							if (parameter !== undefined) verifyUse(parameter, Operand.keeps, site);
						}
					}
				if (edge !== undefined && parameter !== undefined) {
					const position = positionOf(ir, site, slot);
					if (position >= 0) {
						const input = Math.min(parameter, ir.params + 1);
						charge(edge.hands.length);
						if (!edge.hands.some(([from, to]) => from === input && to === position))
							fail("callees", site, input);
					}
				}
			}
		}
	}

	if (evaluates)
		for (let site = 0; site < ir.length; site++)
			if (localHolder(ir, site)) sink(site, LEAKS | INSPECTS);
	const pending = [...reaches.keys()];
	const seen = new Map<number, number>();
	for (const holder of pending) {
		const reach = reaches.get(holder)!;
		if (seen.get(holder) === reach) continue;
		seen.set(holder, reach);
		const childReach = LEAKS | (reach & INSPECTS);
		for (const source of holds.get(holder) ?? []) {
			charge();
			sink(source, childReach);
			pending.push(source);
			const parameter = incoming(ir, source);
			if (parameter !== undefined)
				verifyUse(
					parameter,
					(reach & INSPECTS) === 0 ? Operand.keeps : ANY_OPERAND,
					holder,
				);
		}
	}
	for (const [site, reach] of reaches) {
		const from = literalContents(ir, site);
		if (from === undefined) continue;
		for (let parameter = from + 1; parameter <= ir.params + 1; parameter++)
			verifyUse(parameter, (reach & INSPECTS) === 0 ? Operand.keeps : ANY_OPERAND, site);
	}

	const suspended = ir.async === true || ir.generator === true;
	if (suspended) {
		if (!contract.open) fail("open");
		if ((UNKNOWN & ~contract.effects) !== 0) fail("effects");
		if (contract.fresh) fail("fresh");
		for (let at = 0; at <= ir.params + 1; at++) verifyUse(at, Operand.keeps);
	}
	let returned = false;
	for (let site = 0; site < ir.length; site++) {
		if (dynamicBindings(ir, site))
			for (let parm = 0; parm <= ir.params + 1; parm++)
				verifyUse(parm, ANY_OPERAND, site);
		let effect = effectRow(ir, site, types, own.has(site), calls.has(site));
		const object = directMutation(ir, site);
		if (object !== undefined) {
			let privateWrite = true;
			for (const receiver of bases(object))
				if (
					incoming(ir, receiver) === undefined &&
					(!localHolder(ir, receiver) ||
						((reaches.get(receiver) ?? 0) & (LEAKS | RETURNED)) !== 0)
				)
					privateWrite = false;
			if (privateWrite) effect &= ~Effect.writes;
		}
		if ((effect & ~contract.effects) !== 0) fail("effects", site);
		if ((effect & Effect.reenters) !== 0 && !contract.open) fail("open", site);
		if (ir.op[site] !== Op.Return || suspended) continue;
		returned = true;
		const value = ir.a[site]!;
		const kinds = types[value] || ANY;
		const checkResult = (
			result: ContractResult | undefined,
			constructing: boolean,
			main: boolean,
		) => {
			if (result === undefined) {
				fail("constructed", site);
				return;
			}
			const missing = (field: keyof ContractResult) =>
				fail(main ? field : "constructed", site);
			if (constructing && (kinds & ~Type.object) !== 0) {
				if (!result.returnsUnknown && (result.returns & 1) === 0) missing("returns");
				if (ir.classConstructor === "derived" && !result.returnsUnknown)
					missing("returnsUnknown");
				verifyUse(0, Operand.returns, site);
			}
			if (result.fresh && kinds !== Type.object) missing("fresh");
			for (const source of bases(value)) {
				charge();
				const input = incoming(ir, source);
				if (
					input !== undefined &&
					input < 32 &&
					!result.returnsUnknown &&
					(result.returns & (1 << input)) === 0
				)
					missing("returns");
				if (
					input === undefined &&
					!freshObject(ir, source) &&
					((types[source] || ANY) & Type.object) !== 0 &&
					!result.returnsUnknown
				)
					missing("returnsUnknown");
				if (
					result.fresh &&
					(!freshObject(ir, source) || ((reaches.get(source) ?? 0) & LEAKS) !== 0)
				)
					missing("fresh");
			}
		};
		checkResult(contract, ir.classConstructor !== undefined, true);
		if (ir.constructible && ir.classConstructor === undefined)
			checkResult(contract.constructed, true, false);
	}
	if (!returned && contract.fresh) fail("fresh");
	if (!returned && contract.constructed?.fresh) fail("constructed");
	return issues;
}

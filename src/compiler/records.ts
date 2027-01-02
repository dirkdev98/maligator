import type { FamilyAnalysis, OptionalRevisits } from "./analysis.ts";
import { Taken } from "./available.ts";
import { builtinOf, BUILTINS, plainDescriptor } from "./builtins.ts";
import type { CallSites } from "./calls.ts";
import { MOVE_BYTES, operationBytes } from "./code-size.ts";
import { definedNames } from "./demand.ts";
import type { FieldUse, RecordUse } from "./demand.ts";
import { dominates, dominatorTree, immediateDominators } from "./dominators.ts";
import type { DominatorTree } from "./dominators.ts";
import { effectsOf, OBSERVABLE } from "./effects.ts";
import { EntryContradiction, passedTo } from "./entries.ts";
import type { TakenRecord } from "./entries.ts";
import {
	isIndex,
	isLiteral,
	isMissing,
	ITERATED,
	iteratedFields,
	literalNames,
	madeOf,
} from "./fields.ts";
import { makeConstant } from "./folding.ts";
import { GraphWriter } from "./graph-writer.ts";
import {
	compact,
	FamilyFlag,
	Forwarding,
	forEachValueOperand,
	isArrayIndex,
	hasFamilyFlag,
	isConstantPrivateName,
	lacksFamilyFlag,
	isTerminator,
	Op,
	toGraph,
} from "./ir.ts";
import type { FamilyIr, Graph } from "./ir.ts";
import { lateUse } from "./late-objects.ts";
import { isLockedFunction } from "./locked-paths.ts";
import { runtime } from "./runtime-operations.ts";
import { kindsByOperation } from "./types.ts";
import { Fate } from "./value-answers.ts";
import { ANY, PRIMITIVE } from "./value-types.ts";

/** A call that an entry answers with the values of some fields in place of their object. */
export interface SplitResult {
	/** The symbol of that entry, which goes when the result can't be taken apart. */
	readonly entry: string;
	readonly fields: ReadonlyArray<string>;
	/** Other calls get the record too or a path needs its object, so it may have to stay one. */
	readonly isOptional: boolean;
	/** The names of that object in order, when the fields are all it has. */
	readonly whole?: ReadonlyArray<string> | undefined;
}

/** The split results of a family, by the operation that makes the record. */
export type SplitResults = ReadonlyMap<number, SplitResult>;

/**
 * Leaves out the calls whose record cannot be taken apart: one that meets another value
 * at a phi, and one that returns several fields where a handler may read what its block
 * held when the call threw, since only the call may be the last operation there. The record
 * that a copied body returns can meet them when it has all their fields.
 */
export function separableCalls(
	analysis: FamilyAnalysis,
	calls: Map<number, SplitResult>,
	copied: ReadonlyMap<number, RecordUse>,
): SplitResults {
	const { ir } = analysis;
	if (analysis.hasHandlers) {
		let checked = false;
		for (let index = ir.length - 1; index >= 0; index--)
			if (isTerminator(ir.op[index]!)) checked = ir.op[index] === Op.Check;
			else if (checked && (calls.get(index)?.fields.length ?? 1) > 1) calls.delete(index);
	}
	if (calls.size === 0 || !hasFamilyFlag(ir, FamilyFlag.phis)) return calls;
	const { phiStart, phiValues } = analysis.phis;
	const { takerStart, takers } = analysis.takers;
	const inputsOf = (value: number) =>
		phiValues.subarray(phiStart[value], phiStart[value + 1]);
	const takersOf = (value: number) =>
		takers.subarray(takerStart[value], takerStart[value + 1]);
	const joined = new Set<number>();
	for (const call of calls.keys()) for (const phi of takersOf(call)) joined.add(phi);
	for (const phi of joined) for (const next of takersOf(phi)) joined.add(next);
	const whole = new Set<number>();
	for (const phi of joined)
		if (
			!inputsOf(phi).every(
				(input) =>
					calls.has(input) ||
					joined.has(input) ||
					copied.get(input)?.returns !== undefined,
			)
		)
			whole.add(phi);
	for (const value of whole) {
		calls.delete(value);
		for (const input of inputsOf(value)) whole.add(input);
		for (const phi of takersOf(value)) whole.add(phi);
	}
	return calls;
}

/** The boolean that an operation always gives, which a minified text writes as `!0` or `!1`. */
function constantFlag(
	{ op, a, constants }: FamilyIr,
	value: number,
): boolean | undefined {
	if (op[value] === Op.Boolean) return a[value] === 1;
	const inverted = a[value]!;
	return op[value] === Op.Not && op[inverted] === Op.Number
		? !constants[a[inverted]!]
		: undefined;
}

/** Passes the fields of a private record to a builtin whose contract can take them. */
function takeBuiltinRecords(analysis: FamilyAnalysis): FamilyIr {
	const { ir } = analysis;
	if (
		lacksFamilyFlag(ir, FamilyFlag.objects) ||
		(lacksFamilyFlag(ir, FamilyFlag.builtinCalls) &&
			(ir.fixedBuiltins || lacksFamilyFlag(ir, FamilyFlag.methodCalls)))
	)
		return ir;
	let graph: Graph | undefined;
	for (let call = 0; call < ir.length; call++) {
		const guarded = ir.op[call] === Op.CallMethod;
		const builtin = guarded
			? guardedBuiltin(ir, call)
			: ir.op[call] === Op.BuiltinCall
				? BUILTINS[ir.a[call]!]
				: undefined;
		const contract = builtin?.record;
		if (contract === undefined) continue;
		const start = ir.b[call]! + Number(guarded);
		const maker = ir.operands[start + contract.argument]!;
		if (ir.op[maker] !== Op.Object) continue;
		const names = literalNames(ir, maker);
		if (names === undefined || names.length > contract.fields.length) continue;
		const { userStart, users } = analysis.uses;
		if (
			userStart[maker]! + 1 !== userStart[maker + 1] ||
			users[userStart[maker]!] !== call
		)
			continue;
		let recipe = 0;
		let present = 0;
		for (const name of names) {
			const field = contract.fields.indexOf(name) + 1;
			if (field === 0 || (present & (1 << field)) !== 0) {
				present = 0;
				break;
			}
			present |= 1 << field;
			recipe = (recipe << 3) | field;
		}
		if (present === 0 && names.length !== 0) continue;
		const fieldStart = ir.b[maker]!;
		const values = ir.operands.subarray(fieldStart, fieldStart + names.length);
		recipe |= plainDescriptor(names, (field) => constantFlag(ir, values[field]!));
		graph ??= toGraph(ir);
		// The runtime can need the original insertion order if inherited getters see the literal.
		makeConstant(graph, maker, guarded ? ~recipe : recipe);
		graph.op[call] = Op.Runtime;
		graph.a[call] = runtime(contract.operation);
		graph.b[call] = graph.operands.length;
		graph.operands.push(
			...ir.operands.subarray(start, start + contract.argument + 1),
			...values,
		);
		if (guarded) graph.operands.push(ir.a[call]!, ir.operands[start - 1]!);
		graph.c[call] = graph.operands.length - graph.b[call]!;
	}
	return graph === undefined ? ir : compact(graph);
}

/** Fields of an unobserved final source are already evaluated when assign starts copying. */
function takeAssignSources(analysis: FamilyAnalysis): FamilyIr {
	const { ir } = analysis;
	if (
		!ir.fixedBuiltins ||
		lacksFamilyFlag(ir, FamilyFlag.objects) ||
		lacksFamilyFlag(ir, FamilyFlag.methodCalls) ||
		!ir.names.includes("assign")
	)
		return ir;
	let writer: GraphWriter | undefined;
	for (let block = 0; block < ir.blocks; block++) {
		const start = ir.blockStart[block]!;
		const limit = ir.blockStart[block + 1]!;
		let added = 0;
		for (let call = start; call < limit; call++) {
			const first = ir.b[call]!;
			const count = ir.c[call]!;
			if (ir.op[call] !== Op.CallMethod || count < 3) continue;
			const callee = ir.a[call]!;
			const receiver = ir.operands[first]!;
			if (
				ir.op[callee] !== Op.GetNamed ||
				ir.names[ir.b[callee]!] !== "assign" ||
				ir.a[callee] !== receiver ||
				ir.op[receiver] !== Op.Global ||
				ir.names[ir.a[receiver]!] !== "Object" ||
				!isLockedFunction(ir, callee)
			)
				continue;
			// A literal target can append the trailing source through a single shape transition.
			if (count > 3 && ir.op[ir.operands[first + 1]!] === Op.Object) continue;
			const last = first + count - 1;
			const maker = ir.operands[last]!;
			if (ir.op[maker] !== Op.Object) continue;
			const { userStart, users } = analysis.uses;
			if (
				userStart[maker]! + 1 !== userStart[maker + 1] ||
				users[userStart[maker]!] !== call
			)
				continue;
			const names = literalNames(ir, maker);
			if (names === undefined || names.length === 0) continue;
			const fields = new Map(
				names.map((name, at) => [name, ir.operands[ir.b[maker]! + at]!] as const),
			);
			// Redefinition keeps the first insertion position. All indices precede the names.
			const indices: Array<number> = [];
			const named: Array<string> = [];
			for (const key of fields.keys()) {
				if (isArrayIndex(key)) indices.push(Number(key));
				else named.push(key);
			}
			const keys = [...indices.sort((a, b) => a - b), ...named];

			const edit = (writer ??= new GraphWriter(toGraph(ir)));
			const { graph } = edit;
			const keyOps = keys.map((key) => {
				const at = edit.operation(Op.Undefined, ir.position[call]!);
				makeConstant(graph, at, key);
				return at;
			});
			graph.blocks[block]!.splice(call - start + added, 0, ...keyOps);
			added += keyOps.length;

			makeConstant(graph, maker, count - 2);
			graph.op[call] = Op.Runtime;
			graph.a[call] = runtime("assignLiteral");
			graph.b[call] = graph.operands.length;
			graph.operands.push(maker, ...ir.operands.subarray(first + 1, last));
			for (let i = 0; i < keys.length; i++)
				graph.operands.push(keyOps[i]!, fields.get(String(keys[i]))!);
			graph.c[call] = graph.operands.length - graph.b[call]!;
		}
	}
	return writer === undefined ? ir : compact(writer.graph);
}

/** A call through a mutable global and its member keeps both reads in source order. */
function guardedBuiltin(ir: FamilyIr, call: number) {
	if (ir.fixedBuiltins) return undefined;
	const read = ir.a[call]!;
	const receiver = ir.operands[ir.b[call]!]!;
	if (
		ir.op[read] !== Op.GetNamed ||
		ir.a[read] !== receiver ||
		ir.op[receiver] !== Op.Global
	)
		return undefined;
	const owner = ir.names[ir.a[receiver]!]!;
	const name = ir.names[ir.b[read]!]!;
	const count = ir.c[call]! - 1;
	const builtin = BUILTINS[builtinOf(owner, name, count)];
	// A replacement would observe surplus arguments.
	return builtin?.arity === count ? builtin : undefined;
}

/**
 * Keeps the fields of object and array literals in SSA when only the reads and writes of those
 * fields can observe the object, so that nothing makes it. A literal with an accessor or a
 * prototype runs other code, and so may a name it does not define itself, which its
 * prototype can answer.
 *
 * A record that others hold goes away with its holders. What a read of a holder gives out is
 * only visible once the holder is gone, so those literals get another look.
 */
export function takeLiteralsApart(
	analysis: FamilyAnalysis,
	{ revisits }: { readonly revisits: OptionalRevisits },
): FamilyAnalysis {
	analysis = analysis.replace(takeBuiltinRecords(analysis));
	analysis = analysis.replace(takeAssignSources(analysis));
	let pending: Array<number> | undefined;
	for (;;) {
		const { ir, exposed } = takeLiteralGraph(analysis, revisits, pending);
		analysis = analysis.replace(ir);
		if (exposed === undefined || exposed.length === 0 || revisits.left === 0)
			return analysis;
		pending = exposed;
	}
}

function takeLiteralGraph(
	analysis: FamilyAnalysis,
	revisits: OptionalRevisits,
	pending: Array<number> | undefined,
): { ir: FamilyIr; exposed?: Array<number> | undefined } {
	const { ir } = analysis;
	if (lacksFamilyFlag(ir, FamilyFlag.objects) && lacksFamilyFlag(ir, FamilyFlag.arrays))
		return { ir };
	const literals = pending ?? [];
	if (pending === undefined)
		for (let index = 0; index < ir.length; index++)
			if (isLiteral(ir.op[index]!)) literals.push(index);
	if (literals.length === 0) return { ir };
	const fields = new RecordFields(analysis, revisits, { followsStores: true });
	// A literal comes after those it holds, and whether they are private depends on it.
	for (const literal of literals.reverse()) {
		if (pending !== undefined && !revisits.spend()) break;
		fields.add(literal);
	}
	const leaves = fields.follow();
	fields.report("literals");
	if (!leaves) return { ir };
	const graph = toGraph(ir);
	const forward = new Forwarding();
	fields.edit(graph, forward, false);
	const exposed = fields.exposed();
	const places = exposed === undefined ? undefined : new Int32Array(ir.length);
	const body = compact(graph, forward.find, places);
	return {
		ir: body,
		exposed: exposed?.flatMap((value) => (places![value]! < 0 ? [] : [places![value]!])),
	};
}

/** What a pass that folds branches has found out about a family. */
export interface Folded {
	/** The blocks that can still run. */
	readonly executable: Uint8Array;
	/** Per block: which edge of its branch it always takes, a `Taken`. */
	readonly taken: Uint8Array;
	/** What an operation's value was replaced by, or the operation itself. */
	readonly find: (value: number) => number;
	/** Whether an operation gives a constant, so that nothing asks for its operands. */
	readonly isConstant: (index: number) => boolean;
}

/** How a pass that folds branches goes on without the records it can do without. */
export interface FoldedRecords {
	/** The accesses and checks of the records, which nothing needs any more. */
	readonly removed: Iterable<number>;
	/** The value each removed read gives instead. */
	readonly reads: ReadonlyMap<number, number>;
	/** The phis of fields, which are in the graph but in no block yet. */
	readonly phis: ReadonlyArray<Pick<FieldPhi, "phi" | "block" | "inputs">>;
	/** Constants that stand for fields, which are in no block either. */
	readonly constants: ReadonlyArray<number>;
}

/**
 * Looks again at the literals that `takeLiteralsApart` left whole, once branches are folded:
 * what kept the object of one may be in a block that no longer runs. Each use counts as a
 * revisit, since the first look had them all.
 */
export function takeFoldedApart(
	analysis: FamilyAnalysis,
	graph: Graph,
	folded: Folded,
	revisits: OptionalRevisits,
): FoldedRecords | undefined {
	const { ir } = analysis;
	if (lacksFamilyFlag(ir, FamilyFlag.objects) && lacksFamilyFlag(ir, FamilyFlag.arrays))
		return undefined;
	const { blockOf } = analysis;
	const fields = new RecordFields(analysis, revisits, { folded });
	for (let literal = ir.length - 1; literal >= 0; literal--)
		if (isLiteral(ir.op[literal]!) && folded.executable[blockOf[literal]!] === 1)
			fields.add(literal);
	const leaves = fields.follow();
	fields.report("folded");
	return leaves ? fields.fold(graph) : undefined;
}

/** The records of a family that its plan can do without. */
export interface PlannedRecords {
	/** The symbol of its private entry, if it is one that returns fields. */
	readonly symbol: string;
	/**
	 * Calls that an entry answers with fields. It gives the first as its value and leaves the
	 * others in the argument vector of the caller, which `Element` reads right after the call.
	 */
	readonly calls: SplitResults;
	/** What the family returns the fields of, in place of a literal, on every path. */
	readonly returned: ReadonlyArray<string> | undefined;
	/**
	 * What the bodies do that take the place of a call. Such a call counts as an access of the
	 * records it gets, and as the maker of the one that the body returns.
	 */
	readonly copied: ReadonlyMap<number, RecordUse>;
	/** Calls of an entry that gets the fields of some arguments, which counts as reading those. */
	readonly taking: ReadonlyMap<number, ReadonlyArray<TakenRecord>>;
	/** Literals and joins of them that such a call gets, and the copied calls that return one. */
	readonly passed: Iterable<number>;
}

/** Leaves records out of a graph of the family. */
export type RecordEdit = (
	graph: Graph,
	forward: Forwarding,
) => ReadonlyMap<number, CopiedFields>;

/** What a family does without once it is linked. */
export interface RecordPlan {
	readonly edit: RecordEdit;
	/** The calls that an entry answers with fields, or gets fields from. */
	readonly entered: ReadonlySet<number>;
}

/**
 * Finds the records that a family needn't make once it is linked, all in one look at the
 * revision that linking starts from. The edit has to run while `analysis` is live.
 *
 * Those of `calls` that no other call gets and the literals of `returned` are private for
 * certain: the caller has shown that nothing else observes them, and the callee returns
 * nothing else, so no limit may keep one of them whole. Both paid for their phis before the
 * entry was chosen, and neither writes to them. One that can't be taken apart contradicts its
 * entry: that of the callee, or `symbol` for one the family returns. For the others it is
 * optional work, like that of `takeLiteralsApart`. An entry gets the fields of all the
 * arguments it takes them of, or the call goes to the public one, which then returns the
 * object too. What a family returns can stay a record when another function makes some of it:
 * nothing else has it, so the family returns what it reads of it.
 */
export function takeApart(
	analysis: FamilyAnalysis,
	{ symbol, calls, returned, copied, taking, passed }: PlannedRecords,
	revisits: OptionalRevisits,
): RecordPlan | undefined {
	const { ir } = analysis;
	const fields = new RecordFields(analysis, revisits, {
		calls,
		returned,
		copied,
		taking,
	});
	const required: Array<number> = [];
	const optional = new Set(passed);
	for (const [call, { isOptional }] of calls)
		if (isOptional) optional.add(call);
		else required.push(call);
	if (returned !== undefined) {
		const values = [...returnedValues(analysis)];
		// A literal can meet the result of a call, and stays whole when that does.
		const passesOn = values.some((value) => ir.op[value] === Op.Call);
		for (const value of values)
			if (ir.op[value] === Op.Call) optional.add(value);
			else if (isLiteral(ir.op[value]!))
				if (passesOn) optional.add(value);
				else required.push(value);
	}
	for (const maker of required) {
		if (fields.add(maker, true)) continue;
		throw new EntryContradiction(
			calls.get(maker)?.entry ?? symbol,
			`${ir.name}: v${maker} is no record of which only fields are used`,
		);
	}
	/** The records that the summary of the family knows of, which looked at their uses. */
	const paid = new Set(calls.keys());
	for (const [call, takes] of taking)
		for (const { parameter } of takes) paid.add(ir.operands[ir.b[call]! + parameter]!);
	for (const value of optional)
		if (!fields.add(value)) fields.addLate(value, paid.has(value));
	const leaves = fields.follow();
	fields.report("plan");
	return leaves || returned !== undefined
		? {
				edit: (graph, forward) => fields.edit(graph, forward, copied.size > 0),
				entered: fields.entered(),
			}
		: undefined;
}

/**
 * The body of an entry that gets the fields of some parameters. A literal makes the object of
 * each from them, so whatever the body does with it holds as long as the caller has no other
 * use for its own. The calls that `sites` has of the body are given for the new one.
 */
export function withTakenRecords(
	ir: FamilyIr,
	takes: ReadonlyArray<TakenRecord>,
	sites: CallSites,
): { readonly body: FamilyIr; readonly sites: CallSites } {
	const given = passedTo(ir.params, takes);
	// No closure has the code of an entry, so no program reads its `length`.
	const graph = toGraph({ ...ir, params: given.length, functionLength: 0 });
	const received: Array<number> = [];
	// Making a record can put a constant ahead of the block.
	for (const index of [...graph.blocks[0]!]) {
		if (ir.op[index] !== Op.Param) continue;
		const parameter = ir.a[index]!;
		const taken = takes.find((record) => record.parameter === parameter);
		const first = given.findIndex(([of]) => of === parameter);
		if (taken === undefined) {
			graph.a[index] = first;
			continue;
		}
		const values = taken.names.map((_, at) => {
			graph.a.push(first + at);
			graph.b.push(0);
			graph.c.push(0);
			graph.position.push(ir.position[index]!);
			return graph.op.push(Op.Param) - 1;
		});
		received.push(...values);
		makeRecord(graph, index, taken, values);
	}
	graph.blocks[0]!.unshift(...received);
	const places = new Int32Array(ir.length);
	const body = compact(graph, undefined, places);
	return { body, sites: sites.map((calls) => calls.map((at) => places[at]!)) };
}

/**
 * Turns an operation into a literal with the given fields. An array that is iterated has to be
 * one, so it gets `undefined` for each element before the last that nothing reads.
 */
export function makeRecord(
	graph: Graph,
	index: number,
	{ names, iterated }: Pick<TakenRecord, "names" | "iterated">,
	values: ReadonlyArray<number>,
): void {
	if (iterated) {
		const elements: Array<number> = [];
		for (const [at, name] of names.entries()) elements[Number(name)] = values[at]!;
		let missing: number | undefined;
		for (let at = 0; at < elements.length; at++)
			elements[at] ??= missing ??= leadingConstant(graph);
		graph.op[index] = Op.Array;
		graph.a[index] = 0;
		graph.b[index] = graph.operands.length;
		graph.c[index] = elements.length;
		graph.operands.push(...elements);
		return;
	}
	graph.op[index] = Op.Object;
	graph.a[index] = graph.literals.push(names.map((name) => ({ kind: "data", name }))) - 1;
	graph.b[index] = graph.operands.length;
	graph.c[index] = values.length;
	graph.operands.push(...values);
}

/**
 * Adds a Number, or `undefined`, ahead of all other operations. Its code is where it is read,
 * so that keeps nothing alive.
 */
function leadingConstant(graph: Graph, value?: number): number {
	graph.a.push(value === undefined ? 0 : graph.constants.push(value) - 1);
	graph.b.push(0);
	graph.c.push(0);
	graph.position.push(0);
	const constant = graph.op.push(value === undefined ? Op.Undefined : Op.Number) - 1;
	graph.blocks[0]!.unshift(constant);
	return constant;
}

/** The operation that reads a field of an object, and what it has in `b`. */
export function readOf(graph: Graph, name: string): readonly [op: number, key: number] {
	return isIndex(name)
		? [Op.GetElement, leadingConstant(graph, Number(name))]
		: [Op.GetNamed, graph.names.push(name) - 1];
}

/** Why a record keeps its object. */
export type KeptBecause =
	/** An operation may observe the object, keep it or hand it on. */
	| "use"
	/** A surviving field, or a read of one, still carries the record. */
	| "containment"
	/** A phi joins it with something that is no private record. */
	| "join"
	/** A literal has an accessor or a prototype, so an access may run other code. */
	| "accessor"
	/**
	 * An access names a field that the object doesn't define itself, or the pattern that reads
	 * it asks for an array and it is none.
	 */
	| "field"
	/** It is written under one name while the family goes on using another one. */
	| "alias"
	/** Nothing accesses it. */
	| "unused"
	/** The phis of its fields take more code than the object. */
	| "size"
	/** Following its fields takes more revisits than the family has left. */
	| "work"
	/** It is written, and a loop of the family has several entries. */
	| "loop";

/** What keeps the object of a record, and the operation that does. */
export interface Keeper {
	readonly because: KeptBecause;
	readonly at: number;
}

/**
 * The look at a family that decides about a record: the optimizer's first, its second once
 * branches are folded, or the plan's.
 */
export type RecordLook = "literals" | "folded" | "plan";

type RecordObserver = (
	look: RecordLook,
	ir: FamilyIr,
	maker: number,
	keeper: Keeper | undefined,
) => void;

let observer: RecordObserver | undefined;

/**
 * Diagnostic mode: tells what every look makes of each record it is asked about from now on,
 * with the first thing that keeps the object when something does.
 */
export function observeRecords(observe: RecordObserver | undefined): void {
	observer = observe;
}

/** What a copied body gets and gives in place of records. */
export interface CopiedFields {
	/** Per parameter that is a record taken apart: the names of its fields and their values. */
	readonly given: ReadonlyMap<number, ReadonlyMap<string, number>>;
	/** The fields it leaves for the caller, each with the value that stands for it there. */
	readonly left: ReadonlyArray<LeftField>;
}

/** A field of a parameter once the body has run, or of the literal that the body returns. */
export interface LeftField {
	readonly parameter: number | undefined;
	readonly name: string;
	readonly value: number;
}

/** Records that phis join, which are taken apart together or not at all. */
interface Group {
	/** Whether what the family calls, or who calls it, counts on it, so that no limit applies. */
	readonly required: boolean;
	readonly records: Array<PrivateRecord>;
	/** The reads and writes of fields, each with the record it names. */
	readonly accesses: Array<Access>;
	/** The reads of fields whose users got the value already, but still name what they read. */
	readonly replaced: Array<ReadField>;
	/** The operations that only refuse a record that is null or undefined. */
	readonly checks: Array<number>;
	written: boolean;
	/** An operation that iterates one of the records, so that all of them have to be arrays. */
	iteratedAt: number | undefined;
	/** The last block that asks for a value of a field. */
	last: number;
	/** The groups whose records hold one of these, which has to be taken apart with them. */
	readonly holders: Set<Group>;
	/** What keeps the objects of the records, if something does. */
	keeper: Keeper | undefined;
	/**
	 * Some path needs the object, which is made where the record is for `makeObjectsLate` to
	 * move. Only the calls that come before that do without it.
	 */
	isLate?: true;
}

/** A value that is a private record: what makes one, or a phi of several. */
interface PrivateRecord {
	readonly value: number;
	readonly home: number;
	readonly group: Group;
	readonly fields: Map<string, Field>;
	/** The blocks after its own that use it, and the blocks of the phis that take it. */
	readonly usedIn: Set<number>;
	readonly takenIn: Set<number>;
	/** The last block that hands it to a phi. */
	lastTaken: number;
	/** Whether one jump hands it to two phis. */
	doubled: boolean;
}

/** Per value that a literal holds: the accesses of its field. */
type Holdings = ReadonlyMap<number, ReadonlyArray<Pick<Access, "index" | "gives">>>;

/** A read that is all its operation does. */
type ReadField = Pick<Access, "index" | "name"> & { readonly gives: number };

interface Access {
	readonly index: number;
	readonly record: PrivateRecord;
	readonly name: string;
	/** What it stores in the field, unless it is a read. */
	readonly stored?: number;
	/** For a call: the argument that is the record. */
	readonly parameter?: number;
	/** For a read that is all its operation does: the operation that has its value. */
	readonly gives?: number;
	/** What a read finds in the field, once the walk has been there. */
	found: number;
}

/** A record that another literal or one of its fields holds, which follows what happens to the holder. */
interface Transfer {
	readonly record: PrivateRecord;
	readonly value: number;
	readonly holder: number;
	readonly at: number;
	readonly store: boolean;
}

/**
 * A field of a record, with its definitions: the blocks that give it a value, in the order
 * of the walk, and the value each leaves. The block of the record comes first and
 * dominates every use, so the last definition that dominates a block holds there.
 */
interface Field {
	readonly record: PrivateRecord;
	readonly blocks: Array<number>;
	readonly values: Array<number>;
	lastRead: number;
	/** The last block with several predecessors that asked what they bring. */
	joinedIn: number;
	/** The last definition found behind others, in which block, and of how many. */
	found:
		| { readonly at: number; readonly block: number; readonly count: number }
		| undefined;
}

interface FieldPhi {
	readonly phi: number;
	readonly field: Field;
	readonly block: number;
	/** One per predecessor edge, filled in when the walk leaves the predecessor. */
	readonly inputs: Array<number>;
}

/** What an edge brings to a phi. */
interface Input {
	readonly phi: FieldPhi;
	readonly edge: number;
	readonly field: Field;
}

/** An operation the rewritten family gets. */
interface NewOperation {
	readonly op: number;
	readonly position: number;
	readonly a: number;
	readonly b: number;
}

/**
 * Follows the fields of private records through a family. The uses of the records are
 * looked at to find the groups, and then in the order of the code, block by block, which
 * gives every read the value of the last write on its path. Only a family that loses a
 * record is written again.
 *
 * What goes beyond that is optional work, and `revisits` pays for it, one for each
 * definition of a field or block that is looked at again: the inputs of phis, a definition
 * that turns out not to hold somewhere, and the search for a second name. When none is
 * left, the groups that still need any keep their objects. So do those whose phis would
 * take more code than goes away with the object. The family changes after that, in `edit`.
 */
class RecordFields {
	readonly #analysis: FamilyAnalysis;
	readonly #calls: SplitResults;
	readonly #copied: ReadonlyMap<number, RecordUse>;
	readonly #taking: ReadonlyMap<number, ReadonlyArray<TakenRecord>>;
	readonly #returned: ReadonlyArray<string> | undefined;
	readonly #folded: Folded | undefined;
	#foldedDominators: DominatorTree | undefined;
	readonly #records = new Map<number, PrivateRecord>();
	/** What phis join records with and is no record itself. */
	readonly #others = new Set<number>();
	readonly #groups: Array<Group> = [];
	/** Every maker that was asked about with its group, kept only for an observer. */
	readonly #asked: Array<readonly [maker: number, group: Group]> = [];
	readonly #phis: Array<FieldPhi> = [];
	readonly #created: Array<NewOperation> = [];
	/** Per maker: which of its values has a name, the last one when a literal repeats it. */
	readonly #entries = new Map<number, ReadonlyMap<string, number>>();
	/** Per literal that holds records: the accesses of each value's field. */
	readonly #holdings = new Map<number, Holdings | undefined>();
	#transfers: Array<Transfer> | undefined;
	/** Whether giving a record to another one is a transfer instead of a use that keeps it. */
	readonly #followsStores: boolean;
	/** Per group of holders: the held records that a read or a joined field gives out again. */
	#projected: Map<Group, Set<Group>> | undefined;
	/** Per call: the reads of its other fields. */
	readonly #elements = new Map<number, Array<number>>();
	/** The constants that stand for a field no operand holds, by value. */
	readonly #constants = new Map<number | undefined, number>();
	/** Per block: the inputs its end decides. */
	readonly #leaving = new Map<number, Array<Input>>();
	/** Every definition after a record's own, in the order of the walk. */
	readonly #definitions: Array<{ readonly field: Field; readonly block: number }> = [];
	/** Per copied call: the fields it leaves, with the group of the record each belongs to. */
	readonly #left = new Map<number, Array<LeftField & { readonly group: Group }>>();
	readonly #revisits: OptionalRevisits | undefined;
	/** The last block that asks for a value of a field of any group. */
	#last = -1;
	/** Whether the revisits ran out, after which no block joins what its edges bring. */
	#closed = false;

	constructor(
		analysis: FamilyAnalysis,
		revisits: OptionalRevisits | undefined,
		split: {
			readonly calls?: SplitResults;
			readonly returned?: ReadonlyArray<string> | undefined;
			readonly copied?: ReadonlyMap<number, RecordUse>;
			readonly taking?: ReadonlyMap<number, ReadonlyArray<TakenRecord>>;
			readonly folded?: Folded;
			readonly followsStores?: boolean;
		} = {},
	) {
		this.#analysis = analysis;
		this.#revisits = revisits;
		this.#calls = split.calls ?? new Map();
		this.#copied = split.copied ?? new Map();
		this.#taking = split.taking ?? new Map();
		this.#returned = split.returned;
		this.#folded = split.folded;
		this.#followsStores = split.followsStores === true;
	}

	/** What a value is in the end: a phi that branches leave one input is that input. */
	#resolve(value: number): number {
		return this.#folded === undefined ? value : this.#folded.find(value);
	}

	#runs(block: number): boolean {
		return this.#folded === undefined || this.#folded.executable[block] === 1;
	}

	/** Whether folding left an operation that asks nothing of its operands any more. */
	#isSettled(index: number): boolean {
		if (this.#folded === undefined) return false;
		return this.#analysis.ir.op[index] === Op.Branch
			? this.#folded.taken[this.#analysis.blockOf[index]!] !== Taken.either
			: this.#folded.isConstant(index);
	}

	/** Whether control can go from one block to the other. */
	#enters(from: number, block: number): boolean {
		if (this.#folded === undefined) return true;
		const taken = this.#folded.taken[from]!;
		if (!this.#runs(from) || taken === Taken.either) return this.#runs(from);
		const { b, c, blockStart } = this.#analysis.ir;
		const branch = blockStart[from + 1]! - 1;
		return (taken === Taken.truthy ? b : c)[branch] === block;
	}

	/** Which blocks come before others on every path that is left. */
	get #dominators(): DominatorTree {
		return this.#folded === undefined
			? this.#analysis.dominators
			: (this.#foldedDominators ??= dominatorsOf(this.#analysis.ir, this.#folded));
	}

	/** Pays for one more look at something, for a group that has to be affordable. */
	#spend(group?: Group): boolean {
		return (
			group?.required === true || this.#revisits === undefined || this.#revisits.spend()
		);
	}

	/**
	 * Adds the record that `maker` makes, with all that phis join it with. Returns whether it
	 * can be taken apart so far.
	 */
	add(maker: number, required = false): boolean {
		const known = this.#records.get(maker);
		if (known !== undefined) return known.group.keeper === undefined;
		const group: Group = {
			required,
			records: [],
			accesses: [],
			replaced: [],
			checks: [],
			written: false,
			iteratedAt: undefined,
			last: -1,
			holders: new Set(),
			keeper: undefined,
		};
		this.#collect(maker, group);
		if (observer !== undefined) this.#asked.push([maker, group]);
		if (group.keeper === undefined) this.#groups.push(group);
		return group.keeper === undefined;
	}

	/** Tells the observer what the walk left of every record that was asked about. */
	report(look: RecordLook): void {
		for (const [maker, { keeper }] of this.#asked)
			observer?.(look, this.#analysis.ir, maker, keeper);
	}

	/**
	 * Adds a record that can't be taken apart since some path needs its object, for the calls
	 * that get its fields before that.
	 */
	addLate(maker: number, isPaid: boolean): void {
		const { ir } = this.#analysis;
		const kept = this.#records.get(maker)?.group;
		const because = kept?.keeper?.because;
		if ((because !== "use" && because !== "containment") || kept!.records.length > 1)
			return;
		const made = this.#madeOf(maker);
		if (made === undefined) return;
		const given: Array<readonly [call: number, parameter: number, name: string]> = [];
		let isIterated = false;
		const revisits = isPaid ? undefined : this.#revisits;
		const use = lateUse(this.#analysis, maker, revisits, (call) => {
			const passed = this.#passedTo(call, maker);
			if (typeof passed === "string") return false;
			if (passed.some(([, { written }]) => written.length > 0)) return false;
			for (const [parameter, taken] of passed)
				for (const name of taken.names)
					if (name === ITERATED) isIterated = true;
					else given.push([call, parameter, name]);
			return true;
		});
		const known = new Set(made.names);
		if (
			use === undefined ||
			(isIterated && !made.iterated) ||
			(isLiteral(ir.op[maker]!) && use.calls.size === 0) ||
			![...use.names, ...given.map(([, , name]) => name)].every((name) => known.has(name))
		)
			return;
		const group: Group = {
			required: false,
			records: [],
			accesses: [],
			replaced: [],
			checks: [],
			written: false,
			iteratedAt: undefined,
			last: -1,
			holders: new Set(),
			keeper: undefined,
			isLate: true,
		};
		this.#records.delete(maker);
		this.#reach(maker, group);
		const [record] = group.records;
		for (const [index, parameter, name] of given) {
			this.#fieldOf(record!, name, index);
			group.last = Math.max(group.last, this.#analysis.blockOf[index]!);
			group.accesses.push({ index, record: record!, name, parameter, found: -1 });
		}
		if (!isLiteral(ir.op[maker]!))
			for (const name of made.names) this.#fieldOf(record!, name, maker);
		this.#groups.push(group);
	}

	/** What the object of a record would be made of, when that is always the same. */
	#madeOf(maker: number): ReturnType<typeof madeOf> | undefined {
		const { ir } = this.#analysis;
		const copied = this.#copied.get(maker);
		const names = isLiteral(ir.op[maker]!)
			? definedNames(ir, maker)
			: copied === undefined
				? this.#calls.get(maker)?.whole
				: copied.alike && copied.returns;
		return names && madeOf(names);
	}

	#collect(maker: number, group: Group): void {
		this.#reach(maker, group);
		let isPassed = false;
		for (const record of group.records) {
			isPassed = this.#collectUses(record) || isPassed;
			if (group.keeper !== undefined) return;
		}
		if (group.accesses.length === 0 && !isPassed && !this.#isSplit(group))
			keep(group, "unused", maker);
		else if (group.iteratedAt !== undefined && !this.#areArrays(group))
			keep(group, "field", group.iteratedAt);
		else if (group.written && group.records.length > 1) this.#findSecondName(group);
		const room = group.written ? this.#roomIn(group) : undefined;
		for (const { index, record, name, stored } of group.accesses) {
			if (group.keeper !== undefined) return;
			const field = this.#fieldOf(record, name, index);
			// Any other write to an array can change its length.
			const isSafe = room === undefined || (isIndex(name) && Number(name) < room);
			if (stored !== undefined && !isSafe) keep(group, "field", index);
			if (stored === undefined)
				field.lastRead = Math.max(field.lastRead, this.#analysis.blockOf[index]!);
		}
	}

	/** Whether iterating any of these records gives its elements. */
	#areArrays({ records }: Group): boolean {
		const { ir } = this.#analysis;
		return records.every(
			({ value }) =>
				ir.op[value] !== Op.Object &&
				this.#copied.get(value)?.returns?.includes(ITERATED) !== false,
		);
	}

	/** The fewest elements that any array among these records has, if there is one. */
	#roomIn({ records }: Group): number | undefined {
		const { ir } = this.#analysis;
		let room: number | undefined;
		for (const { value } of records) {
			const returned = this.#copied.get(value)?.returns;
			if (ir.op[value] === Op.Array) room = Math.min(room ?? Infinity, ir.c[value]!);
			else if (returned?.includes(ITERATED))
				room = Math.min(room ?? Infinity, returned.filter(isIndex).length);
		}
		return room;
	}

	/** Whether a call or a return hands the fields of these records on without an object. */
	#isSplit({ records }: Group): boolean {
		return (
			this.#returned !== undefined || records.some(({ value }) => this.#calls.has(value))
		);
	}

	/** Whether something is no record that the family could take apart, and why. */
	#refusal(value: number): KeptBecause | undefined {
		const { ir } = this.#analysis;
		switch (ir.op[value]) {
			case Op.Phi:
			case Op.Array:
				return undefined;
			case Op.Object:
				return literalNames(ir, value) === undefined ? "accessor" : undefined;
		}
		return this.#calls.has(value) || this.#copied.get(value)?.returns !== undefined
			? undefined
			: "join";
	}

	#reach(value: number, group: Group): void {
		const { blockOf } = this.#analysis;
		const known = this.#records.get(value);
		if (known !== undefined) {
			if (known.group !== group) keep(group, "join", value);
			return;
		}
		const refusal = this.#others.has(value) ? "join" : this.#refusal(value);
		if (refusal !== undefined) {
			this.#others.add(value);
			keep(group, refusal, value);
			return;
		}
		const record: PrivateRecord = {
			value,
			home: blockOf[value]!,
			group,
			fields: new Map(),
			usedIn: new Set(),
			takenIn: new Set(),
			lastTaken: -1,
			doubled: false,
		};
		this.#records.set(value, record);
		group.records.push(record);
	}

	/** Adds what the family does with a record. Returns whether a copied call gets it. */
	#collectUses(record: PrivateRecord): boolean {
		const { ir, blockOf } = this.#analysis;
		const { value, group } = record;
		if (ir.op[value] === Op.Phi)
			this.#analysis.visitPhi(value, (input, jump) => {
				if (this.#runs(blockOf[jump]!)) this.#reach(this.#resolve(input), group);
				return group.keeper === undefined;
			});
		let isPassed = false;
		// The record itself, and every operation whose value can only be that record.
		const names = new Set([value]);
		for (const name of names) {
			if (group.keeper !== undefined) break;
			isPassed = this.#collectNamed(record, name, names) || isPassed;
		}
		return isPassed;
	}

	/** The same for the uses of one `name` of a record. Adds the names that follow from it. */
	#collectNamed(record: PrivateRecord, name: number, names: Set<number>): boolean {
		const { ir, blockOf, fates } = this.#analysis;
		const { group } = record;
		const access = (index: number, field: string, stored?: number, parameter?: number) =>
			group.accesses.push({ index, record, name: field, stored, parameter, found: -1 });
		const read = (index: number, field: string, gives: number) => {
			// Nothing asks for what another value stands for already.
			if (this.#resolve(gives) === gives)
				group.accesses.push({ index, record, name: field, gives, found: -1 });
			else group.replaced.push({ index, name: field, gives });
		};
		let isPassed = false;
		let lastTaken = -1;
		let doubled = false;
		let previous = -1;
		for (const { site: user, name: field, flags, slot } of fates.of(name)) {
			if (group.keeper !== undefined) break;
			const isRepeated = user === previous;
			previous = user;
			if (this.#folded !== undefined && !this.#spend()) {
				keep(group, "work", user);
				break;
			}
			const block = blockOf[user]!;
			if (!this.#runs(block)) continue;
			if (block !== record.home) record.usedIn.add(block);
			group.last = Math.max(group.last, block);
			switch (ir.op[user]) {
				case Op.SetNamed:
				case Op.SetNamedSloppy:
				case Op.SetElement:
				case Op.SetElementSloppy:
				case Op.GetNamed:
				case Op.GetElement: {
					// Only the object itself tells whether it has the private field.
					if (isConstantPrivateName(field ?? "")) {
						keep(group, "use", user);
						break;
					}
					const isWrite = (flags & Fate.write) !== 0;
					if (this.#followsStores && slot === "c") {
						const holder = ir.a[user]!;
						if (isLiteral(ir.op[holder]!) || ir.op[holder] === Op.Phi) {
							(this.#transfers ??= []).push({
								record,
								value: name,
								holder,
								at: user,
								store: true,
							});
							isPassed = true;
						} else keep(group, "use", user);
					} else if (
						field === undefined ||
						(!this.#followsStores &&
							isWrite &&
							this.#resolve(ir.c[user]!) === record.value)
					)
						keep(group, "use", user);
					else if (isWrite) {
						group.written = true;
						access(user, field, ir.c[user]);
					} else read(user, field, user);
					break;
				}
				case Op.Destructure:
					if (iteratedFields(ir, user) === undefined) {
						keep(group, "use", user);
						break;
					}
					group.iteratedAt ??= user;
					group.checks.push(user);
					for (const { site: element } of fates.of(user)) {
						if (this.#runs(blockOf[element]!))
							read(user, String(ir.b[element]!), element);
					}
					break;
				case Op.Runtime:
					if ((flags & Fate.nullish) !== 0) group.checks.push(user);
					else keep(group, "use", user);
					break;
				case Op.Return:
					if (this.#returned === undefined) keep(group, "use", user);
					for (const field of this.#returned ?? []) access(user, field);
					break;
				case Op.Jump:
					lastTaken = block;
					doubled ||= isRepeated;
					break;
				case Op.Object:
				case Op.Array:
					if (!isRepeated) isPassed = this.#hold(user, name, record, names) || isPassed;
					break;
				case Op.Call:
				case Op.CallValue:
				case Op.CallMethod: {
					if (isRepeated) break;
					const taken = this.#passedTo(user, name);
					if (typeof taken === "string") {
						keep(group, taken, user);
						break;
					}
					isPassed = true;
					for (const [parameter, use] of taken) {
						for (const field of use.names)
							if (field === ITERATED) group.iteratedAt ??= user;
							else access(user, field, undefined, parameter);
						for (const field of use.written)
							access(user, field, this.#leave(user, group, field, parameter), parameter);
						group.written ||= use.written.length > 0;
					}
					break;
				}
				default:
					if (!this.#isSettled(user)) keep(group, "use", user);
			}
		}
		if (group.keeper !== undefined || lastTaken < 0) return isPassed;
		for (const phi of fates.takers(name)) {
			if (!this.#runs(blockOf[phi]!)) continue;
			// One that takes itself, in a round of a loop that keeps the record, is a taker still.
			if (phi !== record.value && this.#resolve(phi) === record.value) {
				names.add(phi);
				continue;
			}
			record.takenIn.add(blockOf[phi]!);
			record.lastTaken = Math.max(record.lastTaken, lastTaken);
			record.doubled ||= doubled;
			this.#reach(this.#resolve(phi), group);
		}
		return isPassed;
	}

	/**
	 * Follows a record into the literal that holds it. As long as no write replaces the field,
	 * each read of it is another name of the record. A literal that other records meet at a
	 * phi doesn't tell which one a read gets.
	 */
	#hold(
		literal: number,
		name: number,
		record: PrivateRecord,
		names: Set<number>,
	): boolean {
		const holder = this.#records.get(literal);
		const { group } = record;
		if (holder === undefined || holder.group.keeper !== undefined) {
			keep(group, "containment", literal);
			return false;
		}
		const fields =
			holder.group.records.length === 1
				? this.#holdingsOf(literal, holder.group)
				: undefined;
		const holdings = fields?.get(name);
		if (fields === undefined || holdings?.some(({ gives }) => gives === undefined)) {
			if (this.#followsStores) {
				(this.#transfers ??= []).push({
					record,
					value: name,
					holder: literal,
					at: literal,
					store: false,
				});
				return true;
			}
			keep(group, "containment", literal);
			return false;
		}
		for (const { gives } of holdings ?? []) names.add(gives!);
		group.holders.add(holder.group);
		return false;
	}

	/**
	 * The accesses of a literal by the value its field was made with, or undefined when it
	 * repeats a name. Every record it holds asks, so its fields are gone through once for all.
	 */
	#holdingsOf(literal: number, { accesses, replaced }: Group): Holdings | undefined {
		if (this.#holdings.has(literal)) return this.#holdings.get(literal);
		const { ir } = this.#analysis;
		const names = literalNames(ir, literal)!;
		const values = new Map(
			names.map((name, at) => [name, ir.operands[ir.b[literal]! + at]!]),
		);
		let holdings: Map<number, Array<Access | ReadField>> | undefined;
		if (values.size === names.length) {
			holdings = new Map();
			for (const access of [...accesses, ...replaced]) {
				const value = values.get(access.name);
				if (value === undefined) continue;
				const known = holdings.get(value);
				if (known === undefined) holdings.set(value, [access]);
				else known.push(access);
			}
		}
		this.#holdings.set(literal, holdings);
		return holdings;
	}

	/**
	 * What the copy that replaces `call` does with `value`, or the entry that answers it, per
	 * argument that is this value. Or what keeps the object: the call, or a body that writes
	 * one object under two names.
	 */
	#passedTo(
		call: number,
		value: number,
	): ReadonlyArray<readonly [number, FieldUse]> | KeptBecause {
		const { op, a, b, c, operands } = this.#analysis.ir;
		const taking = this.#taking.get(call);
		if (taking !== undefined) {
			const given = operands.subarray(b[call], b[call]! + c[call]!);
			const taken = taking.filter(({ parameter }) => given[parameter] === value);
			return taken.length === given.filter((passed) => passed === value).length
				? taken.map(({ parameter, names, iterated }) => [
						parameter,
						{ names: iterated ? [...names, ITERATED] : names, written: [] },
					])
				: "use";
		}
		const copied = this.#copied.get(call);
		if (copied === undefined || (op[call] !== Op.Call && a[call] === value)) return "use";
		const first = b[call]! + (op[call] === Op.CallMethod ? 1 : 0);
		if (first > b[call]! && operands[b[call]!] === value) return "use";
		const passed: Array<readonly [number, FieldUse]> = [];
		// The body never sees an argument past its parameters.
		const count = Math.min(b[call]! + c[call]! - first, copied.parameters.length);
		for (let parameter = 0; parameter < count; parameter++) {
			if (operands[first + parameter] !== value) continue;
			const use = copied.parameters[parameter];
			if (use === undefined || use === null) return "use";
			passed.push([parameter, use]);
		}
		return passed.length > 1 && passed.some(([, { written }]) => written.length > 0)
			? "alias"
			: passed;
	}

	/** The operation that stands for a field that the copy in place of `call` leaves. */
	#leave(call: number, group: Group, name: string, parameter?: number): number {
		const value = this.#create(Op.Element, this.#analysis.ir.position[call]!, call);
		const field = { parameter, name, value, group };
		const left = this.#left.get(call);
		if (left === undefined) this.#left.set(call, [field]);
		else left.push(field);
		return value;
	}

	/**
	 * Keeps the objects of a group when a phi takes a record while the family goes on using it
	 * under its own name. A write under either name would have to show under both.
	 */
	#findSecondName(group: Group): void {
		const { predecessorStart, predecessors } = this.#analysis.predecessors;
		for (const { value, home, usedIn, takenIn, doubled } of group.records) {
			if (doubled) return keep(group, "alias", value);
			// Nothing uses a record past a block that its own does not dominate.
			const joins = new Set(
				[...takenIn].filter(
					(block) => block !== home && dominates(this.#dominators, home, block),
				),
			);
			if (joins.size === 0) continue;
			/** The blocks that start with a use of the record still to come. */
			const live = new Set(usedIn);
			for (const block of live) {
				if (joins.has(block)) return keep(group, "alias", value);
				for (let at = predecessorStart[block]!; at < predecessorStart[block + 1]!; at++) {
					if (!this.#spend(group)) return keep(group, "work", value);
					if (predecessors[at] !== home) live.add(predecessors[at]!);
				}
			}
		}
	}

	/**
	 * A field of a record, which the operation `user` accesses. That of a phi is a phi of
	 * what the fields of its inputs hold.
	 */
	#fieldOf(record: PrivateRecord, name: string, user: number): Field {
		const known = record.fields.get(name);
		if (known !== undefined) return known;
		const phis = this.#phis;
		const first = phis.length;
		const define = (of: PrivateRecord): Field => {
			const isPhi = this.#analysis.ir.op[of.value] === Op.Phi;
			const value = isPhi
				? this.#create(Op.Phi, this.#analysis.ir.position[of.value]!)
				: this.#madeValue(of, name);
			if (value === undefined) keep(of.group, "field", user);
			const field: Field = {
				record: of,
				blocks: [of.home],
				values: [value ?? -1],
				lastRead: -1,
				joinedIn: -1,
				found: undefined,
			};
			of.fields.set(name, field);
			if (isPhi) phis.push({ phi: value!, field, block: of.home, inputs: [] });
			return field;
		};
		const field = define(record);
		const { group } = record;
		for (let at = first; at < phis.length && group.keeper === undefined; at++) {
			const phi = phis[at]!;
			this.#analysis.visitPhi(phi.field.record.value, (input, jump, edge) => {
				if (!this.#spend(group)) {
					keep(group, "work", phi.field.record.value);
					return false;
				}
				const from = this.#analysis.blockOf[jump]!;
				if (!this.#runs(from)) return true;
				const source = this.#records.get(this.#resolve(input))!;
				this.#decideLeaving(from, {
					phi,
					edge,
					field: source.fields.get(name) ?? define(source),
				});
				return group.keeper === undefined;
			});
		}
		return field;
	}

	#create(op: number, position: number, a = 0, b = 0): number {
		return this.#analysis.ir.length + this.#created.push({ op, position, a, b }) - 1;
	}

	/** What the maker of a record gives a field, or undefined when it defines no such name. */
	#madeValue({ value: maker, group }: PrivateRecord, name: string): number | undefined {
		const { ir } = this.#analysis;
		if (ir.op[maker] === Op.Array) {
			if (name === "length") return this.#constant(ir.c[maker]);
			if (!isIndex(name)) return undefined;
			if (Number(name) < ir.c[maker]!) return ir.operands[ir.b[maker]! + Number(name)]!;
			// A locked prototype has no elements, and nothing can give it one.
			return ir.fixedBuiltins ? this.#constant(undefined) : undefined;
		}
		const isObject = ir.op[maker] === Op.Object;
		const { returns } = this.#copied.get(maker) ?? {};
		if (returns !== undefined)
			return returns.includes(name) ? this.#leave(maker, group, name) : undefined;
		let entries = this.#entries.get(maker);
		if (entries === undefined) {
			const names = isObject
				? ir.literals[ir.a[maker]!]!.map((property) => property.name)
				: this.#calls.get(maker)!.fields;
			entries = new Map(names.map((of, entry) => [of, entry]));
			this.#entries.set(maker, entries);
		}
		const entry = entries.get(name);
		if (isObject) {
			if (entry !== undefined) return ir.operands[ir.b[maker]! + entry]!;
			return isMissing(ir, name) ? this.#constant(undefined) : undefined;
		}
		let elements = this.#elements.get(maker);
		if (elements === undefined) {
			elements = Array.from({ length: entries.size - 1 }, (_, at) =>
				this.#create(Op.Element, ir.position[maker]!, maker, at + 1),
			);
			this.#elements.set(maker, elements);
		}
		return entry === 0 ? maker : elements[entry! - 1];
	}

	/** The operation that stands for a Number, or for `undefined`, wherever a field is one. */
	#constant(value: number | undefined): number {
		let constant = this.#constants.get(value);
		if (constant === undefined) {
			constant = this.#create(value === undefined ? Op.Undefined : Op.Number, 0, value);
			this.#constants.set(value, constant);
		}
		return constant;
	}

	#decideLeaving(block: number, input: Input): void {
		const { group } = input.field.record;
		group.last = Math.max(group.last, block);
		this.#last = Math.max(this.#last, block);
		const known = this.#leaving.get(block);
		if (known === undefined) this.#leaving.set(block, [input]);
		else known.push(input);
	}

	/** Walks the blocks once. Returns whether any record is left to take apart. */
	follow(): boolean {
		const { ir, blockOf } = this.#analysis;
		if (this.#groups.length === 0) return false;
		const accesses = this.#groups
			.flatMap((group) => group.accesses)
			.sort((left, right) => left.index - right.index);
		const writes = accesses.filter(({ stored }) => stored !== undefined);
		const loopEnds = writes.length === 0 ? undefined : findLoopEnds(this.#analysis);
		if (writes.length > 0 && loopEnds === undefined) this.#giveUp(0, "loop");
		const parents =
			loopEnds === undefined ? undefined : immediateDominators(this.#dominators);
		const { predecessorStart } = this.#analysis.predecessors;
		let first = ir.blocks;
		for (const { records, last } of this.#groups) {
			for (const { home } of records) first = Math.min(first, home);
			this.#last = Math.max(this.#last, last);
		}
		let nextWrite = 0;
		let nextAccess = 0;
		// A join in a loop asks what a later block brings back, so the end can move.
		for (let block = first; block <= this.#last; block++) {
			if (
				parents !== undefined &&
				!this.#closed &&
				predecessorStart[block + 1]! - predecessorStart[block]! > 1
			) {
				while (nextWrite < writes.length && blockOf[writes[nextWrite]!.index]! < block)
					nextWrite++;
				// A loop may bring back what it writes, and other paths what they wrote since the
				// block that all of them came through.
				const loopEnd = loopEnds!.get(block) ?? -1;
				const defined = this.#definitions.length;
				for (let at = nextWrite; at < writes.length && !this.#closed; at++) {
					const { index, record, name } = writes[at]!;
					if (blockOf[index]! > loopEnd) break;
					this.#join(record.fields.get(name)!, block, loopEnd);
				}
				for (let at = defined - 1; at >= 0 && !this.#closed; at--) {
					const definition = this.#definitions[at]!;
					if (definition.block <= parents[block]!) break;
					this.#join(definition.field, block);
				}
			}
			const end = ir.blockStart[block + 1]!;
			for (; (accesses[nextAccess]?.index ?? end) < end; nextAccess++) {
				const access = accesses[nextAccess]!;
				const { record, name, stored } = access;
				if (record.group.keeper !== undefined) continue;
				const field = record.fields.get(name)!;
				if (stored === undefined) access.found = this.#valueIn(field, block);
				else this.#define(field, block, stored);
			}
			for (const { phi, edge, field } of this.#leaving.get(block) ?? [])
				if (field.record.group.keeper === undefined)
					phi.inputs[edge] = this.#valueIn(field, block);
		}
		this.#keepShorter();
		if (this.#transfers !== undefined) this.#followTransfers(accesses, this.#transfers);
		this.#keepTogether();
		return this.#groups.some(({ keeper }) => keeper === undefined);
	}

	/**
	 * A removed holder's stores need no object for the value being stored. A surviving
	 * holder needs every object it could have held. Reads and field phis expose the
	 * exact values they carry, which can get their own turn on the rewritten SSA.
	 */
	#followTransfers(
		accesses: ReadonlyArray<Access>,
		transfers: ReadonlyArray<Transfer>,
	): void {
		const stores = new Set<number>();
		for (const { index, stored } of accesses) if (stored !== undefined) stores.add(index);
		const transferred = new Map<number, Group>();
		const groups = new Set<Group>();
		for (const { record, value, holder, at, store } of transfers) {
			const { group } = record;
			if (group.keeper !== undefined) continue;
			const owner = this.#groupOf(holder);
			if (
				owner === undefined ||
				owner.keeper !== undefined ||
				(store && !stores.has(at))
			) {
				keep(group, "containment", at);
				continue;
			}
			group.holders.add(owner);
			transferred.set(value, group);
			groups.add(group);
		}
		if (groups.size === 0) return;
		const expose = (holder: Group, value: number, at: number) => {
			const group = transferred.get(value) ?? this.#groupOf(value);
			if (group === undefined || !groups.has(group)) return;
			keep(group, "containment", at);
			const projected = (this.#projected ??= new Map<Group, Set<Group>>());
			const holders = projected.get(group);
			if (holders === undefined) projected.set(group, new Set([holder]));
			else holders.add(holder);
		};
		for (const { record, index, found, gives } of accesses)
			if (gives !== undefined && record.group.keeper === undefined)
				expose(record.group, found, index);
		for (const { field, inputs } of this.#phis) {
			const { group } = field.record;
			if (group.keeper !== undefined) continue;
			for (const input of inputs) expose(group, input, field.record.value);
		}
	}

	/** Makes another look at members whose containing access is gone. */
	exposed(): Array<number> | undefined {
		if (this.#projected === undefined) return undefined;
		const makers: Array<number> = [];
		for (const [group, holders] of this.#projected) {
			if (![...holders].some(({ keeper }) => keeper === undefined)) continue;
			for (const { value } of group.records)
				if (isLiteral(this.#analysis.ir.op[value]!)) makers.push(value);
		}
		return makers.length === 0 ? undefined : makers.sort((left, right) => left - right);
	}

	/**
	 * Keeps the records that go with one that is kept: what it holds, and those that a call
	 * passes to an entry or gets from it.
	 */
	#keepTogether(): void {
		const { ir } = this.#analysis;
		const following = new Map<Group, Array<readonly [group: Group, at: number]>>();
		const follow = (leader: Group, group: Group, at: number) => {
			const known = following.get(leader);
			if (known === undefined) following.set(leader, [[group, at]]);
			else known.push([group, at]);
		};
		for (const group of this.#groups)
			for (const holder of group.holders) follow(holder, group, holder.records[0]!.value);
		for (const [call, takes] of this.#taking) {
			const values = takes.map(({ parameter }) => ir.operands[ir.b[call]! + parameter]!);
			if (this.#calls.has(call)) values.push(call);
			const groups = values.flatMap((value) => this.#groupOf(value) ?? []);
			for (const group of groups) {
				if (groups.length < values.length) keep(group, "use", call);
				for (const other of groups) if (other !== group) follow(group, other, call);
			}
		}
		// Also those that kept their object from the start, which are in no list of groups.
		const kept = [...following.keys()].filter(({ keeper }) => keeper !== undefined);
		for (const leader of kept)
			for (const [group, at] of following.get(leader) ?? []) {
				if (group.keeper !== undefined) continue;
				keep(group, "containment", at);
				kept.push(group);
			}
	}

	#groupOf(value: number): Group | undefined {
		return this.#records.get(value)?.group;
	}

	/** The calls that answer with fields or get them, now that it is known what is kept. */
	entered(): ReadonlySet<number> {
		const { ir } = this.#analysis;
		const isApart = (value: number) => {
			const group = this.#groupOf(value);
			return group !== undefined && group.keeper === undefined;
		};
		const answered = [...this.#calls.keys()].filter(isApart);
		const taking = [...this.#taking.keys()].filter((call) =>
			this.#taking
				.get(call)!
				.every(({ parameter }) => isApart(ir.operands[ir.b[call]! + parameter]!)),
		);
		return new Set([...answered, ...taking]);
	}

	/** Leaves out the groups whose phis take more code than their objects and accesses. */
	#keepShorter(): void {
		const { ir } = this.#analysis;
		const moves = new Map<Group, number>();
		for (const { field, inputs } of this.#phis) {
			const { group } = field.record;
			if (!group.required) moves.set(group, (moves.get(group) ?? 0) + inputs.length);
		}
		for (const [group, count] of moves) {
			let bytes = 0;
			for (const { stored } of group.accesses)
				bytes += operationBytes(stored === undefined ? Op.GetNamed : Op.SetNamed, false);
			for (const { value } of group.records)
				if (isLiteral(ir.op[value]!)) bytes += operationBytes(ir.op[value]!, false);
			if (count * MOVE_BYTES > bytes) keep(group, "size", group.records[0]!.value);
		}
	}

	/** Leaves out what still needs its writes followed in `block` or after it. */
	#giveUp(block: number, because: KeptBecause = "work"): void {
		this.#closed = true;
		for (const group of this.#groups)
			if (group.written && group.last >= block)
				keep(group, because, group.records[0]!.value);
	}

	/** The value a field has at the end of what the walk has seen of `block`. */
	#valueIn(field: Field, block: number): number {
		const { found, values } = field;
		const count = values.length;
		// What held in a block holds in all it dominates until there is another definition.
		if (found?.count === count && dominates(this.#dominators, found.block, block))
			return values[found.at]!;
		let at = count - 1;
		for (; at > 0 && !this.#holds(field, at, block); at--)
			if (!this.#spend(field.record.group)) {
				this.#giveUp(block);
				break;
			}
		if (at < count - 1) field.found = { count, block, at };
		return values[at]!;
	}

	#holds({ blocks }: Field, definition: number, block: number): boolean {
		return dominates(this.#dominators, blocks[definition]!, block);
	}

	#define(field: Field, block: number, value: number): void {
		const { blocks, values } = field;
		if (blocks.at(-1) === block) values[values.length - 1] = value;
		else {
			blocks.push(block);
			values.push(value);
			this.#definitions.push({ field, block });
		}
	}

	/**
	 * Gives a field a definition in a block where edges may bring different values. In the
	 * header of a loop that writes the field, `loopEnd` is the last block of that loop.
	 */
	#join(field: Field, block: number, loopEnd = -1): void {
		const { record, blocks, values } = field;
		const { group, home } = record;
		const isRead = Math.max(field.lastRead, record.lastTaken) >= block;
		if (
			field.joinedIn === block ||
			group.keeper !== undefined ||
			!isRead ||
			home >= block ||
			!this.#holds(field, 0, block)
		) {
			if (!this.#spend()) this.#giveUp(block);
			return;
		}
		field.joinedIn = block;
		// What the loop reads before it writes, the next round reads.
		field.lastRead = Math.max(field.lastRead, loopEnd);
		const { predecessorStart, predecessors } = this.#analysis.predecessors;
		const first = predecessorStart[block]!;
		const inputs: Array<number> = [];
		const back: Array<number> = [];
		const held = new Set<number>();
		let last = blocks.length - 1;
		// Predecessors are in order, and so are definitions, so both are gone through once.
		for (let edge = predecessorStart[block + 1]! - first - 1; edge >= 0; edge--) {
			const from = predecessors[first + edge]!;
			if (!this.#enters(from, block)) continue;
			let afford = this.#spend();
			if (from >= block) back.push(edge);
			else {
				for (; blocks[last]! > from && afford; last--)
					if (!held.has(last)) afford = this.#spend();
				let at = last;
				for (; afford && !this.#holds(field, at, from); at--) afford = this.#spend();
				inputs[edge] = values[at]!;
				held.add(at);
			}
			if (!afford) {
				this.#giveUp(block);
				return;
			}
		}
		const [only, ...others] = new Set([...held].map((at) => values[at]!));
		if (loopEnd < 0 && only !== undefined && others.length === 0) {
			// Edges that are gone can leave a definition here that doesn't dominate the block.
			if (held.size > 1 || !this.#holds(field, held.values().next().value!, block))
				this.#define(field, block, only);
			return;
		}
		const value = this.#create(Op.Phi, this.#analysis.ir.position[record.value]!);
		const phi: FieldPhi = { phi: value, field, block, inputs };
		this.#phis.push(phi);
		this.#define(field, block, value);
		for (const edge of back)
			this.#decideLeaving(predecessors[first + edge]!, { phi, edge, field });
	}

	/**
	 * Leaves the records that are taken apart out of a graph of the family, to which nothing
	 * was added yet. With `sweeps` it also leaves out what only they read, for a family that no
	 * later pass looks through. Returns what each copied call gets and leaves instead.
	 */
	edit(
		graph: Graph,
		forward: Forwarding,
		sweeps: boolean,
	): ReadonlyMap<number, CopiedFields> {
		const { ir, blockOf } = this.#analysis;
		this.#addCreated(graph);
		const removed = new Set<number>();
		const joined = new Set<number>();
		const returns = new Set<number>();
		const given = new Map<number, Map<number, Map<string, number>>>();
		for (const { keeper, records, accesses, checks, isLate } of this.#groups) {
			if (keeper !== undefined) continue;
			for (const { value, home } of records)
				if (isLate) continue;
				else if (isLiteral(ir.op[value]!)) removed.add(value);
				else if (ir.op[value] === Op.Phi) {
					removed.add(value);
					joined.add(home);
				}
			for (const check of checks) removed.add(check);
			for (const { index, name, stored, parameter, gives, found } of accesses) {
				if (parameter !== undefined) {
					if (stored !== undefined) continue;
					const parameters = given.get(index) ?? new Map<number, Map<string, number>>();
					given.set(index, parameters);
					const values = parameters.get(parameter) ?? new Map<string, number>();
					parameters.set(parameter, values.set(name, found));
				} else if (ir.op[index] !== Op.Return) {
					removed.add(gives ?? index);
					if (gives !== undefined) forward.set(gives, found);
				} else if (!returns.has(index)) {
					// The first field takes the place of the record, and the others follow it.
					returns.add(index);
					graph.a[index] = found;
					graph.b[index] = graph.operands.length;
				} else graph.c[index] = graph.operands.push(found) - graph.b[index]!;
			}
		}
		this.#readReturned(graph, returns);
		if (sweeps) this.#sweep(removed);
		for (const call of this.entered()) {
			const takes = this.#taking.get(call);
			if (takes === undefined) continue;
			this.#passFields(graph, call, takes, given.get(call) ?? new Map());
			given.delete(call);
		}
		const changed = new Set(joined);
		for (const index of removed) changed.add(blockOf[index]!);
		for (const maker of this.#elements.keys())
			if (this.#groupOf(maker)!.keeper !== undefined) this.#elements.delete(maker);
			else changed.add(blockOf[maker]!);
		for (const block of changed)
			graph.blocks[block] = graph.blocks[block]!.flatMap((index) =>
				removed.has(index) ? [] : [index, ...(this.#elements.get(index) ?? [])],
			);
		for (const { keeper, isLate, records } of this.#groups)
			if (keeper === undefined && isLate) this.#makeObject(graph, records[0]!);
		for (const block of joined) this.#passFewer(graph, block, removed);
		this.#placePhis(graph);
		graph.blocks[0]!.unshift(...this.#constants.values());
		const copied = new Map<number, CopiedFields>();
		for (const [call, parameters] of given)
			copied.set(call, { given: parameters, left: [] });
		for (const [call, fields] of this.#left) {
			const left = fields.filter(({ group }) => group.keeper === undefined);
			if (left.length > 0)
				copied.set(call, { given: copied.get(call)?.given ?? new Map(), left });
		}
		return copied;
	}

	/** Has a family make the object of a record itself that a call gives the fields of. */
	#makeObject(graph: Graph, { value: maker, home, fields }: PrivateRecord): void {
		const { ir, fates } = this.#analysis;
		if (isLiteral(ir.op[maker]!)) return;
		const made = this.#madeOf(maker)!;
		graph.a.push(0);
		graph.b.push(0);
		graph.c.push(0);
		graph.position.push(ir.position[maker]!);
		const object = graph.op.push(Op.Object) - 1;
		// The lists of calls that get fields have moved, and nothing reads the old ones.
		for (const { site, slot } of fates.of(maker)) {
			if (typeof slot === "object") graph.operands[slot.list] = object;
			else graph[slot][site] = object;
		}
		makeRecord(
			graph,
			object,
			made,
			made.names.map((name) => fields.get(name)!.values[0]!),
		);
		const block = graph.blocks[home]!;
		const further = this.#elements.get(maker)?.length ?? 0;
		block.splice(block.indexOf(maker) + 1 + further, 0, object);
	}

	/** Has a return read the fields of a record that stays an object. */
	#readReturned(graph: Graph, returns: ReadonlySet<number>): void {
		const names = this.#returned;
		if (names === undefined) return;
		const { ir } = this.#analysis;
		for (let block = 0; block < ir.blocks; block++) {
			const last = ir.blockStart[block + 1]! - 1;
			if (ir.op[last] !== Op.Return || returns.has(last)) continue;
			const reads = names.map((name) => {
				const [op, key] = readOf(graph, name);
				graph.a.push(ir.a[last]!);
				graph.b.push(key);
				graph.c.push(0);
				graph.position.push(ir.position[last]!);
				return graph.op.push(op) - 1;
			});
			graph.blocks[block]!.splice(-1, 0, ...reads);
			graph.a[last] = reads[0]!;
			graph.b[last] = graph.operands.length;
			graph.c[last] = graph.operands.push(...reads.slice(1)) - graph.b[last];
		}
	}

	/** Passes fields in the places of the records that an entry takes them of. */
	#passFields(
		graph: Graph,
		call: number,
		takes: ReadonlyArray<TakenRecord>,
		values: ReadonlyMap<number, ReadonlyMap<string, number>>,
	): void {
		const { ir } = this.#analysis;
		const passed = passedTo(ir.c[call]!, takes).map(([argument, field]) =>
			field === undefined
				? ir.operands[ir.b[call]! + argument]!
				: values.get(argument)!.get(field)!,
		);
		graph.b[call] = graph.operands.length;
		graph.c[call] = passed.length;
		graph.operands.push(...passed);
	}

	/** What a pass that is rewriting the family itself has to do to leave the records out. */
	fold(graph: Graph): FoldedRecords {
		this.#addCreated(graph);
		const isApart = ({ keeper }: Group) => keeper === undefined;
		const apart = this.#groups.filter(isApart);
		return {
			removed: apart.flatMap(({ accesses, replaced, checks }) => [
				...accesses.map(({ index, gives = index }) => gives),
				...replaced.map(({ gives }) => gives),
				...checks,
			]),
			reads: new Map(
				apart.flatMap(({ accesses }) =>
					accesses.flatMap(({ gives, found }) =>
						gives === undefined ? [] : [[gives, found] as const],
					),
				),
			),
			phis: this.#phis.filter(({ field }) => isApart(field.record.group)),
			constants: [...this.#constants.values()],
		};
	}

	#addCreated(graph: Graph): void {
		for (const { op, position, a, b } of this.#created) {
			graph.op.push(op);
			graph.a.push(op === Op.Number ? graph.constants.push(a) - 1 : a);
			graph.b.push(b);
			graph.c.push(0);
			graph.position.push(position);
		}
	}

	/**
	 * Adds to `removed` what only its operations read, and nothing observes: what a literal
	 * gave a field that is written before it is read, for one.
	 */
	#sweep(removed: Set<number>): void {
		const { ir, fates } = this.#analysis;
		const fields = new Set<number>();
		for (const { keeper, accesses } of this.#groups)
			if (keeper === undefined) for (const { found } of accesses) fields.add(found);
		for (const { inputs } of this.#phis) for (const input of inputs) fields.add(input);
		const isPrimitive = (value: number) =>
			value < ir.length && ((kindsByOperation(ir, value) ?? ANY) & ~PRIMITIVE) === 0;
		const isRead = (value: number) => {
			for (const { site } of fates.of(value))
				if (!this.#spend() || !removed.has(site)) return true;
			return false;
		};
		for (const reader of removed)
			forEachValueOperand(ir, reader, (value) => {
				if (removed.has(value) || fields.has(value) || ir.op[value] === Op.Phi) return;
				const effects = effectsOf(ir, value, { isPrimitive, mayBeString: () => true });
				if ((effects & OBSERVABLE) === 0 && !isRead(value)) removed.add(value);
			});
	}

	/** Has the jumps into a block pass nothing to the phis that are `removed` from it. */
	#passFewer(graph: Graph, block: number, removed: ReadonlySet<number>): void {
		const { ir } = this.#analysis;
		const { predecessorStart, predecessors } = this.#analysis.predecessors;
		const first = ir.blockStart[block]!;
		for (let at = predecessorStart[block]!; at < predecessorStart[block + 1]!; at++) {
			const jump = ir.blockStart[predecessors[at]! + 1]! - 1;
			const passed = [...ir.operands.subarray(ir.b[jump], ir.b[jump]! + ir.c[jump]!)];
			const left = passed.filter((_, phi) => !removed.has(first + phi));
			graph.b[jump] = graph.operands.length;
			graph.c[jump] = left.length;
			for (const value of left) graph.operands.push(value);
		}
	}

	#placePhis(graph: Graph): void {
		const { ir } = this.#analysis;
		const { predecessorStart, predecessors } = this.#analysis.predecessors;
		const added = new Map<number, Array<number>>();
		for (const { phi, field, block, inputs } of this.#phis) {
			if (field.record.group.keeper !== undefined) continue;
			graph.phiInputs.set(phi, inputs);
			const others = added.get(block);
			if (others !== undefined) {
				others.push(phi);
				continue;
			}
			added.set(block, [phi]);
			const edges = graph.edges[block]!;
			for (let at = predecessorStart[block]!; at < predecessorStart[block + 1]!; at++) {
				const from = predecessors[at]!;
				const last = ir.blockStart[from + 1]! - 1;
				const second =
					ir.op[last] !== Op.Jump &&
					(ir.b[last] !== block || edges.at(-1)?.from === from);
				edges.push({ from, slot: second ? 1 : 0 });
			}
		}
		for (const [block, phis] of added) {
			const body = graph.blocks[block]!;
			const first = body.findIndex((index) => graph.op[index] !== Op.Phi);
			graph.blocks[block] = [...body.slice(0, first), ...phis, ...body.slice(first)];
		}
	}
}

/**
 * The dominators once branches are folded. With an edge gone, a block can dominate one
 * that it didn't before, such as the end of the only arm that is left.
 */
function dominatorsOf(ir: FamilyIr, { taken }: Folded): DominatorTree {
	const op = ir.op.slice();
	const a = ir.a.slice();
	for (let block = 0; block < ir.blocks; block++) {
		if (taken[block] === Taken.either) continue;
		const branch = ir.blockStart[block + 1]! - 1;
		op[branch] = Op.Jump;
		a[branch] = (taken[block] === Taken.truthy ? ir.b : ir.c)[branch]!;
	}
	return dominatorTree({ ...ir, op, a });
}

/**
 * Per header of a loop: the last block that can be in it, or undefined when a loop can be
 * entered elsewhere. Blocks are in reverse postorder, so only an edge back comes from a
 * later block. A block of a loop can lie behind the loop's own last edge back, but then it
 * leaves through one to a header inside, whose loop ends behind it.
 */
function findLoopEnds(analysis: FamilyAnalysis): ReadonlyMap<number, number> | undefined {
	const { predecessorStart, predecessors } = analysis.predecessors;
	const ends = new Map<number, number>();
	/** Headers after the block that no loop found so far has inside, the nearest last. */
	const outermost: Array<number> = [];
	for (let block = analysis.ir.blocks - 1; block >= 0; block--) {
		let end = -1;
		for (let at = predecessorStart[block]!; at < predecessorStart[block + 1]!; at++) {
			const from = predecessors[at]!;
			if (from < block) continue;
			if (!dominates(analysis.dominators, block, from)) return undefined;
			end = Math.max(end, from);
		}
		if (end < 0) continue;
		while (outermost.length > 0 && outermost.at(-1)! <= end)
			end = Math.max(end, ends.get(outermost.pop()!)!);
		ends.set(block, end);
		outermost.push(block);
	}
	return ends;
}

/** The first thing that is found to keep the objects of a group is the one reported. */
function keep(group: Group, because: KeptBecause, at: number): void {
	group.keeper ??= { because, at };
}

/** The values an entry returns, through phis. A literal it only reads keeps its object. */
function returnedValues(analysis: FamilyAnalysis): ReadonlySet<number> {
	const { ir } = analysis;
	const { phiStart, phiValues } = analysis.phis;
	const returned = new Set<number>();
	for (let block = 0; block < ir.blocks; block++) {
		const last = ir.blockStart[block + 1]! - 1;
		if (ir.op[last] === Op.Return) returned.add(ir.a[last]!);
	}
	for (const value of returned)
		for (let entry = phiStart[value]!; entry < phiStart[value + 1]!; entry++)
			returned.add(phiValues[entry]!);
	return returned;
}

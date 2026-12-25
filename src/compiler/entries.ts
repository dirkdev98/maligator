import type {
	ArgumentUses,
	CallRequest,
	FamilyCalls,
	NumericUse,
	Origin,
	ParameterSet,
	PassedRecord,
} from "./calls.ts";
import {
	fieldKey,
	NEVER,
	readFields,
	readsAlone,
	readsFields,
	Root,
	rootOf,
	SIGNATURE_PARAMETERS,
} from "./calls.ts";
import { MEAN_BYTES } from "./code-size.ts";
import { MAX_FIELDS } from "./demand.ts";
import type { Signature } from "./ir.ts";
import type { LimitsProfile } from "./limits.ts";
import { ANY, Type } from "./value-types.ts";

/**
 * Which functions of a module get a second entry, for the calls that need less than the
 * public one gives. A function gets at most one, for what its callers in the module ask
 * for together. The choice reads the summaries alone, so a build that lowers one
 * declaration makes the same one as a clean build.
 */

export interface PrivateEntry {
	readonly family: string;
	/**
	 * The fields it returns, in order, for the callers in its module that read nothing
	 * else of the object it makes. Empty when it returns what the function returns.
	 */
	readonly fields: ReadonlyArray<string>;
	/** The parameters that it gets the fields of, as arguments in the place of the object. */
	readonly takes?: ReadonlyArray<TakenRecord>;
	/** Left out when it takes an argument vector like the public entry. */
	readonly signature?: Signature;
	/** A builtin that the function is passed to calls it with Numbers. */
	readonly callback?: true;
}

/**
 * A parameter of which a private entry gets some fields in place of the object. The entry
 * reads nothing else of it, and each caller passes an object that defines all of them.
 */
export interface TakenRecord {
	readonly parameter: number;
	readonly names: ReadonlyArray<string>;
}

/** What an entry gets as each of its arguments: one of its function, or a field of that. */
export function passedTo(
	parameters: number,
	takes: ReadonlyArray<TakenRecord> = [],
): Array<readonly [parameter: number, field?: string]> {
	return Array.from({ length: parameters }, (_, parameter) => {
		const taken = takes.find((record) => record.parameter === parameter);
		return taken === undefined
			? [[parameter] as const]
			: taken.names.map((name) => [parameter, name] as const);
	}).flat();
}

/** Which field travels at which place, in one text that two sides can compare. */
export function fieldOrder({
	fields,
	takes = [],
}: {
	readonly fields: ReadonlyArray<string>;
	readonly takes?: ReadonlyArray<TakenRecord> | undefined;
}): string {
	return JSON.stringify([
		fields,
		takes.map(({ parameter, names }) => [parameter, names]),
	]);
}

/** Whether a call passes an object for every parameter that an entry gets the fields of. */
export function passesRecords(
	{ records }: Pick<CallRequest, "records">,
	takes: ReadonlyArray<TakenRecord>,
): boolean {
	return takes.every(({ parameter, names }) => defines(records?.[parameter], names));
}

function defines(
	record: PassedRecord | null | undefined,
	names: Iterable<string>,
): boolean {
	if (!record || !("names" in record)) return false;
	return [...names].every((name) => record.names.includes(name));
}

/**
 * Thrown when code can't keep what a private entry was chosen for: a call passes it
 * something else than it takes, or it returns something else than its callers count on.
 * The build then does without the entry and those that were chosen together with it.
 */
export class EntryContradiction extends Error {
	/** Names the entry that can't be kept. */
	readonly symbol: string;

	constructor(symbol: string, message: string) {
		super(message);
		this.name = "EntryContradiction";
		this.symbol = symbol;
	}
}

interface EntryCandidate {
	readonly name: string;
	readonly operations: number;
	readonly calls?: FamilyCalls;
}

/** Names the function of the module that a request most likely reaches. */
type CalleeOf = (request: CallRequest) => string | undefined;

/**
 * An entry that `isContradicted` is left out, and so is every one that calls it or that it
 * calls, however many calls are between them: they were chosen for what the others take
 * and give.
 */
export function privateEntries(
	families: ReadonlyArray<EntryCandidate>,
	calleeOf: CalleeOf,
	limits: LimitsProfile,
	isContradicted: (entry: PrivateEntry) => boolean = () => false,
): Array<PrivateEntry> {
	const shapes = recordEntries(families, limits);
	const passed = passedNumbers(families, shapes);
	const numbers = numericEntries(families, shapes, passed, calleeOf, limits);
	const entries = families.flatMap(({ name, calls }): Array<PrivateEntry> => {
		const { fields, takes } = shapes.get(name) ?? WHOLE;
		const numeric = numbers.get(name);
		if (fields.length === 0 && takes.length === 0 && numeric === undefined) return [];
		if (takes.length === 0) return [{ family: name, fields, ...numeric }];
		const taken = passed.get(name);
		// More than fit in registers come in a vector, like the arguments of any function.
		if (taken === undefined) return [{ family: name, fields, takes }];
		const parameters = taken.places.map((_, at) =>
			(taken.numbers & (1 << at)) === 0 ? ANY : Type.number,
		);
		const isNumber =
			taken.isClosed &&
			calls!.numeric !== undefined &&
			returnsNumber(calls!.numeric, taken.known);
		const returns = isNumber ? Type.number : ANY;
		return [{ family: name, fields, takes, signature: { parameters, returns } }];
	});
	const contradicted = entries.filter(isContradicted);
	if (contradicted.length === 0) return entries;
	const refused = connected(families, calleeOf, entries, contradicted);
	return entries.filter(({ family }) => !refused.has(family));
}

/** The records that an entry does without. */
type Shape = Required<Pick<PrivateEntry, "fields" | "takes">>;

const WHOLE: Shape = { fields: [], takes: [] };

/** Per function that gets an entry for the records it takes or returns: which ones. */
function recordEntries(
	families: ReadonlyArray<EntryCandidate>,
	limits: LimitsProfile,
): Map<string, Shape> {
	const returned = returnedFields(families, limits);
	const taken = takenRecords(families, returned, limits);
	const shapes = new Map<string, Shape>();
	for (const [name, { fields }] of returned) shapes.set(name, { fields, takes: [] });
	for (const [name, taker] of taken)
		shapes.set(name, {
			fields: taker.splits ? returned.get(name)!.fields : [],
			takes: takesOf(taker),
		});
	return shapes;
}

interface ReturnedFields {
	readonly fields: ReadonlyArray<string>;
	/** How many requests use the result for nothing else. */
	readonly requests: number;
}

/** Per function that can return the fields of its object to enough callers: those fields. */
function returnedFields(
	families: ReadonlyArray<EntryCandidate>,
	limits: LimitsProfile,
): Map<string, ReturnedFields> {
	const records = new Map<
		string,
		{ bytes: number; fields: Set<string>; requests: number }
	>();
	for (const { name, calls } of families)
		if (calls?.result?.record !== undefined)
			records.set(name, { ...calls.result.record, fields: new Set(), requests: 0 });
	const entries = new Map<string, ReturnedFields>();
	if (records.size === 0) return entries;
	const defined = new Map(
		families.map(({ name, calls }) => [name, calls?.result?.fields ?? {}]),
	);
	for (const { calls } of families)
		for (const request of calls?.requests ?? []) {
			const demand = request.consumes?.demand;
			if (demand === undefined) continue;
			const family = calledFunction(request);
			const record = records.get(family);
			const has = defined.get(family)!;
			if (record === undefined || !demand.every((name) => Object.hasOwn(has, name)))
				continue;
			record.requests++;
			for (const name of demand) record.fields.add(name);
		}
	for (const { name, operations } of families) {
		const record = records.get(name);
		if (
			record !== undefined &&
			record.fields.size <= MAX_FIELDS &&
			operations <= limits.record * record.requests &&
			record.bytes <= limits.record * MEAN_BYTES * record.requests
		)
			entries.set(name, {
				fields: [...record.fields].sort(),
				requests: record.requests,
			});
	}
	return entries;
}

/** A function with parameters that an entry could get the fields of. */
interface Taker {
	readonly name: string;
	readonly operations: number;
	readonly bytes: number;
	readonly parameters: number;
	/** Per parameter that its entry takes apart: the names it needs. Loses entries only. */
	readonly names: Map<number, Set<string>>;
	/** The parameters it hands to another function, or to itself, and as which argument. */
	readonly hands: Array<readonly [parameter: number, to: Taker, argument: number]>;
	/** The calls that pass it records, with the function that makes each if that is one too. */
	readonly calls: Array<readonly [from: Taker | undefined, request: CallRequest]>;
	/** What to look at again once this one loses a parameter or needs another name. */
	readonly affects: Set<Taker>;
	/** Whether its entry returns the fields of its object as well. */
	splits: boolean;
}

/**
 * Chooses the parameters that entries get the fields of, for calls that make an object for
 * nothing else.
 *
 * A function that hands such an object on needs an entry of the other one that does without
 * it too. So each starts with every parameter it can take apart, and its calls count as if
 * they pass on the fields. From there functions only lose parameters: those that too few
 * calls pass a record for, and those that they hand to a parameter that is lost. In the end
 * no entry stays that only other entries call.
 */
function takenRecords(
	families: ReadonlyArray<EntryCandidate>,
	returned: ReadonlyMap<string, ReturnedFields>,
	limits: LimitsProfile,
): Map<string, Taker> {
	const takers = new Map<string, Taker>();
	for (const { name, operations, calls } of families) {
		const { bytes, parameters = [] } = calls?.arguments ?? {};
		if (bytes === undefined) continue;
		const names = new Map(
			parameters.flatMap((use, at) =>
				use !== null && readsAlone(use) ? [[at, new Set(use.reads)] as const] : [],
			),
		);
		takers.set(name, {
			name,
			operations,
			bytes,
			parameters: parameters.length,
			names,
			hands: [],
			calls: [],
			affects: new Set(),
			splits: returned.has(name),
		});
	}
	if (takers.size === 0) return takers;
	const takerOf = (callee: Origin) =>
		callee.startsWith(Root.function) ? takers.get(callee.slice(1)) : undefined;
	for (const { name, calls } of families) {
		const from = takers.get(name);
		for (const request of calls?.requests ?? []) {
			if (request.records === undefined) continue;
			const to = takerOf(request.callee[0]!);
			if (to === undefined) continue;
			to.calls.push([from, request]);
			from?.affects.add(to);
		}
		for (const parameter of from?.names.keys() ?? [])
			for (const [callee, argument] of calls!.arguments!.parameters[parameter]!.calls ??
				[]) {
				const to = takerOf(callee);
				if (to === undefined) from!.names.delete(parameter);
				// An argument past the parameters of a function is lost there.
				else if (argument < to.parameters) {
					from!.hands.push([parameter, to, argument]);
					to.affects.add(from!);
				}
			}
	}
	const pending = new Set(takers.values());
	for (const taker of pending) {
		pending.delete(taker);
		let changed = false;
		while (followHands(taker) || settleTaken(taker, returned, limits)) changed = true;
		if (changed) for (const affected of taker.affects) pending.add(affected);
	}
	const reached = new Set<Taker>();
	for (const taker of takers.values())
		if (taker.calls.some(([, request]) => passesRecords(request, takesOf(taker))))
			reached.add(taker);
	for (const { names, hands } of reached)
		for (const [parameter, to] of hands) if (names.has(parameter)) reached.add(to);
	return new Map(
		[...takers].filter(([, taker]) => taker.names.size > 0 && reached.has(taker)),
	);
}

function takesOf({ names }: Taker): Array<TakenRecord> {
	return [...names].map(([parameter, of]) => ({ parameter, names: [...of].sort() }));
}

/**
 * Leaves out the parameters that a function hands to one that needs the object, and adds the
 * names that the others are read for. Returns whether anything changed.
 */
function followHands({ names, hands }: Taker): boolean {
	let changed = false;
	for (const [parameter, to, argument] of hands) {
		const own = names.get(parameter);
		if (own === undefined) continue;
		const needed = to.names.get(argument);
		const before = own.size;
		if (needed === undefined) names.delete(parameter);
		else for (const name of needed) own.add(name);
		changed ||= needed === undefined || own.size > before;
	}
	return changed;
}

/** The most arguments that an entry gets in the place of those of its function. */
const PASSED_FIELDS = MAX_FIELDS;

/**
 * Leaves the parameters that save the most objects over the calls that pass a record for
 * all of them, unless that doesn't pay for the entry or returning fields alone saves more.
 * Returns whether any is lost.
 */
function settleTaken(
	taker: Taker,
	returned: ReadonlyMap<string, ReturnedFields>,
	limits: LimitsProfile,
): boolean {
	const { name, names, calls, operations, bytes, parameters } = taker;
	if (names.size === 0) return false;
	/** The calls of other functions, by what their entry can do without. */
	const votes = new Map<number, number>();
	for (const [from, { records, consumes }] of calls) {
		if (from === taker) continue;
		let taken: ParameterSet = 0;
		for (const [parameter, needed] of names) {
			const record = records![parameter];
			const isPassed =
				record && "parameter" in record
					? from?.names.has(record.parameter)
					: defines(record, needed);
			if (isPassed) taken |= 1 << parameter;
		}
		const vote = 2 * taken + (taker.splits && consumes?.demand !== undefined ? 1 : 0);
		if (taken !== 0) votes.set(vote, (votes.get(vote) ?? 0) + 1);
	}
	let best = 0;
	let most = returned.get(name)?.requests ?? 0;
	for (const offer of new Set([...votes.keys()].flatMap((vote) => [vote, vote & ~1]))) {
		const taken = offer >> 1;
		let passed = parameters - sizeOf(taken);
		for (const [parameter, needed] of names)
			if ((taken & (1 << parameter)) !== 0) passed += needed.size;
		if (passed > PASSED_FIELDS) continue;
		let served = 0;
		for (const [vote, count] of votes) if ((offer & ~vote) === 0) served += count;
		if (
			served * sizeOf(offer) <= most ||
			operations > limits.record * served ||
			bytes > limits.record * MEAN_BYTES * served
		)
			continue;
		most = served * sizeOf(offer);
		best = offer;
	}
	const before = names.size;
	for (const parameter of names.keys())
		if ((best & (2 << parameter)) === 0) names.delete(parameter);
	const changed = names.size < before || (taker.splits && (best & 1) === 0);
	taker.splits &&= (best & 1) === 1;
	return changed;
}

/** An entry that takes fields, each in a register, and which of its arguments are Numbers. */
interface FieldTaker {
	readonly takes: ReadonlyArray<TakenRecord>;
	readonly places: ReturnType<typeof passedTo>;
	readonly use: NumericUse | undefined;
	/** The bit of each place in the sets of its function, or 0 for a field only others read. */
	readonly bits: ReadonlyArray<ParameterSet>;
	/** The places that are Numbers in every call, a bit each. */
	numbers: number;
	/** The same as a set of its function. */
	known: ParameterSet;
	/** Whether every call that its function makes of itself goes to the entry. */
	isClosed: boolean;
	readonly calls: Set<FieldTaker>;
	/** Its calls of functions that take whole arguments, with what those compute. */
	readonly passes: Array<readonly [callee: NumericUse, request: CallRequest]>;
	/**
	 * Per call that reaches it: the entry that makes it, or nothing for a public function, and
	 * the names of the fields that other calls of the same function may store to.
	 */
	readonly callers: Array<
		readonly [
			from: FieldTaker | undefined,
			request: CallRequest,
			written: ReadonlySet<string>,
		]
	>;
}

/**
 * The arguments that entries for fields take as Numbers. Such an entry has no copy for other
 * callers, so it takes what all of them pass. All places start as Numbers and lose that by
 * a call that passes something else, which the entries it calls in turn notice. Of what is
 * left, an entry keeps the places that save a conversion there or in one that it calls.
 */
function passedNumbers(
	families: ReadonlyArray<EntryCandidate>,
	shapes: ReadonlyMap<string, Shape>,
): ReadonlyMap<string, FieldTaker> {
	const takers = new Map<string, FieldTaker>();
	if (shapes.size === 0) return takers;
	for (const { name, calls } of families) {
		const { takes } = shapes.get(name) ?? WHOLE;
		if (takes.length === 0) continue;
		const uses = calls!.arguments!;
		const places = passedTo(uses.parameters.length, takes);
		if (places.length > SIGNATURE_PARAMETERS) continue;
		const taker: FieldTaker = {
			takes,
			places,
			use: calls!.numeric,
			bits: bitsOf(places, uses),
			numbers: 0,
			known: 0,
			isClosed: true,
			calls: new Set(),
			passes: [],
			callers: [],
		};
		setNumbers(taker, (1 << places.length) - 1);
		takers.set(name, taker);
	}
	if (takers.size === 0) return takers;
	const uses = new Map(families.map(({ name, calls }) => [name, calls]));
	for (const { name, calls } of families) {
		const from = takers.get(name);
		const written = new Set<string>();
		for (const { exact, callee, records = [] } of calls?.requests ?? [])
			if (exact === true)
				for (const [at, use] of (
					uses.get(calledFunction({ callee }))?.arguments?.parameters ?? []
				).entries())
					if (records[at]) for (const field of use?.writes ?? []) written.add(field);
		for (const request of calls?.requests ?? []) {
			if (request.exact !== true) continue;
			const callee = calledFunction(request);
			const to = takers.get(callee);
			if (to === undefined) {
				const use = uses.get(callee)?.numeric;
				if (use !== undefined) from?.passes.push([use, request]);
				continue;
			}
			const { fields } = shapes.get(callee)!;
			const reaches = (caller: FieldTaker | undefined) =>
				(fields.length === 0 || request.consumes?.demand !== undefined) &&
				passesRecords(
					{
						records: request.records?.map((record) =>
							recordWithin(record, caller?.takes ?? []),
						),
					},
					to.takes,
				);
			if (reaches(undefined)) to.callers.push([undefined, request, written]);
			if (from === undefined) continue;
			if (reaches(from)) {
				to.callers.push([from, request, written]);
				from.calls.add(to);
			} else if (from === to) to.isClosed = false;
		}
	}
	const pending = new Set(takers.values());
	for (const taker of pending) {
		pending.delete(taker);
		let { numbers } = taker;
		for (const [from, request, written] of taker.callers)
			for (const [at, [parameter, field]] of taker.places.entries())
				if (
					(field !== undefined &&
						written.has(field) &&
						"names" in request.records![parameter]!) ||
					placesNeeded(request, from, taker, at) === undefined
				)
					numbers &= ~(1 << at);
		if (numbers === taker.numbers) continue;
		setNumbers(taker, numbers);
		for (const to of taker.calls) pending.add(to);
	}
	// What saves nothing itself can still be what another function computes with.
	const wanted = new Map<FieldTaker, number>();
	for (const taker of takers.values()) {
		const { use, known, passes } = taker;
		let saves = use === undefined ? 0 : useful(use, known);
		for (const [callee, request] of passes) {
			const given = useful(callee, numbersOf(request, known));
			for (const [at, needs] of (request.numbers ?? []).entries())
				if ((given & (1 << at)) !== 0) saves |= needs;
		}
		const places = [...taker.bits.keys()].filter((at) => (taker.bits[at]! & saves) !== 0);
		wanted.set(
			taker,
			places.reduce((all, at) => all | (1 << at), 0),
		);
		pending.add(taker);
	}
	for (const taker of pending) {
		pending.delete(taker);
		for (const [from, request] of taker.callers) {
			if (from === undefined) continue;
			let needed = wanted.get(from)!;
			for (const at of taker.places.keys())
				if ((wanted.get(taker)! & (1 << at)) !== 0)
					needed |= placesNeeded(request, from, taker, at)!;
			if (needed === wanted.get(from)) continue;
			wanted.set(from, needed);
			pending.add(from);
		}
	}
	for (const [taker, numbers] of wanted) setNumbers(taker, numbers);
	return takers;
}

function setNumbers(taker: FieldTaker, numbers: number): void {
	taker.numbers = numbers;
	taker.known = taker.bits
		.filter((_, at) => (numbers & (1 << at)) !== 0)
		.reduce((known, bit) => known | bit, 0);
}

/** The bit of each place in the sets of its function, or 0 for a field only others read. */
function bitsOf(
	places: ReturnType<typeof passedTo>,
	uses: ArgumentUses | undefined,
): Array<ParameterSet> {
	const fields = readFields(uses);
	return places.map(([parameter, field]) =>
		field === undefined ? 1 << parameter : (fields.get(fieldKey(parameter, field)) ?? 0),
	);
}

/**
 * The places of a caller's own entry that make a place of the called one a Number, or
 * undefined when that isn't sure to be one.
 */
function placesNeeded(
	{ numbers = [], records = [] }: CallRequest,
	from: FieldTaker | undefined,
	to: FieldTaker,
	at: number,
): number | undefined {
	const [parameter, field] = to.places[at]!;
	const record = records[parameter];
	let needs: ParameterSet = NEVER;
	if (field === undefined) needs = numbers[parameter] ?? NEVER;
	else if (record && "names" in record)
		needs = record.numbers?.[record.names.indexOf(field)] ?? NEVER;
	else if (record && from !== undefined) {
		const handed = from.places.findIndex(
			([own, name]) => own === record.parameter && name === field,
		);
		return (from.numbers & (1 << handed)) === 0 ? undefined : 1 << handed;
	}
	if (needs === NEVER) return undefined;
	if (needs === 0) return 0;
	if (from === undefined || (needs & ~from.known) !== 0) return undefined;
	return from.bits.reduce(
		(places, bit, own) => ((bit & needs) === 0 ? places : places | (1 << own)),
		0,
	);
}

/** The function that a request names whose callee the language fixes. */
function calledFunction({ callee }: Pick<CallRequest, "callee">): string {
	return rootOf(callee[0]!).slice(1);
}

/** The arguments of a request that are Numbers in a family given Numbers for `known`. */
function numbersOf({ numbers = [] }: CallRequest, known: ParameterSet): ParameterSet {
	let passed = 0;
	for (const [at, needs] of numbers.entries())
		if (needs !== NEVER && (needs & ~known) === 0) passed |= 1 << at;
	return passed;
}

/** The parameters of `passed` that save something when they are Numbers. */
function useful(
	{ converts, returns = 0 }: Pick<NumericUse, "converts" | "returns">,
	passed: ParameterSet,
): ParameterSet {
	return [...converts, returns]
		.filter((needs) => (needs & ~passed) === 0)
		.reduce((all, needs) => all | needs, 0);
}

function returnsNumber({ returns }: NumericUse, known: ParameterSet): boolean {
	return returns !== undefined && (returns & ~known) === 0;
}

function sizeOf(set: ParameterSet): number {
	let size = 0;
	for (let left = set; left !== 0; left &= left - 1) size++;
	return size;
}

/** What calls gain by an entry: how many it answers, and the conversions they lose. */
interface Support {
	served: number;
	saved: number;
}

/** A function whose body saves something with Numbers, and the entries it offers. */
interface Candidate {
	readonly name: string;
	readonly use: NumericUse;
	/**
	 * The entries that still stand, by the parameters they take as Numbers. Each holds what
	 * the function's calls of itself gain by it, from the entry's own body.
	 */
	readonly offers: Map<ParameterSet, Support>;
	/**
	 * What the bodies that count now ask: requests by `2 * useful parameters`, plus one
	 * when they use the kind of the result.
	 */
	readonly tally: Array<number>;
	/** The calls it makes of other candidates. */
	readonly calls: Array<readonly [callee: Candidate, request: CallRequest]>;
	readonly recursive: Array<CallRequest>;
	/** The parameters that are Numbers in the body of its entry, as its calls are counted. */
	counted?: ParameterSet | undefined;
	/** It has an entry for its fields, which takes what every caller of that passes. */
	fixed: boolean;
	/** Whether a builtin is one of those that ask. */
	callback: boolean;
	pending: boolean;
}

/**
 * The Numbers that entries take and give, for functions with an entry for their fields too.
 *
 * Every entry that a chain of calls could ask for is offered first, at a cost that was
 * fixed when its function was lowered. All of them stand at the start, and each function's
 * calls count as if they pass all that any of its entries would. From there offers are
 * only withdrawn: one whose calls don't pay for its size, or that saves less than another
 * of the same function. Its calls then count for less, so the functions that it calls are
 * looked at again. Functions that call each other so keep the entries that pay together.
 *
 * An offer is withdrawn once at most, and a function offers at most one per set of
 * parameters. A look reads a tally of fixed size, so the work follows the number of calls.
 */
function numericEntries(
	families: ReadonlyArray<EntryCandidate>,
	records: ReadonlyMap<string, Shape>,
	passed: ReadonlyMap<string, FieldTaker>,
	calleeOf: CalleeOf,
	limits: LimitsProfile,
): Map<string, Pick<PrivateEntry, "signature" | "callback">> {
	const candidates = new Map<string, Candidate>();
	for (const { name, calls } of families)
		if (
			calls?.numeric !== undefined &&
			(passed.has(name) || needsParameters(calls.numeric))
		)
			candidates.set(name, {
				name,
				use: calls.numeric,
				offers: new Map(),
				tally: new Array<number>(2 << SIGNATURE_PARAMETERS).fill(0),
				calls: [],
				recursive: [],
				fixed: records.has(name),
				callback: false,
				pending: true,
			});
	const chosen = new Map<string, Pick<PrivateEntry, "signature" | "callback">>();
	if (candidates.size === 0) return chosen;

	const publicCalls = requestsOfCandidates(families, candidates, calleeOf);
	offerAll(families, publicCalls, candidates, records, passed);
	const all = [...candidates.values()];
	const count = (callee: Candidate, request: CallRequest, known: number, by: number) => {
		const set = useful(callee.use, numbersOf(request, known));
		callee.tally[2 * set + usesKind(request)]! += by;
	};
	for (const [callee, request] of publicCalls) count(callee, request, 0, 1);
	const countEntry = (candidate: Candidate, known: ParameterSet | undefined) => {
		const { counted, calls } = candidate;
		if (known === counted) return;
		for (const [callee, request] of calls) {
			if (counted !== undefined) count(callee, request, counted, -1);
			if (known !== undefined) count(callee, request, known, 1);
			if (callee.pending) continue;
			callee.pending = true;
			all.push(callee);
		}
		candidate.counted = known;
	};
	for (const candidate of candidates.values())
		if (candidate.offers.size > 0)
			countEntry(
				candidate,
				[...candidate.offers.keys()].reduce((sets, set) => sets | set, 0),
			);
	for (const candidate of all) {
		candidate.pending = false;
		if (!candidate.fixed) countEntry(candidate, settle(candidate, limits.entry));
	}

	for (const { name, use, counted: known, fixed, callback } of candidates.values()) {
		if (known === undefined) continue;
		const signature: Signature = {
			parameters: Array.from({ length: use.parameters }, (_, at) =>
				(known & (1 << at)) === 0 ? ANY : Type.number,
			),
			returns: !fixed && returnsNumber(use, known) ? Type.number : ANY,
		};
		chosen.set(name, {
			signature,
			...(!fixed && callback && takesNumbers(signature) ? { callback: true } : {}),
		});
	}
	return chosen;
}

/** Whether Numbers for its parameters alone save anything. */
function needsParameters({ converts, returns }: NumericUse): boolean {
	return (
		converts.some((needs) => !readsFields(needs)) ||
		(returns !== undefined && !readsFields(returns))
	);
}

function usesKind({ consumes }: CallRequest): 0 | 1 {
	return consumes?.kinds === true ? 1 : 0;
}

/**
 * The requests that public bodies make of candidates, those of builtins included. Files
 * each with the candidate that makes it, whose entry makes it as well.
 */
function requestsOfCandidates(
	families: ReadonlyArray<EntryCandidate>,
	candidates: ReadonlyMap<string, Candidate>,
	calleeOf: CalleeOf,
): Array<readonly [callee: Candidate, request: CallRequest]> {
	const requests: Array<readonly [Candidate, CallRequest]> = [];
	const candidateOf = (request: CallRequest) => {
		const name = calleeOf(request);
		return name === undefined ? undefined : candidates.get(name);
	};
	for (const { name, calls } of families) {
		const from = candidates.get(name);
		for (const request of calls?.requests ?? []) {
			if (request.numbers === undefined && usesKind(request) === 0) continue;
			const callee = candidateOf(request);
			if (callee === undefined) continue;
			requests.push([callee, request]);
			if (from === callee) from.recursive.push(request);
			else from?.calls.push([callee, request]);
		}
		for (const request of calls?.callbacks ?? []) {
			const callee = candidateOf(request);
			if (callee === undefined) continue;
			// Nothing says what the elements are but what the callback computes with them.
			const { converts, parameters } = callee.use;
			const all = (1 << parameters) - 1;
			if (
				parameters < 2 ||
				useful({ converts }, 0b111) !== all ||
				!returnsNumber(callee.use, all)
			)
				continue;
			requests.push([callee, request]);
			callee.callback = true;
		}
	}
	return requests;
}

/** Offers every entry that a chain of calls from the public bodies could ask for. */
function offerAll(
	families: ReadonlyArray<EntryCandidate>,
	publicCalls: ReadonlyArray<readonly [callee: Candidate, request: CallRequest]>,
	candidates: ReadonlyMap<string, Candidate>,
	records: ReadonlyMap<string, Shape>,
	passed: ReadonlyMap<string, FieldTaker>,
): void {
	const offered: Array<readonly [candidate: Candidate, known: ParameterSet]> = [];
	const shared = new Map<Candidate, ParameterSet>();
	const offer = (candidate: Candidate, request: CallRequest, from: ParameterSet) => {
		const { use, offers, fixed, recursive } = candidate;
		const known = useful(use, numbersOf(request, from));
		if (fixed || offers.has(known)) return;
		if (known === 0 && (usesKind(request) === 0 || !returnsNumber(use, 0))) return;
		const own: Support = { served: 0, saved: 0 };
		for (const call of recursive)
			if ((known & ~numbersOf(call, known)) === 0)
				support(own, use, known, usesKind(call), 1);
		offers.set(known, own);
		offered.push([candidate, known]);
	};
	for (const { calls } of families)
		for (const request of calls?.requests ?? []) {
			if (request.consumes?.demand === undefined) continue;
			const name = calledFunction(request);
			const candidate = candidates.get(name);
			const shape = records.get(name);
			if (candidate === undefined || shape === undefined) continue;
			if (shape.fields.length === 0 || shape.takes.length > 0) continue;
			const given = numbersOf(request, 0);
			shared.set(candidate, given & (shared.get(candidate) ?? given));
		}
	for (const [name, { known }] of passed) {
		const candidate = candidates.get(name);
		if (candidate !== undefined) shared.set(candidate, known);
	}
	for (const [candidate, given] of shared) {
		const known = useful(candidate.use, given);
		if (known === 0) continue;
		candidate.offers.set(known, { served: 0, saved: 0 });
		offered.push([candidate, known]);
	}
	for (const [callee, request] of publicCalls) offer(callee, request, 0);
	for (const [candidate, known] of offered)
		for (const [callee, request] of candidate.calls) offer(callee, request, known);
}

/** Adds what `requests` calls gain by an entry that takes `known` as Numbers. */
function support(
	total: Support,
	use: NumericUse,
	known: ParameterSet,
	kind: number,
	requests: number,
): void {
	const saves = sizeOf(known) + (returnsNumber(use, known) ? kind : 0);
	if (saves > 0) total.served += requests;
	total.saved += saves * requests;
}

/**
 * Withdraws the offers of a function that don't pay, and names the best of the others.
 * That one stays the only offer, unless the calls that count change again.
 */
function settle(
	{ use, offers, tally, counted }: Candidate,
	perRequest: number,
): ParameterSet | undefined {
	let best: ParameterSet | undefined;
	let most = 0;
	for (const known of [...offers.keys()].sort((left, right) => left - right)) {
		const total = { ...offers.get(known)! };
		for (const [vote, requests] of tally.entries())
			if (requests > 0 && (known & ~(vote >> 1)) === 0)
				support(total, use, known, vote & 1, requests);
		if (
			total.saved === 0 ||
			use.operations > perRequest * total.served ||
			use.bytes > perRequest * MEAN_BYTES * total.served
		)
			offers.delete(known);
		else if (total.saved >= most) {
			best = known;
			most = total.saved;
		}
	}
	if (counted !== undefined && counted !== best) offers.delete(counted);
	return best;
}

/** The functions whose entries call each other, starting from those of `first`. */
function connected(
	families: ReadonlyArray<EntryCandidate>,
	calleeOf: CalleeOf,
	entries: ReadonlyArray<PrivateEntry>,
	first: ReadonlyArray<PrivateEntry>,
): Set<string> {
	const neighbours = new Map(entries.map(({ family }) => [family, new Array<string>()]));
	for (const { name, calls } of families) {
		const own = neighbours.get(name);
		if (own === undefined) continue;
		for (const request of calls?.requests ?? []) {
			const callee = calleeOf(request);
			const other = callee === undefined ? undefined : neighbours.get(callee);
			if (other === undefined) continue;
			own.push(callee!);
			other.push(name);
		}
	}
	const reached = new Set(first.map(({ family }) => family));
	for (const name of reached)
		for (const next of neighbours.get(name) ?? []) reached.add(next);
	return reached;
}

/** The requests of a function's entry, whose own parameters are known. */
export function requestsWithin(
	{ requests = [], arguments: uses }: Pick<FamilyCalls, "requests" | "arguments">,
	entry: PrivateEntry,
): ReadonlyArray<CallRequest> {
	const { takes = [] } = entry;
	const known = bitsOf(numberPlaces(entry), uses).reduce((all, bit) => all | bit, 0);
	if (known === 0 && takes.length === 0) return requests;
	return requests.map(({ numbers, records, ...request }) => ({
		...request,
		...(numbers === undefined
			? {}
			: {
					numbers: numbers.map((needs) =>
						needs === NEVER || (needs & ~known) !== 0 ? NEVER : 0,
					),
				}),
		...(records === undefined
			? {}
			: { records: records.map((record) => recordWithin(record, takes)) }),
	}));
}

/** What a function's entry passes: a parameter that it has the fields of is a record there. */
function recordWithin(
	record: PassedRecord | null,
	takes: ReadonlyArray<TakenRecord>,
): PassedRecord | null {
	if (record === null) return null;
	if ("names" in record) return { names: record.names };
	const taken = takes.find(({ parameter }) => parameter === record.parameter);
	return taken === undefined ? null : { names: taken.names };
}

/** The arguments that an entry takes as Numbers. */
function numberPlaces({
	signature,
	takes = [],
}: PrivateEntry): ReturnType<typeof passedTo> {
	if (signature === undefined) return [];
	const { parameters } = signature;
	const further = takes.reduce((count, { names }) => count + names.length - 1, 0);
	return passedTo(parameters.length - further, takes).filter(
		(_, at) => parameters[at] === Type.number,
	);
}

/** Whether a call gives an entry the arguments it takes, and gains by calling it. */
export function satisfies(request: CallRequest, entry: PrivateEntry): boolean {
	const { signature, takes = [] } = entry;
	// Its Numbers are what `passedNumbers` found that every call with the records passes.
	if (takes.length > 0) return passesRecords(request, takes);
	const { numbers, consumes } = request;
	const gains =
		signature === undefined ||
		numbers !== undefined ||
		(consumes?.kinds === true && signature.returns === Type.number);
	return gains && numberPlaces(entry).every(([parameter]) => numbers?.[parameter] === 0);
}

/** Whether an entry takes what a builtin passes a callback and gives it a Number. */
function takesNumbers({ parameters, returns }: Signature): boolean {
	return (
		(parameters.length === 2 || parameters.length === 3) &&
		parameters.every((kinds) => kinds === Type.number) &&
		returns === Type.number
	);
}

import type {
	ArgumentUses,
	CallRequest,
	ConsumedResult,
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
import { canPass, MAX_FIELDS } from "./demand.ts";
import { carriedFields, isInherited, ITERATED, madeOf, namesKey } from "./fields.ts";
import type { Signature } from "./ir.ts";
import type { LimitsProfile } from "./limits.ts";
import { givesWhole, splitShapes } from "./split-entries.ts";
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
	/**
	 * Those are all the fields of the object, which has them in this order. So a caller can
	 * make that object on the paths that need it.
	 */
	readonly whole?: ReadonlyArray<string>;
	/**
	 * It returns the fields on some paths and a value of any kind on the others. One more result
	 * behind the fields tells whether they are there. The value takes the place of the first.
	 */
	readonly partial?: true;
	/** Its calls make the objects that they do without again, as `SplitCall` in `copies.ts` does. */
	readonly split?: true;
	/** The object of `fields` is an array each time, so a caller can iterate it. */
	readonly iterated?: true;
	/** What each result is when its callers keep to its signature. Left out for no fields. */
	readonly kinds?: ReadonlyArray<number>;
	/** The parameters that it gets the fields of, as arguments in the place of the object. */
	readonly takes?: ReadonlyArray<TakenRecord>;
	/** Left out when it takes an argument vector like the public entry. */
	readonly signature?: Signature;
	/** A guarded version chosen only where a caller knows the argument kinds. */
	readonly kindVersion?: true;
	/** A builtin that the function is passed to calls it with Numbers. */
	readonly callback?: true;
	/** An iterator consumer can use this entry after resolving the actual next method. */
	readonly iteratorNext?: true;
}

/**
 * A parameter of which a private entry gets some fields in place of the object. The entry
 * reads nothing else of it, and each caller passes an object that defines all of them.
 */
export interface TakenRecord {
	readonly parameter: number;
	readonly names: ReadonlyArray<string>;
	/** Its object has to be an array, with elements for its fields, since the entry iterates it. */
	readonly iterated?: true;
	/**
	 * The entry needs the object itself on some paths. So those are all of its names, in order, and
	 * nothing else may have the object that the entry then makes one in the place of.
	 */
	readonly whole?: true;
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
		takes.map(({ parameter, names, iterated, whole }) => [
			parameter,
			names,
			iterated === true,
			whole === true,
		]),
	]);
}

/** All that callers of an entry can ask of the object it makes. */
export function givenBy({
	fields,
	iterated,
}: Pick<PrivateEntry, "fields" | "iterated">): ReadonlyArray<string> {
	return iterated ? [...fields, ITERATED] : fields;
}

/** What `givenBy` says of the entry that answers a request of the same family. */
type FieldsGiven = (request: number) => ReadonlyArray<string>;

/** Whether a call passes a record for every parameter that an entry gets the fields of. */
function passesRecords(
	{ records }: Pick<CallRequest, "records">,
	takes: ReadonlyArray<TakenRecord>,
	fieldsGiven: FieldsGiven,
): boolean {
	return takes.every(({ parameter, names, iterated, whole }) => {
		const record = records?.[parameter];
		if (whole) return record ? givesWhole(record, names) : false;
		const needed = iterated ? [...names, ITERATED] : names;
		return record && "made" in record
			? record.made.every((request) => {
					const given = fieldsGiven(request);
					return needed.every((name) => given.includes(name));
				})
			: defines(record, needed);
	});
}

/** Whether an entry that returns all fields of an object gives a call what it reads of that. */
export function gives(
	{ whole = [] }: Pick<PrivateEntry, "whole">,
	{ demand, closed }: ConsumedResult,
): boolean {
	return (
		demand?.every(
			(name) => whole.includes(name) || (closed === true && !isInherited(name)),
		) === true
	);
}

/** Whether the value of each of these fields is known, which is `undefined` for a missing one. */
export function defines(
	record: PassedRecord | null | undefined,
	names: Iterable<string>,
): boolean {
	if (!record || !("names" in record)) return false;
	return [...names].every(
		(name) =>
			record.names.includes(name) || (record.closed === true && !isInherited(name)),
	);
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
	readonly kind?: "module" | "function" | "closure";
	readonly operations: number;
	readonly calls?: FamilyCalls;
}

/** Names the function of the module that a request most likely reaches. */
type CalleeOf = (request: CallRequest) => string | undefined;

/** The functions of a module that a request most likely reaches, or can reach. */
export interface Callees {
	readonly calleeOf: CalleeOf;
	readonly calleesOf: (request: CallRequest) => ReadonlyArray<string>;
}

/**
 * An entry that `isContradicted` is left out, and so is every one that calls it or that it
 * calls, however many calls are between them: they were chosen for what the others take
 * and give.
 */
export function privateEntries(
	families: ReadonlyArray<EntryCandidate>,
	callees: Callees,
	limits: LimitsProfile,
	isContradicted: (entry: PrivateEntry) => boolean = () => false,
): Array<PrivateEntry> {
	const calleeOf: CalleeOf = (request) => callees.calleeOf(request);
	const shapes = recordEntries(families, callees, limits);
	const passed = passedNumbers(families, shapes, callees);
	const numbers = numericEntries(families, shapes, passed, calleeOf, limits);
	const repeated = new Set<string>();
	if (families.some(({ calls }) => calls?.numberEntry !== undefined))
		for (const { calls } of families)
			for (const request of calls?.requests ?? []) {
				if (!request.repeated || request.constructs) continue;
				const callee = calleeOf(request);
				if (callee !== undefined) repeated.add(callee);
			}
	const entries = families.flatMap(({ name, calls, kind }): Array<PrivateEntry> => {
		const { fields, takes, whole, iterated, partial, split } = shapes.get(name) ?? WHOLE;
		const numeric = numbers.get(name);
		if (fields.length === 0 && takes.length === 0 && numeric === undefined) {
			if (calls?.numberEntry !== undefined && repeated.has(name))
				return [
					{ family: name, fields, signature: calls.numberEntry, kindVersion: true },
				];
			const { result } = calls ?? {};
			const record = result?.record;
			const own = result?.fields;
			if (
				kind === undefined ||
				kind === "module" ||
				record === undefined ||
				record.bytes > limits.record * MEAN_BYTES ||
				result?.calls !== undefined ||
				own === undefined ||
				!Object.hasOwn(own, "done") ||
				!Object.hasOwn(own, "value")
			)
				return [];
			return [
				{
					family: name,
					fields: ["done", "value"],
					kinds: [own.done!, own.value!],
					iteratorNext: true,
				},
			];
		}
		if (fields.length === 0 && takes.length === 0)
			return [{ family: name, fields, ...numeric }];
		const taken = passed.get(name);
		const { fields: own, calls: returned } = calls!.result ?? {};
		// Of what another function made, only `passedNumbers` knows anything.
		const kinds = partial
			? [...fields.map(() => ANY), Type.boolean]
			: fields.map((field) =>
					taken?.made.has(field)
						? Type.number
						: returned === undefined
							? (own?.[field] ?? ANY)
							: ANY,
				);
		const shape = {
			fields,
			...(fields.length === 0 ? {} : { kinds }),
			...(whole === undefined ? {} : { whole }),
			...(partial === undefined ? {} : { partial }),
			...(split === undefined ? {} : { split }),
			...(iterated === undefined ? {} : { iterated }),
			...(takes.length === 0 ? {} : { takes }),
		};
		// Any others come in a vector, like the arguments of any function.
		if (taken?.hasSignature !== true) return [{ family: name, ...shape }];
		const parameters = taken.places.map((_, at) =>
			(taken.numbers & (1 << at)) === 0 ? ANY : Type.number,
		);
		if (fields.length > 0) {
			const [returns, ...further] = kinds.map((kind) =>
				kind === Type.number ? kind : ANY,
			);
			const signature = {
				parameters,
				returns: returns!,
				...(further.length === 0 ? {} : { further }),
			};
			return [{ family: name, ...shape, signature }];
		}
		const isNumber =
			taken.isClosed &&
			calls!.numeric !== undefined &&
			returnsNumber(calls!.numeric, taken.known);
		const returns = isNumber ? Type.number : ANY;
		return [{ family: name, ...shape, signature: { parameters, returns } }];
	});
	const contradicted = entries.filter(isContradicted);
	if (contradicted.length === 0) return entries;
	const refused = connected(families, calleeOf, entries, contradicted);
	return entries.filter(({ family }) => !refused.has(family));
}

/** The records that an entry does without. */
type Shape = Required<Pick<PrivateEntry, "fields" | "takes">> &
	Pick<PrivateEntry, "whole" | "iterated" | "partial" | "split">;

const WHOLE: Shape = { fields: [], takes: [] };

/** A function that makes records for its callers, or takes them from those, or both. */
interface Sharer {
	readonly name: string;
	readonly operations: number;
	/** Per code it could have, by estimate: of an entry that gives fields, and one that takes them. */
	readonly makerBytes: number;
	readonly takerBytes: number;
	/** How many it has, or without limit when nothing is known of them. */
	readonly parameters: number;
	/** Per parameter that its entry takes apart: the names it needs. Loses entries only. */
	readonly names: Map<number, Set<string>>;
	/** The parameters it hands to another function, or to itself, and as which argument. */
	readonly hands: Array<readonly [parameter: number, to: Sharer, argument: number]>;
	/** Its calls of functions like it, and the calls that others make of it. */
	readonly asks: Array<SharedCall>;
	readonly calls: Array<SharedCall>;
	/** What to look at again once this one loses something or needs another name. */
	readonly affects: Set<Sharer>;
	/** What each record it makes defines, and the functions that make some of them for it. */
	readonly defined: ReadonlySet<string>;
	/** Whether that is all, in the same order each time. */
	readonly isAlike: boolean;
	readonly makers: Array<Sharer>;
	/** Whether its entry returns the fields of its object. */
	splits: boolean;
	/** The names that its callers may ask for. Only grows. */
	readonly wanted: Set<string>;
	/** How many calls do with those, by `weightOf`. */
	answers: number;
}

/** A request whose callee takes or makes records, and what it does with them. */
interface SharedCall {
	/** The function it is in, when that takes or makes records itself. */
	readonly from: Sharer | undefined;
	readonly to: Sharer;
	readonly request: CallRequest;
	/** Per argument that calls make: those calls, or undefined for one of another kind. */
	readonly made: ReadonlyArray<ReadonlyArray<SharedCall> | undefined>;
	/** What else gets the result, and as which argument. */
	readonly hands: ReadonlyArray<readonly [to: Sharer | undefined, argument: number]>;
}

/**
 * Chooses the fields that entries return and the parameters that they get the fields of, for
 * calls that make an object for nothing else.
 *
 * Each choice rests on others: a record that one call makes for another is only gone when
 * both functions do without it, and so is one that a function hands on, or that it returns
 * as another one made it. So each starts with all it could do without, and its calls count
 * as if they ask for that. From there functions only lose: the result that too few calls take
 * apart, the parameters that too few calls pass a record for, and those that they hand to a
 * parameter that is lost. In the end no entry stays that only other entries call.
 */
function recordEntries(
	families: ReadonlyArray<EntryCandidate>,
	callees: Callees,
	limits: LimitsProfile,
): Map<string, Shape> {
	const sharers = findSharers(families);
	const publicCalls = linkSharers(families, sharers, (request) =>
		callees.calleeOf(request),
	);
	const pending = new Set(sharers.values());
	for (const sharer of pending) {
		pending.delete(sharer);
		let changed = false;
		while (
			followHands(sharer) ||
			settleMade(sharer, limits) ||
			settleTaken(sharer, limits)
		)
			changed = true;
		if (changed) for (const affected of sharer.affects) pending.add(affected);
	}
	const shapes = shapesOf(publicCalls);
	for (const [name, shape] of splitShapes(families, callees, limits)) {
		const own = shapes.get(name);
		// It may take its records as well, unless the object of its result goes on to another entry.
		const isMore =
			own === undefined ||
			(own.takes.length === 0 &&
				shape.takes.length > 0 &&
				own.fields.every((field) => shape.fields.includes(field)) &&
				!isLinked(sharers.get(name)!));
		if (isMore) shapes.set(name, shape);
	}
	return shapes;
}

/** Whether the entries of other functions count on what the one of this function returns. */
function isLinked({ calls, makers }: Sharer): boolean {
	return (
		makers.length > 0 ||
		calls.some(({ request, hands }) => request.consumes?.returned || hands.length > 0)
	);
}

function findSharers(families: ReadonlyArray<EntryCandidate>): Map<string, Sharer> {
	const defined = definedFields(families);
	const sharers = new Map<string, Sharer>();
	for (const { name, operations, calls } of families) {
		const { bytes, parameters = [] } = calls?.arguments ?? {};
		const made = defined.get(name);
		if (bytes === undefined && made === undefined) continue;
		const names = new Map(
			parameters.flatMap((use, at) =>
				bytes !== undefined && use !== null && readsAlone(use)
					? [[at, new Set(use.reads)] as const]
					: [],
			),
		);
		sharers.set(name, {
			name,
			operations,
			makerBytes: calls?.result?.record?.bytes ?? 0,
			takerBytes: bytes ?? 0,
			parameters:
				calls?.arguments?.parameters.length ??
				calls?.result?.record?.parameters ??
				Number.POSITIVE_INFINITY,
			names,
			hands: [],
			asks: [],
			calls: [],
			affects: new Set(),
			defined: made?.names ?? new Set(),
			isAlike: made?.isAlike === true,
			makers: [],
			splits: made !== undefined,
			wanted: new Set(),
			answers: 0,
		});
	}
	return sharers;
}

/** What all records that a function returns have in common. */
interface DefinedFields {
	/** The names that each of them defines. */
	readonly names: ReadonlySet<string>;
	/** Whether those are all the names of each, in one order. */
	readonly isAlike: boolean;
}

/** Per function that returns nothing but records, its own or those of calls: what they share. */
function definedFields(
	families: ReadonlyArray<EntryCandidate>,
): Map<string, DefinedFields> {
	const results = new Map(
		families.flatMap(({ name, calls }) =>
			calls?.result?.record === undefined ? [] : [[name, calls.result] as const],
		),
	);
	/** Per function, also one that returns something else: who returns what it does. */
	const callers = new Map<string, Set<string>>();
	for (const [name, { calls = [] }] of results)
		for (const callee of calls) {
			const known = callers.get(callee.slice(1));
			if (known) known.add(name);
			else callers.set(callee.slice(1), new Set([name]));
		}
	const callersOf = (name: string) => callers.get(name) ?? [];
	const others = new Set([...callers.keys()].filter((name) => !results.has(name)));
	for (const name of others) for (const caller of callersOf(name)) others.add(caller);
	const defined = new Map<string, DefinedFields>();
	for (const [name, { fields, record }] of results)
		if (fields !== undefined && !others.has(name))
			defined.set(name, {
				names: new Set(Object.keys(fields)),
				isAlike: record!.alike === true,
			});
	const pending = new Set(defined.keys());
	for (const name of pending) {
		pending.delete(name);
		for (const caller of callersOf(name)) {
			if (others.has(caller)) continue;
			const known = defined.get(caller);
			const shared = sharedFields(known, defined.get(name)!);
			if (shared === known) continue;
			defined.set(caller, shared);
			pending.add(caller);
		}
	}
	return defined;
}

/** What `one` and `other` have in common, which is `one` itself if that is all of it. */
function sharedFields(
	one: DefinedFields | undefined,
	other: DefinedFields,
): DefinedFields {
	if (one === undefined || one === other) return other;
	const names = [...one.names].filter((name) => other.names.has(name));
	const isAlike =
		one.isAlike && other.isAlike && namesKey(one.names) === namesKey(other.names);
	if (names.length === one.names.size && isAlike === one.isAlike) return one;
	return { names: new Set(names), isAlike };
}

/** Tells the functions of each other's calls, and returns all that public bodies make. */
function linkSharers(
	families: ReadonlyArray<EntryCandidate>,
	sharers: ReadonlyMap<string, Sharer>,
	calleeOf: CalleeOf,
): Array<SharedCall> {
	const all: Array<SharedCall> = [];
	if (sharers.size === 0) return all;
	const sharerOf = (callee: Origin) =>
		callee.startsWith(Root.function) ? sharers.get(callee.slice(1)) : undefined;
	for (const { name, calls } of families) {
		const from = sharers.get(name);
		const requests = calls?.requests ?? [];
		/** What a call is linked with is known once every request has its place. */
		const linked = new Map<number, SharedCall & { made: Array<Array<SharedCall>> }>();
		for (const [place, request] of requests.entries()) {
			const { records, consumes } = request;
			if (
				records === undefined &&
				consumes?.demand === undefined &&
				consumes?.returned !== true
			)
				continue;
			if (request.constructs) continue;
			const { exact } = request;
			const to = exact
				? sharerOf(request.callee[0]!)
				: sharers.get(calleeOf(request) ?? "");
			if (to === undefined || (!exact && consumes?.demand === undefined)) continue;
			const hands = (consumes?.hands ?? []).map(
				([callee, argument]) => [sharerOf(callee), argument] as const,
			);
			linked.set(place, { from, to, request, made: [], hands });
		}
		for (const call of linked.values()) {
			const { to, request, made, hands } = call;
			for (const [argument, record] of request.records?.entries() ?? [])
				if (record && "made" in record)
					made[argument] = record.made.flatMap((place) => linked.get(place) ?? []);
			all.push(call);
			to.calls.push(call);
			from?.asks.push(call);
			from?.affects.add(to);
			if (request.consumes?.returned) {
				from?.makers.push(to);
				if (from !== undefined) to.affects.add(from);
			}
			// Whether one of them can do with fields decides for all.
			for (const [taker] of hands) {
				if (taker === undefined) continue;
				to.affects.add(taker);
				taker.affects.add(to);
				for (const [other] of hands) if (other !== undefined) taker.affects.add(other);
			}
		}
		for (const parameter of from?.names.keys() ?? [])
			for (const [callee, argument] of calls!.arguments!.parameters[parameter]!.calls ??
				[]) {
				const to = sharerOf(callee);
				if (to === undefined) from!.names.delete(parameter);
				// An argument past the parameters of a function is lost there.
				else if (argument < to.parameters) {
					from!.hands.push([parameter, to, argument]);
					to.affects.add(from!);
				}
			}
	}
	return all;
}

/**
 * Whether a call makes the object again from what an entry returns, which it then leaves out
 * itself where it can: one that has to find its callee, or that asks for more than fields.
 */
export function makesObject({ exact, consumes }: CallRequest): boolean {
	return exact !== true || consumes?.tested === true;
}

/**
 * The names that a call needs of the record it gets, or undefined when it needs the object
 * or its callee makes no record with all of them.
 */
function neededOf({ from, to, request, hands }: SharedCall): Set<string> | undefined {
	const { demand, returned } = request.consumes ?? {};
	const whole = request.consumes?.whole === true || makesObject(request);
	if (!to.splits) return undefined;
	if (returned === true) return from?.splits === true ? new Set(from.wanted) : undefined;
	if (demand === undefined) return undefined;
	if (whole && !to.isAlike) return undefined;
	const needed = new Set([...demand, ...(whole ? madeOf(to.defined).names : [])]);
	for (const [taker, argument] of hands) {
		if (taker === undefined) return undefined;
		if (argument >= taker.parameters) continue;
		const names = taker.names.get(argument);
		if (names === undefined) return undefined;
		for (const name of names) needed.add(name);
	}
	return [...needed].every((name) => to.defined.has(name)) ? needed : undefined;
}

/** Whether an argument of a call is a record with the names that its callee needs there. */
function passesRecord(
	{ from, request, made }: SharedCall,
	parameter: number,
	needed: ReadonlySet<string>,
): boolean {
	const record = request.records?.[parameter];
	if (!record) return false;
	if ("parameter" in record) return from?.names.has(record.parameter) === true;
	if ("names" in record) return defines(record, needed);
	const makers = made[parameter]!;
	return (
		makers.length === record.made.length &&
		makers.every((maker) => neededOf(maker) !== undefined)
	);
}

/** What the entries do without in the end, starting from the calls of public bodies. */
function shapesOf(publicCalls: ReadonlyArray<SharedCall>): Map<string, Shape> {
	const reached = new Map<Sharer, Set<string>>();
	/** Per function: those that return its records as they are. */
	const passing = new Map<Sharer, Set<Sharer>>();
	const enter = (call: SharedCall, isEntry: boolean) => {
		const { from, to, request } = call;
		const needed = neededOf(call);
		if (to.names.size === 0 && !to.splits) return;
		if (to.names.size > 0 && request.exact !== true) return;
		if (to.splits && (needed === undefined || (request.consumes!.returned && !isEntry)))
			return;
		for (const [parameter, names] of to.names) {
			const record = request.records?.[parameter];
			if (record && "parameter" in record && !isEntry) return;
			if (!passesRecord(call, parameter, names)) return;
		}
		const fields = reached.get(to) ?? new Set();
		reached.set(to, fields);
		if (!to.splits) return;
		if (request.consumes!.returned)
			passing.set(to, (passing.get(to) ?? new Set()).add(from!));
		else for (const name of needed!) fields.add(name);
	};
	for (const call of publicCalls) enter(call, false);
	for (const { asks } of reached.keys()) for (const call of asks) enter(call, true);
	const pending = new Set(passing.keys());
	for (const maker of pending) {
		pending.delete(maker);
		const fields = reached.get(maker)!;
		const before = fields.size;
		for (const from of passing.get(maker)!)
			for (const name of reached.get(from)!) fields.add(name);
		if (fields.size > before)
			for (const next of maker.makers) if (passing.has(next)) pending.add(next);
	}
	return new Map(
		[...reached].flatMap(([sharer, fields]) => {
			const takes = takesOf(sharer);
			const given = carriedFields(fields).sort();
			if (given.length + takes.length === 0) return [];
			const { name, defined, isAlike } = sharer;
			const isWhole = isAlike && madeOf(defined).names.every((of) => fields.has(of));
			const isIterated = given.length > 0 && defined.has(ITERATED);
			return [
				[
					name,
					{
						fields: given,
						...(isWhole ? { whole: [...defined] } : {}),
						...(isIterated ? { iterated: true } : {}),
						takes,
					},
				],
			];
		}),
	);
}

function takesOf({ names }: Sharer): Array<TakenRecord> {
	return [...names].map(([parameter, of]) => ({
		parameter,
		names: carriedFields(of).sort(),
		...(of.has(ITERATED) ? { iterated: true } : {}),
	}));
}

/**
 * Leaves out the parameters that a function hands to one that needs the object, and adds the
 * names that the others are read for. Returns whether anything changed.
 */
function followHands({ names, hands }: Sharer): boolean {
	let changed = false;
	for (const [parameter, to, argument] of hands) {
		const own = names.get(parameter);
		if (own === undefined) continue;
		const needed = to.names.get(argument);
		const before = own.size;
		if (needed !== undefined) for (const name of needed) own.add(name);
		const isLost = needed === undefined || !canPass(own);
		if (isLost) names.delete(parameter);
		changed ||= isLost || own.size > before;
	}
	return changed;
}

/** How many calls one in a loop counts as: each time around makes one small object less. */
const REPEATED_CALLS = 3;
/** How many calls one counts as whose entry converts less in a loop of its own. */
const REPEATED_CONVERSIONS = 2;

/** How many calls a call counts as. */
function weightOf({ request }: SharedCall): number {
	return request.consumes?.repeats ? REPEATED_CALLS : 1;
}

/**
 * Keeps the object of a function that makes one unless enough calls do with some fields of
 * it. Returns whether anything changed.
 */
function settleMade(sharer: Sharer, limits: LimitsProfile): boolean {
	const { operations, makerBytes, calls, makers, wanted } = sharer;
	if (!sharer.splits) return false;
	const before = wanted.size;
	sharer.answers = 0;
	for (const call of calls) {
		const needed = neededOf(call);
		if (needed === undefined) continue;
		sharer.answers += weightOf(call);
		for (const name of needed) wanted.add(name);
	}
	sharer.splits =
		carriedFields(wanted).length <= MAX_FIELDS &&
		operations <= limits.record * sharer.answers &&
		makerBytes <= limits.record * MEAN_BYTES * sharer.answers &&
		makers.every(({ splits }) => splits);
	if (!sharer.splits) sharer.answers = 0;
	return !sharer.splits || wanted.size > before;
}

/** The most arguments that an entry gets in the place of those of its function. */
const PASSED_FIELDS = MAX_FIELDS;

/**
 * Leaves the parameters that save the most objects over the calls that pass a record for
 * all of them, unless that doesn't pay for the entry or returning fields alone saves more.
 * Returns whether any is lost.
 */
function settleTaken(taker: Sharer, limits: LimitsProfile): boolean {
	const { names, calls, operations, takerBytes, parameters } = taker;
	if (names.size === 0) return false;
	/** The calls of other functions, by what their entry can do without. */
	const votes = new Map<number, number>();
	for (const call of calls) {
		if (call.from === taker) continue;
		let taken: ParameterSet = 0;
		for (const [parameter, needed] of names)
			if (passesRecord(call, parameter, needed)) taken |= 1 << parameter;
		const vote = 2 * taken + (neededOf(call) === undefined ? 0 : 1);
		if (taken !== 0) votes.set(vote, (votes.get(vote) ?? 0) + weightOf(call));
	}
	let best = 0;
	let most = taker.answers;
	for (const offer of new Set([...votes.keys()].flatMap((vote) => [vote, vote & ~1]))) {
		const taken = offer >> 1;
		let passed = parameters - sizeOf(taken);
		for (const [parameter, needed] of names)
			if ((taken & (1 << parameter)) !== 0) passed += carriedFields(needed).length;
		if (passed > PASSED_FIELDS) continue;
		let served = 0;
		for (const [vote, count] of votes) if ((offer & ~vote) === 0) served += count;
		if (
			served * sizeOf(offer) <= most ||
			operations > limits.record * served ||
			takerBytes > limits.record * MEAN_BYTES * served
		)
			continue;
		most = served * sizeOf(offer);
		best = offer;
	}
	const before = names.size;
	for (const parameter of names.keys())
		if ((best & (2 << parameter)) === 0) names.delete(parameter);
	// Without records to take, what it returns is all that its entry is for.
	if (names.size === 0) return before > 0;
	const splits = taker.splits && (best & 1) === 1;
	const changed = names.size < before || splits !== taker.splits;
	if (!splits) taker.answers = 0;
	taker.splits = splits;
	return changed;
}

/** The most arguments that an entry gets without a vector for them and their count. */
const ENTRY_PLACES = 8;

/** An entry that takes or returns fields, and which of its arguments and results are Numbers. */
interface FieldTaker {
	/** Whether it gets its arguments by their place. The others pass and return no Numbers. */
	readonly hasSignature: boolean;
	readonly takes: ReadonlyArray<TakenRecord>;
	/** Per field of the literals it returns, what that is whatever it gets. */
	readonly kinds: Readonly<Record<string, number>> | undefined;
	/** Per field of the literals it returns, what makes that a Number. */
	readonly makes: Readonly<Record<string, ParameterSet>>;
	/** The fields it returns that are Numbers. */
	made: ReadonlySet<string>;
	/** The entries whose fields it returns, or nothing for a call that gives an object. */
	readonly returned: Array<FieldTaker | undefined>;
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
	/** Its calls of functions that take whole arguments, with what those compute. */
	readonly passes: Array<readonly [callee: NumericUse, request: CallRequest]>;
	readonly callers: Array<TakerCall>;
}

/** A call that reaches an entry for fields. */
interface TakerCall {
	/** The entry that makes it, or nothing for a public function. */
	readonly from: FieldTaker | undefined;
	readonly request: CallRequest;
	/** The names of the fields that other calls of the same function may store to. */
	readonly written: ReadonlySet<string>;
	/** The requests of that function, and those that entries answer. */
	readonly others: ReadonlyArray<CallRequest>;
	readonly answered: ReadonlySet<CallRequest>;
}

/**
 * The arguments that entries for fields take as Numbers, and the fields that they return as
 * one. Such an entry has no copy for other callers, so it takes what all of them pass. All
 * places start as Numbers and lose that by a call that passes something else, which the
 * entries it calls in turn notice, and those that get a field it returns. Of what is left, an
 * entry keeps the places that save a conversion there or in one that it calls, or that make a
 * field a Number.
 */
function passedNumbers(
	families: ReadonlyArray<EntryCandidate>,
	shapes: ReadonlyMap<string, Shape>,
	callees: Callees,
): ReadonlyMap<string, FieldTaker> {
	const takers = new Map<string, FieldTaker>();
	if (shapes.size === 0) return takers;
	for (const { name, calls } of families) {
		const shape = shapes.get(name);
		if (shape === undefined) continue;
		const { takes, fields, partial } = shape;
		const uses = calls!.arguments;
		const record = fields.length === 0 || partial ? undefined : calls!.result!.record!;
		const made = partial ? calls!.partial : record;
		const parameters =
			made?.parameters ??
			(takes.length === 0
				? undefined
				: (uses?.parameters.length ?? calls!.received!.count));
		const places = passedTo(parameters ?? uses?.parameters.length ?? 0, takes);
		const hasSignature = parameters !== undefined && places.length <= ENTRY_PLACES;
		const taker: FieldTaker = {
			hasSignature,
			takes,
			kinds: calls!.result?.fields,
			makes: record?.numbers ?? {},
			returned: [],
			made: new Set(hasSignature && !partial ? fields : []),
			places,
			use: calls!.numeric,
			bits: bitsOf(places, uses),
			numbers: 0,
			known: 0,
			isClosed: true,
			passes: [],
			callers: [],
		};
		if (hasSignature) setNumbers(taker, (1 << places.length) - 1);
		takers.set(name, taker);
	}
	if (takers.size === 0) return takers;
	const uses = new Map(families.map(({ name, calls }) => [name, calls]));
	/**
	 * Whether a call that an entry makes, or any other body, can reach the entry of its callee.
	 * It gets there with the record of any function that makes one, since that may be copied.
	 */
	const mayReach = (
		{ exact, callee, consumes, records }: CallRequest,
		others: ReadonlyArray<CallRequest>,
		from: FieldTaker | undefined,
		fieldsGiven: FieldsGiven = (made) =>
			givenBy(shapes.get(calledFunction(others[made]!)) ?? WHOLE),
	): boolean => {
		const shape = exact === true ? shapes.get(calledFunction({ callee })) : undefined;
		return (
			shape !== undefined &&
			(shape.fields.length === 0 ||
				consumes?.demand !== undefined ||
				(from !== undefined && consumes?.returned === true)) &&
			passesRecords(
				{ records: records?.map((record) => recordWithin(record, from?.takes ?? [])) },
				shape.takes,
				fieldsGiven,
			)
		);
	};
	/** Whether that holds without a copy, so for the calls that make its records as well. */
	const isAnswered = (
		request: CallRequest,
		others: ReadonlyArray<CallRequest>,
		from: FieldTaker | undefined,
		answered: ReadonlySet<CallRequest>,
		asked = new Set<CallRequest>(),
	): boolean => {
		// A loop may pass what a call returns to that call. The others it gets decide then.
		if (answered.has(request) || asked.has(request)) return true;
		asked.add(request);
		// A call that leads to a handler can't take several fields.
		if (
			request.consumes?.handled &&
			(shapes.get(calledFunction(request))?.fields.length ?? 0) > 1
		)
			return false;
		return mayReach(request, others, from, (made) => {
			const maker = others[made]!;
			return isAnswered(maker, others, from, answered, asked)
				? givenBy(shapes.get(calledFunction(maker)) ?? WHOLE)
				: [];
		});
	};
	for (const { name, calls } of families) {
		const from = takers.get(name);
		const others = calls?.requests ?? [];
		/** The calls that an entry answers, by whether the call is one of an entry. */
		const outside = new Set<CallRequest>();
		const within = new Set<CallRequest>();
		const written = new Set<string>();
		for (const { exact, callee, records = [] } of others)
			if (exact === true)
				for (const [at, use] of (
					uses.get(calledFunction({ callee }))?.arguments?.parameters ?? []
				).entries())
					if (records[at]) for (const field of use?.writes ?? []) written.add(field);
		for (const request of others) {
			if (request.exact !== true) {
				if (request.constructs) continue;
				for (const callee of callees.calleesOf(request)) {
					const to = takers.get(callee);
					if (to !== undefined && answers(request, shapes.get(callee)!, () => []))
						to.callers.push({
							from: undefined,
							request,
							written: NOTHING_WRITTEN,
							others,
							answered: outside,
						});
				}
				continue;
			}
			const callee = calledFunction(request);
			const to = takers.get(callee);
			if (to === undefined) {
				const use = uses.get(callee)?.numeric;
				if (use !== undefined) from?.passes.push([use, request]);
				continue;
			}
			for (const caller of from === undefined ? [undefined] : [undefined, from]) {
				const answered = caller === undefined ? outside : within;
				if (isAnswered(request, others, caller, answered)) answered.add(request);
				if (mayReach(request, others, caller))
					to.callers.push({ from: caller, request, written, others, answered });
				else if (caller === to) to.isClosed = false;
			}
		}
		if (from === undefined) continue;
		// What a call returns for the entry is a Number only when an entry says so.
		if (from.made.size > 0)
			for (const request of others)
				if (request.consumes?.returned)
					from.returned.push(
						within.has(request) ? takers.get(calledFunction(request)) : undefined,
					);
		// The body reads the fields of a parameter from its object once a call got that.
		const whole = new Set(
			others.flatMap((request) =>
				within.has(request)
					? []
					: (request.records ?? []).flatMap((record) =>
							record && "parameter" in record ? [record.parameter] : [],
						),
			),
		);
		if (whole.size > 0)
			setNumbers(
				from,
				from.places.reduce(
					(numbers, [parameter, field], at) =>
						field !== undefined && whole.has(parameter) ? numbers & ~(1 << at) : numbers,
					from.numbers,
				),
			);
	}
	const makesNumber = ({ kinds, makes, known, returned }: FieldTaker, field: string) => {
		const needs = makes[field] ?? NEVER;
		return (
			(kinds === undefined ||
				kinds[field] === Type.number ||
				(needs !== NEVER && (needs & ~known) === 0)) &&
			returned.every((maker) => maker?.made.has(field) === true)
		);
	};
	for (let changed = true; changed;) {
		changed = false;
		for (const taker of takers.values()) {
			let { numbers } = taker;
			for (const caller of taker.callers)
				for (const [at, [parameter, field]] of taker.places.entries())
					if (
						(field !== undefined &&
							caller.written.has(field) &&
							"names" in caller.request.records![parameter]!) ||
						placesNeeded(caller, taker, at, takers) === undefined
					)
						numbers &= ~(1 << at);
			const made = [...taker.made].filter((field) => makesNumber(taker, field));
			if (numbers === taker.numbers && made.length === taker.made.size) continue;
			setNumbers(taker, numbers);
			taker.made = new Set(made);
			changed = true;
		}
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
		for (const field of taker.made) saves |= taker.makes[field] ?? 0;
		// A field that is a Number whatever the function gets still names the places it is
		// computed from, and a call may pass something else there.
		const places = [...taker.bits.keys()].filter(
			(at) => (taker.numbers & (1 << at)) !== 0 && (taker.bits[at]! & saves) !== 0,
		);
		wanted.set(
			taker,
			places.reduce((all, at) => all | (1 << at), 0),
		);
	}
	const pending = new Set(takers.values());
	for (const taker of pending) {
		pending.delete(taker);
		for (const caller of taker.callers) {
			const { from } = caller;
			if (from === undefined) continue;
			let needed = wanted.get(from)!;
			for (const at of taker.places.keys())
				if ((wanted.get(taker)! & (1 << at)) !== 0)
					needed |= placesNeeded(caller, taker, at, takers)!;
			if (needed === wanted.get(from)) continue;
			wanted.set(from, needed);
			pending.add(from);
		}
	}
	for (const [taker, numbers] of wanted) setNumbers(taker, numbers);
	return takers;
}

const NOTHING_WRITTEN: ReadonlySet<string> = new Set();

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
		field !== undefined
			? (fields.get(fieldKey(parameter, field)) ?? 0)
			: parameter < SIGNATURE_PARAMETERS
				? 1 << parameter
				: 0,
	);
}

/**
 * The places of a caller's own entry that make a place of the called one a Number, or
 * undefined when that isn't sure to be one.
 */
function placesNeeded(
	{ from, request, others, answered }: TakerCall,
	to: FieldTaker,
	at: number,
	takers: ReadonlyMap<string, FieldTaker>,
): number | undefined {
	const { numbers = [], records = [] } = request;
	const [parameter, field] = to.places[at]!;
	const record = records[parameter];
	let needs: ParameterSet = NEVER;
	if (field === undefined) needs = numbers[parameter] ?? NEVER;
	else if (record && "names" in record)
		needs = record.numbers?.[record.names.indexOf(field)] ?? NEVER;
	else if (record && "made" in record)
		return record.made.every((place) => {
			const maker = others[place]!;
			return answered.has(maker) && takers.get(calledFunction(maker))!.made.has(field);
		})
			? 0
			: undefined;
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
	offerAll(publicCalls, candidates, passed);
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
	publicCalls: ReadonlyArray<readonly [callee: Candidate, request: CallRequest]>,
	candidates: ReadonlyMap<string, Candidate>,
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
	const loops = use.loops?.some((needs) => needs !== 0 && (needs & ~known) === 0);
	if (saves > 0) total.served += (loops ? REPEATED_CONVERSIONS : 1) * requests;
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
	const { takes = [], fields, partial } = entry;
	const known = bitsOf(numberPlaces(entry), uses).reduce((all, bit) => all | bit, 0);
	const passesOn =
		fields.length > 0 &&
		partial === undefined &&
		requests.some(({ consumes }) => consumes?.returned);
	if (known === 0 && takes.length === 0 && !passesOn) return requests;
	const needsWithin = (needs: number) =>
		needs === NEVER || (needs & ~known) !== 0 ? NEVER : 0;
	return requests.map(({ numbers, records, consumes, ...request }) => ({
		...request,
		...(consumes === undefined
			? {}
			: { consumes: passesOn && consumes.returned ? { demand: fields } : consumes }),
		...(numbers === undefined
			? {}
			: {
					numbers: numbers.map(needsWithin),
				}),
		...(records === undefined
			? {}
			: { records: records.map((record) => recordWithin(record, takes, needsWithin)) }),
	}));
}

/** What a function's entry passes: a parameter that it has the fields of is a record there. */
function recordWithin(
	record: PassedRecord | null,
	takes: ReadonlyArray<TakenRecord>,
	needsWithin: (needs: number) => number = () => NEVER,
): PassedRecord | null {
	if (record === null) return null;
	if ("names" in record) {
		const { numbers, ...literal } = record;
		return numbers ? { ...literal, numbers: numbers.map(needsWithin) } : literal;
	}
	if ("made" in record) return record;
	const taken = takes.find(({ parameter }) => parameter === record.parameter);
	if (taken === undefined) return null;
	return { names: taken.iterated ? [...taken.names, ITERATED] : taken.names };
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
export function satisfies(
	request: CallRequest,
	entry: PrivateEntry,
	fieldsGiven: FieldsGiven,
): boolean {
	const { signature, takes = [] } = entry;
	const { exact, numbers, consumes, records } = request;
	const givesNumbers = () =>
		numberPlaces(entry).every(([parameter, field]) => {
			if (field === undefined) return numbers?.[parameter] === 0;
			const record = records?.[parameter];
			return (
				record !== null &&
				record !== undefined &&
				"names" in record &&
				record.numbers?.[record.names.indexOf(field)] === 0
			);
		});
	// Its Numbers are what `passedNumbers` found that every such call of its module passes.
	if (takes.length > 0 || entry.fields.length > 0)
		return (
			passesRecords(request, takes, fieldsGiven) && (exact === true || givesNumbers())
		);
	const gains =
		signature === undefined ||
		numbers !== undefined ||
		(consumes?.kinds === true &&
			entry.fields.length === 0 &&
			signature.returns === Type.number);
	return gains && givesNumbers();
}

/** Whether an entry for fields gives a call all that it uses, and gets the records it takes. */
function answers(
	request: CallRequest,
	{ fields, takes }: Pick<Shape, "fields" | "takes">,
	fieldsGiven: FieldsGiven,
): boolean {
	return (
		(fields.length === 0 || request.consumes?.demand !== undefined) &&
		passesRecords(request, takes, fieldsGiven)
	);
}

/** Whether an entry takes what a builtin passes a callback and gives it a Number. */
function takesNumbers({ parameters, returns }: Signature): boolean {
	return (
		(parameters.length === 2 || parameters.length === 3) &&
		parameters.every((kinds) => kinds === Type.number) &&
		returns === Type.number
	);
}

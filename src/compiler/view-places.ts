import type { CallRequest, CallSites } from "./calls.ts";
import { isConstruct } from "./effects.ts";
import { cellSlot, Op } from "./ir.ts";
import type { FamilyIr } from "./ir.ts";
import { runtime } from "./runtime-operations.ts";
import { numberAt } from "./turns.ts";
import type { ValueSources } from "./value-answers.ts";
import {
	bufferIntegerRead,
	expectedView,
	keepsKind,
	placeOf,
	ViewPlace,
	viewNamed,
} from "./views.ts";

/**
 * Which typed array a program most likely has in each place that its functions share: a
 * parameter, a captured variable, a cell or the property of an object. The code that takes
 * elements from it is mostly in another function than the constructor that made it, and often
 * in another module.
 *
 * A declaration describes what it puts where, and the module joins that. A value that
 * nothing is known of adds nothing, since what a place holds stays a guess: every access
 * checks it. Two kinds in one place leave it without a guess, and so does an Array.
 *
 * What the module itself knows of a place counts first. For one that it knows nothing of, it
 * says which properties and functions of other modules the value can come from, and those
 * modules answer in turn: a property by its name, whatever object has it.
 */

/**
 * A `TypedArrayKind`, `NO_VIEW`, the constructor of a kind from `CONSTRUCTOR` on, or the place
 * that a value was taken from.
 */
type ViewOrigin = number | string;

/** What is known to be something else than a typed array of one kind. */
export const NO_VIEW = -1;

/** Added to the kind of the arrays that a constructor makes. */
export const CONSTRUCTOR = 64;

/** The part of a family, whose places are its own until `solveViews` names them for all. */
export interface FamilyViews {
	/** Pairs of a place and what the family puts there. */
	readonly gives?: ReadonlyArray<ViewOrigin>;
	/** The places it takes elements or a length from. */
	readonly takes?: ReadonlyArray<string>;
	/** Pairs of the place of a variable among `takes`, and what the whole module calls that. */
	readonly variables?: ReadonlyArray<string>;
}

/** Places that only `gives` has: those of a function that is still to be found, or of itself. */
const Local = {
	/** The number of a request, and after a comma that of an argument. */
	argument: "a",
	/** What the callee of a request returns. */
	result: "r",
	/** What the family returns itself. */
	returned: "=",
	/** A variable that its closures capture. */
	published: "o",
} as const;

/** Comes before the place of a constructor in that of an array which it makes. */
const MADE = "n";

/** The place of what a function of a module returns. */
export const returnedBy = (family: string): string => Local.returned + family;

/** The constructor that an array from a place is made by, as the place of that. */
export function constructorOf(place: string): string | undefined {
	return place.startsWith(MADE) ? place.slice(MADE.length) : undefined;
}

/** The arguments of a call that are told to its function. */
const MOST_ARGUMENTS = 16;
const MOST_STEPS = 4;

const ASSIGN_CONTEXT = runtime("assignContext");
const DEFINE_FIELD = runtime("defineField");
const INITIALIZE_CONTEXT = runtime("initializeContext");
const READ_CONTEXT = runtime("readContext");
const CONSTRUCT = runtime("construct");

/** Reads what one family does with typed arrays, or with what may be one. */
export class ViewReader {
	readonly #ir: FamilyIr;
	readonly #sources: () => ValueSources;
	readonly #contextOf: (value: number) => string | undefined;
	readonly #variables = new Map<string, string>();
	#gives: Array<ViewOrigin> = [];
	#requestOf: Map<number, number> | undefined;
	#sites: CallSites = [];

	/** `contextOf` names the context that a value is, if it can be just one. */
	constructor(
		ir: FamilyIr,
		sources: () => ValueSources,
		contextOf: (value: number) => string | undefined,
	) {
		this.#ir = ir;
		this.#sources = sources;
		this.#contextOf = contextOf;
	}

	/**
	 * Whether a call of `request` passes something from a place that may hold a typed array:
	 * another function has to tell, so that is most of what isn't made on the spot.
	 */
	passesAny(sites: CallSites, request: number): boolean {
		this.#readRequests(sites);
		for (const call of sites[request]!) this.#giveArguments(call, request);
		const passes = this.#gives.length > 0;
		this.#gives = [];
		return passes;
	}

	/** `sites` are the calls of the family by request. */
	describe(sites: CallSites): FamilyViews | undefined {
		const ir = this.#ir;
		const { op, a, b, c, operands, length } = ir;
		this.#readRequests(sites);
		for (let request = 0; request < sites.length; request++)
			for (const call of sites[request]!) this.#giveArguments(call, request);
		const taken: Array<ViewOrigin> = [];
		for (let index = 0; index < length; index++) {
			const code = op[index]!;
			const first = a[index]!;
			const second = b[index]!;
			switch (code) {
				case Op.GetElement:
				case Op.SetElement:
				case Op.SetElementSloppy:
					this.#trace(first, "", taken);
					break;
				case Op.GetNamed:
					if (ir.names[second] === "length") this.#trace(first, "", taken);
					break;
				case Op.CallMethod: {
					if (op[first] !== Op.GetNamed) break;
					const name = ir.names[b[first]!];
					if (
						(c[index] === 2 && bufferIntegerRead(name) !== undefined) ||
						(c[index] === 4 && name === "toString")
					)
						this.#trace(operands[second]!, "", taken);
					break;
				}
				case Op.SetNamed:
				case Op.SetNamedSloppy:
					this.#trace(c[index]!, ViewPlace.member + ir.names[second]!);
					break;
				case Op.Object:
					ir.literals[first]!.forEach(({ kind, name }, entry) => {
						if (kind === "data")
							this.#trace(operands[second + entry]!, ViewPlace.member + name);
					});
					break;
				case Op.CaptureStore:
					this.#trace(second, Local.published + ir.bindings[first]!);
					break;
				case Op.ModuleInitialize:
				case Op.ModuleAssign: {
					const cell = ir.constants[a[operands[second]!]!]!;
					const value = operands[second + (code === Op.ModuleAssign ? 2 : 1)]!;
					this.#trace(value, `${ViewPlace.cell}${cellSlot(cell)}`);
					break;
				}
				case Op.Return:
					this.#trace(first, Local.returned);
					break;
				case Op.Runtime: {
					const key = operands[second + 1]!;
					if (first === ASSIGN_CONTEXT || first === INITIALIZE_CONTEXT) {
						const place = this.#variableOf(operands[second]!, key);
						if (place !== undefined) this.#trace(operands[second + 2]!, place);
					}
					if (first !== DEFINE_FIELD) break;
					if (op[key] === Op.String)
						this.#trace(operands[second + 2]!, ViewPlace.member + ir.names[a[key]!]!);
				}
			}
		}
		const takes = new Set<string>();
		for (const from of taken)
			if (typeof from === "string" && from !== "") takes.add(from);
		const variables = [...this.#variables].flat();
		const gives = this.#gives;
		if (gives.length + takes.size === 0) return undefined;
		return {
			...(gives.length === 0 ? {} : { gives }),
			...(takes.size === 0 ? {} : { takes: [...takes] }),
			...(variables.length === 0 ? {} : { variables }),
		};
	}

	/** The place of a variable that is read, which the family has its own name for to take from. */
	#readAt(site: number, takes: boolean): string | undefined {
		const [context, slot] = this.#ir.operands.subarray(this.#ir.b[site]);
		const variable = this.#variableOf(context!, slot!);
		if (!takes || variable === undefined) return variable;
		const own = placeOf(this.#ir, site);
		if (own !== undefined) this.#variables.set(own, variable);
		return own;
	}

	/** The place of a variable in a context, for the whole module. */
	#variableOf(context: number, slot: number): string | undefined {
		const found = this.#contextOf(context);
		return found === undefined
			? undefined
			: `${ViewPlace.context}${numberAt(this.#ir, slot)}\n${found}`;
	}

	#giveArguments(call: number, request: number): void {
		const { op, b, c, operands } = this.#ir;
		// Its callee, and what a trace calls that, come first in a construction.
		const before = isConstruct(this.#ir, call) ? 2 : op[call] === Op.CallMethod ? 1 : 0;
		const count = Math.min(c[call]! - before, MOST_ARGUMENTS);
		for (let argument = 0; argument < count; argument++)
			this.#trace(
				operands[b[call]! + before + argument]!,
				request * MOST_ARGUMENTS + argument,
			);
	}

	/**
	 * Adds what is known of where a value comes from to what `to` gets, which is an argument by
	 * its number when it is no text. An array can be a part of itself in the round of a loop
	 * before, so no more than `steps` methods are followed to their receiver.
	 */
	#trace(
		value: number,
		to: string | number,
		into = this.#gives,
		steps = MOST_STEPS,
	): void {
		const { op } = this.#ir;
		if (op[value] !== Op.Phi) {
			this.#add(value, to, into, steps);
			return;
		}
		for (const { site } of this.#sources().of(value).members)
			this.#add(site, to, into, steps);
	}

	#add(site: number, to: string | number, into: Array<ViewOrigin>, steps: number): void {
		const ir = this.#ir;
		let from: ViewOrigin | undefined;
		switch (ir.op[site]) {
			case Op.Array:
			case Op.Rest:
				from = NO_VIEW;
				break;
			case Op.Global: {
				const kind = viewNamed(ir.names[ir.a[site]!]!);
				if (kind >= 0) from = CONSTRUCTOR + kind;
				break;
			}
			case Op.Param:
			case Op.CaptureRead:
			case Op.GetNamed:
				from = placeOf(ir, site);
				break;
			case Op.ModuleRead:
			case Op.Runtime:
			case Op.Call:
			case Op.CallValue:
			case Op.CallMethod: {
				const kind = expectedView(ir, site);
				if (kind >= 0) {
					from = kind;
					break;
				}
				const kept = keepsKind(ir, site);
				if (kept !== undefined) {
					if (steps > 0) this.#trace(kept, to, into, steps - 1);
					return;
				}
				from = isRuntime(ir, site, READ_CONTEXT)
					? this.#readAt(site, into !== this.#gives)
					: (placeOf(ir, site) ?? this.#madeBy(site) ?? this.#resultOf(site));
				break;
			}
		}
		if (from === undefined || from === to) return;
		into.push(
			typeof to === "string"
				? to
				: `${Local.argument}${Math.floor(to / MOST_ARGUMENTS)},${to % MOST_ARGUMENTS}`,
			from,
		);
	}

	/** The place of an array that a constructor from some place makes. */
	#madeBy(site: number): string | undefined {
		const ir = this.#ir;
		if (!isRuntime(ir, site, CONSTRUCT)) return undefined;
		const constructor = ir.operands[ir.b[site]!]!;
		const place = isRuntime(ir, constructor, READ_CONTEXT)
			? this.#readAt(constructor, false)
			: placeOf(ir, constructor);
		return place === undefined ? undefined : MADE + place;
	}

	/** Requests can still be left out between the two questions, which gives others a number. */
	#readRequests(sites: CallSites): void {
		if (this.#sites === sites) return;
		this.#sites = sites;
		this.#requestOf = undefined;
	}

	#resultOf(call: number): string | undefined {
		if (this.#requestOf === undefined) {
			this.#requestOf = new Map();
			for (const [request, calls] of this.#sites.entries())
				for (const site of calls) this.#requestOf.set(site, request);
		}
		const request = this.#requestOf.get(call);
		return request === undefined ? undefined : `${Local.result}${request}`;
	}
}

const isRuntime = (ir: FamilyIr, value: number, operation: number): boolean =>
	ir.op[value] === Op.Runtime && ir.a[value] === operation;

/** What the solver reads of a family. */
interface PlacedFamily {
	readonly name: string;
	readonly owner: string | null;
	readonly calls?: {
		readonly requests?: ReadonlyArray<CallRequest>;
		readonly views?: FamilyViews;
	};
}

type CalleesOf = (request: CallRequest) => ReadonlyArray<string>;

/**
 * The names in the whole module of a place that a family names: more than one for a call that
 * can reach several functions, and none when no function of the module is known for it.
 */
function placesIn(
	family: PlacedFamily,
	place: string,
	calleesOf: CalleesOf,
): ReadonlyArray<string> {
	const rest = place.slice(1);
	switch (place[0]) {
		case ViewPlace.parameter:
			return [`${place}\n${family.name}`];
		case ViewPlace.capture:
			return [`${place}\n${family.owner}`];
		case ViewPlace.context: {
			if (place.includes("\n")) return [place];
			const variables = family.calls!.views!.variables!;
			return [variables[variables.indexOf(place) + 1]!];
		}
		case Local.published:
			return [`${ViewPlace.capture}${rest}\n${family.name}`];
		case Local.returned:
			return [`${place}${family.name}`];
		case Local.argument:
		case Local.result: {
			const [request, argument] = rest.split(",");
			return calleesOf(family.calls!.requests![Number(request)]!).map((callee) =>
				argument === undefined
					? `${Local.returned}${callee}`
					: `${ViewPlace.parameter}${argument}\n${callee}`,
			);
		}
		case MADE:
			return placesIn(family, rest, calleesOf).map((made) => MADE + made);
		default:
			return [place];
	}
}

/** The function of another module that a request can reach, for whoever can look there. */
export type ForeignCall = Pick<CallRequest, "callee" | "exact" | "certain">;

/** What one module says of the values in a place. */
export interface HeldViews {
	/** What they are as far as the module itself tells. Undefined when it knows of none. */
	readonly kind?: number;
	/**
	 * Where they can come from otherwise: properties, or arrays made by what those hold, and
	 * functions of other modules that return them.
	 */
	readonly from?: ReadonlyArray<string | ForeignCall>;
}

/** What a module tells of the typed arrays in the places of its functions. */
export interface SolvedViews<Family> {
	/**
	 * What it expects of the places that a family takes elements from, by `placeOf`. Of a place
	 * that the module knows nothing of, `elsewhere` tells what the program does.
	 */
	readonly expected: (
		family: Family,
		elsewhere?: (place: string) => number,
	) => ReadonlyArray<readonly [place: string, kind: number]>;
	/** Whether the program can know more of a place that a family takes elements from. */
	readonly asks: (family: Family) => boolean;
	readonly heldAt: (place: string) => HeldViews;
	/**
	 * The properties that the module puts typed arrays or their constructors in, by place. One
	 * that holds an Array isn't among them: most names of a program do, and a guess that this
	 * would have prevented costs less than to list them all.
	 */
	readonly members: ReadonlyArray<string>;
}

/** More places than these on the way to where a value comes from say nothing of it. */
const MOST_PLACES = 64;

const NOTHING_HELD: HeldViews = {};

/** `calleesOf` names the functions of the module that a request can reach. */
export function solveViews<Family extends PlacedFamily>(
	families: ReadonlyArray<Family>,
	calleesOf: CalleesOf,
): SolvedViews<Family> {
	const known = new Map<string, number>();
	/** By place, those that get what it has. */
	const readers = new Map<string, Array<string>>();
	/** By place, where the values in it come from. */
	const sources = new Map<string, Array<string | ForeignCall>>();
	const pending: Array<readonly [place: string, kind: number]> = [];
	const isMember = (place: string) => place.startsWith(ViewPlace.member);
	const pass = (from: string, to: string) => {
		add(readers, from, to);
		add(sources, to, from);
	};
	/**
	 * The name of a place that a family takes something from. A call that reaches one function of
	 * the module goes by what that returns, and any other one has a place of its own.
	 */
	const sourceIn = (family: Family, place: string): string => {
		const named = placesIn(family, place, calleesOf);
		if (named.length === 1) return named[0]!;
		const call = `${place}\n${family.name}`;
		if (sources.has(call)) return call;
		if (named.length === 0)
			sources.set(call, [family.calls!.requests![Number(place.slice(1))]!]);
		for (const each of named) pass(each, call);
		return call;
	};
	for (const family of families) {
		const gives = family.calls?.views?.gives ?? [];
		for (let entry = 0; entry < gives.length; entry += 2) {
			const from = gives[entry + 1]!;
			for (const place of placesIn(family, gives[entry] as string, calleesOf))
				if (typeof from === "number") pending.push([place, from]);
				else pass(sourceIn(family, from), place);
		}
	}
	// A place gets a kind and then none at most, so this ends after two rounds for each.
	for (const [place, kind] of pending) {
		const before = known.get(place);
		if (before === kind || before === NO_VIEW) continue;
		const joined = before === undefined ? kind : NO_VIEW;
		known.set(place, joined);
		for (const reader of readers.get(place) ?? []) pending.push([reader, joined]);
		if (joined >= CONSTRUCTOR)
			for (const reader of readers.get(MADE + place) ?? [])
				pending.push([reader, joined - CONSTRUCTOR]);
	}
	const held = new Map<string, HeldViews>();
	const heldAt = (place: string): HeldViews => {
		const kind = known.get(place);
		if (kind !== undefined) return { kind };
		let found = held.get(place);
		if (found === undefined) held.set(place, (found = follow(place)));
		return found;
	};
	const follow = (place: string): HeldViews => {
		const from = new Set<string | ForeignCall>();
		const places = new Set([place]);
		for (const at of places) {
			if (places.size > MOST_PLACES) return NOTHING_HELD;
			if (isMember(constructorOf(at) ?? at)) from.add(at);
			for (const source of sources.get(at) ?? [])
				if (typeof source === "string") places.add(source);
				else from.add(source);
		}
		return from.size === 0 ? NOTHING_HELD : { from: [...from] };
	};
	const takenBy = (family: Family) =>
		(family.calls?.views?.takes ?? []).map(
			(place) => [place, sourceIn(family, place)] as const,
		);
	return {
		expected: (family, elsewhere) =>
			takenBy(family).flatMap(([place, named]) => {
				let kind = known.get(named);
				if (kind === undefined && heldAt(named).from !== undefined)
					kind = elsewhere?.(named);
				return kind === undefined || kind === NO_VIEW || kind >= CONSTRUCTOR
					? []
					: [[place, kind] as const];
			}),
		asks: (family) =>
			takenBy(family).some(([, named]) => heldAt(named).from !== undefined),
		heldAt,
		members: [
			...new Set([
				...[...known].flatMap(([place, kind]) =>
					isMember(place) && kind !== NO_VIEW ? [place] : [],
				),
				...[...sources].flatMap(([place, from]) =>
					isMember(place) &&
					!known.has(place) &&
					from.some((source) => typeof source === "string" && constructorOf(source))
						? [place]
						: [],
				),
			]),
		],
	};
}

function add<Value>(lists: Map<string, Array<Value>>, key: string, value: Value): void {
	const list = lists.get(key);
	if (list === undefined) lists.set(key, [value]);
	else list.push(value);
}

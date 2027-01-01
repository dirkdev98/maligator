import type { CallRequest, CallSites } from "./calls.ts";
import { isConstruct } from "./effects.ts";
import { cellSlot, Op } from "./ir.ts";
import type { FamilyIr } from "./ir.ts";
import { runtime } from "./runtime-operations.ts";
import type { ValueSources } from "./value-answers.ts";
import { expectedView, keepsKind, placeOf, ViewPlace, viewNamed } from "./views.ts";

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
	/** The places it takes elements from. */
	readonly takes?: ReadonlyArray<string>;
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

const DEFINE_FIELD = runtime("defineField");
const CONSTRUCT = runtime("construct");

/** Reads what one family does with typed arrays, or with what may be one. */
export class ViewReader {
	readonly #ir: FamilyIr;
	readonly #sources: () => ValueSources;
	#gives: Array<ViewOrigin> = [];
	#requestOf: Map<number, number> | undefined;
	#sites: CallSites = [];

	constructor(ir: FamilyIr, sources: () => ValueSources) {
		this.#ir = ir;
		this.#sources = sources;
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
					if (first !== DEFINE_FIELD) break;
					const key = operands[second + 1]!;
					if (op[key] === Op.String)
						this.#trace(operands[second + 2]!, ViewPlace.member + ir.names[a[key]!]!);
				}
			}
		}
		const takes = new Set<string>();
		for (const from of taken)
			if (typeof from === "string" && from !== "") takes.add(from);
		const gives = this.#gives;
		if (gives.length + takes.size === 0) return undefined;
		return {
			...(gives.length === 0 ? {} : { gives }),
			...(takes.size === 0 ? {} : { takes: [...takes] }),
		};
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
				from = placeOf(ir, site) ?? this.#madeBy(site) ?? this.#resultOf(site);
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
		const { op, a, b, operands } = this.#ir;
		if (op[site] !== Op.Runtime || a[site] !== CONSTRUCT) return undefined;
		const place = placeOf(this.#ir, operands[b[site]!]!);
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
		return request === undefined || isConstruct(this.#ir, call)
			? undefined
			: `${Local.result}${request}`;
	}
}

/** What the solver reads of a family. */
interface PlacedFamily {
	readonly name: string;
	readonly owner: string | null;
	readonly calls?: {
		readonly requests?: ReadonlyArray<CallRequest>;
		readonly views?: FamilyViews;
	};
}

/** The name in the whole module of a place that a family names, if it can be found. */
function placeIn(
	{ name, owner, calls }: PlacedFamily,
	place: string,
	calleeOf: (request: CallRequest) => string | undefined,
): string | undefined {
	const rest = place.slice(1);
	switch (place[0]) {
		case ViewPlace.parameter:
			return `${place}\n${name}`;
		case ViewPlace.capture:
			return `${place}\n${owner}`;
		case Local.published:
			return `${ViewPlace.capture}${rest}\n${name}`;
		case Local.returned:
			return `${place}${name}`;
		case Local.argument:
		case Local.result: {
			const [request, argument] = rest.split(",");
			const callee = calleeOf(calls!.requests![Number(request)]!);
			if (callee === undefined) return undefined;
			return argument === undefined
				? `${Local.returned}${callee}`
				: `${ViewPlace.parameter}${argument}\n${callee}`;
		}
		case MADE: {
			const made = placeIn({ name, owner, ...(calls && { calls }) }, rest, calleeOf);
			return made === undefined ? undefined : MADE + made;
		}
		default:
			return place;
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

/** `calleeOf` names the function of the module that a request reaches. */
export function solveViews<Family extends PlacedFamily>(
	families: ReadonlyArray<Family>,
	calleeOf: (request: CallRequest) => string | undefined,
): SolvedViews<Family> {
	const known = new Map<string, number>();
	/** By place, those that get what it has. */
	const readers = new Map<string, Array<string>>();
	/** By place, where the values in it come from. */
	const sources = new Map<string, Array<string | ForeignCall>>();
	const pending: Array<readonly [place: string, kind: number]> = [];
	const isMember = (place: string) => place.startsWith(ViewPlace.member);
	/** The name of a place that a family takes something from. */
	const sourceIn = (family: Family, place: string): string => {
		const named = placeIn(family, place, calleeOf);
		if (named !== undefined) return named;
		const call = `${place}\n${family.name}`;
		if (!sources.has(call))
			sources.set(call, [family.calls!.requests![Number(place.slice(1))]!]);
		return call;
	};
	for (const family of families) {
		const gives = family.calls?.views?.gives ?? [];
		for (let entry = 0; entry < gives.length; entry += 2) {
			const place = placeIn(family, gives[entry] as string, calleeOf);
			if (place === undefined) continue;
			const from = gives[entry + 1]!;
			if (typeof from === "number") {
				pending.push([place, from]);
				continue;
			}
			const source = sourceIn(family, from);
			add(readers, source, place);
			add(sources, place, source);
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

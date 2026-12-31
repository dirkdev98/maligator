import type { CallRequest, FamilyCalls, PassedRecord } from "./calls.ts";
import { readsAlone } from "./calls.ts";
import { MEAN_BYTES } from "./code-size.ts";
import { MAX_FIELDS } from "./demand.ts";
import { defines, gives } from "./entries.ts";
import type { Callees, PrivateEntry, TakenRecord } from "./entries.ts";
import { isIndex, ITERATED, namesKey } from "./fields.ts";
import type { LimitsProfile } from "./limits.ts";

/** Whether a request passes one literal with these names, which nothing else gets. */
export function givesWhole(record: PassedRecord, names: ReadonlyArray<string>): boolean {
	return (
		"names" in record &&
		record.sole === true &&
		namesKey(record.names) === namesKey(names)
	);
}

/** What the entry of a function does without, for the calls that take part in it. */
export type SplitShape = Required<Pick<PrivateEntry, "fields" | "takes">> &
	Pick<PrivateEntry, "whole" | "partial" | "split">;

interface Offer {
	readonly operations: number;
	readonly bytes: number;
	/** The object that its calls make themselves. */
	readonly made: Pick<SplitShape, "fields" | "whole" | "partial"> | undefined;
	/** Per parameter that it can get the fields of. */
	readonly taken: ReadonlyArray<OfferedParameter>;
	/** The requests that most likely reach it. */
	readonly requests: Array<CallRequest>;
}

interface OfferedParameter {
	readonly parameter: number;
	/** The names that it reads. */
	readonly reads: ReadonlyArray<string>;
	/** Some path needs the object, which takes all of its names. */
	readonly isWhole: boolean;
}

/** How many calls one in a loop counts as: each time around makes one small object less. */
const REPEATED_CALLS = 3;
/** The most arguments that an entry gets by their place. */
const PLACES = MAX_FIELDS;

/**
 * The entries of functions for calls that make an object only to pass it or to take it apart, and
 * that `recordEntries` leaves: the callee isn't certain, a path returns something else, or one
 * of both needs the object now and then.
 */
export function splitShapes(
	families: ReadonlyArray<{
		readonly name: string;
		readonly operations: number;
		readonly calls?: FamilyCalls;
	}>,
	callees: Pick<Callees, "calleesOf">,
	limits: LimitsProfile,
): Map<string, SplitShape> {
	const offers = new Map<string, Offer>();
	for (const { name, operations, calls } of families) {
		const offer = calls && offerOf(calls);
		if (offer !== undefined) offers.set(name, { ...offer, operations, requests: [] });
	}
	if (offers.size > 0)
		for (const { calls } of families)
			for (const request of calls?.requests ?? []) {
				if (request.constructs || request.kept) continue;
				const { consumes, records } = request;
				if (consumes?.hands !== undefined) continue;
				// To find what a call reaches takes much longer than to tell that it has no say.
				const passes = records?.some((record) => record !== null && "names" in record);
				if (consumes?.demand === undefined && passes !== true) continue;
				for (const callee of callees.calleesOf(request))
					offers.get(callee)?.requests.push(request);
			}
	return new Map(
		[...offers].flatMap(([name, offer]) => {
			const shape = chooseShape(offer, limits);
			return shape === undefined ? [] : [[name, shape] as const];
		}),
	);
}

function offerOf(
	calls: FamilyCalls,
): Pick<Offer, "bytes" | "made" | "taken"> | undefined {
	const { partial, received, result, arguments: uses } = calls;
	const record = result?.calls === undefined ? result?.record : undefined;
	const alike = record?.alike && result?.fields ? Object.keys(result.fields) : undefined;
	const made =
		partial !== undefined
			? { fields: partial.names, whole: partial.names, partial: true as const }
			: alike !== undefined && alike.length > 0 && alike.length <= MAX_FIELDS
				? { fields: alike, whole: alike }
				: undefined;
	const taken: Array<OfferedParameter> = [];
	if (uses?.bytes !== undefined)
		for (const [parameter, use] of uses.parameters.entries())
			if (
				use !== null &&
				readsAlone(use) &&
				use.calls === undefined &&
				use.reads.length > 0 &&
				use.reads.every((name) => !isIndex(name) && name !== ITERATED)
			)
				taken.push({ parameter, reads: use.reads, isWhole: false });
	for (const { parameter, names, needed } of received?.parameters ?? [])
		taken.push({ parameter, reads: names, isWhole: needed === true });
	if (made === undefined && taken.length === 0) return undefined;
	return {
		bytes: partial?.bytes ?? record?.bytes ?? uses?.bytes ?? received!.bytes,
		made,
		taken,
	};
}

/** The result and the parameters that save the most objects over the calls that have all of them. */
function chooseShape(
	{ operations, bytes, made, taken, requests }: Offer,
	limits: LimitsProfile,
): SplitShape | undefined {
	if (requests.length === 0) return undefined;
	const weightOf = ({ consumes, repeated }: CallRequest) =>
		consumes?.repeats || repeated ? REPEATED_CALLS : 1;
	const takes = taken.map(({ parameter, reads, isWhole }): TakenRecord => {
		if (!isWhole) return { parameter, names: reads };
		const shapes = new Map<string, { names: ReadonlyArray<string>; weight: number }>();
		let most: { names: ReadonlyArray<string>; weight: number } | undefined;
		for (const request of requests) {
			const record = request.records?.[parameter];
			if (!record || !("names" in record) || !record.sole) continue;
			// One that it lacks is read of the object itself, which can still be on a path of its own.
			if (!reads.some((name) => record.names.includes(name))) continue;
			const key = namesKey(record.names);
			const shape = shapes.get(key) ?? { names: record.names, weight: 0 };
			shapes.set(key, shape);
			shape.weight += weightOf(request);
			if (shape.weight > (most?.weight ?? 0)) most = shape;
		}
		return { parameter, names: most?.names ?? [], whole: true };
	});
	/** Per set of what an entry does without, a bit each: the calls that can do without that. */
	const votes = new Map<number, number>();
	for (const request of requests) {
		let vote =
			made !== undefined && request.consumes && gives(made, request.consumes) ? 1 : 0;
		for (const [at, { parameter, names, whole }] of takes.entries()) {
			const record = request.records?.[parameter];
			if (!record || !("names" in record) || names.length === 0) continue;
			if (whole ? givesWhole(record, names) : defines(record, names)) vote |= 2 << at;
		}
		if (vote > 0) votes.set(vote, (votes.get(vote) ?? 0) + weightOf(request));
	}
	let best = 0;
	let most = 0;
	for (const offer of new Set(
		[...votes.keys()].flatMap((vote) => [vote, vote & 1, vote & ~1]),
	)) {
		let served = 0;
		// A call that uses the result in another way can only take an entry that returns it.
		for (const [vote, weight] of votes) if ((offer & ~vote) === 0) served += weight;
		const without = takes.filter((_, at) => (offer & (2 << at)) !== 0);
		const passed = without.reduce((sum, { names }) => sum + names.length, 0);
		const objects = without.length + (offer & 1);
		const worth = served * objects;
		if (
			passed > PLACES ||
			worth <= most ||
			operations > limits.record * worth ||
			bytes > limits.record * MEAN_BYTES * worth
		)
			continue;
		[best, most] = [offer, worth];
	}
	if (best === 0) return undefined;
	return {
		...((best & 1) === 0 ? { fields: [] } : made!),
		takes: takes.filter((_, at) => (best & (2 << at)) !== 0),
		split: true,
	};
}

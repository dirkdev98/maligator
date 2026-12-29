import { FamilyAnalysis } from "./analysis.ts";
import type { OptionalRevisits } from "./analysis.ts";
import type { CapturedReads } from "./analyzed-module.ts";
import { BodyWriter, canPlace, capturedBy, readBindings } from "./body-writer.ts";
import type { WithBodies } from "./body-writer.ts";
import { callbackLoop, LOOP, LOOP_CHECKS, writeLoop } from "./callback-loops.ts";
import type { CallbackLoop } from "./callback-loops.ts";
import { familyBytes, FRAME_BYTES, MEAN_BYTES, operationBytes } from "./code-size.ts";
import type { Growth } from "./code-size.ts";
import { COMMONJS_WRAPPER } from "./graph.ts";
import {
	compact,
	FamilyFlag,
	Forwarding,
	hasFamilyFlag,
	lacksFamilyFlag,
	mayThrow,
	Op,
	toGraph,
	visitClosures,
} from "./ir.ts";
import type { FamilyIr } from "./ir.ts";
import type { LimitsProfile } from "./limits.ts";
import { optimize } from "./optimize.ts";
import type { OptimizeOptions } from "./optimize.ts";
import { DeclarationCaptures } from "./value-answers.ts";

/**
 * Runs the functions of a declaration in the ones that call them. A call takes the body of a
 * function when it can call nothing else: one that the caller makes, or that a binding holds
 * which gets it once. The body then shares the facts of its caller, and its own calls become
 * calls of the caller, so this comes before anything describes those.
 *
 * What the body captures the caller has too: it made the function, or both were made with
 * one vector. A function that nothing makes any more has no code of its own.
 */

/** A function of the declaration. */
export interface PlaceableFamily {
	readonly ir: FamilyIr;
	/** Whether it still has to be optimized, with the bodies that it gets. */
	readonly waits: boolean;
	/** The family that makes it. */
	readonly owner: string | null;
	/** What the bodies placed in it may add together. */
	readonly growth: Growth;
	readonly revisits: OptionalRevisits;
}

/** A call and the function whose body takes its place. */
export type PlacedCall = readonly [call: number, family: string];

export interface PlacedFamily extends WithBodies {
	/** What is left of its growth, when it got a body. */
	readonly growth: Growth | undefined;
	/** In the order of the function as it was. */
	readonly calls: ReadonlyArray<PlacedCall>;
	/** What the functions that it makes read from it. */
	readonly reads: ReadonlyArray<CapturedReads>;
}

/**
 * Whether a function is only worth optimizing after the others of its declaration. It calls
 * something that may turn out to be one of those, or it stores what those may not read once
 * they have the bodies that they call.
 */
export function waitsForOthers(ir: FamilyIr): boolean {
	if (hasFamilyFlag(ir, FamilyFlag.captureStores)) return true;
	const makes = hasFamilyFlag(ir, FamilyFlag.closures);
	if (!makes && lacksFamilyFlag(ir, FamilyFlag.captureReads)) return false;
	const callsMethods = hasFamilyFlag(ir, FamilyFlag.methodCalls);
	if (!callsMethods && lacksFamilyFlag(ir, FamilyFlag.valueCalls)) return false;
	return ir.op.some(
		(op, call) =>
			((op === Op.CallValue || op === Op.CallMethod) &&
				(ir.op[ir.a[call]!] === Op.Closure || ir.op[ir.a[call]!] === Op.CaptureRead)) ||
			(makes && callbackLoop(ir, call) !== undefined),
	);
}

/** What a function is, seen from the calls in its declaration. */
interface Body {
	readonly name: string;
	readonly ir: FamilyIr;
	readonly owner: string | null;
}

/** A call that a body can take the place of. */
interface Site {
	readonly call: number;
	readonly family: string;
	/** The loop around the body, for a function that an array method calls. */
	readonly loop: CallbackLoop | undefined;
	readonly growth: Growth;
	/** Whether the function has no other use, so that its code only moves. */
	readonly moves: boolean;
}

/** The value that holds a function in the family that makes it, by the vector it goes with. */
interface Made {
	readonly body: Body;
	readonly closure: number;
}

/** Finds the functions that values of a declaration can only be. */
class CertainCallees {
	readonly #bodies: ReadonlyMap<string, Body>;
	readonly #captures: DeclarationCaptures<Body>;
	readonly #known = new Map<Body, Map<number, Made | undefined>>();
	readonly #vectors = new Map<Body, Map<string, number | undefined>>();

	constructor(bodies: ReadonlyMap<string, Body>) {
		this.#bodies = bodies;
		this.#captures = new DeclarationCaptures(bodies, ({ ir }) =>
			FamilyAnalysis.answer(ir, "optimize", "sources"),
		);
	}

	/** Where the only function that a value can be is made. */
	of(from: Body, value: number): Made | undefined {
		if (from.ir.op[value] === Op.Closure) return { body: from, closure: value };
		if (from.ir.op[value] !== Op.CaptureRead) return undefined;
		let known = this.#known.get(from);
		if (known === undefined)
			this.#known.set(from, (known = new Map<number, Made | undefined>()));
		if (!known.has(value)) known.set(value, this.#follow(from, value));
		return known.get(value);
	}

	#follow(from: Body, value: number): Made | undefined {
		let body = from;
		while (body.ir.op[value] === Op.CaptureRead) {
			const writes = this.#captures.writes(body, body.ir.bindings[body.ir.a[value]!]!);
			if (writes.length !== 1) return undefined;
			({ body, value } = writes[0]!);
		}
		return body.ir.op[value] === Op.Closure ? { body, closure: value } : undefined;
	}

	/** The one vector that `family` is made with, by the value in the family that makes it. */
	vectorOf({ name, owner }: Body): number | undefined {
		const maker = owner === null ? undefined : this.#bodies.get(owner);
		if (maker === undefined) return undefined;
		let vectors = this.#vectors.get(maker);
		if (vectors === undefined) {
			const found = (vectors = new Map<string, number | undefined>());
			this.#vectors.set(maker, found);
			visitClosures(maker.ir, (closure) => {
				const child = maker.ir.closures[maker.ir.a[closure]!]!;
				const vector = maker.ir.b[closure]!;
				found.set(
					child,
					found.has(child) && found.get(child) !== vector ? undefined : vector,
				);
			});
		}
		return vectors.get(name);
	}

	/**
	 * How many calls a function has when nothing else happens to it, or undefined. `callees`
	 * has the function that each call of a family runs for certain.
	 */
	callsOf(
		{ body, closure }: Made,
		callees: ReadonlyMap<Body, ReadonlyMap<number, string>>,
	): number | undefined {
		const family = body.ir.closures[body.ir.a[closure]!]!;
		const pending: Array<readonly [Body, number]> = [[body, closure]];
		const seen = new Map<Body, Set<number>>();
		let calls = 0;
		for (const [holder, value] of pending) {
			const { ir } = holder;
			let values = seen.get(holder);
			if (values === undefined) seen.set(holder, (values = new Set<number>()));
			if (values.has(value)) continue;
			values.add(value);
			const { userStart, users } = FamilyAnalysis.answer(ir, "optimize", "uses");
			for (let use = userStart[value]!; use < userStart[value + 1]!; use++) {
				const user = users[use]!;
				if (ir.op[user] === Op.CaptureStore) {
					const binding = ir.bindings[ir.a[user]!]!;
					pending.push(...this.#captures.reads(holder, binding));
				} else if (
					callees.get(holder)?.get(user) === family &&
					ir.a[user] === value &&
					!ir.operands.subarray(ir.b[user], ir.b[user]! + ir.c[user]!).includes(value)
				)
					calls++;
				else return undefined;
			}
		}
		return calls;
	}
}

/**
 * Places bodies in the families of a declaration that something makes. Returns those that
 * changed, optimized.
 */
export function placeBodies(
	families: ReadonlyMap<string, PlaceableFamily>,
	limits: LimitsProfile,
): Map<string, PlacedFamily> {
	const placed = new Map<string, PlacedFamily>();
	const bodies = new Map<string, Body>();
	for (const [name, { ir, owner }] of families) bodies.set(name, { name, ir, owner });
	const certain = new CertainCallees(bodies);
	const callees = new Map<Body, Map<number, string>>();
	const makers = new Map<string, Made>();
	/** How many calls run a function for certain. */
	const callsOf = new Map<string, number>();
	for (const body of bodies.values()) {
		const { ir } = body;
		if (
			(lacksFamilyFlag(ir, FamilyFlag.valueCalls) &&
				lacksFamilyFlag(ir, FamilyFlag.methodCalls)) ||
			(lacksFamilyFlag(ir, FamilyFlag.closures) &&
				lacksFamilyFlag(ir, FamilyFlag.captureReads))
		)
			continue;
		for (let call = 0; call < ir.length; call++) {
			if (ir.op[call] !== Op.CallValue && ir.op[call] !== Op.CallMethod) continue;
			const made = certain.of(body, ir.a[call]!);
			if (made === undefined) continue;
			const family = made.body.ir.closures[made.body.ir.a[made.closure]!]!;
			let known = callees.get(body);
			if (known === undefined) callees.set(body, (known = new Map<number, string>()));
			known.set(call, family);
			makers.set(family, made);
			callsOf.set(family, (callsOf.get(family) ?? 0) + 1);
		}
	}
	const moves = new Map<string, boolean>();
	const movesTo = (family: string): boolean => {
		let known = moves.get(family);
		if (known === undefined)
			moves.set(family, (known = certain.callsOf(makers.get(family)!, callees) === 1));
		return known;
	};

	const sizes = new Map<string, number>();
	/** What the code of a function takes, once it has the bodies that it gets. */
	const bytesOf = (family: string): number => {
		let bytes = sizes.get(family);
		if (bytes === undefined)
			sizes.set(family, (bytes = familyBytes(after(family).ir) - FRAME_BYTES));
		return bytes;
	};
	const after = (name: string): WithBodies =>
		placed.get(name) ?? { ir: families.get(name)!.ir, placed: [] };
	for (const { name, refused } of calleesFirst(bodies, callees)) {
		const body = bodies.get(name)!;
		const { ir, growth, revisits, waits } = families.get(name)!;
		if (!waits) continue;
		const sites = findSites(body, callees.get(body), refused, certain, {
			bodyOf: after,
			bytesOf,
			movesTo,
			growth,
			limits,
		});
		const reads = new Map<string, ReadonlySet<string>>();
		const result = placeCalls(
			ir,
			sites.map(({ call, family }) => [call, family]),
			{
				bodyOf: after,
				readsOf(family) {
					let known = reads.get(family);
					if (known === undefined)
						reads.set(family, (known = readBindings(after(family).ir)));
					return known;
				},
				revisits,
			},
		);
		const added = addedBy(sites);
		placed.set(name, {
			...result,
			reads: Array.from(reads, ([family, bindings]) => [family, [...bindings]]),
			growth:
				sites.length === 0
					? undefined
					: {
							operations: Math.max(0, growth.operations - added.operations),
							bytes: Math.max(0, growth.bytes - added.bytes),
						},
		});
	}
	return placed;
}

/**
 * The families in an order in which each comes after what it calls and makes. A call that would
 * close a cycle is `refused`: a body can't be in itself.
 */
function* calleesFirst(
	bodies: ReadonlyMap<string, Body>,
	callees: ReadonlyMap<Body, ReadonlyMap<number, string>>,
): Generator<{ readonly name: string; readonly refused: ReadonlySet<string> }> {
	interface Visit {
		readonly body: Body;
		readonly leads: ReadonlyArray<string>;
		next: number;
		readonly refused: Set<string>;
	}
	const visit = (body: Body): Visit => {
		const leads = new Set<string>();
		visitClosures(body.ir, (site) => {
			leads.add(body.ir.closures[body.ir.a[site]!]!);
		});
		for (const family of callees.get(body)?.values() ?? []) leads.add(family);
		return { body, leads: [...leads], next: 0, refused: new Set() };
	};
	const begun = new Map<string, Visit>();
	const done = new Set<string>();
	for (const root of bodies.values()) {
		if (begun.has(root.name)) continue;
		const path = [visit(root)];
		begun.set(root.name, path[0]!);
		for (let top = path.at(-1); top !== undefined; top = path.at(-1)) {
			const lead = top.leads[top.next++];
			if (lead === undefined) {
				path.pop();
				done.add(top.body.name);
				yield { name: top.body.name, refused: top.refused };
			} else if (!begun.has(lead)) {
				const next = visit(bodies.get(lead)!);
				begun.set(lead, next);
				path.push(next);
			} else if (!done.has(lead)) top.refused.add(lead);
		}
	}
}

function findSites(
	body: Body,
	callees: ReadonlyMap<number, string> | undefined,
	refused: ReadonlySet<string>,
	certain: CertainCallees,
	{
		bodyOf,
		bytesOf,
		movesTo,
		growth,
		limits,
	}: {
		readonly bodyOf: (family: string) => WithBodies;
		readonly bytesOf: (family: string) => number;
		/** Whether nothing else uses a function, so that its code only moves. */
		readonly movesTo: (family: string) => boolean;
		readonly growth: Growth;
		readonly limits: LimitsProfile;
	},
): ReadonlyArray<Site> {
	const { ir } = body;
	const callsBack =
		hasFamilyFlag(ir, FamilyFlag.methodCalls) && hasFamilyFlag(ir, FamilyFlag.closures);
	if (callees === undefined && !callsBack) return [];
	const sites: Array<Site> = [];
	const runsOnce = ir.kind === "module" || ir.name === COMMONJS_WRAPPER;
	let analysis: FamilyAnalysis | undefined;
	for (let call = 0; call < ir.length; call++) {
		if (ir.op[call] !== Op.CallMethod && ir.op[call] !== Op.CallValue) continue;
		const loop = callsBack ? callbackLoop(ir, call) : undefined;
		const family =
			loop === undefined ? callees?.get(call) : ir.closures[ir.a[loop.closure]!]!;
		if (family === undefined || refused.has(family)) continue;
		const callee = bodyOf(family);
		if (!canPlace(callee.ir)) continue;
		analysis ??= FamilyAnalysis.begin(ir, "optimize");
		const block = analysis.blockOf[call]!;
		const repeats = (analysis.loops?.innermost[block] ?? 0) !== 0;
		const moves = loop === undefined && movesTo(family);
		const bytes = bytesOf(family);
		if (!moves) {
			if (runsOnce && !repeats) continue;
			const largest =
				loop !== undefined ? limits.callback : repeats ? limits.repeated : limits.placed;
			if (bytes > largest * MEAN_BYTES) continue;
		} else if (callee.ir.length > limits.moved) continue;
		const made = ir.op[ir.a[call]!] === Op.Closure ? ir.a[call]! : loop?.closure;
		if (made !== undefined) {
			if (capturedBy(callee.ir, ir.b[made]!, call, analysis) === undefined) continue;
		} else if (hasFamilyFlag(callee.ir, FamilyFlag.captureReads)) {
			const other = certain.of(body, ir.a[call]!)!;
			if (
				other.body.name !== body.owner ||
				certain.vectorOf(body) !== other.body.ir.b[other.closure]
			)
				continue;
		}
		const isChecked = ir.op[ir.blockStart[block + 1]! - 1] === Op.Check;
		const checks = isChecked ? callee.ir.op.filter(mayThrow).length : 0;
		sites.push({
			call,
			family,
			loop,
			moves,
			growth:
				loop === undefined
					? {
							operations: callee.ir.length + checks,
							bytes: Math.max(0, bytes - operationBytes(ir.op[call]!, false)),
						}
					: {
							operations:
								LOOP.operations +
								callee.ir.length +
								(isChecked ? LOOP_CHECKS + checks : 0),
							bytes: LOOP.bytes + bytes,
						},
		});
	}
	const chosen = analysis === undefined ? [] : withinGrowth(sites, growth, analysis);
	analysis?.handOver();
	return chosen;
}

/** What bodies add together. The code of one that has no other use only moves. */
function addedBy(sites: ReadonlyArray<Site>): Growth {
	const added = { operations: 0, bytes: 0 };
	for (const { moves, growth } of sites) {
		if (moves) continue;
		added.operations += growth.operations;
		added.bytes += growth.bytes;
	}
	return added;
}

/** The sites that fit: what a loop repeats goes first, and then the smallest. */
function withinGrowth(
	sites: ReadonlyArray<Site>,
	limit: Growth,
	analysis: FamilyAnalysis,
): ReadonlyArray<Site> {
	const added = addedBy(sites);
	if (added.operations <= limit.operations && added.bytes <= limit.bytes) return sites;
	const { loops, blockOf } = analysis;
	const repeated = ({ call }: Site) =>
		Number((loops?.innermost[blockOf[call]!] ?? 0) !== 0);
	let { operations, bytes } = limit;
	const fitting = new Set(
		sites
			.filter(({ moves }) => !moves)
			.toSorted(
				(one, other) =>
					repeated(other) - repeated(one) ||
					one.growth.operations - other.growth.operations ||
					one.call - other.call,
			)
			.filter(({ growth }) => {
				if (growth.operations > operations || growth.bytes > bytes) return false;
				operations -= growth.operations;
				bytes -= growth.bytes;
				return true;
			}),
	);
	return sites.filter((site) => site.moves || fitting.has(site));
}

/**
 * Puts the bodies of `calls` in a function and optimizes it. The same calls give the same
 * function again.
 */
export function placeCalls(
	ir: FamilyIr,
	calls: ReadonlyArray<PlacedCall>,
	{
		bodyOf,
		...options
	}: OptimizeOptions & {
		readonly bodyOf: (family: string) => WithBodies;
	},
): WithBodies & Pick<PlacedFamily, "calls"> {
	if (calls.length === 0) return { ir: optimize(ir, options), placed: [], calls };
	const sources = FamilyAnalysis.answer(ir, "optimize", "sources");
	const sites = new Map(calls);
	const graph = toGraph(ir);
	const writer = new BodyWriter(graph, new Forwarding());
	// A handler that gets a second way in continues in a block at the end.
	for (let block = 0; block < ir.blocks; block++) {
		const operations = graph.blocks[block]!;
		const first = operations.findIndex((index) => sites.has(index));
		if (first < 0) continue;
		const last = operations.at(-1)!;
		const handler = ir.op[last] === Op.Check ? ir.c[last]! : undefined;
		let body = operations.slice(0, first);
		graph.blocks[block] = body;
		// Splitting the entry must keep invocation reads in that block. Base class
		// field initializers can introduce an inline site before the formal reads.
		if (block === 0)
			for (let at = first + 1; at < operations.length; at++) {
				const index = operations[at]!;
				if (ir.op[index] === Op.Param) body.push(index);
			}
		for (let at = first; at < operations.length; at++) {
			const index = operations[at]!;
			if (block === 0 && ir.op[index] === Op.Param) continue;
			const family = sites.get(index);
			if (family === undefined) {
				body.push(index);
				continue;
			}
			// Only constants follow a call that a handler surrounds, which that may read as well.
			if (handler !== undefined) body.push(...operations.slice(at + 1, -1));
			const firstNew = graph.blocks.length;
			const before = body;
			body = placeAt(writer, sources, index, bodyOf(family), before);
			if (handler === undefined) continue;
			if (body === before) body.push(writer.jump(ir.b[last]!, ir.position[last]!, []));
			writer.protect(before, firstNew, handler, ir.position[index]!);
			if (body !== before) body.push(writer.jump(ir.b[last]!, ir.position[last]!, []));
			break;
		}
	}
	return {
		ir: optimize(compact(graph, writer.forward.find), options),
		placed: writer.placed,
		calls,
	};
}

/** Puts one body at the end of `before`. Returns the block that goes on after the call. */
function placeAt(
	writer: BodyWriter,
	sources: ReturnType<typeof FamilyAnalysis.answer<"sources">>,
	call: number,
	callee: WithBodies,
	before: Array<number>,
): Array<number> {
	const { graph, forward } = writer;
	const position = graph.position[call]!;
	const loop = callbackLoop(graph, call);
	const callable = graph.a[call]!;
	const made =
		loop?.closure ?? (graph.op[callable] === Op.Closure ? callable : undefined);
	const reads = new Map<string, number>();
	/** What the caller has a binding of the body in. Reads are among the first operations. */
	const captured = (binding: string): number => {
		if (made !== undefined) return sources.captureAt(graph.b[made]!, binding)!.value;
		return reads.get(binding)!;
	};
	if (made === undefined)
		for (const binding of readBindings(callee.ir)) {
			const known = graph.bindings.indexOf(binding);
			const read = writer.operation(
				Op.CaptureRead,
				position,
				known < 0 ? graph.bindings.push(binding) - 1 : known,
			);
			before.push(read);
			reads.set(binding, read);
		}
	if (loop !== undefined)
		return writeLoop(writer, call, loop.method, callee, captured, before);

	const isMethod = graph.op[call] === Op.CallMethod;
	const first = graph.b[call]!;
	const operands = graph.operands.slice(first, first + graph.c[call]!);
	const passed = isMethod ? operands.slice(1) : operands;
	const missing = writer.operation(Op.Undefined, position);
	before.push(missing);
	const returned = writer.place(callee, before, {
		receiver: isMethod ? operands[0]! : missing,
		argument: (at) => passed[at] ?? missing,
		captured,
		call: position,
	});
	const [only] = returned;
	if (returned.length === 1 && only!.block === before) {
		forward.set(call, only!.values[0]!);
		return before;
	}
	const after = writer.newBlock();
	const result = writer.operation(Op.Phi, position);
	graph.blocks[after]!.push(result);
	forward.set(call, result);
	for (const { block, values } of returned)
		block.push(writer.jump(after, position, [values[0]!]));
	return graph.blocks[after]!;
}

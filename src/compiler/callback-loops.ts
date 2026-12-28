import { ArrayIterationMethod } from "./abi.ts";
import { FamilyAnalysis } from "./analysis.ts";
import type { OptionalRevisits } from "./analysis.ts";
import { familyBytes, FRAME_BYTES, growthLeft, MEAN_BYTES } from "./code-size.ts";
import type { Growth } from "./code-size.ts";
import { placeBody } from "./copies.ts";
import { dominates } from "./dominators.ts";
import { COMMONJS_WRAPPER } from "./graph.ts";
import {
	CALLBACK_POSITIONS,
	compact,
	FamilyFlag,
	Forwarding,
	hasFamilyFlag,
	isConstant,
	lacksFamilyFlag,
	mayThrow,
	NO_SOURCE,
	Op,
	toGraph,
} from "./ir.ts";
import type { FamilyIr, Graph } from "./ir.ts";
import { findLoops } from "./loops.ts";
import type { Loops } from "./loops.ts";
import { optimize } from "./optimize.ts";
import { RUNTIME, runtime } from "./runtime-operations.ts";
import type { RuntimeName } from "./runtime-operations.ts";

/**
 * Runs the callback of an array method in the function that passes it. `a.forEach(f)` with a
 * function that is written for the call becomes a loop around the body of `f`, which reads
 * what it captures from where the function has it. The call itself stays for a receiver that
 * is no plain Array, or whose method the program replaced, and only that path still makes
 * the closure.
 *
 * The loop does what the specification has the method do, in the same order: it takes the
 * length once, looks each element up when it gets there, since the callback can change the
 * array and its prototypes, and leaves out those that aren't there where the method does.
 */

/** How the loop of a method treats the elements, and what it gives. */
interface Method {
	/** The method's place in the runtime's list of them. */
	readonly id: number;
	/** Whether a missing element is passed as undefined instead of left out. */
	readonly dense?: true;
	readonly backwards?: true;
	/** The answer of the callback that ends the loop. */
	readonly stopsAt?: boolean;
	readonly gives:
		| "nothing"
		| "whether"
		| "element"
		| "index"
		| "results"
		| "kept"
		| "total";
}

const METHODS: ReadonlyMap<string, Method> = new Map<string, Method>([
	["forEach", { id: ArrayIterationMethod.forEach, gives: "nothing" }],
	["some", { id: ArrayIterationMethod.some, stopsAt: true, gives: "whether" }],
	["every", { id: ArrayIterationMethod.every, stopsAt: false, gives: "whether" }],
	[
		"find",
		{ id: ArrayIterationMethod.find, dense: true, stopsAt: true, gives: "element" },
	],
	[
		"findIndex",
		{ id: ArrayIterationMethod.findIndex, dense: true, stopsAt: true, gives: "index" },
	],
	["map", { id: ArrayIterationMethod.map, gives: "results" }],
	["filter", { id: ArrayIterationMethod.filter, gives: "kept" }],
	["reduce", { id: ArrayIterationMethod.reduce, gives: "total" }],
	[
		"reduceRight",
		{ id: ArrayIterationMethod.reduceRight, backwards: true, gives: "total" },
	],
	[
		"findLast",
		{
			id: ArrayIterationMethod.findLast,
			dense: true,
			backwards: true,
			stopsAt: true,
			gives: "element",
		},
	],
	[
		"findLastIndex",
		{
			id: ArrayIterationMethod.findLastIndex,
			dense: true,
			backwards: true,
			stopsAt: true,
			gives: "index",
		},
	],
]);

const Runtime = {
	arrayAppend: runtime("arrayAppend"),
	arrayAppendHoles: runtime("arrayAppendHoles"),
	arrayLoop: runtime("arrayLoop"),
	arrayReserve: runtime("arrayReserve"),
};

/** Runtime operations that belong to the activation they are in. */
const ACTIVATION: ReadonlySet<RuntimeName> = new Set([
	"argumentsObject",
	"directEval",
	"evalDeclarations",
	"publishSourceBuiltin",
	"superConstruct",
	"superConstructIterable",
	"superConstructSpread",
]);

/** Which callback runs at a position. */
interface CallbackOrigin {
	readonly family: string;
	/** The position of the call that took it. */
	readonly call: number;
}

/** Where the positions of callbacks in a function came from. */
export type CallbackPositions = ReadonlyMap<number, CallbackOrigin>;

export interface WithCallbacks {
	readonly ir: FamilyIr;
	readonly callbacks: CallbackPositions;
}

/** A call whose callback can run in a loop of its own function. */
interface Site {
	readonly call: number;
	readonly method: Method;
	readonly callback: WithCallbacks;
	/** What the callback captures. */
	readonly captured: ReadonlyMap<string, number>;
	/** What the loop adds to the function at most. */
	readonly growth: Growth;
}

/** The most that any method's loop adds around the body of its callback. */
const LOOP: Growth = { operations: 22, bytes: 824 };
/** The operations of a loop that end their block when a handler surrounds it. */
const CHECKED = 8;

/** What the loops of a function may cost. */
export interface CallbackLimits {
	/** The largest callback that gets one, in operations of the usual size. */
	readonly callback: number;
	/** What all of them may add together. */
	readonly growth: Growth;
	readonly revisits: OptionalRevisits;
}

/** The function with the loops of its callbacks, and what is left of its growth. */
export function inlineCallbacks(
	ir: FamilyIr,
	bodyOf: (family: string) => WithCallbacks | undefined,
	{ callback: largest, growth, revisits }: CallbackLimits,
): (WithCallbacks & { readonly growth: Growth }) | undefined {
	const sites = findSites(ir, bodyOf, largest, growth);
	if (sites.size === 0) return undefined;
	const callbacks = new Map<number, CallbackOrigin>();
	const graph = toGraph(ir);
	const forward = new Forwarding();
	const caught = new Map<number, number>();
	// A handler that gets a second way in continues in a block at the end.
	for (let block = 0; block < graph.blocks.length; block++) {
		const operations = graph.blocks[block]!;
		const first = operations.findIndex((index) => sites.has(index));
		if (first < 0) continue;
		const last = operations.at(-1)!;
		const handler = ir.op[last] === Op.Check ? ir.c[last]! : undefined;
		const loops = new LoopWriter(graph, forward, callbacks, handler, caught);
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
			const site = sites.get(index);
			if (site === undefined) {
				body.push(index);
				continue;
			}
			if (handler === undefined) {
				body = loops.write(site, body);
				continue;
			}
			// Only constants follow, which the handler may read as well.
			body.push(...operations.slice(at + 1, -1));
			body = loops.write(site, body);
			body.push(loops.jump(ir.b[last]!, ir.position[last]!, []));
			break;
		}
	}
	const result = optimize(compact(graph, forward.find), { revisits });
	return { ir: result, callbacks, growth: growthLeft(growth, [[ir, result]]) };
}

function findSites(
	ir: FamilyIr,
	bodyOf: (family: string) => WithCallbacks | undefined,
	largest: number,
	limit: Growth,
): ReadonlyMap<number, Site> {
	const sites: Array<Site> = [];
	if (lacksFamilyFlag(ir, FamilyFlag.closures) || ir.closures.length === 0)
		return new Map();
	let analysis: FamilyAnalysis | undefined;
	// A callback that has two calls would need two callers for one position.
	const taken = new Set<string>();
	let loops: Loops | "none" | undefined;
	let stores: CaptureStores | undefined;
	const runsOnce = ir.kind === "module" || ir.name === COMMONJS_WRAPPER;
	for (let call = 0; call < ir.length; call++) {
		if (ir.op[call] !== Op.CallMethod) continue;
		const read = ir.a[call]!;
		const operands = ir.operands.subarray(ir.b[call], ir.b[call]! + ir.c[call]!);
		const closure = operands[1];
		if (
			closure === undefined ||
			ir.op[closure] !== Op.Closure ||
			ir.op[read] !== Op.GetNamed ||
			ir.a[read] !== operands[0]
		)
			continue;
		const method = METHODS.get(ir.names[ir.b[read]!]!);
		if (method === undefined) continue;
		// Without a first total, it is the first element that is there, or an error.
		if (method.gives === "total" && operands.length < 3) continue;
		const family = ir.closures[ir.a[closure]!]!;
		const callback = bodyOf(family);
		if (callback === undefined || taken.has(family)) continue;
		analysis ??= FamilyAnalysis.begin(ir, "optimize");
		const block = analysis.blockOf[call]!;
		if (runsOnce) {
			loops ??= findLoops(analysis) ?? "none";
			if (loops === "none" || loops.innermost[block] === 0) continue;
		}
		const bytes = familyBytes(callback.ir) - FRAME_BYTES;
		if (bytes > largest * MEAN_BYTES || !canRunInLoop(callback.ir)) continue;
		stores ??= captureStores(ir);
		const captured = capturedBy(
			callback.ir,
			ir,
			stores.get(ir.b[closure]!),
			call,
			analysis,
		);
		if (captured === undefined) continue;
		taken.add(family);
		const isChecked = ir.op[ir.blockStart[block + 1]! - 1] === Op.Check;
		const checks = isChecked ? CHECKED + callback.ir.op.filter(mayThrow).length : 0;
		sites.push({
			call,
			method,
			callback,
			captured,
			growth: {
				operations: LOOP.operations + callback.ir.length + checks,
				bytes: LOOP.bytes + bytes,
			},
		});
	}
	const chosen = analysis === undefined ? [] : withinGrowth(sites, limit, analysis);
	analysis?.handOver();
	return new Map(chosen.map((site) => [site.call, site]));
}

/** The sites that fit: what a loop repeats goes first, and then the smallest. */
function withinGrowth(
	sites: ReadonlyArray<Site>,
	limit: Growth,
	analysis: FamilyAnalysis,
): ReadonlyArray<Site> {
	const total = (part: keyof Growth) =>
		sites.reduce((sum, { growth }) => sum + growth[part], 0);
	if (total("operations") <= limit.operations && total("bytes") <= limit.bytes)
		return sites;
	const { repeats, blockOf } = analysis;
	const repeated = ({ call }: Site) => repeats[blockOf[call]!]!;
	let { operations, bytes } = limit;
	return sites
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
		});
}

/** Whether a body means the same without an activation of its own. */
function canRunInLoop(ir: FamilyIr): boolean {
	if (
		ir.async ||
		ir.generator ||
		ir.classConstructor !== undefined ||
		hasFamilyFlag(ir, FamilyFlag.rest) ||
		hasFamilyFlag(ir, FamilyFlag.invocation)
	)
		return false;
	for (let index = 0; index < ir.length; index++)
		switch (ir.op[index]) {
			case Op.Captures:
				return false;
			case Op.Runtime:
				if (ACTIVATION.has(RUNTIME[ir.a[index]!]!.name)) return false;
				break;
		}
	return true;
}

/** By capture vector and binding: the only operation that stores it, or none if more do. */
type CaptureStores = ReadonlyMap<number, ReadonlyMap<string, number | undefined>>;

function captureStores({ op, a, c, bindings, length }: FamilyIr): CaptureStores {
	const vectors = new Map<number, Map<string, number | undefined>>();
	for (let index = 0; index < length; index++) {
		if (op[index] !== Op.CaptureStore) continue;
		const binding = bindings[a[index]!]!;
		const stores = vectors.get(c[index]!) ?? new Map<string, number | undefined>();
		stores.set(binding, stores.has(binding) ? undefined : index);
		vectors.set(c[index]!, stores);
	}
	return vectors;
}

/** The values that a closure captured by a call, unless one of them can still change. */
function capturedBy(
	callback: FamilyIr,
	ir: FamilyIr,
	stores: ReadonlyMap<string, number | undefined> | undefined,
	call: number,
	{ blockOf, dominators }: FamilyAnalysis,
): ReadonlyMap<string, number> | undefined {
	const captured = new Map<string, number>();
	for (let index = 0; index < callback.length; index++) {
		if (callback.op[index] !== Op.CaptureRead) continue;
		const binding = callback.bindings[callback.a[index]!]!;
		if (captured.has(binding)) continue;
		const store = stores?.get(binding);
		if (store === undefined) return undefined;
		const isBefore =
			blockOf[store] === blockOf[call]
				? store < call
				: dominates(dominators, blockOf[store]!, blockOf[call]!);
		if (!isBefore) return undefined;
		captured.set(binding, ir.b[store]!);
	}
	return captured;
}

/** Puts the loops of one block of a function in place, and their operations under its handler. */
class LoopWriter {
	readonly #graph: Graph;
	readonly #forward: Forwarding;
	readonly #callbacks: Map<number, CallbackOrigin>;
	readonly #handler: number | undefined;
	/** Per handler, the block that goes on with a value however it was thrown. */
	readonly #caught: Map<number, number>;
	/** Where the operations of the loop itself report. */
	#position = 0;

	constructor(
		graph: Graph,
		forward: Forwarding,
		callbacks: Map<number, CallbackOrigin>,
		handler: number | undefined,
		caught: Map<number, number>,
	) {
		this.#graph = graph;
		this.#forward = forward;
		this.#callbacks = callbacks;
		this.#handler = handler;
		this.#caught = caught;
	}

	/** Writes a loop at the end of `before`. Returns the block that goes on after the call. */
	write(
		{ call, method, callback, captured }: Site,
		before: Array<number>,
	): Array<number> {
		const graph = this.#graph;
		this.#position = graph.position[call]!;
		const position = this.#position;
		const first = graph.b[call]!;
		const operands = graph.operands.slice(first, first + graph.c[call]!);
		const receiver = operands[0]!;
		const { gives, stopsAt, backwards = false } = method;
		const total = gives === "total" ? operands[2] : undefined;
		const firstNew = graph.blocks.length;

		const start = before.length;
		const zero = this.#number(before, 0);
		const one = this.#number(before, 1);
		const length = this.#runtime(before, Runtime.arrayLoop, [
			graph.a[call]!,
			receiver,
			this.#number(before, method.id),
		]);
		const [enter, header, element, run, next, done, miss, after] = Array.from(
			{ length: 8 },
			() => this.#newBlock(),
		) as [number, number, number, number, number, number, number, number];
		const block = (at: number) => graph.blocks[at]!;
		this.#branch(before, this.#add(before, Op.Ge, length, zero), enter, miss);

		const made =
			gives === "results"
				? this.#runtime(block(enter), Runtime.arrayReserve, [length])
				: gives === "kept"
					? this.#add(block(enter), Op.Array)
					: undefined;
		const initial = backwards ? this.#add(block(enter), Op.Sub, length, one) : zero;
		const passed = total === undefined ? [initial] : [initial, total];
		block(enter).push(this.jump(header, position, passed));

		const index = this.#add(block(header), Op.Phi);
		const soFar = total === undefined ? undefined : this.#add(block(header), Op.Phi);
		const goesOn = backwards
			? this.#add(block(header), Op.Ge, index, zero)
			: this.#add(block(header), Op.Lt, index, length);
		this.#branch(block(header), goesOn, element, done);

		/** Goes on with the next element from the end of a block. */
		const advance = (from: Array<number>, value = soFar) =>
			from.push(this.jump(next, position, value === undefined ? [] : [value]));
		const value = this.#add(
			block(element),
			Op.PresentElement,
			receiver,
			index,
			method.dense ? 1 : 0,
		);
		if (method.dense) block(element).push(this.jump(run, position, []));
		else {
			const missing = this.#newBlock();
			this.#branch(
				block(element),
				this.#add(block(element), Op.IsEmpty, value),
				missing,
				run,
			);
			if (gives === "results")
				this.#runtime(block(missing), Runtime.arrayAppendHoles, [made!, one]);
			advance(block(missing));
		}

		const undefinedValue = this.#add(before, Op.Undefined);
		const given = [...(soFar === undefined ? [] : [soFar]), value, index, receiver];
		const returned = placeBody(graph, callback.ir, block(run), {
			receiver: (total === undefined ? operands[2] : undefined) ?? undefinedValue,
			argument: (at) => given[at] ?? undefinedValue,
			captured: (binding) => captured.get(binding)!,
			position: (at) => this.#report(callback, at, position),
			newBlock: () => this.#newBlock(),
			operation: (op, at) => this.#operation(op, at),
			forward: this.#forward,
		});
		for (const { block: from, values } of returned) {
			const answer = values[0]!;
			if (gives === "nothing") advance(from);
			else if (gives === "total") advance(from, answer);
			else if (gives === "results") {
				this.#runtime(from, Runtime.arrayAppend, [made!, answer]);
				advance(from);
			} else {
				const yes = this.#newBlock();
				const no = this.#newBlock();
				this.#branch(from, answer, yes, no);
				const [ends, stays] = stopsAt === false ? [no, yes] : [yes, no];
				if (gives === "kept") {
					this.#runtime(block(ends), Runtime.arrayAppend, [made!, value]);
					advance(block(ends));
				} else {
					const found =
						gives === "element"
							? value
							: gives === "index"
								? index
								: this.#add(block(ends), Op.Boolean, stopsAt ? 1 : 0);
					block(ends).push(this.jump(after, position, [found]));
				}
				advance(block(stays));
			}
		}

		const nextTotal = total === undefined ? undefined : this.#add(block(next), Op.Phi);
		const nextIndex = this.#add(block(next), backwards ? Op.Sub : Op.Add, index, one);
		block(next).push(
			this.jump(
				header,
				position,
				nextTotal === undefined ? [nextIndex] : [nextIndex, nextTotal],
			),
		);

		const whole =
			made ??
			soFar ??
			(gives === "whether"
				? this.#add(block(done), Op.Boolean, stopsAt ? 0 : 1)
				: gives === "index"
					? this.#number(block(done), -1)
					: undefinedValue);
		block(done).push(this.jump(after, position, [whole]));

		const called = this.#operation(
			Op.CallMethod,
			position,
			graph.a[call],
			first,
			graph.c[call],
		);
		block(miss).push(called, this.jump(after, position, [called]));

		const result = this.#add(block(after), Op.Phi);
		this.#forward.set(call, result);
		// The constants of the loop go ahead of what may leave the block.
		const constants = before.slice(start).filter((at) => isConstant(graph.op[at]!));
		const others = before.slice(start).filter((at) => !isConstant(graph.op[at]!));
		before.splice(start, before.length, ...constants, ...others);
		if (this.#handler !== undefined) {
			const end = graph.blocks.length;
			this.#protect(before, this.#handler);
			for (let at = firstNew; at < end; at++) this.#protect(block(at), this.#handler);
		}
		return block(after);
	}

	jump(target: number, position: number, values: ReadonlyArray<number>): number {
		const first = this.#graph.operands.length;
		this.#graph.operands.push(...values);
		return this.#operation(Op.Jump, position, target, first, values.length);
	}

	/** The position of a callback's operation here, which names the call that it runs for. */
	#report(callback: WithCallbacks, at: number, call: number): number {
		if (at === NO_SOURCE) return at;
		const inner = callback.callbacks.get(at);
		const position = inner === undefined ? callbackPosition(at) : at;
		if (!this.#callbacks.has(position))
			this.#callbacks.set(
				position,
				inner === undefined
					? { family: callback.ir.name, call }
					: { family: inner.family, call: callbackPosition(inner.call) },
			);
		return position;
	}

	/** Ends a block after each operation that may throw, for the handler around the call. */
	#protect(body: Array<number>, handler: number): void {
		const { op, a, position } = this.#graph;
		let from = body;
		for (let at = 0; at < from.length; at++) {
			const index = from[at]!;
			if (op[index] === Op.Throw) {
				from[at] = this.#throws(handler, position[index]!, a[index]!);
				return;
			}
			if (!mayThrow(op[index]!)) continue;
			let end = at + 1;
			while (isConstant(op[from[end]!]!)) end++;
			if (op[from[end]!] === Op.Check) return;
			const next = this.#newBlock();
			const rest = this.#graph.blocks[next]!;
			rest.push(...from.splice(at + 1));
			from.push(this.#operation(Op.Check, this.#position, 0, next, handler));
			from = rest;
			at = -1;
		}
	}

	/** The jump that a `throw` of `value` becomes when `handler` surrounds the call. */
	#throws(handler: number, position: number, value: number): number {
		const { a, b, blocks, c, op, operands } = this.#graph;
		const first = blocks[handler]![0]!;
		if (op[first] !== Op.Jump) return this.jump(this.#takes(handler), position, [value]);
		// The values that differ per place the handler is entered from come through a block
		// that only passes them on.
		const start = b[first]!;
		const passed = operands.slice(start, start + c[first]!);
		return this.jump(this.#takes(a[first]!), position, [value, ...passed]);
	}

	/**
	 * Where a handler goes on with what it caught, followed by the values its own phis
	 * give. A handler starts by taking the exception that a failed operation left, and a
	 * `throw` in the loop leaves none: it passes its value, as one in the function itself
	 * does.
	 */
	#takes(handler: number): number {
		const known = this.#caught.get(handler);
		if (known !== undefined) return known;
		const { blocks, op, position } = this.#graph;
		const target = this.#newBlock();
		const body = blocks[handler]!;
		const at = body.findIndex((index) => op[index] === Op.Exception);
		const exception = body[at]!;
		const phis = body.slice(0, at);
		const entered = phis.map((phi) => this.#operation(Op.Phi, position[phi]!));
		const taken = this.#operation(Op.Exception, position[exception]!);
		op[exception] = Op.Phi;
		blocks[target] = [exception, ...phis, ...body.slice(at + 1)];
		blocks[handler] = [
			...entered,
			taken,
			this.jump(target, position[exception]!, [taken, ...entered]),
		];
		this.#caught.set(handler, target);
		return target;
	}

	#newBlock(): number {
		this.#graph.edges.push([]);
		return this.#graph.blocks.push([]) - 1;
	}

	#operation(op: number, position: number, a = 0, b = 0, c = 0): number {
		const graph = this.#graph;
		graph.a.push(a);
		graph.b.push(b);
		graph.c.push(c);
		graph.position.push(position);
		return graph.op.push(op) - 1;
	}

	#add(body: Array<number>, op: number, a = 0, b = 0, c = 0): number {
		const index = this.#operation(op, this.#position, a, b, c);
		body.push(index);
		return index;
	}

	#number(body: Array<number>, value: number): number {
		return this.#add(body, Op.Number, this.#graph.constants.push(value) - 1);
	}

	#branch(body: Array<number>, condition: number, truthy: number, falsy: number): void {
		this.#add(body, Op.Branch, condition, truthy, falsy);
	}

	#runtime(body: Array<number>, code: number, operands: ReadonlyArray<number>): number {
		const first = this.#graph.operands.length;
		this.#graph.operands.push(...operands);
		return this.#add(body, Op.Runtime, code, first, operands.length);
	}
}

function callbackPosition(position: number): number {
	return position >= CALLBACK_POSITIONS || position === NO_SOURCE
		? position
		: position + CALLBACK_POSITIONS;
}

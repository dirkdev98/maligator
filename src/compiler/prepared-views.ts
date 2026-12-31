import { TypedArrayKind } from "./abi.ts";
import { FamilyAnalysis } from "./analysis.ts";
import type { CopyableBody } from "./copies.ts";
import type { ConstantValue } from "./folding.ts";
import { hasLoop, isConstant, Op, toGraph } from "./ir.ts";
import type { FamilyIr, Graph, UseIndex } from "./ir.ts";
import {
	evaluateFill,
	isPrimitive,
	literal,
	MAX_PREPARED_ITEMS,
	readCallback,
	UNRESOLVED,
} from "./prepared-view-evaluation.ts";
import type { ViewSequence } from "./prepared-view-evaluation.ts";
import { runtime } from "./runtime-operations.ts";
import { elementBytes, preparedViewKind } from "./views.ts";

const CONSTRUCT = runtime("construct");
const SAFE = runtime("preparedViewSafe");
const DATA = runtime("preparedViewData");
const MIN_ITEMS = 24;
const MAX_STEPS = 300_000;

type Callback = ReturnType<typeof readCallback>;

function method(ir: FamilyIr, index: number, name: string): boolean {
	if (ir.op[index] !== Op.CallMethod) return false;
	const read = ir.a[index]!;
	return (
		ir.op[read] === Op.GetNamed &&
		ir.names[ir.b[read]!] === name &&
		ir.a[read] === ir.operands[ir.b[index]!]
	);
}

class Projection {
	readonly owned = new Set<number>();
	readonly #ir: FamilyIr;
	readonly #start: number;
	readonly #callbacks: ReadonlyMap<string, CopyableBody>;
	readonly #charge: (units: number) => boolean;
	readonly #decoded: Map<string, Callback>;

	constructor(
		ir: FamilyIr,
		start: number,
		callbacks: ReadonlyMap<string, CopyableBody>,
		decoded: Map<string, Callback>,
		charge: (units: number) => boolean,
	) {
		this.#ir = ir;
		this.#start = start;
		this.#callbacks = callbacks;
		this.#decoded = decoded;
		this.#charge = charge;
	}

	sequence(index: number, depth: number): ViewSequence | undefined {
		if (index < this.#start || depth > 12 || !this.#charge(1)) return undefined;
		const ir = this.#ir;
		const op = ir.op[index]!;
		const count = ir.c[index]!;
		const first = ir.b[index]!;
		const receiver = ir.operands[first]!;
		const argument = ir.operands[first + 1]!;
		let result: ViewSequence | undefined;
		if (op === Op.Array && count <= MAX_PREPARED_ITEMS && this.#charge(count)) {
			const values: Array<ConstantValue> = [];
			for (const item of ir.operands.subarray(first, first + count)) {
				const value = literal(ir, item);
				if (value === UNRESOLVED) return undefined;
				values.push(value);
			}
			result = values;
		} else if (method(ir, index, "split") && count <= 3) {
			const text = literal(ir, receiver);
			if (
				typeof text !== "string" ||
				text.length >= MAX_PREPARED_ITEMS ||
				!this.#charge(text.length)
			)
				return undefined;
			const separator = count > 1 ? literal(ir, argument) : undefined;
			const limit = count > 2 ? literal(ir, ir.operands[first + 2]!) : undefined;
			if (
				(separator !== undefined && typeof separator !== "string") ||
				!isPrimitive(limit)
			)
				return undefined;
			// A string separator goes through its primitive @@split lookup before splitting.
			const bound = limit === undefined ? undefined : Number(limit) >>> 0;
			result =
				separator === undefined
					? bound === 0
						? []
						: [text]
					: text.split(separator, bound);
		} else if (method(ir, index, "map") && count === 2) {
			const source = this.sequence(receiver, depth + 1);
			if (source !== undefined) result = this.map(source, argument, true);
		} else if (
			method(ir, index, "from") &&
			count >= 2 &&
			count <= 3 &&
			this.global(receiver) === "Array"
		) {
			result = this.iterable(argument, depth + 1);
			if (result !== undefined && count === 3)
				result = this.map(result, ir.operands[first + 2]!, false);
		}
		if (result === undefined) return undefined;
		this.owned.add(index);
		if (op === Op.CallMethod) this.owned.add(ir.a[index]!);
		return result;
	}

	iterable(index: number, depth: number): ViewSequence | undefined {
		const text = literal(this.#ir, index);
		return typeof text === "string" &&
			text.length <= MAX_PREPARED_ITEMS &&
			this.#charge(text.length)
			? Array.from(text)
			: this.sequence(index, depth);
	}

	map(
		input: ViewSequence,
		callback: number,
		passesArray: boolean,
	): ViewSequence | undefined {
		const ir = this.#ir;
		if (!passesArray && ir.op[callback] === Op.Undefined) return input;
		if (callback < this.#start || ir.op[callback] !== Op.Closure) return undefined;
		const environment = ir.b[callback]!;
		if (
			ir.op[environment] !== Op.Captures ||
			ir.vectors[ir.a[environment]!]!.length !== 0 ||
			environment < this.#start
		)
			return undefined;
		const name = ir.closures[ir.a[callback]!]!;
		let evaluate = this.#decoded.get(name);
		if (evaluate === undefined) {
			const body = this.#callbacks.get(name);
			if (body === undefined) return undefined;
			this.#decoded.set(name, (evaluate = readCallback(body, this.#charge)));
		}
		const output: Array<ConstantValue> = [];
		for (let index = 0; index < input.length; index++) {
			const value = evaluate(
				passesArray ? [input[index], index, input] : [input[index], index],
			);
			if (value === UNRESOLVED) return undefined;
			output.push(value);
		}
		this.owned.add(environment);
		this.owned.add(callback);
		return output;
	}

	global(index: number): string | undefined {
		const ir = this.#ir;
		if (index < this.#start || ir.op[index] !== Op.Global) return undefined;
		this.owned.add(index);
		return ir.names[ir.a[index]!]!;
	}
}

function bytes(values: ViewSequence, kind: number): string {
	const width = elementBytes(kind);
	const output = new Uint8Array(values.length * width);
	const view = new DataView(output.buffer);
	const clamped = new Uint8ClampedArray(1);
	for (let index = 0; index < values.length; index++) {
		const value = Number(values[index]);
		const offset = index * width;
		if (kind === TypedArrayKind.clamped) {
			clamped[0] = value;
			output[offset] = clamped[0]!;
		} else if (width === 1) {
			output[offset] = value;
		} else if (width === 2) {
			view.setUint16(offset, value, true);
		} else {
			view.setUint32(offset, value, true);
		}
	}
	// The existing string literal pool transports one code unit for each byte.
	return Buffer.from(output.buffer).toString("latin1");
}

interface Preparation {
	readonly root: number;
	readonly first: number;
	readonly kind: number;
	readonly data: string;
	readonly loopExit?: number;
}

function firstPrivate(
	ir: FamilyIr,
	root: number,
	owned: ReadonlySet<number>,
	uses: UseIndex,
): number | undefined {
	let first = root;
	for (const at of owned) first = Math.min(first, at);
	for (let at = first; at < root; at++) {
		const op = ir.op[at]!;
		if (!owned.has(at) && !isConstant(op) && op !== Op.String) return undefined;
		for (let use = uses.userStart[at]!; use < uses.userStart[at + 1]!; use++) {
			const user = uses.users[use]!;
			if (user < first || user > root) return undefined;
		}
	}
	return first;
}

function plan(
	ir: FamilyIr,
	root: number,
	uses: UseIndex,
	projection: Projection,
): Preparation | undefined {
	const first = ir.b[root]!;
	const count = ir.c[root]!;
	const constructor =
		ir.op[root] === Op.Runtime && ir.a[root] === CONSTRUCT && count === 3;
	const from = method(ir, root, "from") && count >= 2 && count <= 3;
	if (!constructor && !from) return undefined;
	const name = projection.global(ir.operands[first]!);
	const kind = name === undefined ? -1 : preparedViewKind(name);
	if (kind < 0) return undefined;
	if (from) projection.owned.add(ir.a[root]!);
	let result = constructor
		? projection.sequence(ir.operands[first + 2]!, 0)
		: projection.iterable(ir.operands[first + 1]!, 0);
	if (from && count === 3 && result !== undefined)
		result = projection.map(result, ir.operands[first + 2]!, false);
	if (result === undefined || result.length < MIN_ITEMS) return undefined;
	const left = firstPrivate(ir, root, projection.owned, uses);
	return left === undefined
		? undefined
		: { root, first: left, kind, data: bytes(result, kind) };
}

function fill(
	ir: FamilyIr,
	block: number,
	root: number,
	uses: UseIndex,
	charge: (units: number) => boolean,
): Preparation | undefined {
	if (ir.op[root] !== Op.Runtime || ir.a[root] !== CONSTRUCT || ir.c[root] !== 3)
		return undefined;
	const first = ir.b[root]!;
	const ctor = ir.operands[first]!;
	if (ir.op[ctor] !== Op.Global) return undefined;
	const kind = preparedViewKind(ir.names[ir.a[ctor]!]!);
	const length = literal(ir, ir.operands[first + 2]!);
	if (
		kind < 0 ||
		typeof length !== "number" ||
		!Number.isInteger(length) ||
		length < MIN_ITEMS ||
		length > MAX_PREPARED_ITEMS
	)
		return undefined;

	const header = block + 1;
	const entering = ir.blockStart[header]! - 1;
	if (ir.op[entering] !== Op.Jump || ir.a[entering] !== header) return undefined;
	const branch = ir.blockStart[header + 1]! - 1;
	if (ir.op[branch] !== Op.Branch) return undefined;
	const exit = ir.c[branch]!;
	if (exit <= header + 1 || exit > header + 8 || ir.op[ir.blockStart[exit]!] === Op.Phi)
		return undefined;
	if (!charge(ir.blocks + ir.blockStart[exit]! - root)) return undefined;
	for (let other = 0; other < ir.blocks; other++) {
		if (other >= block && other < exit) continue;
		const last = ir.blockStart[other + 1]! - 1;
		const op = ir.op[last]!;
		if (op === Op.Jump) {
			if (ir.a[last]! >= header && ir.a[last]! < exit) return undefined;
		} else if (op === Op.Branch || op === Op.Check) {
			if (
				(ir.b[last]! >= header && ir.b[last]! < exit) ||
				(ir.c[last]! >= header && ir.c[last]! < exit)
			)
				return undefined;
		}
	}
	// The stores can be replaced only while the allocated view is the sole
	// result from the evaluated region.
	const end = ir.blockStart[exit]!;
	for (let index = root + 1; index < end; index++) {
		for (let use = uses.userStart[index]!; use < uses.userStart[index + 1]!; use++)
			if (uses.users[use]! >= end) return undefined;
	}
	const values = evaluateFill(ir, root, block, exit, length, charge);
	return values === undefined
		? undefined
		: { root, first: root, kind, data: bytes(values, kind), loopExit: exit };
}

function install(
	graph: Graph,
	block: number,
	{ root, first, kind, data, loopExit }: Preparation,
): void {
	const body = graph.blocks[block]!;
	const start = body.indexOf(first);
	const at = body.indexOf(root);
	const position = graph.position[root]!;
	const add = (op: number, a: number, b = 0, c = 0) => {
		graph.a.push(a);
		graph.b.push(b);
		graph.c.push(c);
		graph.position.push(position);
		return graph.op.push(op) - 1;
	};
	const number = add(Op.Number, graph.constants.push(kind) - 1);
	const text = add(Op.String, graph.names.push(data) - 1);
	const args = graph.operands.push(number, text) - 2;
	if (graph.fixedBuiltins) {
		graph.op[root] = Op.Runtime;
		graph.a[root] = DATA;
		graph.b[root] = args;
		graph.c[root] = 2;
		if (loopExit === undefined) body.splice(start, at - start, number, text);
		else
			body.splice(start, body.length - start, number, text, root, add(Op.Jump, loopExit));
		return;
	}

	// Start before the first lookup so that the original order of observable effects
	// is preserved if any of the builtins have changed.
	const hit = graph.blocks.length;
	const miss = hit + 1;
	const join = miss + 1;
	const slow = add(graph.op[root]!, graph.a[root]!, graph.b[root], graph.c[root]);
	const fast = add(Op.Runtime, DATA, args, 2);
	const guard = add(Op.Runtime, SAFE);
	graph.op[root] = Op.Phi;
	graph.a[root] = 0;
	graph.b[root] = 0;
	graph.c[root] = 0;
	const fastJump = add(Op.Jump, join);
	const slowJump = add(Op.Jump, join);
	graph.blocks[block] = [
		...body.slice(0, start),
		guard,
		add(Op.Branch, guard, hit, miss),
	];
	graph.blocks.push(
		[number, text, fast, fastJump],
		[...body.slice(start, at), slow, slowJump],
		body.slice(at),
	);
	graph.edges.push(
		[],
		[],
		[
			{ from: hit, slot: 0 },
			{ from: miss, slot: 0 },
		],
	);
	graph.phiInputs.set(root, [fast, slow]);
}

export function prepareTypedViews(
	ir: FamilyIr,
	callbacks: ReadonlyArray<readonly [string, CopyableBody]>,
): FamilyIr {
	const byName = new Map(callbacks);
	const prepareFills = ir.fixedBuiltins && hasLoop(ir);
	const decoded = new Map<string, Callback>();
	const analysis = FamilyAnalysis.begin(ir, "optimize");
	let work = MAX_STEPS;
	const charge = (units: number) => (work -= units) >= 0;
	const changed: Array<number> = [];
	let graph: Graph | undefined;
	for (let block = 0; block < ir.blocks && work > 0; block++) {
		const start = ir.blockStart[block]!;
		const end = ir.blockStart[block + 1]!;
		if (ir.op[end - 1] === Op.Check) continue;
		for (let root = start; root < end && work > 0; root++) {
			const op = ir.op[root]!;
			if ((op !== Op.Runtime || ir.a[root] !== CONSTRUCT) && !method(ir, root, "from"))
				continue;
			const candidate = plan(
				ir,
				root,
				analysis.uses,
				new Projection(ir, start, byName, decoded, charge),
			);
			const selected =
				candidate ??
				(prepareFills ? fill(ir, block, root, analysis.uses, charge) : undefined);
			if (selected === undefined) continue;
			graph ??= toGraph(ir);
			install(graph, block, selected);
			changed.push(root);
			if (selected.loopExit !== undefined) block = selected.loopExit - 1;
			break;
		}
	}
	if (graph === undefined) {
		analysis.handOver();
		return ir;
	}
	const prepared = analysis.layOut(graph, undefined, changed);
	analysis.replace(prepared).handOver();
	return prepared;
}

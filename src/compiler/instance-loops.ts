import { FamilyAnalysis } from "./analysis.ts";
import { dominates } from "./dominators.ts";
import { GraphWriter } from "./graph-writer.ts";
import {
	CalleeTest,
	FamilyFlag,
	FieldAccess,
	forEachValueOperand,
	hasFamilyFlag,
	hasLoop,
	isConstant,
	lacksFamilyFlag,
	Op,
	successors,
	toGraph,
} from "./ir.ts";
import type { FamilyIr, Graph } from "./ir.ts";
import { LIMITS } from "./limits.ts";
import type { LimitsProfile } from "./limits.ts";
import { readReaching } from "./reaching-values.ts";
import { runtime } from "./runtime-operations.ts";
import { definesConstantName } from "./sites.ts";

const NEW_RECEIVER = runtime("newReceiver");
const KEEP_SLOTS = runtime("keepSlots");
const REQUIRE_DESTRUCTURABLE = runtime("requireDestructurable");

/** Fields that the copy of a loop keeps, each of which may take a register. */
const MAX_FIELDS = 8;
/** Places where a copy gives the object its fields back and leaves for the loop as it was. */
const MAX_EXITS = 24;
/** What each of those takes besides a store per field. */
const EXIT_OPERATIONS = 4;
/** Accesses that make a copy worth its code. */
const LEAST_ACCESSES = 3;

/** An object that a constructor in the family makes, as it is when the loop starts. */
interface Instance {
	/** The value that the loop has it by: the object itself, or a phi of it. */
	readonly object: number;
	/** The object as its constructor has it. */
	readonly made: number;
	/** The jump that hands it to the phi, or -1. */
	readonly jump: number;
	/** The value that each field has by its name. */
	readonly fields: ReadonlyMap<string, number>;
	/** The assignments that gave it a field. */
	readonly adds: ReadonlyArray<number>;
}

/** What the copy of a loop does with the operations that use the object. */
interface Plan extends Instance {
	readonly header: number;
	/** The jump that enters the loop. */
	readonly entering: number;
	/** The blocks of the loop that the copy has, in order. */
	readonly blocks: ReadonlyArray<number>;
	/** The fields that the loop stores to, with the blocks that do. */
	readonly stored: ReadonlyMap<string, ReadonlySet<number>>;
	/** Per read of a method: the test of the copied body behind it. */
	readonly methods: ReadonlyMap<number, number>;
	/** The tests that hold in the copy, since the read of the method asked already. */
	readonly known: ReadonlySet<number>;
	/** The operations that need the object itself. */
	readonly leaves: ReadonlySet<number>;
}

/**
 * Gives a loop that works on an object from before it a copy that has the fields of that object
 * as values. It's for what a program makes to keep a position and what it read or wrote so far,
 * whose methods run in the loop.
 *
 * That takes an object that nothing else has, since anything else that runs may look at it
 * otherwise. Its constructor runs in the family, so only a setter that an assignment ran into
 * can have got it. Each assignment that adds a field therefore asks its site first, and only an
 * object whose assignments all did no more than that gets to the copy. Nothing that the loop
 * calls can see the object. The copy leaves before anything that hands it on, and before a
 * method that isn't the one whose body was copied: it gives the object its fields, and goes on
 * at the same place of the loop as it was. It does the same where the loop ends.
 */
export function keepFieldsInLoops(
	ir: FamilyIr,
	{ keepingFields }: LimitsProfile = LIMITS.standard,
): FamilyIr {
	if (
		!hasLoop(ir) ||
		lacksFamilyFlag(ir, FamilyFlag.receivers) ||
		hasFamilyFlag(ir, FamilyFlag.await)
	)
		return ir;
	const analysis = FamilyAnalysis.begin(ir, "optimize");
	const plan = analysis.hasHandlers ? undefined : choose(analysis, keepingFields);
	if (plan === undefined) {
		analysis.handOver();
		return ir;
	}
	const graph = toGraph(ir);
	const copy = new LoopCopy(analysis, graph, plan);
	copy.make();
	const find = readReaching(graph, copy.definitions, (message) => {
		throw new Error(`${ir.name}: ${message}`);
	});
	const copied = analysis.layOut(graph, find);
	analysis.replace(copied).handOver();
	return copied;
}

/** The first object that a loop can have as values, with what its copy does. */
function choose(analysis: FamilyAnalysis, longest: number): Plan | undefined {
	const { ir, loops } = analysis;
	if (loops === undefined) return undefined;
	for (let index = 0; index < ir.length; index++) {
		if (ir.op[index] !== Op.Runtime || ir.a[index] !== NEW_RECEIVER) continue;
		const plan = planLoop(analysis, index, longest);
		if (plan !== undefined) return plan;
	}
	return undefined;
}

const isAssignment = (op: number | undefined): boolean =>
	op === Op.SetNamed || op === Op.SetNamedSloppy;

/** What a store gives a field of `object`, or undefined for anything else. */
function storeInto(
	ir: FamilyIr,
	index: number,
	object: number,
): readonly [name: string, value: number] | undefined {
	if (isAssignment(ir.op[index]))
		return ir.a[index] === object && ir.c[index] !== object
			? [ir.names[ir.b[index]!]!, ir.c[index]!]
			: undefined;
	if (ir.op[index] !== Op.Runtime || !definesConstantName(ir, index)) return undefined;
	const [target, name, value] = ir.operands.subarray(ir.b[index]);
	return target === object && value !== object
		? [ir.names[ir.a[name!]!]!, value!]
		: undefined;
}

/** Whether an operation asks nothing of an object but that it is one. */
const isAnswered = (ir: FamilyIr, index: number): boolean =>
	ir.op[index] === Op.Runtime && ir.a[index] === REQUIRE_DESTRUCTURABLE;

/** What a copy of the first loop that uses the object from `made` does, if one gains. */
function planLoop(
	analysis: FamilyAnalysis,
	made: number,
	longest: number,
): Plan | undefined {
	const { ir, blockOf } = analysis;
	const { userStart, users } = analysis.uses;
	const { takerStart, takers, takerJumps } = analysis.takers;
	const taken = takerStart[made]!;
	const handed = takerStart[made + 1]! - taken;
	if (handed > 1) return undefined;
	// Where the `new` may also have run outside the family, a phi has either object.
	const jump = handed === 1 ? takerJumps[taken]! : -1;
	if (handed === 1 && jump < 0) return undefined;
	const object = handed === 1 ? takers[taken]! : made;

	const { innermost, parent } = analysis.loops!;
	const around = innermost[blockOf[object]!]!;
	/** The outermost loop around a block that the object doesn't come from, or -1. */
	const loopOf = (block: number): number => {
		let found = -1;
		for (let loop = innermost[block]!; loop !== 0 && loop !== around;) {
			found = loop - 1;
			loop = parent[found]!;
		}
		return found;
	};
	let header = -1;
	for (let at = userStart[object]!; at < userStart[object + 1]! && header < 0; at++)
		header = loopOf(blockOf[users[at]!]!);
	if (header < 0) return undefined;
	const { predecessorStart, predecessors } = analysis.predecessors;
	let entering = -1;
	for (let at = predecessorStart[header]!; at < predecessorStart[header + 1]!; at++) {
		const from = predecessors[at]!;
		if (loopOf(from) === header) continue;
		if (entering >= 0) return undefined;
		entering = ir.blockStart[from + 1]! - 1;
	}
	if (entering < 0 || ir.op[entering] !== Op.Jump) return undefined;
	const instance = instanceAt(analysis, { made, object, jump }, entering);
	return instance && follow(analysis, instance, header, entering, loopOf, longest);
}

/** What an object has where the loop is entered, if nothing before it can have kept it. */
function instanceAt(
	analysis: FamilyAnalysis,
	{ made, object, jump }: Pick<Instance, "made" | "object" | "jump">,
	entering: number,
): Instance | undefined {
	const { ir, blockOf, dominators } = analysis;
	const { userStart, users } = analysis.uses;
	const before = blocksBetween(analysis, blockOf[made]!, blockOf[entering]!);
	const last = blockOf[jump < 0 ? entering : jump]!;
	const fields = new Map<string, number>();
	const adds: Array<number> = [];
	const isHarmless = (value: number): boolean => {
		for (let at = userStart[value]!; at < userStart[value + 1]!; at++) {
			const user = users[at]!;
			if (before[blockOf[user]!] === 0 || user === jump) continue;
			if (ir.op[user] === Op.Runtime && ir.a[user] === KEEP_SLOTS) continue;
			if (ir.op[user] === Op.GetNamed && fields.has(ir.names[ir.b[user]!]!)) continue;
			const store = value === made ? storeInto(ir, user, made) : undefined;
			if (store === undefined || !dominates(dominators, blockOf[user]!, last))
				return false;
			const [name, stored] = store;
			if (!fields.has(name) && isAssignment(ir.op[user])) adds.push(user);
			fields.set(name, stored);
		}
		return true;
	};
	if (!isHarmless(made) || (object !== made && !isHarmless(object))) return undefined;
	if (fields.size === 0 || fields.size > MAX_FIELDS) return undefined;
	return { made, object, jump, fields, adds };
}

/** Marks the blocks on the ways from `from` to `to`, which it dominates. */
function blocksBetween(analysis: FamilyAnalysis, from: number, to: number): Uint8Array {
	const { predecessorStart, predecessors } = analysis.predecessors;
	const between = new Uint8Array(analysis.ir.blocks);
	between[to] = 1;
	const reached = [to];
	for (const block of reached) {
		if (block === from) continue;
		for (let at = predecessorStart[block]!; at < predecessorStart[block + 1]!; at++) {
			const next = predecessors[at]!;
			if (between[next] === 0) reached.push(next);
			between[next] = 1;
		}
	}
	return between;
}

/** Walks the ways that a copy of the loop keeps, and finds what each use of the object becomes. */
function follow(
	analysis: FamilyAnalysis,
	instance: Instance,
	header: number,
	entering: number,
	loopOf: (block: number) => number,
	longest: number,
): Plan | undefined {
	const { ir, blockOf, dominators } = analysis;
	const { object, fields } = instance;
	const { userStart, users } = analysis.uses;
	const methods = new Map<number, number>();
	const known = new Set<number>();
	const leaves = new Set<number>();
	const stored = new Map<string, Set<number>>();
	const blocks: Array<number> = [];
	const isReached = new Uint8Array(ir.blocks);
	isReached[header] = 1;
	let accesses = 0;
	let operations = 0;
	/** Whether a copy has something for an operation that uses the object. */
	const replaces = (index: number): boolean => {
		const store = storeInto(ir, index, object);
		if (store !== undefined) {
			const [name] = store;
			if (!fields.has(name) || !isAssignment(ir.op[index])) return false;
			const others = stored.get(name);
			if (others === undefined) stored.set(name, new Set([blockOf[index]!]));
			else others.add(blockOf[index]!);
			accesses++;
			return true;
		}
		if (isAnswered(ir, index)) return true;
		if (ir.op[index] !== Op.GetNamed) return false;
		if (fields.has(ir.names[ir.b[index]!]!)) {
			accesses++;
			return true;
		}
		let first = -1;
		for (let at = userStart[index]!; at < userStart[index + 1]!; at++) {
			const test = users[at]!;
			if (ir.op[test] !== Op.IsCallee) continue;
			if (first < 0) methods.set(index, (first = test));
			if (ir.a[test] === ir.a[first]) known.add(test);
		}
		return first >= 0;
	};
	for (let block = header; block < ir.blocks; block++) {
		if (isReached[block] === 0 || loopOf(block) !== header) continue;
		blocks.push(block);
		const last = ir.blockStart[block + 1]! - 1;
		let index = ir.blockStart[block]!;
		for (; index <= last; index++) {
			operations++;
			let isUsed = false;
			forEachValueOperand(ir, index, (value) => (isUsed ||= value === object));
			if (isUsed && !replaces(index)) break;
		}
		if (index <= last) {
			leaves.add(index);
			continue;
		}
		const ways =
			ir.op[last] === Op.Branch && known.has(ir.a[last]!)
				? [ir.b[last]!]
				: successors(ir, block);
		for (const way of ways) isReached[way] = 1;
	}
	const exits = methods.size + leaves.size;
	if (accesses < LEAST_ACCESSES || exits > MAX_EXITS) return undefined;
	if (operations + exits * (EXIT_OPERATIONS + stored.size) > longest) return undefined;
	// A copy that no turn gets through does nothing but leave.
	const { predecessorStart, predecessors } = analysis.predecessors;
	for (let at = predecessorStart[header]!; at < predecessorStart[header + 1]!; at++) {
		const from = predecessors[at]!;
		if (loopOf(from) !== header) continue;
		if (isReached[from] === 0) return undefined;
		for (const leave of leaves)
			if (dominates(dominators, blockOf[leave]!, from)) return undefined;
	}
	return { ...instance, header, entering, blocks, stored, methods, known, leaves };
}

/**
 * Marks the blocks from where something gets to a use of the object, without a turn of a loop
 * that makes another.
 */
function blocksBeforeUse(analysis: FamilyAnalysis, { object }: Plan): Uint8Array {
	const { blockOf } = analysis;
	const { userStart, users } = analysis.uses;
	const { predecessorStart, predecessors } = analysis.predecessors;
	const marked = new Uint8Array(analysis.ir.blocks);
	const reached: Array<number> = [];
	const reach = (block: number) => {
		if (marked[block] === 0) reached.push(block);
		marked[block] = 1;
	};
	for (let at = userStart[object]!; at < userStart[object + 1]!; at++)
		reach(blockOf[users[at]!]!);
	for (const block of reached) {
		if (block === blockOf[object]) continue;
		for (let at = predecessorStart[block]!; at < predecessorStart[block + 1]!; at++)
			reach(predecessors[at]!);
	}
	return marked;
}

/**
 * The values of the fields at a place in the copy, and by the first read of each method what is
 * held of that one.
 */
type Fields = Map<string | number, number>;

interface Edge {
	readonly from: number;
	readonly slot: number;
	readonly fields: Fields;
}

/** Writes the copy of a loop into the graph of its family. */
class LoopCopy extends GraphWriter {
	readonly #ir: FamilyIr;
	readonly #plan: Plan;
	readonly #blockOf: Int32Array;
	readonly #uses: FamilyAnalysis["uses"];
	readonly #beforeUse: Uint8Array;
	/** Per block: 1 when the copy has it. */
	readonly #isCopied: Uint8Array;
	/** Per value of the loop: the one that the copy has for it, or -1. */
	readonly #copyOf: Int32Array;
	/** Per block of the loop: the first of its blocks in the copy. */
	readonly #blocks = new Map<number, number>();
	/** Per first block of the copy: what enters it. */
	readonly #edges = new Map<number, Array<Edge>>();
	/** Per operation that the copy leaves before: the block that starts with it in the loop. */
	readonly #tails = new Map<number, number>();
	/** The phis of fields, each with the block of the copy that it is in. */
	readonly #phis: Array<readonly [phi: number, name: string | number, block: number]> =
		[];
	/** Per read of a method: the first one that asks for the same function by the same name. */
	readonly #firstRead = new Map<number, number>();
	/** What changes in the loop, with the blocks that do. */
	readonly #changing: Map<string | number, Set<number>>;
	/**
	 * Per value of the loop: the block of the copy that ends with the copy's value in its
	 * place. Whatever runs after the copy reads that one.
	 */
	readonly definitions = new Map<number, Map<number, number>>();

	constructor(analysis: FamilyAnalysis, graph: Graph, plan: Plan) {
		super(graph);
		this.#ir = analysis.ir;
		this.#plan = plan;
		this.#blockOf = analysis.blockOf;
		this.#uses = analysis.uses;
		this.#beforeUse = blocksBeforeUse(analysis, plan);
		this.#isCopied = new Uint8Array(this.#ir.blocks);
		for (const block of plan.blocks) this.#isCopied[block] = 1;
		this.#copyOf = new Int32Array(this.#ir.length).fill(-1);
		this.#changing = new Map(
			Array.from(plan.stored, ([name, blocks]) => [name, new Set(blocks)]),
		);
		const first = new Map<string, number>();
		for (const [read, test] of plan.methods) {
			const method = JSON.stringify([
				this.#ir.b[read],
				this.#ir.callees[this.#ir.a[test]!],
			]);
			const key = first.get(method) ?? read;
			first.set(method, key);
			this.#firstRead.set(read, key);
			const blocks = this.#changing.get(key) ?? new Set();
			this.#changing.set(key, blocks.add(this.#blockOf[read]!));
		}
	}

	make(): void {
		this.#enter();
		for (const block of this.#plan.blocks) this.#copy(block);
		for (const [phi, name, block] of this.#phis) {
			const edges = this.#edges.get(block)!;
			this.graph.phiInputs.set(
				phi,
				edges.map(({ fields }) => fields.get(name)!),
			);
			this.graph.edges[block] = edges.map(({ from, slot }) => ({ from, slot }));
		}
		this.#splitLoop();
		this.#dropUnread();
	}

	/** The values that a jump of the family passes. */
	#passed(jump: number): ReadonlyArray<number> {
		const { operands, b, c } = this.#ir;
		return [...operands.subarray(b[jump], b[jump]! + c[jump]!)];
	}

	/** Goes on in a new block where all of `tests` hold, and in `otherwise` where one doesn't. */
	#require(
		tests: ReadonlyArray<number>,
		block: number,
		otherwise: number,
		position: number,
	): number {
		for (const test of tests) {
			const next = this.newBlock();
			this.graph.blocks[block]!.push(
				this.operation(Op.Branch, position, test, next, otherwise),
			);
			block = next;
		}
		return block;
	}

	/** Has the jump into the loop go to the copy when the object is still the family's own. */
	#enter(): void {
		const ir = this.#ir;
		const { blocks } = this.graph;
		const { made, jump, fields, adds, entering, header } = this.#plan;
		const tests = adds.map((store) => {
			const [name, position] = [ir.b[store]!, ir.position[store]!];
			const turn = this.operation(Op.SiteTurn, position, made, name, FieldAccess.stores);
			const test = this.operation(Op.SiteKept, position, made, name, turn);
			const body = blocks[this.#blockOf[store]!]!;
			body.splice(body.indexOf(store), 1, turn, store, test);
			return test;
		});
		const joined = jump < 0 ? undefined : this.#joinFields(tests);
		const entry = this.#blockOf[entering]!;
		const position = ir.position[entering]!;
		blocks[entry]!.pop();
		const ordinary = this.newBlock();
		blocks[ordinary]!.push(entering);
		const from = this.#require(
			joined === undefined ? tests : [joined.isOwn],
			entry,
			ordinary,
			position,
		);
		const copied = this.#copiedBlock(header);
		const values: Fields = new Map(joined?.fields ?? fields);
		for (const method of new Set(this.#firstRead.values())) {
			const none = this.operation(Op.Undefined, position);
			const held = this.operation(Op.MethodHeld, position, none);
			blocks[from]!.push(none, held);
			values.set(method, held);
		}
		blocks[from]!.push(this.jump(copied, position, this.#passed(entering)));
		this.#edges.set(copied, [{ from, slot: 0, fields: values }]);
	}

	/**
	 * Gives the block where the object becomes a phi more of them: one per field, and whether
	 * the object is the family's own. The fields of any other object are never asked for, so
	 * they get values that leave the kinds of the phis as narrow as they can be.
	 */
	#joinFields(tests: ReadonlyArray<number>): { fields: Fields; isOwn: number } {
		const ir = this.#ir;
		const { blocks, op } = this.graph;
		const { object, jump, fields } = this.#plan;
		const join = this.#blockOf[object]!;
		const at = ir.position[object]!;
		const phis = Array.from(fields, () => this.operation(Op.Phi, at));
		const isOwn = this.operation(Op.Phi, at);
		const first = blocks[join]!.findIndex((index) => op[index] !== Op.Phi);
		blocks[join]!.splice(first, 0, ...phis, isOwn);
		for (let block = 0; block < ir.blocks; block++) {
			const last = ir.blockStart[block + 1]! - 1;
			if (ir.op[last] !== Op.Jump || ir.a[last] !== join) continue;
			const position = ir.position[last]!;
			const passed = this.#passed(last);
			blocks[block]!.pop();
			const leave = (from: number, values: ReadonlyArray<number>, answer: number) => {
				const own = this.operation(Op.Boolean, position, answer);
				blocks[from]!.push(own, this.jump(join, position, [...passed, ...values, own]));
			};
			if (last === jump) {
				const values = [...fields.values()];
				const refused = this.newBlock();
				leave(this.#require(tests, block, refused, position), values, 1);
				leave(refused, values, 0);
				continue;
			}
			const values = Array.from(fields.values(), (value) => {
				const isText = ir.op[value] === Op.String;
				return isText || isConstant(ir.op[value]!)
					? this.operation(ir.op[value]!, position, ir.a[value], ir.b[value], ir.c[value])
					: this.operation(Op.Undefined, position);
			});
			blocks[block]!.push(...values);
			leave(block, values, 0);
		}
		return {
			fields: new Map([...fields.keys()].map((name, n) => [name, phis[n]!])),
			isOwn,
		};
	}

	#copiedBlock(block: number): number {
		let copied = this.#blocks.get(block);
		if (copied === undefined) this.#blocks.set(block, (copied = this.newBlock()));
		return copied;
	}

	/** The block of the loop as it was that starts with `index`, where the copy leaves for it. */
	#tailOf(index: number): number {
		let tail = this.#tails.get(index);
		if (tail === undefined) this.#tails.set(index, (tail = this.newBlock()));
		return tail;
	}

	/** Cuts the blocks of the loop as it was where the copy comes back to it. */
	#splitLoop(): void {
		const { blocks } = this.graph;
		for (const [index, tail] of [...this.#tails].sort(([one], [other]) => other - one)) {
			const body = blocks[this.#blockOf[index]!]!;
			blocks[tail]!.push(...body.splice(body.indexOf(index)));
			body.push(this.jump(tail, this.#ir.position[index]!, []));
		}
	}

	/** Forgets the values that only their own block reads, if the copy doesn't come back to it. */
	#dropUnread(): void {
		const { userStart, users } = this.#uses;
		const isCut = new Uint8Array(this.#ir.blocks);
		for (const index of this.#tails.keys()) isCut[this.#blockOf[index]!] = 1;
		for (const value of this.definitions.keys()) {
			const block = this.#blockOf[value]!;
			let isRead = isCut[block] === 1;
			for (let at = userStart[value]!; at < userStart[value + 1]! && !isRead; at++)
				isRead = this.#blockOf[users[at]!] !== block;
			if (!isRead) this.definitions.delete(value);
		}
	}

	/** Gives the object the fields that the loop stores to, at the end of a block. */
	#store(block: number, fields: Fields, position: number): void {
		const { blocks, names } = this.graph;
		const { object, stored } = this.#plan;
		for (const text of stored.keys()) {
			const [name, value] = [names.indexOf(text), fields.get(text)!];
			blocks[block]!.push(this.operation(Op.SetNamed, position, object, name, value));
		}
	}

	/** A block that leaves the copy for `target`, where something may look at the object. */
	#leave(fields: Fields, target: number, isSeen: boolean, position: number): number {
		const block = this.newBlock();
		if (isSeen) this.#store(block, fields, position);
		this.graph.blocks[block]!.push(this.jump(target, position, []));
		return block;
	}

	/** What the fields have at the start of a block, whose ways in are known but for turns. */
	#fieldsAt(block: number): Fields {
		const ir = this.#ir;
		const copied = this.#copiedBlock(block);
		const edges = this.#edges.get(copied)!;
		const fields = new Map(edges[0]!.fields);
		const turns = this.#plan.blocks.findLast(
			(from) => from >= block && successors(ir, from).includes(block),
		);
		for (const [name, stores] of this.#changing) {
			const isSame = edges.every((edge) => edge.fields.get(name) === fields.get(name));
			const changes =
				turns !== undefined && [...stores].some((at) => block <= at && at <= turns);
			if (isSame && !changes) continue;
			const phi = this.operation(Op.Phi, ir.position[ir.blockStart[block]!]!);
			this.#phis.push([phi, name, copied]);
			this.graph.blocks[copied]!.push(phi);
			fields.set(name, phi);
		}
		return fields;
	}

	/**
	 * Has the copy find the method that the object inherits, at the end of block `at`. That can
	 * change whenever the loop runs other code, so after that the site of the read says it. A site
	 * that doesn't know yet learns it from the read itself, for which the object gets its fields
	 * back: a getter may run. The copy goes on when none did, and leaves with what the read gave
	 * when one may have or when it is another function. Returns the block that goes on.
	 */
	#askMethod(index: number, test: number, at: number, fields: Fields): number {
		const ir = this.#ir;
		const { blocks, edges, phiInputs } = this.graph;
		const { object } = this.#plan;
		const position = ir.position[index]!;
		const [name, callee] = [ir.b[index]!, ir.a[test]!];
		const [next, asks, learns, leaves] = [
			this.newBlock(),
			this.newBlock(),
			this.newBlock(),
			this.newBlock(),
		];
		const first = this.#firstRead.get(index)!;
		const before = fields.get(first)!;
		const ways: Array<{ from: number; method: number; held: number }> = [];
		/** Goes on with a method when it's the one that was copied, and in `otherwise` if not. */
		const take = (
			from: number,
			method: number,
			test: number,
			otherwise: number,
			held = this.operation(Op.MethodHeld, position, method),
		) => {
			const isMethod = this.operation(Op.IsCallee, position, callee, method, test);
			const taken = held === before ? next : this.newBlock();
			blocks[from]!.push(
				isMethod,
				this.operation(Op.Branch, position, isMethod, taken, otherwise),
			);
			if (taken !== next) blocks[taken]!.push(held, this.jump(next, position, []));
			ways.push({ from: taken === next ? from : taken, method, held });
		};
		const was = this.operation(Op.HeldMethod, position, before);
		blocks[at]!.push(was);
		take(at, was, CalleeTest.held, asks, before);
		const found = this.operation(Op.SiteGetter, position, object, name, 1);
		blocks[asks]!.push(found);
		take(asks, found, ir.c[test]!, learns);
		this.#store(learns, fields, position);
		const turn = this.operation(Op.SiteTurn, position, object, name, FieldAccess.reads);
		const read = this.operation(Op.GetNamed, position, object, name);
		const isKept = this.operation(Op.SiteKept, position, object, name, turn);
		blocks[learns]!.push(turn, read, isKept);
		const kept = this.#require([isKept], learns, leaves, position);
		take(kept, read, ir.c[test]!, leaves);
		blocks[leaves]!.push(this.jump(this.#tailOf(index + 1), position, []));
		const method = this.operation(Op.Phi, position);
		const held = this.operation(Op.Phi, position);
		blocks[next]!.push(method, held);
		phiInputs.set(
			method,
			ways.map((way) => way.method),
		);
		phiInputs.set(
			held,
			ways.map((way) => way.held),
		);
		edges[next] = ways.map(({ from }) => ({ from, slot: 0 }));
		fields.set(first, held);
		this.#copyOf[index] = method;
		this.definitions.set(
			index,
			new Map([
				[next, method],
				[learns, read],
			]),
		);
		return next;
	}

	#copy(block: number): void {
		const ir = this.#ir;
		const graph = this.graph;
		const copyOf = this.#copyOf;
		const { object, methods, known, leaves } = this.#plan;
		let at = this.#copiedBlock(block);
		const put = (operation: number) => graph.blocks[at]!.push(operation);
		const inCopy = (value: number) => (copyOf[value]! < 0 ? value : copyOf[value]!);
		const defines = (index: number, value: number) => {
			copyOf[index] = value;
			this.definitions.set(index, new Map([[at, value]]));
		};
		let index = ir.blockStart[block]!;
		for (; ir.op[index] === Op.Phi; index++) {
			const phi = this.operation(Op.Phi, ir.position[index]!);
			put(phi);
			defines(index, phi);
		}
		const fields = this.#fieldsAt(block);
		const wayTo = (target: number, slot: number, position: number): number => {
			if (this.#isCopied[target] === 0)
				return this.#leave(fields, target, this.#beforeUse[target] === 1, position);
			const next = this.#copiedBlock(target);
			const edge = { from: at, slot, fields: new Map(fields) };
			const edges = this.#edges.get(next);
			if (edges === undefined) this.#edges.set(next, [edge]);
			else edges.push(edge);
			return next;
		};
		for (; index < ir.blockStart[block + 1]!; index++) {
			const op = ir.op[index]!;
			const position = ir.position[index]!;
			if (leaves.has(index)) {
				const out = this.#leave(fields, this.#tailOf(index), true, position);
				put(this.jump(out, position, []));
				return;
			}
			const store = storeInto(ir, index, object);
			if (store !== undefined) {
				fields.set(store[0], inCopy(store[1]));
				continue;
			}
			const test = methods.get(index);
			if (test !== undefined) {
				at = this.#askMethod(index, test, at, fields);
				continue;
			}
			if (op === Op.GetNamed && ir.a[index] === object) {
				defines(index, fields.get(ir.names[ir.b[index]!]!)!);
				continue;
			}
			const isSettled = isAnswered(ir, index) && ir.operands[ir.b[index]!] === object;
			if (isSettled || known.has(index)) {
				const answer = this.operation(
					isSettled ? Op.Undefined : Op.Boolean,
					position,
					isSettled ? 0 : 1,
				);
				put(answer);
				defines(index, answer);
				continue;
			}
			if (op === Op.Branch && known.has(ir.a[index]!)) {
				put(this.jump(wayTo(ir.b[index]!, 0, position), position, []));
				continue;
			}
			const copy = this.copy(ir, index, inCopy);
			put(copy);
			if (op === Op.Jump) graph.a[copy] = wayTo(ir.a[index]!, 0, position);
			else if (op === Op.Branch) {
				graph.b[copy] = wayTo(ir.b[index]!, 0, position);
				graph.c[copy] = wayTo(ir.c[index]!, 1, position);
			} else defines(index, copy);
		}
	}
}

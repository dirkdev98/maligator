import { FamilyAnalysis } from "./analysis.ts";
import { mayKnowMethod } from "./cells.ts";
import { effectsOf } from "./effects.ts";
import { GraphWriter } from "./graph-writer.ts";
import {
	FamilyFlag,
	hasFamilyFlag,
	hasLoop,
	isStore,
	lacksFamilyFlag,
	layoutNames,
	layoutText,
	Op,
	READ_CONTEXT,
	successors,
	toGraph,
} from "./ir.ts";
import type { FamilyIr, Graph } from "./ir.ts";
import { layoutFinder, mayHaveLayout, THIS } from "./layouts.ts";
import type { ExpectedLayout } from "./layouts.ts";
import { LIMITS } from "./limits.ts";
import type { LimitsProfile } from "./limits.ts";
import { factsOf } from "./loop-versions.ts";
import { isInLoopOf } from "./loops.ts";
import { readReaching } from "./reaching-values.ts";
import { Effect } from "./runtime-operations.ts";
import { isOnInstance } from "./sites.ts";
import { typeOf } from "./types.ts";
import { ANY, PRIMITIVE, Type, TYPEOF_ANSWERS } from "./value-types.ts";
import { canLoadCharCodeAt, placeOf } from "./views.ts";

/** Fields that the copy of a loop keeps, each of which may take a register. */
const MAX_FIELDS = 8;
/** Accesses in a turn that make a copy worth its code. */
const LEAST_ACCESSES = 3;
/** What a way out of the copy takes besides a store per field. */
const EXIT_OPERATIONS = 2;
/** What the block before the copy takes per field and per method. */
const ENTRY_OPERATIONS = 3;

const TYPEOF_NUMBER = TYPEOF_ANSWERS.findIndex(({ answer }) => answer === "number");
const TYPEOF_STRING = TYPEOF_ANSWERS.findIndex(({ answer }) => answer === "string");

/** A field of an object from before the loop. */
interface Field {
	readonly name: string;
	/** The object, or the read of another field that gives it. */
	readonly object: number;
	/** The first access to it in the loop. */
	readonly access: number;
	/** The kind that the loop most likely has it for, or `ANY`. */
	kind: number;
	/** The first store to it in the copy, or -1. */
	store: number;
	/** Whether the copy can keep it. */
	isKept: boolean;
}

interface Plan {
	readonly header: number;
	/** The blocks of the loop that the copy has, in order. */
	readonly blocks: ReadonlyArray<number>;
	readonly fields: ReadonlyArray<Field>;
	/** Per access in the loop to one of them: its place among them. */
	readonly fieldOf: ReadonlyMap<number, number>;
	/** Per read of a method whose body the loop has: the test of it. */
	readonly methods: ReadonlyMap<number, number>;
	/** The tests that hold in the copy, as the block before it asked. */
	readonly known: ReadonlySet<number>;
	/** The kinds that values have which one turn leaves for the next, where the copy counts on it. */
	readonly carried: ReadonlyMap<number, number>;
}

/**
 * Gives a loop over what an object keeps a copy that has those fields as values, such as the
 * loops of a parser that move `this.pos` on over `this.input`.
 *
 * Any code that runs may look at the object, so the copy has only the turns in which none does:
 * it leaves for the loop as it was in front of the first block that may run some, after it gave
 * the object the fields that changed. That loop comes back to the copy with its next turn.
 *
 * The block in front of the copy asks for everything that the copy counts on, and none of that
 * runs code either: that each field is plain data of an object with the expected layout, that
 * those which the loop counts with or reads units of are Numbers and strings, and that a method
 * whose body the loop has is still the one that the object inherits.
 */
export function holdFieldsInLoops(
	ir: FamilyIr,
	expected: ReadonlyArray<ExpectedLayout>,
	{ keepingFields }: LimitsProfile = LIMITS.standard,
): FamilyIr {
	if (
		expected.length === 0 ||
		!hasLoop(ir) ||
		lacksFamilyFlag(ir, FamilyFlag.namedReads) ||
		hasFamilyFlag(ir, FamilyFlag.await) ||
		ir.op[0] === Op.Resuming
	)
		return ir;
	const analysis = FamilyAnalysis.begin(ir, "optimize");
	const plans = analysis.hasHandlers ? [] : choose(analysis, expected, keepingFields);
	if (plans.length === 0) {
		analysis.handOver();
		return ir;
	}
	const graph = toGraph(ir);
	const definitions = new Map<number, Map<number, number>>();
	for (const plan of plans) new HeldLoop(analysis, graph, plan, definitions).make();
	const find = readReaching(graph, definitions, (message) => {
		throw new Error(`${ir.name}: ${message}`);
	});
	const copied = analysis.layOut(graph, find);
	analysis.replace(copied).handOver();
	return copied;
}

function choose(
	analysis: FamilyAnalysis,
	expected: ReadonlyArray<ExpectedLayout>,
	longest: number,
): ReadonlyArray<Plan> {
	const { ir, loops } = analysis;
	if (loops === undefined) return [];
	const { innermost, start, end } = loops;
	const members = new Map<number, Array<number>>();
	for (let block = 0; block < ir.blocks; block++) {
		const header = innermost[block]! - 1;
		if (header < 0 || end[header]! - start[header]! !== 1) continue;
		const blocks = members.get(header);
		if (blocks === undefined) members.set(header, [block]);
		else blocks.push(block);
	}
	const plans: Array<Plan> = [];
	let layoutOf: ReturnType<typeof layoutFinder> | undefined;
	// A constructor finds its object before that has the fields.
	const isConstructor = !expected.some(({ place }) => place === THIS);
	for (const [header, blocks] of members) {
		const gathered = gatherFields(analysis, header, blocks, isConstructor);
		if (gathered === undefined) continue;
		layoutOf ??= layoutFinder(expected);
		const plan = planLoop(analysis, header, blocks, gathered, layoutOf);
		if (plan !== undefined && sizeOf(ir, plan) <= longest) plans.push(plan);
	}
	return plans;
}

function sizeOf(ir: FamilyIr, { blocks, fields, methods }: Plan): number {
	const inCopy = new Set(blocks);
	const stored = fields.filter(({ store }) => store >= 0).length;
	let size = (fields.length + methods.size) * ENTRY_OPERATIONS;
	for (const block of blocks) {
		size += ir.blockStart[block + 1]! - ir.blockStart[block]!;
		for (const next of successors(ir, block))
			if (!inCopy.has(next)) size += EXIT_OPERATIONS + stored;
	}
	return size;
}

interface Gathered {
	readonly fields: ReadonlyArray<Field>;
	readonly fieldOf: Map<number, number>;
}

/** The fields that a loop accesses of objects that stay the same for all of it. */
function gatherFields(
	{ ir, blockOf, loops }: FamilyAnalysis,
	header: number,
	blocks: ReadonlyArray<number>,
	isConstructor: boolean,
): Gathered | undefined {
	const fields: Array<Field> = [];
	const fieldOf = new Map<number, number>();
	const places = new Map<string, number>();
	const keyOf = (object: number): string | undefined => {
		const op = ir.op[object];
		if (op === Op.This) return THIS;
		if (op === Op.CaptureRead) return `c${ir.a[object]!}`;
		const field = fieldOf.get(object);
		if (field !== undefined) return `f${field}`;
		return isInLoopOf(loops, blockOf[object]!, header) ? undefined : `v${object}`;
	};
	for (const block of blocks)
		for (let at = ir.blockStart[block]!; at < ir.blockStart[block + 1]!; at++) {
			const op = ir.op[at]!;
			const isRead = op === Op.GetNamed && ir.c[at] === 0;
			if (!isRead && !isStore(op)) continue;
			const name = ir.names[ir.b[at]!]!;
			const object = ir.a[at]!;
			if (isRead && mayKnowMethod(ir, at)) continue;
			if (!mayHaveLayout(ir, object)) continue;
			if (isConstructor && isOnInstance(ir, object)) continue;
			const key = keyOf(object);
			if (key === undefined) continue;
			const place = `${key}.${name}`;
			let field = places.get(place);
			if (field === undefined) {
				places.set(place, (field = fields.length));
				fields.push({ name, object, access: at, kind: ANY, store: -1, isKept: true });
			}
			fieldOf.set(at, field);
		}
	return fieldOf.size < LEAST_ACCESSES ? undefined : { fields, fieldOf };
}

/** What a copy of a loop keeps and does, if there is a turn that it gets through and gains by. */
function planLoop(
	analysis: FamilyAnalysis,
	header: number,
	all: ReadonlyArray<number>,
	{ fields, fieldOf }: Gathered,
	layoutOf: ReturnType<typeof layoutFinder>,
): Plan | undefined {
	const { ir, blockOf } = analysis;
	const { userStart, users } = analysis.uses;
	const { predecessorStart, predecessors } = analysis.predecessors;
	for (let at = predecessorStart[header]!; at < predecessorStart[header + 1]!; at++)
		if (ir.op[ir.blockStart[predecessors[at]! + 1]! - 1] !== Op.Jump) return undefined;
	expectLayouts(ir, fields, fieldOf, layoutOf);
	// What one field is added to may be another one.
	const isNumber = (value: number) =>
		fields[fieldOf.get(value) ?? -1]?.kind === Type.number;
	for (let found = true; found;) {
		found = false;
		for (const [access, at] of fieldOf) {
			const field = fields[at]!;
			if (field.kind !== ANY || ir.op[access] !== Op.GetNamed) continue;
			field.kind = kindByUse(analysis, access, isNumber);
			found ||= field.kind !== ANY;
		}
	}

	const methods = new Map<number, number>();
	const known = new Set<number>();
	for (const block of all)
		for (let read = ir.blockStart[block]!; read < ir.blockStart[block + 1]!; read++) {
			const field = fieldOf.get(read);
			if (field === undefined || fields[field]!.isKept || ir.op[read] !== Op.GetNamed)
				continue;
			const { object } = fields[field]!;
			const holder = fieldOf.get(object);
			if (holder !== undefined && !fields[holder]!.isKept) continue;
			let first = -1;
			for (let at = userStart[read]!; at < userStart[read + 1]!; at++) {
				const test = users[at]!;
				if (ir.op[test] !== Op.IsCallee) continue;
				if (first < 0) methods.set(read, (first = test));
				if (ir.a[test] === ir.a[first] && ir.c[test] === ir.c[first]) known.add(test);
			}
		}

	const carried = guessCarried(analysis, header);
	const plan = { fields, fieldOf, methods, known, carried };
	let blocks: ReadonlyArray<number> = [];
	for (let changed = true; changed;) {
		changed = false;
		const turn = quietTurn(analysis, header, all, plan);
		if (turn === undefined) return undefined;
		const { types } = turn;
		blocks = turn.blocks;
		const isOther = (value: number, kind: number) => (types[value]! & ~kind) !== 0;
		for (const [phi, kind] of carried)
			analysis.visitPhi(phi, (input, jump) => {
				if (!blocks.includes(blockOf[jump]!) || !isOther(input, kind)) return true;
				carried.delete(phi);
				changed = true;
				return false;
			});
		for (const field of fields) field.store = -1;
		for (const block of blocks)
			for (let at = ir.blockStart[block]!; at < ir.blockStart[block + 1]!; at++) {
				if (!isStore(ir.op[at]!)) continue;
				const field = fields[fieldOf.get(at)!]!;
				if (field.store < 0) field.store = at;
				if (!isOther(ir.c[at]!, field.kind)) continue;
				field.kind = ANY;
				changed = true;
			}
		for (const field of fields) {
			if (!field.isKept || field.store < 0) continue;
			for (const other of fields) {
				// Two objects can be the same one, and a field that changes gives another.
				const isAlike = other.isKept && other !== field && other.name === field.name;
				const isInside =
					other.isKept && fields[fieldOf.get(other.object) ?? -1] === field;
				if (!isAlike && !isInside) continue;
				other.isKept = false;
				changed = true;
			}
		}
		// Whatever is in one that the copy can't keep goes with it.
		for (const field of fields) {
			const holder = fieldOf.get(field.object);
			if (!field.isKept || holder === undefined || fields[holder]!.isKept) continue;
			field.isKept = false;
			changed = true;
		}
	}
	return settle(ir, { header, blocks, ...plan });
}

/** Leaves the fields and the methods that the copy has something to do with. */
function settle(ir: FamilyIr, plan: Plan): Plan | undefined {
	const { blocks, fields, fieldOf, methods } = plan;
	const isUsed = new Uint8Array(fields.length);
	const read = new Map<number, number>();
	const use = (object: number): void => {
		for (
			let at = fieldOf.get(object);
			at !== undefined;
			at = fieldOf.get(fields[at]!.object)
		)
			isUsed[at] = 1;
	};
	let accesses = 0;
	for (const block of blocks)
		for (let at = ir.blockStart[block]!; at < ir.blockStart[block + 1]!; at++) {
			const field = fieldOf.get(at);
			if (field === undefined) continue;
			const test = methods.get(at);
			if (test !== undefined) {
				read.set(at, test);
				use(ir.a[at]!);
			} else if (fields[field]!.isKept) use(at);
			else continue;
			accesses++;
		}
	const left = fields.filter((_, at) => isUsed[at] === 1);
	if (accesses < LEAST_ACCESSES || left.length === 0 || left.length > MAX_FIELDS)
		return undefined;
	const places = new Map(left.map((field, at) => [field, at]));
	const kept = new Map<number, number>();
	for (const [access, field] of fieldOf) {
		const place = places.get(fields[field]!);
		if (place !== undefined) kept.set(access, place);
	}
	return { ...plan, fields: left, fieldOf: kept, methods: read };
}

/** Gives up the fields that the expected layouts of their objects don't have. */
function expectLayouts(
	ir: FamilyIr,
	fields: ReadonlyArray<Field>,
	fieldOf: ReadonlyMap<number, number>,
	layoutOf: ReturnType<typeof layoutFinder>,
): void {
	const isSame = (one: number, other: number) =>
		one === other ||
		(fieldOf.get(one) ?? -1) === (fieldOf.get(other) ?? -2) ||
		(ir.op[one] === ir.op[other] &&
			(ir.op[one] === Op.This ||
				(ir.op[one] === Op.CaptureRead && ir.a[one] === ir.a[other])));
	for (const field of fields) {
		const { object } = field;
		const place =
			ir.op[object] === Op.This || isOnInstance(ir, object) ? THIS : placeOf(ir, object);
		const names = fields.filter((other) => isSame(other.object, object));
		const layout = layoutOf(
			place,
			names.map(({ name }) => name),
		);
		const holder = fieldOf.get(object);
		field.isKept =
			layout !== undefined &&
			(holder === undefined || fields[holder]!.isKept) &&
			layoutNames(layoutText(layout)).includes(field.name);
	}
}

/** What a loop most likely has a value for: a Number that it counts with, a string, or `ANY`. */
function kindByUse(
	{ ir, types, uses }: FamilyAnalysis,
	value: number,
	isNumber: (value: number) => boolean,
): number {
	const { userStart, users } = uses;
	for (let at = userStart[value]!; at < userStart[value + 1]!; at++) {
		const user = users[at]!;
		const op = ir.op[user]!;
		if (op === Op.GuessNumber || (op === Op.ToNumber && ir.b[user] !== 1))
			return Type.number;
		if (op >= Op.Add && op <= Op.Ne) {
			const other = ir.a[user] === value ? ir.b[user]! : ir.a[user]!;
			const isForNumbers = op !== Op.Add && op !== Op.Eq && op !== Op.Ne;
			if (
				isForNumbers ||
				types[other] === Type.number ||
				canLoadCharCodeAt(ir, other) ||
				isNumber(other)
			)
				return Type.number;
		} else if (op === Op.Runtime && canLoadCharCodeAt(ir, user)) {
			const [, text, unit] = ir.operands.subarray(ir.b[user]);
			if (text === value) return Type.string;
			if (unit === value) return Type.number;
		}
	}
	return ANY;
}

/** The phis of a loop that it most likely counts with, and that may be anything else as well. */
function guessCarried(analysis: FamilyAnalysis, header: number): Map<number, number> {
	const { ir, types } = analysis;
	const carried = new Map<number, number>();
	for (let phi = ir.blockStart[header]!; ir.op[phi] === Op.Phi; phi++) {
		if ((types[phi]! & ~PRIMITIVE) === 0) continue;
		const kind = kindByUse(analysis, phi, () => false);
		if (kind !== ANY) carried.set(phi, kind);
	}
	return carried;
}

/** Whether an operation only asks a string for what nothing can change. */
function asksText(ir: FamilyIr, index: number, types: Uint8Array): boolean {
	if (ir.op[index] === Op.GetNamed) {
		const name = ir.names[ir.b[index]!]!;
		return (
			types[ir.a[index]!] === Type.string &&
			(name === "length" || (name === "charCodeAt" && ir.fixedBuiltins === true))
		);
	}
	if (ir.op[index] !== Op.Runtime || !canLoadCharCodeAt(ir, index)) return false;
	const [, text, unit] = ir.operands.subarray(ir.b[index]);
	return types[text!] === Type.string && types[unit!] === Type.number;
}

/**
 * The blocks of a loop that turns go through on which nothing runs code, with the kinds that
 * values have there. Only what a turn gets to without such code counts for those.
 */
function quietTurn(
	analysis: FamilyAnalysis,
	header: number,
	all: ReadonlyArray<number>,
	{ fields, fieldOf, methods, known, carried }: Omit<Plan, "header" | "blocks">,
): { readonly blocks: ReadonlyArray<number>; readonly types: Uint8Array } | undefined {
	const { ir, blockOf } = analysis;
	const types = Uint8Array.from(analysis.types);
	for (const block of all) types.fill(0, ir.blockStart[block], ir.blockStart[block + 1]);
	const facts = factsOf((value) => types[value]!);
	const isKept = (index: number) => fields[fieldOf.get(index) ?? -1]?.isKept === true;
	const isQuiet = (index: number): boolean => {
		const op = ir.op[index]!;
		if (op === Op.Phi || op === Op.Jump || op === Op.Branch) return true;
		if (isKept(index) || methods.has(index) || asksText(ir, index, types)) return true;
		const effects = effectsOf(ir, index, facts);
		if ((effects & (Effect.reenters | Effect.writes | Effect.throws)) !== 0) return false;
		return (
			(effects & Effect.reads) === 0 ||
			op === Op.CaptureRead ||
			op === Op.ClosureRead ||
			op === Op.ModuleRead ||
			(op === Op.Runtime && ir.a[index] === READ_CONTEXT)
		);
	};
	const Way = { none: 0, reached: 1, through: 2 } as const;
	const state = new Uint8Array(ir.blocks);
	const kindsOf = (index: number): number => {
		if (ir.op[index] === Op.Phi) {
			// The loop as it was comes back with anything that it can have.
			if (blockOf[index] === header) return carried.get(index) ?? analysis.types[index]!;
			let kinds = 0;
			analysis.visitPhi(index, (input, jump) => {
				if (state[blockOf[jump]!] === Way.through) kinds |= types[input]!;
				return true;
			});
			return kinds;
		}
		if (isKept(index)) return fields[fieldOf.get(index)!]!.kind;
		if (asksText(ir, index, types))
			return ir.names[ir.b[index]!] === "charCodeAt" && ir.op[index] === Op.GetNamed
				? Type.object
				: Type.number;
		return typeOf(ir, index, types, false);
	};
	state[header] = Way.reached;
	for (let changed = true; changed;) {
		changed = false;
		for (const block of all) {
			if (state[block] === Way.none) continue;
			const end = ir.blockStart[block + 1]!;
			let quiet = true;
			for (let index = ir.blockStart[block]!; index < end && quiet; index++) {
				const kinds = types[index]! | kindsOf(index);
				if (kinds !== types[index]) changed = true;
				types[index] = kinds;
				quiet = isQuiet(index);
			}
			const now = quiet ? Way.through : Way.reached;
			if (now !== state[block]) changed = true;
			state[block] = now;
			if (!quiet) continue;
			for (const next of waysOn(ir, block, known)) {
				if (state[next] !== Way.none || !isInLoopOf(analysis.loops, next, header))
					continue;
				state[next] = Way.reached;
				changed = true;
			}
		}
	}
	if (state[header] !== Way.through) return undefined;
	const before = new Map<number, Array<number>>();
	for (const block of all) {
		if (state[block] !== Way.through) continue;
		for (const next of waysOn(ir, block, known)) {
			const from = before.get(next);
			if (from === undefined) before.set(next, [block]);
			else from.push(block);
		}
	}
	const turning = new Set(before.get(header));
	for (const block of turning)
		if (block !== header) for (const from of before.get(block) ?? []) turning.add(from);
	if (!turning.has(header)) return undefined;
	return { blocks: all.filter((block) => turning.has(block)), types };
}

/** Where a block of the copy goes on. */
function waysOn(
	ir: FamilyIr,
	block: number,
	known: ReadonlySet<number>,
): ReadonlyArray<number> {
	const last = ir.blockStart[block + 1]! - 1;
	return ir.op[last] === Op.Branch && known.has(ir.a[last]!)
		? [ir.b[last]!]
		: successors(ir, block);
}

interface Edge {
	readonly from: number;
	readonly slot: number;
	/** The value of each field there. */
	readonly values: ReadonlyArray<number>;
}

/** Writes the copy of a loop, and the block in front of it, into the graph of its family. */
class HeldLoop extends GraphWriter {
	readonly #ir: FamilyIr;
	readonly #analysis: FamilyAnalysis;
	readonly #plan: Plan;
	readonly #copyOf = new Map<number, number>();
	/** Per block of the loop: the one that the copy has for it. */
	readonly #blocks: ReadonlyMap<number, number>;
	/** Per block of the loop: what enters that one. */
	readonly #edges: ReadonlyMap<number, Array<Edge>>;
	/** The value that each field has where the copy is entered. */
	readonly #entered: Array<number> = [];
	/** Per phi of the copy that is for a field: that one, and the block. */
	readonly #phis: Array<readonly [phi: number, field: number, block: number]> = [];
	/** Per value: the blocks that end with another one in its place. */
	readonly #definitions: Map<number, Map<number, number>>;

	constructor(
		analysis: FamilyAnalysis,
		graph: Graph,
		plan: Plan,
		definitions: Map<number, Map<number, number>>,
	) {
		super(graph);
		this.#ir = analysis.ir;
		this.#analysis = analysis;
		this.#plan = plan;
		this.#definitions = definitions;
		this.#blocks = new Map(plan.blocks.map((block) => [block, this.newBlock()]));
		this.#edges = new Map(plan.blocks.map((block) => [block, []]));
	}

	make(): void {
		this.#enter();
		for (const block of this.#plan.blocks) this.#copy(block);
		for (const [phi, field, block] of this.#phis)
			this.graph.phiInputs.set(
				phi,
				this.#edges.get(block)!.map(({ values }) => values[field]!),
			);
		for (const [block, edges] of this.#edges)
			this.graph.edges[this.#blocks.get(block)!] = edges.map(({ from, slot }) => ({
				from,
				slot,
			}));
	}

	readonly #inCopy = (value: number): number => this.#copyOf.get(value) ?? value;

	/** The object of a field or a method, at the end of `block`. */
	#objectIn(block: number, object: number, position: number): number {
		const ir = this.#ir;
		const op = ir.op[object];
		if (op === Op.This || op === Op.CaptureRead) {
			const again = this.operation(
				op,
				position,
				ir.a[object],
				ir.b[object],
				ir.c[object],
			);
			this.graph.blocks[block]!.push(again);
			return again;
		}
		const holder = this.#plan.fieldOf.get(object);
		return holder === undefined ? object : this.#entered[holder]!;
	}

	/** Has every turn of the loop start with the question whether the copy can do it. */
	#enter(): void {
		const ir = this.#ir;
		const { header, fields, methods } = this.#plan;
		const { a, blocks } = this.graph;
		const entry = this.newBlock();
		const ordinary = this.newBlock();
		const { predecessorStart, predecessors } = this.#analysis.predecessors;
		for (let at = predecessorStart[header]!; at < predecessorStart[header + 1]!; at++)
			a[ir.blockStart[predecessors[at]! + 1]! - 1] = entry;
		const passed: Array<number> = [];
		for (let phi = ir.blockStart[header]!; ir.op[phi] === Op.Phi; phi++)
			passed.push(this.operation(Op.Phi, ir.position[phi]!));
		blocks[entry]!.push(...passed);
		const start = ir.position[ir.blockStart[header]!]!;
		blocks[ordinary]!.push(this.jump(header, start, passed));
		let from = entry;
		const ask = (test: number, position: number, isOn = true) => {
			const next = this.newBlock();
			const ways: [number, number] = isOn ? [next, ordinary] : [ordinary, next];
			blocks[from]!.push(test, this.operation(Op.Branch, position, test, ...ways));
			from = next;
		};
		const isOf = (value: number, kind: number, position: number) =>
			ask(
				this.operation(
					Op.TypeofIs,
					position,
					value,
					kind === Type.number ? TYPEOF_NUMBER : TYPEOF_STRING,
				),
				position,
			);
		for (const [phi, kind] of this.#plan.carried)
			isOf(passed[phi - ir.blockStart[header]!]!, kind, start);
		for (const { access, kind, object } of fields) {
			const position = ir.position[access]!;
			const holder = this.#objectIn(from, object, position);
			const value = this.operation(Op.ProvenRead, position, holder, ir.b[access]);
			blocks[from]!.push(value);
			this.#entered.push(value);
			if (kind === ANY) ask(this.operation(Op.IsEmpty, position, value), position, false);
			else isOf(value, kind, position);
		}
		const asked = new Map<string, number>();
		for (const [read, test] of methods) {
			const position = ir.position[read]!;
			const object = ir.a[read]!;
			const holder = this.#plan.fieldOf.get(object);
			const key = [
				ir.op[object] === Op.This ? THIS : holder === undefined ? object : `f${holder}`,
				ir.b[read],
				ir.a[test],
				ir.c[test],
			].join();
			let method = asked.get(key);
			if (method === undefined) {
				method = this.operation(
					Op.SiteGetter,
					position,
					this.#objectIn(from, object, position),
					ir.b[read],
					1,
				);
				blocks[from]!.push(method);
				asked.set(key, method);
				ask(
					this.operation(Op.IsCallee, position, ir.a[test], method, ir.c[test]),
					position,
				);
			}
			this.#copyOf.set(read, method);
		}
		blocks[from]!.push(this.jump(this.#blocks.get(header)!, start, passed));
		this.#edges.get(header)!.push({ from, slot: 0, values: [...this.#entered] });
	}

	/** What the fields have at the start of a block of the copy. */
	#valuesAt(block: number): Array<number> {
		const copied = this.#blocks.get(block)!;
		const edges = this.#edges.get(block)!;
		return this.#plan.fields.map(({ store }, field) => {
			const first = edges[0]!.values[field]!;
			const changes = block === this.#plan.header && store >= 0;
			if (!changes && edges.every(({ values }) => values[field] === first)) return first;
			const phi = this.operation(Op.Phi, this.#ir.position[this.#ir.blockStart[block]!]!);
			this.graph.blocks[copied]!.push(phi);
			this.#phis.push([phi, field, block]);
			return phi;
		});
	}

	/** Gives the objects the fields that changed, in a block that goes on in `target`. */
	#leave(values: ReadonlyArray<number>, target: number, position: number): number {
		const ir = this.#ir;
		const block = this.newBlock();
		for (const [field, { object, store }] of this.#plan.fields.entries()) {
			if (values[field] === this.#entered[field]) continue;
			const at = ir.position[store]!;
			const holder = this.#objectIn(block, object, at);
			this.graph.blocks[block]!.push(
				this.operation(ir.op[store]!, at, holder, ir.b[store], values[field]),
			);
		}
		this.graph.blocks[block]!.push(this.jump(target, position, []));
		return block;
	}

	#copy(block: number): void {
		const ir = this.#ir;
		const { a, b, blocks, c } = this.graph;
		const { fieldOf, known } = this.#plan;
		const at = this.#blocks.get(block)!;
		const defines = (index: number, value: number) => {
			this.#copyOf.set(index, value);
			this.#definitions.set(index, new Map([[at, value]]));
		};
		let index = ir.blockStart[block]!;
		for (; ir.op[index] === Op.Phi; index++) {
			const phi = this.operation(Op.Phi, ir.position[index]!);
			blocks[at]!.push(phi);
			defines(index, phi);
		}
		const values = this.#valuesAt(block);
		const wayTo = (target: number, slot: number, position: number): number => {
			const copied = this.#blocks.get(target);
			if (copied === undefined) return this.#leave(values, target, position);
			this.#edges.get(target)!.push({ from: at, slot, values: [...values] });
			return copied;
		};
		for (; index < ir.blockStart[block + 1]!; index++) {
			const op = ir.op[index]!;
			const position = ir.position[index]!;
			const field = fieldOf.get(index);
			if (field !== undefined) {
				if (op === Op.GetNamed) defines(index, values[field]!);
				else values[field] = this.#inCopy(ir.c[index]!);
				continue;
			}
			if (this.#plan.methods.has(index)) {
				defines(index, this.#copyOf.get(index)!);
				continue;
			}
			if (known.has(index)) {
				const holds = this.operation(Op.Boolean, position, 1);
				blocks[at]!.push(holds);
				defines(index, holds);
				continue;
			}
			if (op === Op.Branch && known.has(ir.a[index]!)) {
				const next = wayTo(ir.b[index]!, 0, position);
				blocks[at]!.push(this.jump(next, position, []));
				continue;
			}
			const copy = this.copy(ir, index, this.#inCopy);
			blocks[at]!.push(copy);
			if (op === Op.Jump) a[copy] = wayTo(ir.a[index]!, 0, position);
			else if (op === Op.Branch) {
				b[copy] = wayTo(ir.b[index]!, 0, position);
				c[copy] = wayTo(ir.c[index]!, 1, position);
			} else defines(index, copy);
		}
	}
}

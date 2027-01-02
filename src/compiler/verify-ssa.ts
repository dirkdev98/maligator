import { TypedArrayKind } from "./abi.ts";
import { BUILTINS, builtinHasReceiver, forwardsBuiltin } from "./builtins.ts";
import { dominates, dominatorTree } from "./dominators.ts";
import type { DominatorTree } from "./dominators.ts";
import { mayCollect } from "./effects.ts";
import {
	ARRAY_VIEW,
	CAPTURE_MASKS,
	DATA_VIEW,
	CalleeTest,
	ClosureCall,
	FieldAccess,
	FieldsTest,
	heldMethods,
	CENSUS_CLASSES,
	isConstant,
	definesValue,
	FamilyFlag,
	forEachValueOperand,
	GlobalRead,
	guardedPrefix,
	hasMethods,
	isAddress,
	keptBy,
	isTerminator,
	furtherFields,
	leavesFields,
	LAST_OP,
	mayThrow,
	Op,
	outputRegionWords,
	OPERAND_SHAPE,
	OperandColumn,
	POLLED_TURNS,
	READ_CONTEXT,
	validContextFacts,
	slotIn,
	successors,
	Suspension,
	takesCell,
	ViewTest,
	STRING_VIEW,
	takesCaptures,
	takesReceiver,
} from "./ir.ts";
import type { FamilyIr } from "./ir.ts";
import { RUNTIME, takesOperands } from "./runtime-operations.ts";
import { Scratch } from "./scratch.ts";
import { numberAt, turnOf, waysInto } from "./turns.ts";
import { leastAndMost } from "./types.ts";
import { TYPEOF_ANSWERS } from "./value-types.ts";
import { dataViewMethod, endsItself, keptElement, outlivesLook } from "./views.ts";

/**
 * Structural checks between compiler stages. A violation is a compiler defect, not a
 * user error, so it throws a plain Error naming the family and the broken rule; no
 * object is produced from code that failed a check.
 */
export class VerificationError extends Error {
	readonly subject: string;
	readonly rule: string;

	constructor(subject: string, rule: string) {
		super(`verification failed for ${subject}: ${rule}`);
		this.name = "VerificationError";
		this.subject = subject;
		this.rule = rule;
	}
}

const scratch = new Scratch();

/**
 * Checks the SSA contract `ir.ts` describes: blocks own contiguous operations with
 * phis first and one terminator last, every operand names an earlier definition
 * that dominates its use, jumps pass one argument per phi of their target, branches
 * and checks never target a block with phis, a checked block throws only at its
 * last operation that is not a constant, an exception is taken only where
 * exceptional edges alone lead, side-table indices are in range, and the census counts what is
 * there. Returns the dominator tree if it needed one, whose columns last until the next call.
 */
export function verifySsa(ir: FamilyIr): DominatorTree | undefined {
	const { length, blocks, blockStart } = ir;
	if (
		ir.op.length !== length ||
		ir.a.length !== length ||
		ir.b.length !== length ||
		ir.c.length !== length ||
		ir.position.length !== length
	)
		failure(ir, "column lengths differ");
	if (blocks < 1 || blockStart.length !== blocks + 1) failure(ir, "block table size");
	if (blockStart[0] !== 0 || blockStart[blocks] !== length)
		failure(ir, "block table bounds");
	if (ir.contextKinds !== undefined)
		for (const [site, kinds] of ir.contextKinds)
			if (
				ir.op[site] !== Op.Runtime ||
				ir.a[site] !== READ_CONTEXT ||
				!validContextFacts(kinds)
			)
				failure(ir, `v${site}: invalid context kinds ${kinds}`);

	scratch.reset();
	const phiCount = scratch.int32(blocks);
	const census = scratch.int32(FAMILY_FLAGS.length);
	verifyBlocks(ir, phiCount, census);
	// One block can't jump, so it dominates all there is.
	const tree = blocks === 1 ? undefined : dominatorTree(ir, scratch);
	if (tree !== undefined && tree.reachable !== blocks) failure(ir, "unreachable blocks");
	verifyOperations(ir, phiCount, tree, census);
	if (census[FamilyFlag.handlers] !== 0) verifyExceptions(ir, phiCount);
	if (ir.op[0] === Op.Resuming) verifyRestores(ir);
	if (census[FamilyFlag.loop] !== 0) verifyCounts(ir);
	if (census[FamilyFlag.addresses] !== 0) verifyAddresses(ir);
	verifyHeld(ir);
	verifyCensus(ir, census);
	return tree;
}

/**
 * A resumption reads its slots in place, and nothing roots them after `Resume`, so no
 * operation on a way from there to a `Restore` may collect.
 */
function verifyRestores(ir: FamilyIr): void {
	const { op, a, b, c, blocks, blockStart } = ir;
	const ways = Array.from({ length: blocks }, (): Array<number> => []);
	const ends = new Map<number, number>();
	for (let block = 0; block < blocks; block++) {
		const last = blockStart[block + 1]! - 1;
		if (op[last] === Op.Jump) ways[a[last]!]!.push(block);
		else if (op[last] === Op.Branch || op[last] === Op.Check) {
			ways[b[last]!]!.push(block);
			ways[c[last]!]!.push(block);
		}
		let index = last;
		while (index >= blockStart[block]! && op[index] !== Op.Restore) index--;
		if (index >= blockStart[block]!) ends.set(block, index);
	}
	// Grows with the blocks that lead to one with a `Restore`, which count to their end.
	const pending = [...ends];
	for (const [block, end] of pending) {
		let index = end - 1;
		for (; index >= blockStart[block]! && op[index] !== Op.Resume; index--)
			// Among many points, the dispatch halves them by comparing integers.
			if (mayCollect(ir, index) && !(op[index] === Op.Lt && op[a[index]!] === Op.Int32Of))
				failure(ir, `v${index} may collect the slots that a resumption restores`);
		if (index >= blockStart[block]!) continue;
		for (const from of ways[block]!) {
			const whole = blockStart[from + 1]!;
			if (ends.get(from) === whole) continue;
			ends.set(from, whole);
			pending.push([from, whole]);
		}
	}
}

/**
 * The loops that only poll where their index gets to a `NextPoll`. A collection or the end of
 * a worker waits for that, so it has to come after a number of turns that all take a short
 * time: the index goes up on every way back, and code with guesses gets to no operation in
 * between that calls a function or allocates when its operands are Numbers. The lowering
 * looks at what they are.
 */
function verifyCounts(ir: FamilyIr): void {
	const { op, blocks, blockStart } = ir;
	if (!op.includes(Op.NextPoll) && !op.includes(Op.CountsBelow)) return;
	const homes = new Int32Array(ir.length);
	const ways = waysInto(ir);
	for (let block = 0; block < blocks; block++)
		homes.fill(block, blockStart[block], blockStart[block + 1]);
	const read = new Set<number>();
	for (let index = 0; index < ir.length; index++) {
		forEachValueOperand(ir, index, (value, slot) => {
			if (op[value] !== Op.NextPoll) return;
			if (op[index] !== Op.CountsBelow || slot !== "c" || read.has(value))
				failure(ir, `v${index}: reads v${value}, which is for another loop to count to`);
			read.add(value);
		});
		if (op[index] !== Op.CountsBelow) continue;
		const broken = brokenCount(ir, index, homes, ways);
		if (broken !== undefined) failure(ir, `v${index}: ${broken}`);
	}
}

/**
 * An address is no value, so only an access that starts at the shape of its object reads one,
 * as that object. Where the shape is none that its site knows, the access needs the value
 * itself, which isn't among its operands. Whoever says where values are live keeps the value
 * of an address for as long as that. Only a receiver that the entry didn't take is in the frame
 * instead, for as long as a call runs, and a resumption is another call.
 *
 * An access of a `Layout` takes the place of its field from there.
 */
function verifyAddresses(ir: FamilyIr): void {
	const { op, a, b, names } = ir;
	for (let index = 0; index < ir.length; index++) {
		if (isAddress(op[index]!)) {
			const value = keptBy(ir, index);
			if (value < 0 ? op[0] === Op.Resuming : isConstant(op[value]!))
				failure(ir, `v${index}: address of v${a[index]}, which no access can read again`);
		}
		forEachValueOperand(ir, index, (value, slot) => {
			if (!isAddress(op[value]!)) return;
			// A call tells a method that is known what it found of the receiver.
			if (
				op[value] === Op.Layout &&
				op[index] === Op.GuardedCallMethod &&
				typeof slot === "object" &&
				slot.list === b[index]! + 1
			)
				return;
			if (slot !== "a" || !takesCell(ir, index))
				failure(ir, `v${index}: reads the address v${value} as a value`);
			if (op[value] !== Op.Layout) return;
			const name = names[b[index]!]!;
			if (op[index] === Op.Layout || slotIn(names[b[value]!]!, name) < 0)
				failure(ir, `v${index}: ${name} is no field of the layout v${value}`);
		});
	}
}

/** What a `MethodHeld` is can change at any call, which only a phi of it or a look at it allows for. */
function verifyHeld(ir: FamilyIr): void {
	const held = heldMethods(ir);
	if (held === undefined) return;
	const { op, a, b, blockStart } = ir;
	for (let index = 0; index < ir.length; index++)
		forEachValueOperand(ir, index, (value, slot) => {
			const isRead =
				op[index] === Op.Jump && typeof slot === "object"
					? held[blockStart[a[index]!]! + slot.list - b[index]!] === 1
					: op[index] === Op.HeldMethod;
			if (isRead !== (held[value] === 1))
				failure(
					ir,
					`v${index}: ${isRead ? "no method is" : "reads a method"} held by v${value}`,
				);
		});
}

/** What is wrong with the loop of a `CountsBelow`, if anything. */
function brokenCount(
	ir: FamilyIr,
	test: number,
	homes: Int32Array,
	ways: ReadonlyArray<ReadonlyArray<number>>,
): string | undefined {
	const { op, a, b, c, blockStart } = ir;
	const [index, limit, next] = [a[test]!, b[test]!, c[test]!];
	const header = homes[test]!;
	if (op[test + 1] !== Op.Branch || a[test + 1] !== test)
		return "a count without the branch that leaves the loop";
	if (op[index] !== Op.Phi || homes[index] !== header)
		return `v${index} is no index of the loop`;
	for (let at = blockStart[header]!; at < test; at++)
		if (op[at] !== Op.Phi && op[at] !== Op.Number && op[at] !== Op.LengthRead)
			return `v${at} comes between the start of a turn and the poll`;

	let entering = -1;
	let start = -1;
	for (const from of ways[header]!) {
		const passed =
			ir.operands[b[blockStart[from + 1]! - 1]! + index - blockStart[header]!]!;
		if (from < header) {
			if (entering >= 0) return "a count that can begin in several places";
			[entering, start] = [from, passed];
			continue;
		}
		const step = a[passed] === index ? b[passed]! : a[passed]!;
		if (op[passed] !== Op.Add || (a[passed] !== index && b[passed] !== index))
			return `v${passed} isn't past v${index}`;
		if (!(numberAt(ir, step) >= 1)) return `v${passed} isn't past v${index}`;
	}

	if (next !== limit) {
		const until = b[next]!;
		const isRead = op[limit] === Op.LengthRead && homes[limit] === header;
		const isLimit =
			until === (isRead ? c[limit] : limit) ||
			(op[until] === Op.Number && op[limit] === Op.Number && a[until] === a[limit]);
		if (op[next] !== Op.NextPoll || homes[next] !== entering || !isLimit)
			return `v${next} is no place to poll before v${limit}`;
		if (a[next] !== start) return `v${next} starts from another index`;
	} else if (!(numberAt(ir, limit) - numberAt(ir, start) <= POLLED_TURNS))
		return "more turns than it can do without a poll";

	const { blocks, slow } = turnOf(ir, header, ways);
	if (blocks.has(c[test + 1]!)) return "a loop that goes on past its limit";
	if (slow !== undefined) return `v${slow} is in a loop that counts`;
	return undefined;
}

const CALLEE_TESTS = Object.keys(CalleeTest).length;
const FAMILY_FLAGS = Object.entries(FamilyFlag);

/** Comes last, so that a broken operation is reported as what it is and not as a wrong count. */
function verifyCensus({ name, census }: FamilyIr, found: Int32Array): void {
	if (census.length !== FAMILY_FLAGS.length)
		throw new VerificationError(name, "the census is missing");
	for (let flag = 0; flag < FAMILY_FLAGS.length; flag++)
		if (census[flag] !== found[flag])
			throw new VerificationError(
				name,
				`the census has ${census[flag]} ${FAMILY_FLAGS[flag]![0]} where there are ${found[flag]}`,
			);
}

function failure(ir: FamilyIr, message: string): never {
	throw new VerificationError(ir.name, message);
}

// The columns can hold nothing but integers.
function inRange(value: number, size: number): boolean {
	return value >= 0 && value < size;
}

/** Whether `kind` is a `TypedArrayKind` that compiled code reads, or `ARRAY_VIEW`. */
function isViewKind(kind: number): boolean {
	return kind >= ARRAY_VIEW && kind <= TypedArrayKind.float64;
}

/** Counts the phis at the start of each block and checks where its last operation leads. */
function verifyBlocks(ir: FamilyIr, phiCount: Int32Array, census: Int32Array): void {
	const { op, a, b, c, blocks, blockStart } = ir;
	for (let block = 0; block < blocks; block++) {
		const start = blockStart[block]!;
		const end = blockStart[block + 1]!;
		if (end <= start) failure(ir, `block ${block} is empty`);
		let index = start;
		while (index < end && op[index] === Op.Phi) index++;
		phiCount[block] = index - start;
		census[FamilyFlag.phis]! += index - start;
	}
	if (phiCount[0] !== 0) failure(ir, "the entry block has a phi");
	for (let block = 0; block < blocks; block++) {
		const last = blockStart[block + 1]! - 1;
		const code = op[last]!;
		if (code === Op.Jump) {
			const target = a[last]!;
			if (!inRange(target, blocks)) failure(ir, `v${last}: jump target ${target}`);
			if (target === 0) failure(ir, `v${last}: jump to the entry block`);
			if (c[last] !== phiCount[target])
				failure(
					ir,
					`v${last}: ${c[last]} arguments for ${phiCount[target]} phis of block ${target}`,
				);
			census[FamilyFlag.phiArguments]! += c[last]!;
			if (target <= block) census[FamilyFlag.loop]!++;
		} else if (code === Op.Branch || code === Op.Check) {
			const one = b[last]!;
			const other = c[last]!;
			if (!inRange(one, blocks) || !inRange(other, blocks) || one === 0 || other === 0)
				failure(ir, `v${last}: branch targets ${one}, ${other}`);
			if (phiCount[one]! > 0 || phiCount[other]! > 0)
				failure(ir, `v${last}: branch into a block with phis`);
			if (one <= block) census[FamilyFlag.loop]!++;
			if (other <= block) census[FamilyFlag.loop]!++;
		} else if (!isTerminator(code))
			failure(ir, `block ${block} must end in exactly one terminator (v${last})`);
	}
}

/** The tables of a family that operations name an entry of, by what an entry is. */
const TABLES = [
	"entry",
	"parameter",
	"constant",
	"callee",
	"name",
	"constant ref",
	"vector",
	"binding",
	"closure",
	"literal",
] as const;

/** How many entries each of `TABLES` has in the family that is being checked. */
const tableSizes = new Int32Array(TABLES.length);

function measureTables(ir: FamilyIr): void {
	tableSizes[1] = ir.params;
	tableSizes[2] = ir.constants.length;
	tableSizes[3] = ir.callees.length;
	tableSizes[4] = ir.names.length;
	tableSizes[5] = ir.constantRefs.length;
	tableSizes[6] = ir.vectors.length;
	tableSizes[7] = ir.bindings.length;
	tableSizes[8] = ir.closures.length;
	tableSizes[9] = ir.literals.length;
}

/** Per operation: the index in `TABLES` of the one that `a` names an entry of, or 0. */
const TABLE_OF_A = tableColumn([
	["parameter", [Op.Param]],
	["constant", [Op.Number]],
	[
		"callee",
		[
			Op.Call,
			Op.IsCallee,
			Op.FunctionValue,
			Op.GuardedCallValue,
			Op.GuardedCallMethod,
			Op.ModuleRead,
			Op.ModuleInitialize,
			Op.ModuleAssign,
			Op.SiteMethod,
		],
	],
	["name", [Op.String, Op.Global, Op.SetGlobal]],
	["constant ref", [Op.ConstantRead]],
	["vector", [Op.Captures]],
	["binding", [Op.CaptureRead, Op.CaptureStore]],
	["closure", [Op.Closure]],
	["literal", [Op.Object]],
]);
/** The same for `b`. */
const TABLE_OF_B = tableColumn([
	[
		"name",
		[
			Op.GetNamed,
			Op.LengthRead,
			Op.KeptRead,
			Op.AccessorRead,
			Op.SetNamed,
			Op.SetNamedSloppy,
			Op.SiteShape,
			Op.FieldSlot,
			Op.SiteMethod,
			Op.SiteGetter,
			Op.SiteTurn,
			Op.SiteKept,
			Op.ProvenRead,
		],
	],
]);

function tableColumn(
	named: ReadonlyArray<
		readonly [table: (typeof TABLES)[number], ops: ReadonlyArray<number>]
	>,
): Uint8Array {
	const column = new Uint8Array(LAST_OP + 1);
	for (const [table, ops] of named)
		for (const op of ops) column[op] = TABLES.indexOf(table);
	return column;
}

/** Where a resumable family takes its slots back and what each of its suspensions saves. */
interface Resumption {
	/** The block that reads the parameters. */
	readonly parameterBlock: number;
	/** The operation that takes the slots back, or -1. */
	readonly resume: number;
	readonly capacity: number;
	/** Per suspension point, the slots it saves. */
	readonly savedSlots: ReadonlyArray<number>;
}

const NEVER_RESUMES: Resumption = {
	parameterBlock: 0,
	resume: -1,
	capacity: 0,
	savedSlots: [],
};

function resumptionOf(ir: FamilyIr): Resumption {
	const { op, a, b, c, length, blocks, blockStart } = ir;
	if (op[0] !== Op.Resuming) return NEVER_RESUMES;
	// The entry block only tells a call from a resumption, and the call continues at the
	// block that reads the parameters.
	if (blockStart[1] !== 2 || op[1] !== Op.Branch || a[1] !== 0 || blocks < 3)
		failure(ir, "a resumable entry block must branch on `Resuming` alone");
	const resume = blockStart[b[1]!]!;
	if (op[resume] !== Op.Resume)
		failure(ir, "a resumption must start by taking back its slots");
	const savedSlots: Array<number> = [];
	for (let index = 0; index < length; index++)
		if (op[index] === Op.Suspend) {
			const point = a[index]! >>> Suspension.kindBits;
			if (!inRange(point, length) || savedSlots[point] !== undefined)
				failure(ir, `v${index}: suspension point ${point} is out of range or taken`);
			savedSlots[point] = c[index]! - 2;
		}
	return { parameterBlock: c[1]!, resume, capacity: a[resume]!, savedSlots };
}

/**
 * Checks each operation: where it stands, what it names and that its operands dominate it.
 */
function verifyOperations(
	ir: FamilyIr,
	phiCount: Int32Array,
	tree: DominatorTree | undefined,
	census: Int32Array,
): void {
	const resumption = resumptionOf(ir);
	const homes = scratch.int32(ir.length);
	measureTables(ir);
	for (let block = 0; block < ir.blocks; block++) {
		const start = ir.blockStart[block]!;
		const first = start + phiCount[block]!;
		for (let index = start; index < first; index++) homes[index] = block;
		verifyBlock(ir, block, first, homes, tree, resumption, census);
	}
}

/**
 * Checks the operations of a block from `first`, which follows its phis, and gives them their
 * place in `homes`: the block of each operation so far. Counts them in `census`.
 */
function verifyBlock(
	ir: FamilyIr,
	block: number,
	first: number,
	homes: Int32Array,
	tree: DominatorTree | undefined,
	resumption: Resumption,
	census: Int32Array,
): void {
	const { op, a, b, c, operands, blockStart } = ir;
	const start = blockStart[block]!;
	const last = blockStart[block + 1]! - 1;
	for (let index = first; index <= last; index++) {
		homes[index] = block;
		const code = op[index]!;
		if (code < Op.Param || code > LAST_OP)
			failure(ir, `v${index}: unknown operation ${code}`);
		if (code === Op.Phi) failure(ir, `v${index}: phi after a non-phi in block ${block}`);
		if (index !== last && isTerminator(code))
			failure(ir, `block ${block} must end in exactly one terminator (v${index})`);
		const inA = a[index]!;
		const inB = b[index]!;
		const inC = c[index]!;
		const tableA = TABLE_OF_A[code]!;
		if (tableA !== 0 && !inRange(inA, tableSizes[tableA]!))
			failure(ir, `v${index}: ${TABLES[tableA]} ${inA} out of range`);
		const tableB = TABLE_OF_B[code]!;
		if (tableB !== 0 && !inRange(inB, tableSizes[tableB]!))
			failure(ir, `v${index}: ${TABLES[tableB]} ${inB} out of range`);
		const shape = OPERAND_SHAPE[code]!;
		if ((shape & OperandColumn.a) !== 0 && !isNear(op, inA, start, index))
			verifyOperand(ir, homes, tree, inA, index, block);
		if ((shape & OperandColumn.b) !== 0 && !isNear(op, inB, start, index))
			verifyOperand(ir, homes, tree, inB, index, block);
		if ((shape & OperandColumn.c) !== 0 && !isNear(op, inC, start, index))
			verifyOperand(ir, homes, tree, inC, index, block);
		if ((shape & OperandColumn.list) !== 0) {
			const end = inB + inC;
			if (inC < 0 || inB < 0 || end > operands.length)
				failure(ir, `v${index}: operand list ${inB}+${inC} out of range`);
			for (let entry = inB; entry < end; entry++) {
				const value = operands[entry]!;
				if (!isNear(op, value, start, index))
					verifyOperand(ir, homes, tree, value, index, block);
			}
		}
		verifyRule(ir, index, code, inA, inB, inC, resumption, tree, block);
		for (
			let classes = CENSUS_CLASSES[code === Op.Runtime ? LAST_OP + 1 + inA : code]!;
			classes !== 0;
			classes >>>= 6
		)
			census[classes & 63]!++;
	}
}

/** Whether an operation before `index` in the block that starts at `start` gives the value. */
function isNear(op: Uint8Array, value: number, start: number, index: number): boolean {
	return value >= start && value < index && definesValue(op[value]!);
}

/** Checks an operand of `index` in the block `use` that isn't a value from before it there. */
function verifyOperand(
	ir: FamilyIr,
	homes: Int32Array,
	tree: DominatorTree | undefined,
	value: number,
	index: number,
	use: number,
): void {
	const { op, blockStart } = ir;
	if (!inRange(value, ir.length))
		failure(ir, `v${index}: operand v${value} out of range`);
	if (!definesValue(op[value]!))
		failure(ir, `v${index}: operand v${value} defines no value`);
	let home = homes[value]!;
	if (value >= blockStart[use]!) for (home = use; blockStart[home + 1]! <= value;) home++;
	if (home !== use && tree !== undefined) {
		// A handler does not get the value of the operation that threw.
		const end = blockStart[home + 1]! - 1;
		if (op[end] === Op.Check && mayThrow(op[value]!)) home = ir.b[end]!;
		if (dominates(tree, home, use)) return;
	}
	failure(ir, `v${index}: operand v${value} does not dominate its use`);
}

/** Whether every way to `block` passes a test that `asks` accepts and that held. */
function isPast(
	ir: FamilyIr,
	tree: DominatorTree | undefined,
	block: number,
	asks: (test: number) => boolean,
): boolean {
	const { op, a, b, blocks, blockStart } = ir;
	for (let from = 0; from < blocks; from++) {
		const last = blockStart[from + 1]! - 1;
		if (
			op[last] === Op.Branch &&
			asks(a[last]!) &&
			(tree === undefined || dominates(tree, b[last]!, block)) &&
			hasOneWayIn(ir, b[last]!)
		)
			return true;
	}
	return false;
}

/**
 * Whether the function in `value` is known at `block`: by a test on every way there, which a
 * jump past a repeated one may have made two ways, or by how the value was made. The read
 * doesn't name the function whose slots it counts, so a test for another one passes too.
 * What a suspension kept was known before it, so a phi can give that or the value itself.
 */
function isKnownFunction(
	ir: FamilyIr,
	value: number,
	block: number,
	phis = new Set<number>(),
): boolean {
	const { op, a, b, blocks, blockStart } = ir;
	switch (op[value]) {
		case Op.Closure:
		case Op.FunctionValue:
		case Op.CaptureRead:
		case Op.ClosureRead:
		case Op.ConstantRead:
		case Op.Restore:
			return true;
		case Op.Runtime:
			if (a[value] === READ_CONTEXT) return true;
	}
	const reached = new Uint8Array(blocks);
	const pending = [0];
	reached[0] = 1;
	for (const from of pending) {
		if (from === block) return op[value] === Op.Phi && entersKnown(ir, value, phis);
		const last = blockStart[from + 1]! - 1;
		const isTest =
			op[last] === Op.Branch && op[a[last]!] === Op.IsCallee && b[a[last]!] === value;
		for (const to of successors(ir, from)) {
			if (reached[to] === 1 || (isTest && to === b[last])) continue;
			reached[to] = 1;
			pending.push(to);
		}
	}
	return true;
}

/** Whether every jump gives `phi` a known function. Adds the phis it looks at to `phis`. */
function entersKnown(ir: FamilyIr, phi: number, phis: Set<number>): boolean {
	if (phis.has(phi)) return true;
	phis.add(phi);
	const { op, a, b, blocks, blockStart, operands } = ir;
	const block = blockStart.findLastIndex((start) => start <= phi);
	for (let from = 0; from < blocks; from++) {
		const last = blockStart[from + 1]! - 1;
		if (op[last] !== Op.Jump || a[last] !== block) continue;
		const given = operands[b[last]! + phi - blockStart[block]!]!;
		if (!isKnownFunction(ir, given, from, phis)) return false;
	}
	return true;
}

function hasOneWayIn({ op, a, b, c, blocks, blockStart }: FamilyIr, block: number) {
	let ways = 0;
	for (let from = 0; from < blocks; from++) {
		const last = blockStart[from + 1]! - 1;
		if (op[last] === Op.Jump) ways += a[last] === block ? 1 : 0;
		else if (op[last] === Op.Branch || op[last] === Op.Check)
			ways += (b[last] === block ? 1 : 0) + (c[last] === block ? 1 : 0);
	}
	return ways === 1;
}

/**
 * Whether what an `IsCallee` takes for granted was found on every way to it: by the read that
 * gave the function, or by a test.
 */
function isFound(
	ir: FamilyIr,
	tree: DominatorTree | undefined,
	index: number,
	block: number,
): boolean {
	const { op, a, b, c } = ir;
	const read = b[index]!;
	if (op[read] === Op.MethodRead) return a[ir.operands[b[read]! + 2]!] === a[index];
	const value = op[read] === Op.KeptRead ? c[read]! : read;
	return isPast(
		ir,
		tree,
		block,
		(test) =>
			op[test] === Op.IsCallee &&
			c[test] === CalleeTest.calls &&
			a[test] === a[index] &&
			b[test] === value,
	);
}

/** Whether every way to `block` finds that `view` is of the kind and that `asks` was asked. */
function isViewed(
	ir: FamilyIr,
	tree: DominatorTree | undefined,
	block: number,
	view: number,
	kind: number,
	asks: (asked: number) => boolean,
): boolean {
	const { op, a, b, c } = ir;
	return isPast(
		ir,
		tree,
		block,
		(test) =>
			op[test] === Op.IsView && a[test] === view && b[test] === kind && asks(c[test]!),
	);
}

function isVector(ir: FamilyIr, value: number): boolean {
	return inRange(value, ir.length) && ir.op[value] === Op.Captures;
}

/**
 * What runs between a call and the read of a field that it left, apart from the reads of the
 * others. A call that a handler surrounds ends its block, and the only way into the next one
 * goes on with them.
 */
function behindCall(
	ir: FamilyIr,
	call: number,
	read: number,
	block: number,
): number | undefined {
	const { op, a, blockStart } = ir;
	const mayRun = (index: number) =>
		!isConstant(op[index]!) && !(op[index] === Op.Element && a[index] === call);
	const first = blockStart[block]!;
	for (let at = Math.max(call + 1, first); at < read; at++) if (mayRun(at)) return at;
	if (call >= first) return undefined;
	const home = blockStart.findLastIndex((start) => start <= call);
	const end = blockStart[home + 1]! - 1;
	for (let at = call + 1; at < end; at++) if (mayRun(at)) return at;
	const ways = waysInto(ir)[block]!;
	const goesOn = op[end] === Op.Check && ir.b[end] === block;
	return goesOn && ways.length === 1 && ways[0] === home ? undefined : end;
}

/** Checks what holds for one kind of operation only. */
function verifyRule(
	ir: FamilyIr,
	index: number,
	op: number,
	a: number,
	b: number,
	c: number,
	resumption: Resumption,
	tree: DominatorTree | undefined,
	block: number,
): void {
	const isResumable = resumption !== NEVER_RESUMES;
	switch (op) {
		case Op.Param:
			if (
				index < ir.blockStart[resumption.parameterBlock]! ||
				index >= ir.blockStart[resumption.parameterBlock + 1]!
			)
				failure(ir, `v${index}: parameter outside the entry block`);
			break;
		case Op.ToNumber:
			if (b !== 0 && b !== 1 && b !== 2)
				failure(ir, `v${index}: invalid numeric conversion`);
			break;
		case Op.Add:
			if (
				c < 0 ||
				c > 2 ||
				(c !== 0 && ![Number.NaN, c === 1 ? 1 : -1].includes(numberAt(ir, b)))
			)
				failure(ir, `v${index}: an update by something else than its unit`);
			break;
		case Op.Boolean:
			if (a !== 0 && a !== 1) failure(ir, `v${index}: boolean ${a}`);
			break;
		case Op.GuardedCallValue:
		case Op.GuardedCallMethod: {
			if (c < guardedPrefix(op))
				failure(ir, `v${index}: guarded call without its function or receiver`);
			const target = ir.callees[a]!;
			if (
				target.kind === "symbol" &&
				target.environment &&
				(!target.certain || target.constructs || !isVector(ir, ir.operands[b]!))
			)
				failure(ir, `v${index}: call without a certain closure environment`);
			// Another function leaves no fields, only its arguments where they would be.
			if (furtherFields(ir, index) > 0 && (target.kind !== "symbol" || !target.certain))
				failure(ir, `v${index}: fields of a callee that isn't certain`);
			break;
		}
		case Op.IsCallee:
			if (!inRange(c, CALLEE_TESTS)) failure(ir, `v${index}: callee test ${c}`);
			if ((c === CalleeTest.held) !== (ir.op[b] === Op.HeldMethod))
				failure(ir, `v${index}: callee test ${c} of v${b}`);
			if (c === CalleeTest.found && !isFound(ir, tree, index, block))
				failure(ir, `v${index}: nothing found that v${b} is callee ${a}`);
			break;
		case Op.ModuleRead:
			if (b === -1 ? c >= 0 : !inRange(b, ir.names.length))
				failure(ir, `v${index}: module read without the name its error gives`);
			break;
		case Op.ModuleInitialize:
		case Op.ModuleAssign:
			if (c !== (op === Op.ModuleAssign ? 3 : 2))
				failure(ir, `v${index}: invalid module state operation`);
			break;
		case Op.Invocation:
			if (ir.kind === "module" || (a !== 0 && a !== 1))
				failure(ir, `v${index}: invalid invocation binding`);
			break;
		case Op.Rest:
			if (ir.kind === "module" || a < 0) failure(ir, `v${index}: rest parameter ${a}`);
			break;
		case Op.Resuming:
			if (index !== 0) failure(ir, `v${index}: resumption test outside the entry`);
			break;
		case Op.Resume:
			if (index !== resumption.resume)
				failure(ir, `v${index}: slots taken back outside the dispatch`);
			break;
		case Op.Restore:
			if (ir.op[a] !== Op.Resume || !inRange(c, resumption.savedSlots.length))
				failure(ir, `v${index}: restore from v${a} at point ${c}`);
			if (!inRange(b, resumption.savedSlots[c] ?? 0))
				failure(ir, `v${index}: point ${c} saves no slot ${b}`);
			break;
		case Op.Suspend:
			if (!isResumable || c < 2 || c - 2 > resumption.capacity)
				failure(
					ir,
					`v${index}: suspension of ${c} operands with ${resumption.capacity} slots`,
				);
			break;
		case Op.ResumeMode:
			if (!ir.generator) failure(ir, `v${index}: resume mode outside a generator`);
			break;
		// A unit answers only for the object and key it was read from.
		case Op.UnitElement:
			if (ir.op[c] !== Op.CodeUnit || ir.a[c] !== a || ir.b[c] !== b)
				failure(ir, `v${index}: element of v${a}[v${b}] with unit v${c}`);
			break;
		case Op.UnitEq:
		case Op.UnitNe:
			if (
				ir.op[a] !== Op.CodeUnit ||
				ir.op[b] !== Op.UnitElement ||
				ir.c[b] !== a ||
				!inRange(c, 0x10000)
			)
				failure(ir, `v${index}: comparison of v${b} with unit v${a} against ${c}`);
			break;
		case Op.OnlyUnit:
			if (a !== b && (ir.op[a] !== Op.UnitElement || ir.c[a] !== b))
				failure(ir, `v${index}: unit of v${a} with that of v${b}`);
			break;
		case Op.IsNullish:
			if (b !== 0 || !inRange(c, 2))
				failure(ir, `v${index}: test for a missing value with ${b} and ${c}`);
			break;
		case Op.TypeofIs:
			if (!inRange(b, TYPEOF_ANSWERS.length) || !inRange(c, 2))
				failure(ir, `v${index}: test for answer ${b} of typeof, or not: ${c}`);
			break;
		case Op.Resumed:
			if (!isResumable || !inRange(a, 2))
				failure(ir, `v${index}: resumption outside a resumable family`);
			break;
		case Op.Await:
			if (isResumable || !inRange(b, 4) || (b !== Suspension.await && !ir.generator))
				failure(ir, `v${index}: invalid suspension before lowering`);
			break;
		case Op.Runtime: {
			const operation = RUNTIME[a];
			if (operation === undefined || !takesOperands(operation.operands, c))
				failure(
					ir,
					`v${index}: runtime operation ${operation?.name ?? a} with ${c} operands`,
				);
			break;
		}
		case Op.CaptureRead:
			if (b < 0) failure(ir, `v${index}: capture read of slot ${b}`);
			if (!inRange(c, CAPTURE_MASKS))
				failure(ir, `v${index}: invalid capture kind mask ${c}`);
			if (ir.kind !== "closure") failure(ir, `v${index}: capture read outside a closure`);
			break;
		case Op.ClosureRead:
			if (b < 0) failure(ir, `v${index}: read of slot ${b} of closure v${a}`);
			if (!inRange(c, CAPTURE_MASKS))
				failure(ir, `v${index}: invalid capture kind mask ${c}`);
			if (!isKnownFunction(ir, a, block))
				failure(ir, `v${index}: nothing found what function v${a} is`);
			break;
		case Op.CaptureStore:
			if (!isVector(ir, c)) failure(ir, `v${index}: capture store into v${c}`);
			break;
		case Op.Closure:
			if (!isVector(ir, b)) failure(ir, `v${index}: closure over v${b}`);
			if (c !== ClosureCall.functionObject && c !== ClosureCall.environment)
				failure(ir, `v${index}: invalid closure call mode`);
			break;
		case Op.Element:
			if (leavesFields(ir.op[a]!)) {
				const callee = ir.callees[ir.a[a]!];
				const fields = callee?.kind === "symbol" ? (callee.fields?.length ?? 0) : 0;
				if (b < 1 || !inRange(b, fields))
					failure(ir, `v${index}: field ${b} of call v${a}, which returns ${fields}`);
				// The next operation may reuse the argument vector the field is in.
				const between = behindCall(ir, a, index, block);
				if (between !== undefined)
					failure(ir, `v${index}: field ${b} read after v${between}`);
			} else if (!inRange(b, outputRegionWords(ir, a) ?? 0))
				failure(ir, `v${index}: element ${b} of v${a}`);
			break;
		case Op.Return:
			if (c > 0 && (ir.async || ir.generator || ir.kind === "module"))
				failure(ir, `v${index}: ${c} further fields returned from no private entry`);
			break;
		case Op.This:
			if (ir.kind === "module") failure(ir, `v${index}: \`this\` in a module body`);
			if (takesReceiver(ir, index) && index !== Number(takesCaptures(ir)))
				failure(ir, `v${index}: the receiver is not taken at the entry`);
			break;
		case Op.Layout:
			if (c === 3 && (index !== Number(takesCaptures(ir)) + 1 || a !== index - 1))
				failure(ir, `v${index}: the layout from the caller is not taken at the entry`);
			break;
		case Op.OwnCaptures:
			if (ir.kind !== "closure" || index !== 0)
				failure(ir, `v${index}: the vector of a closure is not taken at its entry`);
			break;
		case Op.Global:
			if (b !== GlobalRead.strict && b !== GlobalRead.typeof)
				failure(ir, `v${index}: global read mode ${b} is unknown`);
			break;
		case Op.Object:
			if (ir.literals[a]!.length !== c)
				failure(ir, `v${index}: literal ${a} does not describe ${c} values`);
			break;
		case Op.CallMethod:
			if (c < 1) failure(ir, `v${index}: method call without a receiver`);
			break;
		case Op.MathCall:
		case Op.IsBuiltin:
			if (!forwardsBuiltin(a) && !inRange(a, BUILTINS.length))
				failure(ir, `v${index}: unknown built-in identity ${a}`);
			break;
		case Op.BuiltinCall:
			if (
				!inRange(a, BUILTINS.length) ||
				c < BUILTINS[a]!.arity + Number(builtinHasReceiver(a))
			)
				failure(ir, `v${index}: built-in ${a} with ${c} arguments`);
			break;
		case Op.IsView:
		case Op.IsCursor:
		case Op.ViewBase:
		case Op.ViewLength:
		case Op.LengthRead:
		case Op.KeptRead:
		case Op.AccessorRead:
		case Op.AccessorCall:
		case Op.FieldSlot:
		case Op.Fields:
		case Op.SiteMethod:
		case Op.SiteKept:
		case Op.MethodHome:
		case Op.MethodRead:
		case Op.FieldRead:
		case Op.FieldWrite:
		case Op.PresentRead:
		case Op.ViewRead:
		case Op.ViewWrite:
			verifyFound(ir, index, op, a, b, c, tree, block);
			break;
		case Op.TryCopyBytes: {
			const isByteLook = (at: number) => {
				const base = ir.operands[at]!;
				const length = ir.operands[at + 1]!;
				return (
					ir.op[base] === Op.ViewBase &&
					ir.b[base] === TypedArrayKind.uint8 &&
					endsItself(ir, base) &&
					ir.op[length] === Op.ViewLength &&
					length === base + 1
				);
			};
			if (
				(a !== 2 && a !== 4 && a !== 8 && a !== 16) ||
				c !== 6 ||
				!isByteLook(b) ||
				!isByteLook(b + 3) ||
				ir.op[index + 1] !== Op.Branch ||
				ir.a[index + 1] !== index
			)
				failure(ir, `v${index}: invalid byte copy and branch`);
			break;
		}
		case Op.IsEmpty:
			// Code that guesses has no value for it, only a way to go on.
			if (
				b === 1 &&
				(ir.op[ir.op[a] === Op.GuessNumber ? ir.a[a]! : a] !== Op.PresentRead ||
					ir.op[index + 1] !== Op.Branch ||
					ir.a[index + 1] !== index)
			)
				failure(ir, `v${index}: v${a} found not to be missing`);
			break;
		default:
			break;
	}
}

/**
 * Checks the tests of the guard before a fast loop, and what is only right where they passed.
 * Few families have any, and engines optimize a function again for each case that they meet
 * late, so these don't share one with the operations that every family has.
 */
function verifyFound(
	ir: FamilyIr,
	index: number,
	op: number,
	a: number,
	b: number,
	c: number,
	tree: DominatorTree | undefined,
	block: number,
): void {
	/** The value that the guard looked at, for one that the loop reads again. */
	const found = (value: number) => {
		if (ir.op[value] === Op.KeptRead) return ir.c[value]!;
		const kept = keptElement(ir, value);
		return kept >= 0 ? kept : value;
	};
	const hasFields = (fields: number) =>
		(ir.c[fields]! & FieldsTest.asks) === 0 ||
		isPast(ir, tree, block, (test) => test === fields);
	switch (op) {
		case Op.IsView:
			if (
				!(hasMethods(b) ? ir.fixedBuiltins && c === 0 : isViewKind(b)) ||
				!inRange(c, 8) ||
				// A missing element is `undefined` only for an Array that nothing stores to
				// and whose prototypes the program can't give an element.
				((c & ViewTest.holes) !== 0 &&
					(c !== ViewTest.holes || b !== ARRAY_VIEW || !ir.fixedBuiltins))
			)
				failure(ir, `v${index}: test ${c} for a view of kind ${b}`);
			break;
		case Op.IsCursor:
			if (ir.op[a] !== Op.Runtime || RUNTIME[ir.a[a]!]!.name !== "getIterator")
				failure(ir, `v${index}: test of v${a}, which is no record of an iteration`);
			break;
		// What a guard found answers only for the array it looked at.
		case Op.ViewBase:
		case Op.ViewLength:
			if (c === ViewTest.asks || endsItself(ir, index)) {
				if (!isViewKind(b) || (b === ARRAY_VIEW && c !== ViewTest.asks))
					failure(ir, `v${index}: leaves for a view of kind ${b}`);
				if (
					op === Op.ViewLength &&
					(ir.op[index - 1] !== Op.ViewBase ||
						ir.a[index - 1] !== a ||
						ir.b[index - 1] !== b ||
						ir.c[index - 1] !== c)
				)
					failure(ir, `v${index}: nothing asked right before what v${a} is`);
				break;
			}
			if (
				!(hasMethods(b) || isViewKind(b)) ||
				(c !== 0 && (c !== ViewTest.holes || b !== ARRAY_VIEW))
			)
				failure(ir, `v${index}: what a view of kind ${b} has, with ${c}`);
			// Where the test allowed for missing elements, a base has to say so too.
			if (
				!isViewed(
					ir,
					tree,
					block,
					a,
					b,
					(asked) => (asked & ViewTest.holes) === c || (op === Op.ViewLength && c === 0),
				)
			)
				failure(ir, `v${index}: nothing found that v${a} is of kind ${b}, with ${c}`);
			break;
		case Op.LengthRead:
			if (ir.op[c] !== Op.ViewLength || ir.a[c] !== found(a) || ir.c[c] !== 0)
				failure(ir, `v${index}: length of v${a} as v${c} found it`);
			if (
				ir.b[c]! > ARRAY_VIEW &&
				!isViewed(
					ir,
					tree,
					block,
					found(a),
					ir.b[c]!,
					(asked) => (asked & ViewTest.length) !== 0,
				)
			)
				failure(ir, `v${index}: nothing found of how v${a} reads its length`);
			break;
		case Op.AccessorRead:
			if (
				dataViewMethod(ir.names[b]!) === undefined ||
				ir.op[c] !== Op.ViewBase ||
				ir.a[c] !== found(a) ||
				ir.b[c] !== DATA_VIEW
			)
				failure(ir, `v${index}: accessor ${b} of v${a} with v${c}`);
			break;
		case Op.AccessorCall: {
			const view = ir.operands[b]!;
			const [base, length] = ir.operands.subarray(b + c - 2, b + c);
			if (
				c < 3 ||
				ir.op[a] !== Op.AccessorRead ||
				ir.a[a] !== view ||
				ir.c[a] !== base ||
				ir.op[length!] !== Op.ViewLength ||
				ir.a[length!] !== found(view) ||
				ir.b[length!] !== DATA_VIEW
			)
				failure(ir, `v${index}: call of v${a} on v${view} with ${c} operands`);
			break;
		}
		case Op.FieldSlot:
			if (ir.op[a] !== Op.SiteShape || !inRange(c, 3))
				failure(ir, `v${index}: slot in v${a}, which is no shape of a site, or ${c}`);
			break;
		case Op.Fields:
			if (ir.op[b] !== Op.SiteShape || !inRange(c, 16))
				failure(ir, `v${index}: fields for v${b}, which is no shape of a site, or ${c}`);
			if ((c & FieldsTest.several) !== 0) {
				const isShared = ir.op.some(
					(op, other) =>
						other !== index &&
						((op === Op.Fields && ir.b[other] === b) ||
							(op === Op.SiteMethod && ir.c[other] === b)),
				);
				if (isShared || (c & FieldsTest.inCell) !== 0)
					failure(ir, `v${index}: takes on shapes in v${b}, which others read`);
			}
			if (
				(c & FieldsTest.asks) !== 0 &&
				(ir.op[index + 1] !== Op.Branch || ir.a[index + 1] !== index)
			)
				failure(ir, `v${index}: asks for fields without a branch behind it`);
			break;
		case Op.SiteMethod:
			if (ir.op[c] !== Op.SiteShape)
				failure(ir, `v${index}: method for v${c}, which is no shape of a site`);
			break;
		case Op.SiteKept: {
			const access = index - 1;
			const op = ir.op[access];
			const isAbout = (other: number) =>
				keptBy(ir, ir.a[other]!) === keptBy(ir, a) && ir.b[other] === b;
			if (
				c !== index - 2 ||
				ir.op[c] !== Op.SiteTurn ||
				!isAbout(c) ||
				!isAbout(access) ||
				(ir.c[c] === FieldAccess.reads
					? op !== Op.GetNamed
					: op !== Op.SetNamed && op !== Op.SetNamedSloppy)
			)
				failure(ir, `v${index}: asks about v${access}, which v${c} isn't about`);
			break;
		}
		case Op.MethodHome:
			if (ir.op[a] !== Op.SiteMethod)
				failure(ir, `v${index}: prototype for v${a}, which is no method of a site`);
			break;
		case Op.MethodRead: {
			const [fields, home, method] = ir.operands.subarray(b, b + 3);
			// The prototype of an object is in its cell, and only counts for one shape.
			if (
				c !== 3 ||
				ir.op[fields!] !== Op.Fields ||
				found(ir.a[fields!]!) !== found(a) ||
				(ir.c[fields!]! & FieldsTest.inCell) === 0 ||
				ir.op[home!] !== Op.MethodHome ||
				ir.a[home!] !== method ||
				ir.c[method!] !== ir.b[fields!]
			)
				failure(ir, `v${index}: method of v${a} from v${method} with v${fields}`);
			break;
		}
		// A slot answers only for the shape that the fields were found for.
		case Op.FieldRead:
			if (
				ir.op[b] !== Op.Fields ||
				found(ir.a[b]!) !== found(a) ||
				ir.op[c] !== Op.FieldSlot ||
				ir.a[c] !== ir.b[b] ||
				ir.c[c] !== FieldAccess.reads ||
				!hasFields(b)
			)
				failure(ir, `v${index}: field of v${a} at v${c} from v${b}`);
			break;
		case Op.KeptRead: {
			const read = ir.op[c] === Op.ToNumber || ir.op[c] === Op.Int32Of ? ir.a[c]! : c;
			if (
				ir.op[read] !== Op.FieldRead ||
				ir.a[read] !== found(a) ||
				ir.names[ir.b[ir.c[read]!]!] !== ir.names[b]
			)
				failure(ir, `v${index}: field of v${a}, which v${c} is not`);
			break;
		}
		case Op.FieldWrite: {
			const [fields, slot] = ir.operands.subarray(b, b + 2);
			if (
				c !== 3 ||
				ir.op[fields!] !== Op.Fields ||
				found(ir.a[fields!]!) !== found(a) ||
				(ir.c[fields!]! & FieldsTest.stores) === 0 ||
				ir.op[slot!] !== Op.FieldSlot ||
				ir.a[slot!] !== ir.b[fields!] ||
				ir.c[slot!] === FieldAccess.reads
			)
				failure(ir, `v${index}: store to v${a} at v${slot} from v${fields}`);
			break;
		}
		case Op.PresentRead: {
			const [view, , base, length] = ir.operands.subarray(b, b + c);
			if (
				!inRange(a, 2) ||
				(c !== 3 && c !== 4) ||
				ir.op[base!] !== Op.ViewBase ||
				ir.a[base!] !== view ||
				ir.b[base!] !== ARRAY_VIEW ||
				ir.c[base!] !== 0 ||
				(c === 4 && (ir.op[length!] !== Op.ViewLength || ir.a[length!] !== view))
			)
				failure(ir, `v${index}: element of v${view} with ${c} operands`);
			break;
		}
		case Op.ViewRead:
		case Op.ViewWrite: {
			const view = ir.operands[b]!;
			const at = b + (op === Op.ViewRead ? 2 : 3);
			const base = ir.operands[at]!;
			const kept = keptElement(ir, index);
			if (kept >= 0) {
				const [array, key, sourceBase] = ir.operands.subarray(
					ir.b[kept],
					ir.b[kept]! + 3,
				);
				const nonnegative = isPast(
					ir,
					tree,
					block,
					(test) =>
						ir.op[test] === Op.Ge &&
						ir.a[test] === key &&
						ir.op[ir.b[test]!] === Op.Number &&
						ir.constants[ir.a[ir.b[test]!]!] === 0,
				);
				const belowLength = isPast(ir, tree, block, (test) => {
					const length = ir.b[test]!;
					return (
						ir.op[test] === Op.Lt &&
						ir.a[test] === key &&
						ir.op[length] === Op.ViewLength &&
						ir.a[length] === array &&
						ir.c[length] === 0
					);
				});
				if (
					ir.a[kept] !== ARRAY_VIEW ||
					ir.op[sourceBase!] !== Op.ViewBase ||
					ir.c[sourceBase!] !== 0 ||
					!nonnegative ||
					!belowLength ||
					array !== found(view) ||
					ir.op[key!] !== Op.Int32Of ||
					ir.a[key!] !== ir.operands[b + 1] ||
					ir.b[key!] !== 1
				)
					failure(ir, `v${index}: element of v${view}, which v${kept} did not find`);
				break;
			}
			const end = b + c;
			// After the base: the length if the key is compared with it, then for a base
			// that allows for holes how many elements are known to be present.
			const sparse = ir.op[base] === Op.ViewBase && ir.c[base] === ViewTest.holes;
			const asks =
				ir.op[base] === Op.ViewBase &&
				(ir.c[base] === ViewTest.asks || endsItself(ir, base));
			const last = ir.operands[end - 1]!;
			const key = ir.operands[b + 1]!;
			const bounded = !sparse && end - at === 3;
			const [least, most] = leastAndMost(ir, key);
			const counted = end - at - 1 - (sparse || bounded ? 1 : 0);
			const counts = (value: number, what: number) =>
				ir.op[value] === Op.ViewLength &&
				ir.a[value] === found(view) &&
				ir.b[value] === a &&
				ir.c[value] === what;
			if (
				!(isViewKind(a) || (a === STRING_VIEW && op === Op.ViewRead)) ||
				ir.op[base] !== Op.ViewBase ||
				ir.a[base] !== found(view) ||
				ir.b[base] !== a ||
				(counted !== 0 && counted !== 1) ||
				(counted === 1 && !counts(ir.operands[at + 1]!, asks ? ir.c[base]! : 0)) ||
				(counted !== 1 && outlivesLook(ir, index)) ||
				(sparse && !counts(last, ViewTest.holes)) ||
				(bounded &&
					(a === STRING_VIEW ||
						(last !== key &&
							(ir.op[last] !== Op.Number ||
								least < 0 ||
								most > ir.constants[ir.a[last]!]!)))) ||
				// A store needs both a writable view and a slot that was found.
				(op === Op.ViewWrite && (sparse || (asks && a === ARRAY_VIEW)))
			)
				failure(ir, `v${index}: access to v${view} of kind ${a} with ${c} operands`);
			if (
				op === Op.ViewWrite &&
				a === ARRAY_VIEW &&
				!isViewed(
					ir,
					tree,
					block,
					found(view),
					a,
					(asked) => (asked & ViewTest.stores) !== 0,
				)
			)
				failure(ir, `v${index}: nothing found that v${view} can be stored to`);
			break;
		}
		default:
			break;
	}
}

/** Checks where a block may throw, and that only a handler takes an exception. */
function verifyExceptions(ir: FamilyIr, phiCount: Int32Array): void {
	const fail = (message: string): never => failure(ir, message);
	// Number each terminator's two possible edges. A predecessor list links edge
	// IDs so duplicate targets and arbitrary block numbering need no special case.
	const firstPredecessor = scratch.int32(ir.blocks);
	const nextPredecessor = scratch.int32(ir.blocks * 2 + 1);
	const twoWay = (op: number) => op === Op.Branch || op === Op.Check;
	for (let source = ir.blocks - 1; source >= 0; source--) {
		const last = ir.blockStart[source + 1]! - 1;
		const op = ir.op[last]!;
		const edge = source * 2 + 1;
		if (twoWay(op)) {
			const target = ir.c[last]!;
			nextPredecessor[edge + 1] = firstPredecessor[target]!;
			firstPredecessor[target] = edge + 1;
		}
		if (op === Op.Jump || twoWay(op)) {
			const target = op === Op.Jump ? ir.a[last]! : ir.b[last]!;
			nextPredecessor[edge] = firstPredecessor[target]!;
			firstPredecessor[target] = edge;
		}
	}

	// A handler reads the block's values as they were when its one throwing operation
	// ran, so only constants, which code materializes where it reads them, follow it.
	for (let block = 0; block < ir.blocks; block++) {
		const end = ir.blockStart[block + 1]! - 1;
		if (ir.op[end] !== Op.Check) continue;
		let last = end - 1;
		while (last >= ir.blockStart[block]! && isConstant(ir.op[last]!)) last--;
		for (let index = ir.blockStart[block]!; index < last; index++)
			if (mayThrow(ir.op[index]!))
				fail(`v${index}: checked block ${block} may throw before its last operation`);
	}
	/** Whether a block runs nothing before its jump: it has phis and constants alone. */
	const onlyJumps = (block: number) => {
		let last = ir.blockStart[block + 1]! - 1;
		if (ir.op[last] !== Op.Jump) return false;
		const first = ir.blockStart[block]! + phiCount[block]!;
		while (last > first && isConstant(ir.op[last - 1]!)) last--;
		return last === first;
	};
	/** Per block: 1 while its edges are followed, and after that when one of them isn't exceptional. */
	const refused = new Uint8Array(ir.blocks);
	/**
	 * Whether an edge leaves a `Check` for its handler, itself or through blocks that only
	 * jump. A block with phis has such a block on each of its edges, and joins edges itself
	 * when a pass reads what they carry before the handler does.
	 */
	const exceptional = (edge: number): boolean => {
		const from = (edge - 1) >>> 1;
		if ((edge & 1) === 0 && ir.op[ir.blockStart[from + 1]! - 1] === Op.Check) return true;
		if (refused[from] === 1 || !onlyJumps(from) || firstPredecessor[from] === 0)
			return false;
		refused[from] = 1;
		for (let into = firstPredecessor[from]!; into !== 0; into = nextPredecessor[into]!)
			if (!exceptional(into)) return false;
		refused[from] = 0;
		return true;
	};
	for (let block = 0; block < ir.blocks; block++) {
		const first = ir.blockStart[block]! + phiCount[block]!;
		for (let index = first; index < ir.blockStart[block + 1]!; index++) {
			if (ir.op[index] !== Op.Exception) continue;
			if (index !== first) fail(`v${index}: exception taken after other operations`);
			let entered = false;
			for (
				let edge = firstPredecessor[block]!;
				edge !== 0;
				edge = nextPredecessor[edge]!
			) {
				entered = true;
				if (!exceptional(edge))
					fail(`v${index}: exception taken where none may be pending`);
			}
			if (!entered) fail(`v${index}: exception taken in a block nothing enters`);
		}
	}
}

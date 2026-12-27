import { BUILTINS } from "./builtins.ts";
import { dominates, dominatorTree } from "./dominators.ts";
import {
	isConstant,
	definesValue,
	GlobalRead,
	guardedPrefix,
	hasOperandList,
	isTerminator,
	LAST_OP,
	mayThrow,
	Op,
	OPERAND_SHAPE,
	OperandColumn,
	Suspension,
} from "./ir.ts";
import type { FamilyIr } from "./ir.ts";
import { RUNTIME, takesOperands } from "./runtime-operations.ts";
import { Scratch } from "./scratch.ts";
import { TYPEOF_ANSWERS } from "./value-types.ts";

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
 * exceptional edges alone lead, and side-table indices are in range.
 */
export function verifySsa(ir: FamilyIr): void {
	const fail = (message: string): never => failure(ir, message);
	const columns = [ir.op, ir.a, ir.b, ir.c, ir.position];
	if (columns.some((column) => column.length !== ir.length))
		fail("column lengths differ");
	if (ir.blocks < 1 || ir.blockStart.length !== ir.blocks + 1) fail("block table size");
	if (ir.blockStart[0] !== 0 || ir.blockStart[ir.blocks] !== ir.length)
		fail("block table bounds");

	scratch.reset();
	const operationBlock = scratch.int32(ir.length);
	const phiCount = scratch.int32(ir.blocks);
	verifyBlocks(ir, operationBlock, phiCount);
	if (verifyOperations(ir, phiCount)) verifyExceptions(ir, phiCount);
	verifyOperands(ir, operationBlock);
}

function failure(ir: FamilyIr, message: string): never {
	throw new VerificationError(ir.name, message);
}

// The columns can hold nothing but integers.
function inRange(value: number, size: number): boolean {
	return value >= 0 && value < size;
}

/** Fills in the block of each operation and how many phis each block has. */
function verifyBlocks(
	ir: FamilyIr,
	operationBlock: Int32Array,
	phiCount: Int32Array,
): void {
	const fail = (message: string): never => failure(ir, message);
	for (let blockIndex = 0; blockIndex < ir.blocks; blockIndex++) {
		const start = ir.blockStart[blockIndex]!;
		const end = ir.blockStart[blockIndex + 1]!;
		if (end <= start) fail(`block ${blockIndex} is empty`);
		let inPhis = true;
		for (let index = start; index < end; index++) {
			operationBlock[index] = blockIndex;
			const op = ir.op[index]!;
			if (op === Op.Phi) {
				if (!inPhis) fail(`v${index}: phi after a non-phi in block ${blockIndex}`);
				if (blockIndex === 0) fail("the entry block has a phi");
				phiCount[blockIndex] = phiCount[blockIndex]! + 1;
			} else inPhis = false;
			if (isTerminator(op) !== (index === end - 1))
				fail(`block ${blockIndex} must end in exactly one terminator (v${index})`);
		}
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

function tableSizes(ir: FamilyIr): ReadonlyArray<number> {
	return [
		0,
		ir.params,
		ir.constants.length,
		ir.callees.length,
		ir.names.length,
		ir.constantRefs.length,
		ir.vectors.length,
		ir.bindings.length,
		ir.closures.length,
		ir.literals.length,
	];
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
const TABLE_OF_B = tableColumn([["name", [Op.GetNamed, Op.SetNamed, Op.SetNamedSloppy]]]);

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

/** Checks what each operation can name and reports whether exception edges need validation. */
function verifyOperations(ir: FamilyIr, phiCount: Int32Array): boolean {
	const fail = (message: string): never => failure(ir, message);
	// A resumable family's entry block only tells a call from a resumption, and the
	// call continues at the block that reads the parameters.
	const resumable = ir.op[0] === Op.Resuming;
	if (
		resumable &&
		(ir.blockStart[1] !== 2 || ir.op[1] !== Op.Branch || ir.a[1] !== 0 || ir.blocks < 3)
	)
		fail("a resumable entry block must branch on `Resuming` alone");
	const parameterBlock = resumable ? ir.c[1]! : 0;
	const resume = resumable ? ir.blockStart[ir.b[1]!]! : -1;
	if (resumable && ir.op[resume] !== Op.Resume)
		fail("a resumption must start by taking back its slots");
	const capacity = resumable ? ir.a[resume]! : 0;
	/** Per suspension point, the slots it saves. */
	const savedSlots: Array<number> = [];
	for (let index = 0; index < ir.length; index++)
		if (ir.op[index] === Op.Suspend) {
			const point = ir.a[index]! >>> Suspension.kindBits;
			if (!inRange(point, ir.length) || savedSlots[point] !== undefined)
				fail(`v${index}: suspension point ${point} is out of range or taken`);
			savedSlots[point] = ir.c[index]! - 2;
		}
	const listInRange = (start: number, count: number) =>
		count >= 0 && start >= 0 && start + count <= ir.operands.length;
	const isVector = (value: number) =>
		inRange(value, ir.length) && ir.op[value] === Op.Captures;
	const sizes = tableSizes(ir);
	let needsHandlerIndex = false;
	for (let index = 0; index < ir.length; index++) {
		const op = ir.op[index]!;
		const a = ir.a[index]!;
		const b = ir.b[index]!;
		const c = ir.c[index]!;
		if (op < Op.Param || op > LAST_OP) fail(`v${index}: unknown operation ${op}`);
		const tableA = TABLE_OF_A[op]!;
		if (tableA !== 0 && !inRange(a, sizes[tableA]!))
			fail(`v${index}: ${TABLES[tableA]} ${a} out of range`);
		const tableB = TABLE_OF_B[op]!;
		if (tableB !== 0 && !inRange(b, sizes[tableB]!))
			fail(`v${index}: ${TABLES[tableB]} ${b} out of range`);
		if (hasOperandList(op) && !listInRange(b, c))
			fail(`v${index}: operand list ${b}+${c} out of range`);
		switch (op) {
			case Op.Param:
				if (
					index < ir.blockStart[parameterBlock]! ||
					index >= ir.blockStart[parameterBlock + 1]!
				)
					fail(`v${index}: parameter outside the entry block`);
				break;
			case Op.ToNumber:
				if (b !== 0 && b !== 1) fail(`v${index}: invalid numeric conversion`);
				break;
			case Op.Boolean:
				if (a !== 0 && a !== 1) fail(`v${index}: boolean ${a}`);
				break;
			case Op.GuardedCallValue:
			case Op.GuardedCallMethod:
				if (c < guardedPrefix(op))
					fail(`v${index}: guarded call without its function or receiver`);
				break;
			case Op.IsCallee:
				if (c !== 0 && c !== 1) fail(`v${index}: callee test ${c}`);
				break;
			case Op.ModuleRead:
				if (b === -1 ? c >= 0 : !inRange(b, ir.names.length))
					fail(`v${index}: module read without the name its error gives`);
				break;
			case Op.ModuleInitialize:
			case Op.ModuleAssign:
				if (c !== (op === Op.ModuleAssign ? 3 : 2))
					fail(`v${index}: invalid module state operation`);
				break;
			case Op.Invocation:
				if (ir.kind === "module" || (a !== 0 && a !== 1))
					fail(`v${index}: invalid invocation binding`);
				break;
			case Op.Rest:
				if (ir.kind === "module" || a < 0) fail(`v${index}: rest parameter ${a}`);
				break;
			case Op.Resuming:
				if (index !== 0) fail(`v${index}: resumption test outside the entry`);
				break;
			case Op.Resume:
				if (index !== resume) fail(`v${index}: slots taken back outside the dispatch`);
				break;
			case Op.Restore:
				if (ir.op[a] !== Op.Resume || !inRange(c, savedSlots.length))
					fail(`v${index}: restore from v${a} at point ${c}`);
				if (!inRange(b, savedSlots[c] ?? 0))
					fail(`v${index}: point ${c} saves no slot ${b}`);
				break;
			case Op.Suspend:
				if (!resumable || c < 2 || c - 2 > capacity)
					fail(`v${index}: suspension of ${c} operands with ${capacity} slots`);
				break;
			case Op.ResumeMode:
				if (!ir.generator) fail(`v${index}: resume mode outside a generator`);
				break;
			// A unit answers only for the object and key it was read from.
			case Op.UnitElement:
				if (ir.op[c] !== Op.CodeUnit || ir.a[c] !== a || ir.b[c] !== b)
					fail(`v${index}: element of v${a}[v${b}] with unit v${c}`);
				break;
			case Op.UnitEq:
			case Op.UnitNe:
				if (
					ir.op[a] !== Op.CodeUnit ||
					ir.op[b] !== Op.UnitElement ||
					ir.c[b] !== a ||
					!inRange(c, 0x10000)
				)
					fail(`v${index}: comparison of v${b} with unit v${a} against ${c}`);
				break;
			case Op.TypeofIs:
				if (!inRange(b, TYPEOF_ANSWERS.length) || !inRange(c, 2))
					fail(`v${index}: test for answer ${b} of typeof, or not: ${c}`);
				break;
			case Op.Resumed:
				if (!resumable || !inRange(a, 2))
					fail(`v${index}: resumption outside a resumable family`);
				break;
			case Op.Await:
				if (resumable || !inRange(b, 4) || (b !== Suspension.await && !ir.generator))
					fail(`v${index}: invalid suspension before lowering`);
				break;
			case Op.Runtime: {
				const operation = RUNTIME[a];
				if (operation === undefined || !takesOperands(operation.operands, c))
					fail(`v${index}: runtime operation ${operation?.name ?? a} with ${c} operands`);
				break;
			}
			case Op.CaptureRead:
				if (b < 0) fail(`v${index}: capture read of slot ${b}`);
				if (ir.kind !== "closure") fail(`v${index}: capture read outside a closure`);
				break;
			case Op.CaptureStore:
				if (!isVector(c)) fail(`v${index}: capture store into v${c}`);
				break;
			case Op.Closure:
				if (!isVector(b)) fail(`v${index}: closure over v${b}`);
				break;
			case Op.Element:
				if (ir.op[a] === Op.Call) {
					const callee = ir.callees[ir.a[a]!];
					const fields = callee?.kind === "symbol" ? (callee.fields?.length ?? 0) : 0;
					if (b < 1 || !inRange(b, fields))
						fail(`v${index}: field ${b} of call v${a}, which returns ${fields}`);
					// The next operation may reuse the argument vector the field is in.
					for (let between = a + 1; between < index; between++)
						if (ir.op[between] !== Op.Element || ir.a[between] !== a)
							fail(`v${index}: field ${b} read after v${between}`);
				} else if (ir.op[a] !== Op.Destructure || !inRange(b, ir.c[a]!))
					fail(`v${index}: element ${b} of v${a}`);
				break;
			case Op.Return:
				if (c > 0 && (ir.async || ir.generator || ir.kind === "module"))
					fail(`v${index}: ${c} further fields returned from no private entry`);
				break;
			case Op.This:
				if (ir.kind === "module") fail(`v${index}: \`this\` in a module body`);
				break;
			case Op.Global:
				if (b !== GlobalRead.strict && b !== GlobalRead.typeof)
					fail(`v${index}: global read mode ${b} is unknown`);
				break;
			case Op.Object:
				if (ir.literals[a]!.length !== c)
					fail(`v${index}: literal ${a} does not describe ${c} values`);
				break;
			case Op.CallMethod:
				if (c < 1) fail(`v${index}: method call without a receiver`);
				break;
			case Op.MathCall:
			case Op.BuiltinCall:
				if (!inRange(a, BUILTINS.length) || c < BUILTINS[a]!.arity)
					fail(`v${index}: built-in ${a} with ${c} arguments`);
				break;
			case Op.Jump:
				if (!inRange(a, ir.blocks)) fail(`v${index}: jump target ${a}`);
				if (a === 0) fail(`v${index}: jump to the entry block`);
				if (c !== phiCount[a])
					fail(`v${index}: ${c} arguments for ${phiCount[a]} phis of block ${a}`);
				break;
			case Op.Branch:
			case Op.Check:
				needsHandlerIndex ||= op === Op.Check;
				if (!inRange(b, ir.blocks) || !inRange(c, ir.blocks) || b === 0 || c === 0)
					fail(`v${index}: branch targets ${b}, ${c}`);
				if (phiCount[b]! > 0 || phiCount[c]! > 0)
					fail(`v${index}: branch into a block with phis`);
				break;
			case Op.Exception:
				needsHandlerIndex = true;
				break;
			default:
				break;
		}
	}
	return needsHandlerIndex;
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
	/** Whether edge `edge` leaves a `Check` for its handler. */
	const exceptional = (edge: number) =>
		(edge & 1) === 0 && ir.op[ir.blockStart[((edge - 1) >>> 1) + 1]! - 1] === Op.Check;
	/** Whether a block only jumps, as one carrying an edge into a block with phis does. */
	const onlyJumps = (block: number) =>
		ir.blockStart[block + 1]! - ir.blockStart[block]! === 1 &&
		ir.op[ir.blockStart[block]!] === Op.Jump;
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
				const from = (edge - 1) >>> 1;
				let ok = exceptional(edge);
				if (!ok && onlyJumps(from)) {
					ok = firstPredecessor[from] !== 0;
					for (
						let into = firstPredecessor[from]!;
						into !== 0;
						into = nextPredecessor[into]!
					)
						if (!exceptional(into)) ok = false;
				}
				if (!ok) fail(`v${index}: exception taken where none may be pending`);
			}
			if (!entered) fail(`v${index}: exception taken in a block nothing enters`);
		}
	}
}

/** Checks that every block is reachable and every operand dominates its use. */
function verifyOperands(ir: FamilyIr, operationBlock: Int32Array): void {
	const fail = (message: string): never => failure(ir, message);
	const tree = dominatorTree(ir, scratch);
	if (tree.reachable !== ir.blocks) fail("unreachable blocks");

	const { op, a, b, c, operands, blockStart } = ir;
	const checkOperand = (value: number, index: number, use: number) => {
		if (!inRange(value, ir.length)) fail(`v${index}: operand v${value} out of range`);
		if (!definesValue(op[value]!)) fail(`v${index}: operand v${value} defines no value`);
		let home = operationBlock[value]!;
		if (home === use) {
			if (value < index) return;
		} else {
			// A handler does not get the value of the operation that threw.
			const end = blockStart[home + 1]! - 1;
			if (op[end] === Op.Check && mayThrow(op[value]!)) home = b[end]!;
			if (dominates(tree, home, use)) return;
		}
		fail(`v${index}: operand v${value} does not dominate its use`);
	};
	for (let use = 0, index = 0; use < ir.blocks; use++) {
		const end = blockStart[use + 1]!;
		for (; index < end; index++) {
			const shape = OPERAND_SHAPE[op[index]!]!;
			if ((shape & OperandColumn.a) !== 0) checkOperand(a[index]!, index, use);
			if ((shape & OperandColumn.b) !== 0) checkOperand(b[index]!, index, use);
			if ((shape & OperandColumn.c) !== 0) checkOperand(c[index]!, index, use);
			if ((shape & OperandColumn.list) === 0) continue;
			const last = b[index]! + c[index]!;
			for (let entry = b[index]!; entry < last; entry++)
				checkOperand(operands[entry]!, index, use);
		}
	}
}

import {
	COPIED_ROW_SIZE,
	HELPER_SYMBOLS,
	DEFINITION_ALIGNMENT,
	DEFINITION_HEADER_SIZE,
	DEFINITION_SECTION,
	DEFINITION_SEGMENT,
	DefinitionFlag,
	DefinitionField,
	FrameRecord,
	FRAMES_SYMBOL,
	POSITION_LIMIT,
	POSITION_ROW_SIZE,
	SITE_SECTION,
	SITE_SEGMENT,
	SITE_SYMBOL,
} from "./abi.ts";
import { decodeLocalBranch, FP, isAddImm, isAdrp, isBl, RET, stur, ZR } from "./arm64.ts";
import { dominates, dominatorTree } from "./dominators.ts";
import {
	isConstant,
	definesValue,
	forEachValueOperand,
	GlobalRead,
	guardedPrefix,
	hasOperandList,
	isTerminator,
	LAST_OP,
	MATH_INTRINSICS,
	RUNTIME,
	STRING_CONCAT_MAX_INPUTS,
	mayThrow,
	Op,
	Suspension,
} from "./ir.ts";
import type { FamilyIr } from "./ir.ts";
import { forEachRelocation, readMachO, relocationsOf, RelocationType } from "./macho.ts";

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

/**
 * Checks the SSA contract `ir.ts` describes: blocks own contiguous operations with
 * phis first and one terminator last, every operand names an earlier definition
 * that dominates its use, jumps pass one argument per phi of their target, branches
 * and checks never target a block with phis, a checked block throws only at its
 * last operation that is not a constant, an exception is taken only where
 * exceptional edges alone lead, and side-table indices are in range.
 */
export function verifySsa(ir: FamilyIr): void {
	const fail = (message: string): never => {
		throw new VerificationError(ir.name, message);
	};
	const columns = [ir.op, ir.a, ir.b, ir.c, ir.position];
	if (columns.some((column) => column.length !== ir.length))
		fail("column lengths differ");
	if (ir.blocks < 1 || ir.blockStart.length !== ir.blocks + 1) fail("block table size");
	if (ir.blockStart[0] !== 0 || ir.blockStart[ir.blocks] !== ir.length)
		fail("block table bounds");

	const operationBlock = new Int32Array(ir.length);
	const phiCount = new Int32Array(ir.blocks);
	for (let blockIndex = 0; blockIndex < ir.blocks; blockIndex++) {
		const start = ir.blockStart[blockIndex]!;
		const end = ir.blockStart[blockIndex + 1]!;
		if (end <= start) fail(`block ${blockIndex} is empty`);
		operationBlock.fill(blockIndex, start, end);
		let inPhis = true;
		for (let index = start; index < end; index++) {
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

	const inRange = (value: number, size: number) =>
		Number.isInteger(value) && value >= 0 && value < size;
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
	// A loop's per-iteration vector reaches its uses through phis.
	const isVector = (value: number) =>
		inRange(value, ir.length) &&
		(ir.op[value] === Op.Captures || ir.op[value] === Op.Phi);
	for (let index = 0; index < ir.length; index++) {
		const op = ir.op[index]!;
		const a = ir.a[index]!;
		const b = ir.b[index]!;
		const c = ir.c[index]!;
		switch (op) {
			case Op.Param:
				if (!inRange(a, ir.params)) fail(`v${index}: parameter ${a} out of range`);
				if (
					index < ir.blockStart[parameterBlock]! ||
					index >= ir.blockStart[parameterBlock + 1]!
				)
					fail(`v${index}: parameter outside the entry block`);
				break;
			case Op.ToNumber:
				if (b !== 0 && b !== 1) fail(`v${index}: invalid numeric conversion`);
				break;
			case Op.Number:
				if (!inRange(a, ir.constants.length))
					fail(`v${index}: constant ${a} out of range`);
				break;
			case Op.Boolean:
				if (a !== 0 && a !== 1) fail(`v${index}: boolean ${a}`);
				break;
			case Op.GuardedCallValue:
			case Op.GuardedCallMethod:
				if (c < guardedPrefix(op))
					fail(`v${index}: guarded call without its function or receiver`);
				if (!inRange(a, ir.callees.length)) fail(`v${index}: callee ${a} out of range`);
				break;
			case Op.Call:
			case Op.IsCallee:
			case Op.FunctionValue:
				if (!inRange(a, ir.callees.length)) fail(`v${index}: callee ${a} out of range`);
				break;
			case Op.ModuleRead:
				if (!inRange(a, ir.callees.length)) fail(`v${index}: callee ${a} out of range`);
				if (b === -1 ? c >= 0 : !inRange(b, ir.names.length))
					fail(`v${index}: module read without the name its error gives`);
				break;
			case Op.ModuleInitialize:
			case Op.ModuleAssign:
				if (!inRange(a, ir.callees.length) || c !== (op === Op.ModuleAssign ? 3 : 2))
					fail(`v${index}: invalid module state operation`);
				break;
			case Op.String:
				if (!inRange(a, ir.names.length)) fail(`v${index}: name ${a} out of range`);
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
			case Op.Resumed:
				if (!resumable || !inRange(a, 2))
					fail(`v${index}: resumption outside a resumable family`);
				break;
			case Op.Await:
				if (resumable || !inRange(b, 4) || (b !== Suspension.await && !ir.generator))
					fail(`v${index}: invalid suspension before lowering`);
				break;
			case Op.Runtime: {
				const operands = RUNTIME[a]?.operands;
				if (operands === undefined || (operands < 0 ? c < -operands : c !== operands))
					fail(`v${index}: runtime operation ${a} with ${c} operands`);
				if (RUNTIME[a]?.name === "templateConcat" && c > STRING_CONCAT_MAX_INPUTS)
					fail(`v${index}: template concatenation with ${c} operands`);
				break;
			}
			case Op.ConstantRead:
				if (!inRange(a, ir.constantRefs.length))
					fail(`v${index}: constant ref ${a} out of range`);
				break;
			case Op.CaptureRead:
				if (ir.kind !== "closure") fail(`v${index}: capture read outside a closure`);
				if (!inRange(a, ir.bindings.length)) fail(`v${index}: binding ${a} out of range`);
				break;
			case Op.CaptureStore:
				if (!inRange(a, ir.bindings.length)) fail(`v${index}: binding ${a} out of range`);
				if (!isVector(c)) fail(`v${index}: capture store into v${c}`);
				break;
			case Op.Closure:
				if (!inRange(a, ir.closures.length)) fail(`v${index}: closure ${a} out of range`);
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
				if (!inRange(a, ir.names.length)) fail(`v${index}: name ${a} out of range`);
				if (b !== GlobalRead.strict && b !== GlobalRead.typeof)
					fail(`v${index}: global read mode ${b} is unknown`);
				break;
			case Op.SetGlobal:
				if (!inRange(a, ir.names.length)) fail(`v${index}: name ${a} out of range`);
				break;
			case Op.GetNamed:
			case Op.SetNamed:
			case Op.SetNamedSloppy:
				if (!inRange(b, ir.names.length)) fail(`v${index}: name ${b} out of range`);
				break;
			case Op.Object:
				if (!inRange(a, ir.literals.length) || ir.literals[a]!.length !== c)
					fail(`v${index}: literal ${a} does not describe ${c} values`);
				break;
			case Op.CallMethod:
				if (c < 1) fail(`v${index}: method call without a receiver`);
				break;
			case Op.MathCall: {
				const intrinsic = MATH_INTRINSICS[a];
				if (!inRange(a, MATH_INTRINSICS.length) || c < Math.max(intrinsic!.arity, 0))
					fail(`v${index}: Math call ${a} with ${c} arguments`);
				break;
			}
			case Op.Jump:
				if (!inRange(a, ir.blocks)) fail(`v${index}: jump target ${a}`);
				if (a === 0) fail(`v${index}: jump to the entry block`);
				if (c !== phiCount[a])
					fail(`v${index}: ${c} arguments for ${phiCount[a]} phis of block ${a}`);
				break;
			case Op.Branch:
			case Op.Check:
				if (!inRange(b, ir.blocks) || !inRange(c, ir.blocks) || b === 0 || c === 0)
					fail(`v${index}: branch targets ${b}, ${c}`);
				if (phiCount[b]! > 0 || phiCount[c]! > 0)
					fail(`v${index}: branch into a block with phis`);
				break;
			default:
				break;
		}
		if (hasOperandList(op) && !listInRange(b, c))
			fail(`v${index}: operand list ${b}+${c} out of range`);
		if (op < Op.Param || op > LAST_OP) fail(`v${index}: unknown operation ${op}`);
	}

	// Number each terminator's two possible edges. A predecessor list links edge
	// IDs so duplicate targets and arbitrary block numbering need no special case.
	const firstPredecessor = new Uint32Array(ir.blocks);
	const nextPredecessor = new Uint32Array(ir.blocks * 2 + 1);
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

	const tree = dominatorTree(ir);
	if (tree.reachable !== ir.blocks) fail("unreachable blocks");

	let index = 0;
	let use = 0;
	const checkOperand = (value: number) => {
		if (!inRange(value, ir.length)) fail(`v${index}: operand v${value} out of range`);
		if (!definesValue(ir.op[value]!))
			fail(`v${index}: operand v${value} defines no value`);
		const definition = operationBlock[value]!;
		const ok = definition === use ? value < index : dominates(tree, definition, use);
		if (!ok) fail(`v${index}: operand v${value} does not dominate its use`);
	};
	for (; use < ir.blocks; use++) {
		const end = ir.blockStart[use + 1]!;
		for (; index < end; index++) forEachValueOperand(ir, index, checkOperand);
	}
}

export interface ObjectExpectation {
	/** The family's symbol, defined at the start of its code. */
	readonly symbol: string;
	/** The family's definition row symbol. */
	readonly definition: string;
	/** The definition rows its own points at. */
	readonly rows?: RowTargets;
	/** The size of the family's site section, when it has one. */
	readonly sites?: number;
	/** Symbols the family may reference besides the pack's helpers. */
	readonly references: ReadonlySet<string>;
	readonly frameSize: number;
}

const STP_FRAME = 0xa9bf7bfd; // stp x29, x30, [sp, #-16]!
const MOV_FP = 0x910003fd; // mov x29, sp
const MOV_SP_FP = 0x910003bf; // mov sp, x29
const LDP_FRAME = 0xa8c17bfd; // ldp x29, x30, [sp], #16
const PROBE = 0xf90003ff; // str xzr, [sp]
const CLEAR_RECORD = stur(ZR, FP, FrameRecord.descriptor);
const SCRATCH_BASE = 17;
const littleEndian = new Uint8Array(Uint32Array.of(1).buffer)[0] === 1;
const instructionClass = {
	loadStore: 1,
	branch: 2,
	return: 3,
	addSub: 4,
	otherLoadStore: 5,
	call: 6,
	pair: 7,
} as const;
const instructionClasses = new Uint8Array(256);
// 64-bit general and double loads and stores share the scaled unsigned-offset form.
instructionClasses[0xf9] = instructionClass.loadStore;
instructionClasses[0xfd] = instructionClass.loadStore;
// Byte, halfword and word accesses and the register-offset and unscaled forms, which
// code never bases on the frame, so they need no bounds of their own.
for (const opcode of [0x38, 0x39, 0x78, 0x79, 0xb8, 0xb9, 0xf8])
	instructionClasses[opcode] = instructionClass.otherLoadStore;
// These ranges cover the high bytes accepted by decodeLocalBranch.
for (const opcode of [0x14, 0x34, 0xb4])
	instructionClasses.fill(instructionClass.branch, opcode, opcode + 4);
instructionClasses[0x54] = instructionClass.branch;
instructionClasses.fill(instructionClass.call, 0x94, 0x98);
instructionClasses[0xa9] = instructionClass.pair;
instructionClasses[0xd6] = instructionClass.return;
for (const opcode of [0x11, 0x51, 0x91, 0xd1])
	instructionClasses[opcode] = instructionClass.addSub;

/**
 * Checks one emitted family object: its sections and symbols, that every relocation
 * has the instruction or pointer its kind names and refers to an allowed symbol,
 * that local branches land on instructions of the same function, and that the frame
 * keeps SP 16-byte aligned, is entered and left only through the fixed prologue and
 * epilogue, and bounds every SP-relative access.
 */
export function verifyObject(bytes: Uint8Array, expected: ObjectExpectation): void {
	const fail = (message: string): never => {
		throw new VerificationError(expected.symbol, message);
	};
	const image = readMachO(bytes);
	if (image.fileType !== 1) fail("not an MH_OBJECT");
	const text = image.sections[0];
	if (!text || text.segment !== "__TEXT" || text.name !== "__text")
		fail("first section is not __TEXT,__text");
	const data = image.sections[1];
	const sites = expected.sites === undefined ? undefined : image.sections.at(-1);
	if (image.sections.length !== 2 + (expected.sites === undefined ? 0 : 1))
		fail(`${image.sections.length} sections`);
	if (data?.segment !== DEFINITION_SEGMENT || data.name !== DEFINITION_SECTION)
		fail("missing the definition section");
	if (sites) {
		if (sites.segment !== SITE_SEGMENT || sites.name !== SITE_SECTION)
			fail("missing the site section");
		if (sites.size !== expected.sites) fail(`site section of ${sites.size} bytes`);
		if (sites.relocationCount !== 0) fail("relocations in the site section");
	}

	const definedNames = new Set<string>();
	for (const symbol of image.symbols) {
		if ((symbol.type & 0x0e) === 0x0e) {
			definedNames.add(symbol.name);
			const external = (symbol.type & 0x01) === 1;
			if (symbol.name === expected.symbol) {
				if (!external || symbol.section !== 1 || symbol.value !== text!.address)
					fail("family symbol is not at its code");
			} else if (symbol.name === expected.definition) {
				if (!external || symbol.section !== 2 || symbol.value !== data!.address)
					fail("definition symbol is not at its row");
			} else if (symbol.name === SITE_SYMBOL && sites) {
				if (
					external ||
					symbol.section !== image.sections.length ||
					symbol.value !== sites.address
				)
					fail("site symbol is not a local symbol at its section");
			} else fail(`unexpected defined symbol ${symbol.name}`);
		} else if (
			!HELPER_SYMBOLS.has(symbol.name) &&
			symbol.name !== FRAMES_SYMBOL &&
			!expected.references.has(symbol.name)
		) {
			fail(`unresolvable reference to ${symbol.name}`);
		}
	}
	if (!definedNames.has(expected.symbol)) fail("family symbol is not defined");
	if (sites && !definedNames.has(SITE_SYMBOL)) fail("site symbol is not defined");
	if (!definedNames.has(expected.definition)) fail("definition symbol is not defined");

	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const field = (offset: number) => view.getInt32(data!.offset + offset, true);
	// The instructions end where the position table starts, and the table ends the text.
	const size = field(DefinitionField.positions);
	const positionCount = field(DefinitionField.positionCount);
	verifyArm64Text(
		view,
		text!.offset,
		text!.size,
		size,
		positionCount,
		expected.frameSize,
		fail,
	);
	const word = (offset: number) => view.getUint32(text!.offset + offset, true);

	// Collect page offsets before checking instructions. The matching PAGEOFF12
	// can appear on either side of its PAGE21 in the relocation table.
	let pageOffsets: Map<number, string> | undefined;
	forEachRelocation(image, text!, view, (address, symbol, info) => {
		if (address % 4 !== 0 || address < 0 || address >= size)
			fail(`relocation at ${address} is outside the code`);
		if (symbol === undefined) return fail(`section relocation at ${address}`);
		const type = info >>> 28;
		if (
			type === RelocationType.branch26 &&
			(symbol === SITE_SYMBOL ||
				symbol === FRAMES_SYMBOL ||
				symbol === expected.definition)
		)
			fail(`branch into data at ${address}`);
		if (type === RelocationType.pageoff12)
			(pageOffsets ??= new Map()).set(address, symbol);
	});
	forEachRelocation(image, text!, view, (address, symbol, info) => {
		const type = info >>> 28;
		const instruction = word(address);
		switch (type) {
			case RelocationType.branch26:
				if (!isBl(instruction) || (info & 0x01000000) === 0)
					fail(`BRANCH26 at ${address} is not a BL`);
				break;
			case RelocationType.page21:
				if (!isAdrp(instruction)) fail(`PAGE21 at ${address} is not an ADRP`);
				if (pageOffsets?.get(address + 4) !== symbol)
					fail(`PAGE21 at ${address} has no matching PAGEOFF12`);
				break;
			case RelocationType.pageoff12:
				if (!isAddImm(instruction)) fail(`PAGEOFF12 at ${address} is not an ADD`);
				break;
			default:
				fail(`relocation type ${type} in code`);
		}
	});

	verifyDefinitionRow(field, data!.size, fail);
	// Mach-O lists the relocations of a section from its end.
	const pointers = rowPointers(data!.size, expected.symbol, expected.rows).reverse();
	const rows = relocationsOf(image, data!);
	if (
		rows.length !== pointers.length ||
		pointers.some(
			({ offset, symbol }, index) =>
				rows[index]!.address !== offset ||
				rows[index]!.type !== RelocationType.unsigned ||
				rows[index]!.length !== 3 ||
				rows[index]!.symbol !== symbol,
		)
	)
		fail("definition row does not point at the family and the rows it names");
}

/** The symbols of the definition rows that one points at. */
export interface RowTargets {
	/** Per copied position: the function that came from. */
	readonly copied: ReadonlyArray<string>;
	/** The function's entry that takes Numbers from C. */
	readonly numbers?: string | undefined;
}

/** Where a definition row of `size` bytes holds pointers, in order: first to its function. */
export function rowPointers(
	size: number,
	symbol: string,
	{ copied, numbers }: RowTargets = { copied: [] },
): Array<{ readonly offset: number; readonly symbol: string }> {
	const start = size - copied.length * COPIED_ROW_SIZE;
	return [
		{ offset: 0, symbol },
		...(numbers === undefined
			? []
			: [{ offset: DefinitionField.numbers, symbol: numbers }]),
		...copied.map((definition, index) => ({
			offset: start + index * COPIED_ROW_SIZE,
			symbol: definition,
		})),
	];
}

/** Checks the embedded source positions, local branches and frame of a family. */
export function verifyArm64Text(
	view: DataView,
	textOffset: number,
	textSize: number,
	size: number,
	positionCount: number,
	frameSize: number,
	fail: (message: string) => never,
): void {
	if (size % 4 !== 0 || size <= 0 || positionCount < 0)
		fail(`code size ${size} with ${positionCount} positions`);
	if (textSize !== size + positionCount * POSITION_ROW_SIZE)
		fail(`text of ${textSize} bytes for ${size} of code and ${positionCount} positions`);
	const word = (offset: number) => view.getUint32(textOffset + offset, true);
	for (let row = 0; row < positionCount; row++) {
		const line = view.getInt32(textOffset + size + row * POSITION_ROW_SIZE, true);
		const column = view.getInt32(textOffset + size + row * POSITION_ROW_SIZE + 4, true);
		if (line < 0 || line > POSITION_LIMIT || column < 1 || column > POSITION_LIMIT)
			fail(`position row ${row} is ${line}:${column}`);
	}

	// Prologue: frame record, code that runs before any frame exists, such as a check
	// that a large frame fits, then SP lowered in steps of at most 4 KiB, each probed.
	if (word(0) !== STP_FRAME || word(4) !== MOV_FP)
		fail("prologue does not save the frame record");
	const lowersSp = (instruction: number) =>
		(instruction & 0xffc003ff) >>> 0 === 0xd14003ff ||
		(instruction & 0xffc003ff) >>> 0 === 0xd10003ff;
	let offset = 8;
	while (offset < size && !lowersSp(word(offset))) offset += 4;
	verifyInstructions(view, textOffset, size, 8, offset, 0, fail);
	let frame = 0;
	for (; offset < size; offset += 4) {
		const instruction = word(offset);
		if ((instruction & 0xffc003ff) >>> 0 === 0xd14003ff)
			frame += ((instruction >>> 10) & 0xfff) << 12;
		else if ((instruction & 0xffc003ff) >>> 0 === 0xd10003ff)
			frame += (instruction >>> 10) & 0xfff;
		else if (instruction !== PROBE) break;
	}
	if (frame !== frameSize)
		fail(`prologue reserves ${frame} bytes, expected ${frameSize}`);
	if (frame % 16 !== 0) fail(`frame size ${frame} breaks 16-byte stack alignment`);
	verifyInstructions(view, textOffset, size, offset, size, frame, fail);
}

/**
 * Checks the fields of a definition row `size` bytes long, which `field` reads. The
 * pack sizes each row from its name and file to find the next one, so a size that
 * disagrees would shift every later row.
 */
export function verifyDefinitionRow(
	field: (offset: number) => number,
	size: number,
	fail: (message: string) => never,
): void {
	const nameLength = field(DefinitionField.nameLength);
	const flags = field(DefinitionField.flags);
	const wide = flags & DefinitionFlag.wideName ? 1 : 0;
	const fileLength = field(DefinitionField.fileLength);
	const aliasBytes = field(DefinitionField.workerAliasBytes);
	if (nameLength < 0) fail("definition row name");
	if (
		(flags >>> DefinitionFlag.moduleCellShift > 0 &&
			flags & DefinitionFlag.constructor) ||
		(flags & DefinitionFlag.classConstructor && !(flags & DefinitionFlag.constructor)) ||
		(flags & DefinitionFlag.derivedConstructor &&
			!(flags & DefinitionFlag.classConstructor)) ||
		(flags & (DefinitionFlag.async | DefinitionFlag.generator) &&
			flags & DefinitionFlag.constructor) ||
		(flags & DefinitionFlag.sloppy &&
			(!(flags & DefinitionFlag.constructor) || flags & DefinitionFlag.classConstructor))
	)
		fail("definition row flags");
	if (fileLength < 0) fail("definition row file");
	if (
		aliasBytes < 0 ||
		(aliasBytes > 0 && !(flags & DefinitionFlag.workerEntry)) ||
		(flags & DefinitionFlag.poolEntry && !(flags & DefinitionFlag.workerEntry))
	)
		fail("definition row worker entry");
	const padded = (bytes: number) =>
		Math.ceil(bytes / DEFINITION_ALIGNMENT) * DEFINITION_ALIGNMENT;
	const nameBytes = nameLength * (wide + 1);
	const copiedCount = field(DefinitionField.copiedCount);
	const positionCount = field(DefinitionField.positionCount);
	if (copiedCount < 0 || copiedCount > positionCount)
		fail(`${copiedCount} copied positions of ${positionCount}`);
	const texts = padded(nameBytes) + padded(fileLength) + padded(aliasBytes);
	const copiedAt = DEFINITION_HEADER_SIZE + texts;
	if (size !== copiedAt + copiedCount * COPIED_ROW_SIZE)
		fail(
			`definition row of ${size} bytes for a name of ${nameBytes} a file of ${fileLength} and aliases of ${aliasBytes}`,
		);
	const length = field(DefinitionField.length);
	const params = field(DefinitionField.parameterCount);
	if (length < 0 || params < 0 || length > params) fail("definition row counts");
	if (field(DefinitionField.function) !== 0)
		fail("definition row carries a function index");
	if (field(DefinitionField.siteCount) < 0 || field(DefinitionField.keyCount) < 0)
		fail("definition row state counts");
	if (field(DefinitionField.line) < 1 || field(DefinitionField.column) < 0)
		fail("definition row origin");
}

/** A load of a saved register from the frame, directly or through x17. */
function isRestore(instruction: number): boolean {
	const load =
		(instruction & 0xbfc00000) >>> 0 === 0xb9400000 ||
		(instruction & 0xffc00000) >>> 0 === 0xfd400000;
	const base = (instruction >>> 5) & 0x1f;
	return (
		(load && (base === 31 || base === SCRATCH_BASE)) ||
		(instruction & 0xffc003ff) >>> 0 === (0x914003f1 & 0xffc003ff) >>> 0
	);
}

/**
 * The bytes from the frame pointer that a load or store based on it reaches, for
 * the forms that keep the frame pointer, or undefined for any other form.
 */
function framePointerAccess(instruction: number): readonly [number, number] | undefined {
	const pair = (instruction & 0xff800000) >>> 0;
	if (pair === 0xa9000000 || pair === 0x29000000) {
		const scale = pair === 0xa9000000 ? 8 : 4;
		const offset = (((instruction >>> 15) & 0x7f) << 25) >> 25;
		return [offset * scale, offset * scale + 2 * scale];
	}
	const unscaled = (instruction & 0xffa00c00) >>> 0;
	if (unscaled === 0xf8000000 || unscaled === 0xb8000000) {
		const offset = (((instruction >>> 12) & 0x1ff) << 23) >> 23;
		return [offset, offset + (unscaled === 0xf8000000 ? 8 : 4)];
	}
	return undefined;
}

/** Checks the instructions from byte `start` up to `end` of a function `size` bytes long. */
function verifyInstructions(
	view: DataView,
	textOffset: number,
	size: number,
	start: number,
	end: number,
	frame: number,
	fail: (message: string) => never,
): void {
	// Archived objects may begin at an unaligned byte offset in their buffer.
	const codeOffset = view.byteOffset + textOffset;
	const code =
		littleEndian && codeOffset % 4 === 0 && textOffset + size <= view.byteLength
			? new Uint32Array(view.buffer, codeOffset, size / 4)
			: undefined;
	const word = (offset: number) => view.getUint32(textOffset + offset, true);
	// A body that several places of the function enter by a local call has one return, the
	// first after its start. It is a leaf or saves its return address around its one call.
	const bodies = new Set<number>();
	let lastReturn = -1;
	let lastCall = -1;
	const isBodyReturn = (offset: number) => {
		let body = -1;
		for (const start of bodies) if (start <= offset && start > body) body = start;
		if (body <= lastReturn) return false;
		if (lastCall < body) return true;
		return word(lastCall - 4) === STP_FRAME && word(lastCall + 4) === LDP_FRAME;
	};
	let base: number | undefined;
	for (let index = start / 4; index < end / 4; index++) {
		const offset = index * 4;
		const instruction = code ? code[index]! : word(offset);
		const rd = instruction & 0x1f;
		// Code addresses only its frame record through the frame pointer, which keeps
		// the saved frame pointer and return address above it out of reach.
		if (((instruction >>> 25) & 5) === 4 && ((instruction >>> 5) & 0x1f) === 29) {
			const access = framePointerAccess(instruction);
			if (!access || access[0] < FrameRecord.descriptor || access[1] > 0)
				fail(`frame pointer access at ${offset} outside the frame record`);
			continue;
		}
		switch (instructionClasses[instruction >>> 24]) {
			case instructionClass.loadStore:
				if ((instruction & 0x00800000) === 0) {
					const rn = (instruction >>> 5) & 0x1f;
					if (rn === 31 || rn === SCRATCH_BASE) {
						const at =
							((instruction >>> 10) & 0xfff) * 8 +
							(rn === SCRATCH_BASE
								? (base ?? fail(`x17 used at ${offset} without a frame base`))
								: 0);
						if (at + 8 > frame)
							fail(
								`SP-relative access at ${offset} reaches ${at + 8} of a ${frame}-byte frame`,
							);
					}
					continue;
				}
				break;
			case instructionClass.otherLoadStore: {
				const rn = (instruction >>> 5) & 0x1f;
				if (rn === 31 || rn === SCRATCH_BASE) fail(`unbounded frame access at ${offset}`);
				break;
			}
			case instructionClass.branch: {
				const target = decodeLocalBranch(instruction, offset);
				if (target !== undefined && (target < 0 || target >= size || target % 4 !== 0))
					fail(`branch at ${offset} leaves the function`);
				break;
			}
			case instructionClass.call: {
				// The linker fills a call's displacement unless it stays in the function,
				// where it calls a body that nothing falls into.
				const words = (instruction << 6) >> 6;
				if (words === 0) {
					lastCall = offset;
					break;
				}
				const target = offset + words * 4;
				if (target < start || target >= end)
					fail(`call at ${offset} leaves the function`);
				const before = word(target - 4);
				if (before !== RET && (before & 0xfc000000) !== 0x14000000)
					fail(`call at ${offset} enters code at ${target} that other code runs into`);
				bodies.add(target);
				break;
			}
			case instructionClass.pair:
				// A shared body saves its return address around one call. Nothing else runs
				// there, so no access to the frame sees the moved stack pointer.
				if (
					instruction === STP_FRAME &&
					(offset + 8 >= end || !isBl(word(offset + 4)) || word(offset + 8) !== LDP_FRAME)
				)
					fail(`return address saved at ${offset} for more than a call`);
				break;
			case instructionClass.return:
				if (instruction !== RET) break;
				if (isBodyReturn(offset)) {
					lastReturn = offset;
					break;
				}
				lastReturn = offset;
				if (
					offset < 8 ||
					word(offset - 4) !== LDP_FRAME ||
					word(offset - 8) !== MOV_SP_FP
				)
					fail(`return at ${offset} without the epilogue`);
				// Past the prologue a frame record exists, and a stale one could later pass
				// for a C frame at the same address. The epilogue clears it, then restores
				// the saved registers.
				if (frame > 0) {
					let back = offset - 12;
					while (back >= start && isRestore(code ? code[back / 4]! : word(back)))
						back -= 4;
					if (back < start || (code ? code[back / 4]! : word(back)) !== CLEAR_RECORD)
						fail(`return at ${offset} leaves its frame record`);
				}
				break;
			case instructionClass.addSub:
				// Moving SP would invalidate subsequent frame bounds checks.
				if (rd === 31 && instruction !== MOV_SP_FP) fail(`SP written at ${offset}`);
				break;
		}
		if (rd === SCRATCH_BASE) {
			base =
				(instruction & 0xffc003ff) >>> 0 === (0x914003f1 & 0xffc003ff) >>> 0
					? ((instruction >>> 10) & 0xfff) << 12
					: undefined;
		}
	}
}

/**
 * Checks that a set of family objects links: every symbol one of them references is
 * defined by exactly one of them or by the pack, and no symbol is defined twice.
 */
export function verifyLinkSet(
	objects: ReadonlyArray<{ readonly name: string; readonly bytes: Uint8Array }>,
): void {
	const defined = new Map<string, string>();
	const referenced: Array<{ name: string; symbol: string }> = [];
	for (const object of objects) {
		for (const symbol of readMachO(object.bytes).symbols) {
			// A local symbol never resolves a reference from another object.
			if ((symbol.type & 0x0f) === 0x0e) continue;
			if ((symbol.type & 0x0e) === 0x0e) {
				const other = defined.get(symbol.name);
				if (other !== undefined)
					throw new VerificationError(
						object.name,
						`${symbol.name} is also defined by ${other}`,
					);
				defined.set(symbol.name, object.name);
			} else referenced.push({ name: object.name, symbol: symbol.name });
		}
	}
	for (const { name, symbol } of referenced) {
		if (!defined.has(symbol) && !HELPER_SYMBOLS.has(symbol) && symbol !== FRAMES_SYMBOL)
			throw new VerificationError(name, `unresolved symbol ${symbol}`);
	}
}

/**
 * Checks a product's families against each other before anything links: every
 * symbol is defined once, and every reference resolves to a family definition or to
 * `external`, the symbols of link inputs verified by an earlier build. Helper
 * references are not listed by families, so the pack's own symbols need no entry.
 */
export function verifySymbolClosure(
	families: ReadonlyArray<{
		readonly name: string;
		readonly defines: ReadonlyArray<string>;
		readonly references: ReadonlyArray<string>;
	}>,
	external: ReadonlyArray<string> = [],
): void {
	const defined = new Map<string, string>();
	for (const symbol of external) defined.set(symbol, "an earlier build");
	for (const family of families) {
		for (const symbol of family.defines) {
			const other = defined.get(symbol);
			if (other !== undefined)
				throw new VerificationError(family.name, `${symbol} is also defined by ${other}`);
			defined.set(symbol, family.name);
		}
	}
	for (const family of families) {
		for (const symbol of family.references) {
			if (!defined.has(symbol))
				throw new VerificationError(family.name, `unresolved symbol ${symbol}`);
		}
	}
}

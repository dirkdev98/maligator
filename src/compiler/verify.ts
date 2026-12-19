import {
	HELPER_SYMBOLS,
	DEFINITION_SECTION,
	DEFINITION_SEGMENT,
	DEFINITION_SIZE,
} from "./abi.ts";
import { decodeLocalBranch, isAddImm, isAdrp, isBl, RET } from "./arm64.ts";
import { blockOf, definesValue, forEachValueOperand, isTerminator, Op } from "./ir.ts";
import type { FamilyIr } from "./ir.ts";
import { readMachO, relocationsOf, RelocationType } from "./macho.ts";

/**
 * Structural checks between compiler stages. A violation is a compiler defect, not a
 * user error, so it throws a plain Error naming the family and the broken rule; no
 * object is produced from code that failed a check.
 */
export class VerificationError extends Error {
	constructor(subject: string, message: string) {
		super(`verification failed for ${subject}: ${message}`);
		this.name = "VerificationError";
	}
}

/**
 * Checks the SSA contract `ir.ts` describes: blocks own contiguous operations with
 * phis first and one terminator last, every operand names an earlier definition
 * that dominates its use, jumps pass one argument per phi of their target, branches
 * never target a block with phis, and side-table indices are in range.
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

	const phiCount = new Int32Array(ir.blocks);
	for (let block = 0; block < ir.blocks; block++) {
		const start = ir.blockStart[block]!;
		const end = ir.blockStart[block + 1]!;
		if (end <= start) fail(`block ${block} is empty`);
		let inPhis = true;
		for (let index = start; index < end; index++) {
			const op = ir.op[index]!;
			if (op === Op.Phi) {
				if (!inPhis) fail(`v${index}: phi after a non-phi in block ${block}`);
				if (block === 0) fail("the entry block has a phi");
				phiCount[block] = phiCount[block]! + 1;
			} else inPhis = false;
			if (isTerminator(op) !== (index === end - 1))
				fail(`block ${block} must end in exactly one terminator (v${index})`);
		}
	}

	const inRange = (value: number, size: number) =>
		Number.isInteger(value) && value >= 0 && value < size;
	const listInRange = (start: number, count: number) =>
		count >= 0 && start >= 0 && start + count <= ir.operands.length;
	for (let index = 0; index < ir.length; index++) {
		const op = ir.op[index]!;
		const a = ir.a[index]!;
		const b = ir.b[index]!;
		const c = ir.c[index]!;
		switch (op) {
			case Op.Param:
				if (ir.kind === "module" || !inRange(a, Math.max(ir.params, 0)))
					fail(`v${index}: parameter ${a} out of range`);
				if (index >= ir.blockStart[1]!)
					fail(`v${index}: parameter outside the entry block`);
				break;
			case Op.Number:
				if (!inRange(a, ir.constants.length))
					fail(`v${index}: constant ${a} out of range`);
				break;
			case Op.Boolean:
				if (a !== 0 && a !== 1) fail(`v${index}: boolean ${a}`);
				break;
			case Op.Call:
				if (!inRange(a, ir.callees.length)) fail(`v${index}: callee ${a} out of range`);
				break;
			case Op.ConstantRead:
				if (!inRange(a, ir.constantRefs.length))
					fail(`v${index}: constant ref ${a} out of range`);
				break;
			case Op.CaptureRead:
				if (ir.kind !== "closure") fail(`v${index}: capture read outside a closure`);
				if (!inRange(a, ir.bindings.length)) fail(`v${index}: binding ${a} out of range`);
				break;
			case Op.CaptureStore:
				if (ir.kind === "closure") fail(`v${index}: capture store in a closure`);
				if (!inRange(a, ir.bindings.length)) fail(`v${index}: binding ${a} out of range`);
				break;
			case Op.Closure:
				if (ir.kind === "closure") fail(`v${index}: closure created in a closure`);
				if (!inRange(a, ir.closures.length)) fail(`v${index}: closure ${a} out of range`);
				break;
			case Op.Element:
				if (ir.op[a] !== Op.Destructure || !inRange(b, ir.c[a]!))
					fail(`v${index}: element ${b} of v${a}`);
				break;
			case Op.Jump:
				if (!inRange(a, ir.blocks)) fail(`v${index}: jump target ${a}`);
				if (a === 0) fail(`v${index}: jump to the entry block`);
				if (c !== phiCount[a])
					fail(`v${index}: ${c} arguments for ${phiCount[a]} phis of block ${a}`);
				break;
			case Op.Branch:
				if (!inRange(b, ir.blocks) || !inRange(c, ir.blocks) || b === 0 || c === 0)
					fail(`v${index}: branch targets ${b}, ${c}`);
				if (phiCount[b]! > 0 || phiCount[c]! > 0)
					fail(`v${index}: branch into a block with phis`);
				break;
			default:
				break;
		}
		if (
			(op === Op.Call ||
				op === Op.CallValue ||
				op === Op.ConsoleLog ||
				op === Op.Array ||
				op === Op.Jump) &&
			!listInRange(b, c)
		)
			fail(`v${index}: operand list ${b}+${c} out of range`);
		if (op < Op.Param || op > Op.Branch) fail(`v${index}: unknown operation ${op}`);
	}

	// Dominators over the CFG, by the iterative algorithm on reverse postorder.
	const successors = (block: number): Array<number> => {
		const last = ir.blockStart[block + 1]! - 1;
		if (ir.op[last] === Op.Jump) return [ir.a[last]!];
		if (ir.op[last] === Op.Branch) return [ir.b[last]!, ir.c[last]!];
		return [];
	};
	const postorder: Array<number> = [];
	const seen = new Uint8Array(ir.blocks);
	const stack: Array<[number, number]> = [[0, 0]];
	seen[0] = 1;
	while (stack.length > 0) {
		const top = stack[stack.length - 1]!;
		const next = successors(top[0]);
		if (top[1] < next.length) {
			const successor = next[top[1]++]!;
			if (seen[successor] === 0) {
				seen[successor] = 1;
				stack.push([successor, 0]);
			}
		} else {
			postorder.push(top[0]);
			stack.pop();
		}
	}
	if (postorder.length !== ir.blocks) fail("unreachable blocks");
	const rank = new Int32Array(ir.blocks);
	postorder.forEach((block, index) => (rank[block] = index));
	const predecessors: Array<Array<number>> = Array.from({ length: ir.blocks }, () => []);
	for (let block = 0; block < ir.blocks; block++)
		for (const successor of successors(block)) predecessors[successor]!.push(block);
	const idom = new Int32Array(ir.blocks).fill(-1);
	idom[0] = 0;
	const intersect = (left: number, right: number) => {
		while (left !== right) {
			while (rank[left]! < rank[right]!) left = idom[left]!;
			while (rank[right]! < rank[left]!) right = idom[right]!;
		}
		return left;
	};
	for (let changed = true; changed;) {
		changed = false;
		for (let index = postorder.length - 1; index >= 0; index--) {
			const block = postorder[index]!;
			if (block === 0) continue;
			let next = -1;
			for (const predecessor of predecessors[block]!) {
				if (idom[predecessor] === -1) continue;
				next = next === -1 ? predecessor : intersect(predecessor, next);
			}
			if (next !== idom[block]) {
				idom[block] = next;
				changed = true;
			}
		}
	}
	// Each block's interval in a depth-first walk of the dominator tree: a block
	// dominates exactly the blocks whose intervals nest in its own, which answers
	// each use in constant time where walking the idom chain is quadratic.
	const children: Array<Array<number>> = Array.from({ length: ir.blocks }, () => []);
	for (let block = 1; block < ir.blocks; block++) children[idom[block]!]!.push(block);
	const enter = new Int32Array(ir.blocks);
	const leave = new Int32Array(ir.blocks);
	let clock = 0;
	const walk: Array<[number, number]> = [[0, 0]];
	enter[0] = clock++;
	while (walk.length > 0) {
		const top = walk[walk.length - 1]!;
		const child = children[top[0]]![top[1]++];
		if (child === undefined) {
			leave[top[0]] = clock++;
			walk.pop();
		} else {
			enter[child] = clock++;
			walk.push([child, 0]);
		}
	}
	const dominates = (dominator: number, block: number) =>
		enter[dominator]! <= enter[block]! && leave[block]! <= leave[dominator]!;

	const block = blockOf(ir);
	for (let index = 0; index < ir.length; index++) {
		forEachValueOperand(ir, index, (value) => {
			if (!inRange(value, ir.length)) fail(`v${index}: operand v${value} out of range`);
			if (!definesValue(ir.op[value]!))
				fail(`v${index}: operand v${value} defines no value`);
			const definition = block[value]!;
			const use = block[index]!;
			const ok = definition === use ? value < index : dominates(definition, use);
			if (!ok) fail(`v${index}: operand v${value} does not dominate its use`);
		});
	}
}

export interface ObjectExpectation {
	/** The family's symbol, defined at the start of its code. */
	readonly symbol: string;
	/** A closure family's definition row symbol. */
	readonly definition?: string;
	/** Symbols the family may reference besides the pack's helpers. */
	readonly references: ReadonlySet<string>;
	readonly frameSize: number;
}

const STP_FRAME = 0xa9bf7bfd; // stp x29, x30, [sp, #-16]!
const MOV_FP = 0x910003fd; // mov x29, sp
const MOV_SP_FP = 0x910003bf; // mov sp, x29
const LDP_FRAME = 0xa8c17bfd; // ldp x29, x30, [sp], #16
const PROBE = 0xf90003ff; // str xzr, [sp]
const SCRATCH_BASE = 17;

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
	if (image.sections.length !== (expected.definition ? 2 : 1))
		fail(`${image.sections.length} sections`);
	if (
		expected.definition &&
		(data?.segment !== DEFINITION_SEGMENT || data.name !== DEFINITION_SECTION)
	)
		fail("missing the definition section");

	const definedNames = new Set<string>();
	for (const symbol of image.symbols) {
		if ((symbol.type & 0x0e) === 0x0e) {
			definedNames.add(symbol.name);
			if (symbol.name === expected.symbol) {
				if (symbol.section !== 1 || symbol.value !== text!.address)
					fail("family symbol is not at its code");
			} else if (symbol.name === expected.definition) {
				if (symbol.section !== 2 || symbol.value !== data!.address)
					fail("definition symbol is not at its row");
			} else fail(`unexpected defined symbol ${symbol.name}`);
		} else if (
			!HELPER_SYMBOLS.has(symbol.name) &&
			!expected.references.has(symbol.name)
		) {
			fail(`unresolvable reference to ${symbol.name}`);
		}
	}
	if (!definedNames.has(expected.symbol)) fail("family symbol is not defined");
	if (expected.definition && !definedNames.has(expected.definition))
		fail("definition symbol is not defined");

	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const size = text!.size;
	if (size % 4 !== 0 || size === 0) fail(`code size ${size}`);
	const word = (offset: number) => view.getUint32(text!.offset + offset, true);

	const relocations = relocationsOf(image, text!);
	const pageOffsets = new Map<number, string | undefined>();
	for (const relocation of relocations) {
		if (
			relocation.address % 4 !== 0 ||
			relocation.address < 0 ||
			relocation.address >= size
		)
			fail(`relocation at ${relocation.address} is outside the code`);
		if (relocation.symbol === undefined)
			fail(`section relocation at ${relocation.address}`);
		if (relocation.type === RelocationType.pageoff12)
			pageOffsets.set(relocation.address, relocation.symbol);
	}
	for (const relocation of relocations) {
		const instruction = word(relocation.address);
		switch (relocation.type) {
			case RelocationType.branch26:
				if (!isBl(instruction) || !relocation.pcRelative)
					fail(`BRANCH26 at ${relocation.address} is not a BL`);
				break;
			case RelocationType.page21:
				if (!isAdrp(instruction)) fail(`PAGE21 at ${relocation.address} is not an ADRP`);
				if (pageOffsets.get(relocation.address + 4) !== relocation.symbol)
					fail(`PAGE21 at ${relocation.address} has no matching PAGEOFF12`);
				break;
			case RelocationType.pageoff12:
				if (!isAddImm(instruction))
					fail(`PAGEOFF12 at ${relocation.address} is not an ADD`);
				break;
			default:
				fail(`relocation type ${relocation.type} in code`);
		}
	}

	if (data) {
		if (data.size !== DEFINITION_SIZE) fail(`definition row of ${data.size} bytes`);
		const rows = relocationsOf(image, data);
		if (
			rows.length !== 1 ||
			rows[0]!.address !== 0 ||
			rows[0]!.type !== RelocationType.unsigned ||
			rows[0]!.length !== 3 ||
			rows[0]!.symbol !== expected.symbol
		)
			fail("definition row does not point at the family");
		const length = view.getInt32(data.offset + 8, true);
		const params = view.getInt32(data.offset + 12, true);
		if (length < 0 || params < 0) fail("definition row counts");
	}

	// Prologue: frame record, then SP lowered in steps of at most 4 KiB, each probed.
	if (word(0) !== STP_FRAME || word(4) !== MOV_FP)
		fail("prologue does not save the frame record");
	let offset = 8;
	let frame = 0;
	for (;;) {
		const instruction = word(offset);
		if ((instruction & 0xffc003ff) >>> 0 === 0xd14003ff)
			frame += ((instruction >>> 10) & 0xfff) << 12;
		else if ((instruction & 0xffc003ff) >>> 0 === 0xd10003ff)
			frame += (instruction >>> 10) & 0xfff;
		else if (instruction !== PROBE) break;
		offset += 4;
	}
	if (frame !== expected.frameSize)
		fail(`prologue reserves ${frame} bytes, expected ${expected.frameSize}`);
	if (frame % 16 !== 0) fail(`frame size ${frame} breaks 16-byte stack alignment`);
	const prologueEnd = offset;

	let base: number | undefined;
	for (offset = prologueEnd; offset < size; offset += 4) {
		const instruction = word(offset);
		const target = decodeLocalBranch(instruction, offset);
		if (target !== undefined && (target < 0 || target >= size || target % 4 !== 0))
			fail(`branch at ${offset} leaves the function`);
		if (instruction === RET) {
			if (offset < 8 || word(offset - 4) !== LDP_FRAME || word(offset - 8) !== MOV_SP_FP)
				fail(`return at ${offset} without the epilogue`);
		}
		// Any other write to SP would move the frame the checks below assume.
		const writesSp =
			(instruction & 0x1f) === 31 &&
			((instruction & 0x7f000000) >>> 0 === 0x11000000 ||
				(instruction & 0x7f000000) >>> 0 === 0x51000000);
		if (writesSp && instruction !== MOV_SP_FP) fail(`SP written at ${offset}`);
		const isLoadStore =
			(instruction & 0xff800000) >>> 0 === 0xf9000000 ||
			(instruction & 0xffc00000) >>> 0 === 0xf9400000;
		const rn = (instruction >>> 5) & 0x1f;
		if (isLoadStore && (rn === 31 || rn === SCRATCH_BASE)) {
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
		if (
			(instruction & 0xffc003ff) >>> 0 === (0x914003f1 & 0xffc003ff) >>> 0 &&
			(instruction & 0x1f) === SCRATCH_BASE
		)
			base = ((instruction >>> 10) & 0xfff) << 12;
		else if ((instruction & 0x1f) === SCRATCH_BASE && !isLoadStore) base = undefined;
	}
}

/**
 * Checks that a set of family objects links: every symbol one of them references is
 * defined by exactly one of them or is a pack helper, and no symbol is defined twice.
 */
export function verifyLinkSet(
	objects: ReadonlyArray<{ readonly name: string; readonly bytes: Uint8Array }>,
): void {
	const defined = new Map<string, string>();
	const referenced: Array<{ name: string; symbol: string }> = [];
	for (const object of objects) {
		for (const symbol of readMachO(object.bytes).symbols) {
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
		if (!defined.has(symbol) && !HELPER_SYMBOLS.has(symbol))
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

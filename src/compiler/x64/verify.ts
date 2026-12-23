import {
	DefinitionField,
	FrameRecord,
	FRAMES_SYMBOL,
	HELPER_SYMBOLS,
	POSITION_LIMIT,
	POSITION_ROW_SIZE,
	SITE_SYMBOL,
} from "../abi.ts";
import { VerificationError } from "../verify-ssa.ts";
import { rowPointers, verifyDefinitionRow } from "../verify.ts";
import type { RowTargets } from "../verify.ts";
import { decode, Opcode, RBP, RBX, RDI, RDX, RAX, RIP, RSP } from "./assembler.ts";
import type { Decoded } from "./assembler.ts";
import {
	elfSymbol,
	readElf,
	RelocationType,
	SectionType,
	SymbolBinding,
	SymbolType,
} from "./elf.ts";

export interface X64ObjectExpectation {
	/** The family's ELF symbol, defined at the start of its code. */
	readonly symbol: string;
	/** The family's definition row symbol and section. */
	readonly definition: { readonly symbol: string; readonly section: string };
	/** The definition rows its own points at. */
	readonly rows?: RowTargets;
	/** The size of the family's site section, when it has one. */
	readonly sites?: number;
	/** ELF symbols the family may reference besides the pack's helpers. */
	readonly references: ReadonlySet<string>;
	readonly frameSize: number;
	/** Frame offset of the saved rbx. */
	readonly savedRbx: number;
	/** Whether the entry takes its seventh System V argument from the caller stack. */
	readonly incomingCallee: boolean;
	/** Whether the entry takes its eighth System V argument from the caller stack. */
	readonly incomingEntryState: boolean;
}

const ELF_HELPERS: ReadonlySet<string> = new Set(
	[...HELPER_SYMBOLS, FRAMES_SYMBOL].map(elfSymbol),
);
const INT3 = 0xcc;
const SITES = elfSymbol(SITE_SYMBOL);
const CALLEE_SAVED = [RBX, RBP, 12, 13, 14, 15];

/** The classic ALU opcodes: `op r/m, r` at 8·op+0/1 and `op r, r/m` at 8·op+3. */
const isAlu = (opcode: number) =>
	opcode < 0x40 && (opcode & 7) !== 2 && (opcode & 7) <= 3;
const ALU_CMP = 7;

/** Whether an instruction writes its ModRM.rm operand. */
function writesRm(instruction: Decoded): boolean {
	const { opcode, reg, prefix } = instruction;
	const digit = reg & 7;
	if (isAlu(opcode)) return (opcode & 7) <= 1 && opcode >> 3 !== ALU_CMP;
	switch (opcode) {
		case 0x88:
		case 0x89:
		case 0xc1:
		case 0xd3:
		case 0xc6:
		case 0xc7:
			return true;
		case 0x80:
		case 0x81:
		case 0x83:
			return digit !== ALU_CMP;
		case 0xf7:
			return digit === 2 || digit === 3;
		case 0x0fba:
			return digit >= 5;
		case 0x0f7e:
			return prefix === 0x66;
		default:
			return opcode >= 0x0f90 && opcode <= 0x0f9f;
	}
}

/** Whether an instruction writes the general register in ModRM.reg. */
function writesReg(instruction: Decoded): boolean {
	const { opcode, prefix } = instruction;
	if (isAlu(opcode)) return (opcode & 7) === 3 && opcode >> 3 !== ALU_CMP;
	switch (opcode) {
		case 0x8b:
		case 0x8d:
		case 0x0faf:
		case 0x0fb6:
			return true;
		case 0x0f2c:
			return prefix === 0xf2;
		default:
			return opcode >= 0x0f40 && opcode <= 0x0f4f;
	}
}

/** The general registers an instruction writes, besides through a call. */
function writtenRegisters(instruction: Decoded): Array<number> {
	const { opcode, rm, reg } = instruction;
	if (opcode === 0xb8 || opcode === Opcode.pop) return [reg];
	if (opcode === 0x99) return [RDX];
	if (opcode === 0xf7 && (reg & 7) === 7) return [RAX, RDX];
	if (opcode === Opcode.leave) return [RSP, RBP];
	const written: Array<number> = [];
	if (rm >= 0 && writesRm(instruction)) written.push(rm);
	if (writesReg(instruction)) written.push(reg);
	return written;
}

/**
 * Checks one emitted x86-64 family object: its sections and symbols, that every
 * relocation sits in the displacement of the instruction its type names and refers
 * to an allowed symbol, that the code decodes into whole instructions whose branches
 * stay inside the function, that the frame keeps RSP 16-byte aligned and is entered
 * and left only through the fixed prologue and epilogue, that every RSP-relative
 * access stays in the frame, and that the only callee-saved register the code
 * writes besides the frame pointer is rbx, saved first and restored before every
 * return.
 */
export function verifyX64Object(bytes: Uint8Array, expected: X64ObjectExpectation): void {
	const fail = (message: string): never => {
		throw new VerificationError(expected.symbol, message);
	};
	const image = readElf(bytes);
	if (image.type !== 1 || image.machine !== 62) fail("not an x86-64 relocatable object");
	const sections = image.sections;
	const text = sections[1];
	if (!text || text.name !== ".text" || text.type !== SectionType.progbits)
		fail("first section is not .text");
	const data = sections.find((section) => section.name === expected.definition.section);
	if (!data) return fail("missing the definition section");
	const row = image.content(data);
	const rowView = new DataView(row.buffer, row.byteOffset, row.byteLength);
	if (row.length < DefinitionField.column + 4) fail("definition row is truncated");
	const field = (offset: number) => rowView.getInt32(offset, true);
	verifyDefinitionRow(field, row.length, fail);
	// The instructions end where the position table starts, and the table ends the text.
	const codeSize = field(DefinitionField.positions);
	const positionCount = field(DefinitionField.positionCount);
	if (codeSize <= 0 || positionCount < 0)
		fail(`code size ${codeSize} with ${positionCount} positions`);
	if (text!.size !== codeSize + positionCount * POSITION_ROW_SIZE)
		fail(
			`text of ${text!.size} bytes for ${codeSize} of code and ${positionCount} positions`,
		);
	const sites = sections.find((section) => section.name === ".data");
	if ((expected.sites === undefined) !== (sites === undefined))
		fail("site section presence");
	if (sites && sites.size !== expected.sites) fail(`site section of ${sites.size} bytes`);
	if (sites && image.relocations(sites.index).length > 0)
		fail("relocations in the site section");
	if (
		!sections.some((section) => section.name === ".note.GNU-stack" && section.flags === 0)
	)
		fail("no non-executable stack note");

	const defined = new Set<string>();
	image.symbols.forEach((symbol, index) => {
		if (index === 0) return;
		const local = symbol.binding === SymbolBinding.local;
		if (index < image.firstGlobal !== local) fail(`symbol ${symbol.name} out of order`);
		if (symbol.section === 0) {
			if (local) fail(`undefined local ${symbol.name}`);
			if (!ELF_HELPERS.has(symbol.name) && !expected.references.has(symbol.name))
				fail(`unresolvable reference to ${symbol.name}`);
			return;
		}
		defined.add(symbol.name);
		if (symbol.name === expected.symbol) {
			if (
				local ||
				symbol.type !== SymbolType.function ||
				symbol.section !== text!.index ||
				symbol.value !== 0 ||
				symbol.size !== codeSize
			)
				fail("family symbol does not cover its code");
		} else if (symbol.name === expected.definition.symbol) {
			if (local || symbol.section !== data.index || symbol.value !== 0)
				fail("definition symbol is not at its row");
		} else if (symbol.name === SITES && sites) {
			if (!local || symbol.section !== sites.index || symbol.value !== 0)
				fail("site symbol is not a local symbol at its section");
		} else fail(`unexpected defined symbol ${symbol.name}`);
	});
	if (!defined.has(expected.symbol)) fail("family symbol is not defined");
	if (sites && !defined.has(SITES)) fail("site symbol is not defined");
	if (!defined.has(expected.definition.symbol)) fail("definition symbol is not defined");
	const pointers = rowPointers(row.length, expected.symbol, expected.rows);
	const rows = image.relocations(data.index);
	if (
		rows.length !== pointers.length ||
		pointers.some(
			({ offset, symbol }, index) =>
				rows[index]!.offset !== offset ||
				rows[index]!.type !== RelocationType.abs64 ||
				rows[index]!.addend !== 0 ||
				rows[index]!.symbol.name !== symbol,
		)
	)
		fail("definition row does not point at the family and the rows it names");

	const textBytes = image.content(text!);
	const table = new DataView(
		textBytes.buffer,
		textBytes.byteOffset + codeSize,
		textBytes.length - codeSize,
	);
	for (let entry = 0; entry < positionCount; entry++) {
		const line = table.getInt32(entry * POSITION_ROW_SIZE, true);
		const column = table.getInt32(entry * POSITION_ROW_SIZE + 4, true);
		if (line < 0 || line > POSITION_LIMIT || column < 1 || column > POSITION_LIMIT)
			fail(`position row ${entry} is ${line}:${column}`);
	}
	const code = textBytes.subarray(0, codeSize);
	const instructions: Array<{ at: number; instruction: Decoded }> = [];
	const starts = new Set<number>();
	for (let at = 0; at < code.length;) {
		// Padding up to the table, which no branch reaches.
		if (code[at] === INT3) {
			if (code.length - at >= 8 || code.subarray(at).some((byte) => byte !== INT3))
				fail(`padding at ${at} is not a run of int3 before the table`);
			break;
		}
		let instruction: Decoded;
		try {
			instruction = decode(code, at);
		} catch (error) {
			return fail(error instanceof Error ? error.message : String(error));
		}
		instructions.push({ at, instruction });
		starts.add(at);
		at += instruction.length;
	}

	const relocated = new Map<number, number>();
	for (const relocation of image.relocations(text!.index)) {
		if (relocation.offset < 0 || relocation.offset + 4 > codeSize)
			fail(`relocation at ${relocation.offset} is outside the code`);
		relocated.set(relocation.offset, relocation.type);
		const name = relocation.symbol.name;
		if (relocation.type === RelocationType.plt32) {
			if (relocation.addend !== -4)
				fail(`PLT32 at ${relocation.offset} has addend ${relocation.addend}`);
			if (
				name === SITES ||
				name === elfSymbol(FRAMES_SYMBOL) ||
				name === expected.definition.symbol
			)
				fail(`call into data at ${relocation.offset}`);
		} else if (relocation.type === RelocationType.pc32) {
			const isSite = name === SITES;
			const limit = isSite ? (expected.sites ?? 0) : 0;
			if (relocation.addend + 4 < 0 || relocation.addend + 4 > limit)
				fail(`PC32 at ${relocation.offset} points outside ${name}`);
		} else fail(`relocation type ${relocation.type} in code`);
	}
	const seen = new Set<number>();
	for (const { at, instruction } of instructions) {
		const field = instruction.displacementAt;
		if (field < 0) continue;
		const type = relocated.get(field);
		if (instruction.opcode === Opcode.call) {
			if (type !== RelocationType.plt32) fail(`call at ${at} has no PLT32 relocation`);
		} else if (instruction.memory?.base === RIP) {
			if (instruction.opcode !== Opcode.lea || type !== RelocationType.pc32)
				fail(`RIP-relative operand at ${at} is not a relocated LEA`);
		} else if (type !== undefined) fail(`relocation inside a branch at ${at}`);
		if (type !== undefined) seen.add(field);
		if (
			instruction.target >= 0 &&
			instruction.opcode !== Opcode.call &&
			!starts.has(instruction.target)
		)
			fail(`branch at ${at} leaves the function or splits an instruction`);
	}
	if (seen.size !== relocated.size)
		fail("a relocation is not on an instruction's displacement");

	// Prologue: push rbp, mov rbp, rsp, an optional check that a large frame fits,
	// then RSP lowered in steps, each probed when the frame spans several pages.
	const isSubRsp = (instruction: Decoded) =>
		(instruction.opcode === Opcode.aluImm32 || instruction.opcode === Opcode.aluImm8) &&
		instruction.rm === RSP &&
		(instruction.reg & 7) === 5;
	const [push, frame] = instructions;
	if (
		push?.instruction.opcode !== Opcode.push ||
		push.instruction.reg !== RBP ||
		frame?.instruction.opcode !== Opcode.movStore ||
		frame.instruction.rm !== RBP ||
		frame.instruction.reg !== RSP
	)
		fail("prologue does not set up the frame pointer");
	let index = 2;
	while (index < instructions.length && !isSubRsp(instructions[index]!.instruction))
		index++;
	let reserved = 0;
	for (; index < instructions.length; index++) {
		const { instruction } = instructions[index]!;
		if (isSubRsp(instruction)) reserved += instruction.immediate;
		else if (
			!(
				instruction.opcode === Opcode.movImm32 &&
				instruction.memory?.base === RSP &&
				instruction.memory.disp === 0
			)
		)
			break;
	}
	if (reserved !== expected.frameSize)
		fail(`prologue reserves ${reserved} bytes, expected ${expected.frameSize}`);
	// The return address and the saved RBP leave RSP 16-byte aligned for a frame of 16n.
	if (reserved % 16 !== 0) fail(`frame size ${reserved} breaks 16-byte stack alignment`);
	const body = index;
	const save = instructions[body]?.instruction;
	if (
		save?.opcode !== Opcode.movStore ||
		save.reg !== RBX ||
		save.memory?.base !== RSP ||
		save.memory.disp !== expected.savedRbx
	)
		fail("rbx is not saved first");
	const vm = instructions[body + 1]?.instruction;
	if (vm?.opcode !== Opcode.movStore || vm.rm !== RBX || vm.reg !== RDI)
		fail("rbx does not take the VM");

	const isRestore = (instruction: Decoded | undefined) =>
		instruction?.opcode === Opcode.movLoad &&
		instruction.reg === RBX &&
		instruction.memory?.base === RSP &&
		instruction.memory.disp === expected.savedRbx;
	let calleeLoads = 0;
	let entryStateLoads = 0;
	for (let entry = 2; entry < instructions.length; entry++) {
		const { at, instruction } = instructions[entry]!;
		const inPrologue = entry < body + 2;
		if (instruction.opcode === Opcode.ret) {
			if (instructions[entry - 1]?.instruction.opcode !== Opcode.leave)
				fail(`return at ${at} without the epilogue`);
			continue;
		}
		if (instruction.opcode === Opcode.leave) {
			// Before rbx is saved, only the large-frame check returns, and no frame record
			// exists yet. After it, a stale record could later pass for a C frame at the
			// same address, so the epilogue clears it first.
			if (!inPrologue && !isRestore(instructions[entry - 1]?.instruction))
				fail(`epilogue at ${at} does not restore rbx`);
			const clear = instructions[entry - 2]?.instruction;
			if (
				!inPrologue &&
				!(
					clear?.opcode === Opcode.movImm32 &&
					clear.w &&
					clear.memory?.base === RBP &&
					clear.memory.disp === FrameRecord.descriptor &&
					clear.immediate === 0
				)
			)
				fail(`epilogue at ${at} leaves its frame record`);
			continue;
		}
		const base = instruction.memory?.base;
		// RBP addresses the frame record and the incoming seventh and eighth
		// arguments. The saved frame pointer and return address between them stay
		// inaccessible.
		if (base === RBP) {
			const disp = instruction.memory!.disp;
			const store =
				instruction.opcode === Opcode.movStore || instruction.opcode === Opcode.movImm32;
			const incoming =
				instruction.opcode === Opcode.movLoad && instruction.w && instruction.reg === RAX;
			if (incoming && expected.incomingCallee && disp === 16) calleeLoads++;
			else if (incoming && expected.incomingEntryState && disp === 24) entryStateLoads++;
			else if (
				!store ||
				disp < FrameRecord.descriptor ||
				disp + (instruction.w ? 8 : 4) > 0
			)
				fail(`frame pointer access at ${at} outside the frame record`);
		}
		if (!inPrologue && base === RSP) {
			const disp = instruction.memory!.disp;
			if (disp < 0 || disp + 8 > expected.frameSize)
				fail(
					`RSP-relative access at ${at} reaches ${disp + 8} of a ${expected.frameSize}-byte frame`,
				);
		}
		for (const register of writtenRegisters(instruction)) {
			if (register === RSP && !(inPrologue && isSubRsp(instruction)))
				fail(`RSP written at ${at}`);
			if (register === RBX && !(entry === body + 1 || isRestore(instruction)))
				fail(`rbx written at ${at}`);
			if (CALLEE_SAVED.includes(register) && register !== RBX && register !== RSP)
				fail(`callee-saved register ${register} written at ${at}`);
		}
		if (
			isRestore(instruction) &&
			instructions[entry + 1]?.instruction.opcode !== Opcode.leave
		)
			fail(`rbx restored at ${at} outside an epilogue`);
	}
	if (calleeLoads !== Number(expected.incomingCallee)) fail("incoming callee load");
	if (entryStateLoads !== Number(expected.incomingEntryState))
		fail("incoming entry state load");
}

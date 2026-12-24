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
import { InstructionDecoder, Opcode, RBP, RBX, RDI, RAX, RIP, RSP } from "./assembler.ts";
import {
	ElfTables,
	elfSymbol,
	EM_X86_64,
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

/** The classic ALU opcodes: `op r/m, r` at 8·op+0/1 and `op r, r/m` at 8·op+3. */
const isAlu = (opcode: number) =>
	opcode < 0x40 && (opcode & 7) !== 2 && (opcode & 7) <= 3;
const ALU_CMP = 7;

/** Whether an instruction writes its ModRM.rm operand. */
function writesRm(opcode: number, reg: number, prefix: number): boolean {
	const digit = reg & 7;
	if (isAlu(opcode)) return (opcode & 7) <= 1 && opcode >> 3 !== ALU_CMP;
	switch (opcode) {
		case 0x87:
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
function writesReg(opcode: number, prefix: number): boolean {
	if (isAlu(opcode)) return (opcode & 7) === 3 && opcode >> 3 !== ALU_CMP;
	switch (opcode) {
		case 0x63:
		case 0x69:
		case 0x6b:
		case 0x87:
		case 0x8b:
		case 0x8d:
		case 0x0faf:
		case 0x0fb6:
		case 0x0fb7:
		case 0x0fbe:
		case 0x0fbf:
			return true;
		case 0x0f2c:
			return prefix === 0xf2;
		default:
			return opcode >= 0x0f40 && opcode <= 0x0f4f;
	}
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
	const image = new ElfTables(bytes);
	if (image.type !== 1 || image.machine !== EM_X86_64)
		fail("not an x86-64 relocatable object");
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
	if (sites) {
		let hasRelocations = false;
		image.forEachRelocation(sites.index, () => {
			hasRelocations = true;
		});
		if (hasRelocations) fail("relocations in the site section");
	}
	if (
		!sections.some((section) => section.name === ".note.GNU-stack" && section.flags === 0)
	)
		fail("no non-executable stack note");

	let hasFamily = false;
	let hasDefinition = false;
	let hasSites = false;
	for (let index = 1; index < image.symbolCount; index++) {
		const name = image.symbolName(index);
		const info = image.symbolInfo(index);
		const local = info >>> 4 === SymbolBinding.local;
		const section = image.symbolSection(index);
		if (index < image.firstGlobal !== local) fail(`symbol ${name} out of order`);
		if (section === 0) {
			if (local) fail(`undefined local ${name}`);
			if (!ELF_HELPERS.has(name) && !expected.references.has(name))
				fail(`unresolvable reference to ${name}`);
			continue;
		}
		if (name === expected.symbol) {
			if (
				local ||
				(info & 0xf) !== SymbolType.function ||
				section !== text!.index ||
				image.symbolValue(index) !== 0 ||
				image.symbolSize(index) !== codeSize
			)
				fail("family symbol does not cover its code");
			hasFamily = true;
		} else if (name === expected.definition.symbol) {
			if (local || section !== data.index || image.symbolValue(index) !== 0)
				fail("definition symbol is not at its row");
			hasDefinition = true;
		} else if (name === SITES && sites) {
			if (!local || section !== sites.index || image.symbolValue(index) !== 0)
				fail("site symbol is not a local symbol at its section");
			hasSites = true;
		} else fail(`unexpected defined symbol ${name}`);
	}
	if (!hasFamily) fail("family symbol is not defined");
	if (sites && !hasSites) fail("site symbol is not defined");
	if (!hasDefinition) fail("definition symbol is not defined");
	const pointers = rowPointers(row.length, expected.symbol, expected.rows);
	let pointerIndex = 0;
	let wrongPointer = false;
	image.forEachRelocation(data.index, (offset, name, type, addend) => {
		const pointer = pointers[pointerIndex++];
		if (
			pointer === undefined ||
			offset !== pointer.offset ||
			type !== RelocationType.abs64 ||
			addend !== 0 ||
			name !== pointer.symbol
		)
			wrongPointer = true;
	});
	if (wrongPointer || pointerIndex !== pointers.length)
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
	verifyCode(textBytes.subarray(0, codeSize), image, text!.index, expected, fail);
}

const PROTECTED = (1 << RSP) | (1 << RBX) | (1 << RBP) | (15 << 12);
const FRAMES = elfSymbol(FRAMES_SYMBOL);

function subRsp(opcode: number, rm: number, reg: number): boolean {
	return (
		rm === RSP &&
		(reg & 7) === 5 &&
		(opcode === Opcode.aluImm32 || opcode === Opcode.aluImm8)
	);
}

const FramePhase = { beforeReserve: 0, reserve: 1, setVm: 2, body: 3 } as const;

class FrameCheck {
	readonly #frameSize: number;
	readonly #savedRbx: number;
	readonly #incomingCallee: boolean;
	readonly #incomingEntryState: boolean;
	#phase: number = FramePhase.beforeReserve;
	#reserved = 0;
	#prologueError: string | undefined;
	#bodyError: string | undefined;
	#calleeLoads = 0;
	#entryStateLoads = 0;
	#previousOpcode = -1;
	#restoreAt = -1;
	#previousCleared = false;
	#clearedBeforeRestore = false;

	constructor(expected: X64ObjectExpectation) {
		this.#frameSize = expected.frameSize;
		this.#savedRbx = expected.savedRbx;
		this.#incomingCallee = expected.incomingCallee;
		this.#incomingEntryState = expected.incomingEntryState;
	}

	#reserveError(): string | undefined {
		const reserved = this.#reserved;
		if (reserved !== this.#frameSize)
			return `prologue reserves ${reserved} bytes, expected ${this.#frameSize}`;
		if (reserved % 16 !== 0)
			return `frame size ${reserved} breaks 16-byte stack alignment`;
	}

	check(at: number, entry: number, instruction: InstructionDecoder): void {
		const { opcode, rm, reg, base, disp, immediate, w, prefix } = instruction;
		if (entry < 2) {
			if (
				entry === 0
					? opcode !== Opcode.push || reg !== RBP
					: opcode !== Opcode.movStore || rm !== RBP || reg !== RSP
			)
				this.#prologueError = "prologue does not set up the frame pointer";
			this.#previousOpcode = opcode;
			return;
		}

		const phase = this.#phase;
		const inPrologue = phase !== FramePhase.body;
		const isSubRsp = inPrologue && subRsp(opcode, rm, reg);
		if (phase <= FramePhase.reserve) {
			if (isSubRsp) {
				this.#phase = FramePhase.reserve;
				this.#reserved += immediate;
			} else if (
				phase === FramePhase.reserve &&
				!(opcode === Opcode.movImm32 && base === RSP && disp === 0)
			) {
				this.#prologueError ??= this.#reserveError();
				if (
					opcode !== Opcode.movStore ||
					reg !== RBX ||
					base !== RSP ||
					disp !== this.#savedRbx
				)
					this.#prologueError ??= "rbx is not saved first";
				this.#phase = FramePhase.setVm;
			}
		} else if (phase === FramePhase.setVm) {
			if (opcode !== Opcode.movStore || rm !== RBX || reg !== RDI)
				this.#prologueError ??= "rbx does not take the VM";
			this.#phase = FramePhase.body;
		}
		if (this.#prologueError !== undefined || this.#bodyError !== undefined) return;

		// Defer the restore's check until its successor is decoded, so the error
		// belongs to the restore even when that successor also violates a rule.
		if (this.#restoreAt >= 0 && opcode !== Opcode.leave) {
			this.#bodyError = `rbx restored at ${this.#restoreAt} outside an epilogue`;
			return;
		}
		const restoresRbx =
			opcode === Opcode.movLoad && reg === RBX && base === RSP && disp === this.#savedRbx;
		if (opcode === Opcode.ret) {
			if (this.#previousOpcode !== Opcode.leave)
				this.#bodyError = `return at ${at} without the epilogue`;
		} else if (opcode === Opcode.leave) {
			// A large frame may return before the frame exists. Every other
			// epilogue clears its record so a later C frame cannot inherit it.
			if (!inPrologue && this.#restoreAt < 0)
				this.#bodyError = `epilogue at ${at} does not restore rbx`;
			else if (!inPrologue && !this.#clearedBeforeRestore)
				this.#bodyError = `epilogue at ${at} leaves its frame record`;
		} else {
			if (base === RBP) {
				const store = opcode === Opcode.movStore || opcode === Opcode.movImm32;
				const incoming = opcode === Opcode.movLoad && w && reg === RAX;
				if (incoming && this.#incomingCallee && disp === 16) this.#calleeLoads++;
				else if (incoming && this.#incomingEntryState && disp === 24)
					this.#entryStateLoads++;
				else if (!store || disp < FrameRecord.descriptor || disp + (w ? 8 : 4) > 0) {
					this.#bodyError = `frame pointer access at ${at} outside the frame record`;
					return;
				}
			}
			if (!inPrologue && base === RSP && (disp < 0 || disp + 8 > this.#frameSize)) {
				this.#bodyError = `RSP-relative access at ${at} reaches ${disp + 8} of a ${this.#frameSize}-byte frame`;
				return;
			}

			// CDQ/CQO and IDIV only write volatile registers. LEAVE was checked
			// above. The remaining forms write at most one general register.
			let written = -1;
			if (rm >= 0 && PROTECTED & (1 << rm) && writesRm(opcode, reg, prefix)) written = rm;
			else if (
				PROTECTED & (1 << reg) &&
				(opcode === 0xb8 || opcode === Opcode.pop || writesReg(opcode, prefix))
			)
				written = reg;
			if (written === RSP && !isSubRsp) this.#bodyError = `RSP written at ${at}`;
			else if (written === RBX && phase !== FramePhase.setVm && !restoresRbx)
				this.#bodyError = `rbx written at ${at}`;
			else if (written >= 0 && written !== RSP && written !== RBX)
				this.#bodyError = `callee-saved register ${written} written at ${at}`;
		}
		this.#previousOpcode = opcode;
		this.#restoreAt = restoresRbx ? at : -1;
		this.#clearedBeforeRestore = this.#previousCleared;
		this.#previousCleared =
			opcode === Opcode.movImm32 &&
			w &&
			base === RBP &&
			disp === FrameRecord.descriptor &&
			immediate === 0;
	}

	finish(instructionCount: number, fail: (message: string) => never): void {
		if (instructionCount < 2) fail("prologue does not set up the frame pointer");
		if (this.#prologueError !== undefined) fail(this.#prologueError);
		if (this.#phase <= FramePhase.reserve)
			fail(this.#reserveError() ?? "rbx is not saved first");
		if (this.#phase === FramePhase.setVm) fail("rbx does not take the VM");
		if (this.#bodyError !== undefined) fail(this.#bodyError);
		if (this.#restoreAt >= 0)
			fail(`rbx restored at ${this.#restoreAt} outside an epilogue`);
		if (this.#calleeLoads !== Number(this.#incomingCallee)) fail("incoming callee load");
		if (this.#entryStateLoads !== Number(this.#incomingEntryState))
			fail("incoming entry state load");
	}
}

function verifyCode(
	code: Uint8Array,
	image: ElfTables,
	textIndex: number,
	expected: X64ObjectExpectation,
	fail: (message: string) => never,
): void {
	const relocated = new Uint8Array(code.length);
	let relocationCount = 0;
	let unreadableRelocations: { readonly error: unknown } | undefined;
	let relocationError: string | undefined;
	try {
		image.forEachRelocation(textIndex, (offset, name, type, addend) => {
			// The entire table must be readable before reporting a misplaced row.
			if (relocationError !== undefined) return;
			if (offset < 0 || offset + 4 > code.length) {
				relocationError = `relocation at ${offset} is outside the code`;
				return;
			}
			if (type === RelocationType.plt32) {
				if (addend !== -4) relocationError = `PLT32 at ${offset} has addend ${addend}`;
				else if (name === SITES || name === FRAMES || name === expected.definition.symbol)
					relocationError = `call into data at ${offset}`;
			} else if (type === RelocationType.pc32) {
				const limit = name === SITES ? (expected.sites ?? 0) : 0;
				if (addend + 4 < 0 || addend + 4 > limit)
					relocationError = `PC32 at ${offset} points outside ${name}`;
			} else relocationError = `relocation type ${type} in code`;
			if (relocationError !== undefined) return;
			if (relocated[offset] === 0) relocationCount++;
			relocated[offset] = type;
		});
	} catch (error) {
		unreadableRelocations = { error };
	}

	const starts = new Uint32Array(Math.ceil(code.length / 32));
	const branches: Array<number> = [];
	const decoder = new InstructionDecoder(code);
	const frame = new FrameCheck(expected);
	let count = 0;
	let linked = 0;
	let linkError: string | undefined;
	for (let at = 0; at < code.length; count++) {
		// Padding up to the table, which no branch reaches.
		if (code[at] === INT3) {
			if (code.length - at >= 8)
				fail(`padding at ${at} is not a run of int3 before the table`);
			for (let padding = at + 1; padding < code.length; padding++)
				if (code[padding] !== INT3)
					fail(`padding at ${at} is not a run of int3 before the table`);
			break;
		}
		let next: number;
		try {
			next = decoder.read(at);
		} catch (error) {
			return fail(error instanceof Error ? error.message : String(error));
		}
		const word = at >>> 5;
		starts[word] = starts[word]! | (1 << (at & 31));
		const field = decoder.displacementAt;
		if (field >= 0 && linkError === undefined) {
			const type = relocated[field]!;
			if (decoder.opcode === Opcode.call) {
				if (type !== RelocationType.plt32)
					linkError = `call at ${at} has no PLT32 relocation`;
			} else if (decoder.base === RIP) {
				if (decoder.opcode !== Opcode.lea || type !== RelocationType.pc32)
					linkError = `RIP-relative operand at ${at} is not a relocated LEA`;
			} else if (type !== 0) linkError = `relocation inside a branch at ${at}`;
			if (
				linkError === undefined &&
				decoder.base !== RIP &&
				decoder.opcode !== Opcode.call
			)
				branches.push(at, decoder.target);
			if (type !== 0) linked++;
		}
		frame.check(at, count, decoder);
		at = next;
	}
	// Report decoding, relocation and frame errors in that order. Branch
	// targets need all starts, so only branch offsets and targets survive the walk.
	if (unreadableRelocations !== undefined) throw unreadableRelocations.error;
	if (relocationError !== undefined) fail(relocationError);
	for (let index = 0; index < branches.length; index += 2) {
		const target = branches[index + 1]!;
		if (
			target < 0 ||
			target >= code.length ||
			(starts[target >>> 5]! & (1 << (target & 31))) === 0
		)
			fail(`branch at ${branches[index]!} leaves the function or splits an instruction`);
	}
	if (linkError !== undefined) fail(linkError);
	if (linked !== relocationCount)
		fail("a relocation is not on an instruction's displacement");
	frame.finish(count, fail);
}

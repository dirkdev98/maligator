import { DefinitionField, SITE_SYMBOL } from "../abi.ts";
import { X64_DIRECT_ENTRY } from "../direct-entry.ts";
import {
	ELF_PATH_SECTION,
	ELF_PATH_SYMBOL,
	ElfTables,
	elfSymbol,
	EM_X86_64,
	RelocationType,
	SectionFlag,
	SectionType,
	SymbolBinding,
	SymbolType,
} from "../elf.ts";
import { isLayoutSymbol } from "../layout-symbols.ts";
import { verifyPositions } from "../positions.ts";
import type { ReturnPosition } from "../positions.ts";
import { HELPER_SYMBOLS } from "../runtime-symbols.ts";
import { VerificationError } from "../verify-ssa.ts";
import { rowPointers, verifyDefinitionRow } from "../verify.ts";
import type { RowTargets } from "../verify.ts";
import {
	INT3,
	InstructionDecoder,
	Opcode,
	R8,
	R9,
	R13,
	RAX,
	RBP,
	RBX,
	RCX,
	RDI,
	RDX,
	RIP,
	RSI,
	RSP,
	UNARY,
} from "./assembler.ts";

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
	/** The definition rows among `references`: data, which no code calls. */
	readonly referencedRows?: ReadonlySet<string>;
	readonly entryAdapter?: number;
	readonly frameSize: number;
}

const ELF_HELPERS: ReadonlySet<string> = new Set([...HELPER_SYMBOLS].map(elfSymbol));
const SITES = elfSymbol(SITE_SYMBOL);
/** A PC32 whose symbol and addend point to where the family's own row says its state is. */
const STATE_READ = 0xff;

const ALU_ADD = 0;
const ALU_SUB = 5;
const ALU_CMP = 7;

/** Whether an instruction writes its ModRM.rm operand. */
function writesRm(opcode: number, reg: number, prefix: number): boolean {
	const digit = reg & 7;
	// The ALU forms `op r/m, r` are at 8·op+1.
	if (opcode < 0x40 && (opcode & 7) === 1) return opcode >> 3 !== ALU_CMP;
	switch (opcode) {
		case 0x88:
		case 0x89:
		case 0xc1:
		case 0xd3:
		case 0xc7:
			return true;
		case 0x80:
		case 0x81:
		case 0x83:
			return digit !== ALU_CMP;
		case 0xf7:
			return digit === 2 || digit === 3;
		case 0x0f7e:
			return prefix === 0x66;
		default:
			return opcode >= 0x0f90 && opcode <= 0x0f9f;
	}
}

/** Whether an instruction writes the general register in ModRM.reg. */
function writesReg(opcode: number, prefix: number): boolean {
	// The ALU forms `op r, r/m` are at 8·op+3.
	if (opcode < 0x40 && (opcode & 7) === 3) return opcode >> 3 !== ALU_CMP;
	switch (opcode) {
		case 0x63:
		case 0x69:
		case 0x6b:
		case 0x8b:
		case 0x8d:
		case 0x0faf:
		case 0x0fb6:
		case 0x0fb7:
		case 0x0fbc:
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
 * stay inside the function, and that the frame is what `FrameCheck` describes.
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
	const path = sections.find((section) => section.name === ELF_PATH_SECTION);
	if (
		path === undefined ||
		path.flags !== (SectionFlag.alloc | SectionFlag.merge | SectionFlag.strings) ||
		path.size === 0 ||
		image.content(path).indexOf(0) !== path.size - 1 ||
		sections.some(
			(section) => section.type === SectionType.rela && section.info === path.index,
		)
	)
		return fail("invalid source path section");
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
	if (codeSize % 8 !== 0) fail(`code of ${codeSize} bytes misaligns its positions`);
	if (text!.size < codeSize)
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
	let hasPath = false;
	let hasSites = false;
	for (let index = 1; index < image.symbolCount; index++) {
		const name = image.symbolName(index);
		const info = image.symbolInfo(index);
		const local = info >>> 4 === SymbolBinding.local;
		const section = image.symbolSection(index);
		if (index < image.firstGlobal !== local) fail(`symbol ${name} out of order`);
		if (section === 0) {
			if (local) fail(`undefined local ${name}`);
			if (
				!ELF_HELPERS.has(name) &&
				!expected.references.has(name) &&
				!isLayoutSymbol(name)
			)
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
		} else if (name === ELF_PATH_SYMBOL) {
			if (
				!local ||
				section !== path.index ||
				image.symbolValue(index) !== 0 ||
				image.symbolSize(index) !== path.size
			)
				fail("file symbol is not a local symbol at its section");
			hasPath = true;
		} else if (name === SITES && sites) {
			if (!local || section !== sites.index || image.symbolValue(index) !== 0)
				fail("site symbol is not a local symbol at its section");
			hasSites = true;
		} else fail(`unexpected defined symbol ${name}`);
	}
	if (!hasFamily) fail("family symbol is not defined");
	if (sites && !hasSites) fail("site symbol is not defined");
	if (!hasDefinition) fail("definition symbol is not defined");
	if (!hasPath) fail("file symbol is not defined");
	const pointers = rowPointers(row.length, expected.symbol, expected.rows);
	let pointerIndex = 0;
	let wrongPointer = false;
	let hasPathPointer = false;
	image.forEachRelocation(data.index, (offset, name, type, addend) => {
		if (offset === DefinitionField.file) {
			if (
				hasPathPointer ||
				name !== ELF_PATH_SYMBOL ||
				type !== RelocationType.pc32 ||
				addend !== 0
			)
				wrongPointer = true;
			hasPathPointer = true;
			return;
		}
		const pointer = pointers[pointerIndex++];
		if (
			pointer === undefined ||
			offset !== pointer.offset ||
			type !== (pointer.relativeOnX64 ? RelocationType.pc64 : RelocationType.abs64) ||
			addend !== 0 ||
			name !== pointer.symbol
		)
			wrongPointer = true;
	});
	if (wrongPointer || !hasPathPointer || pointerIndex !== pointers.length)
		fail("definition row does not point at the family and the rows it names");

	const textBytes = image.content(text!);
	const returns = verifyPositions(
		textBytes.subarray(codeSize),
		positionCount,
		fail,
		expected.frameSize,
	);
	verifyCode(
		textBytes.subarray(0, codeSize),
		image,
		text!.index,
		expected,
		returns,
		fail,
	);
}

/** The register that the VM is in when a function is entered, and stays in. */
const VM = R13;
/** What System V keeps across a call, besides the stack and frame pointers. */
const CALLEE_SAVED = (1 << RBX) | (15 << 12);
/** What a function may write once its prologue saved it. */
const SAVABLE = CALLEE_SAVED & ~(1 << VM);
const PROTECTED = CALLEE_SAVED | (1 << RSP) | (1 << RBP);
const PAGE = 4096;
/** The argument without a register, above the saved frame pointer and the return address. */
const INCOMING_ON_STACK = 16;
/** The bytes at the bottom of a frame that a compiled callee may write, its stack argument. */
const OUTGOING = 8;
const MOVSD_LOAD = 0x0f10;
const MOVSD_STORE = 0x0f11;

const lowestBit = (mask: number) => 31 - Math.clz32(mask & -mask);

/** How many bytes from its displacement on a stack operand reaches, at most. */
function reach({ opcode, prefix, w }: InstructionDecoder): number {
	if (w || (prefix === 0xf2 && (opcode === MOVSD_LOAD || opcode === MOVSD_STORE)))
		return 8;
	return opcode === 0x80 ? 1 : 4;
}

const movesRsp = ({ opcode, rm, reg }: InstructionDecoder) =>
	rm === RSP &&
	(opcode === Opcode.aluImm32 || opcode === Opcode.aluImm8) &&
	((reg & 7) === ALU_SUB || (reg & 7) === ALU_ADD);

/** The parts of a function in the order of its code. */
const Phase = {
	/** The frame pointer is set, but there is no frame. */
	unreserved: 0,
	reserve: 1,
	/** Runs once, from the frame to the first branch or call. */
	prologue: 2,
	body: 3,
} as const;

/** What has to follow the previous instruction. */
const Following = {
	any: 0,
	frame: 1,
	return: 2,
	sharedFrame: 3,
	callSymbol: 4,
	sharedLeave: 5,
	sharedJump: 6,
} as const;

const ENDS_PROLOGUE: ReadonlySet<number> = new Set([
	Opcode.call,
	Opcode.callRegister,
	Opcode.ret,
	Opcode.leave,
]);

/** Where code runs, for the branches between places: a shared body has its index. */
const Place = { unreserved: -2, function: -1 } as const;

const INCOMING =
	(1 << RDI) | (1 << RSI) | (1 << RDX) | (1 << RCX) | (1 << R8) | (1 << R9);

function changesIncomingArgument({
	opcode,
	reg,
	rm,
	prefix,
}: InstructionDecoder): boolean {
	return (
		opcode === Opcode.call ||
		opcode === Opcode.callRegister ||
		opcode === 0x99 ||
		(opcode === 0xf7 && ((reg & 7) === UNARY.imul || (reg & 7) === UNARY.idiv)) ||
		(rm >= 0 && (INCOMING & (1 << rm)) !== 0 && writesRm(opcode, reg, prefix)) ||
		((INCOMING & (1 << reg)) !== 0 && (opcode === 0xb8 || writesReg(opcode, prefix)))
	);
}

/** A pre-frame call may clobber arguments on a path that returns without a frame. */
function verifyFrameEntry(
	decoder: InstructionDecoder,
	start: number,
	reserve: number,
	fail: (message: string) => never,
): void {
	const reached = new Uint8Array(reserve - start);
	const work = [{ at: start, lost: false }];
	while (work.length > 0) {
		let { at, lost } = work.pop()!;
		while (at !== reserve) {
			const seen = lost ? 2 : 1;
			const offset = at - start;
			if ((reached[offset]! & seen) !== 0) break;
			reached[offset] = reached[offset]! | seen;
			const next = decoder.read(at);
			const { opcode, target } = decoder;
			if (opcode === Opcode.ret) break;
			lost ||= changesIncomingArgument(decoder);
			if (Opcode.isJcc(opcode)) work.push({ at: target, lost });
			at = Opcode.isJmp(opcode) ? target : next;
		}
		if (at === reserve && lost) fail("a path into the frame loses incoming arguments");
	}
}

/**
 * Checks the frame shape in code order, then follows the branches before the
 * reservation. Together they show these hold on every path:
 *
 * - The frame is reserved once, touching each page, and RSP moves nowhere else, except in
 *   a shared body, which links a frame around its call.
 * - Every path into the frame preserves the arguments, and nothing writes R13, the VM.
 * - A callee-saved register is written only after the prologue saved it, its slot isn't
 *   written again through RSP or by a callee either, and
 *   every return restores all that were saved.
 * - A local call enters a body that no other code runs or branches into, which returns with
 *   the stack as it was, or drops its return address and jumps out.
 * - RSP is 16-byte aligned at every call of a symbol.
 */
class FrameCheck {
	readonly #frameSize: number;
	readonly #prologue: number;
	#phase: number = Phase.unreserved;
	#following: number = Following.frame;
	#error: string | undefined;
	#reserved = 0;
	#entryCodeAt = -1;
	#reserveAt = -1;
	#probed = true;
	/** The registers that the prologue saved, and the frame offset of each. */
	#saved = 0;
	readonly #slots = new Int32Array(16);
	/** What the present epilogue has restored, or -1 outside one. */
	#restored = -1;
	#previousOpcode = -1;
	/** The shared bodies that were called: where each starts, and ends once that is known. */
	readonly #bodies: Array<{ readonly start: number; end: number }> = [];
	#shared = -1;
	/** The last place in the present shared body that it branches to. */
	#sharedTo = -1;
	/** The branches out of shared bodies, each of which first drops the return address. */
	readonly #leaving = new Set<number>();
	/** Code that starts in the middle of a sequence, where no branch may land. */
	readonly #closed: Uint32Array;

	constructor(frameSize: number, codeSize: number, prologue = 0) {
		this.#prologue = prologue;
		this.#frameSize = frameSize;
		this.#closed = new Uint32Array(Math.ceil(codeSize / 32));
	}

	#fail(message: string): void {
		this.#error ??= message;
	}

	#close(at: number): void {
		const word = at >>> 5;
		this.#closed[word] = this.#closed[word]! | (1 << (at & 31));
	}

	/**
	 * The instruction from `at` to `next`. `calls` is the start of the shared body that a
	 * call enters, or -1 for any other instruction.
	 */
	check(at: number, next: number, instruction: InstructionDecoder, calls: number): void {
		if (this.#error !== undefined) return;
		this.#step(at, next, instruction, calls);
		this.#previousOpcode = instruction.opcode;
	}

	#step(at: number, next: number, instruction: InstructionDecoder, calls: number): void {
		const { opcode, reg, base } = instruction;
		if (at === this.#prologue) {
			this.#close(at);
			if (opcode !== Opcode.push || reg !== RBP)
				this.#fail("prologue does not set up the frame pointer");
			return;
		}
		if (this.#following !== Following.any) {
			this.#close(at);
			this.#follow(at, next, instruction, calls);
			return;
		}
		if (this.#phase !== Phase.body) {
			if (this.#phase !== Phase.unreserved) this.#close(at);
			else if (movesRsp(instruction)) {
				this.#phase = Phase.reserve;
				this.#reserveAt = at;
			}
			if (this.#phase === Phase.reserve) {
				if (this.#reserve(instruction)) return;
				this.#phase = Phase.prologue;
			}
			if (this.#phase === Phase.prologue) {
				if (this.#save(instruction)) return;
				if (ENDS_PROLOGUE.has(opcode) || Opcode.isJmp(opcode) || Opcode.isJcc(opcode))
					this.#phase = Phase.body;
			}
		}
		for (let body = 0; body < this.#bodies.length; body++)
			if (this.#bodies[body]!.start === at) this.#enterShared(at, body);

		if (this.#restored >= 0) {
			this.#close(at);
			this.#restore(at, instruction);
			return;
		}
		if (this.#shared < 0 && this.#phase !== Phase.unreserved) {
			const { w, index, disp } = instruction;
			const restores =
				opcode === Opcode.movLoad &&
				w &&
				base === RSP &&
				index < 0 &&
				(this.#saved & (1 << reg)) !== 0 &&
				this.#slots[reg] === disp;
			if (restores || opcode === Opcode.leave) {
				this.#restored = 0;
				this.#restore(at, instruction);
				return;
			}
		}
		if (movesRsp(instruction)) this.#moveShared(at, instruction);
		else if (opcode === Opcode.ret) this.#returnShared(at, next);
		else if (opcode === Opcode.leave && this.#phase === Phase.unreserved)
			this.#following = Following.return;
		else if (opcode === Opcode.leave)
			this.#fail(`epilogue at ${at} inside a shared body`);
		else if (opcode === Opcode.push && this.#shared >= 0 && reg === RBP)
			this.#following = Following.sharedFrame;
		else if (opcode === Opcode.push) this.#fail(`RSP written at ${at}`);
		else if (opcode === Opcode.call || opcode === Opcode.callRegister)
			this.#call(at, calls);
		else {
			if (Opcode.isJcc(opcode) || Opcode.isJmp(opcode))
				this.#sharedTo = Math.max(this.#sharedTo, instruction.target);
			if (base === RBP) this.#incomingAccess(at, instruction);
			else if (base === RSP) this.#frameAccess(at, instruction);
			this.#writes(at, instruction);
		}
	}

	/** An instruction that only one other may come before. */
	#follow(
		at: number,
		next: number,
		instruction: InstructionDecoder,
		calls: number,
	): void {
		const { opcode, rm, reg, w } = instruction;
		switch (this.#following) {
			case Following.frame:
				if (opcode !== Opcode.movStore || !w || rm !== RBP || reg !== RSP)
					this.#fail("prologue does not set up the frame pointer");
				this.#entryCodeAt = next;
				this.#following = Following.any;
				return;
			case Following.return:
				if (opcode !== Opcode.ret) this.#fail(`epilogue before ${at} does not return`);
				this.#following = Following.any;
				return;
			case Following.sharedFrame:
				if (opcode !== Opcode.movStore || !w || rm !== RBP || reg !== RSP)
					this.#fail(`shared body does not link its frame at ${at}`);
				this.#following = Following.callSymbol;
				return;
			case Following.callSymbol:
				if (opcode !== Opcode.call || calls >= 0)
					this.#fail(`frame linked before ${at} for something else than a call`);
				this.#following = Following.sharedLeave;
				return;
			case Following.sharedLeave:
				if (opcode !== Opcode.leave) this.#fail(`frame stays linked at ${at}`);
				this.#following = Following.any;
				return;
			default:
				if (!Opcode.isJmp(opcode))
					this.#fail(`shared body drops its return address at ${at} and stays`);
				this.#leaving.add(at);
				if (this.#sharedTo < next) this.#endShared(next);
				this.#following = Following.any;
		}
	}

	/** Whether the instruction belongs to the reservation of the frame. */
	#reserve(instruction: InstructionDecoder): boolean {
		const { opcode, reg, base, index, disp, immediate, w } = instruction;
		if (movesRsp(instruction)) {
			if (
				!w ||
				(reg & 7) !== ALU_SUB ||
				immediate <= 0 ||
				immediate > PAGE ||
				!this.#probed
			)
				this.#fail("prologue skips a page of the stack");
			this.#reserved += immediate;
			this.#probed = this.#frameSize <= PAGE;
			return true;
		}
		if (opcode === Opcode.movImm32 && base === RSP && index < 0 && disp === 0) {
			this.#probed = true;
			return true;
		}
		if (this.#reserved !== this.#frameSize)
			this.#fail(
				`prologue reserves ${this.#reserved} bytes, expected ${this.#frameSize}`,
			);
		else if (this.#frameSize % 16 !== 0)
			this.#fail(`frame size ${this.#frameSize} breaks 16-byte stack alignment`);
		else if (!this.#probed) this.#fail("prologue skips a page of the stack");
		return false;
	}

	/** Whether the instruction saves a register. */
	#save(instruction: InstructionDecoder): boolean {
		const { opcode, reg, base, index, disp, w } = instruction;
		if (opcode !== Opcode.movStore || !w) return false;
		const register = 1 << reg;
		if (
			base !== RSP ||
			index >= 0 ||
			(SAVABLE & register) === 0 ||
			(this.#saved & register) !== 0 ||
			disp < OUTGOING ||
			disp + 8 > this.#frameSize ||
			this.#savedAt(disp, 8) >= 0
		)
			return false;
		this.#saved |= register;
		this.#slots[reg] = disp;
		return true;
	}

	/** The register whose saved value shares any of `bytes` at `offset` of the frame, or -1. */
	#savedAt(offset: number, bytes: number): number {
		for (let saved = this.#saved; saved !== 0; saved &= saved - 1) {
			const register = lowestBit(saved);
			const slot = this.#slots[register]!;
			if (offset < slot + 8 && offset + bytes > slot) return register;
		}
		return -1;
	}

	/** Only restores may run from the first restore through the return. */
	#restore(at: number, instruction: InstructionDecoder): void {
		const { opcode, reg, base, index, disp, w } = instruction;
		if (opcode === Opcode.leave) {
			const missing = this.#saved & ~this.#restored;
			if (missing !== 0)
				this.#fail(`epilogue at ${at} does not restore register ${lowestBit(missing)}`);
			this.#restored = -1;
			this.#following = Following.return;
			return;
		}
		const register = 1 << reg;
		if (
			opcode !== Opcode.movLoad ||
			!w ||
			base !== RSP ||
			index >= 0 ||
			(this.#saved & register) === 0 ||
			this.#slots[reg] !== disp
		)
			this.#fail(`epilogue at ${at} does more than restore registers`);
		this.#restored |= register;
	}

	#enterShared(at: number, body: number): void {
		if (this.#shared >= 0) this.#fail(`shared body at ${at} starts inside another one`);
		if (!Opcode.isJmp(this.#previousOpcode) && this.#previousOpcode !== Opcode.ret)
			this.#fail(`code runs into the shared body at ${at}`);
		this.#shared = body;
		this.#sharedTo = at;
	}

	#moveShared(at: number, { reg, immediate, w }: InstructionDecoder): void {
		if (this.#shared < 0 || !w) {
			this.#fail(`RSP written at ${at}`);
			return;
		}
		if (immediate !== 8 || (reg & 7) !== ALU_ADD)
			this.#fail(`shared body moves RSP by ${immediate} at ${at}`);
		this.#following = Following.sharedJump;
	}

	#returnShared(at: number, next: number): void {
		if (this.#shared < 0) this.#fail(`return at ${at} without the epilogue`);
		else this.#endShared(next);
	}

	#endShared(end: number): void {
		this.#bodies[this.#shared]!.end = end;
		this.#shared = -1;
	}

	#call(at: number, calls: number): void {
		if (this.#shared >= 0)
			this.#fail(`call at ${at} from a shared body with RSP misaligned`);
		if (calls < 0) return;
		if (this.#phase !== Phase.body || calls <= at)
			this.#fail(`local call at ${at} does not enter a body behind it`);
		else if (this.#bodies.every(({ start }) => start !== calls))
			this.#bodies.push({ start: calls, end: -1 });
	}

	/** The frame pointer reaches the arguments above it. */
	#incomingAccess(at: number, instruction: InstructionDecoder): void {
		const { opcode, index, disp } = instruction;
		const moves =
			opcode === Opcode.movLoad ||
			opcode === Opcode.movStore ||
			opcode === Opcode.movImm32 ||
			opcode === MOVSD_LOAD ||
			opcode === MOVSD_STORE;
		const bytes = reach(instruction);
		if (
			this.#phase === Phase.unreserved ||
			index >= 0 ||
			!moves ||
			bytes !== 8 ||
			disp !== INCOMING_ON_STACK
		)
			this.#fail(`frame pointer access at ${at} outside the arguments`);
	}

	#frameAccess(at: number, instruction: InstructionDecoder): void {
		const { opcode, reg, prefix, index, disp } = instruction;
		if (this.#phase === Phase.unreserved) {
			if (opcode !== Opcode.lea) this.#fail(`frame access at ${at} without a frame`);
			return;
		}
		const writes = writesRm(opcode, reg, prefix) || opcode === MOVSD_STORE;
		const end = disp + reach(instruction);
		// The return address of a shared body lies between RSP and the frame.
		const moved = this.#shared >= 0 ? 8 : 0;
		if (index >= 0 || disp < moved || end - moved > this.#frameSize)
			this.#fail(
				`RSP-relative access at ${at} reaches ${end - moved} of a ${this.#frameSize}-byte frame`,
			);
		const register = writes ? this.#savedAt(disp - moved, end - disp) : -1;
		if (register >= 0) this.#fail(`store at ${at} over saved register ${register}`);
	}

	/**
	 * CDQ, CQO and IDIV write only volatile registers.
	 */
	#writes(at: number, { opcode, rm, reg, prefix }: InstructionDecoder): void {
		let written = -1;
		if (rm >= 0 && PROTECTED & (1 << rm) && writesRm(opcode, reg, prefix)) written = rm;
		else if (PROTECTED & (1 << reg) && (opcode === 0xb8 || writesReg(opcode, prefix)))
			written = reg;
		if (written < 0) return;
		if (written === RSP) this.#fail(`RSP written at ${at}`);
		else if (
			written === VM ||
			written === RBP ||
			this.#shared >= 0 ||
			(this.#saved & (1 << written)) === 0
		)
			this.#fail(
				`${written === VM ? "r13" : written === RBP ? "rbp" : `callee-saved register ${written}`} written at ${at}`,
			);
	}

	#placeOf(offset: number): number {
		if (offset < this.#reserveAt) return Place.unreserved;
		for (let body = 0; body < this.#bodies.length; body++) {
			const { start, end } = this.#bodies[body]!;
			if (offset >= start && offset < end) return body;
		}
		return Place.function;
	}

	/** `branches` holds where each branch is and the start of the instruction it goes to. */
	finish(
		decoder: InstructionDecoder,
		branches: ReadonlyArray<number>,
		fail: (message: string) => never,
	): void {
		if (this.#error !== undefined) fail(this.#error);
		if (this.#phase < Phase.prologue)
			fail(`prologue reserves ${this.#reserved} bytes, expected ${this.#frameSize}`);
		const open = this.#bodies.find(({ end }) => end < 0);
		if (open !== undefined) fail(`shared body at ${open.start} does not return`);
		if (
			this.#following !== Following.any ||
			(this.#previousOpcode !== Opcode.ret && !Opcode.isJmp(this.#previousOpcode))
		)
			fail("code runs into the position table");
		for (let index = 0; index < branches.length; index += 2) {
			const at = branches[index]!;
			const target = branches[index + 1]!;
			if ((this.#closed[target >>> 5]! & (1 << (target & 31))) !== 0)
				fail(`branch at ${at} enters a sequence at ${target}`);
			const from = this.#placeOf(at);
			const to = this.#placeOf(target);
			const allowed =
				target === this.#reserveAt
					? from === Place.unreserved
					: this.#leaving.has(at)
						? to === Place.function
						: from === to;
			if (!allowed) fail(`branch at ${at} goes to another part of the function`);
		}
		if (this.#entryCodeAt < this.#reserveAt)
			verifyFrameEntry(decoder, this.#entryCodeAt, this.#reserveAt, fail);
	}
}

/** The receiver, the count, the captures and the callee, and what the caller keeps. */
const ADAPTER_KEEPS = PROTECTED | (1 << RDI) | (1 << RSI) | (1 << R8) | (1 << R9);

/** The adapter uses only incoming argument registers and temporary registers. */
function verifyX64Adapter(
	decoder: InstructionDecoder,
	start: number,
	code: Uint8Array,
	fail: (message: string) => never,
): void {
	const end = code.length;
	const compared = decoder.read(0);
	const compare =
		decoder.opcode === 0x83 && decoder.rm === RSI && decoder.reg === ALU_CMP;
	const entered = decoder.read(compared);
	const branch = decoder.opcode === 0x0f8f && decoder.target === start;
	if (
		start <= X64_DIRECT_ENTRY ||
		start >= end ||
		compared !== 3 ||
		!compare ||
		entered !== X64_DIRECT_ENTRY ||
		!branch
	)
		fail("invalid branch to the argument adapter");
	const starts = new Set<number>([X64_DIRECT_ENTRY]);
	const branches: Array<number> = [];
	let final = false;
	for (let at = start; at < end;) {
		if (code[at] === INT3) {
			if (!final || end - at >= 8) fail("invalid argument adapter padding");
			at++;
			continue;
		}
		const next = decoder.read(at);
		const { opcode, reg, rm, base, target, prefix } = decoder;
		starts.add(at);
		const jump = Opcode.isJmp(opcode);
		if (jump || Opcode.isJcc(opcode)) {
			if (target !== X64_DIRECT_ENTRY && (target <= at || target >= end))
				fail(`argument adapter branch at ${at} leaves its entry`);
			branches.push(target);
		} else if (
			movesRsp(decoder) ||
			opcode === Opcode.push ||
			opcode === Opcode.leave ||
			opcode === Opcode.call ||
			opcode === Opcode.callRegister ||
			opcode === Opcode.ret ||
			(base >= 0 && ((base !== RAX && base !== VM) || opcode !== Opcode.movLoad)) ||
			(rm >= 0 && (ADAPTER_KEEPS & (1 << rm)) !== 0 && writesRm(opcode, reg, prefix)) ||
			((ADAPTER_KEEPS & (1 << reg)) !== 0 && writesReg(opcode, prefix))
		)
			fail(`invalid argument adapter instruction at ${at}`);
		final = jump && target === X64_DIRECT_ENTRY;
		at = next;
	}
	if (!final || branches.some((target) => !starts.has(target)))
		fail("argument adapter does not branch to its entry or an instruction");
}

function verifyCode(
	code: Uint8Array,
	image: ElfTables,
	textIndex: number,
	expected: X64ObjectExpectation,
	returns: ReadonlyArray<ReturnPosition>,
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
			let operation = type;
			if (type === RelocationType.plt32) {
				if (addend !== -4 && (addend !== X64_DIRECT_ENTRY - 4 || ELF_HELPERS.has(name)))
					relocationError = `PLT32 at ${offset} has addend ${addend}`;
				else if (
					name === SITES ||
					name === expected.definition.symbol ||
					name === ELF_PATH_SYMBOL ||
					expected.referencedRows?.has(name)
				)
					relocationError = `call into data at ${offset}`;
			} else if (type === RelocationType.pc32) {
				const limit = name === SITES ? (expected.sites ?? 0) : 0;
				const field = addend + 4;
				if (
					name === expected.definition.symbol
						? field === DefinitionField.state || field === DefinitionField.cells
						: field === DefinitionField.cells && expected.referencedRows?.has(name)
				)
					operation = STATE_READ;
				else if (field < 0 || field > limit)
					relocationError = `PC32 at ${offset} points outside ${name}`;
			} else if (type === RelocationType.abs32) {
				if (!isLayoutSymbol(name) || addend !== 0)
					relocationError = `32 at ${offset} is not the value of a layout`;
			} else relocationError = `relocation type ${type} in code`;
			if (relocationError !== undefined) return;
			if (relocated[offset] === 0) relocationCount++;
			relocated[offset] = operation;
		});
	} catch (error) {
		unreadableRelocations = { error };
	}

	const starts = new Uint32Array(Math.ceil(code.length / 32));
	const branches: Array<number> = [];
	const decoder = new InstructionDecoder(code);
	const start = expected.entryAdapter === undefined ? 0 : X64_DIRECT_ENTRY;
	const end = expected.entryAdapter ?? code.length;
	const frame = new FrameCheck(expected.frameSize, end, start);
	if (expected.entryAdapter !== undefined) verifyX64Adapter(decoder, end, code, fail);
	/** Where the calls return to. */
	const called = new Uint32Array(Math.ceil((code.length + 1) / 32));
	let linked = 0;
	let linkError: string | undefined;
	for (let at = start; at < end;) {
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
				if (type !== RelocationType.plt32 && type !== 0)
					linkError = `call at ${at} has no PLT32 relocation`;
			} else if (decoder.base === RIP) {
				if (type === STATE_READ) {
					if (decoder.opcode !== Opcode.movsxd || !decoder.w || decoder.prefix !== 0)
						linkError = `RIP-relative operand at ${at} is not a signed 32-bit load`;
				} else if (decoder.opcode !== Opcode.lea || type !== RelocationType.pc32)
					linkError = `RIP-relative operand at ${at} is not a relocated LEA`;
			} else if (type !== 0) linkError = `relocation inside a branch at ${at}`;
			if (
				linkError === undefined &&
				decoder.base !== RIP &&
				decoder.opcode !== Opcode.call
			)
				branches.push(at, decoder.target);
			if (type !== 0) linked++;
		} else if (
			decoder.opcode === Opcode.aluImm32 &&
			relocated[next - 4] === RelocationType.abs32
		)
			linked++;
		if (decoder.opcode === Opcode.call || decoder.opcode === Opcode.callRegister)
			called[next >>> 5] = called[next >>> 5]! | (1 << (next & 31));
		// A call without a relocation stays in the function.
		const local = decoder.opcode === Opcode.call && relocated[field] === 0;
		frame.check(at, next, decoder, local ? Math.max(0, decoder.target) : -1);
		at = next;
	}
	// Report decoding, relocation and frame errors in that order. Branch
	// targets need all starts, so only branch offsets and targets survive the walk.
	if (unreadableRelocations !== undefined) throw unreadableRelocations.error;
	if (relocationError !== undefined) fail(relocationError);
	// A callee that leaves with an exception goes to the handler as if the call branched there.
	for (const { offset, handler } of returns)
		if (handler !== undefined) branches.push(offset, handler);
	for (let index = 0; index < branches.length; index += 2) {
		const target = branches[index + 1]!;
		if (
			target < start ||
			target >= end ||
			(starts[target >>> 5]! & (1 << (target & 31))) === 0
		)
			fail(`branch at ${branches[index]!} leaves the function or splits an instruction`);
	}
	if (linkError !== undefined) fail(linkError);
	if (linked !== relocationCount)
		fail("a relocation is not on an instruction's displacement");
	frame.finish(decoder, branches, fail);
	for (const { offset } of returns)
		if (offset > code.length || (called[offset >>> 5]! & (1 << (offset & 31))) === 0)
			fail(`no call returns to ${offset}`);
}

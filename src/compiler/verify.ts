import {
	COPIED_ROW_SIZE,
	DEFINITION_ALIGNMENT,
	DEFINITION_HEADER_SIZE,
	DEFINITION_SECTION,
	DEFINITION_SEGMENT,
	DefinitionFlag,
	ENTRY_NAME_LENGTH,
	DefinitionField,
	MAX_SHAPED_FIELDS,
	MODULE_IMAGE_HEADER,
	MODULE_IMAGE_REFERENCE,
	SITE_SECTION,
	SITE_SEGMENT,
	SITE_SYMBOL,
} from "./abi.ts";
import {
	decodeLocalBranch,
	isAddImm,
	isAdrp,
	isBl,
	isDirectEntryPrelude,
	isLoadSigned32,
	isSubImm32,
	RET,
} from "./arm64/assembler.ts";
import { ARM64_DIRECT_ENTRY } from "./direct-entry.ts";
import { isLayoutSymbol } from "./layout-symbols.ts";
import {
	CSTRING_LITERALS,
	MACHO_PATH_SECTION,
	MACHO_PATH_SYMBOL,
	forEachRelocation,
	readMachO,
	relocationsOf,
	RelocationType,
	sectionContent,
} from "./macho.ts";
import type { MachRelocation } from "./macho.ts";
import { verifyPositions } from "./positions.ts";
import { HELPER_SYMBOLS } from "./runtime-symbols.ts";
import type { RowTargets } from "./target.ts";
import { VerificationError } from "./verify-ssa.ts";

export type { RowTargets };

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
	/** The definition rows among `references`: data, which no code calls. */
	readonly referencedRows?: ReadonlySet<string>;
	readonly entryAdapter?: number;
	readonly frameSize: number;
}

const STP_FRAME = 0xa9bf7bfd; // stp x29, x30, [sp, #-16]!
const MOV_FP = 0x910003fd; // mov x29, sp
const MOV_SP_FP = 0x910003bf; // mov sp, x29
const LDP_FRAME = 0xa8c17bfd; // ldp x29, x30, [sp], #16
const PROBE = 0xf90003ff; // str xzr, [sp]
const SCRATCH_BASE = 17;
/** The register that the VM is in when a function is entered, and stays in. */
const VM = 20;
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
instructionClasses[0xa8] = instructionClass.pair;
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
	const path = image.sections[2];
	const sites = expected.sites === undefined ? undefined : image.sections.at(-1);
	if (image.sections.length !== 3 + (expected.sites === undefined ? 0 : 1))
		fail(`${image.sections.length} sections`);
	if (data?.segment !== DEFINITION_SEGMENT || data.name !== DEFINITION_SECTION)
		fail("missing the definition section");
	if (
		path?.segment !== "__TEXT" ||
		path.name !== MACHO_PATH_SECTION ||
		path.flags !== CSTRING_LITERALS ||
		path.relocationCount !== 0 ||
		path.size === 0 ||
		sectionContent(image, path).indexOf(0) !== path.size - 1
	)
		return fail("invalid source path section");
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
			} else if (symbol.name === MACHO_PATH_SYMBOL) {
				if (external || symbol.section !== 3 || symbol.value !== path.address)
					fail("file symbol is not a local symbol at its section");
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
			!expected.references.has(symbol.name) &&
			!isLayoutSymbol(symbol.name)
		) {
			fail(`unresolvable reference to ${symbol.name}`);
		}
	}
	if (!definedNames.has(expected.symbol)) fail("family symbol is not defined");
	if (!definedNames.has(MACHO_PATH_SYMBOL)) fail("file symbol is not defined");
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
		expected.entryAdapter,
	);
	const word = (offset: number) => view.getUint32(text!.offset + offset, true);

	// The matching PAGEOFF12 can appear on either side of its PAGE21 in the relocation
	// table, so the pairs are checked once it has been read.
	const pages: Array<{
		readonly address: number;
		readonly symbol: string;
		readonly addend: number | undefined;
	}> = [];
	const pageOffsets = new Map<number, { symbol: string; addend: number | undefined }>();
	const isRow = (symbol: string) =>
		symbol === expected.definition || expected.referencedRows?.has(symbol) === true;
	forEachRelocation(image, text!, view, (address, symbol, info, addend) => {
		if (address % 4 !== 0 || address < 0 || address >= size)
			fail(`relocation at ${address} is outside the code`);
		if (symbol === undefined) return fail(`section relocation at ${address}`);
		const type = info >>> 28;
		if (
			type === RelocationType.branch26 &&
			(symbol === SITE_SYMBOL || symbol === MACHO_PATH_SYMBOL || isRow(symbol))
		)
			fail(`branch into data at ${address}`);
		const instruction = word(address);
		if (
			type !== RelocationType.branch26 &&
			addend !== undefined &&
			!(addend === DefinitionField.state && symbol === expected.definition) &&
			!(addend === DefinitionField.cells && isRow(symbol))
		)
			fail(`relocation at ${address} is not where a row says its state is`);
		switch (type) {
			case RelocationType.branch26:
				if (
					addend !== undefined &&
					(addend !== ARM64_DIRECT_ENTRY || HELPER_SYMBOLS.has(symbol))
				)
					fail(`invalid direct entry relocation at ${address}`);
				if (!isBl(instruction) || (info & 0x01000000) === 0)
					fail(`BRANCH26 at ${address} is not a BL`);
				break;
			case RelocationType.page21:
				if (!isAdrp(instruction)) fail(`PAGE21 at ${address} is not an ADRP`);
				pages.push({ address, symbol, addend });
				break;
			case RelocationType.pageoff12:
				if (isLayoutSymbol(symbol)) {
					if (!isSubImm32(instruction)) fail(`PAGEOFF12 at ${address} is not a SUB`);
					break;
				}
				if (addend === undefined ? !isAddImm(instruction) : !isLoadSigned32(instruction))
					fail(`PAGEOFF12 at ${address} is neither an ADD nor the load of a state`);
				pageOffsets.set(address, { symbol, addend });
				break;
			default:
				fail(`relocation type ${type} in code`);
		}
	});
	for (const { address, symbol, addend } of pages) {
		const low = pageOffsets.get(address + 4);
		if (low?.symbol !== symbol || low.addend !== addend)
			fail(`PAGE21 at ${address} has no matching PAGEOFF12`);
	}

	verifyDefinitionRow(field, data!.size, fail, -DefinitionField.file);
	// Mach-O lists the relocations of a section from its end.
	const pointers = rowPointers(data!.size, expected.symbol, expected.rows).reverse();
	const relocations = relocationsOf(image, data!);
	const pathRelocations = relocations.filter(
		(relocation) => relocation.address === DefinitionField.file,
	);
	if (!isMachoPathReference(pathRelocations, expected.definition))
		fail("definition row does not name its file");
	const rows = relocations.filter(
		(relocation) => relocation.address !== DefinitionField.file,
	);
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

/** Mach-O represents a string displacement as a subtractor and its matching symbol. */
export function isMachoPathReference(
	relocations: ReadonlyArray<MachRelocation>,
	definition: string,
): boolean {
	const [base, path] = relocations;
	return (
		relocations.length === 2 &&
		base?.type === RelocationType.subtractor &&
		base.symbol === definition &&
		!base.pcRelative &&
		base.length === 2 &&
		path?.type === RelocationType.unsigned &&
		path.symbol === MACHO_PATH_SYMBOL &&
		!path.pcRelative &&
		path.length === 2
	);
}

/** Where a definition row of `size` bytes holds pointers, in order: first to its function. */
export function rowPointers(
	size: number,
	symbol: string,
	{ copied, numbers, iteratorNext, image }: RowTargets = { copied: [] },
): Array<{
	readonly offset: number;
	readonly symbol: string;
	readonly relativeOnX64?: true;
}> {
	const start = size - copied.length * COPIED_ROW_SIZE;
	const references =
		image === undefined
			? []
			: image.definitions.map((definition, index) => {
					const attachmentSize =
						Math.ceil(image.bytes / DEFINITION_ALIGNMENT) * DEFINITION_ALIGNMENT;
					return {
						offset:
							start -
							attachmentSize +
							MODULE_IMAGE_HEADER +
							index * MODULE_IMAGE_REFERENCE,
						symbol: definition,
						relativeOnX64: true as const,
					};
				});
	return [
		{ offset: 0, symbol },
		...(numbers === undefined
			? []
			: [{ offset: DefinitionField.numbers, symbol: numbers }]),
		...(iteratorNext === undefined
			? []
			: [{ offset: DefinitionField.iteratorNext, symbol: iteratorNext }]),
		...references,
		...copied.map((definition, index) => ({
			offset: start + index * COPIED_ROW_SIZE,
			symbol: definition,
			relativeOnX64: true as const,
		})),
	];
}

/** Whether a function has to give a register back, so may write it once it is saved. */
const isKept = (register: number) => register >= 19 && register <= 28 && register !== VM;

/** The save that reserves a small frame, and the inverse load its returns need. */
function frameSave(instruction: number): { size: number; restore: number } | undefined {
	const first = instruction & 31;
	if (!isKept(first)) return undefined;
	if ((instruction & 0xffc003e0) >>> 0 === 0xa98003e0) {
		const second = (instruction >>> 10) & 31;
		if (!isKept(second) || second === first) return undefined;
		const size = -((instruction << 10) >> 25) * 8;
		if (size <= 0 || size > 504) return undefined;
		return {
			size,
			restore: (0xa8c003e0 | ((size / 8) << 15) | (second << 10) | first) >>> 0,
		};
	}
	if ((instruction & 0xffe00fe0) >>> 0 === 0xf8000fe0) {
		const size = -((instruction << 11) >> 23);
		if (size <= 0 || size > 255) return undefined;
		return { size, restore: (0xf84007e0 | (size << 12) | first) >>> 0 };
	}
	return undefined;
}

const isJump = (word: number) => word >>> 26 === 0b000101;

/** Checks the embedded source positions, local branches and frame of a family. */
export function verifyArm64Text(
	view: DataView,
	textOffset: number,
	textSize: number,
	size: number,
	positionCount: number,
	frameSize: number,
	fail: (message: string) => never,
	entryAdapter?: number,
): void {
	if (size % 4 !== 0 || size <= 0 || positionCount < 0)
		fail(`code size ${size} with ${positionCount} positions`);
	if (textSize < size)
		fail(`text of ${textSize} bytes for ${size} of code and ${positionCount} positions`);
	const word = (offset: number) => view.getUint32(textOffset + offset, true);
	const returns = verifyPositions(
		new Uint8Array(view.buffer, view.byteOffset + textOffset + size, textSize - size),
		positionCount,
		fail,
		frameSize,
	);
	for (const { offset } of returns)
		if (offset * 4 > size || !isCall(word(offset * 4 - 4)))
			fail(`no call returns to ${offset * 4}`);

	// Prologue: frame record, code that runs before any frame exists, such as a check
	// that a large frame fits, then SP lowered in steps of at most 4 KiB, each probed.
	const isChecked = size >= ARM64_DIRECT_ENTRY && isDirectEntryPrelude(word(0), word(4));
	const prologue = isChecked || entryAdapter !== undefined ? ARM64_DIRECT_ENTRY : 0;
	/** The jump to an adapter that the branch at the entry can't reach. */
	let between: number | undefined;
	if (prologue > 0) {
		let incomplete = isChecked ? decodeLocalBranch(word(4), 4)! : -1;
		if (incomplete > prologue && incomplete < size && isJump(word(incomplete))) {
			between = incomplete;
			incomplete = decodeLocalBranch(word(between), between)!;
			if (!isJump(word(between - 4))) fail(`code runs into the jump at ${between}`);
		}
		entryAdapter ??= incomplete;
		if (
			incomplete !== entryAdapter ||
			entryAdapter <= prologue + 8 ||
			entryAdapter >= size
		)
			fail("invalid branches to the direct entry or its adapter");
		verifyArm64Adapter(word, entryAdapter, size, fail);
		size = entryAdapter;
	}
	if (word(prologue) !== STP_FRAME || word(prologue + 4) !== MOV_FP)
		fail("prologue does not save the frame record");
	const lowersSp = (instruction: number) =>
		(instruction & 0xffc003ff) >>> 0 === 0xd14003ff ||
		(instruction & 0xffc003ff) >>> 0 === 0xd10003ff;
	// A callee returns there with the whole frame in place.
	const verifyHandlers = (body: number) => {
		const code = wordsOf(view, textOffset, size);
		for (const { offset, handler } of returns)
			if (
				handler !== undefined &&
				(handler * 4 < body || handler * 4 >= size || endsFrame(code, handler))
			)
				fail(`the call that returns to ${offset * 4} has its handler at ${handler * 4}`);
	};
	const save = size >= prologue + 12 ? frameSave(word(prologue + 8)) : undefined;
	if (save !== undefined) {
		if (save.size !== frameSize)
			fail(`prologue reserves ${save.size} bytes, expected ${frameSize}`);
		if (frameSize % 16 !== 0)
			fail(`frame size ${frameSize} breaks 16-byte stack alignment`);
		verifyHandlers(prologue + 12);
		verifyInstructions(
			view,
			textOffset,
			size,
			prologue + 12,
			size,
			frameSize,
			fail,
			save.restore,
			between,
		);
		return;
	}
	let offset = prologue + 8;
	while (offset < size && !lowersSp(word(offset))) offset += 4;
	verifyInstructions(view, textOffset, size, prologue + 8, offset, 0, fail);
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
	verifyHandlers(offset);
	verifyInstructions(
		view,
		textOffset,
		size,
		offset,
		size,
		frame,
		fail,
		MOV_SP_FP,
		between,
	);
}

/** The adapter executes before the callee has saved any registers or opened its frame. */
function verifyArm64Adapter(
	word: (offset: number) => number,
	start: number,
	end: number,
	fail: (message: string) => never,
): void {
	for (let at = start; at < end; at += 4) {
		const instruction = word(at);
		const branch = decodeLocalBranch(instruction, at);
		if (branch !== undefined) {
			if (branch !== ARM64_DIRECT_ENTRY && (branch <= at || branch >= end))
				fail(`argument adapter branch at ${at} leaves its entry`);
			continue;
		}
		const rd = instruction & 31;
		const rn = (instruction >>> 5) & 31;
		// The vector and the fallback are in the lowering's T0, which passes no argument on any
		// machine that writes these instructions.
		const spare = (register: number) => register === 8 || register === 9;
		const scratch = rd === 2 || rd === 3 || rd === 6 || spare(rd);
		const form = (instruction & 0xffc00000) >>> 0;
		// A register that has the VM gives it the constants in there.
		const load = form === 0xf9400000 && (spare(rn) || rn === 20);
		const compare = (form === 0x31000000 || form === 0x71000000) && rn === 1 && rd === 31;
		const constant =
			(instruction & 0x7f800000) === 0x52800000 ||
			(instruction & 0x7f800000) === 0x72800000 ||
			(instruction & 0x7f800000) === 0x12800000 ||
			(form === 0xb2000000 && rn === 31);
		const move = (instruction & 0xffe0ffe0) >>> 0 === 0xaa0003e0;
		const select = form === 0x9a800000;
		if (!compare && !(scratch && (load || constant || move || select)))
			fail(`invalid argument adapter instruction at ${at}`);
	}
	if (decodeLocalBranch(word(end - 4), end - 4) !== ARM64_DIRECT_ENTRY)
		fail("argument adapter falls past the direct entry");
}

/**
 * Checks the fields of a definition row `size` bytes long, which `field` reads. The
 * pack sizes each row from its variable tails to find the next one, so a size that
 * disagrees would shift every later row.
 */
export function verifyDefinitionRow(
	field: (offset: number) => number,
	size: number,
	fail: (message: string) => never,
	fileAddend = 0,
): void {
	const nameLength = field(DefinitionField.nameLength);
	const flags = field(DefinitionField.flags);
	const wide = flags & DefinitionFlag.wideName ? 1 : 0;
	const file = field(DefinitionField.file);
	const attachmentBytes = field(DefinitionField.attachmentBytes);
	if (nameLength < ENTRY_NAME_LENGTH) fail("definition row name");
	if (
		(flags >>> DefinitionFlag.countShift > MAX_SHAPED_FIELDS &&
			flags & (DefinitionFlag.constructor | DefinitionFlag.commonJS)) ||
		(flags & DefinitionFlag.classConstructor && !(flags & DefinitionFlag.constructor)) ||
		(flags & DefinitionFlag.derivedConstructor &&
			!(flags & DefinitionFlag.classConstructor)) ||
		(flags & (DefinitionFlag.async | DefinitionFlag.generator) &&
			flags & DefinitionFlag.constructor) ||
		(flags & DefinitionFlag.sloppy &&
			(!(flags & DefinitionFlag.constructor) || flags & DefinitionFlag.classConstructor))
	)
		fail("definition row flags");
	if (file !== fileAddend) fail("definition row file addend");
	if (
		attachmentBytes < 0 ||
		(flags & DefinitionFlag.poolEntry && !(flags & DefinitionFlag.workerEntry))
	)
		fail("definition row attachment");
	const padded = (bytes: number) =>
		Math.ceil(bytes / DEFINITION_ALIGNMENT) * DEFINITION_ALIGNMENT;
	const nameBytes = Math.max(0, nameLength) * (wide + 1);
	const copiedCount = field(DefinitionField.copiedCount);
	const positionCount = field(DefinitionField.positionCount);
	if (copiedCount < 0 || copiedCount > positionCount)
		fail(`${copiedCount} copied positions of ${positionCount}`);
	const texts = padded(nameBytes) + padded(attachmentBytes);
	const copiedAt = DEFINITION_HEADER_SIZE + texts;
	if (size !== copiedAt + copiedCount * COPIED_ROW_SIZE)
		fail(
			`definition row of ${size} bytes for a name of ${nameBytes} and an attachment of ${attachmentBytes}`,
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

/**
 * Whether an instruction names `register` as one that it writes. A store of it counts as well,
 * which only code that is about to write it has a use for. Conversions from a double aren't told.
 */
function writesGeneral(instruction: number, register: number): boolean {
	const group = (instruction >>> 25) & 15;
	const named = (instruction & 31) === register;
	// Loads and stores, of which bit 26 marks those of a double or vector register.
	if ((group & 7) === 4) {
		const isPair = ((instruction >>> 27) & 7) === 5;
		return named || (isPair && ((instruction >>> 10) & 31) === register);
	}
	// Data processing with an immediate or registers.
	return named && ((group & 14) === 8 || (group & 7) === 5);
}

/** Whether an instruction calls a symbol, a body of the function or an address. */
function isCall(instruction: number): boolean {
	return isBl(instruction) || (instruction & 0xfffffc1f) >>> 0 === 0xd63f0000;
}

/** Whether the instruction at `at` is one of the two after a frame is gone. */
function endsFrame(code: ArrayLike<number>, at: number): boolean {
	return (
		(code[at] === LDP_FRAME && code[at + 1] === RET) ||
		(code[at] === RET && code[at - 1] === LDP_FRAME)
	);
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
	returnRestore = MOV_SP_FP,
	/** The one jump that leaves for the adapter, before there is a frame. */
	between = -1,
): void {
	const code = wordsOf(view, textOffset, size);
	// A body that several places of the function enter by a local call has one return, the
	// first after its start. It is a leaf or saves its return address around its one call.
	const bodies = new Set<number>();
	let lastReturn = -1;
	let lastCall = -1;
	/** What x17 adds to SP, or -1 when it is no base of the frame. */
	let base = -1;
	for (let index = start / 4; index < end / 4; index++) {
		const offset = index * 4;
		const instruction = code[index]!;
		const rd = instruction & 0x1f;
		if (returnRestore !== MOV_SP_FP && instruction === returnRestore) {
			if (code[index + 1] !== LDP_FRAME || code[index + 2] !== RET)
				fail(`frame restored at ${offset} without leaving the function`);
			continue;
		}
		// The bits that a double register shares say nothing of the general one.
		if (
			(rd === VM || ((instruction >>> 10) & 31) === VM) &&
			writesGeneral(instruction, VM)
		)
			fail(`x20 no longer holds the VM at ${offset}`);
		// The saved frame pointer and return address are all that is at the frame pointer.
		if (((instruction >>> 25) & 5) === 4 && ((instruction >>> 5) & 0x1f) === 29)
			fail(`frame pointer access at ${offset}`);
		switch (instructionClasses[instruction >>> 24]) {
			case instructionClass.loadStore:
				if ((instruction & 0x00800000) === 0) {
					const rn = (instruction >>> 5) & 0x1f;
					if (rn === 31 || rn === SCRATCH_BASE) {
						if (rn === SCRATCH_BASE && base < 0)
							fail(`x17 used at ${offset} without a frame base`);
						const at =
							((instruction >>> 10) & 0xfff) * 8 + (rn === SCRATCH_BASE ? base : 0);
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
				if (target !== undefined && offset !== between) {
					if (target < 0 || target >= size || target % 4 !== 0 || target === between)
						fail(`branch at ${offset} leaves the function`);
					if (
						returnRestore !== MOV_SP_FP &&
						(target < start || endsFrame(code, target / 4))
					)
						fail(`branch at ${offset} changes the frame state`);
				}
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
				const before = code[target / 4 - 1]!;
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
					(offset + 12 >= end ||
						code[index + 1] !== MOV_FP ||
						!isBl(code[index + 2]!) ||
						code[index + 3] !== LDP_FRAME)
				)
					fail(`return address saved at ${offset} for more than a call`);
				if (
					(instruction & 0x008003e0) === 0x008003e0 &&
					instruction !== STP_FRAME &&
					(instruction !== LDP_FRAME ||
						(returnRestore !== MOV_SP_FP &&
							code[index - 1] !== returnRestore &&
							!isBl(code[index - 1]!)))
				)
					fail(`unexpected stack pointer writeback at ${offset}`);
				// Saved registers go in pairs, at an offset from SP that has a sign.
				if (
					(instruction & 0xff8003e0) >>> 0 === 0xa90003e0 &&
					((instruction & (0x40 << 15)) !== 0 ||
						((instruction >>> 15) & 0x3f) * 8 + 16 > frame)
				)
					fail(`pair at ${offset} outside the ${frame}-byte frame`);
				break;
			case instructionClass.return:
				if (instruction !== RET) break;
				if (isBodyReturn(code, bodies, offset, lastReturn, lastCall)) {
					lastReturn = offset;
					break;
				}
				lastReturn = offset;
				if (
					offset < 8 ||
					code[index - 1] !== LDP_FRAME ||
					code[index - 2] !== returnRestore
				)
					fail(`return at ${offset} without the epilogue`);
				break;
			case instructionClass.addSub:
				// Moving SP would invalidate subsequent frame bounds checks.
				if (rd === 31 && (instruction !== MOV_SP_FP || returnRestore !== MOV_SP_FP))
					fail(`SP written at ${offset}`);
				break;
		}
		if (rd === SCRATCH_BASE) {
			base =
				(instruction & 0xffc003ff) >>> 0 === (0x914003f1 & 0xffc003ff) >>> 0
					? ((instruction >>> 10) & 0xfff) << 12
					: -1;
		}
	}
}

/** The `size` bytes of code from `offset` as instructions. */
function wordsOf(view: DataView, offset: number, size: number): Uint32Array {
	const at = view.byteOffset + offset;
	// Archived objects may begin at an unaligned byte offset in their buffer.
	if (littleEndian && at % 4 === 0) return new Uint32Array(view.buffer, at, size / 4);
	const words = new Uint32Array(size / 4);
	for (let index = 0; index < words.length; index++)
		words[index] = view.getUint32(offset + 4 * index, true);
	return words;
}

/** Whether the return at `offset` is the one of a shared body, after the last one before it. */
function isBodyReturn(
	code: Uint32Array,
	bodies: ReadonlySet<number>,
	offset: number,
	lastReturn: number,
	lastCall: number,
): boolean {
	let body = -1;
	for (const start of bodies) if (start <= offset && start > body) body = start;
	if (body <= lastReturn) return false;
	if (lastCall < body) return true;
	return code[lastCall / 4 - 2] === STP_FRAME && code[lastCall / 4 + 1] === LDP_FRAME;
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

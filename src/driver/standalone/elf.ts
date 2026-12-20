import { EM_AARCH64, EM_X86_64 } from "../../compiler/x64/elf.ts";
import type { LinuxPackTarget } from "../pack.ts";

export { EM_AARCH64, EM_X86_64 };

/**
 * ELF64 little-endian structures the standalone writer reads from a prelinked
 * template and writes into the executable: program and section headers, the
 * dynamic section, RELA entries and symbols. Addresses stay below 2^53, so they are
 * plain numbers.
 */

export const ELF_HEADER_SIZE = 64;
export const PROGRAM_HEADER_SIZE = 56;
export const SECTION_HEADER_SIZE = 64;
export const SYMBOL_SIZE = 24;
export const RELA_SIZE = 24;
export const DYNAMIC_SIZE = 16;

export const ElfType = { relocatable: 1, executable: 2, shared: 3 } as const;
export type ElfMachine = typeof EM_X86_64 | typeof EM_AARCH64;

export function elfMachine(target: LinuxPackTarget): ElfMachine {
	return target === "aarch64-unknown-linux-gnu" ? EM_AARCH64 : EM_X86_64;
}

export function elfMachineName(machine: ElfMachine): string {
	return machine === EM_AARCH64 ? "AArch64" : "x86-64";
}

export const SegmentType = {
	load: 1,
	dynamic: 2,
	interp: 3,
	tls: 7,
	gnuStack: 0x6474e551,
} as const;
export const SegmentFlag = { execute: 1, write: 2, read: 4 } as const;

export const SectionType = {
	null: 0,
	progbits: 1,
	symtab: 2,
	strtab: 3,
	rela: 4,
	nobits: 8,
	rel: 9,
	initArray: 14,
	finiArray: 15,
	preinitArray: 16,
	group: 17,
} as const;
export const SectionFlag = {
	write: 0x1,
	alloc: 0x2,
	execute: 0x4,
	infoLink: 0x40,
	tls: 0x400,
	retain: 0x200000,
} as const;
/** Section indices at and above this one are reserved, such as `SHN_ABS`. */
export const SHN_LORESERVE = 0xff00;

export const SymbolBinding = { local: 0, global: 1, weak: 2 } as const;
export const SymbolType = {
	none: 0,
	object: 1,
	function: 2,
	section: 3,
	file: 4,
	common: 5,
	tls: 6,
	ifunc: 10,
} as const;

export const DynamicTag = {
	null: 0,
	pltRelSize: 2,
	rela: 7,
	relaSize: 8,
	relaEntry: 9,
	rel: 17,
	pltRel: 20,
	textRel: 22,
	jmpRel: 23,
	relr: 36,
	relaCount: 0x6ffffff9,
} as const;

export const Relocation = {
	none: 0,
	abs64: 1,
	pc32: 2,
	plt32: 4,
	globDat: 6,
	jumpSlot: 7,
	relative: 8,
	gotpcrel: 9,
	irelative: 37,
	gotpcrelx: 41,
	rexGotpcrelx: 42,
} as const;

const RELOCATION_NAMES: Readonly<Record<number, string>> = {
	0: "R_X86_64_NONE",
	1: "R_X86_64_64",
	2: "R_X86_64_PC32",
	3: "R_X86_64_GOT32",
	4: "R_X86_64_PLT32",
	5: "R_X86_64_COPY",
	6: "R_X86_64_GLOB_DAT",
	7: "R_X86_64_JUMP_SLOT",
	8: "R_X86_64_RELATIVE",
	9: "R_X86_64_GOTPCREL",
	10: "R_X86_64_32",
	11: "R_X86_64_32S",
	16: "R_X86_64_DTPMOD64",
	17: "R_X86_64_DTPOFF64",
	18: "R_X86_64_TPOFF64",
	19: "R_X86_64_TLSGD",
	20: "R_X86_64_TLSLD",
	21: "R_X86_64_DTPOFF32",
	22: "R_X86_64_GOTTPOFF",
	23: "R_X86_64_TPOFF32",
	24: "R_X86_64_PC64",
	26: "R_X86_64_GOTPC32",
	37: "R_X86_64_IRELATIVE",
	41: "R_X86_64_GOTPCRELX",
	42: "R_X86_64_REX_GOTPCRELX",
};

export function relocationName(type: number): string {
	return RELOCATION_NAMES[type] ?? `relocation type ${type}`;
}

export interface ProgramHeader {
	readonly type: number;
	readonly flags: number;
	readonly offset: number;
	readonly vaddr: number;
	readonly filesz: number;
	readonly memsz: number;
	readonly align: number;
}

export interface SectionHeader {
	readonly name: string;
	readonly nameOffset: number;
	readonly type: number;
	readonly flags: number;
	readonly addr: number;
	readonly offset: number;
	readonly size: number;
	readonly link: number;
	readonly info: number;
	readonly addralign: number;
	readonly entsize: number;
}

export interface RelaEntry {
	readonly offset: number;
	readonly type: number;
	readonly symbol: number;
	readonly addend: number;
}

export interface DynamicEntry {
	readonly tag: number;
	readonly value: number;
}

export interface ElfFile {
	readonly type: number;
	readonly machine: number;
	readonly entry: number;
	readonly programHeaderOffset: number;
	readonly segments: ReadonlyArray<ProgramHeader>;
	readonly sections: ReadonlyArray<SectionHeader>;
	readonly sectionNames: number;
}

export function view(bytes: Uint8Array): DataView {
	return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function u64(data: DataView, at: number): number {
	const value = data.getBigUint64(at, true);
	if (value > BigInt(Number.MAX_SAFE_INTEGER))
		throw new Error(`ELF field at ${at} exceeds 2^53`);
	return Number(value);
}

/** Headers of an ELF64 little-endian file; throws when they do not fit the file. */
export function readElfFile(bytes: Uint8Array): ElfFile {
	const data = view(bytes);
	if (
		bytes.length < ELF_HEADER_SIZE ||
		data.getUint32(0, false) !== 0x7f454c46 ||
		bytes[4] !== 2 ||
		bytes[5] !== 1
	)
		throw new Error("not an ELF64 little-endian file");
	const programHeaderOffset = u64(data, 32);
	const programHeaderCount = data.getUint16(56, true);
	const sectionHeaderOffset = u64(data, 40);
	const sectionCount = data.getUint16(60, true);
	if (
		(programHeaderCount > 0 && data.getUint16(54, true) !== PROGRAM_HEADER_SIZE) ||
		(sectionCount > 0 && data.getUint16(58, true) !== SECTION_HEADER_SIZE) ||
		programHeaderOffset + programHeaderCount * PROGRAM_HEADER_SIZE > bytes.length ||
		sectionHeaderOffset + sectionCount * SECTION_HEADER_SIZE > bytes.length
	)
		throw new Error("ELF header tables lie outside the file");
	const segments = Array.from({ length: programHeaderCount }, (_, index) =>
		readProgramHeader(data, programHeaderOffset + index * PROGRAM_HEADER_SIZE),
	);
	const sectionNames = data.getUint16(62, true);
	const raw = Array.from({ length: sectionCount }, (_, index) =>
		readSectionHeader(data, sectionHeaderOffset + index * SECTION_HEADER_SIZE, ""),
	);
	const names = raw[sectionNames];
	const sections = raw.map((section) => {
		if (
			section.type !== SectionType.nobits &&
			section.offset + section.size > bytes.length
		)
			throw new Error(`section ${section.nameOffset} lies outside the file`);
		return names === undefined
			? section
			: { ...section, name: cString(bytes, names.offset + section.nameOffset) };
	});
	return {
		type: data.getUint16(16, true),
		machine: data.getUint16(18, true),
		entry: u64(data, 24),
		programHeaderOffset,
		segments,
		sections,
		sectionNames,
	};
}

export function readProgramHeader(data: DataView, at: number): ProgramHeader {
	return {
		type: data.getUint32(at, true),
		flags: data.getUint32(at + 4, true),
		offset: u64(data, at + 8),
		vaddr: u64(data, at + 16),
		filesz: u64(data, at + 32),
		memsz: u64(data, at + 40),
		align: u64(data, at + 48),
	};
}

export function writeProgramHeader(
	data: DataView,
	at: number,
	header: ProgramHeader,
): void {
	data.setUint32(at, header.type, true);
	data.setUint32(at + 4, header.flags, true);
	data.setBigUint64(at + 8, BigInt(header.offset), true);
	data.setBigUint64(at + 16, BigInt(header.vaddr), true);
	data.setBigUint64(at + 24, BigInt(header.vaddr), true);
	data.setBigUint64(at + 32, BigInt(header.filesz), true);
	data.setBigUint64(at + 40, BigInt(header.memsz), true);
	data.setBigUint64(at + 48, BigInt(header.align), true);
}

function readSectionHeader(data: DataView, at: number, name: string): SectionHeader {
	return {
		name,
		nameOffset: data.getUint32(at, true),
		type: data.getUint32(at + 4, true),
		flags: u64(data, at + 8),
		addr: u64(data, at + 16),
		offset: u64(data, at + 24),
		size: u64(data, at + 32),
		link: data.getUint32(at + 40, true),
		info: data.getUint32(at + 44, true),
		addralign: u64(data, at + 48),
		entsize: u64(data, at + 56),
	};
}

export function writeSectionHeader(
	data: DataView,
	at: number,
	section: SectionHeader,
): void {
	data.setUint32(at, section.nameOffset, true);
	data.setUint32(at + 4, section.type, true);
	data.setBigUint64(at + 8, BigInt(section.flags), true);
	data.setBigUint64(at + 16, BigInt(section.addr), true);
	data.setBigUint64(at + 24, BigInt(section.offset), true);
	data.setBigUint64(at + 32, BigInt(section.size), true);
	data.setUint32(at + 40, section.link, true);
	data.setUint32(at + 44, section.info, true);
	data.setBigUint64(at + 48, BigInt(section.addralign), true);
	data.setBigUint64(at + 56, BigInt(section.entsize), true);
}

/** Points the ELF header at a section header table of `count` entries. */
export function writeSectionTableLocation(
	data: DataView,
	offset: number,
	count: number,
	names: number,
): void {
	data.setBigUint64(40, BigInt(offset), true);
	data.setUint16(58, SECTION_HEADER_SIZE, true);
	data.setUint16(60, count, true);
	data.setUint16(62, names, true);
}

export function cString(bytes: Uint8Array, start: number): string {
	const end = bytes.indexOf(0, start);
	if (end < 0) throw new Error(`unterminated ELF string at ${start}`);
	return new TextDecoder().decode(bytes.subarray(start, end));
}

export function content(bytes: Uint8Array, section: SectionHeader): Uint8Array {
	return section.type === SectionType.nobits
		? new Uint8Array(0)
		: bytes.subarray(section.offset, section.offset + section.size);
}

export function readRela(bytes: Uint8Array): Array<RelaEntry> {
	const data = view(bytes);
	const entries: Array<RelaEntry> = [];
	for (let at = 0; at + RELA_SIZE <= bytes.length; at += RELA_SIZE) {
		const info = data.getBigUint64(at + 8, true);
		entries.push({
			offset: u64(data, at),
			type: Number(info & 0xffff_ffffn),
			symbol: Number(info >> 32n),
			addend: Number(data.getBigInt64(at + 16, true)),
		});
	}
	return entries;
}

export function writeRela(data: DataView, at: number, entry: RelaEntry): void {
	data.setBigUint64(at, BigInt(entry.offset), true);
	data.setBigUint64(at + 8, (BigInt(entry.symbol) << 32n) | BigInt(entry.type), true);
	data.setBigInt64(at + 16, BigInt(entry.addend), true);
}

export function readDynamic(bytes: Uint8Array): Array<DynamicEntry> {
	const data = view(bytes);
	const entries: Array<DynamicEntry> = [];
	for (let at = 0; at + DYNAMIC_SIZE <= bytes.length; at += DYNAMIC_SIZE) {
		const tag = Number(data.getBigInt64(at, true));
		entries.push({ tag, value: u64(data, at + 8) });
		if (tag === DynamicTag.null) break;
	}
	return entries;
}

export interface SymbolEntry {
	readonly nameOffset: number;
	readonly binding: number;
	readonly type: number;
	readonly other: number;
	readonly section: number;
	readonly value: number;
	readonly size: number;
}

export function readSymbol(data: DataView, at: number): SymbolEntry {
	const info = data.getUint8(at + 4);
	return {
		nameOffset: data.getUint32(at, true),
		binding: info >>> 4,
		type: info & 0xf,
		other: data.getUint8(at + 5),
		section: data.getUint16(at + 6, true),
		value: u64(data, at + 8),
		size: u64(data, at + 16),
	};
}

export function writeSymbol(data: DataView, at: number, symbol: SymbolEntry): void {
	data.setUint32(at, symbol.nameOffset, true);
	data.setUint8(at + 4, (symbol.binding << 4) | symbol.type);
	data.setUint8(at + 5, symbol.other);
	data.setUint16(at + 6, symbol.section, true);
	data.setBigUint64(at + 8, BigInt(symbol.value), true);
	data.setBigUint64(at + 16, BigInt(symbol.size), true);
}

export const alignUp = (value: number, to: number): number =>
	to <= 1 ? value : Math.ceil(value / to) * to;

/** The smallest offset at or after `from` that is congruent to `vaddr` modulo `align`. */
export function congruentOffset(from: number, vaddr: number, align: number): number {
	const remainder = (((vaddr - from) % align) + align) % align;
	return from + remainder;
}

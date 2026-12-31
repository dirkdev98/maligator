import type { Relocation as Arm64Relocation } from "./arm64/assembler.ts";
import { JUMP_BLOCK } from "./x64/assembler.ts";
import type { X64Relocation } from "./x64/assembler.ts";

/**
 * A minimal ELF64 relocatable writer for one family per object, and a reader
 * for the objects it is checked against. Like the Mach-O writer, one family per
 * object keeps each machine record independently reusable: the linker reapplies
 * every relocation, so an edit replaces only the edited family's object.
 */

/** Mergeable UTF-8 source paths named by linked definition rows. */
export const ELF_PATH_SECTION = ".rodata.str1.1";
export const ELF_PATH_SYMBOL = ".Lmal_poc_file";

const ET_REL = 1;
export const EM_X86_64 = 62;
export const EM_AARCH64 = 183;
export const SectionType = {
	null: 0,
	progbits: 1,
	symtab: 2,
	strtab: 3,
	rela: 4,
	nobits: 8,
} as const;
export const SectionFlag = {
	write: 0x1,
	alloc: 0x2,
	execute: 0x4,
	merge: 0x10,
	strings: 0x20,
	infoLink: 0x40,
	/** SHF_GNU_RETAIN: keeps a section that only `__start_`/`__stop_` symbols reach. */
	retain: 0x200000,
} as const;
export const SymbolBinding = { local: 0, global: 1 } as const;
export const SymbolType = { none: 0, object: 1, function: 2, section: 3 } as const;
export const RelocationType = {
	abs64: 1,
	pc32: 2,
	plt32: 4,
	abs32: 10,
	pc64: 24,
} as const;
const SHN_UNDEF = 0;
const SHN_ABS = 0xfff1;

const RELOCATION_TYPES: Readonly<Record<X64Relocation["kind"], number>> = {
	abs64: RelocationType.abs64,
	pc32: RelocationType.pc32,
	plt32: RelocationType.plt32,
	abs32: RelocationType.abs32,
	pc64: RelocationType.pc64,
};

export const Arm64RelocationType = {
	pointer64: 257,
	prel32: 261,
	page21: 275,
	pageoff12: 277,
	jump26: 282,
	branch26: 283,
	loadoff12: 285,
} as const;

const OBJECT_RELOCATIONS = {
	...RELOCATION_TYPES,
	...Arm64RelocationType,
	value12: Arm64RelocationType.pageoff12,
};

type Arm64ObjectRelocation = Omit<Arm64Relocation, "kind"> & {
	readonly kind: Arm64Relocation["kind"] | "prel32";
	readonly addend: number;
};

type ObjectRelocation = X64Relocation | Arm64ObjectRelocation;

export interface ElfSectionSpec<Relocation extends ObjectRelocation = X64Relocation> {
	readonly bytes: Uint8Array;
	readonly relocations: ReadonlyArray<Relocation>;
}

export interface ElfObjectSpec<Relocation extends ObjectRelocation = X64Relocation> {
	readonly text: ElfSectionSpec<Relocation>;
	/**
	 * Rows the runtime pack walks between `__start_<name>` and `__stop_<name>`, or a
	 * constant, which the linker drops when nothing reaches it.
	 */
	readonly data?: ElfSectionSpec<Relocation> & {
		readonly name: string;
		readonly constant?: true;
	};
	/** A writable section only the object's own code addresses. */
	readonly sites?: ElfSectionSpec<Relocation>;
	/** NUL-terminated strings merged by the linker. */
	readonly strings?: ElfSectionSpec<Relocation>;
	/** Defined symbols; external unless `local`. */
	readonly symbols: ReadonlyArray<{
		readonly name: string;
		/** An absolute one has `offset` for its value, wherever anything ends up. */
		readonly section: "text" | "data" | "strings" | "sites" | "absolute";
		readonly offset: number;
		readonly size: number;
		readonly local?: boolean;
	}>;
}

export interface WrittenElf {
	readonly bytes: Uint8Array;
	/** File range of the unplaced `.text` content. */
	readonly textOffset: number;
	readonly textSize: number;
	/** File offset of the data section's content, when the object has one. */
	readonly dataOffset: number | undefined;
}

const align = (value: number, to: number) => Math.ceil(value / to) * to;

/**
 * The ELF name of a symbol the shared compiler names in Mach-O form. Mach-O
 * prefixes every C-level name with an underscore and ELF does not, so the pack's
 * helpers, the entry and the family symbols all drop it here.
 */
export function elfSymbol(machOName: string): string {
	if (!machOName.startsWith("_")) throw new Error(`not a Mach-O C symbol: ${machOName}`);
	return machOName.slice(1);
}

/** Byte order of names, so symbol tables do not depend on locale or insertion order. */
function compare(left: string, right: string): number {
	return left < right ? -1 : left > right ? 1 : 0;
}

class StringTable {
	#bytes = new Uint8Array(128);
	#size = 1;
	readonly #offsets = new Map<string, number>();
	readonly #encoder = new TextEncoder();

	add(name: string): number {
		const previous = this.#offsets.get(name);
		if (previous !== undefined) return previous;
		const encoded = this.#encoder.encode(name);
		const offset = this.#size;
		this.#size += encoded.length + 1;
		if (this.#size > this.#bytes.length) {
			const grown = new Uint8Array(Math.max(this.#size, 2 * this.#bytes.length));
			grown.set(this.#bytes);
			this.#bytes = grown;
		}
		this.#bytes.set(encoded, offset);
		this.#offsets.set(name, offset);
		return offset;
	}

	bytes(): Uint8Array {
		return this.#bytes.subarray(0, this.#size);
	}
}

/** For fresh ELF slots, a 32-bit value leaves the high half already zeroed. */
function writeU64(view: DataView, at: number, value: number): void {
	if (value >>> 0 === value) view.setUint32(at, value, true);
	else view.setBigUint64(at, BigInt(value), true);
}

function writeI64(view: DataView, at: number, value: number): void {
	if ((value | 0) === value) {
		view.setInt32(at, value, true);
		if (value < 0) view.setInt32(at + 4, -1, true);
	} else view.setBigInt64(at, BigInt(value), true);
}

interface PlannedSection {
	readonly name: string;
	readonly type: number;
	readonly flags: number;
	readonly bytes: Uint8Array;
	readonly align: number;
	readonly link?: number;
	readonly info?: number;
	readonly entrySize?: number;
}

type Arm64ObjectSpec = ElfObjectSpec<Arm64ObjectRelocation> & {
	readonly machine: typeof EM_AARCH64;
};

export function writeElfObject(
	spec: (ElfObjectSpec & { readonly machine?: typeof EM_X86_64 }) | Arm64ObjectSpec,
): WrittenElf {
	const roles = (["text", "data", "strings", "sites"] as const).filter(
		(role) => spec[role],
	);
	const names = {
		text: ".text",
		data: spec.data?.name ?? "",
		strings: ELF_PATH_SECTION,
		sites: ".data",
	};
	const flags = {
		text: SectionFlag.alloc | SectionFlag.execute,
		// The pack writes each row's function index before the VM starts.
		data: spec.data?.constant
			? SectionFlag.alloc
			: SectionFlag.alloc | SectionFlag.write | SectionFlag.retain,
		strings: SectionFlag.alloc | SectionFlag.merge | SectionFlag.strings,
		sites: SectionFlag.alloc | SectionFlag.write,
	};
	// Section 0 is the null section; content sections follow in role order, then
	// each one's relocations, the non-executable stack note and the tables.
	const contentIndex = new Map(roles.map((role, index) => [role, 1 + index]));
	const relocated = roles.filter((role) => spec[role]!.relocations.length > 0);
	const noteIndex = 1 + roles.length + relocated.length;
	const symtabIndex = noteIndex + 1;
	const strtabIndex = symtabIndex + 1;
	const shstrtabIndex = strtabIndex + 1;

	// Locals first, then defined globals, then undefined ones, as the format requires.
	const byName = (left: { name: string }, right: { name: string }) =>
		compare(left.name, right.name);
	const locals = spec.symbols.filter((symbol) => symbol.local === true).sort(byName);
	const globals = spec.symbols.filter((symbol) => symbol.local !== true).sort(byName);
	const definedNames = new Set(spec.symbols.map((symbol) => symbol.name));
	// A reference to a symbol the object defines, such as a recursive call, resolves
	// to that definition like any other reference.
	const unresolved = new Set<string>();
	for (const role of roles)
		for (const { symbol } of spec[role]!.relocations)
			if (!definedNames.has(symbol)) unresolved.add(symbol);
	const undefinedNames = [...unresolved].sort(compare);
	const strings = new StringTable();
	const symbolIndex = new Map<string, number>();
	const symtab = new Uint8Array(24 * (1 + spec.symbols.length + undefinedNames.length));
	const symbols = new DataView(symtab.buffer);
	let symbolCount = 1;
	const addSymbol = (
		name: string,
		binding: number,
		type: number,
		section: number,
		value: number,
		size: number,
	) => {
		const at = 24 * symbolCount;
		symbols.setUint32(at, strings.add(name), true);
		symbols.setUint8(at + 4, (binding << 4) | type);
		symbols.setUint16(at + 6, section, true);
		writeU64(symbols, at + 8, value);
		writeU64(symbols, at + 16, size);
		symbolIndex.set(name, symbolCount++);
	};
	const typeOf = (symbol: ElfObjectSpec["symbols"][number]) =>
		spec.machine === EM_AARCH64 && symbol.local === true && symbol.name.startsWith("$")
			? SymbolType.none
			: symbol.section === "absolute"
				? SymbolType.none
				: symbol.section === "text"
					? SymbolType.function
					: SymbolType.object;
	for (const symbol of [...locals, ...globals]) {
		const section =
			symbol.section === "absolute" ? SHN_ABS : contentIndex.get(symbol.section);
		if (section === undefined)
			throw new Error(`a symbol points into the absent ${symbol.section} section`);
		addSymbol(
			symbol.name,
			symbol.local === true ? SymbolBinding.local : SymbolBinding.global,
			typeOf(symbol),
			section,
			symbol.offset,
			symbol.size,
		);
	}
	for (const name of undefinedNames)
		addSymbol(name, SymbolBinding.global, SymbolType.none, SHN_UNDEF, 0, 0);

	const codeAlign = spec.machine === EM_AARCH64 ? 16 : JUMP_BLOCK;
	const sections: Array<PlannedSection> = roles.map((role) => ({
		name: names[role],
		type: SectionType.progbits,
		flags: flags[role],
		bytes: spec[role]!.bytes,
		align: role === "text" ? codeAlign : role === "strings" ? 1 : 8,
		...(role === "strings" ? { entrySize: 1 } : {}),
	}));
	for (const role of relocated) {
		const relocations = spec[role]!.relocations;
		const bytes = new Uint8Array(24 * relocations.length);
		const view = new DataView(bytes.buffer);
		for (let index = 0; index < relocations.length; index++) {
			const relocation = relocations[index]!;
			const symbol = symbolIndex.get(relocation.symbol);
			if (symbol === undefined) throw new Error(`no symbol ${relocation.symbol}`);
			const at = 24 * index;
			writeU64(view, at, relocation.offset);
			view.setUint32(at + 8, OBJECT_RELOCATIONS[relocation.kind], true);
			view.setUint32(at + 12, symbol, true);
			writeI64(view, at + 16, relocation.addend);
		}
		sections.push({
			name: `.rela${names[role]}`,
			type: SectionType.rela,
			flags: SectionFlag.infoLink,
			bytes,
			align: 8,
			link: symtabIndex,
			info: contentIndex.get(role)!,
			entrySize: 24,
		});
	}
	// Without this note, a GNU linker gives the whole executable an executable stack.
	sections.push({
		name: ".note.GNU-stack",
		type: SectionType.progbits,
		flags: 0,
		bytes: new Uint8Array(0),
		align: 1,
	});
	sections.push({
		name: ".symtab",
		type: SectionType.symtab,
		flags: 0,
		bytes: symtab,
		align: 8,
		link: strtabIndex,
		info: 1 + locals.length,
		entrySize: 24,
	});
	sections.push({
		name: ".strtab",
		type: SectionType.strtab,
		flags: 0,
		bytes: strings.bytes(),
		align: 1,
	});
	const sectionNames = new StringTable();
	const nameOffsets = sections.map((section) => sectionNames.add(section.name));
	const shstrtabName = sectionNames.add(".shstrtab");
	sections.push({
		name: ".shstrtab",
		type: SectionType.strtab,
		flags: 0,
		bytes: sectionNames.bytes(),
		align: 1,
	});
	nameOffsets.push(shstrtabName);
	if (sections.length !== shstrtabIndex)
		throw new Error("ELF section plan is inconsistent");

	let size = 64;
	const offsets = sections.map((section) => {
		size = align(size, section.align);
		const offset = size;
		size += section.bytes.length;
		return offset;
	});
	const headerOffset = align(size, 8);
	const sectionCount = sections.length + 1;
	const bytes = new Uint8Array(headerOffset + 64 * sectionCount);
	const view = new DataView(bytes.buffer);
	bytes.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]);
	view.setUint16(16, ET_REL, true);
	view.setUint16(18, spec.machine ?? EM_X86_64, true);
	view.setUint32(20, 1, true);
	writeU64(view, 40, headerOffset);
	view.setUint16(52, 64, true);
	view.setUint16(58, 64, true);
	view.setUint16(60, sectionCount, true);
	view.setUint16(62, shstrtabIndex, true);
	sections.forEach((section, index) => {
		bytes.set(section.bytes, offsets[index]);
		const at = headerOffset + 64 * (index + 1);
		view.setUint32(at, nameOffsets[index]!, true);
		view.setUint32(at + 4, section.type, true);
		writeU64(view, at + 8, section.flags);
		writeU64(view, at + 24, offsets[index]!);
		writeU64(view, at + 32, section.bytes.length);
		view.setUint32(at + 40, section.link ?? 0, true);
		view.setUint32(at + 44, section.info ?? 0, true);
		writeU64(view, at + 48, section.align);
		writeU64(view, at + 56, section.entrySize ?? 0);
	});
	const data = roles.indexOf("data");
	return {
		bytes,
		textOffset: offsets[0]!,
		textSize: spec.text.bytes.length,
		dataOffset: data < 0 ? undefined : offsets[data],
	};
}

export interface ElfSection {
	readonly index: number;
	readonly name: string;
	readonly type: number;
	readonly flags: number;
	readonly offset: number;
	readonly size: number;
	readonly link: number;
	readonly info: number;
	readonly align: number;
}

export interface ElfSymbol {
	readonly name: string;
	readonly binding: number;
	readonly type: number;
	/** Section index; 0 when undefined. */
	readonly section: number;
	readonly value: number;
	readonly size: number;
}

export interface ElfRelocation {
	readonly offset: number;
	readonly symbol: ElfSymbol;
	readonly type: number;
	readonly addend: number;
}

export interface ElfImage {
	readonly type: number;
	readonly machine: number;
	readonly sections: ReadonlyArray<ElfSection>;
	readonly symbols: ReadonlyArray<ElfSymbol>;
	/** The first global symbol's index, from `.symtab`'s `sh_info`. */
	readonly firstGlobal: number;
	/** Relocations that apply to section `index`. */
	relocations(index: number): ReadonlyArray<ElfRelocation>;
	content(section: ElfSection): Uint8Array;
}

const decoder = new TextDecoder();

function unreadable(message: string): never {
	throw new Error(`not a readable ELF64 object: ${message}`);
}

function readU64(view: DataView, at: number): number {
	const low = view.getUint32(at, true);
	const high = view.getUint32(at + 4, true);
	return high * 2 ** 32 + low;
}

function readI64(view: DataView, at: number): number {
	const low = view.getUint32(at, true);
	const high = view.getInt32(at + 4, true);
	return high * 2 ** 32 + low;
}

type VisitRelocation = (
	offset: number,
	name: string,
	type: number,
	addend: number,
	symbolIndex: number,
) => void;

/** Reads the ELF tables directly from the object, without materializing relocation rows. */
export class ElfTables {
	readonly #bytes: Uint8Array;
	readonly #view: DataView;
	readonly type: number;
	readonly machine: number;
	readonly sections: ReadonlyArray<ElfSection>;
	readonly firstGlobal: number;
	readonly #symbolNames: Array<string> = [];
	readonly #symbolsAt: number;

	constructor(bytes: Uint8Array) {
		this.#bytes = bytes;
		const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
		this.#view = view;
		if (bytes.length < 64 || view.getUint32(0, false) !== 0x7f454c46) unreadable("magic");
		if (bytes[4] !== 2 || bytes[5] !== 1) unreadable("class or byte order");
		this.type = view.getUint16(16, true);
		this.machine = view.getUint16(18, true);
		const headerOffset = readU64(view, 40);
		const sectionCount = view.getUint16(60, true);
		const shstrndx = view.getUint16(62, true);
		if (
			view.getUint16(58, true) !== 64 ||
			headerOffset + 64 * sectionCount > bytes.length
		)
			unreadable("section header table");

		const sections: Array<ElfSection & { name: string }> = [];
		for (let index = 0; index < sectionCount; index++) {
			const at = headerOffset + 64 * index;
			const offset = readU64(view, at + 24);
			const size = readU64(view, at + 32);
			const type = view.getUint32(at + 4, true);
			if (type !== SectionType.nobits && offset + size > bytes.length)
				unreadable(`section ${index} bounds`);
			sections.push({
				index,
				name: "",
				type,
				flags: readU64(view, at + 8),
				offset,
				size,
				link: view.getUint32(at + 40, true),
				info: view.getUint32(at + 44, true),
				align: readU64(view, at + 48),
			});
		}
		const names = sections[shstrndx] ?? unreadable("no section name table");
		for (const section of sections) {
			const nameAt = view.getUint32(headerOffset + 64 * section.index, true);
			section.name = this.#string(names.offset + nameAt);
		}
		this.sections = sections;

		const symtab = sections.find((section) => section.type === SectionType.symtab);
		this.firstGlobal = symtab?.info ?? 0;
		this.#symbolsAt = symtab?.offset ?? 0;
		if (symtab) {
			const strtab = sections[symtab.link] ?? unreadable("symbol string table");
			for (let at = symtab.offset; at < symtab.offset + symtab.size; at += 24) {
				const name = this.#string(strtab.offset + view.getUint32(at, true));
				// A partial symbol at the end of the object must fail even when
				// the consumer never asks for its type, value or size.
				if (at + 24 > bytes.length) view.getUint32(at + 20, true);
				this.#symbolNames.push(name);
			}
		}
	}

	#string(start: number): string {
		const end = this.#bytes.indexOf(0, start);
		if (end < 0) unreadable("unterminated string");
		return decoder.decode(this.#bytes.subarray(start, end));
	}

	get symbolCount(): number {
		return this.#symbolNames.length;
	}

	symbolName(index: number): string {
		return this.#symbolNames[index] ?? unreadable("relocation symbol index");
	}

	symbolInfo(index: number): number {
		return this.#view.getUint8(this.#symbolsAt + 24 * index + 4);
	}

	symbolSection(index: number): number {
		return this.#view.getUint16(this.#symbolsAt + 24 * index + 6, true);
	}

	symbolValue(index: number): number {
		return readU64(this.#view, this.#symbolsAt + 24 * index + 8);
	}

	symbolSize(index: number): number {
		return readU64(this.#view, this.#symbolsAt + 24 * index + 16);
	}

	forEachRelocation(index: number, visit: VisitRelocation): void {
		const table = this.sections.find(
			(section) => section.type === SectionType.rela && section.info === index,
		);
		if (!table) return;
		const view = this.#view;
		const end = table.offset + table.size;
		for (let at = table.offset; at < end; at += 24) {
			const offset = readU64(view, at);
			const symbol = view.getUint32(at + 12, true);
			const name = this.symbolName(symbol);
			visit(offset, name, view.getUint32(at + 8, true), readI64(view, at + 16), symbol);
		}
	}

	content(section: ElfSection): Uint8Array {
		return this.#bytes.subarray(section.offset, section.offset + section.size);
	}
}

export function readElf(bytes: Uint8Array): ElfImage {
	const tables = new ElfTables(bytes);
	const { type, machine, firstGlobal, sections } = tables;
	const symbols: Array<ElfSymbol> = [];
	for (let index = 0; index < tables.symbolCount; index++) {
		const info = tables.symbolInfo(index);
		symbols.push({
			name: tables.symbolName(index),
			binding: info >>> 4,
			type: info & 0xf,
			section: tables.symbolSection(index),
			value: tables.symbolValue(index),
			size: tables.symbolSize(index),
		});
	}
	return {
		type,
		machine,
		sections,
		symbols,
		firstGlobal,
		relocations(index) {
			const out: Array<ElfRelocation> = [];
			tables.forEachRelocation(index, (offset, _name, type, addend, symbol) => {
				out.push({ offset, symbol: symbols[symbol]!, type, addend });
			});
			return out;
		},
		content(section) {
			return tables.content(section);
		},
	};
}

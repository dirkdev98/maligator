import type { Relocation as Arm64Relocation } from "../arm64.ts";
import type { X64Relocation } from "./assembler.ts";

/**
 * A minimal ELF64 relocatable writer for one family per object, and a reader
 * for the objects it is checked against. Like the Mach-O writer, one family per
 * object keeps each machine record independently reusable: the linker reapplies
 * every relocation, so an edit replaces only the edited family's object.
 */

const ET_REL = 1;
export const EM_X86_64 = 62;
export const EM_AARCH64 = 183;
export const SectionType = {
	null: 0,
	progbits: 1,
	symtab: 2,
	strtab: 3,
	rela: 4,
} as const;
export const SectionFlag = {
	write: 0x1,
	alloc: 0x2,
	execute: 0x4,
	infoLink: 0x40,
	/** SHF_GNU_RETAIN: keeps a section that only `__start_`/`__stop_` symbols reach. */
	retain: 0x200000,
} as const;
export const SymbolBinding = { local: 0, global: 1 } as const;
export const SymbolType = { none: 0, object: 1, function: 2, section: 3 } as const;
export const RelocationType = { abs64: 1, pc32: 2, plt32: 4 } as const;
const SHN_UNDEF = 0;

const RELOCATION_TYPES: Readonly<Record<X64Relocation["kind"], number>> = {
	abs64: RelocationType.abs64,
	pc32: RelocationType.pc32,
	plt32: RelocationType.plt32,
};

export const Arm64RelocationType = {
	pointer64: 257,
	page21: 275,
	pageoff12: 277,
	jump26: 282,
	branch26: 283,
} as const;

const OBJECT_RELOCATIONS = { ...RELOCATION_TYPES, ...Arm64RelocationType };

type ObjectRelocation = X64Relocation | (Arm64Relocation & { readonly addend: number });

export interface ElfSectionSpec<Relocation extends ObjectRelocation = X64Relocation> {
	readonly bytes: Uint8Array;
	readonly relocations: ReadonlyArray<Relocation>;
}

export interface ElfObjectSpec<Relocation extends ObjectRelocation = X64Relocation> {
	readonly text: ElfSectionSpec<Relocation>;
	/** Rows the runtime pack walks between `__start_<name>` and `__stop_<name>`. */
	readonly data?: ElfSectionSpec<Relocation> & { readonly name: string };
	/** A writable section only the object's own code addresses. */
	readonly sites?: ElfSectionSpec<Relocation>;
	/** Defined symbols; external unless `local`. */
	readonly symbols: ReadonlyArray<{
		readonly name: string;
		readonly section: "text" | "data" | "sites";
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
	readonly #bytes: Array<number> = [0];
	readonly #offsets = new Map<string, number>();
	readonly #encoder = new TextEncoder();

	add(name: string): number {
		let offset = this.#offsets.get(name);
		if (offset === undefined) {
			offset = this.#bytes.length;
			this.#bytes.push(...this.#encoder.encode(name), 0);
			this.#offsets.set(name, offset);
		}
		return offset;
	}

	bytes(): Uint8Array {
		return Uint8Array.from(this.#bytes);
	}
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

type Arm64ObjectSpec = ElfObjectSpec<Arm64Relocation & { readonly addend: number }> & {
	readonly machine: typeof EM_AARCH64;
};

export function writeElfObject(
	spec: (ElfObjectSpec & { readonly machine?: typeof EM_X86_64 }) | Arm64ObjectSpec,
): WrittenElf {
	const roles = (["text", "data", "sites"] as const).filter((role) => spec[role]);
	const names = { text: ".text", data: spec.data?.name ?? "", sites: ".data" };
	const flags = {
		text: SectionFlag.alloc | SectionFlag.execute,
		// The pack writes each row's function index before the VM starts.
		data: SectionFlag.alloc | SectionFlag.write | SectionFlag.retain,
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
	const undefinedNames = [
		...new Set(
			roles.flatMap((role) =>
				spec[role]!.relocations.map((relocation) => relocation.symbol),
			),
		),
	]
		.filter((name) => !definedNames.has(name))
		.sort(compare);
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
		symbols.setBigUint64(at + 8, BigInt(value), true);
		symbols.setBigUint64(at + 16, BigInt(size), true);
		symbolIndex.set(name, symbolCount++);
	};
	const typeOf = (symbol: ElfObjectSpec["symbols"][number]) =>
		spec.machine === EM_AARCH64 && symbol.local === true && symbol.name.startsWith("$")
			? SymbolType.none
			: symbol.section === "text"
				? SymbolType.function
				: SymbolType.object;
	for (const symbol of [...locals, ...globals]) {
		const section = contentIndex.get(symbol.section);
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

	const sections: Array<PlannedSection> = roles.map((role) => ({
		name: names[role],
		type: SectionType.progbits,
		flags: flags[role],
		bytes: spec[role]!.bytes,
		align: role === "text" ? 16 : 8,
	}));
	for (const role of relocated) {
		const relocations = spec[role]!.relocations;
		const bytes = new Uint8Array(24 * relocations.length);
		const view = new DataView(bytes.buffer);
		relocations.forEach((relocation, index) => {
			const symbol = symbolIndex.get(relocation.symbol);
			if (symbol === undefined) throw new Error(`no symbol ${relocation.symbol}`);
			view.setBigUint64(24 * index, BigInt(relocation.offset), true);
			view.setBigUint64(
				24 * index + 8,
				(BigInt(symbol) << 32n) | BigInt(OBJECT_RELOCATIONS[relocation.kind]),
				true,
			);
			view.setBigInt64(24 * index + 16, BigInt(relocation.addend), true);
		});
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
	view.setBigUint64(40, BigInt(headerOffset), true);
	view.setUint16(52, 64, true);
	view.setUint16(58, 64, true);
	view.setUint16(60, sectionCount, true);
	view.setUint16(62, shstrtabIndex, true);
	sections.forEach((section, index) => {
		bytes.set(section.bytes, offsets[index]);
		const at = headerOffset + 64 * (index + 1);
		view.setUint32(at, nameOffsets[index]!, true);
		view.setUint32(at + 4, section.type, true);
		view.setBigUint64(at + 8, BigInt(section.flags), true);
		view.setBigUint64(at + 24, BigInt(offsets[index]!), true);
		view.setBigUint64(at + 32, BigInt(section.bytes.length), true);
		view.setUint32(at + 40, section.link ?? 0, true);
		view.setUint32(at + 44, section.info ?? 0, true);
		view.setBigUint64(at + 48, BigInt(section.align), true);
		view.setBigUint64(at + 56, BigInt(section.entrySize ?? 0), true);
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

export function readElf(bytes: Uint8Array): ElfImage {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const fail = (message: string): never => {
		throw new Error(`not a readable ELF64 object: ${message}`);
	};
	if (bytes.length < 64 || view.getUint32(0, false) !== 0x7f454c46) fail("magic");
	if (bytes[4] !== 2 || bytes[5] !== 1) fail("class or byte order");
	const number = (at: number) => Number(view.getBigUint64(at, true));
	const headerOffset = number(40);
	const sectionCount = view.getUint16(60, true);
	const shstrndx = view.getUint16(62, true);
	if (view.getUint16(58, true) !== 64 || headerOffset + 64 * sectionCount > bytes.length)
		fail("section header table");
	const raw = Array.from({ length: sectionCount }, (_, index) => {
		const at = headerOffset + 64 * index;
		const offset = number(at + 24);
		const size = number(at + 32);
		const type = view.getUint32(at + 4, true);
		if (type !== 8 && offset + size > bytes.length) fail(`section ${index} bounds`);
		return {
			index,
			nameOffset: view.getUint32(at, true),
			type,
			flags: number(at + 8),
			offset,
			size,
			link: view.getUint32(at + 40, true),
			info: view.getUint32(at + 44, true),
			align: number(at + 48),
		};
	});
	const cString = (start: number) => {
		const end = bytes.indexOf(0, start);
		if (end < 0) fail("unterminated string");
		return decoder.decode(bytes.subarray(start, end));
	};
	const names = raw[shstrndx] ?? fail("no section name table");
	const sections: Array<ElfSection> = raw.map(({ nameOffset, ...section }) => ({
		...section,
		name: cString(names.offset + nameOffset),
	}));
	const symtab = sections.find((section) => section.type === SectionType.symtab);
	const symbols: Array<ElfSymbol> = [];
	if (symtab) {
		const strtab = sections[symtab.link] ?? fail("symbol string table");
		for (let at = symtab.offset; at < symtab.offset + symtab.size; at += 24) {
			const info = view.getUint8(at + 4);
			symbols.push({
				name: cString(strtab.offset + view.getUint32(at, true)),
				binding: info >>> 4,
				type: info & 0xf,
				section: view.getUint16(at + 6, true),
				value: number(at + 8),
				size: number(at + 16),
			});
		}
	}
	return {
		type: view.getUint16(16, true),
		machine: view.getUint16(18, true),
		sections,
		symbols,
		firstGlobal: symtab?.info ?? 0,
		relocations(index) {
			const table = sections.find(
				(section) => section.type === SectionType.rela && section.info === index,
			);
			if (!table) return [];
			const out: Array<ElfRelocation> = [];
			for (let at = table.offset; at < table.offset + table.size; at += 24) {
				const info = view.getBigUint64(at + 8, true);
				out.push({
					offset: number(at),
					symbol: symbols[Number(info >> 32n)] ?? fail("relocation symbol index"),
					type: Number(info & 0xffff_ffffn),
					addend: Number(view.getBigInt64(at + 16, true)),
				});
			}
			return out;
		},
		content(section) {
			return bytes.subarray(section.offset, section.offset + section.size);
		},
	};
}

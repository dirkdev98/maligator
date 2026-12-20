import { ELF_DEFINITION_SECTION, SOURCE_ROOT_SYMBOL } from "../../compiler/abi.ts";
import { ENTRY_SYMBOL } from "../../compiler/graph.ts";
import { elfSymbol } from "../../compiler/x64/elf.ts";
import {
	INSTALLER_COUNT_SYMBOL,
	INSTALLER_ROWS_OFFSET,
	INSTALLER_ROWS_SYMBOL,
} from "../image/installers.ts";
import {
	ElfType,
	SECTION_HEADER_SIZE,
	SYMBOL_SIZE,
	SectionFlag,
	SectionType,
	SymbolBinding,
	SymbolType,
	alignUp,
	view,
	writeSectionHeader,
	writeSectionTableLocation,
	writeSymbol,
} from "./elf.ts";
import type { ElfMachine } from "./elf.ts";

/** Where the writer places what the application brings, in the template's address space. */
export const REGION_NAMES = {
	code: "mal_app_text",
	rodata: "mal_app_rodata",
	data: "mal_app_data",
} as const;
export type RegionRole = keyof typeof REGION_NAMES;

export const REGION_ALIGNMENT: Readonly<Record<RegionRole, number>> = {
	code: 64,
	rodata: 16,
	data: 16,
};

/** Symbols the runtime takes from the application, by role; the writer defines them. */
export const APPLICATION_SYMBOLS = {
	entry: elfSymbol(ENTRY_SYMBOL),
	sourceRoot: elfSymbol(SOURCE_ROOT_SYMBOL),
	definitionsStart: `__start_${ELF_DEFINITION_SECTION}`,
	definitionsStop: `__stop_${ELF_DEFINITION_SECTION}`,
	installerCount: elfSymbol(INSTALLER_COUNT_SYMBOL),
	installerRows: elfSymbol(INSTALLER_ROWS_SYMBOL),
} as const;
export type ApplicationSymbol = keyof typeof APPLICATION_SYMBOLS;
export const APPLICATION_ROLES = Object.keys(
	APPLICATION_SYMBOLS,
) as Array<ApplicationSymbol>;
export const ENTRY = APPLICATION_SYMBOLS.entry;

export type Capacities = Readonly<Record<RegionRole, number>>;

/**
 * The object a template is linked from in place of an application: one NOBITS
 * section per region, so the linker reserves address space with the right
 * permissions but no file bytes, and an empty definition section, so it defines
 * the bounds the runtime walks. It defines the entry, the source root and the
 * installer table at the start of their regions, which keeps the pack's default
 * table out; the writer moves every reference to them.
 *
 * Every section carries SHF_GNU_RETAIN, since nothing the runtime references keeps
 * the data region alive under `--gc-sections`.
 */
export function templateStub(capacities: Capacities, machine: ElfMachine): Uint8Array {
	const sections = [
		{
			name: REGION_NAMES.code,
			type: SectionType.nobits,
			flags: SectionFlag.alloc | SectionFlag.execute | SectionFlag.retain,
			size: capacities.code,
			align: REGION_ALIGNMENT.code,
		},
		{
			name: REGION_NAMES.rodata,
			type: SectionType.nobits,
			flags: SectionFlag.alloc | SectionFlag.retain,
			size: capacities.rodata,
			align: REGION_ALIGNMENT.rodata,
		},
		{
			name: REGION_NAMES.data,
			type: SectionType.nobits,
			flags: SectionFlag.alloc | SectionFlag.write | SectionFlag.retain,
			size: capacities.data,
			align: REGION_ALIGNMENT.data,
		},
		{
			name: ELF_DEFINITION_SECTION,
			type: SectionType.progbits,
			flags: SectionFlag.alloc | SectionFlag.write | SectionFlag.retain,
			size: 0,
			align: 8,
		},
		// Without it the linker gives the executable an executable stack.
		{ name: ".note.GNU-stack", type: SectionType.progbits, flags: 0, size: 0, align: 1 },
	];
	const symtabIndex = 1 + sections.length;
	const strtabIndex = symtabIndex + 1;
	const shstrtabIndex = strtabIndex + 1;

	const strings = new StringTable();
	const symbols = [
		{ name: ENTRY, type: SymbolType.function, section: 1, value: 0 },
		{
			name: APPLICATION_SYMBOLS.sourceRoot,
			type: SymbolType.object,
			section: 2,
			value: 0,
		},
		{
			name: APPLICATION_SYMBOLS.installerCount,
			type: SymbolType.object,
			section: 3,
			value: 0,
		},
		{
			name: APPLICATION_SYMBOLS.installerRows,
			type: SymbolType.object,
			section: 3,
			value: INSTALLER_ROWS_OFFSET,
		},
	];
	const symtab = new Uint8Array(SYMBOL_SIZE * (1 + symbols.length));
	symbols.forEach((symbol, index) =>
		writeSymbol(view(symtab), SYMBOL_SIZE * (1 + index), {
			nameOffset: strings.add(symbol.name),
			binding: SymbolBinding.global,
			type: symbol.type,
			other: 0,
			section: symbol.section,
			value: symbol.value,
			size: 0,
		}),
	);
	const strtab = strings.bytes();
	const names = new StringTable();
	const nameOffsets = [
		...sections.map((section) => names.add(section.name)),
		names.add(".symtab"),
		names.add(".strtab"),
		names.add(".shstrtab"),
	];
	const shstrtab = names.bytes();

	const symtabOffset = alignUp(64, 8);
	const strtabOffset = symtabOffset + symtab.length;
	const shstrtabOffset = strtabOffset + strtab.length;
	const headerOffset = alignUp(shstrtabOffset + shstrtab.length, 8);
	const count = shstrtabIndex + 1;
	const bytes = new Uint8Array(headerOffset + count * SECTION_HEADER_SIZE);
	const data = view(bytes);
	bytes.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]);
	data.setUint16(16, ElfType.relocatable, true);
	data.setUint16(18, machine, true);
	data.setUint32(20, 1, true);
	data.setUint16(52, 64, true);
	writeSectionTableLocation(data, headerOffset, count, shstrtabIndex);
	bytes.set(symtab, symtabOffset);
	bytes.set(strtab, strtabOffset);
	bytes.set(shstrtab, shstrtabOffset);

	const header = (index: number) => headerOffset + index * SECTION_HEADER_SIZE;
	sections.forEach((section, index) =>
		writeSectionHeader(data, header(1 + index), {
			name: section.name,
			nameOffset: nameOffsets[index]!,
			type: section.type,
			flags: section.flags,
			addr: 0,
			offset: symtabOffset,
			size: section.size,
			link: 0,
			info: 0,
			addralign: section.align,
			entsize: 0,
		}),
	);
	const table = (
		index: number,
		nameIndex: number,
		type: number,
		offset: number,
		size: number,
		extra: { link?: number; info?: number; entsize?: number; align: number },
	) =>
		writeSectionHeader(data, header(index), {
			name: "",
			nameOffset: nameOffsets[nameIndex]!,
			type,
			flags: 0,
			addr: 0,
			offset,
			size,
			link: extra.link ?? 0,
			info: extra.info ?? 0,
			addralign: extra.align,
			entsize: extra.entsize ?? 0,
		});
	table(symtabIndex, sections.length, SectionType.symtab, symtabOffset, symtab.length, {
		link: strtabIndex,
		// Every symbol is global.
		info: 1,
		entsize: SYMBOL_SIZE,
		align: 8,
	});
	table(
		strtabIndex,
		sections.length + 1,
		SectionType.strtab,
		strtabOffset,
		strtab.length,
		{
			align: 1,
		},
	);
	table(
		shstrtabIndex,
		sections.length + 2,
		SectionType.strtab,
		shstrtabOffset,
		shstrtab.length,
		{ align: 1 },
	);
	return bytes;
}

export class StringTable {
	readonly #chunks: Array<Uint8Array> = [new Uint8Array(1)];
	readonly #offsets = new Map<string, number>();
	readonly #encoder = new TextEncoder();
	#size = 1;

	/** A table continuing `initial`, whose first byte must be NUL. */
	constructor(initial?: Uint8Array) {
		if (initial !== undefined && initial.length > 0) {
			this.#chunks[0] = initial;
			this.#size = initial.length;
		}
	}

	add(name: string): number {
		let offset = this.#offsets.get(name);
		if (offset === undefined) {
			const encoded = this.#encoder.encode(`${name}\0`);
			offset = this.#size;
			this.#chunks.push(encoded);
			this.#size += encoded.length;
			this.#offsets.set(name, offset);
		}
		return offset;
	}

	bytes(): Uint8Array {
		const out = new Uint8Array(this.#size);
		let at = 0;
		for (const chunk of this.#chunks) {
			out.set(chunk, at);
			at += chunk.length;
		}
		return out;
	}
}

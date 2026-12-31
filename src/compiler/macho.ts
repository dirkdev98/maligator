import type { Relocation } from "./arm64/assembler.ts";

/**
 * A minimal arm64 Mach-O MH_OBJECT writer for one family per object, and a reader
 * for the objects and linked images it is checked against. One family per object
 * keeps each machine record independently reusable: an edit replaces only the
 * edited family's object, and the linker reapplies every relocation.
 */

/** Mergeable UTF-8 source paths named by linked definition rows. */
export const MACHO_PATH_SECTION = "__cstring";
export const MACHO_PATH_SYMBOL = "l_mal_poc_file";
export const CSTRING_LITERALS = 2;

const MH_MAGIC_64 = 0xfeedfacf;
const CPU_TYPE_ARM64 = 0x0100000c;
const MH_OBJECT = 1;
const MH_SUBSECTIONS_VIA_SYMBOLS = 0x2000;
const LC_SEGMENT_64 = 0x19;
const LC_SYMTAB = 0x2;
const LC_DYSYMTAB = 0xb;
const LC_BUILD_VERSION = 0x32;
const PLATFORM_MACOS = 1;
const S_ATTR_PURE_INSTRUCTIONS = 0x80000000;
const S_ATTR_SOME_INSTRUCTIONS = 0x00000400;
const S_ATTR_LIVE_SUPPORT = 0x08000000;
const N_EXT = 0x01;
const N_ABS = 0x02;
const N_SECT = 0x0e;
const N_TYPE = 0x0e;
const N_STAB = 0xe0;

export const RelocationType = {
	unsigned: 0,
	subtractor: 1,
	branch26: 2,
	page21: 3,
	pageoff12: 4,
	addend: 10,
} as const;

type SectionRelocation =
	| Relocation
	| {
			readonly kind: "pointer32" | "subtractor32";
			readonly offset: number;
			readonly symbol: string;
	  };

const RELOCATION_FORMS: Readonly<
	Record<SectionRelocation["kind"], { type: number; pcRelative: boolean; length: number }>
> = {
	branch26: { type: RelocationType.branch26, pcRelative: true, length: 2 },
	page21: { type: RelocationType.page21, pcRelative: true, length: 2 },
	pageoff12: { type: RelocationType.pageoff12, pcRelative: false, length: 2 },
	loadoff12: { type: RelocationType.pageoff12, pcRelative: false, length: 2 },
	// The offset in its page of an absolute symbol below 4096 is its value.
	value12: { type: RelocationType.pageoff12, pcRelative: false, length: 2 },
	subtractor32: { type: RelocationType.subtractor, pcRelative: false, length: 2 },
	pointer32: { type: RelocationType.unsigned, pcRelative: false, length: 2 },
	pointer64: { type: RelocationType.unsigned, pcRelative: false, length: 3 },
};

export interface SectionSpec {
	readonly segment: string;
	readonly name: string;
	readonly bytes: Uint8Array;
	/** In increasing order of their offsets, as code is assembled and rows are laid out. */
	readonly relocations: ReadonlyArray<SectionRelocation>;
	/** Whether the linker keeps it once something it refers to is kept. */
	readonly isLiveSupport?: boolean;
}

export interface ObjectSpec {
	readonly text: SectionSpec;
	/** A section for data the runtime pack reads, such as a closure's definition row. */
	readonly data?: SectionSpec;
	/** A writable section only the object's own code addresses. */
	readonly sites?: SectionSpec;
	/** NUL-terminated strings merged by the linker. */
	readonly strings?: SectionSpec;
	/** Defined symbols and where they point; external unless `local`. */
	readonly symbols: ReadonlyArray<{
		readonly name: string;
		/** An absolute one has `offset` for its value, wherever anything ends up. */
		readonly section: "text" | "data" | "strings" | "sites" | "absolute";
		readonly offset: number;
		readonly local?: boolean;
	}>;
	/** `major.minor[.patch]`, matching the runtime pack the object links against. */
	readonly minimumOs: string;
	readonly sdk: string;
}

export interface WrittenObject {
	readonly bytes: Uint8Array;
	/** File range of the unplaced `__TEXT,__text` content. */
	readonly textOffset: number;
	readonly textSize: number;
	/** File offset of the data section's content, when the object has one. */
	readonly dataOffset: number | undefined;
}

const align = (value: number, to: number) => Math.ceil(value / to) * to;
const encoder = new TextEncoder();

const encodedVersions = new Map<string, number>();

/** Encodes `major.minor.patch` as the Mach-O `xxxx.yy.zz` nibble form. */
export function encodeVersion(version: string): number {
	const known = encodedVersions.get(version);
	if (known !== undefined) return known;
	const [major = 0, minor = 0, patch = 0] = version
		.split(".")
		.map((part) => Number(part));
	if (![major, minor, patch].every((part) => Number.isInteger(part) && part >= 0)) {
		throw new Error(`invalid version ${JSON.stringify(version)}`);
	}
	const encoded = ((major << 16) | (minor << 8) | patch) >>> 0;
	encodedVersions.set(version, encoded);
	return encoded;
}

export function writeObject(spec: ObjectSpec): WrittenObject {
	const roles = (["text", "data", "strings", "sites"] as const).filter(
		(role) => spec[role],
	);
	const sections = roles.map((role) => spec[role]!);
	const sectionIndex = (role: (typeof roles)[number]) => {
		const index = roles.indexOf(role);
		if (index < 0) throw new Error(`a symbol points into the absent ${role} section`);
		return index;
	};
	// The symbol table lists local symbols, then defined externals, then undefined ones.
	const byName = (left: { name: string }, right: { name: string }) =>
		compare(left.name, right.name);
	const locals = spec.symbols.filter((symbol) => symbol.local === true).sort(byName);
	const defined = [
		...locals,
		...spec.symbols.filter((symbol) => symbol.local !== true).sort(byName),
	];
	const names = defined.map((symbol) => symbol.name);
	const symbolIndex = new Map(names.map((name, index) => [name, index]));
	// A reference to a symbol the object defines, such as a recursive call, stays
	// external so the linker resolves it like any other.
	const undefinedNames: Array<string> = [];
	for (const { relocations } of sections)
		for (const { symbol } of relocations)
			if (!symbolIndex.has(symbol)) {
				symbolIndex.set(symbol, -1);
				undefinedNames.push(symbol);
			}
	// Without a function this compares as `compare` does, in the engine.
	for (const name of undefinedNames.sort()) symbolIndex.set(name, names.push(name) - 1);
	const stringIndex: Array<number> = [];
	let stringLength = 1;
	for (const name of names) {
		stringIndex.push(stringLength);
		stringLength += name.length + 1;
	}
	const strings = encoder.encode(["", ...names, ""].join("\0"));
	if (strings.length !== stringLength) throw new Error("a symbol name is not ASCII");

	const segmentCommandSize = 72 + 80 * sections.length;
	const commandsSize = segmentCommandSize + 24 + 24 + 80;
	const contentOffset = 32 + commandsSize;
	// Sections are laid out back to back from address 0, each 8-byte aligned.
	const addresses: Array<number> = [];
	let size = 0;
	for (const section of sections) {
		size = align(size, 8);
		addresses.push(size);
		size += section.bytes.length;
	}
	let relocationOffset = align(contentOffset + size, 8);
	const relocationCounts = sections.map(({ relocations }) => {
		let count = relocations.length;
		for (const relocation of relocations)
			if ("addend" in relocation && relocation.addend !== undefined) count++;
		return count;
	});
	const relocationOffsets = relocationCounts.map((count) => {
		const offset = relocationOffset;
		relocationOffset += count * 8;
		return offset;
	});
	const symbolOffset = relocationOffset;
	const stringOffset = symbolOffset + names.length * 16;
	const stringSize = align(stringLength, 8);
	const bytes = new Uint8Array(stringOffset + stringSize);
	const view = new DataView(bytes.buffer);
	const u32 = (at: number, ...values: ReadonlyArray<number>) => {
		for (let index = 0; index < values.length; index++)
			view.setUint32(at + index * 4, values[index]!, true);
	};
	const u64 = (at: number, value: number) => {
		view.setUint32(at, value, true);
		view.setUint32(at + 4, value / 2 ** 32, true);
	};
	const name16 = (at: number, text: string) => {
		for (let index = 0; index < text.length; index++)
			bytes[at + index] = text.charCodeAt(index);
	};

	u32(
		0,
		MH_MAGIC_64,
		CPU_TYPE_ARM64,
		0,
		MH_OBJECT,
		4,
		commandsSize,
		MH_SUBSECTIONS_VIA_SYMBOLS,
		0,
	);

	let at = 32;
	u32(at, LC_SEGMENT_64, segmentCommandSize);
	u64(at + 24, 0);
	u64(at + 32, size);
	u64(at + 40, contentOffset);
	u64(at + 48, size);
	u32(at + 56, 7, 7, sections.length, 0);
	sections.forEach((section, index) => {
		const header = at + 72 + index * 80;
		name16(header, section.name);
		name16(header + 16, section.segment);
		u64(header + 32, addresses[index]!);
		u64(header + 40, section.bytes.length);
		u32(
			header + 48,
			contentOffset + addresses[index]!,
			index === 0 ? 2 : roles[index] === "strings" ? 0 : 3,
			section.relocations.length > 0 ? relocationOffsets[index]! : 0,
			relocationCounts[index]!,
			index === 0
				? S_ATTR_PURE_INSTRUCTIONS | S_ATTR_SOME_INSTRUCTIONS
				: roles[index] === "strings"
					? CSTRING_LITERALS
					: section.isLiveSupport === true
						? S_ATTR_LIVE_SUPPORT
						: 0,
			0,
			0,
			0,
		);
		bytes.set(section.bytes, contentOffset + addresses[index]!);
		// Descending addresses, as Apple's assembler writes them.
		const { relocations } = section;
		let offset = relocationOffsets[index]!;
		let after = Infinity;
		for (let entry = relocations.length - 1; entry >= 0; entry--, offset += 8) {
			const relocation = relocations[entry]!;
			if (relocation.offset > after)
				throw new Error(`relocations of ${section.name} are out of order`);
			after = relocation.offset;
			const form = RELOCATION_FORMS[relocation.kind];
			if ("addend" in relocation && relocation.addend !== undefined) {
				view.setUint32(offset, relocation.offset, true);
				view.setUint32(
					offset + 4,
					(relocation.addend & 0xffffff) | (2 << 25) | (RelocationType.addend << 28),
					true,
				);
				offset += 8;
			}
			view.setUint32(offset, relocation.offset, true);
			// r_symbolnum:24, r_pcrel:1, r_length:2, r_extern:1, r_type:4
			view.setUint32(
				offset + 4,
				symbolIndex.get(relocation.symbol)! |
					((form.pcRelative ? 1 : 0) << 24) |
					(form.length << 25) |
					(1 << 27) |
					(form.type << 28),
				true,
			);
		}
	});
	at += segmentCommandSize;

	u32(
		at,
		LC_BUILD_VERSION,
		24,
		PLATFORM_MACOS,
		encodeVersion(spec.minimumOs),
		encodeVersion(spec.sdk),
		0,
	);
	at += 24;
	u32(at, LC_SYMTAB, 24, symbolOffset, names.length, stringOffset, stringSize);
	at += 24;
	u32(
		at,
		LC_DYSYMTAB,
		80,
		0,
		locals.length,
		locals.length,
		defined.length - locals.length,
		defined.length,
		names.length - defined.length,
	);

	for (let index = 0; index < names.length; index++) {
		const entry = symbolOffset + index * 16;
		view.setUint32(entry, stringIndex[index]!, true);
		const symbol = index < defined.length ? defined[index]! : undefined;
		if (symbol?.section === "absolute") {
			bytes[entry + 4] = N_ABS | N_EXT;
			u64(entry + 8, symbol.offset);
		} else if (symbol) {
			const section = sectionIndex(symbol.section);
			bytes[entry + 4] = symbol.local === true ? N_SECT : N_SECT | N_EXT;
			bytes[entry + 5] = section + 1;
			u64(entry + 8, addresses[section]! + symbol.offset);
		} else {
			bytes[entry + 4] = N_EXT;
		}
	}
	bytes.set(strings, stringOffset);
	const data = roles.indexOf("data");
	return {
		bytes,
		textOffset: contentOffset,
		textSize: spec.text.bytes.length,
		dataOffset: data < 0 ? undefined : contentOffset + addresses[data]!,
	};
}

/** Byte order, which is how `ld` and `nm` sort symbol names. */
function compare(left: string, right: string): number {
	return left < right ? -1 : left > right ? 1 : 0;
}

export interface MachSection {
	readonly segment: string;
	readonly name: string;
	readonly address: number;
	readonly size: number;
	readonly offset: number;
	readonly relocationOffset: number;
	readonly relocationCount: number;
	readonly flags: number;
}

export interface MachSegment {
	readonly name: string;
	readonly address: number;
	readonly size: number;
	readonly fileOffset: number;
	readonly fileSize: number;
}

export interface MachSymbol {
	readonly name: string;
	readonly type: number;
	readonly section: number;
	readonly value: number;
}

export interface MachRelocation {
	readonly addend?: number;
	readonly address: number;
	readonly symbol: string | undefined;
	readonly pcRelative: boolean;
	readonly length: number;
	readonly type: number;
}

export interface MachImage {
	readonly bytes: Uint8Array;
	readonly fileType: number;
	readonly segments: ReadonlyArray<MachSegment>;
	readonly sections: ReadonlyArray<MachSection>;
	readonly symbols: ReadonlyArray<MachSymbol>;
}

const utf8Decoder = new TextDecoder();

export function readMachO(bytes: Uint8Array): MachImage {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const u32 = (at: number) => view.getUint32(at, true);
	const u64 = (at: number) => u32(at + 4) * 0x100000000 + u32(at);
	const text = (at: number) => {
		const end = bytes.indexOf(0, at);
		return utf8Decoder.decode(
			bytes.subarray(at, Math.min(end === -1 ? at + 16 : end, at + 16)),
		);
	};
	if (u32(0) !== MH_MAGIC_64 || u32(4) !== CPU_TYPE_ARM64)
		throw new Error("not an arm64 Mach-O image");
	const segments: Array<MachSegment> = [];
	const sections: Array<MachSection> = [];
	const symbols: Array<MachSymbol> = [];
	let at = 32;
	for (let command = 0; command < u32(16); command++) {
		const kind = u32(at);
		if (kind === LC_SEGMENT_64) {
			segments.push({
				name: text(at + 8),
				address: u64(at + 24),
				size: u64(at + 32),
				fileOffset: u64(at + 40),
				fileSize: u64(at + 48),
			});
			for (let index = 0; index < u32(at + 64); index++) {
				const section = at + 72 + index * 80;
				sections.push({
					name: text(section),
					segment: text(section + 16),
					address: u64(section + 32),
					size: u64(section + 40),
					offset: u32(section + 48),
					relocationOffset: u32(section + 56),
					relocationCount: u32(section + 60),
					flags: u32(section + 64),
				});
			}
		} else if (kind === LC_SYMTAB) {
			const symbolOffset = u32(at + 8);
			const stringOffset = u32(at + 16);
			// All names in one string cost far less than a string of each, but an offset into the
			// table is only one into that string where every byte became a character.
			const table = bytes.subarray(stringOffset, stringOffset + u32(at + 20));
			const strings = utf8Decoder.decode(table);
			const nameAt = (start: number) =>
				strings.length === table.length
					? strings.slice(start, strings.indexOf("\0", start))
					: utf8Decoder.decode(table.subarray(start, table.indexOf(0, start)));
			for (let index = 0; index < u32(at + 12); index++) {
				const entry = symbolOffset + index * 16;
				symbols.push({
					name: nameAt(u32(entry)),
					type: bytes[entry + 4]!,
					section: bytes[entry + 5]!,
					value: u64(entry + 8),
				});
			}
		}
		at += u32(at + 4);
	}
	return { bytes, fileType: u32(12), segments, sections, symbols };
}

export function findSection(
	image: MachImage,
	segment: string,
	name: string,
): MachSection {
	const section = image.sections.find(
		(entry) => entry.segment === segment && entry.name === name,
	);
	if (!section) throw new Error(`no ${segment},${name} section`);
	return section;
}

export function sectionContent(image: MachImage, section: MachSection): Uint8Array {
	return image.bytes.subarray(section.offset, section.offset + section.size);
}

/** Visits relocations in file order with resolved symbols and their packed attributes. */
export function forEachRelocation(
	image: MachImage,
	section: MachSection,
	view: DataView,
	visit: (
		address: number,
		symbol: string | undefined,
		info: number,
		addend?: number,
	) => void,
): void {
	let entry = section.relocationOffset;
	const end = entry + section.relocationCount * 8;
	// Reject truncated tables before calling any visitors.
	if (entry < end && end > view.byteLength)
		throw new RangeError("Offset is outside the bounds of the DataView");
	for (; entry < end; entry += 8) {
		const address = view.getInt32(entry, true);
		let info = view.getUint32(entry + 4, true);
		let addend: number | undefined;
		if (info >>> 28 === RelocationType.addend) {
			addend = (info << 8) >> 8;
			entry += 8;
			if (
				(info & 0x0f000000) !== 2 << 25 ||
				entry >= end ||
				view.getInt32(entry, true) !== address
			)
				throw new Error("unpaired Mach-O relocation addend");
			info = view.getUint32(entry + 4, true);
			if (
				info >>> 28 !== RelocationType.branch26 &&
				info >>> 28 !== RelocationType.page21 &&
				info >>> 28 !== RelocationType.pageoff12
			)
				throw new Error("Mach-O relocation addend without an instruction");
		}
		const symbol =
			(info & 0x08000000) !== 0 ? image.symbols[info & 0xffffff]?.name : undefined;
		visit(address, symbol, info, addend);
	}
}

export function relocationsOf(
	image: MachImage,
	section: MachSection,
): ReadonlyArray<MachRelocation> {
	const view = new DataView(
		image.bytes.buffer,
		image.bytes.byteOffset,
		image.bytes.byteLength,
	);
	const relocations: Array<MachRelocation> = [];
	forEachRelocation(image, section, view, (address, symbol, info, addend) => {
		relocations.push({
			...(addend === undefined ? {} : { addend }),
			address,
			symbol,
			pcRelative: (info & 0x01000000) !== 0,
			length: (info >>> 25) & 3,
			type: info >>> 28,
		});
	});
	return relocations;
}

/** The address of a defined symbol, or undefined when the image does not define it. */
export function symbolAddress(image: MachImage, name: string): number | undefined {
	return image.symbols.find(
		(symbol) =>
			symbol.name === name &&
			(symbol.type & N_STAB) === 0 &&
			(symbol.type & N_TYPE) === N_SECT,
	)?.value;
}

/** Reads the instruction word at a virtual address of a linked image. */
export function wordAt(image: MachImage, address: number): number {
	const segment = image.segments.find(
		(entry) => address >= entry.address && address + 4 <= entry.address + entry.fileSize,
	);
	if (!segment)
		throw new Error(`address 0x${address.toString(16)} is not mapped from the file`);
	const offset = segment.fileOffset + (address - segment.address);
	return new DataView(image.bytes.buffer, image.bytes.byteOffset).getUint32(offset, true);
}

import type { Relocation } from "./arm64.ts";

/**
 * A minimal arm64 Mach-O MH_OBJECT writer for one family per object, and a reader
 * for the objects and linked images it is checked against. One family per object
 * keeps each machine record independently reusable: an edit replaces only the
 * edited family's object, and the linker reapplies every relocation.
 */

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
const N_EXT = 0x01;
const N_SECT = 0x0e;
const N_TYPE = 0x0e;
const N_STAB = 0xe0;

export const RelocationType = {
	unsigned: 0,
	branch26: 2,
	page21: 3,
	pageoff12: 4,
} as const;

const RELOCATION_FORMS: Readonly<
	Record<Relocation["kind"], { type: number; pcRelative: boolean; length: number }>
> = {
	branch26: { type: RelocationType.branch26, pcRelative: true, length: 2 },
	page21: { type: RelocationType.page21, pcRelative: true, length: 2 },
	pageoff12: { type: RelocationType.pageoff12, pcRelative: false, length: 2 },
	pointer64: { type: RelocationType.unsigned, pcRelative: false, length: 3 },
};

export interface SectionSpec {
	readonly segment: string;
	readonly name: string;
	readonly bytes: Uint8Array;
	readonly relocations: ReadonlyArray<Relocation>;
}

export interface ObjectSpec {
	readonly text: SectionSpec;
	/** A second section, for data the family's code or the runtime pack reads. */
	readonly data?: SectionSpec;
	/** Defined external symbols and where they point. */
	readonly symbols: ReadonlyArray<{
		readonly name: string;
		readonly section: "text" | "data";
		readonly offset: number;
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
}

const align = (value: number, to: number) => Math.ceil(value / to) * to;

/** Encodes `major.minor.patch` as the Mach-O `xxxx.yy.zz` nibble form. */
export function encodeVersion(version: string): number {
	const [major = 0, minor = 0, patch = 0] = version
		.split(".")
		.map((part) => Number(part));
	if (![major, minor, patch].every((part) => Number.isInteger(part) && part >= 0)) {
		throw new Error(`invalid version ${JSON.stringify(version)}`);
	}
	return ((major << 16) | (minor << 8) | patch) >>> 0;
}

export function writeObject(spec: ObjectSpec): WrittenObject {
	const sections = spec.data ? [spec.text, spec.data] : [spec.text];
	const defined = [...spec.symbols].sort((left, right) => compare(left.name, right.name));
	const definedNames = new Set(defined.map((symbol) => symbol.name));
	// A reference to a symbol the object defines, such as a recursive call, stays
	// external so the linker resolves it like any other.
	const undefinedNames = [
		...new Set(
			sections.flatMap((section) =>
				section.relocations.map((relocation) => relocation.symbol),
			),
		),
	]
		.filter((name) => !definedNames.has(name))
		.sort(compare);
	const names = [...defined.map((symbol) => symbol.name), ...undefinedNames];
	const symbolIndex = new Map(names.map((name, index) => [name, index]));
	const strings: Array<number> = [0];
	const stringIndex: Array<number> = [];
	const encoder = new TextEncoder();
	for (const name of names) {
		stringIndex.push(strings.length);
		strings.push(...encoder.encode(name), 0);
	}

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
	const relocationOffsets = sections.map((section) => {
		const offset = relocationOffset;
		relocationOffset += section.relocations.length * 8;
		return offset;
	});
	const symbolOffset = relocationOffset;
	const stringOffset = symbolOffset + names.length * 16;
	const stringSize = align(strings.length, 8);
	const bytes = new Uint8Array(stringOffset + stringSize);
	const view = new DataView(bytes.buffer);
	const u32 = (at: number, ...values: ReadonlyArray<number>) =>
		values.forEach((value, index) => view.setUint32(at + index * 4, value >>> 0, true));
	const u64 = (at: number, value: number) => view.setBigUint64(at, BigInt(value), true);
	const name16 = (at: number, text: string) => bytes.set(encoder.encode(text), at);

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
			index === 0 ? 2 : 3,
			section.relocations.length > 0 ? relocationOffsets[index]! : 0,
			section.relocations.length,
			index === 0 ? S_ATTR_PURE_INSTRUCTIONS | S_ATTR_SOME_INSTRUCTIONS : 0,
			0,
			0,
			0,
		);
		bytes.set(section.bytes, contentOffset + addresses[index]!);
		// Descending addresses, as Apple's assembler writes them.
		const relocations = [...section.relocations].sort(
			(left, right) => right.offset - left.offset,
		);
		relocations.forEach((relocation, entry) => {
			const form = RELOCATION_FORMS[relocation.kind];
			// r_symbolnum:24, r_pcrel:1, r_length:2, r_extern:1, r_type:4
			u32(
				relocationOffsets[index]! + entry * 8,
				relocation.offset,
				symbolIndex.get(relocation.symbol)! |
					((form.pcRelative ? 1 : 0) << 24) |
					(form.length << 25) |
					(1 << 27) |
					(form.type << 28),
			);
		});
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
		0,
		0,
		defined.length,
		defined.length,
		undefinedNames.length,
	);

	names.forEach((_, index) => {
		const entry = symbolOffset + index * 16;
		u32(entry, stringIndex[index]!);
		const symbol = index < defined.length ? defined[index]! : undefined;
		bytes[entry + 4] = symbol ? N_SECT | N_EXT : N_EXT;
		bytes[entry + 5] = symbol ? (symbol.section === "text" ? 1 : 2) : 0;
		if (symbol)
			u64(entry + 8, addresses[symbol.section === "text" ? 0 : 1]! + symbol.offset);
	});
	bytes.set(strings, stringOffset);
	return { bytes, textOffset: contentOffset, textSize: spec.text.bytes.length };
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

export function readMachO(bytes: Uint8Array): MachImage {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const u32 = (at: number) => view.getUint32(at, true);
	const u64 = (at: number) => Number(view.getBigUint64(at, true));
	const text = (at: number) => {
		const end = bytes.indexOf(0, at);
		return new TextDecoder().decode(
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
			for (let index = 0; index < u32(at + 12); index++) {
				const entry = symbolOffset + index * 16;
				const start = stringOffset + u32(entry);
				symbols.push({
					name: new TextDecoder().decode(bytes.subarray(start, bytes.indexOf(0, start))),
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

export function relocationsOf(
	image: MachImage,
	section: MachSection,
): ReadonlyArray<MachRelocation> {
	const view = new DataView(
		image.bytes.buffer,
		image.bytes.byteOffset,
		image.bytes.byteLength,
	);
	return Array.from({ length: section.relocationCount }, (_, index) => {
		const entry = section.relocationOffset + index * 8;
		const info = view.getUint32(entry + 4, true);
		const isExternal = ((info >>> 27) & 1) === 1;
		return {
			address: view.getInt32(entry, true),
			symbol: isExternal ? image.symbols[info & 0xffffff]?.name : undefined,
			pcRelative: ((info >>> 24) & 1) === 1,
			length: (info >>> 25) & 3,
			type: info >>> 28,
		};
	});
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

/**
 * The parts of arm64 Mach-O files the standalone writer reads or rebuilds:
 * relocatable objects, archives of them, and the load commands and `__LINKEDIT`
 * tables of a linked executable. See `<mach-o/loader.h>`, `<mach-o/nlist.h>`,
 * `<mach-o/reloc.h>` and `<mach-o/fixup-chains.h>`.
 */

const MH_MAGIC_64 = 0xfeedfacf;
const FAT_MAGIC = 0xcafebabe;
const CPU_TYPE_ARM64 = 0x0100000c;
const MH_OBJECT = 1;
const MH_EXECUTE = 2;

export const LoadCommand = {
	symtab: 0x2,
	dysymtab: 0xb,
	loadDylib: 0xc,
	loadDylinker: 0xe,
	segment64: 0x19,
	uuid: 0x1b,
	codeSignature: 0x1d,
	functionStarts: 0x26,
	dataInCode: 0x29,
	sourceVersion: 0x2a,
	linkerOptimizationHint: 0x2e,
	buildVersion: 0x32,
	loadWeakDylib: 0x80000018,
	rpath: 0x8000001c,
	main: 0x80000028,
	exportsTrie: 0x80000033,
	chainedFixups: 0x80000034,
} as const;

export const SectionType = {
	regular: 0x0,
	zerofill: 0x1,
	modInitFunctionPointers: 0x9,
	modTermFunctionPointers: 0xa,
	threadLocalRegular: 0x11,
	threadLocalInitFunctionPointers: 0x15,
	initFunctionOffsets: 0x16,
} as const;

export const SymbolType = {
	stab: 0xe0,
	privateExternal: 0x10,
	typeMask: 0x0e,
	undefined: 0x0,
	absolute: 0x2,
	section: 0xe,
	indirect: 0xa,
	external: 0x01,
} as const;

/** `n_desc` bits that make a definition weak or a reference weak or lazy. */
export const WEAK_SYMBOL = 0x00c0;

export const Arm64Relocation = {
	unsigned: 0,
	subtractor: 1,
	branch26: 2,
	page21: 3,
	pageoff12: 4,
	gotLoadPage21: 5,
	gotLoadPageoff12: 6,
	pointerToGot: 7,
	addend: 10,
} as const;

const utf8 = new TextDecoder();
const encoder = new TextEncoder();

export function viewOf(bytes: Uint8Array): DataView {
	return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

export function alignTo(value: number, to: number): number {
	return Math.ceil(value / to) * to;
}

function fixedName(bytes: Uint8Array, at: number): string {
	const field = bytes.subarray(at, at + 16);
	const end = field.indexOf(0);
	return utf8.decode(end < 0 ? field : field.subarray(0, end));
}

function cString(bytes: Uint8Array, at: number): string {
	const end = bytes.indexOf(0, at);
	return utf8.decode(bytes.subarray(at, end < 0 ? bytes.length : end));
}

function uleb(value: number): Array<number> {
	const out: Array<number> = [];
	let rest = value;
	do {
		const byte = rest % 128;
		rest = Math.floor(rest / 128);
		out.push(rest > 0 ? byte | 0x80 : byte);
	} while (rest > 0);
	return out;
}

function readUleb(bytes: Uint8Array, at: number): { value: number; next: number } {
	let value = 0;
	let scale = 1;
	for (let position = at; position < bytes.length; position++) {
		value += (bytes[position]! & 0x7f) * scale;
		scale *= 128;
		if ((bytes[position]! & 0x80) === 0) return { value, next: position + 1 };
	}
	throw new Error("truncated ULEB128");
}

export interface MachSection {
	/** One-based, as `n_sect` numbers sections. */
	readonly ordinal: number;
	readonly segment: string;
	readonly name: string;
	readonly address: number;
	readonly size: number;
	readonly offset: number;
	readonly align: number;
	readonly relocationOffset: number;
	readonly relocationCount: number;
	readonly flags: number;
	readonly type: number;
	/** File offset of its header in the load commands. */
	readonly header: number;
}

export interface MachSymbol {
	readonly index: number;
	readonly name: string;
	readonly type: number;
	readonly section: number;
	readonly desc: number;
	readonly value: number;
}

export interface MachRelocation {
	readonly address: number;
	/** The symbol index of an external relocation, the section ordinal or addend otherwise. */
	readonly symbol: number;
	readonly pcRelative: boolean;
	readonly length: number;
	readonly external: boolean;
	readonly type: number;
}

export interface MachObject {
	readonly bytes: Uint8Array;
	readonly commands: ReadonlyArray<number>;
	readonly sections: ReadonlyArray<MachSection>;
	readonly symbols: ReadonlyArray<MachSymbol>;
}

/** The arm64 slice of a universal file, or the file itself. */
export function thinSlice(bytes: Uint8Array): Uint8Array {
	if (bytes.length < 8 || viewOf(bytes).getUint32(0, false) !== FAT_MAGIC) return bytes;
	const view = viewOf(bytes);
	for (let index = 0; index < view.getUint32(4, false); index++) {
		const entry = 8 + 20 * index;
		if (view.getUint32(entry, false) !== CPU_TYPE_ARM64) continue;
		const offset = view.getUint32(entry + 8, false);
		return bytes.subarray(offset, offset + view.getUint32(entry + 12, false));
	}
	throw new Error("the universal file has no arm64 slice");
}

function sectionAt(bytes: Uint8Array, at: number, ordinal: number): MachSection {
	const view = viewOf(bytes);
	const flags = view.getUint32(at + 64, true);
	return {
		ordinal,
		name: fixedName(bytes, at),
		segment: fixedName(bytes, at + 16),
		address: Number(view.getBigUint64(at + 32, true)),
		size: Number(view.getBigUint64(at + 40, true)),
		offset: view.getUint32(at + 48, true),
		align: 2 ** view.getUint32(at + 52, true),
		relocationOffset: view.getUint32(at + 56, true),
		relocationCount: view.getUint32(at + 60, true),
		flags,
		type: flags & 0xff,
		header: at,
	};
}

function readSymbolTable(
	bytes: Uint8Array,
	symbols: number,
	count: number,
	strings: number,
): Array<MachSymbol> {
	const view = viewOf(bytes);
	const list: Array<MachSymbol> = [];
	for (let index = 0; index < count; index++) {
		const entry = symbols + 16 * index;
		list.push({
			index,
			name: cString(bytes, strings + view.getUint32(entry, true)),
			type: bytes[entry + 4]!,
			section: bytes[entry + 5]!,
			desc: view.getUint16(entry + 6, true),
			value: Number(view.getBigUint64(entry + 8, true)),
		});
	}
	return list;
}

/** A relocatable arm64 object; throws with the reason it is not one. */
export function readMachObject(bytes: Uint8Array): MachObject {
	const view = viewOf(bytes);
	if (bytes.length < 32 || view.getUint32(0, true) !== MH_MAGIC_64)
		throw new Error("not a 64-bit Mach-O file");
	if (view.getUint32(4, true) !== CPU_TYPE_ARM64) throw new Error("not an arm64 object");
	if (view.getUint32(12, true) !== MH_OBJECT) throw new Error("not a relocatable object");
	const end = 32 + view.getUint32(20, true);
	if (end > bytes.length) throw new Error("its load commands are truncated");
	const commands: Array<number> = [];
	const sections: Array<MachSection> = [];
	let symbols: Array<MachSymbol> = [];
	let at = 32;
	for (let index = 0; index < view.getUint32(16, true); index++) {
		if (at + 8 > end) throw new Error("its load commands are truncated");
		const kind = view.getUint32(at, true);
		const size = view.getUint32(at + 4, true);
		if (size < 8 || at + size > end) throw new Error("it has a malformed load command");
		commands.push(kind);
		if (kind === LoadCommand.segment64)
			for (let s = 0; s < view.getUint32(at + 64, true); s++)
				sections.push(sectionAt(bytes, at + 72 + 80 * s, sections.length + 1));
		else if (kind === LoadCommand.symtab)
			symbols = readSymbolTable(
				bytes,
				view.getUint32(at + 8, true),
				view.getUint32(at + 12, true),
				view.getUint32(at + 16, true),
			);
		at += size;
	}
	if (objectEnd(bytes) > bytes.length) throw new Error("its contents are truncated");
	return { bytes, commands, sections, symbols };
}

/** Where a relocatable object's last section, relocation table or symbol table ends. */
export function objectEnd(bytes: Uint8Array): number {
	const view = viewOf(bytes);
	let end = 32 + view.getUint32(20, true);
	let at = 32;
	for (let index = 0; index < view.getUint32(16, true); index++) {
		if (at + 8 > bytes.length) return Number.POSITIVE_INFINITY;
		const kind = view.getUint32(at, true);
		if (kind === LoadCommand.segment64)
			for (let s = 0; s < view.getUint32(at + 64, true); s++) {
				const section = at + 72 + 80 * s;
				if ((view.getUint32(section + 64, true) & 0xff) !== SectionType.zerofill)
					end = Math.max(
						end,
						view.getUint32(section + 48, true) +
							Number(view.getBigUint64(section + 40, true)),
					);
				end = Math.max(
					end,
					view.getUint32(section + 56, true) + 8 * view.getUint32(section + 60, true),
				);
			}
		else if (kind === LoadCommand.symtab)
			end = Math.max(
				end,
				view.getUint32(at + 8, true) + 16 * view.getUint32(at + 12, true),
				view.getUint32(at + 16, true) + view.getUint32(at + 20, true),
			);
		at += view.getUint32(at + 4, true);
	}
	return end;
}

export function relocationsOf(
	object: MachObject,
	section: MachSection,
): Array<MachRelocation> {
	const view = viewOf(object.bytes);
	const list: Array<MachRelocation> = [];
	for (let index = 0; index < section.relocationCount; index++) {
		const entry = section.relocationOffset + 8 * index;
		const info = view.getUint32(entry + 4, true);
		list.push({
			address: view.getInt32(entry, true),
			symbol: info & 0xffffff,
			pcRelative: (info & 0x01000000) !== 0,
			length: (info >>> 25) & 3,
			external: (info & 0x08000000) !== 0,
			type: info >>> 28,
		});
	}
	return list;
}

/**
 * The members of a static archive by name, in archive order, BSD or GNU style,
 * without its symbol index. A name can repeat.
 */
export function archiveMembers(
	bytes: Uint8Array,
): Array<{ readonly name: string; readonly bytes: Uint8Array }> {
	const ascii = (at: number, length: number) =>
		Buffer.from(bytes.buffer, bytes.byteOffset + at, length).toString("latin1");
	if (ascii(0, 8) !== "!<arch>\n") throw new Error("not a static archive");
	const members: Array<{ readonly name: string; readonly bytes: Uint8Array }> = [];
	let longNames: Uint8Array | undefined;
	for (let at = 8; at + 60 <= bytes.length;) {
		const rawName = ascii(at, 16).trimEnd();
		const size = Number(ascii(at + 48, 10).trim());
		if (!Number.isInteger(size) || at + 60 + size > bytes.length)
			throw new Error(`the archive member at byte ${at} is malformed`);
		let data = bytes.subarray(at + 60, at + 60 + size);
		let name = rawName;
		if (rawName.startsWith("#1/")) {
			const length = Number(rawName.slice(3));
			name = cString(data.subarray(0, length), 0);
			data = data.subarray(length);
		} else if (rawName === "//") {
			longNames = data;
			name = "";
		} else if (/^\/\d+$/.test(rawName) && longNames !== undefined) {
			const start = Number(rawName.slice(1));
			const end = longNames.indexOf(0x0a, start);
			name = utf8.decode(longNames.subarray(start, end)).replace(/\/$/, "");
		} else name = rawName.replace(/\/$/, "");
		if (name !== "" && !name.startsWith("__.SYMDEF") && name !== "/")
			members.push({ name, bytes: data });
		at += 60 + size + (size % 2);
	}
	return members;
}

export interface LinkeditData {
	/** File offset of the load command. */
	readonly command: number;
	readonly offset: number;
	readonly size: number;
}

export interface SegmentCommand {
	readonly index: number;
	readonly command: number;
	readonly name: string;
	readonly address: number;
	readonly vmSize: number;
	readonly fileOffset: number;
	readonly fileSize: number;
	readonly maxProtection: number;
	readonly initialProtection: number;
	readonly sections: ReadonlyArray<MachSection>;
}

export interface Executable {
	readonly bytes: Uint8Array;
	/** Load commands in order: kind and file offset. */
	readonly commands: ReadonlyArray<{ readonly kind: number; readonly at: number }>;
	readonly segments: ReadonlyArray<SegmentCommand>;
	readonly sections: ReadonlyArray<MachSection>;
	/** The address of the Mach-O header, which chained rebases and exports count from. */
	readonly base: number;
	readonly uuid: number;
	readonly chainedFixups: LinkeditData;
	readonly exportsTrie: LinkeditData;
	readonly functionStarts: LinkeditData;
	readonly dataInCode: LinkeditData;
	readonly codeSignature: LinkeditData;
	readonly symtab: {
		readonly command: number;
		readonly symbols: number;
		readonly count: number;
		readonly strings: number;
		readonly stringSize: number;
	};
	readonly dysymtab: {
		readonly command: number;
		readonly locals: number;
		readonly localCount: number;
		readonly externals: number;
		readonly externalCount: number;
		readonly undefineds: number;
		readonly undefinedCount: number;
		readonly indirect: number;
		readonly indirectCount: number;
	};
}

/**
 * The load commands of an arm64 executable `ld` wrote with chained fixups, or a
 * reason it is not one. Each `__LINKEDIT` table must be present once.
 */
export function readExecutable(bytes: Uint8Array): Executable | string {
	const view = viewOf(bytes);
	if (bytes.length < 32 || view.getUint32(0, true) !== MH_MAGIC_64)
		return "is not a 64-bit Mach-O file";
	if (
		view.getUint32(4, true) !== CPU_TYPE_ARM64 ||
		view.getUint32(12, true) !== MH_EXECUTE
	)
		return "is not an arm64 executable";
	const end = 32 + view.getUint32(20, true);
	if (end > bytes.length) return "has truncated load commands";
	const commands: Array<{ kind: number; at: number }> = [];
	const segments: Array<SegmentCommand> = [];
	const sections: Array<MachSection> = [];
	const linkedit = new Map<number, LinkeditData>();
	let symtab: Executable["symtab"] | undefined;
	let dysymtab: Executable["dysymtab"] | undefined;
	let uuid: number | undefined;
	let at = 32;
	for (let index = 0; index < view.getUint32(16, true); index++) {
		if (at + 8 > end) return "has truncated load commands";
		const kind = view.getUint32(at, true);
		const size = view.getUint32(at + 4, true);
		if (size < 8 || at + size > end) return "has a malformed load command";
		const u32 = (offset: number) => view.getUint32(at + offset, true);
		commands.push({ kind, at });
		switch (kind) {
			case LoadCommand.segment64: {
				const own: Array<MachSection> = [];
				for (let s = 0; s < u32(64); s++)
					own.push(sectionAt(bytes, at + 72 + 80 * s, sections.length + own.length + 1));
				sections.push(...own);
				segments.push({
					index: segments.length,
					command: at,
					name: fixedName(bytes, at + 8),
					address: Number(view.getBigUint64(at + 24, true)),
					vmSize: Number(view.getBigUint64(at + 32, true)),
					fileOffset: Number(view.getBigUint64(at + 40, true)),
					fileSize: Number(view.getBigUint64(at + 48, true)),
					maxProtection: u32(56),
					initialProtection: u32(60),
					sections: own,
				});
				break;
			}
			case LoadCommand.symtab:
				if (symtab !== undefined) return "has two symbol tables";
				symtab = {
					command: at,
					symbols: u32(8),
					count: u32(12),
					strings: u32(16),
					stringSize: u32(20),
				};
				break;
			case LoadCommand.dysymtab:
				if (dysymtab !== undefined) return "has two dynamic symbol tables";
				// Module tables, external and local relocation entries and tables of
				// contents belong to formats before chained fixups.
				for (const field of [32, 36, 40, 44, 48, 52, 64, 68, 72, 76])
					if (u32(field) !== 0)
						return "has a dynamic symbol table with tables the writer does not rebuild";
				dysymtab = {
					command: at,
					locals: u32(8),
					localCount: u32(12),
					externals: u32(16),
					externalCount: u32(20),
					undefineds: u32(24),
					undefinedCount: u32(28),
					indirect: u32(56),
					indirectCount: u32(60),
				};
				break;
			case LoadCommand.uuid:
				uuid = at + 8;
				break;
			case LoadCommand.chainedFixups:
			case LoadCommand.exportsTrie:
			case LoadCommand.functionStarts:
			case LoadCommand.dataInCode:
			case LoadCommand.codeSignature:
				if (linkedit.has(kind))
					return `has two load commands of kind 0x${kind.toString(16)}`;
				linkedit.set(kind, { command: at, offset: u32(8), size: u32(12) });
				break;
		}
		at += size;
	}
	const text = segments.find((segment) => segment.name === "__TEXT");
	if (text === undefined || text.fileOffset !== 0)
		return "has no __TEXT segment at offset 0";
	if (symtab === undefined || dysymtab === undefined) return "has no symbol tables";
	if (uuid === undefined) return "has no LC_UUID";
	const table = (kind: number, name: string) => linkedit.get(kind) ?? name;
	const chainedFixups = table(LoadCommand.chainedFixups, "chained fixups");
	const exportsTrie = table(LoadCommand.exportsTrie, "an export trie");
	const functionStarts = table(LoadCommand.functionStarts, "function starts");
	const dataInCode = table(LoadCommand.dataInCode, "a data-in-code table");
	const codeSignature = table(LoadCommand.codeSignature, "a code signature");
	for (const found of [
		chainedFixups,
		exportsTrie,
		functionStarts,
		dataInCode,
		codeSignature,
	])
		if (typeof found === "string") return `has no ${found}`;
	return {
		bytes,
		commands,
		segments,
		sections,
		base: text.address,
		uuid,
		chainedFixups: chainedFixups as LinkeditData,
		exportsTrie: exportsTrie as LinkeditData,
		functionStarts: functionStarts as LinkeditData,
		dataInCode: dataInCode as LinkeditData,
		codeSignature: codeSignature as LinkeditData,
		symtab,
		dysymtab,
	};
}

/** The nlist entries of an executable, with their names. */
export function executableSymbols(executable: Executable): Array<MachSymbol> {
	const { symtab } = executable;
	return readSymbolTable(executable.bytes, symtab.symbols, symtab.count, symtab.strings);
}

export interface Nlist {
	readonly name: number;
	readonly type: number;
	readonly section: number;
	readonly desc: number;
	readonly value: number;
}

export function readNlist(view: DataView, at: number): Nlist {
	return {
		name: view.getUint32(at, true),
		type: view.getUint8(at + 4),
		section: view.getUint8(at + 5),
		desc: view.getUint16(at + 6, true),
		value: Number(view.getBigUint64(at + 8, true)),
	};
}

export function writeNlist(view: DataView, at: number, entry: Nlist): void {
	view.setUint32(at, entry.name, true);
	view.setUint8(at + 4, entry.type);
	view.setUint8(at + 5, entry.section);
	view.setUint16(at + 6, entry.desc, true);
	view.setBigUint64(at + 8, BigInt(entry.value), true);
}

/** `DYLD_CHAINED_PTR_64_OFFSET`: rebase targets count from the image base. */
const POINTER_FORMAT = 6;
const PAGE_START_NONE = 0xffff;
const PAGE_START_MULTI = 0x8000;
const STARTS_HEADER = 22;
const IMPORT_SIZES: Readonly<Record<number, number>> = { 1: 4, 2: 8, 3: 16 };

export interface SegmentStarts {
	readonly pageSize: number;
	readonly pointerFormat: number;
	readonly segmentOffset: number;
	readonly pageStarts: ReadonlyArray<number>;
	/** The `dyld_chained_starts_in_segment` as `ld` wrote it. */
	readonly bytes: Uint8Array;
}

export interface ChainedFixups {
	/** Per segment command, in order; undefined where a segment has no fixups. */
	readonly segments: ReadonlyArray<SegmentStarts | undefined>;
	readonly importsCount: number;
	readonly importsFormat: number;
	readonly symbolsFormat: number;
	readonly imports: Uint8Array;
	readonly symbols: Uint8Array;
}

export function readChainedFixups(blob: Uint8Array): ChainedFixups | string {
	const view = viewOf(blob);
	if (blob.length < 28 || view.getUint32(0, true) !== 0)
		return "has chained fixups of an unknown version";
	const starts = view.getUint32(4, true);
	const importsAt = view.getUint32(8, true);
	const symbolsAt = view.getUint32(12, true);
	const importsCount = view.getUint32(16, true);
	const importsFormat = view.getUint32(20, true);
	const symbolsFormat = view.getUint32(24, true);
	const importSize = IMPORT_SIZES[importsFormat];
	if (importSize === undefined || symbolsFormat !== 0)
		return "has chained imports in a format the writer does not copy";
	if (
		starts + 4 > blob.length ||
		importsAt + importSize * importsCount > symbolsAt ||
		symbolsAt > blob.length
	)
		return "has malformed chained fixups";
	const segments: Array<SegmentStarts | undefined> = [];
	for (let index = 0; index < view.getUint32(starts, true); index++) {
		const offset = view.getUint32(starts + 4 + 4 * index, true);
		if (offset === 0) {
			segments.push(undefined);
			continue;
		}
		const at = starts + offset;
		const size = view.getUint32(at, true);
		const pageCount = view.getUint16(at + 20, true);
		if (at + size > blob.length || size < STARTS_HEADER + 2 * pageCount)
			return "has malformed chained fixup starts";
		segments.push({
			pageSize: view.getUint16(at + 4, true),
			pointerFormat: view.getUint16(at + 6, true),
			segmentOffset: Number(view.getBigUint64(at + 8, true)),
			pageStarts: Array.from({ length: pageCount }, (_, page) =>
				view.getUint16(at + STARTS_HEADER + 2 * page, true),
			),
			bytes: blob.slice(at, at + size),
		});
	}
	return {
		segments,
		importsCount,
		importsFormat,
		symbolsFormat,
		imports: blob.slice(importsAt, importsAt + importSize * importsCount),
		symbols: blob.slice(symbolsAt),
	};
}

/** The starts of a segment whose 64-bit rebases chain page by page from `pageStarts`. */
export function segmentStarts(
	pageSize: number,
	segmentOffset: number,
	pageStarts: ReadonlyArray<number>,
): SegmentStarts {
	const bytes = new Uint8Array(STARTS_HEADER + 2 * pageStarts.length);
	const view = viewOf(bytes);
	view.setUint32(0, bytes.length, true);
	view.setUint16(4, pageSize, true);
	view.setUint16(6, POINTER_FORMAT, true);
	view.setBigUint64(8, BigInt(segmentOffset), true);
	view.setUint32(16, 0, true);
	view.setUint16(20, pageStarts.length, true);
	pageStarts.forEach((start, page) =>
		view.setUint16(STARTS_HEADER + 2 * page, start, true),
	);
	return { pageSize, pointerFormat: POINTER_FORMAT, segmentOffset, pageStarts, bytes };
}

/** The `LC_DYLD_CHAINED_FIXUPS` payload, padded to eight bytes as `ld` pads it. */
export function writeChainedFixups(fixups: ChainedFixups): Uint8Array {
	const startsAt = 32;
	let size = startsAt + 4 + 4 * fixups.segments.length;
	const placed = fixups.segments.map((segment) => {
		if (segment === undefined) return 0;
		size = alignTo(size, 8);
		const at = size;
		size += segment.bytes.length;
		return at;
	});
	const importsAt = alignTo(size, 4);
	const symbolsAt = importsAt + fixups.imports.length;
	const blob = new Uint8Array(alignTo(symbolsAt + fixups.symbols.length, 8));
	const view = viewOf(blob);
	view.setUint32(0, 0, true);
	view.setUint32(4, startsAt, true);
	view.setUint32(8, importsAt, true);
	view.setUint32(12, symbolsAt, true);
	view.setUint32(16, fixups.importsCount, true);
	view.setUint32(20, fixups.importsFormat, true);
	view.setUint32(24, fixups.symbolsFormat, true);
	view.setUint32(startsAt, fixups.segments.length, true);
	fixups.segments.forEach((segment, index) => {
		if (segment === undefined) return;
		view.setUint32(startsAt + 4 + 4 * index, placed[index]! - startsAt, true);
		blob.set(segment.bytes, placed[index]);
	});
	blob.set(fixups.imports, importsAt);
	blob.set(fixups.symbols, symbolsAt);
	return blob;
}

const NEXT_SHIFT = 51n;
const NEXT_MASK = 0xfffn;
const BIND = 1n << 63n;
const TARGET_MASK = (1n << 36n) - 1n;

/**
 * Visits every chained pointer of a segment in `DYLD_CHAINED_PTR_64_OFFSET`
 * format: its file offset and whether it binds an import. Returns a reason when a
 * chain leaves its page or uses a form the writer does not read.
 */
export function walkChain(
	bytes: Uint8Array,
	segment: SegmentCommand,
	starts: SegmentStarts,
	visit: (offset: number, raw: bigint) => void,
): string | undefined {
	if (starts.pointerFormat !== POINTER_FORMAT)
		return `segment ${segment.name} has chained pointers of format ${starts.pointerFormat}`;
	const view = viewOf(bytes);
	for (let page = 0; page < starts.pageStarts.length; page++) {
		const start = starts.pageStarts[page]!;
		if (start === PAGE_START_NONE) continue;
		if ((start & PAGE_START_MULTI) !== 0)
			return `segment ${segment.name} has a page with several chains`;
		let offset = page * starts.pageSize + start;
		for (;;) {
			if (offset + 8 > segment.fileSize || offset >= (page + 1) * starts.pageSize)
				return `segment ${segment.name} has a chain that leaves its page`;
			const raw = view.getBigUint64(segment.fileOffset + offset, true);
			visit(segment.fileOffset + offset, raw);
			const next = Number((raw >> NEXT_SHIFT) & NEXT_MASK);
			if (next === 0) break;
			offset += 4 * next;
		}
	}
	return undefined;
}

export function isBind(raw: bigint): boolean {
	return (raw & BIND) !== 0n;
}

/**
 * Encodes rebases of a segment as `ld` chains them: one chain per page, in address
 * order. `rebases` are offsets within the segment, ascending, with the target as
 * an offset from the image base; returns each page's start.
 */
export function chainRebases(
	data: Uint8Array,
	pageSize: number,
	rebases: ReadonlyArray<{ readonly offset: number; readonly target: number }>,
): Array<number> {
	const view = viewOf(data);
	const pages = Math.max(1, Math.ceil(data.length / pageSize));
	const starts = new Array<number>(pages).fill(PAGE_START_NONE);
	rebases.forEach((rebase, index) => {
		if (rebase.offset % 8 !== 0 || rebase.target >= 2 ** 36)
			throw new Error(`a rebase at +0x${rebase.offset.toString(16)} cannot be chained`);
		const page = Math.floor(rebase.offset / pageSize);
		if (starts[page] === PAGE_START_NONE) starts[page] = rebase.offset % pageSize;
		const following = rebases[index + 1];
		const next =
			following !== undefined && Math.floor(following.offset / pageSize) === page
				? (following.offset - rebase.offset) / 4
				: 0;
		view.setBigUint64(
			rebase.offset,
			(BigInt(next) << NEXT_SHIFT) | (BigInt(rebase.target) & TARGET_MASK),
			true,
		);
	});
	return starts;
}

/** A regular export's terminal: no flags, then its offset from the image base. */
export function regularExport(offset: number): Uint8Array {
	return Uint8Array.from([...uleb(0), ...uleb(offset)]);
}

export interface Export {
	readonly name: string;
	readonly terminal: Uint8Array;
}

/** Every export of a trie with its terminal payload as stored. */
export function readExportTrie(trie: Uint8Array): Array<Export> {
	const exports: Array<Export> = [];
	const visited = new Set<number>();
	const latin1 = (at: number, end: number) =>
		Buffer.from(trie.buffer, trie.byteOffset + at, end - at).toString("latin1");
	const walk = (node: number, prefix: string) => {
		if (node >= trie.length || visited.has(node))
			throw new Error("the export trie is malformed");
		visited.add(node);
		const terminal = readUleb(trie, node);
		if (terminal.value > 0)
			exports.push({
				name: Buffer.from(prefix, "latin1").toString("utf8"),
				terminal: trie.slice(terminal.next, terminal.next + terminal.value),
			});
		let at = terminal.next + terminal.value;
		const children = trie[at++]!;
		for (let child = 0; child < children; child++) {
			const end = trie.indexOf(0, at);
			if (end < 0) throw new Error("the export trie is malformed");
			const edge = latin1(at, end);
			const target = readUleb(trie, end + 1);
			at = target.next;
			walk(target.value, prefix + edge);
		}
	};
	if (trie.length > 0) walk(0, "");
	return exports;
}

interface TrieNode {
	terminal: Uint8Array | undefined;
	readonly children: Array<{ edge: string; node: TrieNode }>;
	offset: number;
}

/**
 * The export trie of `exports`, nodes in depth-first order with edges sorted, the
 * shape `ld` writes; padded to eight bytes.
 */
export function buildExportTrie(exports: ReadonlyArray<Export>): Uint8Array {
	const root: TrieNode = { terminal: undefined, children: [], offset: 0 };
	const sorted = exports
		.map((entry) => ({
			key: Buffer.from(entry.name, "utf8").toString("latin1"),
			terminal: entry.terminal,
		}))
		.sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0));
	for (const { key, terminal } of sorted) {
		let node = root;
		let rest = key;
		for (;;) {
			if (rest === "") {
				if (node.terminal !== undefined) throw new Error(`${key} is exported twice`);
				node.terminal = terminal;
				break;
			}
			// Keys arrive in order, so only the last edge can share the next key's prefix.
			const child = node.children.at(-1);
			if (child === undefined || child.edge[0] !== rest[0]) {
				const leaf: TrieNode = { terminal, children: [], offset: 0 };
				node.children.push({ edge: rest, node: leaf });
				break;
			}
			let common = 0;
			while (
				common < child.edge.length &&
				common < rest.length &&
				child.edge[common] === rest[common]
			)
				common++;
			if (common < child.edge.length) {
				const split: TrieNode = {
					terminal: undefined,
					children: [{ edge: child.edge.slice(common), node: child.node }],
					offset: 0,
				};
				child.edge = child.edge.slice(0, common);
				child.node = split;
			}
			node = child.node;
			rest = rest.slice(common);
		}
	}
	const order: Array<TrieNode> = [];
	const visit = (node: TrieNode) => {
		order.push(node);
		for (const child of node.children) visit(child.node);
	};
	visit(root);
	const ulebSize = (value: number) => {
		let size = 1;
		for (let rest = value; rest >= 128; rest = Math.floor(rest / 128)) size++;
		return size;
	};
	const sizeOf = (node: TrieNode) => {
		const terminal = node.terminal?.length ?? 0;
		let size = ulebSize(terminal) + terminal + 1;
		for (const child of node.children)
			size += child.edge.length + 1 + ulebSize(child.node.offset);
		return size;
	};
	// Offsets are ULEB128s, so a node's size depends on the offsets it names; lay
	// out until no node moves.
	let end = 0;
	for (let changed = true; changed;) {
		changed = false;
		end = 0;
		for (const node of order) {
			if (node.offset !== end) {
				node.offset = end;
				changed = true;
			}
			end += sizeOf(node);
		}
	}
	const out = new Uint8Array(alignTo(end, 8));
	const put = (at: number, value: number) => {
		while (value >= 128) {
			out[at++] = (value % 128) | 0x80;
			value = Math.floor(value / 128);
		}
		out[at++] = value;
		return at;
	};
	for (const node of order) {
		if (node.children.length > 255)
			throw new Error("an export trie node has too many edges");
		let at = put(node.offset, node.terminal?.length ?? 0);
		if (node.terminal !== undefined) {
			out.set(node.terminal, at);
			at += node.terminal.length;
		}
		out[at++] = node.children.length;
		for (const child of node.children) {
			for (let index = 0; index < child.edge.length; index++)
				out[at++] = child.edge.charCodeAt(index);
			out[at++] = 0;
			at = put(at, child.node.offset);
		}
	}
	return out;
}

/** Function start addresses of `LC_FUNCTION_STARTS`, which counts from the image base. */
export function readFunctionStarts(bytes: Uint8Array, base: number): Array<number> {
	const starts: Array<number> = [];
	let address = base;
	for (let at = 0; at < bytes.length;) {
		const delta = readUleb(bytes, at);
		if (delta.value === 0) break;
		address += delta.value;
		starts.push(address);
		at = delta.next;
	}
	return starts;
}

export function writeFunctionStarts(
	addresses: ReadonlyArray<number>,
	base: number,
): Uint8Array {
	const out: Array<number> = [];
	let previous = base;
	for (const address of addresses) {
		out.push(...uleb(address - previous));
		previous = address;
	}
	out.push(0);
	const bytes = new Uint8Array(alignTo(out.length, 8));
	bytes.set(out);
	return bytes;
}

export function encodeName(name: string): Uint8Array {
	return encoder.encode(name);
}

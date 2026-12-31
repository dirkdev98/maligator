import { readSync } from "node:fs";
import { isLayoutSymbol } from "../../compiler/layout-symbols.ts";

/**
 * Reads the parts of a linked arm64 Mach-O executable that a patch rewrites or
 * relies on. Everything reads through a `Source`, so a resident model of a file
 * takes positioned reads and never holds the whole image.
 */

/** `length` bytes at `offset` of an image. */
export type Source = (offset: number, length: number) => Buffer;

const MH_MAGIC_64 = 0xfeedfacf;
const CPU_TYPE_ARM64 = 0x0100000c;
const MH_EXECUTE = 2;
const LC_SEGMENT_64 = 0x19;
const LC_SYMTAB = 0x2;
const LC_UUID = 0x1b;
const LC_CODE_SIGNATURE = 0x1d;
const LC_DYLD_CHAINED_FIXUPS = 0x80000034;
const LC_DYLD_EXPORTS_TRIE = 0x80000033;
const N_STAB = 0xe0;
const N_TYPE = 0x0e;
const N_SECT = 0x0e;
const N_ABS = 0x02;
const N_EXT = 0x01;
const N_PEXT = 0x10;
const S_ATTR_PURE_INSTRUCTIONS = 0x80000000;

export interface ImageSegment {
	readonly name: string;
	readonly address: number;
	readonly size: number;
	readonly fileOffset: number;
	readonly fileSize: number;
}

export interface ImageSection {
	readonly segment: string;
	readonly name: string;
	readonly address: number;
	readonly size: number;
	readonly fileOffset: number;
	/** Index of the segment command that holds it, as chained fixups number segments. */
	readonly segmentIndex: number;
	/** Whether it holds only machine code. */
	readonly isCode: boolean;
}

interface FileRange {
	readonly offset: number;
	readonly size: number;
}

export interface ImageMetadata {
	readonly fileSize: number;
	/** Address of the Mach-O header: the base chained rebase targets count from. */
	readonly base: number;
	readonly segments: ReadonlyArray<ImageSegment>;
	/** In load command order, so `sections[n_sect - 1]` is an nlist's section. */
	readonly sections: ReadonlyArray<ImageSection>;
	readonly symtab: {
		readonly symbols: number;
		readonly count: number;
		readonly strings: number;
		readonly stringSize: number;
	};
	readonly uuidOffset: number;
	readonly signature: FileRange;
	readonly chainedFixups: FileRange | undefined;
	readonly exportsTrie: FileRange | undefined;
}

export function fileSource(fd: number): Source {
	return (offset, length) => readAt(fd, offset, length);
}

export function memorySource(bytes: Uint8Array): Source {
	const view = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	return (offset, length) => {
		if (offset + length > view.length)
			throw new RangeError(`bytes ${offset}+${length} lie past the end`);
		return view.subarray(offset, offset + length);
	};
}

export function readAt(fd: number, offset: number, length: number): Buffer {
	const bytes = Buffer.allocUnsafe(length);
	let done = 0;
	while (done < length) {
		const read = readSync(fd, bytes, done, length - done, offset + done);
		if (read === 0) throw new RangeError(`unexpected end of file at ${offset + done}`);
		done += read;
	}
	return bytes;
}

function fixedName(bytes: Buffer, at: number): string {
	const end = bytes.indexOf(0, at);
	return bytes.toString("latin1", at, end < 0 || end > at + 16 ? at + 16 : end);
}

/** The load commands of an arm64 executable, or a reason the file is not one. */
export function readMetadata(source: Source, fileSize: number): ImageMetadata | string {
	if (fileSize < 32) return "not a Mach-O image";
	const header = source(0, 32);
	if (header.readUInt32LE(0) !== MH_MAGIC_64 || header.readUInt32LE(4) !== CPU_TYPE_ARM64)
		return "not an arm64 Mach-O image";
	if (header.readUInt32LE(12) !== MH_EXECUTE) return "not an executable";
	const commandsSize = header.readUInt32LE(20);
	if (32 + commandsSize > fileSize) return "truncated load commands";
	const bytes = source(0, 32 + commandsSize);
	const segments: Array<ImageSegment> = [];
	const sections: Array<ImageSection> = [];
	let symtab: ImageMetadata["symtab"] | undefined;
	let uuidOffset = -1;
	let signature: FileRange | undefined;
	let chainedFixups: FileRange | undefined;
	let exportsTrie: FileRange | undefined;
	let at = 32;
	for (let index = header.readUInt32LE(16); index > 0; index--) {
		if (at + 8 > bytes.length) return "truncated load commands";
		const command = bytes.readUInt32LE(at);
		const size = bytes.readUInt32LE(at + 4);
		if (size < 8 || at + size > bytes.length) return "malformed load command";
		const range = (): FileRange => ({
			offset: bytes.readUInt32LE(at + 8),
			size: bytes.readUInt32LE(at + 12),
		});
		if (command === LC_SEGMENT_64) {
			const segmentIndex = segments.length;
			segments.push({
				name: fixedName(bytes, at + 8),
				address: Number(bytes.readBigUInt64LE(at + 24)),
				size: Number(bytes.readBigUInt64LE(at + 32)),
				fileOffset: Number(bytes.readBigUInt64LE(at + 40)),
				fileSize: Number(bytes.readBigUInt64LE(at + 48)),
			});
			for (let s = 0; s < bytes.readUInt32LE(at + 64); s++) {
				const entry = at + 72 + 80 * s;
				sections.push({
					name: fixedName(bytes, entry),
					segment: fixedName(bytes, entry + 16),
					address: Number(bytes.readBigUInt64LE(entry + 32)),
					size: Number(bytes.readBigUInt64LE(entry + 40)),
					fileOffset: bytes.readUInt32LE(entry + 48),
					segmentIndex,
					isCode: (bytes.readUInt32LE(entry + 64) & S_ATTR_PURE_INSTRUCTIONS) !== 0,
				});
			}
		} else if (command === LC_SYMTAB) {
			symtab = {
				symbols: bytes.readUInt32LE(at + 8),
				count: bytes.readUInt32LE(at + 12),
				strings: bytes.readUInt32LE(at + 16),
				stringSize: bytes.readUInt32LE(at + 20),
			};
		} else if (command === LC_UUID) uuidOffset = at + 8;
		else if (command === LC_CODE_SIGNATURE) signature = range();
		else if (command === LC_DYLD_CHAINED_FIXUPS) chainedFixups = range();
		else if (command === LC_DYLD_EXPORTS_TRIE) exportsTrie = range();
		at += size;
	}
	const text = segments.find((segment) => segment.name === "__TEXT");
	if (text === undefined || text.fileOffset !== 0) return "no __TEXT segment at offset 0";
	if (symtab === undefined) return "no symbol table";
	if (uuidOffset < 0) return "no LC_UUID";
	if (signature === undefined) return "not signed";
	if (signature.offset + signature.size !== fileSize)
		return "the signature does not end the file";
	const ranges: Array<FileRange | undefined> = [
		{ offset: symtab.symbols, size: 16 * symtab.count },
		{ offset: symtab.strings, size: symtab.stringSize },
		{ offset: uuidOffset, size: 16 },
		chainedFixups,
		exportsTrie,
	];
	if (ranges.some((range) => range && range.offset + range.size > signature.offset))
		return "a load command points past the signed code";
	return {
		fileSize,
		base: text.address,
		segments,
		sections,
		symtab,
		uuidOffset,
		signature,
		chainedFixups,
		exportsTrie,
	};
}

export function findSection(
	metadata: ImageMetadata,
	segment: string,
	name: string,
): ImageSection | undefined {
	return metadata.sections.find(
		(section) => section.segment === segment && section.name === name,
	);
}

/** The file offset of `length` bytes at `address`, when a segment maps all of them from the file. */
export function fileOffsetOf(
	metadata: ImageMetadata,
	address: number,
	length = 1,
): number | undefined {
	for (const segment of metadata.segments) {
		if (
			address >= segment.address &&
			address + length <= segment.address + segment.fileSize
		)
			return segment.fileOffset + (address - segment.address);
	}
	return undefined;
}

export interface DefinedSymbol {
	address: number;
	/** Index of its nlist entry. */
	readonly index: number;
}

interface ImageSymbols {
	/** Defined public and private external symbols by name, a layout's with its value. */
	readonly defined: Map<string, DefinedSymbol>;
	/**
	 * Sorted, unique start addresses of every symbol defined in a section of code. The
	 * runtime keeps functions it recognizes by their address in sections of their own.
	 */
	readonly textStarts: Float64Array;
}

export function readSymbols(source: Source, metadata: ImageMetadata): ImageSymbols {
	const { symtab } = metadata;
	const table = source(symtab.symbols, 16 * symtab.count);
	const strings = source(symtab.strings, symtab.stringSize);
	const defined = new Map<string, DefinedSymbol>();
	const starts: Array<number> = [];
	for (let index = 0; index < symtab.count; index++) {
		const entry = 16 * index;
		const type = table[entry + 4]!;
		const isAbsolute = (type & N_TYPE) === N_ABS;
		if ((type & N_STAB) !== 0 || (!isAbsolute && (type & N_TYPE) !== N_SECT)) continue;
		const address = Number(table.readBigUInt64LE(entry + 8));
		if (!isAbsolute && metadata.sections[table[entry + 5]! - 1]?.isCode)
			starts.push(address);
		if ((type & (N_EXT | N_PEXT)) === 0) continue;
		const at = table.readUInt32LE(entry);
		const name = strings.toString("latin1", at, strings.indexOf(0, at));
		if (isAbsolute && !isLayoutSymbol(name)) continue;
		defined.set(name, { address, index });
	}
	const textStarts = Float64Array.from(starts).sort();
	let unique = 0;
	for (let i = 0; i < textStarts.length; i++) {
		if (i === 0 || textStarts[i] !== textStarts[i - 1])
			textStarts[unique++] = textStarts[i]!;
	}
	return { defined, textStarts: textStarts.subarray(0, unique) };
}

/** The first entry of a sorted array greater than `value`, or undefined. */
export function nextGreater(sorted: Float64Array, value: number): number | undefined {
	let low = 0;
	let high = sorted.length;
	while (low < high) {
		const middle = (low + high) >>> 1;
		if (sorted[middle]! <= value) low = middle + 1;
		else high = middle;
	}
	return low < sorted.length ? sorted[low] : undefined;
}

/** `DYLD_CHAINED_PTR_64` and `DYLD_CHAINED_PTR_64_OFFSET`: the 64-bit rebase forms without authentication. */
export type PointerFormat = 2 | 6;

/**
 * The chained pointer format of segment `segmentIndex`, or undefined when the image
 * has no chained fixups there or uses a format a patch cannot rewrite.
 * See `<mach-o/fixup-chains.h>`.
 */
export function chainedPointerFormat(
	source: Source,
	metadata: ImageMetadata,
	segmentIndex: number,
): PointerFormat | undefined {
	const fixups = metadata.chainedFixups;
	if (fixups === undefined || fixups.size < 28) return undefined;
	const blob = source(fixups.offset, fixups.size);
	if (blob.readUInt32LE(0) !== 0) return undefined;
	const starts = blob.readUInt32LE(4);
	if (starts + 4 > blob.length || segmentIndex >= blob.readUInt32LE(starts))
		return undefined;
	const segment = blob.readUInt32LE(starts + 4 + 4 * segmentIndex);
	if (segment === 0 || starts + segment + 8 > blob.length) return undefined;
	const format = blob.readUInt16LE(starts + segment + 6);
	return format === 2 || format === 6 ? format : undefined;
}

const TARGET_MASK = (1n << 36n) - 1n;
const HIGH8_AND_BIND = (0xffn << 36n) | (1n << 63n);

/**
 * The address a chained rebase pointer resolves to, or undefined when it is a bind
 * or carries high bits this module does not rewrite.
 */
export function rebaseTarget(
	raw: bigint,
	format: PointerFormat,
	base: number,
): number | undefined {
	if ((raw & HIGH8_AND_BIND) !== 0n) return undefined;
	const target = Number(raw & TARGET_MASK);
	return format === 6 ? base + target : target;
}

/** `raw` pointing at `address` instead, keeping its place in the chain. */
export function withRebaseTarget(
	raw: bigint,
	format: PointerFormat,
	base: number,
	address: number,
): bigint {
	const target = BigInt(format === 6 ? address - base : address);
	return (raw & ~TARGET_MASK) | target;
}

const EXPORT_KIND_MASK = 0x03;
const EXPORT_REEXPORT = 0x08;
const EXPORT_STUB_AND_RESOLVER = 0x10;

function uleb(bytes: Uint8Array, at: number): { value: number; next: number } {
	let value = 0;
	let scale = 1;
	for (let p = at; p < bytes.length; p++) {
		value += (bytes[p]! & 0x7f) * scale;
		scale *= 128;
		if ((bytes[p]! & 0x80) === 0) return { value, next: p + 1 };
	}
	throw new Error("truncated ULEB128 in the export trie");
}

/**
 * Where the export trie stores a regular symbol's address, as an offset from the
 * image base: the ULEB128's position and length. Undefined when the trie does not
 * export the symbol as a plain address.
 */
export function findExport(
	trie: Uint8Array,
	name: string,
): { readonly at: number; readonly length: number; readonly value: number } | undefined {
	let node = 0;
	let matched = 0;
	for (let depth = 0; depth < 1024 && node < trie.length; depth++) {
		const terminal = uleb(trie, node);
		if (matched === name.length) {
			if (terminal.value === 0) return undefined;
			const flags = uleb(trie, terminal.next);
			if (
				(flags.value & EXPORT_KIND_MASK) !== 0 ||
				(flags.value & (EXPORT_REEXPORT | EXPORT_STUB_AND_RESOLVER)) !== 0
			)
				return undefined;
			const address = uleb(trie, flags.next);
			return { at: flags.next, length: address.next - flags.next, value: address.value };
		}
		let child = terminal.next + terminal.value;
		const children = trie[child++]!;
		let next: number | undefined;
		for (let c = 0; c < children && next === undefined; c++) {
			const end = trie.indexOf(0, child);
			const edge = Buffer.from(
				trie.buffer,
				trie.byteOffset + child,
				end - child,
			).toString("latin1");
			const target = uleb(trie, end + 1);
			child = target.next;
			if (name.startsWith(edge, matched)) {
				matched += edge.length;
				next = target.value;
			}
		}
		if (next === undefined) return undefined;
		node = next;
	}
	return undefined;
}

/**
 * `value` as a ULEB128 of exactly `length` bytes, padded with continuation bytes,
 * which every ULEB128 reader accepts; undefined when it needs more.
 */
export function paddedUleb(value: number, length: number): Uint8Array | undefined {
	if (value >= 128 ** length) return undefined;
	const bytes = new Uint8Array(length);
	let rest = value;
	for (let i = 0; i < length; i++) {
		bytes[i] = (rest % 128) | (i < length - 1 ? 0x80 : 0);
		rest = Math.floor(rest / 128);
	}
	return bytes;
}

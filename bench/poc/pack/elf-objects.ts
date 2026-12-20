import { readFileSync, writeFileSync } from "node:fs";
import { archiveMembers } from "./archive.ts";

const relocatable = 1;
const sharedObject = 3;
const x86_64 = 62;
const headerSize = 64;
const sectionHeaderSize = 64;
const symbolSize = 24;
// Section count and name table index past these live in section 0's header.
const extendedSectionCount = 0;
const extendedIndex = 0xffff;
const reservedIndices = 0xff00;
const SectionType = { symtab: 2, rela: 4, rel: 9, group: 17, symtabShndx: 18 } as const;
const SectionFlag = { infoLink: 0x40n, exclude: 0x80000000n } as const;
const bitcodeSections = new Set([".llvmbc", ".llvmcmd"]);

function describe(bytes: Buffer): string {
	// Raw LLVM bitcode, or bitcode in its wrapper header.
	const magic = bytes.length >= 4 ? bytes.readUInt32LE(0) : 0;
	return magic === 0xdec04342 || magic === 0x0b17c0de
		? "LLVM bitcode, which is unsupported"
		: "not an x86-64 ELF file";
}

function checkHeader(bytes: Buffer, name: string, type: number): void {
	if (
		bytes.length < headerSize ||
		bytes.readUInt32BE(0) !== 0x7f454c46 ||
		bytes[4] !== 2 ||
		bytes[5] !== 1 ||
		bytes.readUInt16LE(18) !== x86_64
	)
		throw new Error(`${name}: ${describe(bytes)}`);
	if (bytes.readUInt16LE(16) !== type)
		throw new Error(
			`${name}: expected an x86-64 ELF ${type === relocatable ? "object" : "shared library"}`,
		);
}

interface Section {
	readonly name: string;
	readonly type: number;
	readonly flags: bigint;
	readonly offset: number;
	readonly size: number;
	readonly link: number;
	readonly info: number;
}

/** An x86-64 relocatable's section table, after checking its header and bounds. */
function sectionTable(
	bytes: Buffer,
	name: string,
): { readonly at: number; readonly names: number; readonly sections: Array<Section> } {
	checkHeader(bytes, name, relocatable);
	const at = Number(bytes.readBigUInt64LE(40));
	if (
		bytes.readUInt16LE(58) !== sectionHeaderSize ||
		at + sectionHeaderSize > bytes.length
	)
		throw new Error(`${name}: invalid ELF section table`);
	let count = bytes.readUInt16LE(60);
	let names = bytes.readUInt16LE(62);
	if (count === extendedSectionCount) count = Number(bytes.readBigUInt64LE(at + 32));
	if (names === extendedIndex) names = bytes.readUInt32LE(at + 40);
	if (at + count * sectionHeaderSize > bytes.length || names >= count)
		throw new Error(`${name}: truncated ELF section table`);
	const header = (index: number) => at + index * sectionHeaderSize;
	const strings = Number(bytes.readBigUInt64LE(header(names) + 24));
	const stringsEnd = strings + Number(bytes.readBigUInt64LE(header(names) + 32));
	if (stringsEnd > bytes.length) throw new Error(`${name}: truncated ELF section names`);
	const sections: Array<Section> = [];
	for (let index = 0; index < count; index++) {
		const start = strings + bytes.readUInt32LE(header(index));
		const end = bytes.indexOf(0, start);
		if (start >= stringsEnd || end < 0 || end >= stringsEnd)
			throw new Error(`${name}: invalid ELF section name`);
		sections.push({
			name: bytes.toString("latin1", start, end),
			type: bytes.readUInt32LE(header(index) + 4),
			flags: bytes.readBigUInt64LE(header(index) + 8),
			offset: Number(bytes.readBigUInt64LE(header(index) + 24)),
			size: Number(bytes.readBigUInt64LE(header(index) + 32)),
			link: bytes.readUInt32LE(header(index) + 40),
			info: bytes.readUInt32LE(header(index) + 44),
		});
	}
	return { at, names, sections };
}

/**
 * The relocatables of an archive in order, each with its section names, or the file
 * itself when it is one object.
 */
export function elfMemberSections(
	file: string,
): Array<{ readonly name: string; readonly sections: ReadonlySet<string> }> {
	const bytes = readFileSync(file);
	const sectionNames = (object: Buffer, name: string) =>
		new Set(sectionTable(object, name).sections.map((section) => section.name));
	const members = archiveMembers(bytes, file);
	if (members === undefined) return [{ name: file, sections: sectionNames(bytes, file) }];
	if (members.length === 0)
		throw new Error(`${file}: archive contains no x86-64 objects`);
	return members.map(({ name, bytes: member }) => ({
		name,
		sections: sectionNames(member, `${file}(${name})`),
	}));
}

/**
 * Verifies every member, including the ones a link may never load, and returns the
 * object count. Embedded bitcode is rejected like bitcode-only members: the pack
 * contract is machine code, and no input may carry a second compilation of itself.
 */
export function verifyElfObjects(file: string): number {
	const objects = elfMemberSections(file);
	const embedded = objects.find(({ sections }) =>
		[...bitcodeSections].some((section) => sections.has(section)),
	);
	if (embedded !== undefined)
		throw new Error(
			`${embedded.name === file ? file : `${file}(${embedded.name})`}: embedded LLVM bitcode is unsupported`,
		);
	return objects.length;
}

/** Checks a link-time shared library, such as a glibc stub, is x86-64. */
export function verifyElfSharedLibrary(file: string): void {
	checkHeader(readFileSync(file), file, sharedObject);
}

/**
 * Removes an object's embedded bitcode sections in place and keeps its size, so an
 * archive holding it stays valid, index included. Its later section headers move
 * down, every index that names one of them follows, and the removed bytes become
 * zeros. LLVM marks these sections SHF_EXCLUDE, which no other section, symbol or
 * group may name; anything else is left to verification to reject.
 */
function removeEmbeddedBitcode(bytes: Buffer, name: string): boolean {
	const { at, names, sections } = sectionTable(bytes, name);
	const removed = new Set<number>();
	for (const [index, section] of sections.entries())
		if (bitcodeSections.has(section.name) && (section.flags & SectionFlag.exclude) !== 0n)
			removed.add(index);
	if (removed.size === 0) return false;
	const moved = (index: number) => {
		if (removed.has(index)) throw new Error(`${name}: a section names embedded bitcode`);
		let below = 0;
		for (const gone of removed) if (gone < index) below++;
		return index - below;
	};
	const kept = sections.flatMap((section, index) => (removed.has(index) ? [] : [index]));
	const headers = Buffer.concat(
		kept.map((index) => {
			const header = Buffer.from(
				bytes.subarray(
					at + index * sectionHeaderSize,
					at + (index + 1) * sectionHeaderSize,
				),
			);
			const { type, flags, link, info } = sections[index]!;
			if (index !== 0 && link !== 0) header.writeUInt32LE(moved(link), 40);
			const infoIndex =
				type === SectionType.rel ||
				type === SectionType.rela ||
				(flags & SectionFlag.infoLink) !== 0n;
			if (index !== 0 && infoIndex) header.writeUInt32LE(moved(info), 44);
			return header;
		}),
	);
	for (const section of sections) {
		const contents = bytes.subarray(section.offset, section.offset + section.size);
		if (section.type === SectionType.symtabShndx)
			throw new Error(`${name}: extended symbol section indices are unsupported`);
		if (section.type === SectionType.group)
			for (let word = 4; word < contents.length; word += 4)
				contents.writeUInt32LE(moved(contents.readUInt32LE(word)), word);
		if (section.type === SectionType.symtab)
			for (let symbol = 0; symbol < contents.length; symbol += symbolSize) {
				const index = contents.readUInt16LE(symbol + 6);
				if (index !== 0 && index < reservedIndices)
					contents.writeUInt16LE(moved(index), symbol + 6);
			}
	}
	for (const index of removed) {
		const { offset, size } = sections[index]!;
		bytes.fill(0, offset, offset + size);
	}
	bytes.fill(0, at, at + sections.length * sectionHeaderSize);
	headers.copy(bytes, at);
	if (bytes.readUInt16LE(60) === extendedSectionCount)
		bytes.writeBigUInt64LE(BigInt(kept.length), at + 32);
	else bytes.writeUInt16LE(kept.length, 60);
	if (bytes.readUInt16LE(62) === extendedIndex)
		bytes.writeUInt32LE(moved(names), at + 40);
	else bytes.writeUInt16LE(moved(names), 62);
	return true;
}

/**
 * Copies an archive with the embedded bitcode of its members removed, which Rust's
 * prebuilt compiler-builtins objects carry. Returns the number of members changed.
 */
export function copyWithoutEmbeddedBitcode(source: string, destination: string): number {
	const bytes = readFileSync(source);
	const members = archiveMembers(bytes, source);
	if (members === undefined) throw new Error(`${source}: not an archive`);
	// Members are views into the archive's bytes, so removing in place rewrites it.
	const changed = members.filter(({ name, bytes: member }) =>
		removeEmbeddedBitcode(member, `${source}(${name})`),
	).length;
	writeFileSync(destination, bytes);
	return changed;
}

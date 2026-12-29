import { readFileSync, writeFileSync } from "node:fs";
import type { LinuxPackTarget } from "../driver/pack.ts";
import { archiveMembers } from "./archive.ts";

const relocatable = 1;
const sharedObject = 3;
const machines = { "x86_64-unknown-linux-gnu": 62, "aarch64-unknown-linux-gnu": 183 };
const elfMagic = 0x7f454c46;
const headerSize = 64;
const sectionHeaderSize = 64;
const symbolSize = 24;
const relaSize = 24;
const relSize = 16;
// Section count and name table index past these live in section 0's header.
const extendedSectionCount = 0;
const extendedIndex = 0xffff;
const reservedIndices = 0xff00;
const SectionType = {
	progbits: 1,
	symtab: 2,
	rela: 4,
	rel: 9,
	dynsym: 11,
	group: 17,
	symtabShndx: 18,
	llvmAddrsig: 0x6fff4c03,
} as const;
const globalBinding = 1;
const SectionFlag = { infoLink: 0x40n, exclude: 0x80000000n } as const;
const bitcodeSections = new Set([".llvmbc", ".llvmcmd"]);
const profileSection = "__llvm_prf";

function describe(bytes: Buffer, target: LinuxPackTarget): string {
	// Raw LLVM bitcode, or bitcode in its wrapper header.
	const magic = bytes.length >= 4 ? bytes.readUInt32LE(0) : 0;
	return magic === 0xdec04342 || magic === 0x0b17c0de
		? "LLVM bitcode, which is unsupported"
		: `not an ELF64 file for ${target}`;
}

function checkHeader(
	bytes: Buffer,
	name: string,
	target: LinuxPackTarget,
	type: number,
): void {
	if (
		bytes.length < headerSize ||
		bytes.readUInt32BE(0) !== elfMagic ||
		bytes[4] !== 2 ||
		bytes[5] !== 1 ||
		bytes.readUInt16LE(18) !== machines[target]
	)
		throw new Error(`${name}: ${describe(bytes, target)}`);
	if (bytes.readUInt16LE(16) !== type)
		throw new Error(
			`${name}: expected an ELF ${type === relocatable ? "object" : "shared library"} for ${target}`,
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

/** An ELF file's section table, after checking its header and bounds. */
function sectionTable(
	bytes: Buffer,
	name: string,
	target: LinuxPackTarget,
	type = relocatable,
): { readonly at: number; readonly names: number; readonly sections: Array<Section> } {
	checkHeader(bytes, name, target, type);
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
function elfMemberSections(
	file: string,
	target: LinuxPackTarget,
): Array<{ readonly name: string; readonly sections: ReadonlySet<string> }> {
	const bytes = readFileSync(file);
	const sectionNames = (object: Buffer, name: string) =>
		new Set(sectionTable(object, name, target).sections.map((section) => section.name));
	const members = archiveMembers(bytes, file);
	if (members === undefined) return [{ name: file, sections: sectionNames(bytes, file) }];
	if (members.length === 0)
		throw new Error(`${file}: archive contains no objects for ${target}`);
	return members.map(({ name, bytes: member }) => ({
		name,
		sections: sectionNames(member, `${file}(${name})`),
	}));
}

/**
 * Verifies every member, including the ones a link may never load, and returns the
 * object count. Embedded bitcode is rejected like bitcode-only members: the pack
 * contract is machine code, and no input may carry a second compilation of itself.
 * Only a pack that records a profile may hold instrumented code.
 */
export function verifyElfObjects(
	file: string,
	target: LinuxPackTarget,
	instrumented = false,
): number {
	const objects = elfMemberSections(file, target);
	const reject = (unsupported: (section: string) => boolean, what: string) => {
		const object = objects.find(({ sections }) => [...sections].some(unsupported));
		if (object !== undefined)
			throw new Error(
				`${object.name === file ? file : `${file}(${object.name})`}: ${what} is unsupported`,
			);
	};
	reject((section) => bitcodeSections.has(section), "embedded LLVM bitcode");
	if (!instrumented)
		reject((section) => section.startsWith(profileSection), "profile instrumentation");
	return objects.length;
}

export interface ElfSymbols {
	/** Global and weak symbols that the file defines. */
	readonly defined: Set<string>;
	/** Global symbols that it takes from elsewhere, without the weak ones it can miss. */
	readonly required: Set<string>;
}

/**
 * What a shared library or an archive offers to a link and needs from it. Members
 * without machine code for the linker to read, such as bitcode, are left out.
 */
export function elfSymbols(file: string, target: LinuxPackTarget): ElfSymbols {
	const symbols: ElfSymbols = { defined: new Set(), required: new Set() };
	const contents = readFileSync(file);
	const members = archiveMembers(contents, file);
	for (const { name, bytes } of members ?? [{ name: file, bytes: contents }]) {
		if (bytes.length < headerSize || bytes.readUInt32BE(0) !== elfMagic) continue;
		const { sections } = sectionTable(
			bytes,
			members === undefined ? file : `${file}(${name})`,
			target,
			members === undefined ? sharedObject : relocatable,
		);
		const type = members === undefined ? SectionType.dynsym : SectionType.symtab;
		for (const table of sections.filter((section) => section.type === type)) {
			const strings = sections[table.link]!.offset;
			const end = table.offset + table.size;
			for (let at = table.offset + symbolSize; at < end; at += symbolSize) {
				const binding = bytes[at + 4]! >> 4;
				if (binding === 0) continue;
				const start = strings + bytes.readUInt32LE(at);
				const symbol = bytes.toString("latin1", start, bytes.indexOf(0, start));
				if (bytes.readUInt16LE(at + 6) !== 0) symbols.defined.add(symbol);
				else if (binding === globalBinding) symbols.required.add(symbol);
			}
		}
	}
	return symbols;
}

/**
 * A table whose symbol table link is zero may contain stale symbol indices.
 * Excluding that metadata selects LLD's conservative fallback and keeps the
 * section indices and the archive index intact.
 */
export function discardStaleElfAddrsig(file: string, target: LinuxPackTarget): void {
	const bytes = readFileSync(file);
	const members = archiveMembers(bytes, file) ?? [{ name: file, bytes }];
	let changed = false;
	for (const { name, bytes: object } of members) {
		const { at, sections } = sectionTable(object, name, target);
		for (const [index, section] of sections.entries()) {
			if (section.type !== SectionType.llvmAddrsig || section.link !== 0) continue;
			const header = at + index * sectionHeaderSize;
			object.writeUInt32LE(SectionType.progbits, header + 4);
			object.writeBigUInt64LE(section.flags | SectionFlag.exclude, header + 8);
			changed = true;
		}
	}
	if (changed) writeFileSync(file, bytes);
}

/**
 * Copies a glibc link stub with its debug sections zeroed: Zig assembles the stub on the
 * preparing machine, and they name the directory it did that in.
 */
export function copyLinkStub(
	source: string,
	destination: string,
	target: LinuxPackTarget,
): void {
	const bytes = readFileSync(source);
	const { sections } = sectionTable(bytes, source, target, sharedObject);
	for (const { name, offset, size } of sections)
		if (name.startsWith(".debug")) bytes.fill(0, offset, offset + size);
	writeFileSync(destination, bytes);
}

/**
 * Removes an object's embedded bitcode sections in place and keeps its size, so an
 * archive holding it stays valid, index included. Its later section headers move
 * down, every index that names one of them follows, and the removed bytes become
 * zeros. LLVM marks these sections SHF_EXCLUDE. ARM64 also emits local mapping
 * symbols for their bytes, which go away with the sections.
 */
function removeEmbeddedBitcode(
	bytes: Buffer,
	name: string,
	target: LinuxPackTarget,
): boolean {
	const { at, names, sections } = sectionTable(bytes, name, target);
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
	const discardedSymbols = new Map<number, Set<number>>();
	for (const [table, section] of sections.entries()) {
		const contents = bytes.subarray(section.offset, section.offset + section.size);
		if (section.type === SectionType.symtabShndx)
			throw new Error(`${name}: extended symbol section indices are unsupported`);
		if (section.type === SectionType.group)
			for (let word = 4; word < contents.length; word += 4)
				contents.writeUInt32LE(moved(contents.readUInt32LE(word)), word);
		if (section.type === SectionType.symtab) {
			const discarded = new Set<number>();
			const strings = sections[section.link]!;
			for (let symbol = 0; symbol < contents.length; symbol += symbolSize) {
				const index = contents.readUInt16LE(symbol + 6);
				if (removed.has(index) && target === "aarch64-unknown-linux-gnu") {
					const start = strings.offset + contents.readUInt32LE(symbol);
					const end = bytes.indexOf(0, start);
					const mapping = bytes.toString("latin1", start, end);
					if (contents[symbol + 4] === 0 && /^\$d(?:\..*)?$/.test(mapping)) {
						discarded.add(symbol / symbolSize);
						contents.fill(0, symbol, symbol + symbolSize);
						continue;
					}
				}
				if (index !== 0 && index < reservedIndices)
					contents.writeUInt16LE(moved(index), symbol + 6);
			}
			if (discarded.size > 0) discardedSymbols.set(table, discarded);
		}
	}
	for (const section of sections) {
		const discarded = discardedSymbols.get(section.link);
		if (discarded === undefined) continue;
		if (section.type === SectionType.group && discarded.has(section.info))
			throw new Error(`${name}: an ELF group names a discarded mapping symbol`);
		if (section.type !== SectionType.rel && section.type !== SectionType.rela) continue;
		const entrySize = section.type === SectionType.rel ? relSize : relaSize;
		const end = section.offset + section.size;
		for (let entry = section.offset; entry < end; entry += entrySize) {
			const symbol = bytes.readUInt32LE(entry + 12);
			if (discarded.has(symbol))
				throw new Error(`${name}: an ELF relocation names a discarded mapping symbol`);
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
export function copyWithoutEmbeddedBitcode(
	source: string,
	destination: string,
	target: LinuxPackTarget,
): number {
	const bytes = readFileSync(source);
	const members = archiveMembers(bytes, source);
	if (members === undefined) throw new Error(`${source}: not an archive`);
	// Members are views into the archive's bytes, so removing in place rewrites it.
	const changed = members.filter(({ name, bytes: member }) =>
		removeEmbeddedBitcode(member, `${source}(${name})`, target),
	).length;
	writeFileSync(destination, bytes);
	return changed;
}

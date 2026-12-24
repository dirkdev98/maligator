import { readFileSync } from "node:fs";
import { archiveMembers } from "./archive.ts";

const arm64CpuType = 0x0100000c;
const machObject = 1;
const segment64 = 0x19;
const symbolTable = 0x2;
const dynamicSymbolTable = 0xb;
const symbolTypeMask = 0xee;
const definedInSection = 0xe;
const externalSymbol = 0x01;
const debuggingSymbol = 0xe0;
const symbolKind = 0x0e;
const segmentHeaderSize = 72;
const sectionHeaderSize = 80;
const relocationSize = 8;
const symbolSize = 16;
const llvmSegment = "__LLVM";
// Clang's counts of the calls between functions, by which the linker orders them.
const callGraphSection = "__cg_profile";
const profileSection = "__llvm_prf";
// Its symbol-number field holds an addend, not a symbol or section.
const arm64RelocationAddend = 10;

interface Section {
	readonly segment: string;
	readonly name: string;
}

export function isBitcodeSection({ segment, name }: Section): boolean {
	return segment === llvmSegment && name !== callGraphSection;
}

/** An arm64 object's sections, after checking its header and commands. */
function objectSections(bytes: Buffer, name: string): Array<Section> {
	if (
		bytes.length < 32 ||
		bytes.readUInt32LE(0) !== 0xfeedfacf ||
		bytes.readUInt32LE(4) !== arm64CpuType ||
		(bytes.readUInt32LE(8) & 0x00ffffff) !== 0 ||
		bytes.readUInt32LE(12) !== machObject
	)
		throw new Error(`${name}: expected an arm64 Mach-O object (bitcode is unsupported)`);
	const sections: Array<Section> = [];
	const commandsEnd = 32 + bytes.readUInt32LE(20);
	let offset = 32;
	for (let i = 0; i < bytes.readUInt32LE(16); i++) {
		if (commandsEnd > bytes.length || offset + 8 > commandsEnd)
			throw new Error(`${name}: truncated Mach-O commands`);
		const size = bytes.readUInt32LE(offset + 4);
		if (size < 8 || offset + size > commandsEnd)
			throw new Error(`${name}: invalid Mach-O command size`);
		if (bytes.readUInt32LE(offset) === segment64) {
			if (size < 72) throw new Error(`${name}: truncated Mach-O segment`);
			const count = bytes.readUInt32LE(offset + 64);
			if (72 + count * 80 > size) throw new Error(`${name}: truncated Mach-O sections`);
			const text = (at: number) =>
				bytes.toString("ascii", at, at + 16).replace(/\0+$/, "");
			for (let section = 0; section < count; section++) {
				const nameOffset = offset + 72 + section * 80;
				sections.push({ segment: text(nameOffset + 16), name: text(nameOffset) });
			}
		}
		offset += size;
	}
	if (offset !== commandsEnd) throw new Error(`${name}: invalid Mach-O command table`);
	return sections;
}

/**
 * The linkable members of an archive in order, each with its sections, or the file
 * itself when it is one object.
 */
export function archiveMemberSections(
	file: string,
): Array<{ readonly name: string; readonly sections: ReadonlyArray<Section> }> {
	const bytes = readFileSync(file);
	const members = archiveMembers(bytes, file);
	if (members === undefined)
		return [{ name: file, sections: objectSections(bytes, file) }];
	if (members.length === 0) throw new Error(`${file}: archive contains no arm64 objects`);
	return members.map(({ name, bytes: member }) => ({
		name,
		sections: objectSections(member, `${file}(${name})`),
	}));
}

/**
 * The external names an object or archive defines and those it leaves to other link
 * inputs, weak references included. Names one member takes from another are in both.
 */
export function externalSymbols(file: string): {
	readonly defined: ReadonlySet<string>;
	readonly referenced: ReadonlySet<string>;
} {
	const bytes = readFileSync(file);
	const members = archiveMembers(bytes, file) ?? [{ name: file, bytes }];
	const defined = new Set<string>();
	const referenced = new Set<string>();
	for (const { bytes: object } of members) {
		for (let index = 0, offset = 32; index < object.readUInt32LE(16); index++) {
			if (object.readUInt32LE(offset) === symbolTable) {
				const symbols = object.readUInt32LE(offset + 8);
				const strings = object.readUInt32LE(offset + 16);
				for (let entry = 0; entry < object.readUInt32LE(offset + 12); entry++) {
					const at = symbols + entry * symbolSize;
					const type = object.readUInt8(at + 4);
					// A debugging symbol reuses the external bit for something else.
					if ((type & externalSymbol) === 0 || (type & debuggingSymbol) !== 0) continue;
					const name = strings + object.readUInt32LE(at);
					const text = object.toString("latin1", name, object.indexOf(0, name));
					// A common symbol is undefined with a size, and the link defines it.
					const common = object.readBigUInt64LE(at + 8) !== 0n;
					((type & symbolKind) === 0 && !common ? referenced : defined).add(text);
				}
			}
			offset += object.readUInt32LE(offset + 4);
		}
	}
	return { defined, referenced };
}

/**
 * Verifies all linkable members, including the ones the smoke link may dead-strip.
 * Only a pack that records a profile may hold instrumented code.
 */
export function verifyMachObjects(file: string, instrumented = false): number {
	const objects = archiveMemberSections(file);
	const reject = (unsupported: (section: Section) => boolean, what: string) => {
		const object = objects.find(({ sections }) => sections.some(unsupported));
		if (object !== undefined)
			throw new Error(
				`${object.name === file ? file : `${file}(${object.name})`}: ${what} is unsupported`,
			);
	};
	reject(isBitcodeSection, "embedded LLVM bitcode");
	if (!instrumented)
		reject(({ name }) => name.startsWith(profileSection), "profile instrumentation");
	return objects.length;
}

/**
 * The object without its `__LLVM` sections and the local labels LLVM places in them,
 * or undefined when it has none. Rust's prebuilt compiler-builtins objects carry
 * them, and only some versions of `strip` drop them. The section headers and symbols
 * after the removed ones move down, every relocation and symbol that numbers one of
 * them follows, and the removed contents become zeros. Anything else that refers to
 * the removed sections or labels is rejected.
 */
export function withoutEmbeddedBitcode(object: Buffer, name: string): Buffer | undefined {
	if (!objectSections(object, name).some(isBitcodeSection)) return undefined;
	const bytes = Buffer.from(object);
	const commandsEnd = 32 + bytes.readUInt32LE(20);
	const commands = new Map<number, number>();
	for (let index = 0, offset = 32; index < bytes.readUInt32LE(16); index++) {
		const command = bytes.readUInt32LE(offset);
		// An object keeps every section in one unnamed segment.
		if (commands.has(command)) throw new Error(`${name}: repeated Mach-O load command`);
		commands.set(command, offset);
		offset += bytes.readUInt32LE(offset + 4);
	}
	const within = (offset: number, size: number) => {
		if (offset + size > bytes.length) throw new Error(`${name}: truncated Mach-O object`);
	};
	const unsupported = (what: string) =>
		new Error(`${name}: cannot remove embedded bitcode from an object with ${what}`);

	const segment = commands.get(segment64);
	if (segment === undefined) throw new Error(`${name}: object has no segment`);
	const sectionCount = bytes.readUInt32LE(segment + 64);
	const header = (index: number) =>
		segment + segmentHeaderSize + index * sectionHeaderSize;
	// Symbols and relocations number sections from one.
	const removedSections = new Set<number>();
	for (let index = 0; index < sectionCount; index++) {
		const segmentName = bytes.toString("ascii", header(index) + 16, header(index) + 32);
		if (segmentName.replace(/\0+$/, "") === llvmSegment)
			removedSections.add(index + 1);
	}
	const movedSection = (section: number) => {
		if (removedSections.has(section))
			throw unsupported("a relocation or symbol in its bitcode");
		let below = 0;
		for (const gone of removedSections) if (gone < section) below++;
		return section - below;
	};

	const symbols = commands.get(symbolTable);
	const symbolOffset = symbols === undefined ? 0 : bytes.readUInt32LE(symbols + 8);
	const symbolCount = symbols === undefined ? 0 : bytes.readUInt32LE(symbols + 12);
	within(symbolOffset, symbolCount * symbolSize);
	const symbol = (index: number) => symbolOffset + index * symbolSize;
	const removedSymbols: Array<number> = [];
	for (let index = 0; index < symbolCount; index++) {
		const type = bytes.readUInt8(symbol(index) + 4);
		if (!removedSections.has(bytes.readUInt8(symbol(index) + 5))) continue;
		if ((type & symbolTypeMask) !== definedInSection || (type & externalSymbol) !== 0)
			throw unsupported("a debugging or external symbol in its bitcode");
		removedSymbols.push(index);
	}
	const movedSymbol = (index: number) => {
		let below = 0;
		for (const gone of removedSymbols) {
			if (gone === index) throw unsupported("a relocation against a bitcode label");
			if (gone < index) below++;
		}
		return index - below;
	};

	const dynamicSymbols = commands.get(dynamicSymbolTable);
	if (dynamicSymbols !== undefined) {
		// Only the local, defined and undefined symbol ranges apply to an object.
		for (const field of [32, 36, 44, 52, 60, 68, 76])
			if (bytes.readUInt32LE(dynamicSymbols + field) !== 0)
				throw unsupported("indirect symbols or dynamic relocations");
		const firstLocal = bytes.readUInt32LE(dynamicSymbols + 8);
		const locals = bytes.readUInt32LE(dynamicSymbols + 12);
		if (
			removedSymbols.some((index) => index < firstLocal || index >= firstLocal + locals)
		)
			throw unsupported("bitcode labels outside its local symbols");
		bytes.writeUInt32LE(locals - removedSymbols.length, dynamicSymbols + 12);
		for (const field of [16, 24]) {
			const first = bytes.readUInt32LE(dynamicSymbols + field);
			if (first >= firstLocal + locals)
				bytes.writeUInt32LE(first - removedSymbols.length, dynamicSymbols + field);
		}
	}

	for (let index = 0; index < sectionCount; index++) {
		const relocations = bytes.readUInt32LE(header(index) + 56);
		const relocationCount = bytes.readUInt32LE(header(index) + 60);
		within(relocations, relocationCount * relocationSize);
		if (removedSections.has(index + 1)) {
			if (relocationCount !== 0) throw unsupported("relocations in its bitcode");
			continue;
		}
		for (let entry = 0; entry < relocationCount; entry++) {
			const word = relocations + entry * relocationSize + 4;
			const info = bytes.readUInt32LE(word);
			if (info >>> 28 === arm64RelocationAddend) continue;
			const target = info & 0x00ffffff;
			const moved = (info >>> 27) & 1 ? movedSymbol(target) : movedSection(target);
			bytes.writeUInt32LE(((info & 0xff000000) | moved) >>> 0, word);
		}
	}

	const kept = Buffer.concat(
		Array.from({ length: symbolCount }, (_, index) => index).flatMap((index) => {
			if (removedSymbols.includes(index)) return [];
			const entry = Buffer.from(
				bytes.subarray(symbol(index), symbol(index) + symbolSize),
			);
			const section = entry.readUInt8(5);
			if (section !== 0) entry.writeUInt8(movedSection(section), 5);
			return [entry];
		}),
	);
	kept.copy(bytes, symbolOffset);
	const keptEnd = symbolOffset + kept.length;
	let end = bytes.length;
	if (symbols !== undefined) {
		bytes.writeUInt32LE(kept.length / symbolSize, symbols + 12);
		const strings = bytes.readUInt32LE(symbols + 16);
		const stringSize = bytes.readUInt32LE(symbols + 20);
		within(strings, stringSize);
		// `strip` requires the string table to follow the symbols at the end of the file.
		if (strings === symbol(symbolCount)) {
			bytes.copy(bytes, keptEnd, strings, strings + stringSize);
			bytes.writeUInt32LE(keptEnd, symbols + 16);
			if (strings + stringSize === bytes.length) end = keptEnd + stringSize;
			else bytes.fill(0, keptEnd + stringSize, strings + stringSize);
		} else bytes.fill(0, keptEnd, symbol(symbolCount));
	}

	for (const section of removedSections) {
		const offset = bytes.readUInt32LE(header(section - 1) + 48);
		const size = Number(bytes.readBigUInt64LE(header(section - 1) + 40));
		within(offset, size);
		bytes.fill(0, offset, offset + size);
	}
	// Section contents keep their file offsets, so only the load commands after the
	// segment's section headers move down.
	const headers = Buffer.concat(
		Array.from({ length: sectionCount }, (_, index) => index).flatMap((index) =>
			removedSections.has(index + 1)
				? []
				: [Buffer.from(bytes.subarray(header(index), header(index) + sectionHeaderSize))],
		),
	);
	const segmentEnd = segment + bytes.readUInt32LE(segment + 4);
	const shrink = removedSections.size * sectionHeaderSize;
	headers.copy(bytes, header(0));
	bytes.copy(bytes, header(0) + headers.length, segmentEnd, commandsEnd);
	bytes.fill(0, commandsEnd - shrink, commandsEnd);
	bytes.writeUInt32LE(sectionCount - removedSections.size, segment + 64);
	bytes.writeUInt32LE(segmentEnd - segment - shrink, segment + 4);
	bytes.writeUInt32LE(commandsEnd - 32 - shrink, 20);
	return bytes.subarray(0, end);
}

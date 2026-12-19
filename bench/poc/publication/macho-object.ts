/**
 * A minimal arm64 MH_OBJECT writer: sections with relocations, a symbol table and
 * the build version Apple ld needs. It covers what the publication image emits and
 * nothing else (no zerofill, no compact unwind, no debug info).
 */

export const RELOC = {
	unsigned: 0,
	subtractor: 1,
	branch26: 2,
	page21: 3,
	pageoff12: 4,
} as const;

export const SECTION_FLAGS = {
	regular: 0,
	pureInstructions: 0x80000400,
	noDeadStrip: 0x10000000,
} as const;

export interface ObjectRelocation {
	/** Offset of the fixed-up field within its section. */
	readonly offset: number;
	readonly symbol: string;
	readonly type: number;
	readonly pcrel: boolean;
	readonly length: 2 | 3;
}

export interface ObjectSection {
	readonly segment: string;
	readonly name: string;
	readonly alignLog2: number;
	readonly flags: number;
	readonly data: Uint8Array;
	readonly relocations?: ReadonlyArray<ObjectRelocation>;
}

export interface ObjectSymbol {
	readonly name: string;
	/** Zero-based index into the section list; absent for an undefined import. */
	readonly section?: number;
	readonly offset?: number;
	readonly external: boolean;
}

export interface ObjectOptions {
	readonly sections: ReadonlyArray<ObjectSection>;
	readonly symbols: ReadonlyArray<ObjectSymbol>;
	/** Lets ld split sections into atoms at symbol boundaries. */
	readonly subsectionsViaSymbols: boolean;
	readonly minimumOs: readonly [number, number];
}

const align = (value: number, to: number) => Math.ceil(value / to) * to;

function fixedName(target: Buffer, at: number, name: string) {
	if (name.length > 16) throw new Error(`section name '${name}' exceeds 16 bytes`);
	target.write(name, at, "latin1");
}

export function writeObject(options: ObjectOptions): Buffer {
	const sections = options.sections;
	// LC_DYSYMTAB requires locals, then external definitions, then imports.
	const locals = options.symbols.filter((s) => s.section !== undefined && !s.external);
	const defined = options.symbols.filter((s) => s.section !== undefined && s.external);
	const imports = options.symbols.filter((s) => s.section === undefined);
	const ordered = [...locals, ...defined, ...imports];
	const symbolIndex = new Map<string, number>();
	for (const [index, symbol] of ordered.entries()) {
		if (symbolIndex.has(symbol.name)) throw new Error(`duplicate symbol ${symbol.name}`);
		symbolIndex.set(symbol.name, index);
	}

	const segmentCommand = 72 + 80 * sections.length;
	const commandsSize = segmentCommand + 24 + 24 + 80;
	const headerSize = 32 + commandsSize;

	// Section addresses and file offsets coincide relative to the first section.
	const addresses: Array<number> = [];
	let address = 0;
	for (const section of sections) {
		address = align(address, 2 ** section.alignLog2);
		addresses.push(address);
		address += section.data.length;
	}
	const sectionsStart = headerSize;
	const sectionsBytes = address;
	let relocationCursor = align(sectionsStart + sectionsBytes, 8);
	const relocationOffsets = sections.map((section) => {
		const at = relocationCursor;
		relocationCursor += 8 * (section.relocations?.length ?? 0);
		return at;
	});
	const symbolOffset = relocationCursor;
	const names = Buffer.from(`\0${ordered.map((s) => `${s.name}\0`).join("")}`, "latin1");
	const stringOffset = symbolOffset + 16 * ordered.length;
	const total = align(stringOffset + names.length, 8);
	const out = Buffer.alloc(total);

	out.writeUInt32LE(0xfeedfacf, 0);
	out.writeUInt32LE(0x0100000c, 4);
	out.writeUInt32LE(0, 8);
	out.writeUInt32LE(1, 12); // MH_OBJECT
	out.writeUInt32LE(4, 16);
	out.writeUInt32LE(commandsSize, 20);
	out.writeUInt32LE(options.subsectionsViaSymbols ? 0x2000 : 0, 24);

	let at = 32;
	out.writeUInt32LE(0x19, at);
	out.writeUInt32LE(segmentCommand, at + 4);
	out.writeBigUInt64LE(0n, at + 24);
	out.writeBigUInt64LE(BigInt(sectionsBytes), at + 32);
	out.writeBigUInt64LE(BigInt(sectionsStart), at + 40);
	out.writeBigUInt64LE(BigInt(sectionsBytes), at + 48);
	out.writeUInt32LE(7, at + 56);
	out.writeUInt32LE(7, at + 60);
	out.writeUInt32LE(sections.length, at + 64);
	at += 72;
	for (const [index, section] of sections.entries()) {
		fixedName(out, at, section.name);
		fixedName(out, at + 16, section.segment);
		out.writeBigUInt64LE(BigInt(addresses[index]!), at + 32);
		out.writeBigUInt64LE(BigInt(section.data.length), at + 40);
		out.writeUInt32LE(sectionsStart + addresses[index]!, at + 48);
		out.writeUInt32LE(section.alignLog2, at + 52);
		const count = section.relocations?.length ?? 0;
		out.writeUInt32LE(count === 0 ? 0 : relocationOffsets[index]!, at + 56);
		out.writeUInt32LE(count, at + 60);
		out.writeUInt32LE(section.flags >>> 0, at + 64);
		at += 80;
	}
	out.writeUInt32LE(0x32, at); // LC_BUILD_VERSION
	out.writeUInt32LE(24, at + 4);
	out.writeUInt32LE(1, at + 8); // PLATFORM_MACOS
	out.writeUInt32LE((options.minimumOs[0] << 16) | (options.minimumOs[1] << 8), at + 12);
	at += 24;
	out.writeUInt32LE(2, at); // LC_SYMTAB
	out.writeUInt32LE(24, at + 4);
	out.writeUInt32LE(symbolOffset, at + 8);
	out.writeUInt32LE(ordered.length, at + 12);
	out.writeUInt32LE(stringOffset, at + 16);
	out.writeUInt32LE(names.length, at + 20);
	at += 24;
	out.writeUInt32LE(0xb, at); // LC_DYSYMTAB
	out.writeUInt32LE(80, at + 4);
	out.writeUInt32LE(0, at + 8);
	out.writeUInt32LE(locals.length, at + 12);
	out.writeUInt32LE(locals.length, at + 16);
	out.writeUInt32LE(defined.length, at + 20);
	out.writeUInt32LE(locals.length + defined.length, at + 24);
	out.writeUInt32LE(imports.length, at + 28);

	for (const [index, section] of sections.entries()) {
		out.set(section.data, sectionsStart + addresses[index]!);
		let r = relocationOffsets[index]!;
		for (const relocation of section.relocations ?? []) {
			const symbol = symbolIndex.get(relocation.symbol);
			if (symbol === undefined)
				throw new Error(`relocation to unknown ${relocation.symbol}`);
			out.writeInt32LE(relocation.offset, r);
			out.writeUInt32LE(
				(symbol |
					((relocation.pcrel ? 1 : 0) << 24) |
					((relocation.length === 3 ? 3 : 2) << 25) |
					(1 << 27) |
					(relocation.type << 28)) >>>
					0,
				r + 4,
			);
			r += 8;
		}
	}

	let nameOffset = 1;
	for (const [index, symbol] of ordered.entries()) {
		const entry = symbolOffset + 16 * index;
		out.writeUInt32LE(nameOffset, entry);
		nameOffset += Buffer.byteLength(symbol.name, "latin1") + 1;
		if (symbol.section === undefined) {
			out[entry + 4] = 0x01; // N_UNDF | N_EXT
			continue;
		}
		out[entry + 4] = symbol.external ? 0x0f : 0x0e; // N_SECT (| N_EXT)
		out[entry + 5] = symbol.section + 1;
		out.writeBigUInt64LE(
			BigInt(addresses[symbol.section]! + (symbol.offset ?? 0)),
			entry + 8,
		);
	}
	out.set(names, stringOffset);
	return out;
}

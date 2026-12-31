import {
	DEFINITION_SECTION,
	DefinitionField,
	DefinitionFlag,
	ELF_DEFINITION_SECTION,
	KEY_SIZE,
	SITE_SIZE,
} from "../compiler/abi.ts";
import { elfSymbol, ElfTables, readElf, SectionType } from "../compiler/elf.ts";
import { ENTRY_SYMBOL } from "../compiler/graph.ts";
import { readMachO } from "../compiler/macho.ts";
import { encodeSegment } from "../store/store.ts";

/**
 * A component is a program whose native code another program links, which is how a
 * runtime pack carries the compiler that `eval` runs. Both hold modules, so nothing
 * keeps their names apart: the same module id gives the same symbols, each has one
 * launcher, and the linker would gather the definition rows of both in one section,
 * which the pack numbers when the process starts. A component therefore has names of its
 * own for all three. They are as long as the names they replace, so an object keeps its
 * layout, and only its string table and section headers change.
 */
const COMPONENT_NAMES: ReadonlyArray<readonly [name: string, own: string]> = [
	[elfSymbol(ENTRY_SYMBOL), "mal_evl_main"],
	["mal$", "mev$"],
	[ELF_DEFINITION_SECTION, "mal_evl_defs"],
];

/** What a program that links a component must know of it; a build reports it in its trace. */
export interface ComponentSummary {
	/** Its definition rows, one for each family. */
	readonly functions: number;
	/** The bytes that their state blocks and module cells take in an isolate. */
	readonly stateBytes: number;
	/** The runtime installers its code needs, in table order. */
	readonly installers: ReadonlyArray<string>;
	/** The layouts that its code looks for, which the program numbers with its own. */
	readonly layouts: ReadonlyArray<string>;
}

const MACHO_MAGIC = 0xfeedfacf;
const LC_SEGMENT_64 = 0x19;
const LC_SYMTAB = 0x2;
const SECTION_NAME_LENGTH = 16;

/** The bytes that the row in a family's object asks for in an isolate, as `definitionRow` counts. */
export function stateBytesOf(object: Uint8Array): number {
	const view = new DataView(object.buffer, object.byteOffset, object.byteLength);
	const row =
		view.getUint32(0, true) === MACHO_MAGIC
			? readMachO(object).sections.find(({ name }) => name === DEFINITION_SECTION)
			: readElf(object).sections.find(({ name }) => name === ELF_DEFINITION_SECTION);
	if (row === undefined) throw new Error("a component's object has no definition row");
	const field = (offset: number) => view.getInt32(row.offset + offset, true);
	const flags = field(DefinitionField.flags);
	// The count is of something else in these.
	const cells =
		flags &
		(DefinitionFlag.moduleGraph | DefinitionFlag.constructor | DefinitionFlag.commonJS)
			? 0
			: flags >>> DefinitionFlag.countShift;
	return (
		cells * KEY_SIZE +
		field(DefinitionField.siteCount) * SITE_SIZE +
		field(DefinitionField.keyCount) * KEY_SIZE
	);
}

/** The archive of a component, from the family objects of its modules in link order. */
export function componentArchive(objects: ReadonlyArray<Uint8Array>): Uint8Array {
	return encodeSegment(objects.map(renamed)).bytes;
}

function renamed(object: Uint8Array): Uint8Array {
	// A Buffer's own `slice` would share the memory of the archive it was read from.
	const bytes = new Uint8Array(object);
	const view = new DataView(bytes.buffer);
	const tables =
		view.getUint32(0, true) === MACHO_MAGIC
			? machoNames(view)
			: new ElfTables(bytes).sections.filter(({ type }) => type === SectionType.strtab);
	let count = 0;
	for (const { offset, size } of tables) count += renameStrings(bytes, offset, size);
	// The launcher's object, a family's and its row each name at least their own symbol.
	if (count === 0) throw new Error("a component's object defines no family");
	return bytes;
}

/** Where a Mach-O object has names: its string table, and the name field of each section. */
function* machoNames(
	view: DataView,
): Generator<{ readonly offset: number; readonly size: number }> {
	const commands = view.getUint32(16, true);
	for (let index = 0, at = 32; index < commands; index++) {
		const command = view.getUint32(at, true);
		if (command === LC_SYMTAB)
			yield {
				offset: view.getUint32(at + 16, true),
				size: view.getUint32(at + 20, true),
			};
		else if (command === LC_SEGMENT_64)
			for (let section = 0; section < view.getUint32(at + 64, true); section++)
				yield { offset: at + 72 + section * 80, size: SECTION_NAME_LENGTH };
		at += view.getUint32(at + 4, true);
	}
}

const encoder = new TextEncoder();
const names = COMPONENT_NAMES.map(([name, own]) => {
	const replacement = encoder.encode(own);
	if (replacement.length !== name.length)
		throw new Error(`${own} is not as long as ${name}`);
	return { name: encoder.encode(name), replacement };
});

/**
 * Renames what the NUL-separated strings of a table begin with, after the characters that
 * a format puts before a name, and returns how many it renamed.
 */
function renameStrings(bytes: Uint8Array, offset: number, size: number): number {
	const end = offset + size;
	let count = 0;
	for (let start = offset; start < end;) {
		let stop = bytes.indexOf(0, start);
		if (stop < 0 || stop > end) stop = end;
		const at = start + formatPrefix(bytes, start, stop);
		const found = names.find(
			({ name }) =>
				at + name.length <= stop &&
				name.every((byte, index) => bytes[at + index] === byte),
		);
		if (found !== undefined) {
			bytes.set(found.replacement, at);
			count++;
		}
		start = stop + 1;
	}
	return count;
}

const RELOCATIONS = encoder.encode(".rela");
const UNDERSCORE = 0x5f;

/** Mach-O puts one underscore before a symbol and two before a section; ELF names the relocations of a section after it. */
function formatPrefix(bytes: Uint8Array, start: number, stop: number): number {
	if (
		start + RELOCATIONS.length < stop &&
		RELOCATIONS.every((byte, index) => bytes[start + index] === byte)
	)
		return RELOCATIONS.length;
	let at = start;
	while (at < stop && bytes[at] === UNDERSCORE) at++;
	return at - start;
}

import { DefinitionField, ELF_DEFINITION_SECTION, SITE_SYMBOL } from "../abi.ts";
import { ARM64_DIRECT_ENTRY } from "../direct-entry.ts";
import {
	Arm64RelocationType,
	ELF_PATH_SECTION,
	ELF_PATH_SYMBOL,
	EM_AARCH64,
	SectionFlag,
	SectionType,
	SymbolBinding,
	elfSymbol,
	readElf,
	writeElfObject,
} from "../elf.ts";
import { isLayoutSymbol } from "../layout-symbols.ts";
import { HELPER_SYMBOLS } from "../runtime-symbols.ts";
import type { FamilySymbols, MachineFunction } from "../target.ts";
import { VerificationError } from "../verify-ssa.ts";
import { rowPointers, verifyArm64Text, verifyDefinitionRow } from "../verify.ts";
import { isAddImm, isAdrp, isBl, isLoadSigned32, isSubImm32 } from "./assembler.ts";
import type { Relocation } from "./assembler.ts";

const ELF_HELPERS = new Set([...HELPER_SYMBOLS].map(elfSymbol));
const SITES = elfSymbol(SITE_SYMBOL);

export function writeArm64FamilyObject(
	machine: MachineFunction<Relocation>,
	row: Uint8Array,
	{ symbol, definition, file, rows }: FamilySymbols,
) {
	const sites = machine.sites.length > 0;
	const [entry, ...pointers] = rowPointers(row.length, symbol, rows);
	const written = writeElfObject({
		machine: EM_AARCH64,
		text: {
			bytes: machine.code,
			relocations: machine.relocations.map(({ offset, symbol, kind, addend }) => ({
				offset,
				symbol: elfSymbol(symbol),
				kind,
				addend: addend ?? 0,
			})),
		},
		data: {
			name: ELF_DEFINITION_SECTION,
			bytes: row,
			relocations: [
				{ ...entry!, kind: "pointer64", addend: 0 },
				{
					offset: DefinitionField.file,
					symbol: ELF_PATH_SYMBOL,
					kind: "prel32",
					addend: 0,
				},
				...pointers.map((pointer) => ({
					...pointer,
					kind: "pointer64" as const,
					addend: 0,
				})),
			],
		},
		strings: { bytes: file, relocations: [] },
		...(sites ? { sites: { bytes: machine.sites, relocations: [] } } : {}),
		symbols: [
			{ name: "$x", section: "text", offset: 0, size: 0, local: true },
			{
				name: "$d",
				section: "text",
				offset: machine.codeSize,
				size: 0,
				local: true,
			},
			{ name: symbol, section: "text", offset: 0, size: machine.codeSize },
			{ name: definition, section: "data", offset: 0, size: row.length },
			{
				name: ELF_PATH_SYMBOL,
				section: "strings",
				offset: 0,
				size: file.length,
				local: true,
			},
			...(sites
				? [
						{
							name: SITES,
							section: "sites" as const,
							offset: 0,
							size: machine.sites.length,
							local: true,
						},
					]
				: []),
		],
	});
	return written;
}

export function verifyArm64ElfObject(
	bytes: Uint8Array,
	machine: MachineFunction,
	{ symbol, definition, references, referencedRows, rows: targets }: FamilySymbols,
): void {
	const fail = (message: string): never => {
		throw new VerificationError(symbol, message);
	};
	const file = readElf(bytes);
	if (file.type !== 1 || file.machine !== EM_AARCH64)
		fail("not an AArch64 relocatable object");
	const text = file.sections[1];
	const row = file.sections.find((section) => section.name === ELF_DEFINITION_SECTION);
	if (text?.name !== ".text" || text.type !== SectionType.progbits)
		return fail("first section is not .text");
	if (row === undefined || row.size < DefinitionField.column + 4)
		return fail("missing or truncated definition section");
	const sites = file.sections.find((section) => section.name === ".data");
	if (
		(sites?.size ?? 0) !== machine.sites.length ||
		(sites !== undefined && file.relocations(sites.index).length > 0)
	)
		fail("invalid site section");

	const path = file.sections.find((section) => section.name === ELF_PATH_SECTION);
	if (
		path === undefined ||
		path.flags !== (SectionFlag.alloc | SectionFlag.merge | SectionFlag.strings) ||
		file.relocations(path.index).length > 0 ||
		file.content(path).indexOf(0) !== path.size - 1 ||
		path.size === 0
	)
		return fail("invalid source path section");

	const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const field = (offset: number) => data.getInt32(row.offset + offset, true);
	verifyDefinitionRow(field, row.size, fail);
	const codeSize = field(DefinitionField.positions);
	verifyArm64Text(
		data,
		text.offset,
		text.size,
		codeSize,
		field(DefinitionField.positionCount),
		machine.frameSize,
		fail,
		machine.entryAdapter,
	);

	for (const expected of [
		{ name: symbol, section: text.index, binding: SymbolBinding.global, size: codeSize },
		{
			name: definition,
			section: row.index,
			binding: SymbolBinding.global,
			size: row.size,
		},
		{
			name: ELF_PATH_SYMBOL,
			section: path.index,
			binding: SymbolBinding.local,
			size: path.size,
		},
		...(sites === undefined
			? []
			: [
					{
						name: SITES,
						section: sites.index,
						binding: SymbolBinding.local,
						size: sites.size,
					},
				]),
	]) {
		const actual = file.symbols.find((entry) => entry.name === expected.name);
		if (
			actual?.section !== expected.section ||
			actual.binding !== expected.binding ||
			actual.size !== expected.size ||
			actual.value !== 0
		)
			fail(`${expected.name} does not name its section's content`);
	}
	for (const entry of file.symbols.slice(1)) {
		if (
			entry.section === 0 &&
			!ELF_HELPERS.has(entry.name) &&
			!references.has(entry.name) &&
			!isLayoutSymbol(entry.name)
		)
			fail(`unresolvable reference to ${entry.name}`);
	}
	const [entry, pathPointer, ...others] = file.relocations(row.index);
	if (
		pathPointer?.offset !== DefinitionField.file ||
		pathPointer.type !== Arm64RelocationType.prel32 ||
		pathPointer.symbol.name !== ELF_PATH_SYMBOL ||
		pathPointer.addend !== 0
	)
		fail("definition row does not name its file");
	const rows = [entry, ...others];
	const pointers = rowPointers(row.size, symbol, targets);
	if (
		rows.length !== pointers.length ||
		pointers.some(
			(pointer, index) =>
				rows[index]?.offset !== pointer.offset ||
				rows[index].symbol.name !== pointer.symbol ||
				rows[index].type !== Arm64RelocationType.pointer64 ||
				rows[index].addend !== 0,
		)
	)
		fail("definition row does not point at the family and the rows it names");

	const relocations = file.relocations(text.index);
	const byOffset = new Map(relocations.map((entry) => [entry.offset, entry]));
	/** A direct entry of another family, or where a row says its state is. */
	const isAddend = ({ type, symbol, addend }: (typeof relocations)[number]) =>
		type === Arm64RelocationType.branch26
			? addend === ARM64_DIRECT_ENTRY && !ELF_HELPERS.has(symbol.name)
			: symbol.name === definition
				? addend === DefinitionField.state || addend === DefinitionField.cells
				: addend === DefinitionField.cells && referencedRows.has(symbol.name);
	for (const entry of relocations) {
		const { offset, type, symbol } = entry;
		if (
			offset % 4 !== 0 ||
			offset < 0 ||
			offset >= codeSize ||
			(entry.addend !== 0 && !isAddend(entry))
		)
			fail(`invalid code relocation at ${offset}`);
		const word = data.getUint32(text.offset + offset, true);
		switch (type) {
			case Arm64RelocationType.branch26:
				if (
					!isBl(word) ||
					referencedRows.has(symbol.name) ||
					[SITES, ELF_PATH_SYMBOL, definition].includes(symbol.name)
				)
					fail(`invalid CALL26 at ${offset}`);
				break;
			case Arm64RelocationType.page21:
				checkAddressPair(
					offset,
					"page21",
					isAdrp(word),
					offset + 4,
					entry.addend === 0 ? "pageoff12" : "loadoff12",
				);
				break;
			case Arm64RelocationType.loadoff12:
				if (entry.addend === 0) fail(`load at ${offset} reads no state`);
				checkAddressPair(offset, "loadoff12", isLoadSigned32(word), offset - 4, "page21");
				break;
			case Arm64RelocationType.pageoff12:
				if (isLayoutSymbol(symbol.name)) {
					if (!isSubImm32(word)) fail(`ADD_ABS_LO12 at ${offset} is not a SUB`);
					break;
				}
				checkAddressPair(offset, "pageoff12", isAddImm(word), offset - 4, "page21");
				break;
			default:
				fail(`relocation type ${type} in code`);
		}

		function checkAddressPair(
			at: number,
			kind: "page21" | "pageoff12" | "loadoff12",
			validInstruction: boolean,
			otherAt: number,
			other: "page21" | "pageoff12" | "loadoff12",
		): void {
			const matching = byOffset.get(otherAt);
			if (
				!validInstruction ||
				matching?.type !== Arm64RelocationType[other] ||
				matching.symbol !== symbol ||
				matching.addend !== entry.addend
			)
				fail(`${kind} at ${at} has no matching ${other}`);
		}
	}
}

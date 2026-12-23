import {
	DefinitionField,
	ELF_DEFINITION_SECTION,
	FRAMES_SYMBOL,
	HELPER_SYMBOLS,
	SITE_SYMBOL,
} from "./abi.ts";
import { isAddImm, isAdrp, isBl } from "./arm64.ts";
import type { Relocation } from "./arm64.ts";
import type { MachineFunction } from "./codegen.ts";
import { VerificationError } from "./verify-ssa.ts";
import type { RowTargets } from "./verify.ts";
import { rowPointers, verifyArm64Text, verifyDefinitionRow } from "./verify.ts";
import {
	Arm64RelocationType,
	EM_AARCH64,
	SectionType,
	SymbolBinding,
	elfSymbol,
	readElf,
	writeElfObject,
} from "./x64/elf.ts";

const ELF_HELPERS = new Set([...HELPER_SYMBOLS, FRAMES_SYMBOL].map(elfSymbol));
const SITES = elfSymbol(SITE_SYMBOL);

interface FamilySymbols {
	readonly symbol: string;
	readonly definition: string;
	readonly references: ReadonlySet<string>;
}

export function writeArm64FamilyObject(
	machine: MachineFunction,
	row: Uint8Array,
	names: FamilySymbols,
	targets: RowTargets,
) {
	const { symbol, definition } = names;
	const sites = machine.sites.length > 0;
	const written = writeElfObject({
		machine: EM_AARCH64,
		text: {
			bytes: machine.code,
			relocations: machine.relocations.map(({ offset, symbol, kind }) => ({
				offset,
				symbol: elfSymbol(symbol),
				kind,
				addend: 0,
			})),
		},
		data: {
			name: ELF_DEFINITION_SECTION,
			bytes: row,
			relocations: rowPointers(row.length, symbol, targets).map((pointer) => ({
				...pointer,
				kind: "pointer64" as const,
				addend: 0,
			})),
		},
		...(sites ? { sites: { bytes: machine.sites, relocations: [] } } : {}),
		symbols: [
			{ name: "$x", section: "text", offset: 0, size: 0, local: true },
			...(machine.positionCount > 0
				? [
						{
							name: "$d",
							section: "text" as const,
							offset: machine.codeSize,
							size: 0,
							local: true,
						},
					]
				: []),
			{ name: symbol, section: "text", offset: 0, size: machine.codeSize },
			{ name: definition, section: "data", offset: 0, size: row.length },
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
	names: FamilySymbols,
	machine: MachineFunction,
	targets: RowTargets,
): void {
	const { symbol, definition, references } = names;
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
	);

	for (const expected of [
		{ name: symbol, section: text.index, binding: SymbolBinding.global, size: codeSize },
		{
			name: definition,
			section: row.index,
			binding: SymbolBinding.global,
			size: row.size,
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
			!references.has(entry.name)
		)
			fail(`unresolvable reference to ${entry.name}`);
	}
	const rows = file.relocations(row.index);
	const pointers = rowPointers(row.size, symbol, targets);
	if (
		rows.length !== pointers.length ||
		pointers.some(
			(pointer, index) =>
				rows[index]!.offset !== pointer.offset ||
				rows[index]!.symbol.name !== pointer.symbol ||
				rows[index]!.type !== Arm64RelocationType.pointer64 ||
				rows[index]!.addend !== 0,
		)
	)
		fail("definition row does not point at the family and the rows it names");

	const relocations = file.relocations(text.index);
	const byOffset = new Map(relocations.map((entry) => [entry.offset, entry]));
	for (const entry of relocations) {
		const { offset, type, symbol } = entry;
		if (offset % 4 !== 0 || offset < 0 || offset >= codeSize || entry.addend !== 0)
			fail(`invalid code relocation at ${offset}`);
		const word = data.getUint32(text.offset + offset, true);
		switch (type) {
			case Arm64RelocationType.branch26:
				if (
					!isBl(word) ||
					[SITES, elfSymbol(FRAMES_SYMBOL), definition].includes(symbol.name)
				)
					fail(`invalid CALL26 at ${offset}`);
				break;
			case Arm64RelocationType.page21:
				checkAddressPair(offset, "page21", isAdrp(word), offset + 4, "pageoff12");
				break;
			case Arm64RelocationType.pageoff12:
				checkAddressPair(offset, "pageoff12", isAddImm(word), offset - 4, "page21");
				break;
			default:
				fail(`relocation type ${type} in code`);
		}

		function checkAddressPair(
			at: number,
			kind: Relocation["kind"],
			validInstruction: boolean,
			otherAt: number,
			other: Relocation["kind"],
		): void {
			const matching = byOffset.get(otherAt);
			if (
				!validInstruction ||
				matching?.type !== Arm64RelocationType[other] ||
				matching.symbol !== symbol
			)
				fail(`${kind} at ${at} has no matching ${other}`);
		}
	}
}

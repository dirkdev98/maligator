import { KEPT_REGISTERS } from "../abi.ts";
import { DefinitionField, ELF_DEFINITION_SECTION, SITE_SYMBOL } from "../abi.ts";
import { ELF_PATH_SYMBOL, elfSymbol, writeElfObject } from "../elf.ts";
import { registerPool } from "../regalloc.ts";
import type { Target } from "../target.ts";
import { rowPointers } from "../verify.ts";
import { RDI, R12, R13, R14, R15 } from "./assembler.ts";
import type { X64Relocation } from "./assembler.ts";
import { roles, X64Machine } from "./machine.ts";
import { verifyX64Object } from "./verify.ts";

/** Baseline x86-64 as System V ELF objects. */
export const x64Elf: Target<X64Relocation> = {
	name: "x64",
	// System V keeps no vector register across a call.
	registers: {
		general: registerPool(KEPT_REGISTERS.x64.general, [R12, R13, R14, R15]),
		double: registerPool(KEPT_REGISTERS.x64.double, []),
	},
	roles,
	comparesMemory: true,
	wordRegister: RDI,
	stackArguments: 16,
	immediates: 2 ** 31 - 1,
	int32Immediates: { min: -(2 ** 31), factor: 2 ** 31 },
	reach: { word: 2 ** 31 - 1, byte: 2 ** 31 - 1 },
	float16: false,
	sharedCode: true,
	machine: () => new X64Machine(),
	symbol: elfSymbol,
	write(code, row, { symbol, definition, file, rows }) {
		const hasSites = code.sites.length > 0;
		const [entry, ...pointers] = rowPointers(row.length, symbol, rows);
		return writeElfObject({
			text: {
				bytes: code.code,
				relocations: code.relocations.map((relocation) => ({
					...relocation,
					symbol: elfSymbol(relocation.symbol),
				})),
			},
			data: {
				name: ELF_DEFINITION_SECTION,
				bytes: row,
				relocations: [
					{ ...entry!, kind: "abs64", addend: 0 },
					{
						offset: DefinitionField.file,
						symbol: ELF_PATH_SYMBOL,
						kind: "pc32",
						addend: 0,
					},
					...pointers.map(({ offset, symbol, copied }) => ({
						offset,
						symbol,
						kind: copied ? ("pc64" as const) : ("abs64" as const),
						addend: 0,
					})),
				],
			},
			strings: { bytes: file, relocations: [] },
			...(hasSites ? { sites: { bytes: code.sites, relocations: [] } } : {}),
			symbols: [
				{ name: symbol, section: "text", offset: 0, size: code.codeSize },
				{ name: definition, section: "data", offset: 0, size: row.length },
				{
					name: ELF_PATH_SYMBOL,
					section: "strings",
					offset: 0,
					size: file.length,
					local: true,
				},
				...(hasSites
					? [
							{
								name: elfSymbol(SITE_SYMBOL),
								section: "sites" as const,
								offset: 0,
								size: code.sites.length,
								local: true,
							},
						]
					: []),
			],
		});
	},
	verify(bytes, code, { symbol, definition, references, referencedRows, rows }) {
		verifyX64Object(bytes, {
			symbol,
			definition: { symbol: definition, section: ELF_DEFINITION_SECTION },
			rows,
			...(code.sites.length > 0 ? { sites: code.sites.length } : {}),
			references: new Set([...references, symbol]),
			referencedRows,
			...(code.entryAdapter === undefined ? {} : { entryAdapter: code.entryAdapter }),
			frameSize: code.frameSize,
			frameRecordSize: code.frameRecordSize,
		});
	},
};

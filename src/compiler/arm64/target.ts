import { KEPT_REGISTERS } from "../abi.ts";
import {
	DEFINITION_SECTION,
	DEFINITION_SEGMENT,
	DefinitionField,
	SITE_SECTION,
	SITE_SEGMENT,
	SITE_SYMBOL,
} from "../abi.ts";
import { elfSymbol } from "../elf.ts";
import { MACHO_PATH_SECTION, MACHO_PATH_SYMBOL, writeObject } from "../macho.ts";
import { registerPool } from "../regalloc.ts";
import { HELPER_SYMBOLS } from "../runtime-operations.ts";
import type { MachineFunction, ObjectFormat, Target } from "../target.ts";
import { rowPointers, verifyObject } from "../verify.ts";
import type { Relocation } from "./assembler.ts";
import { verifyArm64ElfObject, writeArm64FamilyObject } from "./elf.ts";
import { Arm64Machine, DIRECT_OFFSET, roles } from "./machine.ts";

type Format = ObjectFormat<MachineFunction<Relocation>>;

/**
 * AAPCS64 keeps x19-x28 and the low halves of v8-v15 across calls. x19 holds the VM. No
 * value is allocated to x0-x7, which pass arguments, to the temporaries among x9-x17, to
 * x18, which macOS reserves, or to d0-d7 and d28-d31.
 */
const registers = {
	general: registerPool(
		KEPT_REGISTERS.arm64.general,
		[20, 21, 22, 23, 24, 25, 26, 27, 28],
	),
	double: registerPool(KEPT_REGISTERS.arm64.double, [8, 9, 10, 11, 12, 13, 14, 15]),
};

const elf: Format = {
	symbol: elfSymbol,
	write: writeArm64FamilyObject,
	verify: verifyArm64ElfObject,
};

/** Mach-O objects for macOS `minimumOs` and later, linked against SDK `sdk`. */
function machO(minimumOs: string, sdk: string): Format {
	return {
		symbol: (name) => name,
		write(code, row, { symbol, definition, file, rows }) {
			const hasSites = code.sites.length > 0;
			// The subtractor names the definition. Its addend makes the displacement
			// relative to the field, as ELF PC-relative relocations already are.
			new DataView(row.buffer, row.byteOffset, row.byteLength).setInt32(
				DefinitionField.file,
				-DefinitionField.file,
				true,
			);
			const [entry, ...pointers] = rowPointers(row.length, symbol, rows);
			const sites = new Uint32Array(code.relocations.length);
			let used = 0;
			const helpers = new Set<string>();
			for (const { offset, kind, symbol: target } of code.relocations) {
				if (kind !== "branch26" && kind !== "page21") continue;
				sites[used++] = offset >>> 2;
				if (HELPER_SYMBOLS.has(target)) helpers.add(target);
			}
			const patchSites = Buffer.from(sites.buffer, 0, used * 4).toString("base64");
			const written = writeObject({
				text: {
					segment: "__TEXT",
					name: "__text",
					bytes: code.code,
					relocations: code.relocations,
				},
				data: {
					segment: DEFINITION_SEGMENT,
					name: DEFINITION_SECTION,
					bytes: row,
					relocations: [
						{ ...entry!, kind: "pointer64" },
						{
							offset: DefinitionField.file,
							symbol: MACHO_PATH_SYMBOL,
							kind: "pointer32",
						},
						{ offset: DefinitionField.file, symbol: definition, kind: "subtractor32" },
						...pointers.map((pointer) => ({ ...pointer, kind: "pointer64" as const })),
					],
				},
				strings: {
					segment: "__TEXT",
					name: MACHO_PATH_SECTION,
					bytes: file,
					relocations: [],
				},
				...(hasSites
					? {
							sites: {
								segment: SITE_SEGMENT,
								name: SITE_SECTION,
								bytes: code.sites,
								relocations: [],
							},
						}
					: {}),
				symbols: [
					{ name: symbol, section: "text", offset: 0 },
					{ name: definition, section: "data", offset: 0 },
					{ name: MACHO_PATH_SYMBOL, section: "strings", offset: 0, local: true },
					...(hasSites
						? [{ name: SITE_SYMBOL, section: "sites" as const, offset: 0, local: true }]
						: []),
				],
				minimumOs,
				sdk,
			});
			return { ...written, patch: { sites: patchSites, helpers: [...helpers] } };
		},
		verify(bytes, code, { symbol, definition, references, referencedRows, rows }) {
			verifyObject(bytes, {
				symbol,
				definition,
				rows,
				...(code.sites.length > 0 ? { sites: code.sites.length } : {}),
				references,
				referencedRows,
				...(code.entryAdapter === undefined ? {} : { entryAdapter: code.entryAdapter }),
				frameSize: code.frameSize,
				frameRecordSize: code.frameRecordSize,
			});
		},
	};
}

function arm64(format: Format, baseline: boolean): Target<Relocation> {
	return {
		...format,
		name: "arm64",
		registers,
		roles,
		stackArguments: 0,
		immediates: 0xfff,
		int32Immediates: { min: -0xfff, factor: 1 },
		reach: { word: DIRECT_OFFSET, byte: 0xfff },
		float16: !baseline,
		comparesMemory: false,
		sharedCode: true,
		machine: (far) => new Arm64Machine(far, !baseline),
	};
}

export const arm64Elf = arm64(elf, true);

/** `baseline` keeps to the Armv8-A instruction set. */
export function arm64MachO(
	minimumOs: string,
	sdk: string,
	baseline: boolean,
): Target<Relocation> {
	return arm64(machO(minimumOs, sdk), baseline);
}

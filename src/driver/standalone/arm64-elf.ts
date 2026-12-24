import {
	decodeBranch26,
	isAddImm,
	isAdrp,
	isBl,
	signExtend,
} from "../../compiler/arm64/assembler.ts";
import { Arm64RelocationType } from "../../compiler/elf.ts";
import { StandaloneRejection } from "./application.ts";

export const Arm64Rela = {
	...Arm64RelocationType,
	adr: 274,
	ldst8: 278,
	ldst16: 284,
	ldst32: 285,
	ldst64: 286,
	ldst128: 299,
	gotPage: 311,
	gotLoad: 312,
	relative: 1027,
	irelative: 1032,
} as const;

const RELOCATION_NAMES: Readonly<Record<number, string>> = {
	[Arm64Rela.pointer64]: "R_AARCH64_ABS64",
	[Arm64Rela.adr]: "R_AARCH64_ADR_PREL_LO21",
	[Arm64Rela.page21]: "R_AARCH64_ADR_PREL_PG_HI21",
	[Arm64Rela.pageoff12]: "R_AARCH64_ADD_ABS_LO12_NC",
	[Arm64Rela.ldst8]: "R_AARCH64_LDST8_ABS_LO12_NC",
	[Arm64Rela.ldst16]: "R_AARCH64_LDST16_ABS_LO12_NC",
	[Arm64Rela.ldst32]: "R_AARCH64_LDST32_ABS_LO12_NC",
	[Arm64Rela.ldst64]: "R_AARCH64_LDST64_ABS_LO12_NC",
	[Arm64Rela.ldst128]: "R_AARCH64_LDST128_ABS_LO12_NC",
	[Arm64Rela.branch26]: "R_AARCH64_CALL26",
	[Arm64Rela.jump26]: "R_AARCH64_JUMP26",
	[Arm64Rela.gotPage]: "R_AARCH64_ADR_GOT_PAGE",
	[Arm64Rela.gotLoad]: "R_AARCH64_LD64_GOT_LO12_NC",
	[Arm64Rela.relative]: "R_AARCH64_RELATIVE",
};

export function arm64RelocationName(type: number): string {
	return RELOCATION_NAMES[type] ?? `AArch64 relocation type ${type}`;
}

const ldstScales: Readonly<Record<number, number>> = {
	[Arm64Rela.ldst8]: 1,
	[Arm64Rela.ldst16]: 2,
	[Arm64Rela.ldst32]: 4,
	[Arm64Rela.ldst64]: 8,
	[Arm64Rela.ldst128]: 16,
	[Arm64Rela.gotLoad]: 8,
};

const PAGE = 4096;
const page = (address: number) => Math.floor(address / PAGE);

export function arm64GotPart(word: number, at: number, type: number): number | undefined {
	if (type === Arm64Rela.gotPage && isAdrp(word)) {
		const immediate = ((word >>> 3) & 0x1ffffc) | ((word >>> 29) & 3);
		return (page(at) + signExtend(immediate, 21)) * PAGE;
	}
	if (type === Arm64Rela.gotLoad && (word & 0xffc00000) >>> 0 === 0xf9400000)
		return ((word >>> 10) & 0xfff) * 8;
	return undefined;
}

/** Applies an instruction relocation to a word from either an object or a linked template. */
export function relocateArm64(
	word: number,
	at: number,
	target: number,
	type: number,
	where: string,
): number {
	const invalid = () =>
		new StandaloneRejection(
			`${where}: ${arm64RelocationName(type)} does not match its AArch64 instruction`,
		);
	const checked = (value: number, bits: number, reach: string): number => {
		if (
			!Number.isInteger(value) ||
			value < -(2 ** (bits - 1)) ||
			value >= 2 ** (bits - 1)
		)
			throw new StandaloneRejection(
				`${where}: ${arm64RelocationName(type)} relocation overflow (${reach})`,
			);
		return value;
	};
	switch (type) {
		case Arm64Rela.branch26:
		case Arm64Rela.jump26: {
			if (
				decodeBranch26(word, at) === undefined ||
				isBl(word) !== (type === Arm64Rela.branch26)
			)
				throw invalid();
			const words = checked((target - at) / 4, 26, "signed 128 MiB branch range");
			return ((word & 0xfc000000) | (words & 0x03ffffff)) >>> 0;
		}
		case Arm64Rela.adr:
		case Arm64Rela.page21: {
			const paged = type === Arm64Rela.page21;
			if (paged ? !isAdrp(word) : (word & 0x9f000000) >>> 0 !== 0x10000000)
				throw invalid();
			const delta = paged
				? checked(page(target) - page(at), 21, "signed 4 GiB page range")
				: checked(target - at, 21, "signed 1 MiB address range");
			return (
				((word & 0x9f00001f) | ((delta & 3) << 29) | ((delta & 0x1ffffc) << 3)) >>> 0
			);
		}
		case Arm64Rela.pageoff12:
			if (!isAddImm(word)) throw invalid();
			return ((word & 0xffc003ff) | ((target % PAGE) << 10)) >>> 0;
		default: {
			const scale = ldstScales[type];
			if (scale === undefined || (word & 0x3b000000) !== 0x39000000) throw invalid();
			const immediate = (target % PAGE) / scale;
			if (!Number.isInteger(immediate))
				throw new StandaloneRejection(
					`${where}: ${arm64RelocationName(type)} has an unaligned target`,
				);
			return ((word & 0xffc003ff) | (immediate << 10)) >>> 0;
		}
	}
}

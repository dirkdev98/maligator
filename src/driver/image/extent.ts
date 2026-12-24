import { closeSync, fstatSync, openSync } from "node:fs";
import { fileSource } from "./macho.ts";
import type { Source } from "./macho.ts";

const ELF_MAGIC = 0x464c457f;
const LC_SEGMENT_64 = 0x19;

/**
 * Whether `file`, an executable that the linker wrote, has every byte that its headers
 * describe. The linker reports no error when its output doesn't fit on the disk.
 */
export function isWholeImage(file: string): boolean {
	const fd = openSync(file, "r");
	try {
		return fstatSync(fd).size >= imageEnd(fileSource(fd));
	} catch (error) {
		// The headers themselves are cut off.
		if (error instanceof RangeError) return false;
		throw error;
	} finally {
		closeSync(fd);
	}
}

/** The last thing in an ELF file is its section table, and in Mach-O its last segment. */
function imageEnd(source: Source): number {
	const header = source(0, 32);
	if (header.readUInt32LE(0) === ELF_MAGIC) {
		const sections = source(40, 24);
		return (
			Number(sections.readBigUInt64LE(0)) +
			sections.readUInt16LE(18) * sections.readUInt16LE(20)
		);
	}
	const commands = source(32, header.readUInt32LE(20));
	let end = 0;
	for (let at = 0; at < commands.length; at += commands.readUInt32LE(at + 4))
		if (commands.readUInt32LE(at) === LC_SEGMENT_64)
			end = Math.max(
				end,
				Number(commands.readBigUInt64LE(at + 40) + commands.readBigUInt64LE(at + 48)),
			);
	return end;
}

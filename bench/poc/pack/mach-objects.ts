import { readFileSync } from "node:fs";
import { archiveMembers } from "./archive.ts";

const arm64CpuType = 0x0100000c;
const machObject = 1;
const segment64 = 0x19;

/** An arm64 object's section segment names, after checking its header and commands. */
function objectSegments(bytes: Buffer, name: string): Set<string> {
	if (
		bytes.length < 32 ||
		bytes.readUInt32LE(0) !== 0xfeedfacf ||
		bytes.readUInt32LE(4) !== arm64CpuType ||
		(bytes.readUInt32LE(8) & 0x00ffffff) !== 0 ||
		bytes.readUInt32LE(12) !== machObject
	)
		throw new Error(`${name}: expected an arm64 Mach-O object (bitcode is unsupported)`);
	const segments = new Set<string>();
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
			const sections = bytes.readUInt32LE(offset + 64);
			if (72 + sections * 80 > size)
				throw new Error(`${name}: truncated Mach-O sections`);
			for (let section = 0; section < sections; section++) {
				const nameOffset = offset + 72 + section * 80 + 16;
				segments.add(
					bytes.toString("ascii", nameOffset, nameOffset + 16).replace(/\0+$/, ""),
				);
			}
		}
		offset += size;
	}
	if (offset !== commandsEnd) throw new Error(`${name}: invalid Mach-O command table`);
	return segments;
}

/**
 * The linkable members of an archive in order, each with the segments its sections
 * belong to, or the file itself when it is one object.
 */
export function archiveMemberSegments(
	file: string,
): Array<{ readonly name: string; readonly segments: ReadonlySet<string> }> {
	const bytes = readFileSync(file);
	const members = archiveMembers(bytes, file);
	if (members === undefined)
		return [{ name: file, segments: objectSegments(bytes, file) }];
	if (members.length === 0) throw new Error(`${file}: archive contains no arm64 objects`);
	return members.map(({ name, bytes: member }) => ({
		name,
		segments: objectSegments(member, `${file}(${name})`),
	}));
}

/** Verify all linkable members, including the ones the smoke link may dead-strip. */
export function verifyMachObjects(file: string): number {
	const objects = archiveMemberSegments(file);
	const embedded = objects.find(({ segments }) => segments.has("__LLVM"));
	if (embedded !== undefined)
		throw new Error(
			`${embedded.name === file ? file : `${file}(${embedded.name})`}: embedded LLVM bitcode is unsupported`,
		);
	return objects.length;
}

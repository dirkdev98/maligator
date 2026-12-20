const archiveMagic = "!<arch>\n";
const symbolTables = new Set([
	"/",
	"/SYM64/",
	"__.SYMDEF",
	"__.SYMDEF SORTED",
	"__.SYMDEF_64",
	"__.SYMDEF_64 SORTED",
]);
const gnuNameTable = "//";

/**
 * The linkable members of a static archive in order, or undefined when `bytes` is
 * not an archive. Reads both the BSD layout Apple's tools write and the GNU layout
 * of ELF archives, and skips their symbol and long-name tables.
 */
export function archiveMembers(
	bytes: Buffer,
	file: string,
): Array<{ readonly name: string; readonly bytes: Buffer }> | undefined {
	if (bytes.toString("ascii", 0, 8) !== archiveMagic) return undefined;
	const members: Array<{ name: string; bytes: Buffer }> = [];
	let longNames: Buffer | undefined;
	let offset = 8;
	while (offset < bytes.length) {
		const header = bytes.subarray(offset, offset + 60);
		const length = Number(header.toString("ascii", 48, 58).trim());
		const end = offset + 60 + length;
		if (
			header.toString("ascii", 58, 60) !== "`\n" ||
			!Number.isSafeInteger(length) ||
			length <= 0 ||
			end + (length % 2) > bytes.length
		)
			throw new Error(`${file}: invalid archive member`);
		let start = offset + 60;
		let name = header.toString("ascii", 0, 16).trim();
		if (name.startsWith("#1/")) {
			// BSD stores a long name, NUL-padded, at the start of the member body.
			const nameLength = Number(name.slice(3));
			if (!Number.isSafeInteger(nameLength) || nameLength <= 0 || nameLength > length)
				throw new Error(`${file}: invalid archive member name`);
			name = bytes.toString("utf8", start, start + nameLength).replace(/\0+$/, "");
			start += nameLength;
		} else if (name === gnuNameTable) {
			longNames = bytes.subarray(start, end);
		} else if (/^\/\d+$/.test(name)) {
			// GNU names a long member by its offset into the `//` table, ended by "/\n".
			const at = Number(name.slice(1));
			const stop = longNames?.indexOf("/\n", at) ?? -1;
			if (longNames === undefined || stop < 0)
				throw new Error(`${file}: invalid archive member name`);
			name = longNames.toString("utf8", at, stop);
		} else if (!symbolTables.has(name) && name.endsWith("/")) {
			name = name.slice(0, -1);
		}
		if (!symbolTables.has(name) && name !== gnuNameTable)
			members.push({ name, bytes: bytes.subarray(start, end) });
		offset = end + (length % 2);
	}
	return members;
}

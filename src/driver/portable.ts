import { portableRecordLength } from "../compiler/portable.ts";
import { sha256 } from "../store/store.ts";

const ARCHIVE_MAGIC = "!<arch>\n";
const MEMBER_HEADER = 60;
const LONG_NAME = "#1/";

/**
 * The portable records of a module bucket in member order, read the way `ld` reads
 * the bucket of a native build: as a BSD `ar` archive whose members are named by
 * the digest of their payload (see `encodeSegment`). The store pads each payload,
 * so a record's own declared length drops the padding, and the digest in the name
 * confirms the cut. Undefined unless every member is such a record and there are
 * exactly `count`.
 */
export function bucketRecords(
	archive: Uint8Array,
	count: number,
): Array<Uint8Array> | undefined {
	if (text(archive, 0, ARCHIVE_MAGIC.length) !== ARCHIVE_MAGIC) return undefined;
	const records: Array<Uint8Array> = [];
	let at = ARCHIVE_MAGIC.length;
	while (at < archive.length) {
		if (at + MEMBER_HEADER > archive.length) return undefined;
		const name = text(archive, at, 16).trimEnd();
		const size = Number(text(archive, at + 48, 10).trimEnd());
		if (
			!name.startsWith(LONG_NAME) ||
			text(archive, at + 58, 2) !== "`\n" ||
			!Number.isInteger(size)
		)
			return undefined;
		const nameLength = Number(name.slice(LONG_NAME.length));
		const data = archive.subarray(at + MEMBER_HEADER, at + MEMBER_HEADER + size);
		if (!Number.isInteger(nameLength) || data.length !== size || nameLength > size)
			return undefined;
		const digest = text(data, 0, nameLength).replace(/\0+$/, "");
		const payload = data.subarray(nameLength);
		const length = portableRecordLength(payload);
		if (length === undefined) return undefined;
		const record = payload.subarray(0, length);
		if (sha256(record) !== digest) return undefined;
		records.push(record);
		at += MEMBER_HEADER + size + (size % 2);
	}
	return records.length === count ? records : undefined;
}

function text(bytes: Uint8Array, at: number, length: number): string {
	return String.fromCharCode(...bytes.subarray(at, at + length));
}

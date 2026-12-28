import { portableRecordLength } from "../compiler/portable.ts";
import { segmentMembers, sha256 } from "../store/store.ts";

/**
 * The portable records of a module bucket in member order. The store pads each payload,
 * so a record's own declared length drops the padding, and the digest that names the
 * member confirms the cut. Undefined unless every member is such a record and there are
 * exactly `count`.
 */
export function bucketRecords(
	archive: Uint8Array,
	count: number,
): Array<Uint8Array> | undefined {
	const records: Array<Uint8Array> = [];
	for (const { digest, payload } of segmentMembers(archive) ?? []) {
		const length = portableRecordLength(payload);
		if (length === undefined) return undefined;
		const record = payload.subarray(0, length);
		if (sha256(record) !== digest) return undefined;
		records.push(record);
	}
	return records.length === count ? records : undefined;
}

/**
 * Byte comparison of a patched executable with a fresh link of the same sources,
 * with every differing byte attributed to the part of the image that holds it. A
 * patch derives its own UUID, keeps `ld`'s `LC_FUNCTION_STARTS`, and the signature
 * hashes both, so those three can differ while the placed code and data match.
 */

export type ImageRegion =
	| "uuid"
	| "function-starts"
	| "signature"
	| "load-commands"
	| "text"
	| "data"
	| "symbols"
	| "exports"
	| "fixups"
	| "other";

/** The regions that differ whenever a patch moved code, even when its placement matches. */
const PATCH_ONLY: ReadonlySet<ImageRegion> = new Set([
	"uuid",
	"function-starts",
	"signature",
]);

export interface ImageComparison {
	/** `identical`, `placement` when only patch-only regions differ, else `differs`. */
	readonly match: "identical" | "placement" | "differs";
	readonly sizes: readonly [number, number];
	readonly differingBytes: Partial<Record<ImageRegion, number>>;
}

interface Range {
	readonly region: ImageRegion;
	readonly start: number;
	readonly end: number;
}

/** File ranges of the regions `ImageRegion` names, most specific first. */
function regionsOf(image: Uint8Array): Array<Range> {
	const view = new DataView(image.buffer, image.byteOffset, image.byteLength);
	const ranges: Array<Range> = [];
	const commands = view.getUint32(20, true);
	ranges.push({ region: "load-commands", start: 0, end: 32 + commands });
	let at = 32;
	for (let count = view.getUint32(16, true); count > 0; count--) {
		const command = view.getUint32(at, true);
		const linked = (region: ImageRegion) =>
			ranges.unshift({
				region,
				start: view.getUint32(at + 8, true),
				end: view.getUint32(at + 8, true) + view.getUint32(at + 12, true),
			});
		if (command === 0x1b) ranges.unshift({ region: "uuid", start: at + 8, end: at + 24 });
		else if (command === 0x1d) linked("signature");
		else if (command === 0x26) linked("function-starts");
		else if (command === 0x80000033) linked("exports");
		else if (command === 0x80000034) linked("fixups");
		else if (command === 0x2) {
			ranges.unshift({
				region: "symbols",
				start: view.getUint32(at + 8, true),
				end: view.getUint32(at + 8, true) + 16 * view.getUint32(at + 12, true),
			});
			ranges.unshift({
				region: "symbols",
				start: view.getUint32(at + 16, true),
				end: view.getUint32(at + 16, true) + view.getUint32(at + 20, true),
			});
		} else if (command === 0x19) {
			const name = Buffer.from(image.subarray(at + 8, at + 24))
				.toString("latin1")
				.replace(/\0+$/, "");
			const start = Number(view.getBigUint64(at + 40, true));
			const end = start + Number(view.getBigUint64(at + 48, true));
			if (name === "__TEXT") ranges.push({ region: "text", start, end });
			else if (name.startsWith("__DATA")) ranges.push({ region: "data", start, end });
		}
		at += view.getUint32(at + 4, true);
	}
	return ranges;
}

const CHUNK = 64 * 1024;

export function compareImages(patched: Uint8Array, fresh: Uint8Array): ImageComparison {
	const sizes = [patched.length, fresh.length] as const;
	if (patched.length !== fresh.length)
		return {
			match: "differs",
			sizes,
			differingBytes: { other: Math.abs(patched.length - fresh.length) },
		};
	const ranges = regionsOf(fresh);
	const differingBytes: Partial<Record<ImageRegion, number>> = {};
	const left = Buffer.from(patched.buffer, patched.byteOffset, patched.byteLength);
	const right = Buffer.from(fresh.buffer, fresh.byteOffset, fresh.byteLength);
	for (let chunk = 0; chunk < left.length; chunk += CHUNK) {
		const end = Math.min(chunk + CHUNK, left.length);
		if (left.subarray(chunk, end).equals(right.subarray(chunk, end))) continue;
		for (let at = chunk; at < end; at++) {
			if (left[at] === right[at]) continue;
			const region =
				ranges.find((range) => at >= range.start && at < range.end)?.region ?? "other";
			differingBytes[region] = (differingBytes[region] ?? 0) + 1;
		}
	}
	const regions = Object.keys(differingBytes) as Array<ImageRegion>;
	return {
		match:
			regions.length === 0
				? "identical"
				: regions.every((region) => PATCH_ONLY.has(region))
					? "placement"
					: "differs",
		sizes,
		differingBytes,
	};
}

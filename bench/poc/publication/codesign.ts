import { hash } from "node:crypto";

/**
 * An in-process ad hoc code signature in the exact shape Apple ld writes for a
 * linker-signed arm64 executable: one SuperBlob holding one version 0x20400
 * CodeDirectory with SHA-256 hashes of 4 KiB pages and no special slots. Mirroring
 * the linker byte for byte lets a test compare the two signatures directly, and keeps
 * the LC_CODE_SIGNATURE size the linker reserved.
 * See https://developer.apple.com/documentation/technotes/tn3126-inside-code-signing-hashes
 */

const SUPERBLOB_MAGIC = 0xfade0cc0;
const CODEDIRECTORY_MAGIC = 0xfade0c02;
const CODEDIRECTORY_VERSION = 0x20400;
const CODEDIRECTORY_HEADER = 88;
const HASH_SIZE = 32;
const HASH_SHA256 = 2;
/** CS_ADHOC | CS_LINKER_SIGNED */
export const LINKER_SIGNED_FLAGS = 0x20002;

export interface CodeDirectory {
	readonly identifier: string;
	readonly flags: number;
	readonly pageSizeLog2: number;
	/** Bytes covered by page hashes: everything before the signature. */
	readonly codeLimit: number;
	readonly execSegBase: bigint;
	readonly execSegLimit: bigint;
	readonly execSegFlags: bigint;
	/** File offset of the signature reserved by LC_CODE_SIGNATURE, and its size. */
	readonly signatureOffset: number;
	readonly signatureSize: number;
}

export const pageCount = (directory: CodeDirectory) =>
	Math.ceil(directory.codeLimit / 2 ** directory.pageSizeLog2);

function directoryLength(directory: CodeDirectory): number {
	return (
		CODEDIRECTORY_HEADER +
		Buffer.byteLength(directory.identifier, "utf8") +
		1 +
		HASH_SIZE * pageCount(directory)
	);
}

/** File offset of the first page hash slot. */
export function hashSlotsOffset(directory: CodeDirectory): number {
	return (
		directory.signatureOffset +
		20 +
		CODEDIRECTORY_HEADER +
		Buffer.byteLength(directory.identifier, "utf8") +
		1
	);
}

/** Reads the CodeDirectory of a signature in this module's (and ld's) shape. */
export function readCodeDirectory(
	image: Buffer,
	signature: { readonly offset: number; readonly size: number },
): CodeDirectory {
	const at = signature.offset;
	if (image.readUInt32BE(at) !== SUPERBLOB_MAGIC || image.readUInt32BE(at + 8) !== 1) {
		throw new Error("signature is not a single-blob SuperBlob");
	}
	const cd = at + image.readUInt32BE(at + 16);
	if (
		image.readUInt32BE(at + 12) !== 0 ||
		image.readUInt32BE(cd) !== CODEDIRECTORY_MAGIC
	) {
		throw new Error("signature does not start with a CodeDirectory");
	}
	if (image.readUInt32BE(cd + 8) !== CODEDIRECTORY_VERSION) {
		throw new Error(`unsupported CodeDirectory version ${image.readUInt32BE(cd + 8)}`);
	}
	if (image.readUInt32BE(cd + 24) !== 0 || image[cd + 37] !== HASH_SHA256) {
		throw new Error("CodeDirectory has special slots or a non-SHA-256 hash");
	}
	const identifierAt = cd + image.readUInt32BE(cd + 20);
	const directory: CodeDirectory = {
		identifier: image.toString("utf8", identifierAt, image.indexOf(0, identifierAt)),
		flags: image.readUInt32BE(cd + 12),
		pageSizeLog2: image[cd + 39]!,
		codeLimit: image.readUInt32BE(cd + 32),
		execSegBase: image.readBigUInt64BE(cd + 64),
		execSegLimit: image.readBigUInt64BE(cd + 72),
		execSegFlags: image.readBigUInt64BE(cd + 80),
		signatureOffset: signature.offset,
		signatureSize: signature.size,
	};
	if (directory.codeLimit !== signature.offset) {
		throw new Error("code limit does not end at the signature");
	}
	return directory;
}

/** Hashes one code page of `image` into its slot. */
function hashPage(image: Buffer, directory: CodeDirectory, page: number, slots: number) {
	const size = 2 ** directory.pageSizeLog2;
	const start = page * size;
	const digest = hash(
		"sha256",
		image.subarray(start, Math.min(start + size, directory.codeLimit)),
		"buffer",
	);
	digest.copy(image, slots + HASH_SIZE * page);
}

/**
 * Writes a complete signature into the reserved region of `image`, hashing every
 * page. The image bytes before `codeLimit` must already be final.
 */
export function writeSignature(image: Buffer, directory: CodeDirectory): void {
	const length = directoryLength(directory);
	if (20 + length > directory.signatureSize) {
		throw new Error(
			`signature needs ${20 + length} bytes, ${directory.signatureSize} reserved`,
		);
	}
	const at = directory.signatureOffset;
	image.fill(0, at, at + directory.signatureSize);
	image.writeUInt32BE(SUPERBLOB_MAGIC, at);
	image.writeUInt32BE(20 + length, at + 4);
	image.writeUInt32BE(1, at + 8);
	image.writeUInt32BE(0, at + 12); // CSSLOT_CODEDIRECTORY
	image.writeUInt32BE(20, at + 16);
	const cd = at + 20;
	const identifierBytes = Buffer.byteLength(directory.identifier, "utf8") + 1;
	image.writeUInt32BE(CODEDIRECTORY_MAGIC, cd);
	image.writeUInt32BE(length, cd + 4);
	image.writeUInt32BE(CODEDIRECTORY_VERSION, cd + 8);
	image.writeUInt32BE(directory.flags, cd + 12);
	image.writeUInt32BE(CODEDIRECTORY_HEADER + identifierBytes, cd + 16);
	image.writeUInt32BE(CODEDIRECTORY_HEADER, cd + 20);
	image.writeUInt32BE(0, cd + 24);
	image.writeUInt32BE(pageCount(directory), cd + 28);
	image.writeUInt32BE(directory.codeLimit, cd + 32);
	image[cd + 36] = HASH_SIZE;
	image[cd + 37] = HASH_SHA256;
	image[cd + 38] = 0;
	image[cd + 39] = directory.pageSizeLog2;
	image.writeBigUInt64BE(directory.execSegBase, cd + 64);
	image.writeBigUInt64BE(directory.execSegLimit, cd + 72);
	image.writeBigUInt64BE(directory.execSegFlags, cd + 80);
	image.write(directory.identifier, cd + CODEDIRECTORY_HEADER, "utf8");
	const slots = hashSlotsOffset(directory);
	for (let page = 0, count = pageCount(directory); page < count; page++) {
		hashPage(image, directory, page, slots);
	}
}

/**
 * Rehashes only `pages` into an existing signature and returns the changed slot
 * byte ranges (sorted, merged), which a clone needs written. The other slots stay
 * valid only if their pages are byte-identical to the signed generation; the caller's
 * dirty-range tracking carries that proof.
 */
export function rehashPages(
	image: Buffer,
	directory: CodeDirectory,
	pages: ReadonlyArray<number>,
): Array<{ offset: number; length: number }> {
	const slots = hashSlotsOffset(directory);
	const ranges: Array<{ offset: number; length: number }> = [];
	for (const page of pages) {
		hashPage(image, directory, page, slots);
		const offset = slots + HASH_SIZE * page;
		const last = ranges.at(-1);
		if (last !== undefined && last.offset + last.length === offset)
			last.length += HASH_SIZE;
		else ranges.push({ offset, length: HASH_SIZE });
	}
	return ranges;
}

/** Pages touched by byte ranges, sorted and unique. */
export function pagesOf(
	ranges: ReadonlyArray<{ readonly offset: number; readonly length: number }>,
	directory: CodeDirectory,
): Array<number> {
	const size = 2 ** directory.pageSizeLog2;
	const pages = new Set<number>();
	for (const range of ranges) {
		const end = Math.min(range.offset + range.length, directory.codeLimit);
		for (let page = Math.floor(range.offset / size); page * size < end; page++)
			pages.add(page);
	}
	return [...pages].sort((left, right) => left - right);
}

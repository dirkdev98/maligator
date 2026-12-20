import { hash } from "node:crypto";

/**
 * The ad hoc signature Apple `ld` writes into an arm64 executable: one SuperBlob
 * holding one version 0x20400 CodeDirectory with SHA-256 hashes of 4 KiB pages and
 * no special slots. Only that exact shape is accepted, so rehashing a page keeps a
 * signature byte-identical to the one `ld` would write for the same bytes, and the
 * size `ld` reserved for it stays sufficient.
 * See https://developer.apple.com/documentation/technotes/tn3126-inside-code-signing-hashes
 */

const SUPERBLOB_MAGIC = 0xfade0cc0;
const CODEDIRECTORY_MAGIC = 0xfade0c02;
const CODEDIRECTORY_VERSION = 0x20400;
const HASH_SIZE = 32;
const HASH_SHA256 = 2;

export interface CodeDirectory {
	readonly pageSize: number;
	/** Bytes covered by page hashes: everything before the signature. */
	readonly codeLimit: number;
	readonly pages: number;
	/** Offset of the first page hash within the signature region. */
	readonly slots: number;
}

/**
 * Reads the CodeDirectory of `region`, the bytes from the signature's file offset
 * to the end of the file, or returns a reason it is not in `ld`'s shape.
 */
export function readCodeDirectory(
	region: Uint8Array,
	signatureOffset: number,
): CodeDirectory | string {
	const view = new DataView(region.buffer, region.byteOffset, region.byteLength);
	if (region.length < 20 + 88) return "truncated signature";
	if (view.getUint32(0) !== SUPERBLOB_MAGIC || view.getUint32(8) !== 1)
		return "signature is not a single-blob SuperBlob";
	const cd = view.getUint32(16);
	if (view.getUint32(12) !== 0 || cd + 88 > region.length)
		return "signature does not start with a CodeDirectory";
	if (view.getUint32(cd) !== CODEDIRECTORY_MAGIC) return "no CodeDirectory";
	if (view.getUint32(cd + 8) !== CODEDIRECTORY_VERSION)
		return `unsupported CodeDirectory version ${view.getUint32(cd + 8)}`;
	if (view.getUint32(cd + 24) !== 0) return "CodeDirectory has special slots";
	if (region[cd + 36] !== HASH_SIZE || region[cd + 37] !== HASH_SHA256)
		return "CodeDirectory does not hash with SHA-256";
	const codeLimit = view.getUint32(cd + 32);
	if (codeLimit !== signatureOffset) return "code limit does not end at the signature";
	const pageSize = 2 ** region[cd + 39]!;
	const pages = view.getUint32(cd + 28);
	if (pages !== Math.ceil(codeLimit / pageSize))
		return "page count does not cover the code";
	const slots = cd + view.getUint32(cd + 16);
	if (slots + HASH_SIZE * pages > region.length) return "page hashes are truncated";
	return { pageSize, codeLimit, pages, slots };
}

/** The SHA-256 of one code page, which ends early at the code limit. */
export function pageHash(page: Uint8Array): Buffer {
	return hash("sha256", page, "buffer");
}

/** The byte range of page `index`'s hash within the signature region. */
export function slotOf(directory: CodeDirectory, index: number): number {
	return directory.slots + HASH_SIZE * index;
}

/**
 * Whether every page of `image` hashes to its slot in the signature that follows it.
 * The kernel checks the same hashes lazily as pages fault in.
 */
export function pagesMatch(image: Uint8Array, directory: CodeDirectory): boolean {
	const region = image.subarray(directory.codeLimit);
	for (let page = 0; page < directory.pages; page++) {
		const start = page * directory.pageSize;
		const actual = pageHash(
			image.subarray(start, Math.min(start + directory.pageSize, directory.codeLimit)),
		);
		const at = slotOf(directory, page);
		if (!actual.equals(region.subarray(at, at + HASH_SIZE))) return false;
	}
	return true;
}

export const PAGE_HASH_SIZE = HASH_SIZE;

const CODEDIRECTORY_HEADER = 88;
const SUPERBLOB_HEADER = 20;

/** The CodeDirectory fields an ad hoc signature carries over from the one `ld` wrote. */
export interface SignatureTraits {
	readonly flags: number;
	readonly pageShift: number;
	readonly execSegmentBase: bigint;
	readonly execSegmentLimit: bigint;
	readonly execSegmentFlags: bigint;
}

/** The traits of a signature region `readCodeDirectory` accepted. */
export function signatureTraits(region: Uint8Array): SignatureTraits {
	const view = new DataView(region.buffer, region.byteOffset, region.byteLength);
	const cd = view.getUint32(16);
	return {
		flags: view.getUint32(cd + 12),
		pageShift: region[cd + 39]!,
		execSegmentBase: view.getBigUint64(cd + 64),
		execSegmentLimit: view.getBigUint64(cd + 72),
		execSegmentFlags: view.getBigUint64(cd + 80),
	};
}

/** Bytes `LC_CODE_SIGNATURE` covers for an ad hoc signature of `codeLimit` bytes. */
export function adHocSignatureSize(
	codeLimit: number,
	identifier: string,
	traits: SignatureTraits,
): number {
	const pages = Math.ceil(codeLimit / 2 ** traits.pageShift);
	const identifierSize = Buffer.byteLength(identifier) + 1;
	const length =
		SUPERBLOB_HEADER + CODEDIRECTORY_HEADER + identifierSize + HASH_SIZE * pages;
	return Math.ceil(length / 8) * 8;
}

/** The hash of every page of `code` a signature with `traits` covers. */
export function pageHashes(code: Uint8Array, traits: SignatureTraits): Array<Buffer> {
	const pageSize = 2 ** traits.pageShift;
	return Array.from({ length: Math.ceil(code.length / pageSize) }, (_, page) =>
		pageHash(
			code.subarray(page * pageSize, Math.min((page + 1) * pageSize, code.length)),
		),
	);
}

/**
 * The ad hoc signature `ld` writes for `code`, the bytes before the signature:
 * a SuperBlob with one CodeDirectory naming `identifier` and hashing every page,
 * zero-padded to `adHocSignatureSize`. `hashes` are `pageHashes(code, traits)`,
 * for a caller that already has them.
 */
export function adHocSignature(
	code: Uint8Array,
	identifier: string,
	traits: SignatureTraits,
	hashes: ReadonlyArray<Uint8Array> = pageHashes(code, traits),
): Uint8Array {
	const pages = hashes.length;
	const name = Buffer.from(`${identifier}\0`);
	const hashOffset = CODEDIRECTORY_HEADER + name.length;
	const directoryLength = hashOffset + HASH_SIZE * pages;
	const blob = new Uint8Array(adHocSignatureSize(code.length, identifier, traits));
	const view = new DataView(blob.buffer);
	view.setUint32(0, SUPERBLOB_MAGIC);
	view.setUint32(4, SUPERBLOB_HEADER + directoryLength);
	view.setUint32(8, 1);
	view.setUint32(12, 0);
	view.setUint32(16, SUPERBLOB_HEADER);
	const cd = SUPERBLOB_HEADER;
	view.setUint32(cd, CODEDIRECTORY_MAGIC);
	view.setUint32(cd + 4, directoryLength);
	view.setUint32(cd + 8, CODEDIRECTORY_VERSION);
	view.setUint32(cd + 12, traits.flags);
	view.setUint32(cd + 16, hashOffset);
	view.setUint32(cd + 20, CODEDIRECTORY_HEADER);
	view.setUint32(cd + 24, 0);
	view.setUint32(cd + 28, pages);
	view.setUint32(cd + 32, code.length);
	blob[cd + 36] = HASH_SIZE;
	blob[cd + 37] = HASH_SHA256;
	blob[cd + 38] = 0;
	blob[cd + 39] = traits.pageShift;
	view.setBigUint64(cd + 64, traits.execSegmentBase);
	view.setBigUint64(cd + 72, traits.execSegmentLimit);
	view.setBigUint64(cd + 80, traits.execSegmentFlags);
	blob.set(name, cd + CODEDIRECTORY_HEADER);
	hashes.forEach((hash, page) => blob.set(hash, cd + hashOffset + HASH_SIZE * page));
	return blob;
}

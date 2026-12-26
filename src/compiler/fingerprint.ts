/**
 * A fast hash that also runs in the compiler of a running program, which has no SHA-256. It
 * keeps apart what nobody made to collide.
 */
export function fingerprint(bytes: Uint8Array): string {
	let low = 0x811c9dc5;
	let high = 0xcbf29ce4;
	for (const byte of bytes) {
		low = Math.imul(low ^ byte, 0x01000193);
		high = Math.imul(high ^ byte ^ (low >>> 24), 0x01000193);
	}
	return `${(high >>> 0).toString(16).padStart(8, "0")}${(low >>> 0).toString(16).padStart(8, "0")}:${bytes.length}`;
}

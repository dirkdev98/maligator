interface TarEntry {
	name: string;
	mode: number;
	bytes: Uint8Array;
}

function writeOctal(
	header: Uint8Array,
	offset: number,
	length: number,
	value: number,
): void {
	const encoded = value.toString(8).padStart(length - 1, "0");
	if (encoded.length >= length) throw new Error(`tar value is too large: ${value}`);
	header.set(Buffer.from(`${encoded}\0`), offset);
}

function writeString(
	header: Uint8Array,
	offset: number,
	length: number,
	value: string,
): void {
	const encoded = Buffer.from(value);
	if (encoded.length > length) throw new Error(`tar path is too long: ${value}`);
	header.set(encoded, offset);
}

/** A ustar header has 100 bytes for a path, and 155 more for directories before it. */
function splitName(name: string): { prefix: string; rest: string } {
	let prefix = "";
	let rest = name;
	while (Buffer.byteLength(rest) > 100) {
		const slash = rest.indexOf("/");
		if (slash === -1) break;
		prefix += `${prefix && "/"}${rest.slice(0, slash)}`;
		rest = rest.slice(slash + 1);
	}
	return { prefix, rest };
}

function tarHeader(entry: TarEntry): Uint8Array {
	const header = Buffer.alloc(512);
	const { prefix, rest } = splitName(entry.name);
	writeString(header, 0, 100, rest);
	writeString(header, 345, 155, prefix);
	writeOctal(header, 100, 8, entry.mode);
	writeOctal(header, 108, 8, 0);
	writeOctal(header, 116, 8, 0);
	writeOctal(header, 124, 12, entry.bytes.length);
	writeOctal(header, 136, 12, 0);
	header.fill(0x20, 148, 156);
	header[156] = 0x30;
	writeString(header, 257, 6, "ustar");
	writeString(header, 263, 2, "00");
	let checksum = 0;
	for (const byte of header) checksum += byte;
	const encodedChecksum = checksum.toString(8).padStart(6, "0");
	header.set(Buffer.from(`${encodedChecksum}\0 `), 148);
	return header;
}

export function deterministicTar(entries: Array<TarEntry>): Uint8Array {
	const chunks: Array<Uint8Array> = [];
	for (const entry of [...entries].sort((a, b) => a.name.localeCompare(b.name))) {
		chunks.push(tarHeader(entry), entry.bytes);
		const padding = (512 - (entry.bytes.length % 512)) % 512;
		if (padding > 0) chunks.push(Buffer.alloc(padding));
	}
	chunks.push(Buffer.alloc(1024));
	return Buffer.concat(chunks);
}

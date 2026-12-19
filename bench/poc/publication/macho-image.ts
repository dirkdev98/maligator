/** Reads the parts of a linked arm64 Mach-O executable that publication rewrites. */

export interface ImageSection {
	readonly segment: string;
	readonly name: string;
	readonly address: number;
	readonly size: number;
	readonly fileOffset: number;
}

export interface ImageSegment {
	readonly name: string;
	readonly address: number;
	readonly size: number;
	readonly fileOffset: number;
	readonly fileSize: number;
}

export interface ImageLayout {
	readonly fileSize: number;
	readonly segments: ReadonlyArray<ImageSegment>;
	readonly sections: ReadonlyArray<ImageSection>;
	/** Defined symbols by name; values are virtual addresses. */
	readonly symbols: ReadonlyMap<string, number>;
	readonly uuidOffset: number;
	readonly codeSignature: { readonly offset: number; readonly size: number };
}

function fixedName(bytes: Buffer, at: number): string {
	const end = bytes.indexOf(0, at);
	return bytes.toString("latin1", at, end < 0 || end > at + 16 ? at + 16 : end);
}

export function parseImage(bytes: Buffer): ImageLayout {
	if (bytes.readUInt32LE(0) !== 0xfeedfacf || bytes.readUInt32LE(4) !== 0x0100000c) {
		throw new Error("not an arm64 Mach-O image");
	}
	if (bytes.readUInt32LE(12) !== 2) throw new Error("not an MH_EXECUTE image");
	const segments: Array<ImageSegment> = [];
	const sections: Array<ImageSection> = [];
	const symbols = new Map<string, number>();
	let uuidOffset = -1;
	let codeSignature: { offset: number; size: number } | undefined;
	let at = 32;
	for (let index = bytes.readUInt32LE(16); index > 0; index--) {
		const command = bytes.readUInt32LE(at);
		const size = bytes.readUInt32LE(at + 4);
		if (command === 0x19) {
			const name = fixedName(bytes, at + 8);
			segments.push({
				name,
				address: Number(bytes.readBigUInt64LE(at + 24)),
				size: Number(bytes.readBigUInt64LE(at + 32)),
				fileOffset: Number(bytes.readBigUInt64LE(at + 40)),
				fileSize: Number(bytes.readBigUInt64LE(at + 48)),
			});
			for (let s = 0; s < bytes.readUInt32LE(at + 64); s++) {
				const section = at + 72 + 80 * s;
				sections.push({
					name: fixedName(bytes, section),
					segment: fixedName(bytes, section + 16),
					address: Number(bytes.readBigUInt64LE(section + 32)),
					size: Number(bytes.readBigUInt64LE(section + 40)),
					fileOffset: bytes.readUInt32LE(section + 48),
				});
			}
		} else if (command === 0x1b) {
			uuidOffset = at + 8;
		} else if (command === 0x1d) {
			codeSignature = {
				offset: bytes.readUInt32LE(at + 8),
				size: bytes.readUInt32LE(at + 12),
			};
		} else if (command === 0x2) {
			const symbolOffset = bytes.readUInt32LE(at + 8);
			const count = bytes.readUInt32LE(at + 12);
			const strings = bytes.readUInt32LE(at + 16);
			for (let s = 0; s < count; s++) {
				const entry = symbolOffset + 16 * s;
				if ((bytes[entry + 4]! & 0x0e) !== 0x0e) continue;
				const name = strings + bytes.readUInt32LE(entry);
				symbols.set(
					bytes.toString("latin1", name, bytes.indexOf(0, name)),
					Number(bytes.readBigUInt64LE(entry + 8)),
				);
			}
		}
		at += size;
	}
	if (codeSignature === undefined) throw new Error("image has no LC_CODE_SIGNATURE");
	if (uuidOffset < 0) throw new Error("image has no LC_UUID");
	return {
		fileSize: bytes.length,
		segments,
		sections,
		symbols,
		uuidOffset,
		codeSignature,
	};
}

export function section(
	layout: ImageLayout,
	segment: string,
	name: string,
): ImageSection {
	const found = layout.sections.find((s) => s.segment === segment && s.name === name);
	if (found === undefined) throw new Error(`image has no ${segment},${name}`);
	return found;
}

export function symbolAddress(layout: ImageLayout, name: string): number {
	const address = layout.symbols.get(name);
	if (address === undefined) throw new Error(`image has no symbol ${name}`);
	return address;
}

export function fileOffsetOf(layout: ImageLayout, address: number): number {
	for (const segment of layout.segments) {
		if (address >= segment.address && address < segment.address + segment.fileSize) {
			return segment.fileOffset + (address - segment.address);
		}
	}
	throw new Error(`address 0x${address.toString(16)} is not file-backed`);
}

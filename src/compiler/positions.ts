import { NameEscape, PositionName, POSITIONS_END, validPositionRow } from "./abi.ts";
import type { PositionTable } from "./ir.ts";

/** Keeps the size of the next object section or record field a whole number of words. */
const ALIGNMENT = 4;

/**
 * A position table as the runtime reads it: a stream of numbers and names. A number has
 * six bits per byte, the lowest first, and `0x40` in every byte but its last.
 *
 * The table lies in the text after its family's code, where a patch of a development image
 * scans every word for calls and address computations to repair, and takes what follows the
 * last word that isn't zero as room for other families. So every byte stays below `0x80`,
 * since the top byte of an ARM64 `BL` or `ADRP` doesn't, and `POSITIONS_END` closes the table.
 *
 * Per row, the zigzag difference in column with the row before it, times two, plus one
 * when the line changed. In that case the column counts from zero, and the zigzag
 * difference in lines follows. The initializer bits belong to the column.
 *
 * After the rows, the number of names, and for each the distance of its row to that of the
 * previous name, times four, plus its `PositionName`. Then the name it continues (one more
 * than the index in this list, or zero for none), and the length and UTF-8 of what it adds.
 * `NameEscape.high` there gives the next byte its high bit, and `NameEscape.control` stands before
 * a byte that is itself one of the two.
 */
export function encodePositions({ rows, names }: PositionTable): Uint8Array {
	const bytes: Array<number> = [];
	if (rows.length === 0) return Uint8Array.from(bytes);
	const number = (value: number) => {
		for (; value > 0x3f; value >>>= 6) bytes.push((value & 0x3f) | 0x40);
		bytes.push(value);
	};
	const zigzag = (value: number) => ((value << 1) ^ (value >> 31)) >>> 0;
	let line = 0;
	let column = 0;
	for (let at = 0; at < rows.length; at += 2) {
		const moved = rows[at]! !== line;
		if (moved) column = 0;
		number(zigzag(rows[at + 1]! - column) * 2 + Number(moved));
		if (moved) number(zigzag(rows[at]! - line));
		line = rows[at]!;
		column = rows[at + 1]!;
	}

	number(names.length);
	const encoder = new TextEncoder();
	const known = new Map<string, number>();
	let previous = 0;
	names.forEach(({ row, kind, text: name }, index) => {
		// A name is often the one before a `.`, a `(` or a `[` with another end.
		let shared = name.length;
		while (shared > 0 && !known.has(name.slice(0, shared)))
			do shared--;
			while (shared > 0 && !".([?".includes(name[shared]!));
		const added = encoder.encode(name.slice(shared));
		const { length } = added;
		let escapes = 0;
		for (let at = 0; at < length; at++) if (isEscaped(added[at]!)) escapes++;
		number((row - previous) * 4 + kind);
		number(known.get(name.slice(0, shared)) ?? 0);
		number(length + escapes);
		for (let at = 0; at < length; at++) {
			const byte = added[at]!;
			if (isEscaped(byte)) bytes.push(byte > 0x7f ? NameEscape.high : NameEscape.control);
			bytes.push(byte & 0x7f);
		}
		previous = row;
		if (!known.has(name)) known.set(name, index + 1);
	});
	bytes.push(POSITIONS_END);
	while (bytes.length % ALIGNMENT !== 0) bytes.push(0);
	return Uint8Array.from(bytes);
}

/** Whether another byte precedes this one of a name. */
function isEscaped(byte: number): boolean {
	return byte > 0x7f || byte === NameEscape.high || byte === NameEscape.control;
}

/**
 * Checks that `bytes` hold a table of `count` rows and nothing after it, and that a patch
 * can't take them for code or for free room.
 */
export function verifyPositions(
	bytes: Uint8Array,
	count: number,
	fail: (message: string) => never,
): void {
	const { length: size } = bytes;
	for (let index = 0; index < size; index++)
		if (bytes[index]! > 0x7f) fail("a position table word can look like code");
	let at = 0;
	const number = () => {
		let value = 0;
		for (let shift = 0; ; shift += 6) {
			const byte = bytes[at++];
			if (byte === undefined || shift > 30)
				return fail("the position table is truncated");
			value |= (byte & 0x3f) << shift;
			if (byte < 0x40) return value >>> 0;
		}
	};
	const signed = (value: number) => (value >>> 1) ^ -(value & 1);
	let line = 0;
	let column = 0;
	for (let row = 0; row < count; row++) {
		const moved = number();
		if ((moved & 1) !== 0) {
			line += signed(number());
			column = 0;
		}
		column += signed(moved >>> 1);
		if (!validPositionRow(line, column)) fail(`position row ${row} is ${line}:${column}`);
	}
	if (count > 0) {
		const names = number();
		let row = 0;
		for (let name = 0; name < names; name++) {
			const place = number();
			row += place >>> 2;
			if (row >= count || (place & 3) > PositionName.private)
				fail(`name ${name} belongs to no position`);
			if (number() > name) fail(`name ${name} continues a later one`);
			const length = number();
			at += length;
		}
		if (bytes[at++] !== POSITIONS_END) fail("the position table has no end");
	}
	const left = bytes.length - at;
	if (left < 0 || left >= ALIGNMENT || bytes.subarray(at).some((byte) => byte !== 0))
		fail(`a position table of ${bytes.length} bytes ends at ${at}`);
}

import {
	NameEscape,
	PositionName,
	POSITIONS_END,
	ReturnKind,
	validPositionRow,
} from "./abi.ts";
import { WORDS_PER_BYTE } from "./frame-maps.ts";
import type { FrameMaps } from "./frame-maps.ts";
import type { PositionTable } from "./ir.ts";

/** Keeps the size of the next object section or record field a whole number of words. */
const ALIGNMENT = 4;

/**
 * Where the calls of a function return to, by ascending `offset` in its code. A trace that
 * finds such an address shows the entry of the position table there: one more than its row,
 * or zero for the function without a position. An address that isn't listed leaves the
 * function out.
 */
export interface ReturnPosition {
	readonly offset: number;
	readonly entry: number;
	/** Whether the call is a `new`, which its callee doesn't tell by itself. */
	readonly constructs: boolean;
	/** Whether the call is inside a loop that reaches a boundary poll. */
	readonly inLoop?: boolean;
	/** Whether a trace leaves the function out after all: only the collector needs the entry. */
	readonly hidden?: boolean;
	/** Which of the `FrameMaps` holds during the call. Without one every word may be needed. */
	readonly map?: number | undefined;
	/**
	 * Where a callee returns to instead when it leaves with an exception. After any other call
	 * the code itself looks whether there is one.
	 */
	readonly handler?: number | undefined;
	/** The handler never consumes the exception value. */
	readonly dropsException?: boolean | undefined;
}

/** The returns of a function, with the bytes that every offset is a multiple of. */
export interface ReturnTable {
	readonly returns: ReadonlyArray<ReturnPosition>;
	readonly unit: number;
	readonly maps?: FrameMaps | undefined;
}

const NO_RETURNS: ReturnTable = { returns: [], unit: 1 };

/**
 * A position table as the runtime reads it: a stream of numbers and names. A number has
 * six bits per byte, the lowest first, and `0x40` in every byte but its last.
 *
 * The table lies in the text after its family's code, where a patch of a development image
 * scans every word for calls and address computations to repair, and takes what follows the
 * last word that isn't zero as room for other families. So every byte stays below `0x80`,
 * since the top byte of an ARM64 `BL` or `ADRP` doesn't, and `POSITIONS_END` closes the table.
 *
 * It starts with how many bytes the returns take, and, if there are any, the units of code to
 * the handler that most of them share, or zero, times two, plus one when the `FrameMaps`
 * follow: the words, the number of maps, and each with its length. A return whose handler
 * drops the exception starts with zero. Per return follow the units of code since the one
 * before it, then the zigzag difference in entry with that one, times
 * eight, plus four for a call in a loop and its `ReturnKind`. An `other` or a `new`
 * has another number, for its handler: zero
 * for none, one for the shared one, or two more than the zigzag units of code from the return
 * to it. In a table with maps follows the one of the return, counted from one, or zero for
 * none, times two, plus one for a call that a trace doesn't show.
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
export function encodePositions(
	{ rows, names }: Pick<PositionTable, "rows" | "names">,
	returns: ReturnTable = NO_RETURNS,
): Uint8Array {
	const bytes: Array<number> = [];
	const listed = encodeReturns(returns);
	writeNumber(bytes, listed.length);
	for (const byte of listed) bytes.push(byte);
	if (rows.length > 0) {
		writeRows(bytes, rows);
		writeNames(bytes, names);
	}
	bytes.push(POSITIONS_END);
	while (bytes.length % ALIGNMENT !== 0) bytes.push(0);
	return Uint8Array.from(bytes);
}

function writeNumber(bytes: Array<number>, value: number): void {
	for (; value > 0x3f; value >>>= 6) bytes.push((value & 0x3f) | 0x40);
	bytes.push(value);
}

function zigzag(value: number): number {
	return ((value << 1) ^ (value >> 31)) >>> 0;
}

function encodeReturns({ returns, unit, maps }: ReturnTable): Array<number> {
	const bytes: Array<number> = [];
	if (returns.length === 0) return bytes;
	const shared = mostSharedHandler(returns);
	const hasMaps = maps !== undefined && maps.maps.length > 0;
	writeNumber(bytes, (shared / unit) * 2 + Number(hasMaps));
	if (hasMaps) {
		writeNumber(bytes, maps.words);
		writeNumber(bytes, maps.maps.length);
		for (const map of maps.maps) {
			writeNumber(bytes, map.length);
			for (const byte of map) bytes.push(byte);
		}
	}
	let after = 0;
	let shown = 0;
	for (const row of returns) {
		const { offset, constructs, handler, hidden = false, inLoop = false, map } = row;
		const entry = hidden ? shown : row.entry;
		const own = handler !== undefined && handler !== shared;
		const kind = constructs
			? ReturnKind.new
			: own
				? ReturnKind.other
				: handler === undefined
					? ReturnKind.plain
					: ReturnKind.shared;
		if (row.dropsException) writeNumber(bytes, 0);
		writeNumber(bytes, (offset - after) / unit);
		writeNumber(bytes, zigzag(entry - shown) * 8 + Number(inLoop) * 4 + kind);
		if (own) writeNumber(bytes, zigzag((handler - offset) / unit) + 2);
		else if (constructs) writeNumber(bytes, handler === undefined ? 0 : 1);
		if (hasMaps)
			writeNumber(bytes, (map === undefined ? 0 : map + 1) * 2 + Number(hidden));
		after = offset;
		shown = entry;
	}
	return bytes;
}

/** The handler of most returns, or zero, where a function has its entry. */
function mostSharedHandler(returns: ReadonlyArray<ReturnPosition>): number {
	const counts = new Map<number, number>();
	let shared = 0;
	for (const { handler } of returns) {
		if (handler === undefined) continue;
		const count = (counts.get(handler) ?? 0) + 1;
		counts.set(handler, count);
		if (count > (counts.get(shared) ?? 0)) shared = handler;
	}
	return shared;
}

function writeRows(bytes: Array<number>, rows: Int32Array): void {
	let line = 0;
	let column = 0;
	for (let at = 0; at < rows.length; at += 2) {
		const moved = rows[at]! !== line;
		if (moved) column = 0;
		writeNumber(bytes, zigzag(rows[at + 1]! - column) * 2 + Number(moved));
		if (moved) writeNumber(bytes, zigzag(rows[at]! - line));
		line = rows[at]!;
		column = rows[at + 1]!;
	}
}

function writeNames(bytes: Array<number>, names: PositionTable["names"]): void {
	writeNumber(bytes, names.length);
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
		writeNumber(bytes, (row - previous) * 4 + kind);
		writeNumber(bytes, known.get(name.slice(0, shared)) ?? 0);
		writeNumber(bytes, length + escapes);
		for (let at = 0; at < length; at++) {
			const byte = added[at]!;
			if (isEscaped(byte)) bytes.push(byte > 0x7f ? NameEscape.high : NameEscape.control);
			bytes.push(byte & 0x7f);
		}
		previous = row;
		if (!known.has(name)) known.set(name, index + 1);
	});
}

/** Whether another byte precedes this one of a name. */
function isEscaped(byte: number): boolean {
	return byte > 0x7f || byte === NameEscape.high || byte === NameEscape.control;
}

/**
 * Checks that `bytes` hold a table of `count` rows and nothing after it, and that a patch
 * can't take them for code or for free room. Returns what it lists of the function's calls,
 * with offsets in units of code.
 */
export function verifyPositions(
	bytes: Uint8Array,
	count: number,
	fail: (message: string) => never,
	frameSize = Infinity,
): ReadonlyArray<ReturnPosition> {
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
	const returns: Array<ReturnPosition> = [];
	const listed = number();
	const rowsAt = at + listed;
	const header = listed === 0 ? 0 : number();
	const shared = header >>> 1;
	let maps = 0;
	if ((header & 1) !== 0) {
		const words = number();
		if (words * 8 > frameSize) fail(`the maps have ${words} words of the frame`);
		maps = number();
		for (let map = 0; map < maps; map++) {
			const length = number();
			at += length;
			if (at > rowsAt || length > Math.ceil(words / WORDS_PER_BYTE))
				fail(`map ${map} is longer than ${words} words`);
			const last = length * WORDS_PER_BYTE - words;
			if (length > 0 && last > 0 && bytes[at - 1]! >>> (WORDS_PER_BYTE - last) !== 0)
				fail(`map ${map} has more than ${words} words`);
		}
	}
	for (let offset = 0, entry = 0; at < rowsAt;) {
		const first = number();
		const dropsException = first === 0;
		const distance = dropsException ? number() : first;
		const moved = number();
		const kind = moved & 3;
		offset += distance;
		entry += signed(moved >>> 3);
		if (distance === 0) fail(`two calls return to ${offset}`);
		if (entry < 0 || entry > count)
			fail(`the call that returns to ${offset} has entry ${entry} of ${count}`);
		const from = kind === ReturnKind.other || kind === ReturnKind.new ? number() : kind;
		const handler =
			from === 0 ? undefined : from === 1 ? shared : offset + signed(from - 2);
		if (handler !== undefined && handler <= 0)
			fail(`the call that returns to ${offset} has a handler at ${handler}`);
		if (dropsException && (handler === undefined || kind === ReturnKind.new))
			fail(`the call that returns to ${offset} cannot drop its exception`);
		const place = maps === 0 ? 0 : number();
		const map = (place >>> 1) - 1;
		const hidden = (place & 1) !== 0;
		if (map >= maps || (hidden && (map < 0 || (moved & ~4) !== 0)))
			fail(`the call that returns to ${offset} has map ${map} of ${maps}`);
		returns.push({
			offset,
			entry,
			constructs: kind === ReturnKind.new,
			...((moved & 4) !== 0 && { inLoop: true }),
			...(dropsException && { dropsException }),
			hidden,
			map: map < 0 ? undefined : map,
			handler,
		});
	}
	if (at !== rowsAt) fail(`${listed} bytes of returns end at ${at}`);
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
	}
	if (bytes[at++] !== POSITIONS_END) fail("the position table has no end");
	const left = bytes.length - at;
	if (left < 0 || left >= ALIGNMENT || bytes.subarray(at).some((byte) => byte !== 0))
		fail(`a position table of ${bytes.length} bytes ends at ${at}`);
	return returns;
}

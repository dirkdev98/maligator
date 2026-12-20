import {
	LITERAL_ENTRY_SIZE,
	LITERAL_HEADER_SIZE,
	LiteralKind,
	NAME_SIZE,
	SITE_SIZE,
} from "./abi.ts";
import { MATH_INTRINSICS, Op } from "./ir.ts";
import type { FamilyIr } from "./ir.ts";

/**
 * The site section of a family, in the layout of `mal_poc.h`: one `MalPocSite` per
 * named access, two per `MathCall` for its fallback's reads of `Math` and the member,
 * one `MalPocLiteral` per object literal, one `MalPocName` per string, then each
 * distinct name's UTF-8 bytes once. Every cache word starts zero; a name row points
 * at its bytes by an offset from itself, so the section needs no relocations.
 * `offsets` maps each operation that has a row to the offset of its first.
 */
export function layoutSites(ir: FamilyIr): {
	bytes: Uint8Array;
	offsets: ReadonlyMap<number, number>;
} {
	const offsets = new Map<number, number>();
	const names: Array<{ row: number; name: string }> = [];
	let size = 0;
	for (let index = 0; index < ir.length; index++) {
		const op = ir.op[index]!;
		if (
			op === Op.Global ||
			op === Op.SetGlobal ||
			op === Op.GetNamed ||
			op === Op.SetNamed
		) {
			offsets.set(index, size);
			names.push({
				row: size,
				name: ir.names[
					op === Op.GetNamed || op === Op.SetNamed ? ir.b[index]! : ir.a[index]!
				]!,
			});
			size += SITE_SIZE;
		} else if (op === Op.MathCall) {
			offsets.set(index, size);
			names.push(
				{ row: size, name: "Math" },
				{ row: size + SITE_SIZE, name: MATH_INTRINSICS[ir.a[index]!]!.name },
			);
			size += 2 * SITE_SIZE;
		}
	}
	const literals: Array<{ row: number; index: number }> = [];
	for (let index = 0; index < ir.length; index++) {
		if (ir.op[index] !== Op.Object) continue;
		offsets.set(index, size);
		literals.push({ row: size, index });
		const literal = ir.literals[ir.a[index]!]!;
		literal.forEach((property, entry) => {
			if (property.kind !== "prototype")
				names.push({
					row: size + LITERAL_HEADER_SIZE + entry * LITERAL_ENTRY_SIZE,
					name: property.name,
				});
		});
		size += LITERAL_HEADER_SIZE + literal.length * LITERAL_ENTRY_SIZE;
	}
	// One row per distinct string: the row caches the interned string, which every
	// operation producing that text may share.
	const strings = new Map<string, number>();
	for (let index = 0; index < ir.length; index++) {
		if (ir.op[index] !== Op.String) continue;
		const text = ir.names[ir.a[index]!]!;
		let row = strings.get(text);
		if (row === undefined) {
			row = size;
			strings.set(text, row);
			names.push({ row, name: text });
			size += NAME_SIZE;
		}
		offsets.set(index, row);
	}
	if (size === 0) return { bytes: new Uint8Array(0), offsets };

	const encoder = new TextEncoder();
	const pool = new Map<string, { at: number; bytes: Uint8Array }>();
	let poolSize = size;
	for (const { name } of names) {
		if (pool.has(name)) continue;
		const bytes = encoder.encode(name);
		pool.set(name, { at: poolSize, bytes });
		poolSize += bytes.length;
	}
	const bytes = new Uint8Array(Math.ceil(poolSize / 8) * 8);
	const view = new DataView(bytes.buffer);
	for (const { at, bytes: text } of pool.values()) bytes.set(text, at);
	for (const { row, name } of names) {
		const text = pool.get(name)!;
		view.setInt32(row + 8, text.at - row, true);
		view.setInt32(row + 12, text.bytes.length, true);
	}
	for (const { row, index } of literals) {
		const literal = ir.literals[ir.a[index]!]!;
		view.setInt32(row, literal.length, true);
		literal.forEach((property, entry) => {
			view.setInt32(
				row + LITERAL_HEADER_SIZE + entry * LITERAL_ENTRY_SIZE + NAME_SIZE,
				LiteralKind[property.kind],
				true,
			);
		});
	}
	return { bytes, offsets };
}

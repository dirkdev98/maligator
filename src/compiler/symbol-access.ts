import {
	captureKinds,
	cellKinds,
	CONTEXT_FIXED_SYMBOL,
	isSettledCell,
	Op,
} from "./ir.ts";
import type { FamilyIr } from "./ir.ts";
import { Type } from "./value-types.ts";

/** A key that a binding or closure capture supplies for a named field site. */
export function fixedSymbolKey(ir: FamilyIr, key: number): boolean {
	if (ir.op[key] === Op.PropertyKey) key = ir.b[key]!;
	switch (ir.op[key]) {
		case Op.ModuleRead:
			return (
				isSettledCell(ir.c[key]!) &&
				(cellKinds(ir.c[key]!) & ~Type.undefined) === Type.symbol
			);
		case Op.CaptureRead:
			return captureKinds(ir.c[key]!) === Type.symbol;
		case Op.Runtime:
			return ((ir.contextKinds?.get(key) ?? 0) & CONTEXT_FIXED_SYMBOL) !== 0;
		default:
			return false;
	}
}

/**
 * Whether a read of `object[key]` likely finds the same symbol whenever it runs, so that its site
 * can keep the key with what it found. A method that reads `this[kState]` often has the symbol
 * from another module, of which nothing is known here. Any other key takes the runtime.
 */
export function likelySymbolKey(ir: FamilyIr, object: number, key: number): boolean {
	return (
		fixedSymbolKey(ir, key) ||
		(ir.op[object] === Op.This &&
			ir.op[key] === Op.CaptureRead &&
			(captureKinds(ir.c[key]!) & Type.symbol) !== 0)
	);
}

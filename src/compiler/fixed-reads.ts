import { captureKinds, Op, READ_CONTEXT } from "./ir.ts";
import type { FamilyIr } from "./ir.ts";
import { Type } from "./value-types.ts";

/**
 * Whether the `GetNamed` at `read` most likely reads one object each time, which the program
 * doesn't change any more: a value that closures share, a built-in, or the prototype of one.
 * Its site then has a second row, with that object and what the read gave. The runtime clears
 * that when the object or one of its prototypes changes, so a compare of the object is all
 * that code needs.
 */
export function readsFixedObject(ir: FamilyIr, read: number): boolean {
	return (
		ir.op[read] === Op.GetNamed &&
		ir.c[read]! >= 0 &&
		ir.names[ir.b[read]!] !== "length" &&
		isFixedObject(ir, ir.a[read]!)
	);
}

function isFixedObject(ir: FamilyIr, value: number): boolean {
	switch (ir.op[value]) {
		case Op.CaptureRead:
			return (captureKinds(ir.c[value]!) & Type.object) !== 0;
		case Op.Global:
		case Op.ModuleRead:
			return true;
		case Op.Runtime:
			return ir.a[value] === READ_CONTEXT;
		case Op.GetNamed:
			return ir.names[ir.b[value]!] === "prototype" && isFixedObject(ir, ir.a[value]!);
		default:
			return false;
	}
}

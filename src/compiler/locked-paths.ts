import { capturesLockedFunction, isLockedCell, Op } from "./ir.ts";
import type { FamilyIr, Graph } from "./ir.ts";
import { lockedMemberPath, lockedPathKind } from "./locked-write-policy.ts";

type Reads = Pick<FamilyIr | Graph, "op" | "a" | "b" | "c" | "names" | "fixedBuiltins">;

/** What every function gets from `Function.prototype` to call it by. */
const CALLS: ReadonlySet<string> = new Set(["call", "apply", "bind"]);

/** The `typeof` of a read that always gives the same built-in, which has no effect either. */
export function lockedKind(ir: Reads, value: number): ReturnType<typeof lockedPathKind> {
	return ir.fixedBuiltins ? lockedPathKind(lockedPath(ir, value)) : undefined;
}

/** Whether a value is always the same built-in function, which has no property of the program. */
export function isLockedFunction(ir: Reads, value: number): boolean {
	const op = ir.op[value];
	if (op === Op.CaptureRead || op === Op.ClosureRead)
		return ir.fixedBuiltins === true && capturesLockedFunction(ir.c[value]!);
	if (op === Op.ModuleRead)
		return ir.fixedBuiltins === true && isLockedCell(ir.c[value]!);
	return lockedKind(ir, value) === "function";
}

function lockedPath(ir: Reads, value: number): string | undefined {
	const op = ir.op[value];
	if (op === Op.Global) return lockedMemberPath("globalThis", ir.names[ir.a[value]!]);
	if (op !== Op.GetNamed) return undefined;
	const object = ir.a[value]!;
	const name = ir.names[ir.b[value]!]!;
	if (CALLS.has(name) && isLockedFunction(ir, object))
		return `Function.prototype.${name}`;
	const from = ir.op[object];
	return from === Op.Global || from === Op.GetNamed
		? lockedMemberPath(lockedPath(ir, object), name)
		: undefined;
}

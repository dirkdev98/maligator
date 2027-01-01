import { COMMONJS_WRAPPER } from "./graph.ts";
import {
	FamilyFlag,
	hasFamilyFlag,
	Op,
	REGISTER_ARGUMENTS,
	returnedFields,
} from "./ir.ts";
import type { FamilyIr } from "./ir.ts";

/** The frame inputs used by the shared body of both entries. */
export interface DirectEntry {
	/** A bit for each parameter the declaration may read. */
	readonly parameters: number;
	readonly receiver: boolean;
	readonly environment: boolean;
	/**
	 * The kept layout that its receiver most likely has. A caller that knows the object to have it
	 * passes the address of that in the register of the callee, and otherwise something negative,
	 * which a function is as well.
	 */
	readonly receives?: string;
}

/** The entry behind the test of how many arguments came, which ends in a branch to the adapter. */
export const ARM64_DIRECT_ENTRY = 8;
export const X64_DIRECT_ENTRY = 9;

/** Facts about incoming bindings must survive linking and copying into this family. */
export function directEntryOf(ir: FamilyIr): DirectEntry | undefined {
	if (
		ir.name === COMMONJS_WRAPPER ||
		ir.async ||
		ir.generator ||
		ir.classConstructor !== undefined ||
		ir.signature !== undefined ||
		ir.kind === "module" ||
		ir.op[0] === Op.Resuming ||
		hasFamilyFlag(ir, FamilyFlag.rest) ||
		hasFamilyFlag(ir, FamilyFlag.invocation) ||
		returnedFields(ir) !== 0
	)
		return undefined;
	let parameters = 0;
	for (let at = ir.op.indexOf(Op.Param); at >= 0; at = ir.op.indexOf(Op.Param, at + 1)) {
		const parameter = ir.a[at]!;
		if (parameter >= REGISTER_ARGUMENTS) return undefined;
		parameters |= 1 << parameter;
	}
	return {
		parameters,
		receiver: ir.op.includes(Op.This),
		environment: hasFamilyFlag(ir, FamilyFlag.captureReads),
	};
}

export function checkDirectEntry(ir: FamilyIr, entry: DirectEntry): void {
	const lowered = directEntryOf(ir);
	if (
		lowered === undefined ||
		(lowered.parameters & ~entry.parameters) !== 0 ||
		(lowered.receiver && !entry.receiver) ||
		(lowered.environment && !entry.environment)
	)
		throw new Error(
			`${ir.name}: linked body reads an input outside its direct entry (${JSON.stringify({ entry, lowered })})`,
		);
}

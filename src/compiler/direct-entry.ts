import { COMMONJS_WRAPPER } from "./graph.ts";
import {
	FamilyFlag,
	hasFamilyFlag,
	Op,
	parametersOf,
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
}

/** The entry after the checked adapter's initial branches. */
export const ARM64_DIRECT_ENTRY = 12;
export const X64_DIRECT_ENTRY = 9;

function parameterMask(ir: FamilyIr): number {
	return parametersOf(ir).reduce((mask, value) => mask | (1 << ir.a[value]!), 0);
}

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
		returnedFields(ir) !== 0 ||
		parametersOf(ir).some((value) => ir.a[value]! >= REGISTER_ARGUMENTS)
	)
		return undefined;
	return {
		parameters: parameterMask(ir),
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

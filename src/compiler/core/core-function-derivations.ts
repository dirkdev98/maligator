import type { CoreFunctionId } from "./core-ir.ts";
import type { CoreProgram } from "./core-store.ts";

/**
 * How an optimizer-created function was made from a constructed one. A saved record
 * of the created function names it by its target's origin plus this description, so
 * the record restores only onto a function made the same way from the same target.
 * Functions are named by ID within the creating program; record symbols translate
 * them into origins.
 */
export interface CoreFunctionDerivation {
	/** A closure lifted into a helper that takes the slots it read as trailing parameters. */
	readonly kind: "lifted-captures";
	readonly target: CoreFunctionId;
	readonly owner: CoreFunctionId;
	/** The owner's captured slots, in the helper's parameter order. */
	readonly slots: ReadonlyArray<number>;
}

const derivations = new WeakMap<
	CoreProgram,
	Map<CoreFunctionId, CoreFunctionDerivation>
>();

export function recordCoreFunctionDerivation(
	program: CoreProgram,
	created: CoreFunctionId,
	derivation: CoreFunctionDerivation,
): void {
	let functions = derivations.get(program);
	if (functions === undefined)
		derivations.set(
			program,
			(functions = new Map<CoreFunctionId, CoreFunctionDerivation>()),
		);
	functions.set(created, derivation);
}

export function coreFunctionDerivations(
	program: CoreProgram,
): ReadonlyMap<CoreFunctionId, CoreFunctionDerivation> {
	return derivations.get(program) ?? new Map();
}

import type { CoreEditor } from "./core-editor.ts";
import type { CoreFactId, CoreInstructionId } from "./core-ir.ts";
import type { CoreFunctionStore } from "./core-store.ts";

export function removeInstructionAndOwnedProof(
	editor: CoreEditor,
	fn: CoreFunctionStore,
	instruction: CoreInstructionId,
): void {
	const proof = fn.instructionEffectRefinement(instruction)?.proof;
	editor.removeInstruction(instruction);
	removeUnsharedProof(editor, fn, proof);
}

export function removeUnsharedProof(
	editor: CoreEditor,
	fn: CoreFunctionStore,
	proof: CoreFactId | undefined,
): void {
	if (proof === undefined || !fn.isFactLive(proof)) return;
	const shared = [...fn.instructionIds()].some(
		(candidate) =>
			fn.instructionKind(candidate) === "operation" &&
			fn.instructionEffectRefinement(candidate)?.proof === proof,
	);
	if (!shared) editor.removeFact(proof);
}

/** Removes many instructions with one scan for proofs that other instructions still share. */
export function removeInstructionsAndOwnedProofs(
	editor: CoreEditor,
	fn: CoreFunctionStore,
	instructions: Iterable<CoreInstructionId>,
): void {
	const proofs = new Set<CoreFactId>();
	for (const instruction of instructions) {
		const proof = fn.instructionEffectRefinement(instruction)?.proof;
		if (proof !== undefined) proofs.add(proof);
		editor.removeInstruction(instruction);
	}
	removeUnsharedProofs(editor, fn, proofs);
}

/** Removes the proofs no remaining operation's effect refinement cites, in one scan. */
export function removeUnsharedProofs(
	editor: CoreEditor,
	fn: CoreFunctionStore,
	proofs: ReadonlySet<CoreFactId>,
): void {
	if (proofs.size === 0) return;
	const orphaned = new Set(proofs);
	for (const candidate of fn.instructionIds()) {
		if (fn.instructionKind(candidate) !== "operation") continue;
		const proof = fn.instructionEffectRefinement(candidate)?.proof;
		if (proof !== undefined) orphaned.delete(proof);
	}
	for (const proof of orphaned) if (fn.isFactLive(proof)) editor.removeFact(proof);
}

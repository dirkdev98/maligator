import type { CoreClassLayout } from "./core-class-layouts.ts";
import type { CoreInstructionId, CoreValueId } from "./core-ir.ts";
import { coreInstructionId } from "./core-ir.ts";
import * as Op from "./core-opcode-ids.ts";
import type { CoreFunctionStore } from "./core-store.ts";

/** The runtime's MAL_SHAPE_MAX_INLINE_SLOTS: a shaped slot index fits in a u8. */
export const CORE_MAX_SHAPED_OBJECT_SLOTS = 255;

function rootDefinition(
	fn: CoreFunctionStore,
	input: CoreValueId,
): CoreInstructionId | undefined {
	const seen = new Set<CoreValueId>();
	let value = input;
	while (!seen.has(value) && fn.kernel.valueDefinitionKind(value) === 1) {
		seen.add(value);
		const definition = coreInstructionId(fn.kernel.valueDefinitionOwner(value));
		if (fn.instructionOpcode(definition) !== Op.move) return definition;
		if (fn.kernel.instructionOperandCount(definition) !== 1) return undefined;
		value = fn.kernel.operandAt(fn.kernel.instructionOperandStart(definition));
	}
	return undefined;
}

/** The allocation capacity for this body and any statically known heritage. */
export function coreConstructorSlotReserve(
	fn: CoreFunctionStore,
	parent?: CoreClassLayout,
): number {
	if (
		fn.isGenerator ||
		fn.isAsync ||
		(!fn.metadata.isClassConstructor && !fn.metadata.hasPrototype)
	)
		return 0;
	const keys = new Set<number>();
	// Private elements share the instance's shape slots; each install names a distinct element.
	let privateElements = 0;
	for (const instruction of fn.instructionIds()) {
		const opcode = fn.instructionCode(instruction) | 0;
		if (opcode < 0) continue;
		if (
			opcode !== Op.storePropertyStatic &&
			opcode !== Op.storeProperty &&
			opcode !== Op.defineProperty &&
			opcode !== Op.definePrivate &&
			opcode !== Op.initPrivateFields
		)
			continue;
		const operandStart = fn.kernel.instructionOperandStart(instruction);
		const receiver = fn.kernel.operandAt(operandStart);
		const receiverDefinition = rootDefinition(fn, receiver);
		if (
			receiverDefinition === undefined ||
			fn.instructionOpcode(receiverDefinition) !== Op.loadThis
		)
			continue;
		if (opcode === Op.definePrivate) {
			privateElements++;
			continue;
		}
		if (opcode === Op.initPrivateFields) {
			privateElements += fn.kernel.instructionOperandCount(instruction) - 1;
			continue;
		}
		if (opcode === Op.storePropertyStatic) {
			const stringIndex = fn.instructionAttributes(instruction).stringIndex;
			if (typeof stringIndex === "number") keys.add(stringIndex);
			continue;
		}
		const key = fn.kernel.operandAt(operandStart + 1);
		const definition = rootDefinition(fn, key);
		if (definition === undefined || fn.instructionOpcode(definition) !== Op.createString)
			continue;
		const stringIndex = fn.instructionAttributes(definition).stringIndex;
		if (typeof stringIndex === "number") keys.add(stringIndex);
	}
	for (const key of parent?.keys ?? []) {
		if (!key.private) keys.delete(key.index);
	}
	return Math.min(
		(parent?.slotReserve ?? 0) + keys.size + privateElements,
		CORE_MAX_SHAPED_OBJECT_SLOTS,
	);
}

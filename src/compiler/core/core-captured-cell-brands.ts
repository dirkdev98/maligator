import { unconfinedDynamicCode } from "../shared/compiler-facts.ts";
import { coreClosedCapturedValueSlots } from "./core-compilation.ts";
import type { CoreCompilationContext } from "./core-compilation.ts";
import type { CoreExactHeapBrand } from "./core-heap-brands.ts";
import { analyzeCoreValueClasses } from "./core-ir-value-classes.ts";
import { coreInstructionId } from "./core-ir.ts";
import type { CoreOpcodeId, CoreValueId } from "./core-ir.ts";
import * as Op from "./core-opcode-ids.ts";
import type { CoreFunctionStore, CoreProgram } from "./core-store.ts";

function isEmptyInitialization(fn: CoreFunctionStore, value: CoreValueId): boolean {
	for (let depth = 0; depth < 16; depth++) {
		if (fn.kernel.valueDefinitionKind(value) !== 1) return false;
		const instruction = coreInstructionId(fn.kernel.valueDefinitionOwner(value));
		const opcode = fn.instructionOpcode(instruction) | 0;
		if (opcode === Op.createEmpty) return true;
		if (opcode !== Op.move) return false;
		value = fn.kernel.operandAt(fn.kernel.instructionOperandStart(instruction));
	}
	return false;
}

/**
 * Stable brands of the values stored in captured cells whose every write is a Core
 * `storeCaptured`. The TDZ marker and the `undefined` a cell starts with are not heap
 * values, so a brand holds only for reads proven to follow initialization. Unconfined
 * run-time code and `with` scopes could write a cell without a Core store, and
 * private-name slots are written by their creation instead.
 */
export function analyzeCoreCapturedCellBrands(
	program: CoreProgram,
	context: CoreCompilationContext,
): ReadonlyMap<string, CoreExactHeapBrand> {
	if (unconfinedDynamicCode(context.facts)) return new Map();
	const eligible = new Set(
		coreClosedCapturedValueSlots(program, context).map(
			(slot) => `${slot.owner}:${slot.index}`,
		),
	);
	if (eligible.size === 0) return new Map();
	const brands = new Map<string, CoreExactHeapBrand | null>();
	for (const id of program.functionIds()) {
		const fn = program.function(id);
		const sites = fn.opcodeSites();
		for (const opcode of sites.opcodes)
			if (fn.registry.byId(opcode).opcode.startsWith("with")) return new Map();
		let classes: ReturnType<typeof analyzeCoreValueClasses> | undefined;
		for (const instruction of sites.instructions([
			Op.createPrivateNames as CoreOpcodeId,
			Op.storeCaptured as CoreOpcodeId,
		])) {
			const attributes = fn.instructionAttributes(instruction);
			if ((fn.instructionCode(instruction) | 0) === Op.createPrivateNames) {
				for (const index of attributes.capturedIndices as ReadonlyArray<number>)
					brands.set(`${attributes.functionIndex as number}:${index}`, null);
				continue;
			}
			const cell = `${attributes.functionIndex as number}:${attributes.index as number}`;
			if (!eligible.has(cell) || fn.kernel.instructionOperandCount(instruction) === 0)
				continue;
			const value = fn.kernel.operandAt(fn.kernel.instructionOperandStart(instruction));
			if (isEmptyInitialization(fn, value)) continue;
			classes ??= analyzeCoreValueClasses(program, id, context);
			const brand = classes.exactHeapBrand(value) ?? null;
			brands.set(cell, brands.has(cell) && brands.get(cell) !== brand ? null : brand);
		}
	}
	const known = new Map<string, CoreExactHeapBrand>();
	for (const [cell, brand] of brands) if (brand !== null) known.set(cell, brand);
	return known;
}

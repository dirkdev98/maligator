import { coreInstructionId } from "./core-ir.ts";
import type { CoreBlockId, CoreInstructionId, CoreValueId } from "./core-ir.ts";
import * as Op from "./core-opcode-ids.ts";
import type { CoreFunctionStore, CoreProgram } from "./core-store.ts";

const PRIVATE_RESULT_USE_BUDGET = 64;

type CorePrivateResultRead = {
	readonly instruction: CoreInstructionId;
	readonly block: CoreBlockId;
} & (
	| { readonly kind: "property"; readonly stringIndex: number }
	| { readonly kind: "index"; readonly key: CoreValueId }
);

/**
 * Follow the SSA result and its identity moves. An edge carrying the object
 * would require proving the identity at the receiving block parameter.
 */
export function corePrivateResultReads(
	fn: CoreFunctionStore,
	result: CoreValueId,
): ReadonlyArray<CorePrivateResultRead> | undefined {
	const kernel = fn.kernel;
	const values = [result];
	const reads: Array<CorePrivateResultRead> = [];
	let budget = PRIVATE_RESULT_USE_BUDGET;
	for (let index = 0; index < values.length; index++) {
		const value = values[index]!;
		if (kernel.valueHandlerUseCount(value) !== 0) return undefined;
		for (let use = kernel.valueFirstUse(value); use >= 0; use = kernel.useNext(use)) {
			if (--budget < 0) return undefined;
			if (kernel.useLive(use) === 0) continue;
			const instruction = coreInstructionId(kernel.useInstruction(use));
			const opcode = fn.instructionCode(instruction);
			if (kernel.useOperand(use) !== 0 || opcode < 0) return undefined;
			if (opcode === Op.move) {
				values.push(kernel.resultAt(kernel.instructionResultStart(instruction)));
				continue;
			}
			if (opcode === Op.throwIfTdz || opcode === Op.rootUse) continue;
			const block = fn.instructionBlock(instruction);
			if (opcode === Op.loadPropertyStatic) {
				const { stringIndex } = fn.instructionAttributes(instruction);
				if (typeof stringIndex !== "number") return undefined;
				reads.push({ kind: "property", instruction, block, stringIndex });
			} else if (opcode === Op.loadProperty) {
				const key = kernel.operandAt(kernel.instructionOperandStart(instruction) + 1);
				reads.push({ kind: "index", instruction, block, key });
			} else return undefined;
		}
	}
	return reads;
}

/**
 * The producer can project a private array's length once its caller has
 * accounted for any private initialization store.
 */
export function coreArrayResultLengthRead(
	program: CoreProgram,
	fn: CoreFunctionStore,
	result: CoreValueId,
	initialization?: CoreInstructionId,
): CoreInstructionId | undefined {
	return privateResultPropertyRead(program, fn, result, "length", initialization);
}

function privateResultPropertyRead(
	program: CoreProgram,
	fn: CoreFunctionStore,
	result: CoreValueId,
	property: "length" | "size" | "byteLength",
	initialization?: CoreInstructionId,
): CoreInstructionId | undefined {
	if (
		fn.valueUseCount(result) !== (initialization === undefined ? 1 : 2) ||
		fn.kernel.valueHandlerUseCount(result) !== 0
	)
		return undefined;
	let read: CoreInstructionId | undefined;
	for (
		let use = fn.kernel.valueFirstUse(result);
		use >= 0;
		use = fn.kernel.useNext(use)
	) {
		if (fn.kernel.useLive(use) === 0) continue;
		const instruction = coreInstructionId(fn.kernel.useInstruction(use));
		if (instruction !== initialization) read = instruction;
	}
	if (
		read === undefined ||
		fn.instructionKind(read) !== "operation" ||
		fn.instructionOpcodeName(read) !== "loadPropertyStatic" ||
		fn.kernel.operandAt(fn.kernel.instructionOperandStart(read)) !== result
	)
		return undefined;
	const key = fn.instructionAttributes(read).stringIndex;
	return typeof key === "number" && program.stringConstantText(key) === property
		? read
		: undefined;
}

export function adjacentCoreArrayResultLengthRead(
	program: CoreProgram,
	fn: CoreFunctionStore,
	producer: CoreInstructionId,
	result: CoreValueId,
): CoreInstructionId | undefined {
	const read = coreArrayResultLengthRead(program, fn, result);
	return read === fn.instructionNext(producer) ? read : undefined;
}

export function adjacentCoreCollectionResultSizeRead(
	program: CoreProgram,
	fn: CoreFunctionStore,
	producer: CoreInstructionId,
	result: CoreValueId,
): CoreInstructionId | undefined {
	const read = privateResultPropertyRead(program, fn, result, "size");
	return read === fn.instructionNext(producer) ? read : undefined;
}

export function adjacentCoreTypedArrayResultExtentRead(
	program: CoreProgram,
	fn: CoreFunctionStore,
	producer: CoreInstructionId,
	result: CoreValueId,
	property: "byteLength" | "length",
): CoreInstructionId | undefined {
	const read = privateResultPropertyRead(program, fn, result, property);
	return read === fn.instructionNext(producer) ? read : undefined;
}

export function adjacentCoreTypedArrayResultExtentPair(
	program: CoreProgram,
	fn: CoreFunctionStore,
	producer: CoreInstructionId,
	result: CoreValueId,
):
	| { length: CoreInstructionId; byteLength: CoreInstructionId; last: CoreInstructionId }
	| undefined {
	if (fn.valueUseCount(result) !== 2) return undefined;
	const first = fn.instructionNext(producer);
	const last = first === undefined ? undefined : fn.instructionNext(first);
	if (
		first === undefined ||
		last === undefined ||
		fn.instructionCode(first) !== Op.loadPropertyStatic ||
		fn.instructionCode(last) !== Op.loadPropertyStatic
	)
		return undefined;
	const reads = corePrivateResultReads(fn, result);
	if (reads?.length !== 2) return undefined;
	let length: CoreInstructionId | undefined;
	let byteLength: CoreInstructionId | undefined;
	for (const read of reads) {
		if (
			read.kind !== "property" ||
			(read.instruction !== first && read.instruction !== last)
		)
			return undefined;
		const attributes = fn.instructionAttributes(read.instruction);
		if (attributes.knownOwnSlot !== undefined || attributes.exactOwnSlot !== undefined)
			return undefined;
		const name = program.stringConstantText(read.stringIndex);
		if (name === "length") length = read.instruction;
		if (name === "byteLength") byteLength = read.instruction;
	}
	// Any intervening operation could change a getter on the result's prototype.
	return length === undefined || byteLength === undefined
		? undefined
		: { length, byteLength, last };
}

export function corePrivateResultMethodCall(
	fn: CoreFunctionStore,
	producer: CoreInstructionId,
	result: CoreValueId,
	canMoveAcross: (site: CoreInstructionId) => boolean,
): { lookup: CoreInstructionId; call: CoreInstructionId } | undefined {
	if (fn.valueUseCount(result) !== 2 || fn.kernel.valueHandlerUseCount(result) !== 0)
		return undefined;
	const lookup = fn.instructionNext(producer);
	if (
		lookup === undefined ||
		fn.instructionOpcodeName(lookup) !== "loadPropertyStatic" ||
		fn.kernel.operandAt(fn.kernel.instructionOperandStart(lookup)) !== result
	)
		return undefined;
	const callee = fn.kernel.resultAt(fn.kernel.instructionResultStart(lookup));
	if (fn.valueUseCount(callee) !== 1 || fn.kernel.valueHandlerUseCount(callee) !== 0)
		return undefined;
	// Construction and method lookup must precede any observable argument evaluation.
	for (
		let site = fn.instructionNext(lookup);
		site !== undefined;
		site = fn.instructionNext(site)
	) {
		const operands = fn.kernel.instructionOperandStart(site);
		if (
			fn.instructionOpcodeName(site) === "call" &&
			fn.kernel.operandAt(operands) === callee &&
			fn.kernel.operandAt(operands + 1) === result
		)
			return { lookup, call: site };
		const effects =
			fn.instructionEffectRefinement(site)?.effects ??
			fn.registry.byId(fn.instructionOpcode(site)).effects;
		if (
			(effects.mayThrow ||
				effects.maySuspend ||
				effects.mayGc ||
				effects.callsUserCode ||
				effects.reads.length !== 0 ||
				effects.writes.length !== 0) &&
			!canMoveAcross(site)
		)
			return undefined;
	}
	return undefined;
}

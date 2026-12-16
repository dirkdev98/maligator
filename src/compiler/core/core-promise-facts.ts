import {
	COMPILER_VALUE_KIND_OBJECT,
	COMPILER_VALUE_KIND_TOP,
} from "../shared/compiler-value-kinds.ts";
import { primordialNodeAt } from "../shared/primordial-catalog.ts";
import type { CoreControlFlow } from "./core-ir-control-flow.ts";
import { coreInstructionId } from "./core-ir.ts";
import type { CoreInstructionId, CoreValueId } from "./core-ir.ts";
import * as Op from "./core-opcode-ids.ts";
import { coreTerminatorAliasParameter } from "./core-record-value-kinds.ts";
import { CORE_TERMINATOR_CODES } from "./core-store.ts";
import type { CoreFunctionStore, CoreProgram } from "./core-store.ts";

// The low bits bound the raw payload of a private intrinsic Promise. The high
// bit admits other objects, whose constructor and then behavior is unknown.
const UNPROVEN_PROMISE = 1 << 9;
export const CORE_UNKNOWN_PROMISE = COMPILER_VALUE_KIND_TOP | UNPROVEN_PROMISE;
export type CorePromiseArgumentUse = "borrowed" | "possibly-returned";

function primordialName(fn: CoreFunctionStore, value: CoreValueId): unknown {
	if (fn.kernel.valueDefinitionKind(value) !== 1) return undefined;
	const instruction = coreInstructionId(fn.kernel.valueDefinitionOwner(value));
	const attributes = fn.instructionAttributes(instruction);
	switch (fn.instructionOpcode(instruction)) {
		case Op.loadIntrinsic:
			return attributes.intrinsic;
		case Op.loadPrimordial:
			return primordialNodeAt(attributes.nodeIndex as number)?.[0];
		default:
			return undefined;
	}
}

export function coreIntrinsicPromiseStaticCall(
	fn: CoreFunctionStore,
	instruction: CoreInstructionId,
):
	| {
			readonly operation: string;
			readonly firstArgument: CoreValueId | undefined;
			readonly fixedInputs?: ReadonlyArray<CoreValueId>;
	  }
	| undefined {
	const opcode = fn.instructionOpcode(instruction) | 0;
	if (opcode !== Op.callKnown && opcode !== Op.call) return undefined;
	const attributes = fn.instructionAttributes(instruction);
	if (attributes.construct || attributes.argumentMode !== undefined) return undefined;
	const start = fn.kernel.instructionOperandStart(instruction);
	const receiverIndex = opcode === Op.callKnown ? 0 : 1;
	const receiver = fn.kernel.operandAt(start + receiverIndex);
	if (primordialName(fn, receiver) !== "Promise") return undefined;
	if (
		opcode === Op.call &&
		primordialName(fn, fn.kernel.operandAt(start)) === "__promiseAllFixed" &&
		fn.kernel.instructionOperandCount(instruction) >= 3
	) {
		const target = primordialName(fn, fn.kernel.operandAt(start + 2));
		if (target === "Promise.all") return { operation: target, firstArgument: undefined };
		if (target === "Promise.race") {
			const count = fn.kernel.instructionOperandCount(instruction) - 3;
			return {
				operation: target,
				firstArgument: undefined,
				fixedInputs: Array.from({ length: count }, (_, index) =>
					fn.kernel.operandAt(start + index + 3),
				),
			};
		}
	}
	const operation =
		opcode === Op.callKnown
			? attributes.operation
			: primordialName(fn, fn.kernel.operandAt(start));
	if (typeof operation !== "string" || !operation.startsWith("Promise."))
		return undefined;
	const firstArgument =
		receiverIndex + 1 < fn.kernel.instructionOperandCount(instruction)
			? fn.kernel.operandAt(start + receiverIndex + 1)
			: undefined;
	return { operation, firstArgument };
}

const ARRAY_AGGREGATES = new Set([
	"Promise.all",
	"Promise.allSettled",
	"Promise.any",
	"Promise.race",
]);

export function corePromiseArrayInputs(
	fn: CoreFunctionStore,
	array: CoreValueId,
	selectedCall?: { readonly instruction: CoreInstructionId; readonly operand: number },
):
	| {
			readonly call: CoreInstructionId;
			readonly elements: ReadonlyArray<CoreValueId>;
			readonly holes: boolean;
			readonly definitions?: ReadonlyArray<CoreInstructionId>;
	  }
	| undefined {
	if (
		fn.kernel.valueDefinitionKind(array) !== 1 ||
		fn.kernel.valueHandlerUseCount(array) !== 0
	)
		return undefined;
	const allocation = coreInstructionId(fn.kernel.valueDefinitionOwner(array));
	if (fn.instructionOpcode(allocation) !== Op.createArray) return undefined;
	const length = fn.instructionAttributes(allocation).length;
	if (typeof length !== "number" || length < 0 || length > 32) return undefined;
	const block = fn.instructionBlock(allocation);
	const writes = new Map<CoreInstructionId, { key: number; value: CoreValueId }>();
	let call: CoreInstructionId | undefined;
	for (let use = fn.kernel.valueFirstUse(array); use >= 0; use = fn.kernel.useNext(use)) {
		if (fn.kernel.useLive(use) === 0) continue;
		const instruction = fn.kernel.useInstruction(use);
		if (fn.instructionCode(instruction) < 0 || fn.instructionBlock(instruction) !== block)
			return undefined;
		const aggregate =
			selectedCall === undefined
				? coreIntrinsicPromiseStaticCall(fn, instruction)
				: undefined;
		if (
			(selectedCall !== undefined &&
				instruction === selectedCall.instruction &&
				fn.kernel.useOperand(use) === selectedCall.operand) ||
			(aggregate !== undefined &&
				ARRAY_AGGREGATES.has(aggregate.operation) &&
				aggregate.firstArgument === array)
		) {
			if (call !== undefined) return undefined;
			call = instruction;
			continue;
		}
		const opcode = fn.instructionOpcode(instruction) | 0;
		if (
			(opcode !== Op.defineProperty && opcode !== Op.storeProperty) ||
			fn.kernel.useOperand(use) !== 0
		)
			return undefined;
		const start = fn.kernel.instructionOperandStart(instruction);
		const key = fn.kernel.operandAt(start + 1);
		if (fn.kernel.valueDefinitionKind(key) !== 1) return undefined;
		const keyDefinition = coreInstructionId(fn.kernel.valueDefinitionOwner(key));
		const index = fn.instructionAttributes(keyDefinition).value;
		if (
			fn.instructionOpcode(keyDefinition) !== Op.createNumber ||
			typeof index !== "number" ||
			!Number.isInteger(index) ||
			index < 0 ||
			index >= length
		)
			return undefined;
		writes.set(instruction, { key: index, value: fn.kernel.operandAt(start + 2) });
	}
	if (call === undefined) return undefined;
	const elements = new Map<number, CoreValueId>();
	const definitions: Array<CoreInstructionId> | undefined = selectedCall && [];
	let budget = 256;
	for (
		let next = fn.instructionNext(allocation);
		next !== undefined;
		next = fn.instructionNext(next)
	) {
		if (--budget < 0) return undefined;
		if (next === call)
			return writes.size === 0
				? {
						call,
						elements: [...elements.values()],
						holes: elements.size < length,
						definitions,
					}
				: undefined;
		const write = writes.get(next);
		if (write === undefined) continue;
		definitions?.push(next);
		elements.set(write.key, write.value);
		writes.delete(next);
	}
	return undefined;
}

type PromiseMethod = "then" | "catch" | "finally";

function promiseMethodName(name: unknown): PromiseMethod | undefined {
	return name === "then" || name === "catch" || name === "finally" ? name : undefined;
}

function promiseMethodLoad(
	program: CoreProgram,
	fn: CoreFunctionStore,
	instruction: CoreInstructionId,
) {
	if (fn.instructionOpcode(instruction) !== Op.loadPropertyStatic) return undefined;
	const index = fn.instructionAttributes(instruction).stringIndex;
	return typeof index === "number"
		? promiseMethodName(program.stringConstantText(index))
		: undefined;
}

export function corePromiseContinuation(
	program: CoreProgram,
	fn: CoreFunctionStore,
	instruction: CoreInstructionId,
):
	| {
			readonly method: PromiseMethod;
			readonly receiver: CoreValueId;
			readonly first?: CoreValueId;
			readonly second?: CoreValueId;
	  }
	| undefined {
	const opcode = fn.instructionOpcode(instruction) | 0;
	if (opcode !== Op.callKnown && opcode !== Op.call) return undefined;
	const attributes = fn.instructionAttributes(instruction);
	if (attributes.construct || attributes.argumentMode !== undefined) return undefined;
	const start = fn.kernel.instructionOperandStart(instruction);
	const count = fn.kernel.instructionOperandCount(instruction);
	let method: PromiseMethod | undefined;
	const offset = opcode === Op.callKnown ? 0 : 1;
	const receiver = fn.kernel.operandAt(start + offset);
	if (opcode === Op.callKnown) {
		if (
			typeof attributes.operation === "string" &&
			attributes.operation.startsWith("Promise.prototype.")
		)
			method = promiseMethodName(attributes.operation.slice("Promise.prototype.".length));
	} else {
		const callee = fn.kernel.operandAt(start);
		if (fn.kernel.valueDefinitionKind(callee) !== 1) return undefined;
		const load = coreInstructionId(fn.kernel.valueDefinitionOwner(callee));
		method = promiseMethodLoad(program, fn, load);
		if (
			method !== undefined &&
			fn.kernel.operandAt(fn.kernel.instructionOperandStart(load)) !== receiver
		)
			return undefined;
	}
	if (method === undefined) return undefined;
	return {
		method,
		receiver,
		first: count > offset + 1 ? fn.kernel.operandAt(start + offset + 1) : undefined,
		second: count > offset + 2 ? fn.kernel.operandAt(start + offset + 2) : undefined,
	};
}

export function coreSuccessfulAwaitInput(
	fn: CoreFunctionStore,
	instruction: CoreInstructionId,
): CoreValueId | undefined {
	const resumed = fn.kernel.operandAt(fn.kernel.instructionOperandStart(instruction));
	if (
		fn.kernel.valueDefinitionKind(resumed) !== 1 ||
		fn.kernel.valueDefinitionIndex(resumed) !== 0
	)
		return undefined;
	const producer = coreInstructionId(fn.kernel.valueDefinitionOwner(resumed));
	return fn.instructionOpcode(producer) === Op.await
		? fn.kernel.operandAt(fn.kernel.instructionOperandStart(producer))
		: undefined;
}

/** A wrapper can rethrow an awaited callback error without merging its
 * successful results with the callbacks passed by other callers. */
export function coreAwaitedCallbackParameter(
	fn: CoreFunctionStore,
	control: CoreControlFlow,
): number | undefined {
	if (
		!fn.isAsync ||
		fn.isGenerator ||
		fn.metadata.mappedArguments ||
		fn.parameterCount === 0
	)
		return undefined;
	let parameter: CoreValueId | undefined;
	for (const block of control.reachable) {
		const terminator = fn.blockTerminator(block);
		if (fn.instructionCode(terminator) !== CORE_TERMINATOR_CODES.return) continue;
		const returned = fn.kernel.operandAt(fn.kernel.instructionOperandStart(terminator));
		if (fn.kernel.valueDefinitionKind(returned) !== 1) return undefined;
		const projection = coreInstructionId(fn.kernel.valueDefinitionOwner(returned));
		if (fn.instructionOpcode(projection) !== Op.awaitFulfilled) return undefined;
		const awaited = coreSuccessfulAwaitInput(fn, projection);
		if (
			awaited === undefined ||
			fn.kernel.valueDefinitionKind(awaited) !== 1 ||
			fn.valueUseCount(awaited) !== 1 ||
			fn.kernel.valueHandlerUseCount(awaited) !== 0
		)
			return undefined;
		const call = coreInstructionId(fn.kernel.valueDefinitionOwner(awaited));
		if (
			fn.instructionOpcode(call) !== Op.call ||
			fn.kernel.instructionOperandCount(call) !== 2 ||
			fn.instructionAttributes(call).argumentMode !== undefined
		)
			return undefined;
		const callee = fn.kernel.operandAt(fn.kernel.instructionOperandStart(call));
		if (parameter !== undefined && parameter !== callee) return undefined;
		parameter = callee;
	}
	if (parameter === undefined) return undefined;
	for (let index = 0; index < fn.parameterCount; index++)
		if (fn.kernel.functionParameter(index) === parameter) return index;
	return undefined;
}

/** The object's constructor and then lookup must stay on the locked intrinsic chain. */
export function corePromiseValueIsPrivate(
	program: CoreProgram,
	fn: CoreFunctionStore,
	value: CoreValueId,
	allowArgument?: (
		instruction: CoreInstructionId,
		operand: number,
	) => CorePromiseArgumentUse | undefined,
): boolean {
	const pending = [value];
	const seen = new Set<CoreValueId>();
	let budget = 128;
	while (pending.length > 0) {
		const current = pending.pop()!;
		if (seen.has(current)) continue;
		seen.add(current);
		if (fn.kernel.valueHandlerUseCount(current) !== 0) return false;
		for (
			let use = fn.kernel.valueFirstUse(current);
			use >= 0;
			use = fn.kernel.useNext(use)
		) {
			if (fn.kernel.useLive(use) === 0) continue;
			if (--budget < 0) return false;
			const instruction = fn.kernel.useInstruction(use);
			const operand = fn.kernel.useOperand(use);
			const kind = fn.instructionCode(instruction) | 0;
			if (kind === CORE_TERMINATOR_CODES.return) continue;
			if (kind < 0) {
				const parameter = coreTerminatorAliasParameter(fn, instruction, operand);
				if (parameter === null || parameter === undefined) return false;
				pending.push(parameter);
				continue;
			}
			const opcode = fn.instructionOpcode(instruction) | 0;
			if (opcode === Op.await || opcode === Op.rootUse || opcode === Op.throwIfTdz)
				continue;
			if (
				opcode === Op.loadPropertyStatic &&
				promiseMethodLoad(program, fn, instruction) !== undefined
			)
				continue;
			if (opcode === Op.move) {
				pending.push(fn.kernel.resultAt(fn.kernel.instructionResultStart(instruction)));
				continue;
			}
			if (
				(opcode === Op.defineProperty || opcode === Op.storeProperty) &&
				operand === 2 &&
				corePromiseArrayInputs(
					fn,
					fn.kernel.operandAt(fn.kernel.instructionOperandStart(instruction)),
				) !== undefined
			)
				continue;
			if (opcode === Op.call || opcode === Op.callKnown) {
				const receiverOffset = opcode === Op.call ? 1 : 0;
				if (
					operand === receiverOffset &&
					corePromiseContinuation(program, fn, instruction) !== undefined
				)
					continue;
				const staticCall = coreIntrinsicPromiseStaticCall(fn, instruction);
				if (staticCall?.fixedInputs !== undefined && operand >= 3) continue;
				if (
					operand === receiverOffset + 1 &&
					staticCall?.operation === "Promise.resolve"
				) {
					pending.push(fn.kernel.resultAt(fn.kernel.instructionResultStart(instruction)));
					continue;
				}
			}
			const argumentUse = allowArgument?.(instruction, operand);
			if (argumentUse === undefined) return false;
			if (argumentUse === "possibly-returned")
				pending.push(fn.kernel.resultAt(fn.kernel.instructionResultStart(instruction)));
		}
	}
	return true;
}

/** Resolving a Promise's object payload can observe a second, mutable then lookup. */
export function corePromiseAdoptedKinds(kind: number, fulfillment: number): number {
	const primitive = kind & ~COMPILER_VALUE_KIND_OBJECT;
	if ((kind & COMPILER_VALUE_KIND_OBJECT) === 0) return primitive;
	return (fulfillment & COMPILER_VALUE_KIND_OBJECT) === 0
		? primitive | fulfillment
		: COMPILER_VALUE_KIND_TOP;
}

export function corePromiseIsProven(mask: number): boolean {
	return (mask & UNPROVEN_PROMISE) === 0;
}

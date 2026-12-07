import { builtinPreservesIntegerInput } from "../shared/builtin-registry.ts";
import {
	COMPILER_VALUE_KIND_TOP,
	COMPILER_VALUE_KIND_NUMBER,
	COMPILER_VALUE_KIND_STRING,
} from "../shared/compiler-value-kinds.ts";
import type { HostInputBrand } from "../shared/host-result-contracts.ts";
import {
	encodeInstructionEffects,
	INSTRUCTION_MAY_THROW,
} from "../shared/instruction-facts.ts";
import type { CompilerIntegerRange } from "../shared/integer-range.ts";
import {
	COMPILER_INT32_RANGE,
	COMPILER_UINT32_RANGE,
	compilerIntegerRange,
	compilerIntegerRangesEqual,
} from "../shared/integer-range.ts";
import type { CoreAnalysisManager } from "./core-analysis-manager.ts";
import { CORE_BUILTIN_CALLBACK_EFFECT_FACT } from "./core-builtin-effects.ts";
import { CORE_CONDITIONAL_VALUE_KIND_ANALYSIS } from "./core-conditional-value-kinds.ts";
import type { CoreConditionalValueKinds } from "./core-conditional-value-kinds.ts";
import { CORE_LOOP_INDUCTION_ANALYSIS } from "./core-ir-loops.ts";
import type { CoreLoopInductionAnalysis } from "./core-ir-loops.ts";
import { coreInstructionEffects } from "./core-ir-opcodes.ts";
import {
	coreBoxedNumberUnitOperand,
	corePrimitiveEffectRefinement,
	coreInstructionResultIntegerRange,
	coreInstructionLengthIntegerRange,
	coreIntegerPreservedResultInput,
} from "./core-ir-value-kinds.ts";
import { CORE_LOCAL_VALUE_KIND_ANALYSIS } from "./core-ir-value-kinds.ts";
import type { CoreValueKindAnalysis } from "./core-ir-value-kinds.ts";
import type {
	CoreFunctionId,
	CoreInstructionId,
	CoreValueId,
	CoreBlockId,
} from "./core-ir.ts";
import { CORE_TERMINATOR_CODES, coreFunctionVersionsAreCurrent } from "./core-store.ts";
import type {
	CoreFunctionStore,
	CoreFunctionVersions,
	CoreProgram,
} from "./core-store.ts";

export interface CoreInstructionFacts {
	readonly masks: ReadonlyArray<number>;
	readonly results: ReadonlyArray<number>;
	readonly inputIntegerRanges?: ReadonlyArray<CompilerIntegerRange | undefined>;
	readonly resultIntegerRanges?: ReadonlyArray<CompilerIntegerRange | undefined>;
	readonly effectMask: number;
	readonly inputHeapBrand?: HostInputBrand;
	readonly exactStringLength?: true;
}

export interface CoreInstructionFactPlan {
	readonly function: CoreFunctionId;
	readonly instructions: ReadonlyArray<CoreInstructionFacts | undefined>;
}

interface CoreInstructionFactProof {
	readonly fn: CoreFunctionStore;
	readonly versions: CoreFunctionVersions;
	readonly dataVersion: number;
	programFlowRevision?: number;
}

const kindProofs = new WeakMap<CoreInstructionFactPlan, CoreInstructionFactProof>();

export function coreInstructionFactProofIsCurrent(
	program: CoreProgram,
	plan: CoreInstructionFactPlan,
): boolean {
	const proof = kindProofs.get(plan);
	return (
		proof?.fn === program.function(plan.function) &&
		proof.dataVersion === program.versions.data &&
		(proof.programFlowRevision === undefined ||
			proof.programFlowRevision === program.programFlowRevision) &&
		coreFunctionVersionsAreCurrent(proof.fn, proof.versions)
	);
}

export function coreInstructionFactPlans(
	program: CoreProgram,
	analyses: CoreAnalysisManager,
	functions: ReadonlyArray<CoreFunctionId>,
): ReadonlyArray<CoreInstructionFactPlan> {
	const plans: Array<CoreInstructionFactPlan> = [];
	for (const functionId of functions) {
		const fn = program.function(functionId);
		const kinds = analyses.get(CORE_LOCAL_VALUE_KIND_ANALYSIS, {
			scope: "function",
			function: functionId,
		});
		const proof: CoreInstructionFactProof = {
			fn,
			versions: fn.versions,
			dataVersion: program.versions.data,
			programFlowRevision: undefined,
		};
		let conditional: CoreConditionalValueKinds | undefined;
		const conditionalKinds = () =>
			(conditional ??= analyses.get(CORE_CONDITIONAL_VALUE_KIND_ANALYSIS, {
				scope: "function",
				function: functionId,
			}));
		const inputKinds: CoreConditionalValueKinds = {
			kindMask(value, block, before) {
				const mask = kinds.kindMask(value);
				if ((mask & (mask - 1)) === 0) return mask;
				return conditionalKinds().kindMask(value, block, before);
			},
			heapBrand(value, block, before) {
				return conditionalKinds().heapBrand?.(value, block, before);
			},
		};
		let ranges: CoreLoopInductionAnalysis | undefined;
		const range: CoreInstructionRangeQuery = (value, block) =>
			(ranges ??= analyses.get(CORE_LOOP_INDUCTION_ANALYSIS, {
				scope: "function",
				function: functionId,
			})).range(value, block);
		const instructions = new Array<CoreInstructionFacts | undefined>(
			fn.instructionCapacity,
		);
		for (const instruction of fn.instructionIds()) {
			if (fn.instructionCode(instruction) >= 0) {
				const refinement = fn.instructionEffectRefinement(instruction);
				if (
					refinement !== undefined &&
					fn.fact(refinement.proof).kind === CORE_BUILTIN_CALLBACK_EFFECT_FACT
				)
					proof.programFlowRevision = program.programFlowRevision;
			}
			instructions[instruction] = Object.freeze(
				coreInstructionFacts(program, fn, instruction, kinds, inputKinds, false, range),
			);
		}
		const plan = Object.freeze({
			function: functionId,
			instructions: Object.freeze(instructions),
		});
		kindProofs.set(plan, proof);
		plans.push(plan);
	}
	return Object.freeze(plans);
}

const emptyMasks: ReadonlyArray<number> = Object.freeze([]);
const singleMasks = new Map<number, ReadonlyArray<number>>();
const pairMasks = new Map<number, ReadonlyArray<number>>();
export type CoreInstructionRangeQuery = (
	value: CoreValueId,
	block: CoreBlockId,
) => CompilerIntegerRange | undefined;

const singleInt32Input = Object.freeze([COMPILER_INT32_RANGE]);
const pairInt32Inputs = Object.freeze([
	undefined,
	Object.freeze([COMPILER_INT32_RANGE, undefined]),
	Object.freeze([undefined, COMPILER_INT32_RANGE]),
	Object.freeze([COMPILER_INT32_RANGE, COMPILER_INT32_RANGE]),
]);
const POSITIVE_UNIT_RANGE = Object.freeze(compilerIntegerRange(1, 1));
const NEGATIVE_UNIT_RANGE = Object.freeze(compilerIntegerRange(-1, -1));
const boundBinaryConsumers: ReadonlySet<string> = new Set([
	"*",
	"%",
	"<",
	"<=",
	">",
	">=",
	"==",
	"!=",
	"===",
	"!==",
]);
const integerBinaryConsumers: ReadonlySet<string> = new Set([
	"+",
	"-",
	"&",
	"|",
	"^",
	"<<",
	">>",
	">>>",
]);
const boundBuiltinConsumers: ReadonlySet<string> = new Set([
	"Object.is",
	"Math.abs",
	"Math.sign",
	"Math.min",
	"Math.max",
]);
const integerBuiltinConsumers: ReadonlySet<string> = new Set([
	"Number.isNaN",
	"Number.isFinite",
	"Number.isInteger",
	"Number.isSafeInteger",
	"Math.imul",
	"Math.clz32",
]);

function instructionIntegerRanges(
	fn: CoreFunctionStore,
	kinds: CoreValueKindAnalysis,
	instruction: CoreInstructionId,
	start: number,
	count: number,
	query?: CoreInstructionRangeQuery,
): ReadonlyArray<CompilerIntegerRange | undefined> | undefined {
	if (count === 0) return undefined;
	const operation = fn.instructionCode(instruction) >= 0;
	const opcode = operation ? fn.instructionOpcodeName(instruction) : "";
	const attributes = operation ? fn.instructionAttributes(instruction) : {};
	const operator = attributes.operator;
	const builtinOperation =
		opcode === "call"
			? (attributes.knownBuiltinCall as { operation?: string } | undefined)?.operation
			: attributes.operation;
	const bounds =
		coreIntegerPreservedResultInput(fn, instruction) !== undefined ||
		fn.instructionCode(instruction) === CORE_TERMINATOR_CODES.branch ||
		fn.instructionCode(instruction) === CORE_TERMINATOR_CODES.guard ||
		fn.instructionCode(instruction) === CORE_TERMINATOR_CODES.switch ||
		(opcode === "unary" && (operator === "!" || operator === "increment")) ||
		(opcode === "binary" && boundBinaryConsumers.has(operator as string)) ||
		((opcode === "call" ||
			opcode === "callKnown" ||
			opcode === "mathUnaryNumber" ||
			opcode === "mathBinaryNumber") &&
			(boundBuiltinConsumers.has(builtinOperation as string) ||
				(typeof builtinOperation === "string" &&
					builtinPreservesIntegerInput(builtinOperation))));
	const resultRepresentation =
		fn.kernel.instructionResultCount(instruction) === 1
			? fn.valueRepresentation(
					fn.kernel.resultAt(fn.kernel.instructionResultStart(instruction)),
				)
			: undefined;
	const boxedUnit =
		opcode === "binary" && resultRepresentation === "boxed"
			? coreBoxedNumberUnitOperand(fn, instruction)
			: undefined;
	const integer =
		bounds ||
		(resultRepresentation === "i32" && (opcode === "unary" || opcode === "binary")) ||
		opcode === "call" ||
		opcode === "callForeign" ||
		(opcode === "unary" && operator === "~") ||
		(opcode === "binary" && integerBinaryConsumers.has(operator as string)) ||
		(opcode === "callKnown" &&
			integerBuiltinConsumers.has(attributes.operation as string));
	// Branch refinements belong to the observation, not to every later use of the value.
	const block = fn.instructionBlock(instruction);
	const inputRange = (index: number): CompilerIntegerRange | undefined => {
		if (boxedUnit?.literalIndex === index)
			return boxedUnit.literal === 1 ? POSITIVE_UNIT_RANGE : NEGATIVE_UNIT_RANGE;
		const value = fn.kernel.operandAt(start + index);
		const scalar = kinds.exactScalar(value);
		if (scalar !== "number" && scalar !== "int32") return undefined;
		const indexedKey =
			index === 1 && (opcode === "loadProperty" || opcode === "storeProperty");
		if (scalar === "int32" && !bounds && !indexedKey) return COMPILER_INT32_RANGE;
		const range = integer || indexedKey ? query?.(value, block) : undefined;
		if (range === undefined) return scalar === "int32" ? COMPILER_INT32_RANGE : undefined;
		if (compilerIntegerRangesEqual(range, COMPILER_INT32_RANGE))
			return COMPILER_INT32_RANGE;
		if (compilerIntegerRangesEqual(range, COMPILER_UINT32_RANGE))
			return COMPILER_UINT32_RANGE;
		return Object.freeze(range);
	};
	const first = inputRange(0);
	if (count === 1)
		return first === COMPILER_INT32_RANGE
			? singleInt32Input
			: first === undefined
				? undefined
				: Object.freeze([first]);
	const second = inputRange(1);
	if (
		count === 2 &&
		(first === undefined || first === COMPILER_INT32_RANGE) &&
		(second === undefined || second === COMPILER_INT32_RANGE)
	)
		return pairInt32Inputs[
			(first === undefined ? 0 : 1) | (second === undefined ? 0 : 2)
		];
	const values = [first, second];
	let any = first !== undefined || second !== undefined;
	for (let index = 2; index < count; index++) {
		const range = inputRange(index);
		values.push(range);
		any ||= range !== undefined;
	}
	return any ? Object.freeze(values) : undefined;
}

function instructionMasks(
	fn: CoreFunctionStore,
	kinds: CoreConditionalValueKinds,
	block: CoreBlockId,
	start: number,
	count: number,
	result: boolean,
	before?: CoreInstructionId,
): ReadonlyArray<number> {
	if (count === 0) return emptyMasks;
	const kernel = fn.kernel;
	const first =
		kinds.kindMask(
			result ? kernel.resultAt(start) : kernel.operandAt(start),
			block,
			before,
		) || COMPILER_VALUE_KIND_TOP;
	if (count === 1) {
		let masks = singleMasks.get(first);
		if (masks === undefined) {
			masks = Object.freeze([first]);
			singleMasks.set(first, masks);
		}
		return masks;
	}
	const second =
		kinds.kindMask(
			result ? kernel.resultAt(start + 1) : kernel.operandAt(start + 1),
			block,
			before,
		) || COMPILER_VALUE_KIND_TOP;
	if (count === 2) {
		const key = first * (COMPILER_VALUE_KIND_TOP + 1) + second;
		let masks = pairMasks.get(key);
		if (masks === undefined) {
			masks = Object.freeze([first, second]);
			pairMasks.set(key, masks);
		}
		return masks;
	}
	const values = [first, second];
	for (let index = 2; index < count; index++)
		values.push(
			kinds.kindMask(
				result ? kernel.resultAt(start + index) : kernel.operandAt(start + index),
				block,
				before,
			) || COMPILER_VALUE_KIND_TOP,
		);
	return Object.freeze(values);
}

export function coreInstructionFacts(
	program: CoreProgram,
	fn: CoreFunctionStore,
	instruction: CoreInstructionId,
	kinds: CoreValueKindAnalysis,
	conditional: CoreConditionalValueKinds,
	refineEffects = true,
	range?: CoreInstructionRangeQuery,
): CoreInstructionFacts {
	const kernel = fn.kernel;
	const input = kernel.instructionOperandStart(instruction);
	const output = kernel.instructionResultStart(instruction);
	const block = fn.instructionBlock(instruction);
	const masks = instructionMasks(
		fn,
		conditional,
		block,
		input,
		kernel.instructionOperandCount(instruction),
		false,
		instruction,
	);
	const inputIntegerRanges = instructionIntegerRanges(
		fn,
		kinds,
		instruction,
		input,
		kernel.instructionOperandCount(instruction),
		range,
	);
	const results = instructionMasks(
		fn,
		kinds,
		block,
		output,
		kernel.instructionResultCount(instruction),
		true,
	);
	const opcode =
		fn.instructionCode(instruction) >= 0
			? fn.instructionOpcodeName(instruction)
			: undefined;
	const product =
		opcode === "binary" && fn.instructionAttributes(instruction).operator === "*";
	const resultRange =
		results.length === 1 && results[0] === COMPILER_VALUE_KIND_NUMBER
			? (coreInstructionResultIntegerRange(fn, instruction) ??
				coreInstructionLengthIntegerRange(program, fn, instruction, kinds) ??
				(!product && coreIntegerPreservedResultInput(fn, instruction) === undefined
					? undefined
					: range?.(kernel.resultAt(output), fn.instructionBlock(instruction))) ??
				(kinds.exactScalar(kernel.resultAt(output)) === "int32"
					? COMPILER_INT32_RANGE
					: undefined))
			: undefined;
	const resultIntegerRanges =
		resultRange === undefined
			? undefined
			: resultRange === COMPILER_INT32_RANGE
				? singleInt32Input
				: Object.freeze([resultRange]);
	const inputHeapBrand =
		(opcode === "loadProperty" || opcode === "storeProperty") &&
		conditional.heapBrand !== undefined
			? conditional.heapBrand(kernel.operandAt(input), block, instruction)
			: undefined;
	const key =
		opcode === "loadPropertyStatic" && masks[0] === COMPILER_VALUE_KIND_STRING
			? fn.instructionAttributes(instruction).stringIndex
			: undefined;
	const units = typeof key === "number" ? program.stringConstants[key] : undefined;
	const exactStringLength =
		units?.length === 6 && String.fromCharCode(...units) === "length";
	return {
		masks,
		...(inputHeapBrand === undefined ? {} : { inputHeapBrand }),
		...(exactStringLength ? { exactStringLength: true } : {}),
		...(inputIntegerRanges === undefined ? {} : { inputIntegerRanges }),
		...(resultIntegerRanges === undefined ? {} : { resultIntegerRanges }),
		effectMask:
			fn.instructionCode(instruction) >= 0
				? encodeInstructionEffects(
						(refineEffects
							? corePrimitiveEffectRefinement(program, fn, instruction, masks)
							: undefined) ?? coreInstructionEffects(fn, instruction),
					)
				: fn.instructionCode(instruction) === CORE_TERMINATOR_CODES.throw
					? INSTRUCTION_MAY_THROW
					: 0,
		results,
	};
}

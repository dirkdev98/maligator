import type {
	CoreBlockId,
	CoreFactId,
	CoreImmediate,
	CoreInstructionAttributes,
	CoreInstructionId,
	CoreValueId,
} from "./core-ir.ts";

// Structural instructions use -1 through -7; operation IDs start at zero.
export const CORE_DEAD_INSTRUCTION_CODE = -8;

export interface CoreFunctionKernelColumns {
	readonly blockLive: ReadonlyArray<number>;
	readonly blockFirstInstruction: ReadonlyArray<number>;
	readonly blockLastInstruction: ReadonlyArray<number>;
	readonly blockParameterStart: ReadonlyArray<number>;
	readonly blockParameterCount: ReadonlyArray<number>;
	readonly blockParameterValues: ReadonlyArray<CoreValueId>;
	readonly blockParameterRoles: ReadonlyArray<number>;
	readonly blockHandlerBlock: ReadonlyArray<number>;
	readonly blockHandlerArgumentStart: ReadonlyArray<number>;
	readonly blockHandlerArgumentCount: ReadonlyArray<number>;
	readonly handlerArguments: ReadonlyArray<CoreValueId>;
	readonly instructionOpcode: ReadonlyArray<number>;
	readonly instructionPayload: ReadonlyArray<CoreInstructionAttributes | undefined>;
	readonly instructionBlock: ReadonlyArray<number>;
	readonly instructionPrevious: ReadonlyArray<number>;
	readonly instructionNext: ReadonlyArray<number>;
	readonly instructionOperandStart: ReadonlyArray<number>;
	readonly instructionOperandCount: ReadonlyArray<number>;
	readonly instructionResultStart: ReadonlyArray<number>;
	readonly instructionResultCount: ReadonlyArray<number>;
	readonly instructionSourcePosition: ReadonlyArray<number>;
	readonly instructionEffectRefinementRef: ReadonlyArray<number>;
	readonly instructionTerminatorEdgeStart: ReadonlyArray<number>;
	readonly instructionTerminatorEdgeCount: ReadonlyArray<number>;
	readonly instructionTerminatorFact: ReadonlyArray<number>;
	readonly operands: ReadonlyArray<CoreValueId>;
	readonly operandUses: ReadonlyArray<number>;
	readonly results: ReadonlyArray<CoreValueId>;
	readonly functionParameters: ReadonlyArray<CoreValueId>;
	readonly terminatorEdgeBlock: ReadonlyArray<CoreBlockId>;
	readonly terminatorEdgeArgumentStart: ReadonlyArray<number>;
	readonly terminatorEdgeArgumentCount: ReadonlyArray<number>;
	readonly terminatorEdgeCaseValue: ReadonlyArray<CoreImmediate | undefined>;
	readonly valueLive: ReadonlyArray<number>;
	readonly valueRepresentation: ReadonlyArray<number>;
	readonly valueDefinitionKind: ReadonlyArray<number>;
	readonly valueDefinitionOwner: ReadonlyArray<number>;
	readonly valueDefinitionIndex: ReadonlyArray<number>;
	readonly valueFirstUse: ReadonlyArray<number>;
	readonly valueUseCount: ReadonlyArray<number>;
	readonly valueFirstHandlerUse: ReadonlyArray<number>;
	readonly valueHandlerUseCount: ReadonlyArray<number>;
	readonly useLive: ReadonlyArray<number>;
	readonly useValue: ReadonlyArray<CoreValueId>;
	readonly useInstruction: ReadonlyArray<CoreInstructionId>;
	readonly useOperand: ReadonlyArray<number>;
	readonly usePrevious: ReadonlyArray<number>;
	readonly useNext: ReadonlyArray<number>;
	readonly handlerArgumentBlock: ReadonlyArray<number>;
	readonly handlerArgumentPreviousUse: ReadonlyArray<number>;
	readonly handlerArgumentNextUse: ReadonlyArray<number>;
}

const EMPTY_ATTRIBUTES: CoreInstructionAttributes = Object.freeze({});

// Each column is its own private field rather than a property of one shared record,
// so an accessor reads it with a single hinted private load instead of a private
// load plus a property load on every call.
export class CoreFunctionKernel {
	#blockLive: ReadonlyArray<number>;
	#blockFirstInstruction: ReadonlyArray<number>;
	#blockLastInstruction: ReadonlyArray<number>;
	#blockParameterStart: ReadonlyArray<number>;
	#blockParameterCount: ReadonlyArray<number>;
	#blockParameterValues: ReadonlyArray<CoreValueId>;
	#blockParameterRoles: ReadonlyArray<number>;
	#blockHandlerBlock: ReadonlyArray<number>;
	#blockHandlerArgumentStart: ReadonlyArray<number>;
	#blockHandlerArgumentCount: ReadonlyArray<number>;
	#handlerArguments: ReadonlyArray<CoreValueId>;
	#instructionOpcode: ReadonlyArray<number>;
	#instructionPayload: ReadonlyArray<CoreInstructionAttributes | undefined>;
	#instructionBlock: ReadonlyArray<number>;
	#instructionPrevious: ReadonlyArray<number>;
	#instructionNext: ReadonlyArray<number>;
	#instructionOperandStart: ReadonlyArray<number>;
	#instructionOperandCount: ReadonlyArray<number>;
	#instructionResultStart: ReadonlyArray<number>;
	#instructionResultCount: ReadonlyArray<number>;
	#instructionSourcePosition: ReadonlyArray<number>;
	#instructionEffectRefinementRef: ReadonlyArray<number>;
	#instructionTerminatorEdgeStart: ReadonlyArray<number>;
	#instructionTerminatorEdgeCount: ReadonlyArray<number>;
	#instructionTerminatorFact: ReadonlyArray<number>;
	#operands: ReadonlyArray<CoreValueId>;
	#operandUses: ReadonlyArray<number>;
	#results: ReadonlyArray<CoreValueId>;
	#functionParameters: ReadonlyArray<CoreValueId>;
	#terminatorEdgeBlock: ReadonlyArray<CoreBlockId>;
	#terminatorEdgeArgumentStart: ReadonlyArray<number>;
	#terminatorEdgeArgumentCount: ReadonlyArray<number>;
	#terminatorEdgeCaseValue: ReadonlyArray<CoreImmediate | undefined>;
	#valueLive: ReadonlyArray<number>;
	#valueRepresentation: ReadonlyArray<number>;
	#valueDefinitionKind: ReadonlyArray<number>;
	#valueDefinitionOwner: ReadonlyArray<number>;
	#valueDefinitionIndex: ReadonlyArray<number>;
	#valueFirstUse: ReadonlyArray<number>;
	#valueUseCount: ReadonlyArray<number>;
	#valueFirstHandlerUse: ReadonlyArray<number>;
	#valueHandlerUseCount: ReadonlyArray<number>;
	#useLive: ReadonlyArray<number>;
	#useValue: ReadonlyArray<CoreValueId>;
	#useInstruction: ReadonlyArray<CoreInstructionId>;
	#useOperand: ReadonlyArray<number>;
	#usePrevious: ReadonlyArray<number>;
	#useNext: ReadonlyArray<number>;
	#handlerArgumentBlock: ReadonlyArray<number>;
	#handlerArgumentPreviousUse: ReadonlyArray<number>;
	#handlerArgumentNextUse: ReadonlyArray<number>;
	readonly #onUseVisit: () => void;

	constructor(columns: CoreFunctionKernelColumns, onUseVisit: () => void = () => {}) {
		this.#blockLive = columns.blockLive;
		this.#blockFirstInstruction = columns.blockFirstInstruction;
		this.#blockLastInstruction = columns.blockLastInstruction;
		this.#blockParameterStart = columns.blockParameterStart;
		this.#blockParameterCount = columns.blockParameterCount;
		this.#blockParameterValues = columns.blockParameterValues;
		this.#blockParameterRoles = columns.blockParameterRoles;
		this.#blockHandlerBlock = columns.blockHandlerBlock;
		this.#blockHandlerArgumentStart = columns.blockHandlerArgumentStart;
		this.#blockHandlerArgumentCount = columns.blockHandlerArgumentCount;
		this.#handlerArguments = columns.handlerArguments;
		this.#instructionOpcode = columns.instructionOpcode;
		this.#instructionPayload = columns.instructionPayload;
		this.#instructionBlock = columns.instructionBlock;
		this.#instructionPrevious = columns.instructionPrevious;
		this.#instructionNext = columns.instructionNext;
		this.#instructionOperandStart = columns.instructionOperandStart;
		this.#instructionOperandCount = columns.instructionOperandCount;
		this.#instructionResultStart = columns.instructionResultStart;
		this.#instructionResultCount = columns.instructionResultCount;
		this.#instructionSourcePosition = columns.instructionSourcePosition;
		this.#instructionEffectRefinementRef = columns.instructionEffectRefinementRef;
		this.#instructionTerminatorEdgeStart = columns.instructionTerminatorEdgeStart;
		this.#instructionTerminatorEdgeCount = columns.instructionTerminatorEdgeCount;
		this.#instructionTerminatorFact = columns.instructionTerminatorFact;
		this.#operands = columns.operands;
		this.#operandUses = columns.operandUses;
		this.#results = columns.results;
		this.#functionParameters = columns.functionParameters;
		this.#terminatorEdgeBlock = columns.terminatorEdgeBlock;
		this.#terminatorEdgeArgumentStart = columns.terminatorEdgeArgumentStart;
		this.#terminatorEdgeArgumentCount = columns.terminatorEdgeArgumentCount;
		this.#terminatorEdgeCaseValue = columns.terminatorEdgeCaseValue;
		this.#valueLive = columns.valueLive;
		this.#valueRepresentation = columns.valueRepresentation;
		this.#valueDefinitionKind = columns.valueDefinitionKind;
		this.#valueDefinitionOwner = columns.valueDefinitionOwner;
		this.#valueDefinitionIndex = columns.valueDefinitionIndex;
		this.#valueFirstUse = columns.valueFirstUse;
		this.#valueUseCount = columns.valueUseCount;
		this.#valueFirstHandlerUse = columns.valueFirstHandlerUse;
		this.#valueHandlerUseCount = columns.valueHandlerUseCount;
		this.#useLive = columns.useLive;
		this.#useValue = columns.useValue;
		this.#useInstruction = columns.useInstruction;
		this.#useOperand = columns.useOperand;
		this.#usePrevious = columns.usePrevious;
		this.#useNext = columns.useNext;
		this.#handlerArgumentBlock = columns.handlerArgumentBlock;
		this.#handlerArgumentPreviousUse = columns.handlerArgumentPreviousUse;
		this.#handlerArgumentNextUse = columns.handlerArgumentNextUse;
		this.#onUseVisit = onUseVisit;
	}

	// Swapping every column for a throwing view keeps retirement off the accessors' hot path.
	_retireGeneration(generation: number): void {
		const retired = new Proxy([] as Array<never>, {
			get() {
				throw new Error(`Core kernel belongs to retired generation ${generation}`);
			},
		});
		this.#blockLive = retired;
		this.#blockFirstInstruction = retired;
		this.#blockLastInstruction = retired;
		this.#blockParameterStart = retired;
		this.#blockParameterCount = retired;
		this.#blockParameterValues = retired;
		this.#blockParameterRoles = retired;
		this.#blockHandlerBlock = retired;
		this.#blockHandlerArgumentStart = retired;
		this.#blockHandlerArgumentCount = retired;
		this.#handlerArguments = retired;
		this.#instructionOpcode = retired;
		this.#instructionPayload = retired;
		this.#instructionBlock = retired;
		this.#instructionPrevious = retired;
		this.#instructionNext = retired;
		this.#instructionOperandStart = retired;
		this.#instructionOperandCount = retired;
		this.#instructionResultStart = retired;
		this.#instructionResultCount = retired;
		this.#instructionSourcePosition = retired;
		this.#instructionEffectRefinementRef = retired;
		this.#instructionTerminatorEdgeStart = retired;
		this.#instructionTerminatorEdgeCount = retired;
		this.#instructionTerminatorFact = retired;
		this.#operands = retired;
		this.#operandUses = retired;
		this.#results = retired;
		this.#functionParameters = retired;
		this.#terminatorEdgeBlock = retired;
		this.#terminatorEdgeArgumentStart = retired;
		this.#terminatorEdgeArgumentCount = retired;
		this.#terminatorEdgeCaseValue = retired;
		this.#valueLive = retired;
		this.#valueRepresentation = retired;
		this.#valueDefinitionKind = retired;
		this.#valueDefinitionOwner = retired;
		this.#valueDefinitionIndex = retired;
		this.#valueFirstUse = retired;
		this.#valueUseCount = retired;
		this.#valueFirstHandlerUse = retired;
		this.#valueHandlerUseCount = retired;
		this.#useLive = retired;
		this.#useValue = retired;
		this.#useInstruction = retired;
		this.#useOperand = retired;
		this.#usePrevious = retired;
		this.#useNext = retired;
		this.#handlerArgumentBlock = retired;
		this.#handlerArgumentPreviousUse = retired;
		this.#handlerArgumentNextUse = retired;
	}

	blockLive(block: CoreBlockId): number {
		return this.#blockLive[block] ?? 0;
	}

	blockFirstInstruction(block: CoreBlockId): number {
		return this.#blockFirstInstruction[block] ?? -1;
	}

	blockLastInstruction(block: CoreBlockId): number {
		return this.#blockLastInstruction[block] ?? -1;
	}

	blockParameterStart(block: CoreBlockId): number {
		return this.#blockParameterStart[block] ?? 0;
	}

	blockParameterCount(block: CoreBlockId): number {
		return this.#blockParameterCount[block] ?? 0;
	}

	blockParameterValue(index: number): CoreValueId {
		return this.#blockParameterValues[index]!;
	}

	blockParameterRole(index: number): number {
		return this.#blockParameterRoles[index]!;
	}

	blockHandlerBlock(block: CoreBlockId): CoreBlockId | undefined {
		const handler = this.#blockHandlerBlock[block] ?? -1;
		return handler < 0 ? undefined : (handler as CoreBlockId);
	}

	blockHandlerArgumentStart(block: CoreBlockId): number {
		return this.#blockHandlerArgumentStart[block] ?? 0;
	}

	blockHandlerArgumentCount(block: CoreBlockId): number {
		return this.#blockHandlerArgumentCount[block] ?? 0;
	}

	handlerArgumentAt(index: number): CoreValueId {
		return this.#handlerArguments[index]!;
	}

	instructionLive(instruction: CoreInstructionId): number {
		return (this.#instructionOpcode[instruction] ?? CORE_DEAD_INSTRUCTION_CODE) >
			CORE_DEAD_INSTRUCTION_CODE
			? 1
			: 0;
	}

	instructionAttributes(instruction: CoreInstructionId): CoreInstructionAttributes {
		return this.#instructionPayload[instruction] ?? EMPTY_ATTRIBUTES;
	}

	instructionOpcode(instruction: CoreInstructionId): number {
		return this.#instructionOpcode[instruction] ?? CORE_DEAD_INSTRUCTION_CODE;
	}

	instructionBlock(instruction: CoreInstructionId): number {
		return this.#instructionBlock[instruction]!;
	}

	instructionPrevious(instruction: CoreInstructionId): number {
		return this.#instructionPrevious[instruction] ?? -1;
	}

	instructionNext(instruction: CoreInstructionId): number {
		return this.#instructionNext[instruction] ?? -1;
	}

	instructionOperandStart(instruction: CoreInstructionId): number {
		return this.#instructionOperandStart[instruction] ?? 0;
	}

	instructionOperandCount(instruction: CoreInstructionId): number {
		return this.#instructionOperandCount[instruction] ?? 0;
	}

	operandAt(index: number): CoreValueId {
		return this.#operands[index]!;
	}

	operandUseAt(index: number): number {
		return this.#operandUses[index] ?? -1;
	}

	instructionResultStart(instruction: CoreInstructionId): number {
		return this.#instructionResultStart[instruction] ?? 0;
	}

	instructionResultCount(instruction: CoreInstructionId): number {
		return this.#instructionResultCount[instruction] ?? 0;
	}

	resultAt(index: number): CoreValueId {
		return this.#results[index]!;
	}

	functionParameter(index: number): CoreValueId {
		return this.#functionParameters[index]!;
	}

	instructionSourcePosition(instruction: CoreInstructionId): number {
		return this.#instructionSourcePosition[instruction] ?? -1;
	}

	instructionEffectRefinementRef(instruction: CoreInstructionId): number {
		return this.#instructionEffectRefinementRef[instruction] ?? -1;
	}

	terminatorEdgeStart(instruction: CoreInstructionId): number {
		return this.#instructionTerminatorEdgeStart[instruction] ?? 0;
	}

	terminatorEdgeCount(instruction: CoreInstructionId): number {
		return this.#instructionTerminatorEdgeCount[instruction] ?? 0;
	}

	terminatorFact(instruction: CoreInstructionId): CoreFactId | undefined {
		const fact = this.#instructionTerminatorFact[instruction] ?? -1;
		return fact < 0 ? undefined : (fact as CoreFactId);
	}

	terminatorEdgeBlock(edge: number): CoreBlockId {
		return this.#terminatorEdgeBlock[edge]!;
	}

	terminatorEdgeArgumentStart(edge: number): number {
		return this.#terminatorEdgeArgumentStart[edge] ?? 0;
	}

	terminatorEdgeArgumentCount(edge: number): number {
		return this.#terminatorEdgeArgumentCount[edge] ?? 0;
	}

	terminatorEdgeCaseValue(edge: number): CoreImmediate | undefined {
		return this.#terminatorEdgeCaseValue[edge];
	}

	valueLive(value: CoreValueId): number {
		return this.#valueLive[value] ?? 0;
	}

	valueRepresentation(value: CoreValueId): number {
		return this.#valueRepresentation[value]!;
	}

	valueDefinitionKind(value: CoreValueId): number {
		return this.#valueDefinitionKind[value]!;
	}

	valueDefinitionOwner(value: CoreValueId): number {
		return this.#valueDefinitionOwner[value]!;
	}

	valueDefinitionIndex(value: CoreValueId): number {
		return this.#valueDefinitionIndex[value]!;
	}

	valueFirstUse(value: CoreValueId): number {
		return this.#valueFirstUse[value] ?? -1;
	}

	valueUseCount(value: CoreValueId): number {
		return this.#valueUseCount[value] ?? 0;
	}

	valueFirstHandlerUse(value: CoreValueId): number {
		return this.#valueFirstHandlerUse[value] ?? -1;
	}

	valueHandlerUseCount(value: CoreValueId): number {
		return this.#valueHandlerUseCount[value] ?? 0;
	}

	useLive(use: number): number {
		return this.#useLive[use] ?? 0;
	}

	useValue(use: number): CoreValueId {
		return this.#useValue[use]!;
	}

	useInstruction(use: number): CoreInstructionId {
		return this.#useInstruction[use]!;
	}

	useOperand(use: number): number {
		return this.#useOperand[use]!;
	}

	usePrevious(use: number): number {
		return this.#usePrevious[use] ?? -1;
	}

	useNext(use: number): number {
		this.#onUseVisit();
		return this.#useNext[use] ?? -1;
	}

	handlerArgumentBlock(use: number): CoreBlockId {
		return this.#handlerArgumentBlock[use]! as CoreBlockId;
	}

	handlerArgumentPreviousUse(use: number): number {
		return this.#handlerArgumentPreviousUse[use] ?? -1;
	}

	handlerArgumentNextUse(use: number): number {
		return this.#handlerArgumentNextUse[use] ?? -1;
	}
}

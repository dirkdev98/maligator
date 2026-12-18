import { CORE_DEAD_INSTRUCTION_CODE } from "./core-function-kernel.ts";
import { CORE_FUNCTION_INDEX_LIST_ATTRIBUTES } from "./core-internal-attributes.ts";
import type {
	CoreAttributeValue,
	CoreBlockId,
	CoreEffectRefinement,
	CoreFact,
	CoreFunctionId,
	CoreFunctionMetadata,
	CoreImmediate,
	CoreInstructionAttributes,
	CoreInstructionId,
	CoreValueId,
} from "./core-ir.ts";
import * as Op from "./core-opcode-ids.ts";
import { checkCorePrimaryTableIndex } from "./core-primary-program-writes.ts";
import type { CoreProgramTables } from "./core-program-tables.ts";
import type {
	CoreFunctionLiveStorageCounts,
	CoreFunctionVersions,
	CoreProgram,
} from "./core-store.ts";

type FreeRanges = ReadonlyArray<ReadonlyArray<number> | undefined>;

interface CoreFunctionRecordColumns {
	readonly parameters: ReadonlyArray<CoreValueId>;
	readonly blockLive: ReadonlyArray<number>;
	readonly blockFirstInstruction: ReadonlyArray<number>;
	readonly blockLastInstruction: ReadonlyArray<number>;
	readonly blockParameterStart: ReadonlyArray<number>;
	readonly blockParameterCount: ReadonlyArray<number>;
	readonly blockHandlerBlock: ReadonlyArray<number>;
	readonly blockHandlerArgumentStart: ReadonlyArray<number>;
	readonly blockHandlerArgumentCount: ReadonlyArray<number>;
	readonly handlerBlocks: ReadonlyArray<CoreBlockId>;
	readonly handlerBlockIndexes: ReadonlyArray<number>;
	readonly blockParameterValues: ReadonlyArray<CoreValueId>;
	readonly blockParameterRoles: ReadonlyArray<number>;
	readonly handlerArguments: ReadonlyArray<CoreValueId>;
	readonly handlerArgumentBlock: ReadonlyArray<number>;
	readonly handlerArgumentPreviousUse: ReadonlyArray<number>;
	readonly handlerArgumentNextUse: ReadonlyArray<number>;
	readonly instructionOpcode: ReadonlyArray<number>;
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
	readonly terminatorEdgeBlock: ReadonlyArray<CoreBlockId>;
	readonly terminatorEdgeArgumentStart: ReadonlyArray<number>;
	readonly terminatorEdgeArgumentCount: ReadonlyArray<number>;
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
	readonly freeUses: ReadonlyArray<number>;
	readonly instructionPayload: ReadonlyArray<CoreInstructionAttributes | undefined>;
	readonly terminatorEdgeCaseValue: ReadonlyArray<CoreImmediate | undefined>;
	readonly facts: ReadonlyArray<CoreFact | undefined>;
	readonly effectRefinements: ReadonlyArray<CoreEffectRefinement | undefined>;
}

const ALIGNED_COLUMNS: ReadonlyArray<
	readonly [keyof CoreFunctionRecordColumns, ...Array<keyof CoreFunctionRecordColumns>]
> = [
	[
		"blockLive",
		"blockFirstInstruction",
		"blockLastInstruction",
		"blockParameterStart",
		"blockParameterCount",
		"blockHandlerBlock",
		"blockHandlerArgumentStart",
		"blockHandlerArgumentCount",
		"handlerBlockIndexes",
	],
	[
		"instructionOpcode",
		"instructionBlock",
		"instructionPrevious",
		"instructionNext",
		"instructionOperandStart",
		"instructionOperandCount",
		"instructionResultStart",
		"instructionResultCount",
		"instructionSourcePosition",
		"instructionEffectRefinementRef",
		"instructionTerminatorEdgeStart",
		"instructionTerminatorEdgeCount",
		"instructionTerminatorFact",
		"instructionPayload",
	],
	[
		"valueLive",
		"valueRepresentation",
		"valueDefinitionKind",
		"valueDefinitionOwner",
		"valueDefinitionIndex",
		"valueFirstUse",
		"valueUseCount",
		"valueFirstHandlerUse",
		"valueHandlerUseCount",
	],
	["useLive", "useValue", "useInstruction", "useOperand", "usePrevious", "useNext"],
	["blockParameterValues", "blockParameterRoles"],
	["operands", "operandUses"],
	[
		"terminatorEdgeBlock",
		"terminatorEdgeArgumentStart",
		"terminatorEdgeArgumentCount",
		"terminatorEdgeCaseValue",
	],
	[
		"handlerArguments",
		"handlerArgumentBlock",
		"handlerArgumentPreviousUse",
		"handlerArgumentNextUse",
	],
];

/** A logical view of a finished function. The column views last until its next edit. */
export interface CoreFunctionRecord {
	readonly kind: "core-function";
	readonly function: CoreFunctionId;
	readonly generation: number;
	readonly entry: CoreBlockId;
	readonly bodyEntry: CoreBlockId | undefined;
	readonly isGenerator: boolean;
	readonly isAsync: boolean;
	readonly parameterCount: number;
	readonly metadata: CoreFunctionMetadata;
	readonly versions: CoreFunctionVersions;
	readonly featureVersion: number;
	readonly counts: CoreFunctionLiveStorageCounts;
	readonly liveUseVisits: number;
	readonly deadUseSkips: number;
	readonly trackUseTraversal: boolean;
	readonly columns: CoreFunctionRecordColumns;
	readonly freeRanges: {
		readonly blockParameterFreeBySize: FreeRanges;
		readonly handlerArgumentFreeBySize: FreeRanges;
		readonly operandFreeBySize: FreeRanges;
		readonly terminatorEdgeFreeBySize: FreeRanges;
	};
}

function checkRange(start: number, count: number, capacity: number): void {
	if (
		!Number.isSafeInteger(start) ||
		!Number.isSafeInteger(count) ||
		start < 0 ||
		count < 0 ||
		start > capacity - count
	)
		throw new Error(
			`Invalid Core function record extent [${start}, ${start + count}) of ${capacity}`,
		);
}

function checkFreeRanges(ranges: FreeRanges, capacity: number): void {
	for (let size = 1; size < ranges.length; size++) {
		const starts = ranges[size];
		if (starts === undefined) continue;
		for (const start of starts) checkRange(start, size, capacity);
	}
}

/** Check the column lengths and ranges a store kernel will address after reconstruction. */
export function checkCoreFunctionRecordExtents(record: CoreFunctionRecord): void {
	const c = record.columns;
	for (const group of ALIGNED_COLUMNS) {
		const length = c[group[0]].length;
		for (let index = 1; index < group.length; index++) {
			const name = group[index]!;
			if (c[name].length !== length)
				throw new Error(`Invalid Core function record column ${name}`);
		}
	}
	if (record.parameterCount !== c.parameters.length)
		throw new Error("Invalid Core function record parameter count");
	checkRange(record.entry, 1, c.blockLive.length);
	if (record.bodyEntry !== undefined) checkRange(record.bodyEntry, 1, c.blockLive.length);
	for (let block = 0; block < c.blockLive.length; block++) {
		if (c.blockLive[block] !== 1) continue;
		checkRange(
			c.blockParameterStart[block]!,
			c.blockParameterCount[block]!,
			c.blockParameterValues.length,
		);
		checkRange(
			c.blockHandlerArgumentStart[block]!,
			c.blockHandlerArgumentCount[block]!,
			c.handlerArguments.length,
		);
	}
	for (let instruction = 0; instruction < c.instructionOpcode.length; instruction++) {
		if (c.instructionOpcode[instruction] === CORE_DEAD_INSTRUCTION_CODE) continue;
		const operandStart = c.instructionOperandStart[instruction]!;
		const operandCount = c.instructionOperandCount[instruction]!;
		const edgeStart = c.instructionTerminatorEdgeStart[instruction]!;
		const edgeCount = c.instructionTerminatorEdgeCount[instruction]!;
		checkRange(operandStart, operandCount, c.operands.length);
		checkRange(
			c.instructionResultStart[instruction]!,
			c.instructionResultCount[instruction]!,
			c.results.length,
		);
		checkRange(edgeStart, edgeCount, c.terminatorEdgeBlock.length);
		for (let edge = edgeStart; edge < edgeStart + edgeCount; edge++) {
			checkRange(
				c.terminatorEdgeArgumentStart[edge]! - operandStart,
				c.terminatorEdgeArgumentCount[edge]!,
				operandCount,
			);
		}
	}
	checkFreeRanges(
		record.freeRanges.blockParameterFreeBySize,
		c.blockParameterValues.length,
	);
	checkFreeRanges(record.freeRanges.handlerArgumentFreeBySize, c.handlerArguments.length);
	checkFreeRanges(record.freeRanges.operandFreeBySize, c.operands.length);
	checkFreeRanges(
		record.freeRanges.terminatorEdgeFreeBySize,
		c.terminatorEdgeBlock.length,
	);
}

const STRING_ATTRIBUTES = new Set([
	"keyStringIndex",
	"methodStringIndex",
	"nameStringIndex",
	"separatorStringIndex",
	"stringIndex",
]);

const STRING_LIST_ATTRIBUTES = new Set([
	"cookedIndices",
	"keyIndices",
	"keyStringIndices",
	"nameIndices",
	"nameStringIndices",
	"rawIndices",
]);

const FUNCTION_ATTRIBUTES = new Set([
	"functionIndex",
	"methodFunctionIndex",
	"directFunctionIndex",
	"directCallTargetFunctionIndex",
	"directCallbackFunctionIndex",
	"ownerFunctionIndex",
	"shapeFunctionIndex",
]);

/** Validate references against the prepared program, where symbolic ordinals have resolved. */
export function checkCorePrimaryRecordReferences(
	record: CoreFunctionRecord,
	tables: CoreProgramTables,
	program: CoreProgram,
): void {
	const strings = tables.stringConstants.length;
	const globalCount = tables.globalCount;
	const sourcePositions = tables.sourcePositionCount;
	const checkFunction = (index: CoreAttributeValue): void => {
		if (
			typeof index !== "number" ||
			!Number.isSafeInteger(index) ||
			!program.hasFunction(index as CoreFunctionId)
		)
			throw new Error(
				`Invalid Core primary function reference ${typeof index === "number" ? index : typeof index}`,
			);
	};
	const checkString = (index: CoreAttributeValue) =>
		checkCorePrimaryTableIndex(index, strings, "string");
	const visit = (value: CoreAttributeValue, opcode: number, attribute: string): void => {
		if (value === undefined) return;
		if (STRING_ATTRIBUTES.has(attribute)) {
			if (attribute !== "methodStringIndex" || value !== -1) checkString(value);
		} else if (attribute === "bigintIndex") {
			checkCorePrimaryTableIndex(value, tables.bigintConstants.length, "BigInt");
		} else if (attribute === "templateOffset") {
			const offset = checkCorePrimaryTableIndex(
				value,
				tables.literalTemplateData.length,
				"template",
			);
			if (!tables.hasTemplateOffset(offset))
				throw new Error(`Invalid Core primary template offset ${offset}`);
		} else if (attribute === "cacheSlot" || attribute === "foreignSlot") {
			if (
				opcode === Op.createModuleNamespace &&
				attribute === "cacheSlot" &&
				value === -1
			)
				return;
			checkCorePrimaryTableIndex(value, globalCount, attribute);
		} else if (attribute === "slot" && opcode === Op.createModuleNamespace) {
			checkCorePrimaryTableIndex(value, globalCount, "namespace export");
		} else if (FUNCTION_ATTRIBUTES.has(attribute)) {
			if (
				typeof value === "number" &&
				Number.isSafeInteger(value) &&
				value < 0 &&
				attribute === "functionIndex" &&
				(opcode === Op.loadCaptured ||
					opcode === Op.storeCaptured ||
					opcode === Op.createPrivateNames)
			)
				return;
			checkFunction(value);
		} else if (STRING_LIST_ATTRIBUTES.has(attribute)) {
			if (!Array.isArray(value))
				throw new Error(`Invalid Core primary string list ${attribute}`);
			const allowsMissing = attribute === "keyIndices" || attribute === "cookedIndices";
			for (const entry of value as ReadonlyArray<CoreAttributeValue>)
				if (!allowsMissing || entry !== -1) checkString(entry);
		} else if (
			(CORE_FUNCTION_INDEX_LIST_ATTRIBUTES as ReadonlyArray<string>).includes(attribute)
		) {
			if (!Array.isArray(value))
				throw new Error(`Invalid Core primary function list ${attribute}`);
			for (const entry of value as ReadonlyArray<CoreAttributeValue>)
				checkFunction(entry);
		} else if (Array.isArray(value)) {
			for (const entry of value as ReadonlyArray<CoreAttributeValue>)
				visit(entry, opcode, "");
		} else if (value !== null && typeof value === "object") {
			for (const [key, entry] of Object.entries(value)) visit(entry, opcode, key);
		}
	};
	if (strings !== 0) checkString(record.metadata.nameStringIndex);
	const columns = record.columns;
	for (
		let instruction = 0;
		instruction < columns.instructionOpcode.length;
		instruction++
	) {
		const opcode = columns.instructionOpcode[instruction]!;
		if (opcode === CORE_DEAD_INSTRUCTION_CODE) continue;
		const position = columns.instructionSourcePosition[instruction]!;
		if (position !== -1)
			checkCorePrimaryTableIndex(position, sourcePositions, "source position");
		if (opcode >= 0) {
			const attributes = columns.instructionPayload[instruction];
			visit(attributes, opcode, "");
			if (
				opcode === Op.loadGlobal ||
				opcode === Op.storeGlobal ||
				opcode === Op.loadGlobalIndex
			)
				checkCorePrimaryTableIndex(attributes?.index, globalCount, "global slot");
		}
		const first = columns.instructionTerminatorEdgeStart[instruction]!;
		const count = columns.instructionTerminatorEdgeCount[instruction]!;
		for (let edge = first; edge < first + count; edge++) {
			const value = columns.terminatorEdgeCaseValue[edge];
			if (value?.kind === "string") checkString(value.index);
		}
	}
}

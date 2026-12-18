import { CORE_DEAD_INSTRUCTION_CODE } from "./core-function-kernel.ts";
import {
	CORE_FUNCTION_INDEX_LIST_ATTRIBUTES,
	CORE_RECORD_OWN_DATA_EFFECT_FACT,
} from "./core-internal-attributes.ts";
import type {
	CoreAttributeObject,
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
import type {
	CorePrimaryTable,
	CorePrimaryTableRelocation,
} from "./core-primary-program-writes.ts";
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

function mapChanged<Column>(
	values: ReadonlyArray<Column>,
	map: (value: Column) => Column,
): ReadonlyArray<Column> {
	let relocated: Array<Column> | undefined;
	for (let index = 0; index < values.length; index++) {
		const previous = values[index]!;
		const next = map(previous);
		if (!Object.is(previous, next)) (relocated ??= values.slice())[index] = next;
	}
	return relocated === undefined ? values : Object.freeze(relocated);
}

/** Rebuild the program references in a record before the validated fork can be published. */
export function relocateCorePrimaryRecordReferences(
	record: CoreFunctionRecord,
	tables: CoreProgramTables,
	program: CoreProgram,
	relocation: CorePrimaryTableRelocation,
	hasDefaultName: boolean,
): CoreFunctionRecord {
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
	const resolve = (
		table: CorePrimaryTable,
		index: unknown,
		length: number,
		name: string,
	) => checkCorePrimaryTableIndex(relocation.resolve(table, index), length, name);
	const string = (index: CoreAttributeValue) =>
		resolve("string", index, strings, "string");
	const visit = (
		value: CoreAttributeValue,
		opcode: number,
		attribute: string,
	): CoreAttributeValue => {
		if (value === undefined) return value;
		if (STRING_ATTRIBUTES.has(attribute)) {
			return attribute === "methodStringIndex" && value === -1 ? value : string(value);
		}
		if (attribute === "bigintIndex")
			return resolve("bigint", value, tables.bigintConstants.length, "BigInt");
		if (attribute === "templateOffset") {
			const offset = resolve(
				"template",
				value,
				tables.literalTemplateData.length,
				"template",
			);
			if (!tables.hasTemplateOffset(offset))
				throw new Error(`Invalid Core primary template offset ${offset}`);
			return offset;
		}
		if (attribute === "cacheSlot" || attribute === "foreignSlot") {
			if (
				opcode === Op.createModuleNamespace &&
				attribute === "cacheSlot" &&
				value === -1
			)
				return value;
			return resolve("global", value, globalCount, attribute);
		}
		if (attribute === "slot" && opcode === Op.createModuleNamespace)
			return resolve("global", value, globalCount, "namespace export");
		if (FUNCTION_ATTRIBUTES.has(attribute)) {
			if (
				typeof value === "number" &&
				Number.isSafeInteger(value) &&
				value < 0 &&
				attribute === "functionIndex" &&
				(opcode === Op.loadCaptured ||
					opcode === Op.storeCaptured ||
					opcode === Op.createPrivateNames)
			)
				return value;
			checkFunction(value);
			return value;
		}
		if (STRING_LIST_ATTRIBUTES.has(attribute)) {
			if (!Array.isArray(value))
				throw new Error(`Invalid Core primary string list ${attribute}`);
			const allowsMissing = attribute === "keyIndices" || attribute === "cookedIndices";
			return mapChanged(value as ReadonlyArray<CoreAttributeValue>, (entry) =>
				allowsMissing && entry === -1 ? entry : string(entry),
			);
		}
		if (
			(CORE_FUNCTION_INDEX_LIST_ATTRIBUTES as ReadonlyArray<string>).includes(attribute)
		) {
			if (!Array.isArray(value))
				throw new Error(`Invalid Core primary function list ${attribute}`);
			for (const entry of value as ReadonlyArray<CoreAttributeValue>)
				checkFunction(entry);
			return value as ReadonlyArray<CoreAttributeValue>;
		}
		if (Array.isArray(value))
			return mapChanged(value as ReadonlyArray<CoreAttributeValue>, (entry) =>
				visit(entry, opcode, ""),
			);
		if (value === null || typeof value !== "object") return value;
		const object = value as CoreAttributeObject;
		let relocated: Record<string, CoreAttributeValue> | undefined;
		for (const [key, entry] of Object.entries(object)) {
			const next = visit(entry, opcode, key);
			if (!Object.is(entry, next)) (relocated ??= { ...object })[key] = next;
		}
		return relocated === undefined ? object : Object.freeze(relocated);
	};
	const name = record.metadata.nameStringIndex;
	const nameStringIndex =
		strings === 0 || (hasDefaultName && !relocation.hasStringPrefix && name === 0)
			? name
			: string(name);
	const columns = record.columns;
	let instructionSourcePosition: Array<number> | undefined;
	let instructionPayload: Array<CoreInstructionAttributes | undefined> | undefined;
	let terminatorEdgeCaseValue: Array<CoreImmediate | undefined> | undefined;
	for (
		let instruction = 0;
		instruction < columns.instructionOpcode.length;
		instruction++
	) {
		const opcode = columns.instructionOpcode[instruction]!;
		if (opcode === CORE_DEAD_INSTRUCTION_CODE) continue;
		const position = columns.instructionSourcePosition[instruction]!;
		if (position !== -1) {
			const relocated = resolve("position", position, sourcePositions, "source position");
			if (position !== relocated)
				(instructionSourcePosition ??= columns.instructionSourcePosition.slice())[
					instruction
				] = relocated;
		}
		if (opcode >= 0) {
			const attributes = columns.instructionPayload[instruction];
			let relocated = visit(attributes, opcode, "") as
				| CoreInstructionAttributes
				| undefined;
			if (
				opcode === Op.loadGlobal ||
				opcode === Op.storeGlobal ||
				opcode === Op.loadGlobalIndex
			) {
				const index = resolve("global", attributes?.index, globalCount, "global slot");
				if (index !== attributes?.index)
					relocated = Object.freeze({ ...relocated, index });
			}
			if (attributes !== relocated)
				(instructionPayload ??= columns.instructionPayload.slice())[instruction] =
					relocated;
		}
		const first = columns.instructionTerminatorEdgeStart[instruction]!;
		const count = columns.instructionTerminatorEdgeCount[instruction]!;
		for (let edge = first; edge < first + count; edge++) {
			const value = columns.terminatorEdgeCaseValue[edge];
			if (value?.kind !== "string") continue;
			const index = string(value.index);
			if (index !== value.index)
				(terminatorEdgeCaseValue ??= columns.terminatorEdgeCaseValue.slice())[edge] =
					Object.freeze({ ...value, index });
		}
	}
	const facts = mapChanged(columns.facts, (fact) => {
		if (fact?.kind !== CORE_RECORD_OWN_DATA_EFFECT_FACT) return fact;
		const key = resolve("string", fact.value, strings, "returned record key");
		if (key === fact.value) return fact;
		return Object.freeze({
			...fact,
			value: key,
			validity: Object.freeze({
				kind: "summary" as const,
				digest: `${CORE_RECORD_OWN_DATA_EFFECT_FACT}:${key}`,
			}),
		});
	});
	if (
		nameStringIndex === name &&
		instructionSourcePosition === undefined &&
		instructionPayload === undefined &&
		terminatorEdgeCaseValue === undefined &&
		facts === columns.facts
	)
		return record;
	return {
		...record,
		metadata:
			nameStringIndex === name
				? record.metadata
				: Object.freeze({ ...record.metadata, nameStringIndex }),
		columns: {
			...columns,
			instructionSourcePosition:
				instructionSourcePosition ?? columns.instructionSourcePosition,
			instructionPayload: instructionPayload ?? columns.instructionPayload,
			terminatorEdgeCaseValue: terminatorEdgeCaseValue ?? columns.terminatorEdgeCaseValue,
			facts,
		},
	};
}

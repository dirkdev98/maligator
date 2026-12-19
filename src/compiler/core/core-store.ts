import { StaticDescriptionInterner } from "../shared/static-values.ts";
import type { CoreCompilationContext } from "./core-compilation.ts";
import { CoreEditor } from "./core-editor.ts";
import type { CoreInsertedInstruction } from "./core-editor.ts";
import {
	CORE_DEAD_INSTRUCTION_CODE,
	CoreFunctionKernel,
} from "./core-function-kernel.ts";
import { CoreFunctionOpcodeSites } from "./core-function-opcode-sites.ts";
import {
	checkCoreFunctionRecordExtents,
	relocateCorePrimaryRecordReferences,
} from "./core-function-record.ts";
import type { CoreFunctionRecord } from "./core-function-record.ts";
import {
	CoreInstructionChainCursor,
	CoreLiveIdCursor,
	CoreSlotCursor,
	CoreValueCursor,
} from "./core-id-cursors.ts";
import type { CoreMemoryValueSources } from "./core-ir-memory.ts";
import {
	coreBlockId,
	coreFactId,
	coreFunctionId,
	coreInstructionId,
	coreOpcodeId,
	coreValueId,
} from "./core-ir.ts";
import type {
	CoreAttributeValue,
	CoreAttributeObject,
	CoreAttributeRelocation,
	CoreBlockId,
	CoreBlockParameterSpec,
	CoreEffectRefinement,
	CoreEdge,
	CoreExceptionHandler,
	CoreFact,
	CoreFactId,
	CoreFunctionId,
	CoreFunctionMetadata,
	CoreFunctionOptions,
	CoreImmediate,
	CoreInstructionAttributes,
	CoreInstructionEffects,
	CoreInstructionId,
	CoreOpcodeDescriptor,
	CoreOpcodeId,
	CoreOpcodeRegistry,
	CoreRepresentation,
	CoreTerminatorPayload,
	CoreValueId,
} from "./core-ir.ts";
import { CorePrimaryProgramWrites } from "./core-primary-program-writes.ts";
import type {
	CorePrimaryPlainChange,
	CorePrimaryStagedWrites,
	CorePrimaryTable,
	CorePrimaryWriteConflict,
} from "./core-primary-program-writes.ts";
import { CorePrimaryOwnerOnly } from "./core-primary-reads.ts";
import type {
	CorePrimaryFallback,
	CorePrimaryReadData,
	CorePrimaryReads,
} from "./core-primary-reads.ts";
import type { CorePrimaryTrace } from "./core-primary-trace.ts";
import { CoreProgramTables, decodeCoreString } from "./core-program-tables.ts";
import type {
	CoreConstantOccurrence,
	CoreLiteralTemplateSlot,
} from "./core-program-tables.ts";
import type { CoreStaticCellIndex } from "./core-static-value-cells.ts";
import type { CoreStaticValueExclusions } from "./core-static-values.ts";

export interface CoreStoreMutation {
	readonly __coreStoreMutation: never;
}

const CORE_STORE_MUTATION = Symbol("Core store mutation") as unknown as CoreStoreMutation;

export type CoreChangeDomain =
	| "body"
	| "cfg"
	| "exceptionFlow"
	| "calls"
	| "memoryEffects"
	| "facts"
	| "normalResults"
	| "representations"
	| "specializationInputs";

export type CoreProgramChangeDomain =
	| "functions"
	| "data"
	| "sourcePositions"
	| "calls"
	| "facts"
	| "representations"
	| "specializationInputs";

export type CoreProgramFlowDomainMask = number;

export const CORE_PROGRAM_FLOW_BODY = 1 << 0;
export const CORE_PROGRAM_FLOW_CFG = 1 << 1;
export const CORE_PROGRAM_FLOW_EXCEPTION = 1 << 2;
export const CORE_PROGRAM_FLOW_CALLS = 1 << 3;
export const CORE_PROGRAM_FLOW_MEMORY = 1 << 4;
export const CORE_PROGRAM_FLOW_FACTS = 1 << 5;
export const CORE_PROGRAM_FLOW_REPRESENTATIONS = 1 << 6;
export const CORE_PROGRAM_FLOW_SPECIALIZATION = 1 << 7;
export const CORE_PROGRAM_FLOW_NORMAL_RESULTS = 1 << 8;

function programFlowDomainBit(domain: CoreChangeDomain): CoreProgramFlowDomainMask {
	switch (domain) {
		case "body":
			return CORE_PROGRAM_FLOW_BODY;
		case "cfg":
			return CORE_PROGRAM_FLOW_CFG;
		case "exceptionFlow":
			return CORE_PROGRAM_FLOW_EXCEPTION;
		case "calls":
			return CORE_PROGRAM_FLOW_CALLS;
		case "memoryEffects":
			return CORE_PROGRAM_FLOW_MEMORY;
		case "facts":
			return CORE_PROGRAM_FLOW_FACTS;
		case "normalResults":
			return CORE_PROGRAM_FLOW_NORMAL_RESULTS;
		case "representations":
			return CORE_PROGRAM_FLOW_REPRESENTATIONS;
		case "specializationInputs":
			return CORE_PROGRAM_FLOW_SPECIALIZATION;
	}
}

// Exclusion witnesses have no identity of their own. A read's data form names one by the
// order this process first observed it, which only that process can check.
const primaryWitnessSerials = new WeakMap<CoreStaticValueExclusions, number>();
let nextPrimaryWitnessSerial = 0;

function corePrimaryWitnessSerial(witness: CoreStaticValueExclusions): number {
	let serial = primaryWitnessSerials.get(witness);
	if (serial === undefined)
		primaryWitnessSerials.set(witness, (serial = nextPrimaryWitnessSerial++));
	return serial;
}

export interface CoreFunctionVersions {
	readonly body: number;
	readonly cfg: number;
	readonly exceptionFlow: number;
	readonly calls: number;
	readonly memoryEffects: number;
	readonly facts: number;
	readonly normalResults: number;
	readonly representations: number;
	readonly specializationInputs: number;
}

export function coreFunctionVersionsAreCurrent(
	fn: CoreFunctionStore,
	snapshot: CoreFunctionVersions,
): boolean {
	return (
		snapshot.body === fn.version("body") &&
		snapshot.cfg === fn.version("cfg") &&
		snapshot.exceptionFlow === fn.version("exceptionFlow") &&
		snapshot.calls === fn.version("calls") &&
		snapshot.memoryEffects === fn.version("memoryEffects") &&
		snapshot.facts === fn.version("facts") &&
		snapshot.normalResults === fn.version("normalResults") &&
		snapshot.representations === fn.version("representations") &&
		snapshot.specializationInputs === fn.version("specializationInputs")
	);
}

export interface CoreProgramVersions {
	readonly functions: number;
	readonly data: number;
	readonly sourcePositions: number;
	readonly calls: number;
	readonly facts: number;
	readonly representations: number;
	readonly specializationInputs: number;
}

export interface CoreChangeSet {
	readonly function: CoreFunctionId;
	readonly domains: ReadonlyArray<CoreChangeDomain>;
	readonly programDomains: ReadonlyArray<CoreProgramChangeDomain>;
	readonly blocks: ReadonlyArray<CoreBlockId>;
	readonly instructions: ReadonlyArray<CoreInstructionId>;
	readonly values: ReadonlyArray<CoreValueId>;
	readonly facts: ReadonlyArray<CoreFactId>;
	readonly edges: ReadonlyArray<CoreChangedEdge>;
	readonly calls: ReadonlyArray<CoreInstructionId>;
	readonly edits: number;
}

export interface CoreChangedEdge {
	readonly kind: "control-flow" | "exception";
	readonly source: CoreBlockId;
	readonly target: CoreBlockId;
}

export interface CoreUse {
	readonly instruction: CoreInstructionId;
	readonly operand: number;
}

export interface CoreFunctionLiveStorageCounts {
	readonly blocks: number;
	readonly instructions: number;
	readonly values: number;
	readonly uses: number;
	readonly operands: number;
	readonly blockParameters: number;
	readonly terminatorEdges: number;
	readonly terminatorArguments: number;
	readonly handlerArguments: number;
	readonly facts: number;
	readonly effectRefinements: number;
}

export interface CoreConstructionStatistics {
	readonly virtualPhisCreated: number;
	readonly virtualPhisCollapsed: number;
	readonly materializedBlockParameters: number;
	readonly edgeArgumentsEmitted: number;
	readonly definitionSnapshotEntriesCopied: number;
	readonly aliasResolutions: number;
	readonly maximumUnresolvedPhiDepth: number;
}

export interface CoreBlockLayout {
	readonly live: boolean;
	readonly firstInstruction: number;
	readonly lastInstruction: number;
	readonly parameterStart: number;
	readonly parameterCount: number;
}

export interface CoreInstructionLayout {
	readonly live: boolean;
	readonly opcode: number;
	readonly block: number;
	readonly previous: number;
	readonly next: number;
	readonly operandStart: number;
	readonly operandCount: number;
	readonly resultStart: number;
	readonly resultCount: number;
	readonly sourcePosition: number;
	readonly effectRefinementRef: number;
}

export interface CoreEffectRefinementLayout {
	readonly live: boolean;
}

export interface CoreValueLayout {
	readonly live: boolean;
	readonly definitionKind: "block-parameter" | "instruction";
	readonly definitionOwner: number;
	readonly definitionIndex: number;
	readonly firstUse: number;
	readonly useCount: number;
}

export interface CoreUseLayout {
	readonly live: boolean;
	readonly value: CoreValueId;
	readonly instruction: CoreInstructionId;
	readonly operand: number;
	readonly previous: number;
	readonly next: number;
}

export interface CoreSourcePosition {
	readonly line: number;
	readonly column: number;
	readonly inlinedFunctionIndex?: number;
	readonly callerPosId?: number;
}

export interface CoreProgramDataTables {
	readonly stringConstants?: ReadonlyArray<ReadonlyArray<number>>;
	readonly bigintConstants?: ReadonlyArray<bigint>;
	readonly literalTemplateData?: ReadonlyArray<number>;
	readonly sourcePositions?: ReadonlyArray<CoreSourcePosition>;
	readonly globalCount?: number;
}

export type CoreInstructionKind =
	| "operation"
	| "jump"
	| "branch"
	| "guard"
	| "switch"
	| "return"
	| "throw"
	| "unreachable";

export type CoreInstructionHeader =
	| Exclude<CoreInstructionKind, "operation">
	| CoreOpcodeDescriptor;

const REPRESENTATIONS = [
	"boxed",
	"f64",
	"i32",
	"boolean",
	"string",
	"string-span",
	"projected-elements",
	"dense-elements",
	"scalarized-object",
] as const satisfies ReadonlyArray<CoreRepresentation>;

const REPRESENTATION_IDS = new Map<CoreRepresentation, number>(
	REPRESENTATIONS.map((representation, index) => [representation, index]),
);
const BLOCK_PARAMETER_ROLES = ["value", "exception"] as const;
type CoreValueDefinitionKind = 0 | 1;

export const CORE_TERMINATOR_CODES = {
	jump: -1,
	branch: -2,
	guard: -3,
	switch: -4,
	return: -5,
	throw: -6,
	unreachable: -7,
} as const satisfies Record<Exclude<CoreInstructionKind, "operation">, number>;

const TERMINATOR_KINDS: Array<Exclude<CoreInstructionKind, "operation"> | undefined> = [];
for (const [kind, code] of Object.entries(CORE_TERMINATOR_CODES))
	TERMINATOR_KINDS[-code] = kind as Exclude<CoreInstructionKind, "operation">;

const FUNCTION_DOMAINS: ReadonlyArray<CoreChangeDomain> = [
	"body",
	"cfg",
	"exceptionFlow",
	"calls",
	"memoryEffects",
	"facts",
	"normalResults",
	"representations",
	"specializationInputs",
];

const PROGRAM_DOMAINS: ReadonlyArray<CoreProgramChangeDomain> = [
	"functions",
	"data",
	"sourcePositions",
	"calls",
	"facts",
	"representations",
	"specializationInputs",
];

function defaultMetadata(parameterCount: number): CoreFunctionMetadata {
	return {
		sourcePath: "<core>",
		sourceStrict: false,
		nameStringIndex: 0,
		length: parameterCount,
		mappedArguments: false,
		mappedArgumentSlots: [],
		capturedCount: 0,
		strict: false,
		isClassConstructor: false,
		isDerivedConstructor: false,
		hasPrototype: true,
		lexicalThis: false,
	};
}

function checkedCount(value: number, name: string): number {
	if (!Number.isSafeInteger(value) || value < 0) {
		throw new Error(`${name} must be a non-negative safe integer, received ${value}`);
	}
	return value;
}

function freezeImmediate(value: CoreImmediate): CoreImmediate {
	return Object.freeze({ ...value });
}

// Verification relies on this ownership boundary admitting only acyclic data records and arrays.
function freezeAttribute(
	value: CoreAttributeValue,
	ancestors: Set<object>,
): CoreAttributeValue {
	if (
		value === undefined ||
		value === null ||
		typeof value === "boolean" ||
		typeof value === "number" ||
		typeof value === "string"
	)
		return value;
	if (typeof value !== "object")
		throw new Error("Core instruction attributes contain a non-data value");
	if (ancestors.has(value))
		throw new Error("Core instruction attributes contain cyclic data");
	ancestors.add(value);
	let copy: CoreAttributeValue;
	if (Array.isArray(value)) {
		const input = value as ReadonlyArray<CoreAttributeValue>;
		const array = new Array<CoreAttributeValue>(input.length);
		for (let index = 0; index < array.length; index++) {
			if (index in input) array[index] = freezeAttribute(input[index], ancestors);
		}
		copy = array;
	} else {
		const prototype = Object.getPrototypeOf(value) as unknown;
		if (prototype !== Object.prototype && prototype !== null) {
			throw new Error("Core instruction attributes contain a non-data object");
		}
		const record: Record<string, CoreAttributeValue> = {};
		const keys = Object.keys(value);
		// Snapshot siblings before traversing nested accessors that can mutate the input.
		for (const key of keys) {
			const entry = (value as CoreAttributeObject)[key];
			// Assignment would send an own `__proto__` key to the inherited setter.
			if (key === "__proto__") {
				Object.defineProperty(record, key, {
					value: entry,
					enumerable: true,
					writable: true,
					configurable: true,
				});
			} else record[key] = entry;
		}
		for (const key of keys) record[key] = freezeAttribute(record[key], ancestors);
		copy = record;
	}
	ancestors.delete(value);
	return Object.freeze(copy);
}

function freezeAttributes(
	attributes: CoreInstructionAttributes,
): CoreInstructionAttributes {
	if (attributes === EMPTY_CORE_INSTRUCTION_ATTRIBUTES) return attributes;
	return freezeAttribute(attributes, new Set()) as CoreInstructionAttributes;
}

const EMPTY_CORE_INSTRUCTION_ATTRIBUTES: CoreInstructionAttributes = Object.freeze({});
const EMPTY_CORE_INSTRUCTION_OUTPUTS: ReadonlyArray<CoreValueId> = Object.freeze([]);

function freezeEffects(effects: CoreInstructionEffects): CoreInstructionEffects {
	return Object.freeze({
		...effects,
		reads: Object.freeze([...effects.reads]),
		writes: Object.freeze([...effects.writes]),
	});
}

function freezeRefinement(
	refinement: CoreEffectRefinement | undefined,
): CoreEffectRefinement | undefined {
	return refinement === undefined
		? undefined
		: Object.freeze({
				effects: freezeEffects(refinement.effects),
				proof: refinement.proof,
			});
}

function freezeMetadata(metadata: CoreFunctionMetadata): CoreFunctionMetadata {
	return Object.freeze({
		...metadata,
		mappedArgumentSlots: Object.freeze([...metadata.mappedArgumentSlots]),
	});
}

function freezeUnknown(value: unknown): unknown {
	if (Array.isArray(value)) return Object.freeze(value.map(freezeUnknown));
	if (value !== null && typeof value === "object") {
		const prototype = Object.getPrototypeOf(value) as unknown;
		if (prototype === Object.prototype || prototype === null) {
			return Object.freeze(
				Object.fromEntries(
					Object.entries(value).map(([key, entry]) => [key, freezeUnknown(entry)]),
				),
			);
		}
		return Object.freeze(value);
	}
	return value;
}

function freezeFact(id: CoreFactId, fact: Omit<CoreFact, "id">): CoreFact {
	return Object.freeze({
		...fact,
		id,
		value: freezeUnknown(fact.value),
		claims: Object.freeze(
			fact.claims.map((claim) =>
				Object.freeze(
					claim.kind === "effect"
						? { ...claim, effects: freezeEffects(claim.effects) }
						: claim.kind === "identity"
							? { ...claim, identities: Object.freeze([...claim.identities]) }
							: claim.kind === "shape"
								? { ...claim, shapes: Object.freeze([...claim.shapes]) }
								: { ...claim },
				),
			),
		),
		validity: Object.freeze({ ...fact.validity }),
		obligations: Object.freeze(
			fact.obligations.map((obligation) => Object.freeze({ ...obligation })),
		),
	});
}

function terminatorOperands(payload: CoreTerminatorPayload): Array<CoreValueId> {
	switch (payload.kind) {
		case "jump":
			return [...payload.edge.arguments];
		case "branch":
			return [
				payload.condition,
				...payload.consequent.arguments,
				...payload.alternate.arguments,
			];
		case "guard":
			return [
				payload.condition,
				...payload.success.arguments,
				...payload.fallback.arguments,
			];
		case "switch":
			return [
				payload.discriminant,
				...payload.cases.flatMap(({ edge }) => edge.arguments),
				...payload.default.arguments,
			];
		case "return":
		case "throw":
			return [payload.value];
		case "unreachable":
			return [];
	}
}

interface CoreLocalRelocations {
	readonly block: (id: CoreBlockId) => CoreBlockId;
	readonly instruction: (id: CoreInstructionId) => CoreInstructionId;
	readonly value: (id: CoreValueId) => CoreValueId;
	readonly fact: (id: CoreFactId) => CoreFactId;
}

function relocateAttributePath(
	value: CoreAttributeValue,
	path: ReadonlyArray<string>,
	pathIndex: number,
	relocation: CoreAttributeRelocation,
	relocations: CoreLocalRelocations,
): CoreAttributeValue {
	if (value === undefined) return value;
	if (value === null || typeof value !== "object" || Array.isArray(value)) {
		throw new Error(
			`Core attribute relocation ${path.join(".")} crosses non-object data`,
		);
	}
	const key = path[pathIndex]!;
	const child = (value as Readonly<Record<string, CoreAttributeValue>>)[key];
	if (child === undefined) return value;
	let replacement: CoreAttributeValue;
	if (pathIndex + 1 < path.length) {
		replacement = relocateAttributePath(
			child,
			path,
			pathIndex + 1,
			relocation,
			relocations,
		);
	} else {
		const relocate = relocations[relocation.kind] as (id: never) => number;
		if (relocation.cardinality === "one") {
			if (!Number.isSafeInteger(child)) {
				throw new Error(
					`Core attribute relocation ${path.join(".")} requires one local ID`,
				);
			}
			replacement = relocate(child as never);
		} else {
			if (!Array.isArray(child) || !child.every(Number.isSafeInteger)) {
				throw new Error(`Core attribute relocation ${path.join(".")} requires local IDs`);
			}
			replacement = Object.freeze(child.map((id) => relocate(id as never)));
		}
	}
	if (replacement === child) return value;
	return Object.freeze({ ...value, [key]: replacement });
}

function relocateInstructionAttributes(
	attributes: CoreInstructionAttributes,
	contracts: ReadonlyArray<CoreAttributeRelocation>,
	relocations: CoreLocalRelocations,
): CoreInstructionAttributes {
	let relocated: CoreAttributeValue = attributes;
	for (const contract of contracts) {
		relocated = relocateAttributePath(relocated, contract.path, 0, contract, relocations);
	}
	return relocated as CoreInstructionAttributes;
}

export class CoreFunctionStore {
	readonly id: CoreFunctionId;
	readonly registry: CoreOpcodeRegistry;
	readonly generation: number;
	#program: CoreProgram;
	#isGenerator: boolean;
	#isAsync: boolean;
	#parameterCount: number;
	#metadata: CoreFunctionMetadata;
	readonly #parameters: Array<CoreValueId> = [];
	#entry: CoreBlockId | undefined;
	#bodyEntry: CoreBlockId | undefined;
	#activeEditor = false;
	#sealed = false;
	#retired = false;

	readonly #versions: Record<CoreChangeDomain, number> = {
		body: 0,
		cfg: 0,
		exceptionFlow: 0,
		calls: 0,
		memoryEffects: 0,
		facts: 0,
		normalResults: 0,
		representations: 0,
		specializationInputs: 0,
	};
	#featureVersion = 0;
	#memoryValueSources: CoreMemoryValueSources | undefined;
	#staticValueExclusions: CoreStaticValueExclusions | undefined;

	readonly #blockLive: Array<number> = [];
	readonly #blockFirstInstruction: Array<number> = [];
	readonly #blockLastInstruction: Array<number> = [];
	readonly #blockParameterStart: Array<number> = [];
	readonly #blockParameterCount: Array<number> = [];
	readonly #blockHandlerBlock: Array<number> = [];
	readonly #blockHandlerArgumentStart: Array<number> = [];
	readonly #blockHandlerArgumentCount: Array<number> = [];
	readonly #handlerBlocks: Array<CoreBlockId> = [];
	readonly #handlerBlockIndexes: Array<number> = [];
	readonly #blockParameterValues: Array<CoreValueId> = [];
	readonly #blockParameterRoles: Array<number> = [];
	readonly #blockParameterFreeBySize: Array<Array<number> | undefined> = [];
	readonly #handlerArguments: Array<CoreValueId> = [];
	readonly #handlerArgumentBlock: Array<number> = [];
	readonly #handlerArgumentPreviousUse: Array<number> = [];
	readonly #handlerArgumentNextUse: Array<number> = [];
	readonly #handlerArgumentFreeBySize: Array<Array<number> | undefined> = [];

	readonly #instructionOpcode: Array<number> = [];
	readonly #instructionBlock: Array<number> = [];
	readonly #instructionPrevious: Array<number> = [];
	readonly #instructionNext: Array<number> = [];
	readonly #instructionOperandStart: Array<number> = [];
	readonly #instructionOperandCount: Array<number> = [];
	readonly #instructionResultStart: Array<number> = [];
	readonly #instructionResultCount: Array<number> = [];
	readonly #instructionSourcePosition: Array<number> = [];
	readonly #instructionEffectRefinementRef: Array<number> = [];
	readonly #instructionTerminatorEdgeStart: Array<number> = [];
	readonly #instructionTerminatorEdgeCount: Array<number> = [];
	readonly #instructionTerminatorFact: Array<number> = [];
	readonly #instructionPayload: Array<CoreInstructionAttributes | undefined> = [];
	readonly #operands: Array<CoreValueId> = [];
	readonly #operandUses: Array<number> = [];
	readonly #operandFreeBySize: Array<Array<number> | undefined> = [];
	readonly #results: Array<CoreValueId> = [];
	readonly #terminatorEdgeBlock: Array<CoreBlockId> = [];
	readonly #terminatorEdgeArgumentStart: Array<number> = [];
	readonly #terminatorEdgeArgumentCount: Array<number> = [];
	readonly #terminatorEdgeCaseValue: Array<CoreImmediate | undefined> = [];
	readonly #terminatorEdgeFreeBySize: Array<Array<number> | undefined> = [];

	readonly #valueLive: Array<number> = [];
	readonly #valueRepresentation: Array<number> = [];
	readonly #valueDefinitionKind: Array<number> = [];
	readonly #valueDefinitionOwner: Array<number> = [];
	readonly #valueDefinitionIndex: Array<number> = [];
	readonly #valueFirstUse: Array<number> = [];
	readonly #valueUseCount: Array<number> = [];
	readonly #valueFirstHandlerUse: Array<number> = [];
	readonly #valueHandlerUseCount: Array<number> = [];

	readonly #useLive: Array<number> = [];
	readonly #useValue: Array<CoreValueId> = [];
	readonly #useInstruction: Array<CoreInstructionId> = [];
	readonly #useOperand: Array<number> = [];
	readonly #usePrevious: Array<number> = [];
	readonly #useNext: Array<number> = [];
	readonly #freeUses: Array<number> = [];
	#liveUseVisits = 0;
	#deadUseSkips = 0;
	#trackUseTraversal = false;
	#liveBlocks = 0;
	#liveInstructions = 0;
	#liveInstructionResults = 0;
	#liveOperands = 0;
	#liveBlockParameters = 0;
	#liveTerminatorEdges = 0;
	#liveTerminatorArguments = 0;
	#liveHandlerArguments = 0;
	#liveFacts = 0;
	#liveEffectRefinements = 0;

	readonly #facts: Array<CoreFact | undefined> = [];
	readonly #effectRefinements: Array<CoreEffectRefinement | undefined> = [];
	// ID snapshots stay unfrozen because V8 does not inline iteration over frozen
	// arrays: every for-of step over one allocates an iterator result, and these are
	// the compiler's most iterated arrays. Their readonly types keep callers from
	// mutating the shared snapshot.
	#sealedBlocks: ReadonlyArray<CoreBlockId> | undefined;
	#sealedInstructions: ReadonlyArray<CoreInstructionId> | undefined;
	#blockSnapshot: ReadonlyArray<CoreBlockId> | undefined;
	#instructionSnapshot: ReadonlyArray<CoreInstructionId> | undefined;
	#opcodeSites: CoreFunctionOpcodeSites | undefined;
	readonly #descriptorsByOpcode: ReadonlyArray<CoreOpcodeDescriptor>;
	readonly #namesByOpcode: ReadonlyArray<string>;
	readonly kernel: CoreFunctionKernel;

	constructor(
		mutation: CoreStoreMutation,
		program: CoreProgram,
		id: CoreFunctionId,
		options: CoreFunctionOptions,
		generation = program.generation,
		storage?: CoreFunctionStore,
		record?: CoreFunctionRecord,
	) {
		this.#requireMutation(mutation);
		this.#program = program;
		this.id = id;
		this.registry = program.registry;
		this.#descriptorsByOpcode = this.registry.descriptorIndex;
		this.#namesByOpcode = this.registry.nameIndex;
		this.generation = generation;
		this.#isGenerator = options.isGenerator === true;
		this.#isAsync = options.isAsync === true;
		this.#parameterCount = checkedCount(
			options.parameterCount ?? 0,
			"Core parameter count",
		);
		this.#metadata =
			record?.metadata ??
			freezeMetadata({
				...defaultMetadata(this.#parameterCount),
				...options.metadata,
				mappedArgumentSlots: [...(options.metadata?.mappedArgumentSlots ?? [])],
			});
		if (storage !== undefined) {
			this.#parameters = storage.#parameters;
			this.#entry = storage.#entry;
			this.#bodyEntry = storage.#bodyEntry;
			this.#liveBlocks = storage.#liveBlocks;
			this.#liveInstructions = storage.#liveInstructions;
			this.#liveInstructionResults = storage.#liveInstructionResults;
			this.#liveOperands = storage.#liveOperands;
			this.#liveBlockParameters = storage.#liveBlockParameters;
			this.#liveTerminatorEdges = storage.#liveTerminatorEdges;
			this.#liveTerminatorArguments = storage.#liveTerminatorArguments;
			this.#liveHandlerArguments = storage.#liveHandlerArguments;
			this.#liveFacts = storage.#liveFacts;
			this.#liveEffectRefinements = storage.#liveEffectRefinements;
			this.#blockLive = storage.#blockLive;
			this.#blockFirstInstruction = storage.#blockFirstInstruction;
			this.#blockLastInstruction = storage.#blockLastInstruction;
			this.#blockParameterStart = storage.#blockParameterStart;
			this.#blockParameterCount = storage.#blockParameterCount;
			this.#blockHandlerBlock = storage.#blockHandlerBlock;
			this.#blockHandlerArgumentStart = storage.#blockHandlerArgumentStart;
			this.#blockHandlerArgumentCount = storage.#blockHandlerArgumentCount;
			this.#handlerBlocks = storage.#handlerBlocks;
			this.#handlerBlockIndexes = storage.#handlerBlockIndexes;
			this.#blockParameterValues = storage.#blockParameterValues;
			this.#blockParameterRoles = storage.#blockParameterRoles;
			this.#blockParameterFreeBySize = storage.#blockParameterFreeBySize;
			this.#handlerArguments = storage.#handlerArguments;
			this.#handlerArgumentBlock = storage.#handlerArgumentBlock;
			this.#handlerArgumentPreviousUse = storage.#handlerArgumentPreviousUse;
			this.#handlerArgumentNextUse = storage.#handlerArgumentNextUse;
			this.#handlerArgumentFreeBySize = storage.#handlerArgumentFreeBySize;
			this.#instructionOpcode = storage.#instructionOpcode;
			this.#instructionBlock = storage.#instructionBlock;
			this.#instructionPrevious = storage.#instructionPrevious;
			this.#instructionNext = storage.#instructionNext;
			this.#instructionOperandStart = storage.#instructionOperandStart;
			this.#instructionOperandCount = storage.#instructionOperandCount;
			this.#instructionResultStart = storage.#instructionResultStart;
			this.#instructionResultCount = storage.#instructionResultCount;
			this.#instructionSourcePosition = storage.#instructionSourcePosition;
			this.#instructionEffectRefinementRef = storage.#instructionEffectRefinementRef;
			this.#instructionTerminatorEdgeStart = storage.#instructionTerminatorEdgeStart;
			this.#instructionTerminatorEdgeCount = storage.#instructionTerminatorEdgeCount;
			this.#instructionTerminatorFact = storage.#instructionTerminatorFact;
			this.#instructionPayload = storage.#instructionPayload;
			this.#operands = storage.#operands;
			this.#operandUses = storage.#operandUses;
			this.#operandFreeBySize = storage.#operandFreeBySize;
			this.#results = storage.#results;
			this.#terminatorEdgeBlock = storage.#terminatorEdgeBlock;
			this.#terminatorEdgeArgumentStart = storage.#terminatorEdgeArgumentStart;
			this.#terminatorEdgeArgumentCount = storage.#terminatorEdgeArgumentCount;
			this.#terminatorEdgeCaseValue = storage.#terminatorEdgeCaseValue;
			this.#terminatorEdgeFreeBySize = storage.#terminatorEdgeFreeBySize;
			this.#valueLive = storage.#valueLive;
			this.#valueRepresentation = storage.#valueRepresentation;
			this.#valueDefinitionKind = storage.#valueDefinitionKind;
			this.#valueDefinitionOwner = storage.#valueDefinitionOwner;
			this.#valueDefinitionIndex = storage.#valueDefinitionIndex;
			this.#valueFirstUse = storage.#valueFirstUse;
			this.#valueUseCount = storage.#valueUseCount;
			this.#valueFirstHandlerUse = storage.#valueFirstHandlerUse;
			this.#valueHandlerUseCount = storage.#valueHandlerUseCount;
			this.#useLive = storage.#useLive;
			this.#useValue = storage.#useValue;
			this.#useInstruction = storage.#useInstruction;
			this.#useOperand = storage.#useOperand;
			this.#usePrevious = storage.#usePrevious;
			this.#useNext = storage.#useNext;
			this.#freeUses = storage.#freeUses;
			this.#facts = storage.#facts;
			this.#effectRefinements = storage.#effectRefinements;
			for (const domain of FUNCTION_DOMAINS)
				this.#versions[domain] = storage.#versions[domain] + 1;
			this.#featureVersion = storage.#featureVersion + 1;
		}
		if (record !== undefined) {
			this.#entry = record.entry;
			this.#bodyEntry = record.bodyEntry;
			this.#liveBlocks = record.counts.blocks;
			this.#liveInstructions = record.counts.instructions;
			this.#liveInstructionResults = record.counts.values - record.counts.blockParameters;
			this.#liveOperands = record.counts.operands;
			this.#liveBlockParameters = record.counts.blockParameters;
			this.#liveTerminatorEdges = record.counts.terminatorEdges;
			this.#liveTerminatorArguments = record.counts.terminatorArguments;
			this.#liveHandlerArguments = record.counts.handlerArguments;
			this.#liveFacts = record.counts.facts;
			this.#liveEffectRefinements = record.counts.effectRefinements;
			this.#liveUseVisits = record.liveUseVisits;
			this.#deadUseSkips = record.deadUseSkips;
			this.#trackUseTraversal = record.trackUseTraversal;
			for (const domain of FUNCTION_DOMAINS)
				this.#versions[domain] = record.versions[domain];
			this.#featureVersion = record.featureVersion;
			this.#parameters = record.columns.parameters.slice();
			this.#blockLive = record.columns.blockLive.slice();
			this.#blockFirstInstruction = record.columns.blockFirstInstruction.slice();
			this.#blockLastInstruction = record.columns.blockLastInstruction.slice();
			this.#blockParameterStart = record.columns.blockParameterStart.slice();
			this.#blockParameterCount = record.columns.blockParameterCount.slice();
			this.#blockHandlerBlock = record.columns.blockHandlerBlock.slice();
			this.#blockHandlerArgumentStart = record.columns.blockHandlerArgumentStart.slice();
			this.#blockHandlerArgumentCount = record.columns.blockHandlerArgumentCount.slice();
			this.#handlerBlocks = record.columns.handlerBlocks.slice();
			this.#handlerBlockIndexes = record.columns.handlerBlockIndexes.slice();
			this.#blockParameterValues = record.columns.blockParameterValues.slice();
			this.#blockParameterRoles = record.columns.blockParameterRoles.slice();
			this.#handlerArguments = record.columns.handlerArguments.slice();
			this.#handlerArgumentBlock = record.columns.handlerArgumentBlock.slice();
			this.#handlerArgumentPreviousUse =
				record.columns.handlerArgumentPreviousUse.slice();
			this.#handlerArgumentNextUse = record.columns.handlerArgumentNextUse.slice();
			this.#instructionOpcode = record.columns.instructionOpcode.slice();
			this.#instructionBlock = record.columns.instructionBlock.slice();
			this.#instructionPrevious = record.columns.instructionPrevious.slice();
			this.#instructionNext = record.columns.instructionNext.slice();
			this.#instructionOperandStart = record.columns.instructionOperandStart.slice();
			this.#instructionOperandCount = record.columns.instructionOperandCount.slice();
			this.#instructionResultStart = record.columns.instructionResultStart.slice();
			this.#instructionResultCount = record.columns.instructionResultCount.slice();
			this.#instructionSourcePosition = record.columns.instructionSourcePosition.slice();
			this.#instructionEffectRefinementRef =
				record.columns.instructionEffectRefinementRef.slice();
			this.#instructionTerminatorEdgeStart =
				record.columns.instructionTerminatorEdgeStart.slice();
			this.#instructionTerminatorEdgeCount =
				record.columns.instructionTerminatorEdgeCount.slice();
			this.#instructionTerminatorFact = record.columns.instructionTerminatorFact.slice();
			this.#operands = record.columns.operands.slice();
			this.#operandUses = record.columns.operandUses.slice();
			this.#results = record.columns.results.slice();
			this.#terminatorEdgeBlock = record.columns.terminatorEdgeBlock.slice();
			this.#terminatorEdgeArgumentStart =
				record.columns.terminatorEdgeArgumentStart.slice();
			this.#terminatorEdgeArgumentCount =
				record.columns.terminatorEdgeArgumentCount.slice();
			this.#valueLive = record.columns.valueLive.slice();
			this.#valueRepresentation = record.columns.valueRepresentation.slice();
			this.#valueDefinitionKind = record.columns.valueDefinitionKind.slice();
			this.#valueDefinitionOwner = record.columns.valueDefinitionOwner.slice();
			this.#valueDefinitionIndex = record.columns.valueDefinitionIndex.slice();
			this.#valueFirstUse = record.columns.valueFirstUse.slice();
			this.#valueUseCount = record.columns.valueUseCount.slice();
			this.#valueFirstHandlerUse = record.columns.valueFirstHandlerUse.slice();
			this.#valueHandlerUseCount = record.columns.valueHandlerUseCount.slice();
			this.#useLive = record.columns.useLive.slice();
			this.#useValue = record.columns.useValue.slice();
			this.#useInstruction = record.columns.useInstruction.slice();
			this.#useOperand = record.columns.useOperand.slice();
			this.#usePrevious = record.columns.usePrevious.slice();
			this.#useNext = record.columns.useNext.slice();
			this.#freeUses = record.columns.freeUses.slice();
			this.#instructionPayload = record.columns.instructionPayload.slice();
			this.#terminatorEdgeCaseValue = record.columns.terminatorEdgeCaseValue.slice();
			this.#facts = record.columns.facts.slice();
			this.#effectRefinements = record.columns.effectRefinements.slice();
			this.#blockParameterFreeBySize = record.freeRanges.blockParameterFreeBySize.map(
				(starts) => starts?.slice(),
			);
			this.#handlerArgumentFreeBySize = record.freeRanges.handlerArgumentFreeBySize.map(
				(starts) => starts?.slice(),
			);
			this.#operandFreeBySize = record.freeRanges.operandFreeBySize.map((starts) =>
				starts?.slice(),
			);
			this.#terminatorEdgeFreeBySize = record.freeRanges.terminatorEdgeFreeBySize.map(
				(starts) => starts?.slice(),
			);
		}
		this.kernel = new CoreFunctionKernel(
			{
				blockLive: this.#blockLive,
				blockFirstInstruction: this.#blockFirstInstruction,
				blockLastInstruction: this.#blockLastInstruction,
				blockParameterStart: this.#blockParameterStart,
				blockParameterCount: this.#blockParameterCount,
				blockParameterValues: this.#blockParameterValues,
				blockParameterRoles: this.#blockParameterRoles,
				blockHandlerBlock: this.#blockHandlerBlock,
				blockHandlerArgumentStart: this.#blockHandlerArgumentStart,
				blockHandlerArgumentCount: this.#blockHandlerArgumentCount,
				handlerArguments: this.#handlerArguments,
				handlerArgumentBlock: this.#handlerArgumentBlock,
				handlerArgumentPreviousUse: this.#handlerArgumentPreviousUse,
				handlerArgumentNextUse: this.#handlerArgumentNextUse,
				instructionOpcode: this.#instructionOpcode,
				instructionPayload: this.#instructionPayload,
				instructionBlock: this.#instructionBlock,
				instructionPrevious: this.#instructionPrevious,
				instructionNext: this.#instructionNext,
				instructionOperandStart: this.#instructionOperandStart,
				instructionOperandCount: this.#instructionOperandCount,
				instructionResultStart: this.#instructionResultStart,
				instructionResultCount: this.#instructionResultCount,
				instructionSourcePosition: this.#instructionSourcePosition,
				instructionEffectRefinementRef: this.#instructionEffectRefinementRef,
				instructionTerminatorEdgeStart: this.#instructionTerminatorEdgeStart,
				instructionTerminatorEdgeCount: this.#instructionTerminatorEdgeCount,
				instructionTerminatorFact: this.#instructionTerminatorFact,
				operands: this.#operands,
				operandUses: this.#operandUses,
				results: this.#results,
				functionParameters: this.#parameters,
				terminatorEdgeBlock: this.#terminatorEdgeBlock,
				terminatorEdgeArgumentStart: this.#terminatorEdgeArgumentStart,
				terminatorEdgeArgumentCount: this.#terminatorEdgeArgumentCount,
				terminatorEdgeCaseValue: this.#terminatorEdgeCaseValue,
				valueLive: this.#valueLive,
				valueRepresentation: this.#valueRepresentation,
				valueDefinitionKind: this.#valueDefinitionKind,
				valueDefinitionOwner: this.#valueDefinitionOwner,
				valueDefinitionIndex: this.#valueDefinitionIndex,
				valueFirstUse: this.#valueFirstUse,
				valueUseCount: this.#valueUseCount,
				valueFirstHandlerUse: this.#valueFirstHandlerUse,
				valueHandlerUseCount: this.#valueHandlerUseCount,
				useLive: this.#useLive,
				useValue: this.#useValue,
				useInstruction: this.#useInstruction,
				useOperand: this.#useOperand,
				usePrevious: this.#usePrevious,
				useNext: this.#useNext,
			},
			() => {
				if (this.#trackUseTraversal) this.#liveUseVisits++;
			},
		);
	}

	get isGenerator(): boolean {
		return this.#isGenerator;
	}

	get isAsync(): boolean {
		return this.#isAsync;
	}

	get metadata(): CoreFunctionMetadata {
		return this.#metadata;
	}

	get parameterCount(): number {
		return this.#parameterCount;
	}

	get finished(): boolean {
		return this.#entry !== undefined;
	}

	get entry(): CoreBlockId {
		if (this.#entry === undefined)
			throw new Error(`Core function ${this.id} is unfinished`);
		return this.#entry;
	}

	get bodyEntry(): CoreBlockId | undefined {
		return this.#bodyEntry;
	}

	get versions(): CoreFunctionVersions {
		return { ...this.#versions };
	}

	get hasActiveEditor(): boolean {
		return this.#activeEditor;
	}

	version(domain: CoreChangeDomain): number {
		return this.#versions[domain];
	}

	get featureVersion(): number {
		return this.#featureVersion;
	}

	opcodeSites(): CoreFunctionOpcodeSites {
		if (this.#retired) this.#throwRetiredGeneration();
		if (this.#activeEditor) return new CoreFunctionOpcodeSites(this.#instructionOpcode);
		return (this.#opcodeSites ??= new CoreFunctionOpcodeSites(this.#instructionOpcode));
	}

	memoryValueSources(create: () => CoreMemoryValueSources): CoreMemoryValueSources {
		return (this.#memoryValueSources ??= create());
	}

	staticValueExclusions(
		context: CoreCompilationContext,
		create: () => CoreStaticValueExclusions,
	): CoreStaticValueExclusions {
		const working = this.#program.primaryWorkingFunction;
		if (working !== undefined && working !== this)
			return this.#foreignStaticValueExclusions(context, create);
		this.#program.primaryTrace?.ownerOperation("exclusion-witness-access");
		if (this.#staticValueExclusions?.context !== context)
			this.#staticValueExclusions = create();
		return this.#staticValueExclusions;
	}

	// An attempt analyzing another function records exclusions on a private fork. The join
	// installs the fork only while this function's committed witness is the one it forked.
	#foreignStaticValueExclusions(
		context: CoreCompilationContext,
		create: () => CoreStaticValueExclusions,
	): CoreStaticValueExclusions {
		const program = this.#program;
		program.primaryTrace?.ownerOperation("exclusion-witness-fork");
		const reads = program.primaryReads!;
		const key = `witness:${this.id}`;
		return reads.effect(key, "witness-fork", () => {
			const witness = this.#staticValueExclusions;
			const revision = witness?.revision;
			const reused = witness?.context === context ? witness : undefined;
			const fork = reused?.fork() ?? create();
			const replayable = reads.inCellProof && reads.replayable === this.id;
			const unchanged = () =>
				program._primaryCommittedFunction(this.id) === this &&
				this.#staticValueExclusions === witness &&
				witness?.revision === revision;
			// The join's replay of a changed function rebuilt its witness from the committed one.
			const replayed = () =>
				reads.usedInSession(key) ? undefined : reads.witnessReplay(this.id);
			return {
				value: fork,
				effect: {
					validate: () =>
						unchanged() || (replayable && !reads.usedInSession(key))
							? undefined
							: reads.usedInSession(key)
								? "witness"
								: "static-cell-witness",
					isCurrent: () => {
						const replay = replayed();
						if (replay === undefined) return unchanged();
						const current = program._primaryCommittedFunction(this.id);
						return (
							current === replay.store &&
							current.#staticValueExclusions === replay.base &&
							current.#staticValueExclusions?.revision === replay.baseRevision
						);
					},
					publish: () => {
						const replay = replayed();
						if (replay === undefined) {
							if (reused === undefined || fork.revision !== revision)
								this.#staticValueExclusions = fork;
						} else if (replay.install)
							(replay.store as CoreFunctionStore).#staticValueExclusions =
								replay.witness as CoreStaticValueExclusions;
					},
				},
			};
		});
	}

	/** The committed exclusion witness, read by a join replay without creating one. */
	_staticValueWitness(): CoreStaticValueExclusions | undefined {
		return this.#staticValueExclusions;
	}

	excludesStaticValue(context: CoreCompilationContext, value: CoreValueId): boolean {
		const program = this.#program;
		const working = program.primaryWorkingFunction;
		const exclusions =
			working !== undefined && working !== this
				? (program.primaryReads!.peek<CoreStaticValueExclusions>(`witness:${this.id}`) ??
					this.#staticValueExclusions)
				: this.#staticValueExclusions;
		const excluded =
			exclusions?.context === context && !this.#activeEditor && exclusions.has(value);
		if (working !== undefined && working !== this) {
			const reads = program.primaryReads!;
			reads.record(
				reads.inCellProof ? "static-cell-witness" : "witness",
				`${this.id}:${value}:${excluded}`,
				() => program.function(this.id).excludesStaticValue(context, value) === excluded,
				reads.journals ? { type: "exclusion", fn: this.id, value, excluded } : undefined,
			);
		}
		return excluded;
	}

	#invalidateMemoryValueSources(opcode: number): void {
		if (
			this.#memoryValueSources !== undefined &&
			opcode >= 0 &&
			this.registry.byId(opcode as CoreOpcodeId).mayWriteSlotValue
		) {
			this.#memoryValueSources = undefined;
			this.#staticValueExclusions?.invalidateSlotWrites(this);
		}
	}

	get blockCapacity(): number {
		return this.#blockLive.length;
	}

	get instructionCapacity(): number {
		return this.#instructionOpcode.length;
	}

	get valueCapacity(): number {
		return this.#valueLive.length;
	}

	get factCapacity(): number {
		return this.#facts.length;
	}

	get blockParameterCapacity(): number {
		return this.#blockParameterValues.length;
	}

	get operandCapacity(): number {
		return this.#operands.length;
	}

	get resultCapacity(): number {
		return this.#results.length;
	}

	get terminatorEdgeCapacity(): number {
		return this.#terminatorEdgeBlock.length;
	}

	get handlerArgumentCapacity(): number {
		return this.#handlerArguments.length;
	}

	get handlerBlockCount(): number {
		return this.#handlerBlocks.length;
	}

	handlerBlockAt(index: number): CoreBlockId {
		const block = this.#handlerBlocks[index];
		if (block === undefined) throw new Error(`Unknown Core handler block index ${index}`);
		return block;
	}

	get useCapacity(): number {
		return this.#useLive.length;
	}

	get effectRefinementCapacity(): number {
		return this.#effectRefinements.length;
	}

	get sealed(): boolean {
		return this.#sealed;
	}

	// Without an editor the ID walks return the shared dense snapshot, not a cursor:
	// V8 lowers array iteration as a builtin, independent of the caller's inlining
	// budget, and one cursor class for both states measured slower on the self-compile.
	blockIds(): Iterable<CoreBlockId> {
		if (this.#retired) this.#throwRetiredGeneration();
		if (this.#sealedBlocks !== undefined) return this.#sealedBlocks;
		if (!this.#activeEditor) {
			if (this.#blockSnapshot === undefined) {
				const blocks: Array<CoreBlockId> = [];
				for (let id = 0; id < this.#blockLive.length; id++) {
					if (this.#blockLive[id] === 1) blocks.push(coreBlockId(id));
				}
				this.#blockSnapshot = blocks;
			}
			return this.#blockSnapshot;
		}
		return new CoreLiveIdCursor<CoreBlockId>(this, this.#blockLive);
	}

	instructionIds(block?: CoreBlockId): Iterable<CoreInstructionId> {
		if (this.#retired) this.#throwRetiredGeneration();
		if (block === undefined && this.#sealedInstructions !== undefined)
			return this.#sealedInstructions;
		if (block === undefined && !this.#activeEditor) {
			if (this.#instructionSnapshot === undefined) {
				const instructions: Array<CoreInstructionId> = [];
				for (let id = 0; id < this.#instructionOpcode.length; id++) {
					if (this.#instructionOpcode[id]! > CORE_DEAD_INSTRUCTION_CODE)
						instructions.push(coreInstructionId(id));
				}
				this.#instructionSnapshot = instructions;
			}
			return this.#instructionSnapshot;
		}
		if (block === undefined)
			return new CoreLiveIdCursor<CoreInstructionId>(
				this,
				this.#instructionOpcode,
				CORE_DEAD_INSTRUCTION_CODE + 1,
			);
		return this.#instructionChain(block, undefined);
	}

	valueIds(): Iterable<CoreValueId> {
		if (this.#retired) this.#throwRetiredGeneration();
		return new CoreValueCursor(this, {
			blockLive: this.#blockLive,
			blockParameterStart: this.#blockParameterStart,
			blockParameterCount: this.#blockParameterCount,
			blockParameterValues: this.#blockParameterValues,
			instructionOpcode: this.#instructionOpcode,
			instructionResultStart: this.#instructionResultStart,
			instructionResultCount: this.#instructionResultCount,
			results: this.#results,
		});
	}

	/** Instructions of `block` before its terminator, read lazily as the walk advances. */
	bodyInstructionIds(block: CoreBlockId): Iterable<CoreInstructionId> {
		return this.#instructionChain(block, this.#instructionOpcode);
	}

	#instructionChain(
		block: CoreBlockId,
		opcode: ReadonlyArray<number> | undefined,
	): CoreInstructionChainCursor {
		this.#requireBlock(block);
		return new CoreInstructionChainCursor(
			this,
			this.#blockFirstInstruction,
			this.#instructionNext,
			opcode,
			block,
		);
	}

	hasBodyInstructions(block: CoreBlockId): boolean {
		this.#requireBlock(block);
		const first = this.#blockFirstInstruction[block] ?? -1;
		return first >= 0 && this.#instructionOpcode[first]! >= 0;
	}

	factIds(): Iterable<CoreFactId> {
		if (this.#retired) this.#throwRetiredGeneration();
		return new CoreSlotCursor<CoreFactId>(this, this.#facts);
	}

	assertCurrentGeneration(): void {
		if (this.#retired) this.#throwRetiredGeneration();
	}

	isBlockLive(id: CoreBlockId): boolean {
		if (this.#retired) this.#throwRetiredGeneration();
		return this.#blockLive[id] === 1;
	}

	isInstructionLive(id: CoreInstructionId): boolean {
		if (this.#retired) this.#throwRetiredGeneration();
		return (
			(this.#instructionOpcode[id] ?? CORE_DEAD_INSTRUCTION_CODE) >
			CORE_DEAD_INSTRUCTION_CODE
		);
	}

	isValueLive(id: CoreValueId): boolean {
		if (this.#retired) this.#throwRetiredGeneration();
		return this.#valueLive[id] === 1;
	}

	isFactLive(id: CoreFactId): boolean {
		if (this.#retired) this.#throwRetiredGeneration();
		return this.#facts[id] !== undefined;
	}

	effectRefinementLive(id: number): boolean {
		if (!Number.isSafeInteger(id) || id < 0 || id >= this.effectRefinementCapacity) {
			throw new Error(`Unknown Core effect-refinement row ${id}`);
		}
		return this.#effectRefinements[id] !== undefined;
	}

	effectRefinementRecord(id: number): CoreEffectRefinement {
		const refinement = this.#effectRefinements[id];
		if (refinement === undefined) {
			throw new Error(`Unknown Core effect-refinement ${id}`);
		}
		return refinement;
	}

	blockParameterValue(index: number): CoreValueId {
		const value = this.#blockParameterValues[index];
		if (value === undefined) throw new Error(`Unknown Core block parameter row ${index}`);
		return value;
	}

	blockParameterRole(index: number): "value" | "exception" {
		const role = BLOCK_PARAMETER_ROLES[this.#blockParameterRoles[index]!];
		if (role === undefined) throw new Error(`Unknown Core block parameter row ${index}`);
		return role;
	}

	resultRecord(index: number): CoreValueId {
		const value = this.#results[index];
		if (value === undefined) throw new Error(`Unknown Core result row ${index}`);
		return value;
	}

	/** Start a live instruction walk. An empty block has a negative first row. */
	blockFirstInstruction(id: CoreBlockId): number {
		this.#requireBlock(id);
		return this.#blockFirstInstruction[id] ?? -1;
	}

	blockTerminator(id: CoreBlockId): CoreInstructionId {
		this.#requireBlock(id);
		const last = this.#blockLastInstruction[id] ?? -1;
		if (last < 0 || this.#instructionOpcode[last]! >= 0) {
			throw new Error(`Core block ${id} has no terminator`);
		}
		return coreInstructionId(last);
	}

	instructionHeader(id: CoreInstructionId): CoreInstructionHeader {
		if (this.#retired) this.#throwRetiredGeneration();
		const opcode = this.#instructionOpcode[id] ?? CORE_DEAD_INSTRUCTION_CODE;
		if (opcode === CORE_DEAD_INSTRUCTION_CODE)
			throw new Error(`Unknown Core instruction ${id}`);
		if (opcode >= 0)
			return (
				this.#descriptorsByOpcode[opcode] ?? this.registry.byId(opcode as CoreOpcodeId)
			);
		const kind = TERMINATOR_KINDS[-opcode];
		if (kind === undefined) throw new Error(`Unknown Core structural opcode ${opcode}`);
		return kind;
	}

	/** Operations have canonical nonnegative ids and terminators have negative codes. */
	instructionCode(id: CoreInstructionId): number {
		if (this.#retired) this.#throwRetiredGeneration();
		const opcode = (this.#instructionOpcode[id] ?? CORE_DEAD_INSTRUCTION_CODE) | 0;
		if (opcode === CORE_DEAD_INSTRUCTION_CODE)
			throw new Error(`Unknown Core instruction ${id}`);
		return opcode;
	}

	instructionKind(id: CoreInstructionId): CoreInstructionKind {
		if (this.#retired) this.#throwRetiredGeneration();
		const opcode = this.#instructionOpcode[id] ?? CORE_DEAD_INSTRUCTION_CODE;
		if (opcode === CORE_DEAD_INSTRUCTION_CODE)
			throw new Error(`Unknown Core instruction ${id}`);
		if (opcode >= 0) return "operation";
		const kind = TERMINATOR_KINDS[-opcode];
		if (kind === undefined) throw new Error(`Unknown Core structural opcode ${opcode}`);
		return kind;
	}

	instructionBlock(id: CoreInstructionId): CoreBlockId {
		this.#requireInstruction(id);
		return coreBlockId(this.#instructionBlock[id]!);
	}

	instructionPrevious(id: CoreInstructionId): CoreInstructionId | undefined {
		this.#requireInstruction(id);
		const previous = this.#instructionPrevious[id]!;
		return previous < 0 ? undefined : coreInstructionId(previous);
	}

	instructionNext(id: CoreInstructionId): CoreInstructionId | undefined {
		this.#requireInstruction(id);
		const next = this.#instructionNext[id]!;
		return next < 0 ? undefined : coreInstructionId(next);
	}

	instructionOpcode(id: CoreInstructionId): CoreOpcodeId {
		if (this.#retired) this.#throwRetiredGeneration();
		const opcode = (this.#instructionOpcode[id] ?? CORE_DEAD_INSTRUCTION_CODE) | 0;
		if (opcode < 0) {
			if (opcode === CORE_DEAD_INSTRUCTION_CODE)
				throw new Error(`Unknown Core instruction ${id}`);
			throw new Error(`Core instruction ${id} is not an operation`);
		}
		return opcode as CoreOpcodeId;
	}

	instructionOpcodeName(id: CoreInstructionId): string {
		if (this.#retired) this.#throwRetiredGeneration();
		const opcode = this.#instructionOpcode[id] ?? CORE_DEAD_INSTRUCTION_CODE;
		if (opcode === CORE_DEAD_INSTRUCTION_CODE)
			throw new Error(`Unknown Core instruction ${id}`);
		if (opcode < 0) throw new Error(`Core instruction ${id} is not an operation`);
		return (
			this.#namesByOpcode[opcode] ?? this.registry.byId(opcode as CoreOpcodeId).opcode
		);
	}

	instructionSourcePosition(id: CoreInstructionId): number | undefined {
		this.#requireInstruction(id);
		const position = this.#instructionSourcePosition[id]!;
		return position < 0 ? undefined : position;
	}

	instructionEffectRefinement(id: CoreInstructionId): CoreEffectRefinement | undefined {
		this.#requireInstruction(id);
		const reference = this.#instructionEffectRefinementRef[id]!;
		if (reference < 0) return undefined;
		const refinement = this.#effectRefinements[reference];
		if (refinement === undefined) {
			throw new Error(
				`Core instruction ${id} references deleted effect refinement ${reference}`,
			);
		}
		return refinement;
	}

	instructionAttributes(id: CoreInstructionId): CoreInstructionAttributes {
		if (this.#retired) this.#throwRetiredGeneration();
		const opcode = this.#instructionOpcode[id] ?? CORE_DEAD_INSTRUCTION_CODE;
		if (opcode === CORE_DEAD_INSTRUCTION_CODE)
			throw new Error(`Unknown Core instruction ${id}`);
		if (opcode < 0) {
			throw new Error(`Core instruction ${id} is not an operation`);
		}
		return this.#instructionPayload[id] ?? EMPTY_CORE_INSTRUCTION_ATTRIBUTES;
	}

	valueRepresentation(id: CoreValueId): CoreRepresentation {
		this.#requireValue(id);
		return REPRESENTATIONS[this.#valueRepresentation[id]!]!;
	}

	valueUseCount(id: CoreValueId): number {
		this.#requireValue(id);
		return this.#valueUseCount[id]!;
	}

	configureUseTraversalStatistics(enabled: boolean): void {
		this.#liveUseVisits = 0;
		this.#deadUseSkips = 0;
		this.#trackUseTraversal = enabled;
	}

	useTraversalStatistics(): {
		readonly liveVisits: number;
		readonly deadSkips: number;
	} {
		return { liveVisits: this.#liveUseVisits, deadSkips: this.#deadUseSkips };
	}

	storageStatistics(): {
		readonly abandonedOperands: number;
		readonly abandonedParameters: number;
	} {
		return {
			abandonedOperands: this.#operands.length - this.#liveOperands,
			abandonedParameters: this.#blockParameterValues.length - this.#liveBlockParameters,
		};
	}

	liveStorageCounts(): CoreFunctionLiveStorageCounts {
		return {
			blocks: this.#liveBlocks,
			instructions: this.#liveInstructions,
			values: this.#liveBlockParameters + this.#liveInstructionResults,
			uses: this.#liveOperands,
			operands: this.#liveOperands,
			blockParameters: this.#liveBlockParameters,
			terminatorEdges: this.#liveTerminatorEdges,
			terminatorArguments: this.#liveTerminatorArguments,
			handlerArguments: this.#liveHandlerArguments,
			facts: this.#liveFacts,
			effectRefinements: this.#liveEffectRefinements,
		};
	}

	/** Borrow an editable function's storage between editors. */
	functionRecord(): CoreFunctionRecord {
		if (this.#activeEditor || this.#sealed || this.#retired || !this.finished)
			throw new Error(`Cannot record unavailable Core function ${this.id}`);
		return {
			kind: "core-function",
			function: this.id,
			generation: this.generation,
			entry: this.entry,
			bodyEntry: this.#bodyEntry,
			isGenerator: this.#isGenerator,
			isAsync: this.#isAsync,
			parameterCount: this.#parameterCount,
			metadata: this.#metadata,
			versions: this.versions,
			featureVersion: this.#featureVersion,
			counts: this.liveStorageCounts(),
			liveUseVisits: this.#liveUseVisits,
			deadUseSkips: this.#deadUseSkips,
			trackUseTraversal: this.#trackUseTraversal,
			columns: {
				parameters: this.#parameters,
				blockLive: this.#blockLive,
				blockFirstInstruction: this.#blockFirstInstruction,
				blockLastInstruction: this.#blockLastInstruction,
				blockParameterStart: this.#blockParameterStart,
				blockParameterCount: this.#blockParameterCount,
				blockHandlerBlock: this.#blockHandlerBlock,
				blockHandlerArgumentStart: this.#blockHandlerArgumentStart,
				blockHandlerArgumentCount: this.#blockHandlerArgumentCount,
				handlerBlocks: this.#handlerBlocks,
				handlerBlockIndexes: this.#handlerBlockIndexes,
				blockParameterValues: this.#blockParameterValues,
				blockParameterRoles: this.#blockParameterRoles,
				handlerArguments: this.#handlerArguments,
				handlerArgumentBlock: this.#handlerArgumentBlock,
				handlerArgumentPreviousUse: this.#handlerArgumentPreviousUse,
				handlerArgumentNextUse: this.#handlerArgumentNextUse,
				instructionOpcode: this.#instructionOpcode,
				instructionBlock: this.#instructionBlock,
				instructionPrevious: this.#instructionPrevious,
				instructionNext: this.#instructionNext,
				instructionOperandStart: this.#instructionOperandStart,
				instructionOperandCount: this.#instructionOperandCount,
				instructionResultStart: this.#instructionResultStart,
				instructionResultCount: this.#instructionResultCount,
				instructionSourcePosition: this.#instructionSourcePosition,
				instructionEffectRefinementRef: this.#instructionEffectRefinementRef,
				instructionTerminatorEdgeStart: this.#instructionTerminatorEdgeStart,
				instructionTerminatorEdgeCount: this.#instructionTerminatorEdgeCount,
				instructionTerminatorFact: this.#instructionTerminatorFact,
				operands: this.#operands,
				operandUses: this.#operandUses,
				results: this.#results,
				terminatorEdgeBlock: this.#terminatorEdgeBlock,
				terminatorEdgeArgumentStart: this.#terminatorEdgeArgumentStart,
				terminatorEdgeArgumentCount: this.#terminatorEdgeArgumentCount,
				valueLive: this.#valueLive,
				valueRepresentation: this.#valueRepresentation,
				valueDefinitionKind: this.#valueDefinitionKind,
				valueDefinitionOwner: this.#valueDefinitionOwner,
				valueDefinitionIndex: this.#valueDefinitionIndex,
				valueFirstUse: this.#valueFirstUse,
				valueUseCount: this.#valueUseCount,
				valueFirstHandlerUse: this.#valueFirstHandlerUse,
				valueHandlerUseCount: this.#valueHandlerUseCount,
				useLive: this.#useLive,
				useValue: this.#useValue,
				useInstruction: this.#useInstruction,
				useOperand: this.#useOperand,
				usePrevious: this.#usePrevious,
				useNext: this.#useNext,
				freeUses: this.#freeUses,
				instructionPayload: this.#instructionPayload,
				terminatorEdgeCaseValue: this.#terminatorEdgeCaseValue,
				facts: this.#facts,
				effectRefinements: this.#effectRefinements,
			},
			freeRanges: {
				blockParameterFreeBySize: this.#blockParameterFreeBySize,
				handlerArgumentFreeBySize: this.#handlerArgumentFreeBySize,
				operandFreeBySize: this.#operandFreeBySize,
				terminatorEdgeFreeBySize: this.#terminatorEdgeFreeBySize,
			},
		};
	}

	_belongsToProgram(program: CoreProgram): boolean {
		return this.#program === program;
	}

	_recordPrimaryWitnessRead(reads: CorePrimaryReads): void {
		const witness = this.#staticValueExclusions;
		const revision = witness?.revision;
		reads.record(
			"witness",
			String(this.id),
			() => this.#staticValueExclusions === witness && witness?.revision === revision,
			reads.journals
				? {
						type: "witness-revision",
						fn: this.id,
						witness: witness === undefined ? null : corePrimaryWitnessSerial(witness),
						revision: revision ?? null,
					}
				: undefined,
		);
	}

	_restorePrimaryWitness(
		mutation: CoreStoreMutation,
		witness: CoreStaticValueExclusions | undefined,
	): void {
		this.#requireMutation(mutation);
		this.#staticValueExclusions = witness;
	}

	_inheritPrimaryOwnerState(
		mutation: CoreStoreMutation,
		owner: CoreFunctionStore,
		forkExclusions: boolean,
		relocated = false,
	): void {
		this.#requireMutation(mutation);
		if (
			owner.#program !== this.#program ||
			owner.id !== this.id ||
			owner.generation !== this.generation ||
			owner.#activeEditor
		)
			throw new Error("Core primary store belongs to a different function");
		// Exact memory locations can retain program table IDs. Exclusion witnesses name
		// only function-local SSA identities, which relocation preserves.
		this.#memoryValueSources = relocated ? undefined : owner.#memoryValueSources;
		this.#staticValueExclusions = forkExclusions
			? owner.#staticValueExclusions?.fork()
			: owner.#staticValueExclusions;
		if (this.#staticValueExclusions !== undefined)
			this.#program.primaryTrace?.ownerOperation("exclusion-witness-inherited");
	}

	_denseConstructionGenerationTransfer(
		mutation: CoreStoreMutation,
		generation: number,
	): CoreFunctionStore | undefined {
		this.#requireMutation(mutation);
		if (this.#activeEditor || this.#sealed || this.#retired || !this.finished)
			throw new Error(
				`Cannot transfer unfinished or unavailable Core function ${this.id}`,
			);
		if (
			this.#blockLive.length !== this.#liveBlocks ||
			this.#instructionOpcode.length !== this.#liveInstructions ||
			this.#valueLive.length !==
				this.#liveBlockParameters + this.#liveInstructionResults ||
			this.#results.length !== this.#liveInstructionResults ||
			this.#useLive.length !== this.#liveOperands ||
			this.#operands.length !== this.#liveOperands ||
			this.#blockParameterValues.length !== this.#liveBlockParameters ||
			this.#terminatorEdgeBlock.length !== this.#liveTerminatorEdges ||
			this.#handlerArguments.length !== this.#liveHandlerArguments ||
			this.#facts.length !== this.#liveFacts ||
			this.#effectRefinements.length !== this.#liveEffectRefinements
		)
			return undefined;
		let seenTerminator = false;
		for (const opcode of this.#instructionOpcode) {
			if (opcode < 0) seenTerminator = true;
			else if (seenTerminator) return undefined;
		}
		return new CoreFunctionStore(
			mutation,
			this.#program,
			this.id,
			{
				isGenerator: this.#isGenerator,
				isAsync: this.#isAsync,
				parameterCount: this.#parameterCount,
				metadata: this.#metadata,
			},
			generation,
			this,
		);
	}

	_denseConstructionGenerationCopy(
		mutation: CoreStoreMutation,
		generation: number,
	): CoreFunctionStore {
		this.#requireMutation(mutation);
		if (this.#activeEditor) {
			throw new Error(`Core function ${this.id} has an active editor`);
		}
		if (this.#sealed) throw new Error(`Core function ${this.id} is sealed`);
		const dense = new CoreFunctionStore(
			mutation,
			this.#program,
			this.id,
			{
				isGenerator: this.#isGenerator,
				isAsync: this.#isAsync,
				parameterCount: this.#parameterCount,
				metadata: this.#metadata,
			},
			generation,
		);
		dense._beginEdit(mutation);
		const blockMap = new Int32Array(this.blockCapacity);
		const instructionMap = new Int32Array(this.instructionCapacity);
		const valueMap = new Int32Array(this.valueCapacity);
		const factMap = new Int32Array(this.factCapacity);
		blockMap.fill(-1);
		instructionMap.fill(-1);
		valueMap.fill(-1);
		factMap.fill(-1);
		const mappedBlock = (block: CoreBlockId): CoreBlockId => {
			const mapped = blockMap[block] ?? -1;
			if (mapped < 0) throw new Error(`Core block ${block} was not relocated`);
			return coreBlockId(mapped);
		};
		const mappedInstruction = (instruction: CoreInstructionId): CoreInstructionId => {
			const mapped = instructionMap[instruction] ?? -1;
			if (mapped < 0) {
				throw new Error(`Core instruction ${instruction} was not relocated`);
			}
			return coreInstructionId(mapped);
		};
		const mappedValue = (value: CoreValueId): CoreValueId => {
			const mapped = valueMap[value] ?? -1;
			if (mapped < 0) throw new Error(`Core value ${value} was not relocated`);
			return coreValueId(mapped);
		};
		const mappedFact = (fact: CoreFactId): CoreFactId => {
			const mapped = factMap[fact] ?? -1;
			if (mapped < 0) throw new Error(`Core fact ${fact} was not relocated`);
			return coreFactId(mapped);
		};

		const blocks = [...this.blockIds()];
		const operations: Array<CoreInstructionId> = [];
		for (const block of blocks) {
			const parameterStart = this.#blockParameterStart[block]!;
			const parameterCount = this.#blockParameterCount[block]!;
			const parameters = new Array<CoreBlockParameterSpec>(parameterCount);
			for (let index = 0; index < parameterCount; index++) {
				const row = parameterStart + index;
				parameters[index] = {
					representation: this.valueRepresentation(this.#blockParameterValues[row]!),
					role: BLOCK_PARAMETER_ROLES[this.#blockParameterRoles[row]!]!,
				};
			}
			const created = dense._createBlock(mutation, parameters);
			blockMap[block] = created.block;
			for (let index = 0; index < parameterCount; index++) {
				valueMap[this.#blockParameterValues[parameterStart + index]!] =
					created.values[index]!;
			}
			for (const instruction of this.instructionIds(block)) {
				if (this.instructionKind(instruction) === "operation") {
					operations.push(instruction);
				}
			}
		}

		const pendingDependencies = new Int32Array(this.instructionCapacity);
		const dependents = new Array<Array<CoreInstructionId> | undefined>(
			this.instructionCapacity,
		);
		const ready: Array<CoreInstructionId> = [];
		// Holds the last dependent (plus one) recorded for each dependency, so an
		// instruction that reads several results of one operation counts it once.
		const lastDependent = new Int32Array(this.instructionCapacity);
		for (const instruction of operations) {
			let dependencyCount = 0;
			const operandStart = this.#instructionOperandStart[instruction]!;
			const operandCount = this.#instructionOperandCount[instruction]!;
			for (let offset = 0; offset < operandCount; offset++) {
				const value = this.#operands[operandStart + offset]!;
				if ((valueMap[value] ?? -1) >= 0) continue;
				if (this.#valueDefinitionKind[value] !== 1) {
					throw new Error(`Core value ${value} has no live relocation source`);
				}
				const dependency = coreInstructionId(this.#valueDefinitionOwner[value]!);
				if (this.instructionKind(dependency) !== "operation") {
					throw new Error(`Core value ${value} is defined by a terminator`);
				}
				if (lastDependent[dependency] === instruction + 1) continue;
				lastDependent[dependency] = instruction + 1;
				dependencyCount++;
				const users = dependents[dependency];
				if (users === undefined) dependents[dependency] = [instruction];
				else users.push(instruction);
			}
			pendingDependencies[instruction] = dependencyCount;
			if (dependencyCount === 0) ready.push(instruction);
		}
		let relocatedOperations = 0;
		for (let cursor = 0; cursor < ready.length; cursor++) {
			const instruction = ready[cursor]!;
			const operandStart = this.#instructionOperandStart[instruction]!;
			const operandCount = this.#instructionOperandCount[instruction]!;
			const resultStart = this.#instructionResultStart[instruction]!;
			const resultCount = this.#instructionResultCount[instruction]!;
			const opcode = coreOpcodeId(this.#instructionOpcode[instruction]!);
			const operands = new Array<CoreValueId>(operandCount);
			for (let index = 0; index < operandCount; index++)
				operands[index] = mappedValue(this.#operands[operandStart + index]!);
			const representations = new Array<CoreRepresentation>(resultCount);
			for (let index = 0; index < resultCount; index++)
				representations[index] = this.valueRepresentation(
					this.#results[resultStart + index]!,
				);
			const created = dense._insertOperation(
				mutation,
				mappedBlock(coreBlockId(this.#instructionBlock[instruction]!)),
				undefined,
				opcode,
				operands,
				resultCount,
				representations,
				EMPTY_CORE_INSTRUCTION_ATTRIBUTES,
				this.#instructionSourcePosition[instruction]! < 0
					? undefined
					: this.#instructionSourcePosition[instruction],
				undefined,
			);
			instructionMap[instruction] = created.instruction;
			for (let index = 0; index < resultCount; index++) {
				valueMap[this.#results[resultStart + index]!] = created.outputs[index]!;
			}
			relocatedOperations++;
			for (const dependent of dependents[instruction] ?? []) {
				pendingDependencies[dependent] = pendingDependencies[dependent]! - 1;
				if (pendingDependencies[dependent] === 0) ready.push(dependent);
			}
		}
		if (relocatedOperations !== operations.length) {
			throw new Error(`Core function ${this.id} has an instruction dependency cycle`);
		}
		for (const block of blocks) {
			let before: CoreInstructionId | undefined;
			const ordered = [...this.instructionIds(block)].filter(
				(instruction) => this.instructionKind(instruction) === "operation",
			);
			for (let index = ordered.length - 1; index >= 0; index--) {
				const instruction = mappedInstruction(ordered[index]!);
				dense._moveInstruction(mutation, instruction, mappedBlock(block), before);
				before = instruction;
			}
		}

		for (const factId of this.factIds()) {
			const fact = this.fact(factId);
			factMap[factId] = dense._addFact(mutation, {
				kind: fact.kind,
				value: fact.value,
				claims: fact.claims,
				validity: fact.validity,
				obligations: fact.obligations,
				origin: fact.origin,
			});
		}
		const readTerminator = (instruction: CoreInstructionId): CoreTerminatorPayload => {
			const kind = this.instructionKind(instruction);
			if (kind === "operation") {
				throw new Error(`Core instruction ${instruction} is not a terminator`);
			}
			const operandStart = this.#instructionOperandStart[instruction]!;
			const edgeStart = this.#instructionTerminatorEdgeStart[instruction]!;
			const edge = (offset: number): CoreEdge => {
				const row = edgeStart + offset;
				const argumentStart = this.#terminatorEdgeArgumentStart[row]!;
				const argumentCount = this.#terminatorEdgeArgumentCount[row]!;
				return {
					block: this.#terminatorEdgeBlock[row]!,
					arguments: this.#operands.slice(argumentStart, argumentStart + argumentCount),
				};
			};
			switch (kind) {
				case "jump":
					return { kind, edge: edge(0) };
				case "branch":
					return {
						kind,
						condition: this.#operands[operandStart]!,
						consequent: edge(0),
						alternate: edge(1),
					};
				case "guard":
					return {
						kind,
						condition: this.#operands[operandStart]!,
						fact: coreFactId(this.#instructionTerminatorFact[instruction]!),
						success: edge(0),
						fallback: edge(1),
					};
				case "switch": {
					const edgeCount = this.#instructionTerminatorEdgeCount[instruction]!;
					return {
						kind,
						discriminant: this.#operands[operandStart]!,
						cases: Array.from({ length: edgeCount - 1 }, (_, index) => ({
							value: this.#terminatorEdgeCaseValue[edgeStart + index]!,
							edge: edge(index),
						})),
						default: edge(edgeCount - 1),
					};
				}
				case "return":
				case "throw":
					return { kind, value: this.#operands[operandStart]! };
				case "unreachable":
					return { kind };
			}
		};
		const relocateEdge = (edge: CoreEdge): CoreEdge => ({
			block: mappedBlock(edge.block),
			arguments: edge.arguments.map(mappedValue),
		});
		const relocateTerminator = (
			payload: CoreTerminatorPayload,
		): CoreTerminatorPayload => {
			switch (payload.kind) {
				case "jump":
					return { kind: payload.kind, edge: relocateEdge(payload.edge) };
				case "branch":
					return {
						kind: payload.kind,
						condition: mappedValue(payload.condition),
						consequent: relocateEdge(payload.consequent),
						alternate: relocateEdge(payload.alternate),
					};
				case "guard":
					return {
						kind: payload.kind,
						condition: mappedValue(payload.condition),
						fact: mappedFact(payload.fact),
						success: relocateEdge(payload.success),
						fallback: relocateEdge(payload.fallback),
					};
				case "switch":
					return {
						kind: payload.kind,
						discriminant: mappedValue(payload.discriminant),
						cases: payload.cases.map(({ value, edge }) => ({
							value,
							edge: relocateEdge(edge),
						})),
						default: relocateEdge(payload.default),
					};
				case "return":
				case "throw":
					return { kind: payload.kind, value: mappedValue(payload.value) };
				case "unreachable":
					return { kind: payload.kind };
			}
		};
		for (const block of blocks) {
			const terminator = this.blockTerminator(block);
			const relocated = dense._setTerminator(
				mutation,
				mappedBlock(block),
				relocateTerminator(readTerminator(terminator)),
				this.#instructionSourcePosition[terminator]! < 0
					? undefined
					: this.#instructionSourcePosition[terminator],
			);
			instructionMap[terminator] = relocated;
		}
		for (const instruction of operations) {
			const relocated = mappedInstruction(instruction);
			const opcode = coreOpcodeId(this.#instructionOpcode[instruction]!);
			dense.#instructionPayload[relocated] = relocateInstructionAttributes(
				this.#instructionPayload[instruction] ?? EMPTY_CORE_INSTRUCTION_ATTRIBUTES,
				this.registry.byId(opcode).attributeRelocations,
				{
					block: (id) => mappedBlock(coreBlockId(id)),
					instruction: (id) => mappedInstruction(coreInstructionId(id)),
					value: (id) => mappedValue(coreValueId(id)),
					fact: (id) => mappedFact(coreFactId(id)),
				},
			);
		}

		for (const factId of this.factIds()) {
			const fact = this.fact(factId);
			dense._replaceFact(mutation, mappedFact(factId), {
				kind: fact.kind,
				value: fact.value,
				claims: fact.claims.map((claim) =>
					claim.kind === "effect"
						? { ...claim, instruction: mappedInstruction(claim.instruction) }
						: { ...claim, subject: mappedValue(claim.subject) },
				),
				validity:
					fact.validity.kind === "guard"
						? {
								...fact.validity,
								instruction: mappedInstruction(fact.validity.instruction),
							}
						: fact.validity,
				obligations: fact.obligations.map((obligation) =>
					obligation.kind === "guard"
						? {
								...obligation,
								instruction: mappedInstruction(obligation.instruction),
							}
						: obligation,
				),
				origin: fact.origin,
			});
		}
		for (const instruction of operations) {
			const refinement = this.instructionEffectRefinement(instruction);
			if (refinement === undefined) continue;
			dense._setInstructionEffectRefinement(mutation, mappedInstruction(instruction), {
				effects: refinement.effects,
				proof: mappedFact(refinement.proof),
			});
		}
		for (const block of blocks) {
			const handler = this.#blockHandlerBlock[block]!;
			if (handler < 0) continue;
			const argumentStart = this.#blockHandlerArgumentStart[block]!;
			const argumentCount = this.#blockHandlerArgumentCount[block]!;
			dense._setHandler(mutation, mappedBlock(block), {
				block: mappedBlock(coreBlockId(handler)),
				arguments: Array.from({ length: argumentCount }, (_, index) =>
					mappedValue(this.#handlerArguments[argumentStart + index]!),
				),
			});
		}
		dense._finishFunction(
			mutation,
			mappedBlock(this.entry),
			this.#bodyEntry === undefined ? undefined : mappedBlock(this.#bodyEntry),
		);
		dense.#activeEditor = false;
		this.#program._editorClosed(mutation, this.id);
		for (const domain of FUNCTION_DOMAINS) {
			dense.#versions[domain] = this.#versions[domain] + 1;
		}
		dense.#featureVersion = this.#featureVersion + 1;
		return dense;
	}

	_retireConstructionGeneration(mutation: CoreStoreMutation): void {
		this.#requireMutation(mutation);
		if (this.#activeEditor) {
			throw new Error(`Core function ${this.id} has an active editor`);
		}
		this.#retired = true;
		this.#opcodeSites = undefined;
		this.kernel._retireGeneration(this.generation);
	}

	fact(id: CoreFactId): CoreFact {
		if (this.#retired) this.#throwRetiredGeneration();
		const fact = this.#facts[id];
		if (fact === undefined || fact.id !== id) throw new Error(`Unknown Core fact ${id}`);
		return fact;
	}

	_beginEdit(mutation: CoreStoreMutation): void {
		this.#requireMutation(mutation);
		if (this.#retired) this.#throwRetiredGeneration();
		if (this.#sealed || this.#program.sealed) {
			throw new Error(`Core function ${this.id} is sealed`);
		}
		if (this.#activeEditor)
			throw new Error(`Core function ${this.id} already has an editor`);
		this.#blockSnapshot = undefined;
		this.#instructionSnapshot = undefined;
		this.#activeEditor = true;
		this.#program._editorOpened(mutation, this.id);
	}

	_endEdit(mutation: CoreStoreMutation, domains: ReadonlySet<CoreChangeDomain>): void {
		this.#requireMutation(mutation);
		if (!this.#activeEditor) throw new Error(`Core function ${this.id} has no editor`);
		for (const domain of domains) this.#versions[domain]++;
		if (domains.has("body") || domains.has("cfg") || domains.has("exceptionFlow")) {
			this.#featureVersion++;
		}
		this.#program._recordFunctionChange(mutation, this.id, domains);
		this.#activeEditor = false;
		this.#program._editorClosed(mutation, this.id);
	}

	_createBlock(
		mutation: CoreStoreMutation,
		parameters: ReadonlyArray<CoreBlockParameterSpec>,
	): { readonly block: CoreBlockId; readonly values: ReadonlyArray<CoreValueId> } {
		this.#assertEditing(mutation);
		const block = coreBlockId(this.#blockLive.length);
		this.#blockLive.push(1);
		this.#liveBlocks++;
		this.#blockFirstInstruction.push(-1);
		this.#blockLastInstruction.push(-1);
		this.#blockHandlerBlock.push(-1);
		this.#blockHandlerArgumentStart.push(0);
		this.#blockHandlerArgumentCount.push(0);
		this.#handlerBlockIndexes.push(-1);
		const values = parameters.map((spec, index) =>
			this.#createValue(spec.representation ?? "boxed", 0, block, index),
		);
		this.#replaceBlockParameterRange(
			block,
			values,
			parameters.map((p) => p.role ?? "value"),
		);
		return { block, values };
	}

	_appendBlockParameter(
		mutation: CoreStoreMutation,
		block: CoreBlockId,
		spec: CoreBlockParameterSpec,
		prepend: boolean,
	): CoreValueId {
		return this._appendBlockParameters(mutation, block, [spec], prepend)[0]!;
	}

	_appendBlockParameters(
		mutation: CoreStoreMutation,
		block: CoreBlockId,
		specs: ReadonlyArray<CoreBlockParameterSpec>,
		prepend: boolean,
	): ReadonlyArray<CoreValueId> {
		this.#assertEditing(mutation);
		this.#requireBlock(block);
		if (specs.length === 0) return [];
		const start = this.#blockParameterStart[block]!;
		const count = this.#blockParameterCount[block]!;
		const added = specs.map((spec, offset) =>
			this.#createValue(
				spec.representation ?? "boxed",
				0,
				block,
				(prepend ? 0 : count) + offset,
			),
		);
		const values = new Array<CoreValueId>(count + added.length);
		const roles = new Array<"value" | "exception">(count + added.length);
		const existingOffset = prepend ? added.length : 0;
		for (let parameter = 0; parameter < count; parameter++) {
			values[existingOffset + parameter] = this.#blockParameterValues[start + parameter]!;
			roles[existingOffset + parameter] =
				BLOCK_PARAMETER_ROLES[this.#blockParameterRoles[start + parameter]!]!;
		}
		const addedOffset = prepend ? 0 : count;
		for (let offset = 0; offset < added.length; offset++) {
			values[addedOffset + offset] = added[offset]!;
			roles[addedOffset + offset] = specs[offset]!.role ?? "value";
		}
		for (const [parameterIndex, parameterValue] of values.entries()) {
			this.#valueDefinitionIndex[parameterValue] = parameterIndex;
		}
		this.#replaceBlockParameterRange(block, values, roles);
		return added;
	}

	_removeBlockParameter(
		mutation: CoreStoreMutation,
		block: CoreBlockId,
		index: number,
	): CoreValueId {
		this.#assertEditing(mutation);
		this.#requireBlock(block);
		const start = this.#blockParameterStart[block]!;
		const count = this.#blockParameterCount[block]!;
		if (!Number.isSafeInteger(index) || index < 0 || index >= count) {
			throw new Error(`Unknown Core block ${block} parameter ${index}`);
		}
		const value = this.#blockParameterValues[start + index]!;
		if (this.#valueUseCount[value] !== 0) {
			throw new Error(
				`Cannot remove Core block ${block} parameter ${index}; value ${value} is used`,
			);
		}
		const values = new Array<CoreValueId>(count - 1);
		const roles = new Array<"value" | "exception">(count - 1);
		let destination = 0;
		for (let source = 0; source < count; source++) {
			if (source === index) continue;
			const parameterValue = this.#blockParameterValues[start + source]!;
			values[destination] = parameterValue;
			roles[destination] =
				BLOCK_PARAMETER_ROLES[this.#blockParameterRoles[start + source]!]!;
			this.#valueDefinitionIndex[parameterValue] = destination;
			destination++;
		}
		this.#staticValueExclusions?.invalidateValue(this, value);
		this.#valueLive[value] = 0;
		this.#replaceBlockParameterRange(block, values, roles);
		return value;
	}

	_insertOperation(
		mutation: CoreStoreMutation,
		block: CoreBlockId,
		before: CoreInstructionId | undefined,
		opcode: CoreOpcodeId,
		operands: ReadonlyArray<CoreValueId>,
		outputCount: number,
		outputRepresentations: ReadonlyArray<CoreRepresentation> | undefined,
		attributes: CoreInstructionAttributes,
		sourcePosition: number | undefined,
		effectRefinement: CoreEffectRefinement | undefined,
	): CoreInsertedInstruction {
		this.#assertEditing(mutation);
		this.#requireBlock(block);
		if (before !== undefined && this.instructionBlock(before) !== block) {
			throw new Error(`Core instruction ${before} is not in block ${block}`);
		}
		let insertionPoint = before;
		if (insertionPoint === undefined) {
			const last = this.#blockLastInstruction[block]!;
			if (last >= 0 && this.#instructionOpcode[last]! < 0) {
				insertionPoint = coreInstructionId(last);
			}
		}
		const outputs = outputCount === 0 ? undefined : new Array<CoreValueId>(outputCount);
		const instruction = this.#allocateInstruction(
			block,
			opcode,
			operands,
			outputCount,
			outputRepresentations,
			freezeAttributes(attributes),
			sourcePosition,
			effectRefinement,
			insertionPoint,
			outputs,
		);
		this.#invalidateMemoryValueSources(opcode);
		return { instruction, outputs: outputs ?? EMPTY_CORE_INSTRUCTION_OUTPUTS };
	}

	_setTerminator(
		mutation: CoreStoreMutation,
		block: CoreBlockId,
		payload: CoreTerminatorPayload,
		sourcePosition: number | undefined,
	): CoreInstructionId {
		this.#assertEditing(mutation);
		this.#requireBlock(block);
		const last = this.#blockLastInstruction[block]!;
		if (last >= 0 && this.#instructionOpcode[last]! < 0) {
			throw new Error(`Core block ${block} already has a terminator`);
		}
		const instruction = this.#allocateInstruction(
			block,
			CORE_TERMINATOR_CODES[payload.kind],
			terminatorOperands(payload),
			0,
			undefined,
			undefined,
			sourcePosition,
			undefined,
			undefined,
		);
		this.#writeTerminatorMetadata(instruction, payload);
		return instruction;
	}

	_replaceOperation(
		mutation: CoreStoreMutation,
		instruction: CoreInstructionId,
		opcode: CoreOpcodeId,
		operands: ReadonlyArray<CoreValueId>,
		attributes: CoreInstructionAttributes,
		sourcePosition: number | undefined,
		effectRefinement: CoreEffectRefinement | undefined,
	): void {
		this.#assertEditing(mutation);
		if (this.instructionKind(instruction) !== "operation") {
			throw new Error(`Core instruction ${instruction} is not an operation`);
		}
		this.#invalidateMemoryValueSources(this.#instructionOpcode[instruction]!);
		if (this.#instructionOpcode[instruction] !== opcode) this.#opcodeSites = undefined;
		this.#instructionOpcode[instruction] = opcode;
		this.#instructionPayload[instruction] = freezeAttributes(attributes);
		this.#instructionSourcePosition[instruction] = sourcePosition ?? -1;
		this.#replaceEffectRefinement(instruction, effectRefinement);
		this._replaceOperands(mutation, instruction, operands);
	}

	_setInstructionAttributes(
		mutation: CoreStoreMutation,
		instruction: CoreInstructionId,
		attributes: CoreInstructionAttributes,
	): void {
		this.#assertEditing(mutation);
		this.#requireInstruction(instruction);
		this.#staticValueExclusions?.invalidateProducer(this, instruction);
		this.#invalidateMemoryValueSources(this.#instructionOpcode[instruction]!);
		this.#instructionPayload[instruction] = freezeAttributes(attributes);
	}

	_setInstructionEffectRefinement(
		mutation: CoreStoreMutation,
		instruction: CoreInstructionId,
		refinement: CoreEffectRefinement | undefined,
	): void {
		this.#assertEditing(mutation);
		if (this.instructionKind(instruction) !== "operation") {
			throw new Error(`Core instruction ${instruction} is not an operation`);
		}
		this.#invalidateMemoryValueSources(this.#instructionOpcode[instruction]!);
		this.#replaceEffectRefinement(instruction, refinement);
	}

	_replaceOperands(
		mutation: CoreStoreMutation,
		instruction: CoreInstructionId,
		operands: ReadonlyArray<CoreValueId>,
	): void {
		this.#assertEditing(mutation);
		this.#requireInstruction(instruction);
		this.#staticValueExclusions?.invalidateProducer(this, instruction);
		this.#invalidateMemoryValueSources(this.#instructionOpcode[instruction]!);
		this.#writeOperandRange(instruction, operands);
	}

	_replaceUseValue(
		mutation: CoreStoreMutation,
		use: number,
		replacement: CoreValueId,
	): void {
		this.#assertEditing(mutation);
		this.#requireValue(replacement);
		if (this.#useLive[use] !== 1) throw new Error(`Core use ${use} is not live`);
		const value = this.#useValue[use]!;
		if (value === replacement) return;
		const instruction = this.#useInstruction[use]!;
		const operand = this.#useOperand[use]!;
		const operandIndex = this.#instructionOperandStart[instruction]! + operand;
		if (this.#operandUses[operandIndex] !== use) {
			throw new Error(`Core use ${use} does not own its operand`);
		}
		this.#staticValueExclusions?.invalidateProducer(this, instruction);
		const previous = this.#usePrevious[use]!;
		const next = this.#useNext[use]!;
		if (previous < 0) this.#valueFirstUse[value] = next;
		else this.#useNext[previous] = next;
		if (next >= 0) this.#usePrevious[next] = previous;
		this.#valueUseCount[value] = this.#valueUseCount[value]! - 1;
		const replacementFirstUse = this.#valueFirstUse[replacement]!;
		this.#useValue[use] = replacement;
		this.#usePrevious[use] = -1;
		this.#useNext[use] = replacementFirstUse;
		if (replacementFirstUse >= 0) this.#usePrevious[replacementFirstUse] = use;
		this.#valueFirstUse[replacement] = use;
		this.#valueUseCount[replacement] = this.#valueUseCount[replacement]! + 1;
		this.#operands[operandIndex] = replacement;
		this.#invalidateMemoryValueSources(this.#instructionOpcode[instruction]!);
	}

	_replaceHandlerArgumentUse(
		mutation: CoreStoreMutation,
		use: number,
		replacement: CoreValueId,
	): void {
		this.#assertEditing(mutation);
		this.#requireValue(replacement);
		if ((this.#handlerArgumentBlock[use] ?? -1) < 0) {
			throw new Error(`Core handler argument use ${use} is not live`);
		}
		const value = this.#handlerArguments[use]!;
		if (value === replacement) return;
		this.#unlinkHandlerArgumentUse(use, value);
		this.#handlerArguments[use] = replacement;
		this.#linkHandlerArgumentUse(use, replacement);
	}

	_refreshOperandUses(mutation: CoreStoreMutation, instruction: CoreInstructionId): void {
		this.#assertEditing(mutation);
		this.#requireInstruction(instruction);
		const start = this.#instructionOperandStart[instruction]!;
		const count = this.#instructionOperandCount[instruction]!;
		for (let operand = 0; operand < count; operand++) {
			this.#deactivateUse(this.#operandUses[start + operand]!);
		}
		for (let operand = 0; operand < count; operand++) {
			this.#operandUses[start + operand] = this.#allocateUse(
				this.#operands[start + operand]!,
				instruction,
				operand,
			);
		}
	}

	_removeInstruction(mutation: CoreStoreMutation, instruction: CoreInstructionId): void {
		this.#assertEditing(mutation);
		this.#requireInstruction(instruction);
		this.#staticValueExclusions?.invalidateProducer(this, instruction);
		this.#invalidateMemoryValueSources(this.#instructionOpcode[instruction]!);
		const resultStart = this.#instructionResultStart[instruction]!;
		const resultCount = this.#instructionResultCount[instruction]!;
		for (let index = 0; index < resultCount; index++) {
			const result = this.#results[resultStart + index]!;
			if (this.#valueUseCount[result] !== 0 || this.#valueHandlerUseCount[result] !== 0) {
				throw new Error(
					`Cannot remove Core instruction ${instruction}; value ${result} is used`,
				);
			}
		}
		const operandStart = this.#instructionOperandStart[instruction]!;
		const operandCount = this.#instructionOperandCount[instruction]!;
		for (let index = 0; index < operandCount; index++) {
			this.#deactivateUse(this.#operandUses[operandStart + index]!);
		}
		this.#releaseOperandRange(operandStart, operandCount);
		this.#liveOperands -= operandCount;
		this.#instructionOperandStart[instruction] = 0;
		this.#instructionOperandCount[instruction] = 0;
		const edgeStart = this.#instructionTerminatorEdgeStart[instruction]!;
		const edgeCount = this.#instructionTerminatorEdgeCount[instruction]!;
		for (let edge = edgeStart; edge < edgeStart + edgeCount; edge++) {
			this.#liveTerminatorArguments -= this.#terminatorEdgeArgumentCount[edge]!;
		}
		this.#liveTerminatorEdges -= edgeCount;
		this.#releaseTerminatorEdgeRange(edgeStart, edgeCount);
		this.#instructionTerminatorEdgeStart[instruction] = 0;
		this.#instructionTerminatorEdgeCount[instruction] = 0;
		this.#instructionTerminatorFact[instruction] = -1;
		for (let index = 0; index < resultCount; index++) {
			this.#valueLive[this.#results[resultStart + index]!] = 0;
		}
		this.#liveInstructionResults -= resultCount;
		this.#removeEffectRefinement(instruction);
		const block = this.#instructionBlock[instruction]!;
		const previous = this.#instructionPrevious[instruction]!;
		const next = this.#instructionNext[instruction]!;
		if (previous < 0) this.#blockFirstInstruction[block] = next;
		else this.#instructionNext[previous] = next;
		if (next < 0) this.#blockLastInstruction[block] = previous;
		else this.#instructionPrevious[next] = previous;
		if (this.#instructionOpcode[instruction]! >= 0) this.#opcodeSites = undefined;
		this.#instructionOpcode[instruction] = CORE_DEAD_INSTRUCTION_CODE;
		this.#liveInstructions--;
		this.#instructionPrevious[instruction] = -1;
		this.#instructionNext[instruction] = -1;
	}

	_moveInstruction(
		mutation: CoreStoreMutation,
		instruction: CoreInstructionId,
		block: CoreBlockId,
		before: CoreInstructionId | undefined,
	): void {
		this.#assertEditing(mutation);
		if (this.instructionKind(instruction) !== "operation") {
			throw new Error(`Core instruction ${instruction} is not an operation`);
		}
		this.#requireBlock(block);
		if (before === instruction) {
			throw new Error(`Core instruction ${instruction} cannot move before itself`);
		}
		if (before !== undefined && this.instructionBlock(before) !== block) {
			throw new Error(`Core instruction ${before} is not in block ${block}`);
		}
		const oldBlock = this.#instructionBlock[instruction]!;
		const oldPrevious = this.#instructionPrevious[instruction]!;
		const oldNext = this.#instructionNext[instruction]!;
		if (oldPrevious < 0) this.#blockFirstInstruction[oldBlock] = oldNext;
		else this.#instructionNext[oldPrevious] = oldNext;
		if (oldNext < 0) this.#blockLastInstruction[oldBlock] = oldPrevious;
		else this.#instructionPrevious[oldNext] = oldPrevious;

		let insertionPoint = before;
		if (insertionPoint === undefined) {
			const last = this.#blockLastInstruction[block]!;
			if (last >= 0 && this.#instructionOpcode[last]! < 0) {
				insertionPoint = coreInstructionId(last);
			}
		}
		const beforeIndex = insertionPoint ?? -1;
		const previous =
			beforeIndex < 0
				? this.#blockLastInstruction[block]!
				: this.#instructionPrevious[beforeIndex]!;
		this.#instructionBlock[instruction] = block;
		this.#instructionPrevious[instruction] = previous;
		this.#instructionNext[instruction] = beforeIndex;
		if (previous < 0) this.#blockFirstInstruction[block] = instruction;
		else this.#instructionNext[previous] = instruction;
		if (beforeIndex < 0) this.#blockLastInstruction[block] = instruction;
		else this.#instructionPrevious[beforeIndex] = instruction;
	}

	_removeBlock(mutation: CoreStoreMutation, block: CoreBlockId): void {
		this.#assertEditing(mutation);
		this.#requireBlock(block);
		if (block === this.entry || block === this.#bodyEntry) {
			throw new Error(`Cannot remove Core entry block ${block}`);
		}
		for (const instruction of [...this.instructionIds(block)].reverse()) {
			this._removeInstruction(mutation, instruction);
		}
		const parameterStart = this.#blockParameterStart[block]!;
		const parameterCount = this.#blockParameterCount[block]!;
		for (let index = 0; index < parameterCount; index++) {
			const parameter = this.#blockParameterValues[parameterStart + index]!;
			if (
				this.#valueUseCount[parameter] !== 0 ||
				this.#valueHandlerUseCount[parameter] !== 0
			) {
				const descriptions: Array<string> = [];
				for (
					let use = this.#valueFirstUse[parameter]!;
					use >= 0;
					use = this.#useNext[use]!
				) {
					if (this.#trackUseTraversal) this.#liveUseVisits++;
					const instruction = this.#useInstruction[use]!;
					descriptions.push(
						`@${instruction}:${this.#useOperand[use]} in b${this.instructionBlock(instruction)}`,
					);
				}
				for (
					let use = this.#valueFirstHandlerUse[parameter]!;
					use >= 0;
					use = this.#handlerArgumentNextUse[use]!
				) {
					descriptions.push(`exception edge from b${this.#handlerArgumentBlock[use]}`);
				}
				throw new Error(
					`Cannot remove Core block ${block}; parameter ${parameter} is used by ${descriptions.join(", ")}`,
				);
			}
			this.#valueLive[parameter] = 0;
		}
		this.#blockLive[block] = 0;
		this.#liveBlocks--;
		this.#blockFirstInstruction[block] = -1;
		this.#blockLastInstruction[block] = -1;
		const handlerArgumentCount = this.#blockHandlerArgumentCount[block]!;
		this.#releaseHandlerArgumentRange(
			this.#blockHandlerArgumentStart[block]!,
			handlerArgumentCount,
		);
		this.#liveHandlerArguments -= handlerArgumentCount;
		if (this.#blockHandlerBlock[block]! >= 0) this.#removeHandlerBlock(block);
		this.#blockHandlerBlock[block] = -1;
		this.#blockHandlerArgumentStart[block] = 0;
		this.#blockHandlerArgumentCount[block] = 0;
		this.#replaceBlockParameterRange(block, [], []);
	}

	_setValueRepresentation(
		mutation: CoreStoreMutation,
		value: CoreValueId,
		representation: CoreRepresentation,
	): boolean {
		this.#assertEditing(mutation);
		this.#requireValue(value);
		const encoded = REPRESENTATION_IDS.get(representation);
		if (encoded === undefined)
			throw new Error(`Unknown Core representation ${representation}`);
		if (this.#valueRepresentation[value] === encoded) return false;
		this.#valueRepresentation[value] = encoded;
		return true;
	}

	_setHandler(
		mutation: CoreStoreMutation,
		block: CoreBlockId,
		handler: CoreExceptionHandler | undefined,
	): void {
		this.#assertEditing(mutation);
		this.#requireBlock(block);
		if (handler !== undefined) this.#requireBlock(handler.block);
		const oldStart = this.#blockHandlerArgumentStart[block]!;
		const oldCount = this.#blockHandlerArgumentCount[block]!;
		const nextCount = handler?.arguments.length ?? 0;
		this.#liveHandlerArguments += nextCount - oldCount;
		let start = oldStart;
		if (oldCount !== nextCount) {
			this.#releaseHandlerArgumentRange(oldStart, oldCount);
			start = this.#allocateHandlerArgumentRange(nextCount);
		} else {
			this.#deactivateHandlerArgumentRange(oldStart, oldCount);
		}
		const hadHandler = this.#blockHandlerBlock[block]! >= 0;
		if (!hadHandler && handler !== undefined) {
			this.#handlerBlockIndexes[block] = this.#handlerBlocks.length;
			this.#handlerBlocks.push(block);
		} else if (hadHandler && handler === undefined) {
			this.#removeHandlerBlock(block);
		}
		this.#blockHandlerBlock[block] = handler?.block ?? -1;
		this.#blockHandlerArgumentStart[block] = start;
		this.#blockHandlerArgumentCount[block] = nextCount;
		if (handler !== undefined) {
			for (const [index, value] of handler.arguments.entries()) {
				this.#requireValue(value);
				const use = start + index;
				this.#handlerArguments[use] = value;
				this.#handlerArgumentBlock[use] = block;
				this.#linkHandlerArgumentUse(use, value);
			}
		}
	}

	#removeHandlerBlock(block: CoreBlockId): void {
		const index = this.#handlerBlockIndexes[block]!;
		if (index < 0) throw new Error(`Core block ${block} has no handler index`);
		const last = this.#handlerBlocks.pop()!;
		if (index < this.#handlerBlocks.length) {
			this.#handlerBlocks[index] = last;
			this.#handlerBlockIndexes[last] = index;
		}
		this.#handlerBlockIndexes[block] = -1;
	}

	_replaceTerminatorPayload(
		mutation: CoreStoreMutation,
		instruction: CoreInstructionId,
		payload: CoreTerminatorPayload,
	): void {
		this.#assertEditing(mutation);
		if (this.instructionKind(instruction) === "operation") {
			throw new Error(`Core instruction ${instruction} is not a terminator`);
		}
		this.#instructionOpcode[instruction] = CORE_TERMINATOR_CODES[payload.kind];
		this.#instructionPayload[instruction] = undefined;
		this._replaceOperands(mutation, instruction, terminatorOperands(payload));
		this.#writeTerminatorMetadata(instruction, payload);
	}

	_addFact(mutation: CoreStoreMutation, fact: Omit<CoreFact, "id">): CoreFactId {
		this.#assertEditing(mutation);
		const id = coreFactId(this.#facts.length);
		this.#facts.push(freezeFact(id, fact));
		this.#liveFacts++;
		return id;
	}

	_replaceFact(
		mutation: CoreStoreMutation,
		fact: CoreFactId,
		replacement: Omit<CoreFact, "id">,
	): void {
		this.#assertEditing(mutation);
		if (!this.isFactLive(fact)) throw new Error(`Unknown Core fact ${fact}`);
		this.#facts[fact] = freezeFact(fact, replacement);
	}

	_removeFact(mutation: CoreStoreMutation, fact: CoreFactId): void {
		this.#assertEditing(mutation);
		if (!this.isFactLive(fact)) throw new Error(`Unknown Core fact ${fact}`);
		this.#facts[fact] = undefined;
		this.#liveFacts--;
	}

	_configureFunction(mutation: CoreStoreMutation, options: CoreFunctionOptions): void {
		this.#assertEditing(mutation);
		this.#isGenerator = options.isGenerator ?? this.#isGenerator;
		this.#isAsync = options.isAsync ?? this.#isAsync;
		if (
			options.parameterCount !== undefined &&
			options.parameterCount !== this.#parameterCount
		) {
			throw new Error(
				`Cannot change Core parameter count from ${this.#parameterCount} to ${options.parameterCount}`,
			);
		}
		if (options.metadata !== undefined) {
			this.#metadata = freezeMetadata({
				...this.#metadata,
				...options.metadata,
				mappedArgumentSlots:
					options.metadata.mappedArgumentSlots === undefined
						? this.#metadata.mappedArgumentSlots
						: [...options.metadata.mappedArgumentSlots],
			});
		}
	}

	_finishFunction(
		mutation: CoreStoreMutation,
		entry: CoreBlockId,
		bodyEntry: CoreBlockId | undefined,
	): void {
		this.#assertEditing(mutation);
		this.#requireBlock(entry);
		const start = this.#blockParameterStart[entry]!;
		const count = this.#blockParameterCount[entry]!;
		if (count < this.#parameterCount) {
			throw new Error(
				`Core entry block has ${count} parameters for a ${this.#parameterCount}-parameter ABI`,
			);
		}
		const values = new Array<CoreValueId>(this.#parameterCount);
		for (let index = 0; index < this.#parameterCount; index++) {
			const value = this.#blockParameterValues[start + index]!;
			this.#requireValue(value);
			if (
				this.#blockParameterRoles[start + index] !== 0 ||
				REPRESENTATIONS[this.#valueRepresentation[value]!] !== "boxed"
			) {
				throw new Error("Core ABI parameters must be boxed value parameters");
			}
			values[index] = value;
		}
		this.#parameters.splice(0, this.#parameters.length, ...values);
		this.#staticValueExclusions = undefined;
		this.#entry = entry;
		this.#bodyEntry = bodyEntry;
	}

	_seal(mutation: CoreStoreMutation): void {
		this.#requireMutation(mutation);
		if (this.#activeEditor)
			throw new Error(`Core function ${this.id} has an active editor`);
		this.#sealedBlocks = [...this.blockIds()];
		this.#sealedInstructions = [...this.instructionIds()];
		this.#memoryValueSources = undefined;
		this.#staticValueExclusions = undefined;
		this.#opcodeSites = undefined;
		this.#sealed = true;
	}

	_bumpProgramVersions(
		mutation: CoreStoreMutation,
		domains: ReadonlySet<CoreProgramChangeDomain>,
	): void {
		this.#requireMutation(mutation);
		this.#program._bumpVersions(mutation, domains);
	}

	#allocateInstruction(
		block: CoreBlockId,
		opcode: CoreOpcodeId | number,
		operands: ReadonlyArray<CoreValueId>,
		outputCount: number,
		outputRepresentations: ReadonlyArray<CoreRepresentation> | undefined,
		payload: CoreInstructionAttributes | undefined,
		sourcePosition: number | undefined,
		effectRefinement: CoreEffectRefinement | undefined,
		before: CoreInstructionId | undefined,
		outputs?: Array<CoreValueId>,
	): CoreInstructionId {
		const instruction = coreInstructionId(this.#instructionOpcode.length);
		const beforeIndex = before ?? -1;
		const previous =
			beforeIndex < 0
				? this.#blockLastInstruction[block]!
				: this.#instructionPrevious[beforeIndex]!;
		this.#liveInstructions++;
		if (opcode >= 0) this.#opcodeSites = undefined;
		this.#instructionOpcode.push(opcode);
		this.#instructionBlock.push(block);
		this.#instructionPrevious.push(previous);
		this.#instructionNext.push(beforeIndex);
		this.#instructionOperandStart.push(0);
		this.#instructionOperandCount.push(0);
		this.#instructionResultStart.push(this.#results.length);
		this.#instructionResultCount.push(outputCount);
		this.#liveInstructionResults += outputCount;
		this.#instructionSourcePosition.push(sourcePosition ?? -1);
		this.#instructionEffectRefinementRef.push(
			this.#appendEffectRefinement(effectRefinement),
		);
		this.#instructionTerminatorEdgeStart.push(0);
		this.#instructionTerminatorEdgeCount.push(0);
		this.#instructionTerminatorFact.push(-1);
		this.#instructionPayload.push(payload);
		if (previous < 0) this.#blockFirstInstruction[block] = instruction;
		else this.#instructionNext[previous] = instruction;
		if (beforeIndex < 0) this.#blockLastInstruction[block] = instruction;
		else this.#instructionPrevious[beforeIndex] = instruction;
		this.#writeOperandRange(instruction, operands);
		for (let index = 0; index < outputCount; index++) {
			const value = this.#createValue(
				outputRepresentations?.[index] ?? "boxed",
				1,
				instruction,
				index,
			);
			this.#results.push(value);
			if (outputs !== undefined) outputs[index] = value;
		}
		return instruction;
	}

	#appendEffectRefinement(refinement: CoreEffectRefinement | undefined): number {
		if (refinement === undefined) return -1;
		const reference = this.#effectRefinements.length;
		this.#effectRefinements.push(freezeRefinement(refinement));
		this.#liveEffectRefinements++;
		return reference;
	}

	#replaceEffectRefinement(
		instruction: CoreInstructionId,
		refinement: CoreEffectRefinement | undefined,
	): void {
		this.#removeEffectRefinement(instruction);
		this.#instructionEffectRefinementRef[instruction] =
			this.#appendEffectRefinement(refinement);
	}

	#removeEffectRefinement(instruction: CoreInstructionId): void {
		const reference = this.#instructionEffectRefinementRef[instruction]!;
		if (reference < 0) return;
		this.#effectRefinements[reference] = undefined;
		this.#liveEffectRefinements--;
		this.#instructionEffectRefinementRef[instruction] = -1;
	}

	#createValue(
		representation: CoreRepresentation,
		definitionKind: CoreValueDefinitionKind,
		definitionOwner: CoreBlockId | CoreInstructionId,
		definitionIndex: number,
	): CoreValueId {
		const encoded = REPRESENTATION_IDS.get(representation);
		if (encoded === undefined)
			throw new Error(`Unknown Core representation ${representation}`);
		const value = coreValueId(this.#valueLive.length);
		this.#valueLive.push(1);
		this.#valueRepresentation.push(encoded);
		this.#valueDefinitionKind.push(definitionKind);
		this.#valueDefinitionOwner.push(definitionOwner);
		this.#valueDefinitionIndex.push(definitionIndex);
		this.#valueFirstUse.push(-1);
		this.#valueUseCount.push(0);
		this.#valueFirstHandlerUse.push(-1);
		this.#valueHandlerUseCount.push(0);
		return value;
	}

	#replaceBlockParameterRange(
		block: CoreBlockId,
		values: ReadonlyArray<CoreValueId>,
		roles: ReadonlyArray<"value" | "exception">,
	): void {
		const oldStart = this.#blockParameterStart[block] ?? 0;
		const oldCount = this.#blockParameterCount[block] ?? 0;
		this.#liveBlockParameters += values.length - oldCount;
		let start = oldStart;
		if (oldCount !== values.length) {
			this.#releaseBlockParameterRange(oldStart, oldCount);
			start = this.#allocateBlockParameterRange(values.length);
		}
		this.#blockParameterStart[block] = start;
		this.#blockParameterCount[block] = values.length;
		for (let index = 0; index < values.length; index++) {
			this.#blockParameterValues[start + index] = values[index]!;
			this.#blockParameterRoles[start + index] = roles[index] === "exception" ? 1 : 0;
		}
	}

	#writeTerminatorMetadata(
		instruction: CoreInstructionId,
		payload: CoreTerminatorPayload,
	): void {
		const edgeCount =
			payload.kind === "jump"
				? 1
				: payload.kind === "branch" || payload.kind === "guard"
					? 2
					: payload.kind === "switch"
						? payload.cases.length + 1
						: 0;
		const oldStart = this.#instructionTerminatorEdgeStart[instruction] ?? 0;
		const oldCount = this.#instructionTerminatorEdgeCount[instruction] ?? 0;
		let oldArgumentCount = 0;
		for (let edge = oldStart; edge < oldStart + oldCount; edge++) {
			oldArgumentCount += this.#terminatorEdgeArgumentCount[edge]!;
		}
		this.#liveTerminatorEdges += edgeCount - oldCount;
		let start = oldStart;
		if (oldCount !== edgeCount) {
			this.#releaseTerminatorEdgeRange(oldStart, oldCount);
			start = this.#allocateTerminatorEdgeRange(edgeCount);
		}
		this.#instructionTerminatorEdgeStart[instruction] = start;
		this.#instructionTerminatorEdgeCount[instruction] = edgeCount;
		this.#instructionTerminatorFact[instruction] =
			payload.kind === "guard" ? payload.fact : -1;
		const operandStart = this.#instructionOperandStart[instruction]!;
		const operandCount = this.#instructionOperandCount[instruction]!;
		let operandOffset =
			payload.kind === "branch" ||
			payload.kind === "guard" ||
			payload.kind === "switch" ||
			payload.kind === "return" ||
			payload.kind === "throw"
				? 1
				: 0;
		let edgeOffset = 0;
		let argumentCount = 0;
		const writeEdge = (
			block: CoreBlockId,
			edgeArgumentCount: number,
			caseValue?: CoreImmediate,
		): void => {
			const row = start + edgeOffset++;
			this.#terminatorEdgeBlock[row] = block;
			this.#terminatorEdgeArgumentStart[row] = operandStart + operandOffset;
			this.#terminatorEdgeArgumentCount[row] = edgeArgumentCount;
			this.#terminatorEdgeCaseValue[row] =
				caseValue === undefined ? undefined : freezeImmediate(caseValue);
			operandOffset += edgeArgumentCount;
			argumentCount += edgeArgumentCount;
		};
		switch (payload.kind) {
			case "jump":
				writeEdge(payload.edge.block, payload.edge.arguments.length);
				break;
			case "branch":
				writeEdge(payload.consequent.block, payload.consequent.arguments.length);
				writeEdge(payload.alternate.block, payload.alternate.arguments.length);
				break;
			case "guard":
				writeEdge(payload.success.block, payload.success.arguments.length);
				writeEdge(payload.fallback.block, payload.fallback.arguments.length);
				break;
			case "switch":
				for (const branch of payload.cases) {
					writeEdge(branch.edge.block, branch.edge.arguments.length, branch.value);
				}
				writeEdge(payload.default.block, payload.default.arguments.length);
				break;
			case "return":
			case "throw":
			case "unreachable":
				break;
		}
		if (edgeOffset !== edgeCount || operandOffset !== operandCount) {
			throw new Error(`Malformed Core ${payload.kind} storage`);
		}
		this.#liveTerminatorArguments += argumentCount - oldArgumentCount;
	}

	#writeOperandRange(
		instruction: CoreInstructionId,
		operands: ReadonlyArray<CoreValueId>,
	): void {
		const oldStart = this.#instructionOperandStart[instruction] ?? 0;
		const oldCount = this.#instructionOperandCount[instruction] ?? 0;
		this.#liveOperands += operands.length - oldCount;
		if (oldCount === operands.length) {
			let unchanged = true;
			for (let operand = 0; operand < operands.length; operand++) {
				const value = operands[operand]!;
				this.#requireValue(value);
				if (this.#operands[oldStart + operand] !== value) unchanged = false;
			}
			if (unchanged) return;
			for (let index = 0; index < oldCount; index++) {
				this.#deactivateUse(this.#operandUses[oldStart + index]!);
			}
			for (let operand = 0; operand < operands.length; operand++) {
				const value = operands[operand]!;
				const index = oldStart + operand;
				this.#operands[index] = value;
				this.#operandUses[index] = this.#allocateUse(value, instruction, operand);
			}
			return;
		}
		for (let index = 0; index < oldCount; index++) {
			this.#deactivateUse(this.#operandUses[oldStart + index]!);
		}
		this.#releaseOperandRange(oldStart, oldCount);
		const start = this.#allocateOperandRange(operands.length);
		this.#instructionOperandStart[instruction] = start;
		this.#instructionOperandCount[instruction] = operands.length;
		for (let operand = 0; operand < operands.length; operand++) {
			const value = operands[operand]!;
			this.#requireValue(value);
			this.#operands[start + operand] = value;
			this.#operandUses[start + operand] = this.#allocateUse(value, instruction, operand);
		}
	}

	#allocateUse(
		value: CoreValueId,
		instruction: CoreInstructionId,
		operand: number,
	): number {
		const use = this.#freeUses.pop() ?? this.#useLive.length;
		const next = this.#valueFirstUse[value]!;
		this.#useLive[use] = 1;
		this.#useValue[use] = value;
		this.#useInstruction[use] = instruction;
		this.#useOperand[use] = operand;
		this.#usePrevious[use] = -1;
		this.#useNext[use] = next;
		if (next >= 0) this.#usePrevious[next] = use;
		this.#valueFirstUse[value] = use;
		this.#valueUseCount[value] = this.#valueUseCount[value]! + 1;
		return use;
	}

	#deactivateUse(use: number): void {
		if (this.#useLive[use] !== 1) return;
		const value = this.#useValue[use]!;
		const previous = this.#usePrevious[use]!;
		const next = this.#useNext[use]!;
		if (previous < 0) this.#valueFirstUse[value] = next;
		else this.#useNext[previous] = next;
		if (next >= 0) this.#usePrevious[next] = previous;
		this.#useLive[use] = 0;
		this.#usePrevious[use] = -1;
		this.#useNext[use] = -1;
		this.#valueUseCount[value] = this.#valueUseCount[value]! - 1;
		this.#freeUses.push(use);
	}

	#allocateOperandRange(count: number): number {
		if (count === 0) return 0;
		const free = this.#operandFreeBySize[count]?.pop();
		if (free !== undefined) return free;
		const start = this.#operands.length;
		this.#operands.length += count;
		this.#operandUses.length += count;
		return start;
	}

	#releaseOperandRange(start: number, count: number): void {
		if (count === 0) return;
		for (let index = 0; index < count; index++) {
			this.#operandUses[start + index] = -1;
		}
		const free = this.#operandFreeBySize[count] ?? [];
		free.push(start);
		this.#operandFreeBySize[count] = free;
	}

	#allocateTerminatorEdgeRange(count: number): number {
		if (count === 0) return 0;
		const free = this.#terminatorEdgeFreeBySize[count]?.pop();
		if (free !== undefined) return free;
		const start = this.#terminatorEdgeBlock.length;
		this.#terminatorEdgeBlock.length += count;
		this.#terminatorEdgeArgumentStart.length += count;
		this.#terminatorEdgeArgumentCount.length += count;
		this.#terminatorEdgeCaseValue.length += count;
		return start;
	}

	#releaseTerminatorEdgeRange(start: number, count: number): void {
		if (count === 0) return;
		for (let offset = 0; offset < count; offset++) {
			this.#terminatorEdgeCaseValue[start + offset] = undefined;
		}
		const free = this.#terminatorEdgeFreeBySize[count] ?? [];
		free.push(start);
		this.#terminatorEdgeFreeBySize[count] = free;
	}

	#allocateBlockParameterRange(count: number): number {
		if (count === 0) return 0;
		const free = this.#blockParameterFreeBySize[count]?.pop();
		if (free !== undefined) return free;
		const start = this.#blockParameterValues.length;
		this.#blockParameterValues.length += count;
		this.#blockParameterRoles.length += count;
		return start;
	}

	#releaseBlockParameterRange(start: number, count: number): void {
		if (count === 0) return;
		const free = this.#blockParameterFreeBySize[count] ?? [];
		free.push(start);
		this.#blockParameterFreeBySize[count] = free;
	}

	#allocateHandlerArgumentRange(count: number): number {
		if (count === 0) return 0;
		const free = this.#handlerArgumentFreeBySize[count]?.pop();
		if (free !== undefined) return free;
		const start = this.#handlerArguments.length;
		this.#handlerArguments.length += count;
		this.#handlerArgumentBlock.length += count;
		this.#handlerArgumentPreviousUse.length += count;
		this.#handlerArgumentNextUse.length += count;
		return start;
	}

	#releaseHandlerArgumentRange(start: number, count: number): void {
		if (count === 0) return;
		this.#deactivateHandlerArgumentRange(start, count);
		const free = this.#handlerArgumentFreeBySize[count] ?? [];
		free.push(start);
		this.#handlerArgumentFreeBySize[count] = free;
	}

	#deactivateHandlerArgumentRange(start: number, count: number): void {
		for (let offset = 0; offset < count; offset++) {
			const use = start + offset;
			const value = this.#handlerArguments[use];
			if (value !== undefined && (this.#handlerArgumentBlock[use] ?? -1) >= 0) {
				this.#unlinkHandlerArgumentUse(use, value);
			}
			this.#handlerArgumentBlock[use] = -1;
			this.#handlerArgumentPreviousUse[use] = -1;
			this.#handlerArgumentNextUse[use] = -1;
		}
	}

	#linkHandlerArgumentUse(use: number, value: CoreValueId): void {
		const next = this.#valueFirstHandlerUse[value]!;
		this.#handlerArgumentPreviousUse[use] = -1;
		this.#handlerArgumentNextUse[use] = next;
		if (next >= 0) this.#handlerArgumentPreviousUse[next] = use;
		this.#valueFirstHandlerUse[value] = use;
		this.#valueHandlerUseCount[value] = this.#valueHandlerUseCount[value]! + 1;
	}

	#unlinkHandlerArgumentUse(use: number, value: CoreValueId): void {
		const previous = this.#handlerArgumentPreviousUse[use] ?? -1;
		const next = this.#handlerArgumentNextUse[use] ?? -1;
		if (previous < 0) this.#valueFirstHandlerUse[value] = next;
		else this.#handlerArgumentNextUse[previous] = next;
		if (next >= 0) this.#handlerArgumentPreviousUse[next] = previous;
		this.#handlerArgumentPreviousUse[use] = -1;
		this.#handlerArgumentNextUse[use] = -1;
		this.#valueHandlerUseCount[value] = this.#valueHandlerUseCount[value]! - 1;
	}

	#requireMutation(mutation: CoreStoreMutation): void {
		if (mutation !== CORE_STORE_MUTATION)
			throw new Error("Core store mutation is private");
	}

	#throwRetiredGeneration(): never {
		throw new Error(
			`Core function ${this.id} belongs to retired generation ${this.generation}`,
		);
	}

	#assertEditing(mutation: CoreStoreMutation): void {
		this.#requireMutation(mutation);
		if (!this.#activeEditor) throw new Error(`Core function ${this.id} has no editor`);
	}

	#requireBlock(id: CoreBlockId): void {
		if (this.#retired) this.#throwRetiredGeneration();
		if (this.#blockLive[id] !== 1) throw new Error(`Unknown Core block ${id}`);
	}

	#requireInstruction(id: CoreInstructionId): number {
		if (this.#retired) this.#throwRetiredGeneration();
		const opcode = this.#instructionOpcode[id] ?? CORE_DEAD_INSTRUCTION_CODE;
		if (opcode === CORE_DEAD_INSTRUCTION_CODE)
			throw new Error(`Unknown Core instruction ${id}`);
		return opcode;
	}

	#requireValue(id: CoreValueId): void {
		if (this.#retired) this.#throwRetiredGeneration();
		if (this.#valueLive[id] !== 1) throw new Error(`Unknown Core value ${id}`);
	}
}

interface CorePrimaryFunctionTurn {
	readonly committed: CoreFunctionStore;
	readonly working: CoreFunctionStore;
	readonly input: CoreFunctionVersions;
	readonly versions: CoreProgramVersions;
	readonly revision: number;
	readonly tableRevision: number;
	readonly descriptions: number;
	readonly reads: CorePrimaryReads | undefined;
	readonly writes: CorePrimaryProgramWrites;
	verification?: { readonly record: CoreFunctionRecord; readonly verify: () => void };
}

export class CoreProgram {
	readonly registry: CoreOpcodeRegistry;
	#staticDescriptions: StaticDescriptionInterner | undefined;
	#descriptionOverlay: StaticDescriptionInterner | undefined;
	readonly #staticCellIndexes = new WeakMap<
		CoreCompilationContext,
		{ generation: number; index: CoreStaticCellIndex }
	>();

	staticCellIndex(
		context: CoreCompilationContext,
		create: () => CoreStaticCellIndex,
	): CoreStaticCellIndex {
		const cached = this.#staticCellIndexes.get(context);
		if (cached?.generation === this.#generation) return cached.index;
		const index = create();
		this.#staticCellIndexes.set(context, { generation: this.#generation, index });
		this.#primaryTrace?.ownerOperation("static-cell-index");
		return index;
	}

	get staticDescriptions(): StaticDescriptionInterner {
		return this.#primaryTurn === undefined
			? (this.#descriptionOverlay ??
					(this.#staticDescriptions ??= new StaticDescriptionInterner()))
			: this.#primaryTurn.writes.descriptions;
	}

	/**
	 * Runs `read` on the owner with descriptions interned into a discarded overlay, so a
	 * join replay leaves the committed table as serial would find it.
	 */
	_withDescriptionOverlay<Result>(
		read: (descriptions: StaticDescriptionInterner) => Result,
	): Result {
		if (this.#primaryTurn !== undefined || this.#descriptionOverlay !== undefined)
			throw new Error("Core description overlays belong to the owner's join");
		const overlay = new StaticDescriptionInterner(
			(this.#staticDescriptions ??= new StaticDescriptionInterner()),
		);
		this.#descriptionOverlay = overlay;
		try {
			return read(overlay);
		} finally {
			this.#descriptionOverlay = undefined;
		}
	}

	/** Interned descriptions so far, without creating the interner. */
	get staticDescriptionCount(): number {
		return (
			this.#primaryTurn?.writes.descriptionCount ?? this.#staticDescriptions?.size ?? 0
		);
	}

	get primaryWritesStaged(): boolean {
		return this.#primaryTurn !== undefined;
	}

	get primaryReads(): CorePrimaryReads | undefined {
		return this.#primaryTurn?.reads;
	}

	get primaryWorkingFunction(): CoreFunctionStore | undefined {
		return this.primaryReads === undefined ? undefined : this.#primaryTurn!.working;
	}

	// Committed proof indexes must never scan an unpublished function or its journal.
	_withPrimaryCommittedState<Result>(read: () => Result): Result {
		if (this.#replica)
			throw new CorePrimaryOwnerOnly("helper-replica", "committed state");
		const turn = this.#primaryTurn;
		if (turn === undefined) return read();
		const trace = this.#primaryTrace;
		this.#primaryTurn = undefined;
		this.#functions[turn.committed.id] = turn.committed;
		this.#primaryTrace = undefined;
		try {
			return turn.reads === undefined ? read() : turn.reads.project(read);
		} finally {
			this.#primaryTrace = trace;
			this.#functions[turn.committed.id] = turn.working;
			this.#primaryTurn = turn;
		}
	}

	_primaryLocalFlowChanged(mask: CoreProgramFlowDomainMask): boolean {
		return this._primaryLocalFlow.some((change) => (change.mask & mask) !== 0);
	}

	/** The running attempt's own program-flow entries, which follow the committed ones. */
	get _primaryLocalFlow(): ReadonlyArray<{
		readonly functionId: CoreFunctionId;
		readonly mask: CoreProgramFlowDomainMask;
	}> {
		return this.#primaryTurn?.writes.journal ?? [];
	}

	/** The committed store for `id`, read by the owner without recording a dependency. */
	_primaryCommittedFunction(id: CoreFunctionId): CoreFunctionStore | undefined {
		return this.#primaryTurn?.committed.id === id
			? this.#primaryTurn.committed
			: this.#functions[id];
	}

	#primaryTrace: CorePrimaryTrace | undefined;

	/** The primary-loop trace while one records; see `CorePrimaryTrace`. */
	get primaryTrace(): CorePrimaryTrace | undefined {
		return this.#primaryTrace;
	}

	_attachPrimaryTrace(trace: CorePrimaryTrace | undefined): void {
		this.#primaryTrace = trace;
	}
	readonly #functions: Array<CoreFunctionStore | undefined> = [];
	#generation = 0;
	readonly #editing = new Set<CoreFunctionId>();
	readonly #versions: Record<CoreProgramChangeDomain, number> = {
		functions: 0,
		data: 0,
		sourcePositions: 0,
		calls: 0,
		facts: 0,
		representations: 0,
		specializationInputs: 0,
	};
	readonly #functionVersions: Record<CoreChangeDomain, number> = {
		body: 0,
		cfg: 0,
		exceptionFlow: 0,
		calls: 0,
		memoryEffects: 0,
		facts: 0,
		normalResults: 0,
		representations: 0,
		specializationInputs: 0,
	};
	readonly #programFlowFunctions: Array<number> = [];
	readonly #programFlowDomainMasks: Array<number> = [];
	#tables: CoreProgramTables;
	#tableRevision = 0;
	#primaryVerificationTables: CoreProgramTables | undefined;
	#dataEpoch = 0;
	#primaryTurn: CorePrimaryFunctionTurn | undefined;
	readonly #primaryEditing = new Set<CoreFunctionId>();
	#replica = false;
	readonly #constructionStatistics = {
		virtualPhisCreated: 0,
		virtualPhisCollapsed: 0,
		materializedBlockParameters: 0,
		edgeArgumentsEmitted: 0,
		definitionSnapshotEntriesCopied: 0,
		aliasResolutions: 0,
		maximumUnresolvedPhiDepth: 0,
	};
	#sealed = false;

	constructor(registry: CoreOpcodeRegistry, data: CoreProgramDataTables = {}) {
		this.registry = registry;
		this.#tables = new CoreProgramTables(data);
		this.#dataEpoch++;
	}

	get sealed(): boolean {
		return this.#sealed;
	}

	get generation(): number {
		return this.#generation;
	}

	get versions(): CoreProgramVersions {
		const versions = { ...this.#versions };
		const writes = this.#primaryTurn?.writes;
		if (writes !== undefined) {
			for (const domain of PROGRAM_DOMAINS)
				versions[domain] += writes.programVersion(domain);
		}
		return versions;
	}

	programVersion(domain: CoreProgramChangeDomain): number {
		const writes = this.#primaryTurn?.writes;
		return writes === undefined
			? this.#versions[domain]
			: this.#versions[domain] + writes.programVersion(domain);
	}

	functionVersion(domain: CoreChangeDomain): number {
		const writes = this.#primaryTurn?.writes;
		return writes === undefined
			? this.#functionVersions[domain]
			: this.#functionVersions[domain] + writes.functionVersion(domain);
	}

	get programFlowRevision(): number {
		this.#primaryTrace?.ownerOperation("shared-proof:program-flow-revision");
		const revision = this.#programFlowFunctions.length;
		const reads = this.primaryReads;
		if (reads !== undefined && !reads.has("program-flow", "revision"))
			reads.record(
				"program-flow",
				"revision",
				() => this.#programFlowFunctions.length === revision,
				reads.journals ? { type: "flow-revision", revision } : undefined,
			);
		return revision + (this.#primaryTurn?.writes.journal.length ?? 0);
	}

	programFlowFunctionAt(revision: number): CoreFunctionId {
		const functionId = this.#programFlowFunctions[revision];
		if (functionId !== undefined) return coreFunctionId(functionId);
		const local =
			this.#primaryTurn?.writes.journal[revision - this.#programFlowFunctions.length];
		if (local === undefined)
			throw new Error(`Unknown Core program-flow revision ${revision}`);
		return local.functionId;
	}

	programFlowDomainMaskAt(revision: number): CoreProgramFlowDomainMask {
		const domains = this.#programFlowDomainMasks[revision];
		if (domains !== undefined) return domains;
		const local =
			this.#primaryTurn?.writes.journal[revision - this.#programFlowDomainMasks.length];
		if (local === undefined)
			throw new Error(`Unknown Core program-flow revision ${revision}`);
		return local.mask;
	}

	get functionCapacity(): number {
		if (this.#replica && this.#primaryTurn !== undefined)
			throw new CorePrimaryOwnerOnly("helper-replica", "function capacity");
		const capacity = this.#functions.length;
		const reads = this.primaryReads;
		if (reads !== undefined && !reads.has("program-functions", "capacity"))
			reads.record(
				"program-functions",
				"capacity",
				() => this.#functions.length === capacity,
				reads.journals ? { type: "function-capacity", capacity } : undefined,
			);
		return capacity;
	}

	get #visibleTables(): CoreProgramTables {
		return (
			this.#primaryTurn?.writes.tables ?? this.#primaryVerificationTables ?? this.#tables
		);
	}

	get stringConstants(): ReadonlyArray<ReadonlyArray<number>> {
		return this.#visibleTables.stringConstants;
	}

	get bigintConstants(): ReadonlyArray<bigint> {
		return this.#visibleTables.bigintConstants;
	}

	stringConstantText(index: number): string {
		return this.#visibleTables.stringConstantText(index);
	}

	stringConstantSlot(
		value: string | ReadonlyArray<number>,
		occurrence: "first" | "last",
	): number | undefined {
		const text = typeof value === "string" ? value : decodeCoreString(value);
		const writes = this.#primaryTurn?.writes;
		return writes === undefined
			? this.#tables.stringConstantSlot(text, occurrence)
			: writes.stringSlot(text, occurrence);
	}

	bigintConstantSlot(
		decimal: string,
		occurrence: CoreConstantOccurrence = "last",
	): number | undefined {
		const writes = this.#primaryTurn?.writes;
		return writes === undefined
			? this.#tables.bigintConstantSlot(decimal, occurrence)
			: writes.bigintSlot(decimal, occurrence);
	}

	/** Preserve an absolute table index used by an owner-facing decision. */
	observePrimaryTableIndex(table: CorePrimaryTable, index: number): number {
		return this.#primaryTurn?.writes.observeNumericIndex(table, index) ?? index;
	}

	get literalTemplateData(): ReadonlyArray<number> {
		return this.#visibleTables.literalTemplateData;
	}

	get sourcePositions(): ReadonlyArray<CoreSourcePosition> {
		return this.#visibleTables.sourcePositions;
	}

	get sourcePositionCount(): number {
		return this.#visibleTables.sourcePositionCount;
	}

	sourcePositionAt(index: number): CoreSourcePosition | undefined {
		return this.#visibleTables.sourcePositionAt(index);
	}

	// Appends preserve existing references. Replacing the tables can change their meaning.
	get dataEpoch(): number {
		return this.#dataEpoch;
	}

	get globalCount(): number {
		const reads = this.primaryReads;
		if (reads !== undefined && !reads.has("program-data", "global-count")) {
			const count = this.#tables.globalCount;
			reads.record(
				"program-data",
				"global-count",
				() => this.#tables.globalCount === count,
				reads.journals ? { type: "global-count", count } : undefined,
			);
		}
		return this.#visibleTables.globalCount;
	}

	get constructionStatistics(): CoreConstructionStatistics {
		return Object.freeze({ ...this.#constructionStatistics });
	}

	functionIds(): Iterable<CoreFunctionId> {
		if (this.#replica && this.#primaryTurn !== undefined)
			throw new CorePrimaryOwnerOnly("helper-replica", "function IDs");
		this.#primaryTrace?.readFunctionIds();
		const reads = this.primaryReads;
		if (reads !== undefined && !reads.has("program-functions", "ids")) {
			const capacity = this.#functions.length;
			reads.record(
				"program-functions",
				"ids",
				() => this.#functions.length === capacity,
				reads.journals ? { type: "function-capacity", capacity } : undefined,
			);
		}
		return new CoreSlotCursor<CoreFunctionId>(undefined, this.#functions);
	}

	hasFunction(id: CoreFunctionId): boolean {
		const fn = this.#functions[id];
		const present = fn !== undefined && fn.id === id;
		const reads = this.primaryReads;
		if (reads !== undefined) {
			const key = String(id);
			if (!reads.has("program-functions", key))
				reads.record(
					"program-functions",
					key,
					() => this.hasFunction(id) === present,
					reads.journals ? { type: "function-present", fn: id, present } : undefined,
				);
		}
		return present;
	}

	function(id: CoreFunctionId): CoreFunctionStore {
		const fn = this.#functions[id];
		if (fn === undefined || fn.id !== id) throw new Error(`Unknown Core function ${id}`);
		// Every cross-function dependency of a primary session passes through here.
		if (this.#primaryTrace !== undefined) this.#primaryTrace.read(id);
		const turn = this.#primaryTurn;
		const reads = turn?.reads;
		// A replayable read of this function is rechecked by its replay at the join.
		if (reads !== undefined && fn !== turn?.working && reads.replayable !== id) {
			const key = String(id);
			const kind = reads.inCellProof ? "static-cell-function" : "cross-function";
			if (!reads.has(kind, key)) {
				const versions = fn.versions;
				reads.record(
					kind,
					key,
					() => {
						const current = this.#functions[id];
						return (
							current !== undefined &&
							current.generation === fn.generation &&
							coreFunctionVersionsAreCurrent(current, versions)
						);
					},
					reads.journals
						? { type: "function-versions", fn: id, generation: fn.generation, versions }
						: undefined,
				);
			}
		}
		return fn;
	}

	/** Rebuild mutable columns and the kernel for this program's registry and tables. */
	rebuildFunctionRecord(
		record: CoreFunctionRecord,
		owner?: CoreFunctionStore,
		forkExclusions = false,
	): CoreFunctionStore {
		this.#checkFunctionRecord(record);
		return this.#restoreFunctionRecord(record, owner, forkExclusions);
	}

	#checkFunctionRecord(record: CoreFunctionRecord): void {
		if (record.kind !== "core-function" || record.generation !== this.#generation)
			throw new Error("Core function record belongs to a different generation");
		checkCoreFunctionRecordExtents(record);
	}

	#restoreFunctionRecord(
		record: CoreFunctionRecord,
		owner: CoreFunctionStore | undefined,
		forkExclusions: boolean,
		relocated = false,
	): CoreFunctionStore {
		const rebuilt = new CoreFunctionStore(
			CORE_STORE_MUTATION,
			this,
			record.function,
			record,
			record.generation,
			undefined,
			record,
		);
		if (owner !== undefined)
			rebuilt._inheritPrimaryOwnerState(
				CORE_STORE_MUTATION,
				owner,
				forkExclusions,
				relocated,
			);
		return rebuilt;
	}

	/**
	 * Turns this program into a primary helper's replica: it holds only the function under
	 * attempt, and every read of the rest of the program refuses the attempt, so whatever
	 * the attempt read the owner can recheck from its own state at the join.
	 */
	_becomePrimaryReplica(): void {
		this.#replica = true;
	}

	/** Installs `record` as the replica's only function and returns its committed store. */
	_installPrimaryReplicaFunction(record: CoreFunctionRecord): CoreFunctionStore {
		if (!this.#replica) throw new Error("Only a primary replica installs bare records");
		this.#checkFunctionRecord(record);
		this.#functions.length = 0;
		const store = this.#restoreFunctionRecord(record, undefined, false);
		this.#functions[record.function] = store;
		return store;
	}

	/**
	 * Records, when the owner sends `committed` to a helper, the state a helper attempt may
	 * read without recording it: the table epoch, the global count and the function's own
	 * exclusion witness. The helper refuses every other read of owner state.
	 */
	_recordPrimaryHelperDispatch(
		committed: CoreFunctionStore,
		reads: CorePrimaryReads,
	): void {
		const dataEpoch = this.#dataEpoch;
		const globals = this.#tables.globalCount;
		reads.record(
			"program-data",
			"table-epoch",
			() => this.#dataEpoch === dataEpoch,
			reads.journals ? { type: "data-epoch", epoch: dataEpoch } : undefined,
		);
		reads.record(
			"program-data",
			"global-count",
			() => this.#tables.globalCount === globals,
			reads.journals ? { type: "global-count", count: globals } : undefined,
		);
		committed._recordPrimaryWitnessRead(reads);
	}

	/**
	 * The turn of a helper attempt of `committed` from `input`, as if it had run on the
	 * owner at this point: its store is rebuilt from the helper's `result` and its staged
	 * writes are the helper's journal entries and version bumps. `reads` are the ones
	 * recorded at dispatch, so validation still checks what the helper saw.
	 */
	_primaryHelperTurn(
		committed: CoreFunctionStore,
		input: CoreFunctionRecord,
		result: CoreFunctionRecord,
		changes: ReadonlyArray<CorePrimaryPlainChange>,
		reads: CorePrimaryReads,
		now?: () => number,
	): CorePrimaryFunctionTurn {
		if (
			this.#functions[committed.id] !== committed ||
			input.function !== committed.id ||
			input.generation !== this.#generation ||
			!coreFunctionVersionsAreCurrent(committed, input.versions)
		)
			throw new Error("Invalid Core primary helper turn");
		this.#checkFunctionRecord(result);
		// The helper's store kept no memory-value sources, and its own edits invalidated the
		// committed ones, so the rebuilt store starts without them.
		const working = this.#restoreFunctionRecord(result, committed, false, true);
		const writes = new CorePrimaryProgramWrites(
			this.#tables,
			this.#staticDescriptions,
			now,
		);
		for (const change of changes) {
			if (change.kind === "function-change")
				writes.recordFunctionChange(
					change.functionId,
					new Set(change.domains),
					change.mask,
				);
			else writes.bumpVersions(new Set(change.domains));
		}
		return {
			committed,
			working,
			input: input.versions,
			versions: this.versions,
			revision: this.#programFlowFunctions.length,
			tableRevision: this.#tableRevision,
			descriptions: this.staticDescriptionCount,
			reads,
			writes,
		};
	}

	/**
	 * Whether the answer a read recorded as data still holds on the committed state. It
	 * rejects whenever the read's closure would; for a function whose committed store was
	 * replaced it also rejects where the closure still checked the replaced store.
	 */
	_primaryReadIsCurrent(
		data: CorePrimaryReadData,
		context: CoreCompilationContext,
	): boolean {
		if (this.#primaryTurn !== undefined)
			throw new Error("Core primary reads are checked between turns");
		switch (data.type) {
			case "data-epoch":
				return this.#dataEpoch === data.epoch;
			case "global-count":
				return this.#tables.globalCount === data.count;
			case "flow-revision":
				return this.#programFlowFunctions.length === data.revision;
			case "function-capacity":
				return this.#functions.length === data.capacity;
			case "function-present":
				return this.hasFunction(data.fn) === data.present;
			case "function-versions": {
				const current = this.#functions[data.fn];
				return (
					current !== undefined &&
					current.id === data.fn &&
					current.generation === data.generation &&
					coreFunctionVersionsAreCurrent(current, data.versions)
				);
			}
			case "witness-revision": {
				if (!this.hasFunction(data.fn)) return false;
				const witness = this.#functions[data.fn]!._staticValueWitness();
				return witness === undefined
					? data.witness === null
					: data.witness === corePrimaryWitnessSerial(witness) &&
							data.revision === witness.revision;
			}
			case "captured-kind":
			case "private-name":
			case "global-slot-writer":
				throw new Error(
					`Core primary ${data.type} reads are checked by their proof's owner`,
				);
			case "exclusion":
				return (
					this.hasFunction(data.fn) &&
					this.#functions[data.fn]!.excludesStaticValue(
						context,
						data.value as CoreValueId,
					) === data.excluded
				);
		}
	}

	/**
	 * The turn of an attempt restored from its data form, as if it had just run: its store
	 * is rebuilt from `result`, its staged writes replay `staged` from the dispatch prefix,
	 * and `reads` hold the decoded reads, which the ordinary commit validates. Undefined when
	 * the function changed since the attempt's input, which reruns the session.
	 */
	_restorePrimaryAttemptTurn(
		id: CoreFunctionId,
		generation: number,
		input: CoreFunctionVersions,
		result: CoreFunctionRecord,
		metadataUnchanged: boolean,
		ownWitness: CoreStaticValueExclusions | null | undefined,
		staged: CorePrimaryStagedWrites,
		reads: CorePrimaryReads,
		now?: () => number,
	): CorePrimaryFunctionTurn | undefined {
		const committed = this.#functions[id];
		if (
			this.#primaryTurn !== undefined ||
			committed === undefined ||
			committed.id !== id ||
			generation !== this.#generation ||
			committed.generation !== generation ||
			!coreFunctionVersionsAreCurrent(committed, input) ||
			result.function !== id
		)
			return undefined;
		this.#checkFunctionRecord(result);
		// Like a helper result, the rebuilt store starts without the committed memory-value
		// sources, which the attempt's edits invalidated. It keeps the committed witness
		// unless the attempt recorded the one it left.
		const working = this.#restoreFunctionRecord(
			metadataUnchanged ? { ...result, metadata: committed.metadata } : result,
			committed,
			false,
			true,
		);
		if (ownWitness !== undefined)
			working._restorePrimaryWitness(CORE_STORE_MUTATION, ownWitness ?? undefined);
		return {
			committed,
			working,
			input,
			versions: this.versions,
			revision: this.#programFlowFunctions.length,
			tableRevision: this.#tableRevision,
			descriptions: this.staticDescriptionCount,
			reads,
			writes: CorePrimaryProgramWrites.restore(
				this.#tables,
				this.#staticDescriptions,
				staged,
				now,
			),
		};
	}

	_withPrimaryFunction(
		committed: CoreFunctionStore,
		working: CoreFunctionStore,
		input: CoreFunctionRecord,
		run: () => void,
		now?: () => number,
		reads?: CorePrimaryReads,
	): CorePrimaryFunctionTurn {
		if (
			!this.#isPrimaryTurnCurrent(committed, working) ||
			input.function !== committed.id ||
			input.generation !== this.#generation ||
			!coreFunctionVersionsAreCurrent(committed, input.versions) ||
			!coreFunctionVersionsAreCurrent(working, input.versions)
		)
			throw new Error("Invalid Core primary function turn");
		if (reads !== undefined) {
			const dataEpoch = this.#dataEpoch;
			reads.record(
				"program-data",
				"table-epoch",
				() => this.#dataEpoch === dataEpoch,
				reads.journals ? { type: "data-epoch", epoch: dataEpoch } : undefined,
			);
			committed._recordPrimaryWitnessRead(reads);
		}
		const turn: CorePrimaryFunctionTurn = {
			committed,
			working,
			input: input.versions,
			versions: this.versions,
			revision: this.#programFlowFunctions.length,
			tableRevision: this.#tableRevision,
			descriptions: this.staticDescriptionCount,
			reads,
			writes: new CorePrimaryProgramWrites(this.#tables, this.#staticDescriptions, now),
		};
		this.#primaryTurn = turn;
		// The attempt sees the dispatch prefix plus its own journal and table appends.
		try {
			this.#functions[committed.id] = working;
			run();
			if (working.hasActiveEditor)
				throw new Error("Core primary session left its function editor open");
		} finally {
			this.#functions[committed.id] = committed;
			this.#primaryEditing.clear();
			this.#primaryTurn = undefined;
		}
		return turn;
	}

	_recordVerifiedPrimaryFunctionResult(
		turn: CorePrimaryFunctionTurn,
		verify: () => void,
	): CoreFunctionRecord {
		if (!this.#canPublishPrimaryTurn(turn))
			throw new Error("Cannot verify a Core primary result outside its dispatch prefix");
		const record = turn.working.functionRecord();
		this.#checkFunctionRecord(record);
		const tables = turn.writes.tables;
		relocateCorePrimaryRecordReferences(
			record,
			tables,
			this,
			turn.writes.privateReferences(),
			turn.working.metadata === turn.committed.metadata,
		);
		this.#verifyPrimaryFunction(turn.committed, turn.working, tables, verify);
		turn.verification = { record, verify };
		return record;
	}

	#verifyPrimaryFunction(
		committed: CoreFunctionStore,
		result: CoreFunctionStore,
		tables: CoreProgramTables | undefined,
		verify: () => void,
	): void {
		const trace = this.#primaryTrace;
		try {
			this.#functions[committed.id] = result;
			this.#primaryTrace = undefined;
			this.#primaryVerificationTables = tables;
			verify();
		} finally {
			this.#functions[committed.id] = committed;
			this.#primaryVerificationTables = undefined;
			this.#primaryTrace = trace;
		}
	}

	_preparePrimaryFunctionCommit(
		turn: CorePrimaryFunctionTurn,
		record: CoreFunctionRecord,
		verify?: () => void,
		onValidation?: (failures: ReadonlyArray<CorePrimaryFallback>) => void,
		onRelocation?: (conflict?: CorePrimaryWriteConflict) => void,
	): (() => boolean) | undefined {
		const { committed, working, reads, writes } = turn;
		const inputCurrent =
			this.#isPrimaryTurnCurrent(committed, working) &&
			coreFunctionVersionsAreCurrent(committed, turn.input) &&
			(reads !== undefined || this.#canPublishPrimaryTurn(turn));
		const failures = inputCurrent
			? (reads?.validate() ?? [])
			: (["function-input"] as const);
		onValidation?.(failures);
		if (failures.length > 0) return undefined;
		const revision = this.#programFlowFunctions.length;
		const tableRevision = this.#tableRevision;
		const descriptions = this.staticDescriptionCount;
		const versions = this.versions;
		if (
			record.function !== committed.id ||
			record.featureVersion !== working.featureVersion ||
			!coreFunctionVersionsAreCurrent(working, record.versions) ||
			FUNCTION_DOMAINS.some(
				(domain) =>
					record.versions[domain] !== turn.input[domain] + writes.functionVersion(domain),
			)
		)
			throw new Error("Core primary result belongs to a different function version");
		const prepared = writes.prepare(
			this.#tables,
			this.#staticDescriptions,
			(index) => Number.isSafeInteger(index) && this.hasFunction(index as CoreFunctionId),
		);
		if (typeof prepared === "string") {
			onRelocation?.(prepared);
			return undefined;
		}
		const local = verify === undefined && turn.verification?.record === record;
		if (!local) this.#checkFunctionRecord(record);
		const resolved =
			local && !prepared.relocation.movesFunctionReferences
				? record
				: relocateCorePrimaryRecordReferences(
						record,
						prepared.tables ?? this.#tables,
						this,
						prepared.relocation,
						working.metadata === committed.metadata,
					);
		reads?.relocateEffects(prepared.relocation);
		onRelocation?.();
		// The table epoch guards the dispatch prefix, and replay checks all appends.
		// With the verified body's IDs intact, every reference keeps its meaning.
		const adopt = local && resolved === record;
		const result = adopt
			? working
			: this.#restoreFunctionRecord(resolved, working, false, resolved !== record);
		const verifyResult = verify ?? (local ? turn.verification!.verify : undefined);
		if (!adopt && verifyResult !== undefined)
			this.#verifyPrimaryFunction(committed, result, prepared.tables, verifyResult);
		return () => {
			if (
				!this.#isPrimaryTurnCurrent(committed, working) ||
				!coreFunctionVersionsAreCurrent(committed, turn.input) ||
				(adopt && !coreFunctionVersionsAreCurrent(working, record.versions)) ||
				revision !== this.#programFlowFunctions.length ||
				tableRevision !== this.#tableRevision ||
				descriptions !== this.staticDescriptionCount ||
				PROGRAM_DOMAINS.some((domain) => versions[domain] !== this.#versions[domain]) ||
				reads?.effectsAreCurrent() === false
			)
				return false;
			if (prepared.tables !== undefined) {
				this.#tables.publish(prepared.tables);
				this.#tableRevision++;
			}
			if (prepared.descriptions !== undefined)
				(this.#staticDescriptions ??= new StaticDescriptionInterner()).publish(
					prepared.descriptions,
				);
			for (const change of prepared.changes) {
				if (change.kind === "function-change")
					this.#publishFunctionChange(change.functionId, change.domains, change.mask);
				else for (const domain of change.domains) this.#versions[domain]++;
			}
			this.#functions[committed.id] = result;
			reads?.publishEffects();
			return true;
		};
	}

	/** The table conflict that would stop this turn's publication, for diagnosis. */
	_primaryWriteConflict(
		turn: CorePrimaryFunctionTurn,
	): CorePrimaryWriteConflict | undefined {
		const prepared = turn.writes.prepare(
			this.#tables,
			this.#staticDescriptions,
			(index) => Number.isSafeInteger(index) && this.hasFunction(index as CoreFunctionId),
		);
		return typeof prepared === "string" ? prepared : undefined;
	}

	#canPublishPrimaryTurn(turn: CorePrimaryFunctionTurn): boolean {
		return (
			this.#isPrimaryTurnCurrent(turn.committed, turn.working) &&
			coreFunctionVersionsAreCurrent(turn.committed, turn.input) &&
			turn.revision === this.programFlowRevision &&
			turn.tableRevision === this.#tableRevision &&
			turn.descriptions === this.staticDescriptionCount &&
			PROGRAM_DOMAINS.every((domain) => turn.versions[domain] === this.#versions[domain])
		);
	}

	#isPrimaryTurnCurrent(
		committed: CoreFunctionStore,
		working: CoreFunctionStore,
	): boolean {
		return (
			!this.#sealed &&
			this.#primaryTurn === undefined &&
			this.#editing.size === 0 &&
			this.#functions[committed.id] === committed &&
			committed.generation === this.#generation &&
			!committed.hasActiveEditor &&
			working.id === committed.id &&
			working._belongsToProgram(this) &&
			working.generation === this.#generation &&
			!working.hasActiveEditor
		);
	}

	#requireOwner(): void {
		if (this.primaryReads !== undefined)
			throw new CorePrimaryOwnerOnly("program-write", "program structure");
		if (this.#primaryTurn !== undefined)
			throw new Error(
				"Core primary session cannot replace the program, its tables or its functions",
			);
	}

	_openEditor(functionId: CoreFunctionId): CoreEditor {
		if (this.#primaryTurn !== undefined && functionId !== this.#primaryTurn.working.id) {
			if (this.primaryReads !== undefined)
				throw new CorePrimaryOwnerOnly("program-write", `function ${functionId}`);
			throw new Error("Core primary session cannot edit another function");
		}
		return CoreEditor._open(CORE_STORE_MUTATION, this, this.function(functionId), false);
	}

	_createEditor(options: CoreFunctionOptions): CoreEditor {
		return CoreEditor._open(
			CORE_STORE_MUTATION,
			this,
			this._createFunction(CORE_STORE_MUTATION, options),
			true,
		);
	}

	_configureProgramData(data: CoreProgramDataTables): void {
		this._setProgramData(CORE_STORE_MUTATION, data);
	}

	_recordConstructionStatistics(statistics: CoreConstructionStatistics): void {
		if (this.#sealed) throw new Error("Core program is sealed");
		this.#requireOwner();
		this.#constructionStatistics.virtualPhisCreated += statistics.virtualPhisCreated;
		this.#constructionStatistics.virtualPhisCollapsed += statistics.virtualPhisCollapsed;
		this.#constructionStatistics.materializedBlockParameters +=
			statistics.materializedBlockParameters;
		this.#constructionStatistics.edgeArgumentsEmitted += statistics.edgeArgumentsEmitted;
		this.#constructionStatistics.definitionSnapshotEntriesCopied +=
			statistics.definitionSnapshotEntriesCopied;
		this.#constructionStatistics.aliasResolutions += statistics.aliasResolutions;
		this.#constructionStatistics.maximumUnresolvedPhiDepth = Math.max(
			this.#constructionStatistics.maximumUnresolvedPhiDepth,
			statistics.maximumUnresolvedPhiDepth,
		);
	}

	finalizeConstructionGeneration(): boolean {
		this.#requireOwner();
		if (this.#generation === 1) return false;
		if (this.#sealed) {
			throw new Error("Cannot finalize a sealed Core program construction generation");
		}
		const generation = 1;
		for (let id = 0; id < this.#functions.length; id++) {
			const fn = this.#functions[id];
			if (fn !== undefined) {
				const dense =
					fn._denseConstructionGenerationTransfer(CORE_STORE_MUTATION, generation) ??
					fn._denseConstructionGenerationCopy(CORE_STORE_MUTATION, generation);
				fn._retireConstructionGeneration(CORE_STORE_MUTATION);
				this.#functions[id] = dense;
			}
		}
		this.#programFlowFunctions.length = 0;
		this.#programFlowDomainMasks.length = 0;
		for (const domain of FUNCTION_DOMAINS) this.#functionVersions[domain]++;
		for (const domain of PROGRAM_DOMAINS) this.#versions[domain]++;
		this.#generation = generation;
		return true;
	}

	seal(): SealedCoreProgram {
		this.#requireOwner();
		if (this.#sealed) return this as SealedCoreProgram;
		for (const fn of this.#functions) fn?._seal(CORE_STORE_MUTATION);
		this.#sealed = true;
		return this as SealedCoreProgram;
	}

	_createFunction(
		mutation: CoreStoreMutation,
		options: CoreFunctionOptions,
	): CoreFunctionStore {
		this.#requireMutation(mutation);
		if (this.#sealed) throw new Error("Core program is sealed");
		this.#requireOwner();
		const id = coreFunctionId(this.#functions.length);
		const fn = new CoreFunctionStore(mutation, this, id, options);
		this.#functions.push(fn);
		this.#primaryTrace?.functionCreated(id);
		return fn;
	}

	_setProgramData(mutation: CoreStoreMutation, data: CoreProgramDataTables): void {
		this.#requireMutation(mutation);
		if (this.#sealed) throw new Error("Core program is sealed");
		this.#requireOwner();
		this.#tables = new CoreProgramTables(data);
		this.#tableRevision++;
		this.#dataEpoch++;
		this.#versions.data++;
		this.#primaryTrace?.programDataReplaced();
	}

	_appendLiteralTemplate(
		mutation: CoreStoreMutation,
		data: ReadonlyArray<number>,
		cache: boolean,
	): CoreLiteralTemplateSlot {
		this.#requireMutation(mutation);
		if (this.#sealed) throw new Error("Core program is sealed");
		const writes = this.#primaryTurn?.writes;
		if (writes !== undefined) return writes.appendTemplate(data, cache);
		const tables = this.#tables;
		const before = tables.literalTemplateData.length;
		const globals = tables.globalCount;
		const result = tables.appendLiteralTemplate(data, cache);
		if (tables.literalTemplateData.length !== before)
			this.#primaryTrace?.appended("literal-templates");
		if (tables.globalCount !== globals) this.#primaryTrace?.appended("global-slots");
		if (tables.literalTemplateData.length !== before || tables.globalCount !== globals)
			this.#tableRevision++;
		return result;
	}

	_appendStringConstants(
		mutation: CoreStoreMutation,
		values: ReadonlyArray<ReadonlyArray<number>>,
	): number {
		this.#requireMutation(mutation);
		if (this.#sealed) throw new Error("Core program is sealed");
		const writes = this.#primaryTurn?.writes;
		if (writes !== undefined) return writes.appendStrings(values);
		const start = this.#tables.appendStringConstants(values);
		this.#tableRevision++;
		this.#primaryTrace?.appended("string-constants");
		return start;
	}

	_appendBigintConstants(
		mutation: CoreStoreMutation,
		values: ReadonlyArray<bigint>,
	): number {
		this.#requireMutation(mutation);
		if (this.#sealed) throw new Error("Core program is sealed");
		const writes = this.#primaryTurn?.writes;
		if (writes !== undefined) return writes.appendBigints(values);
		const start = this.#tables.appendBigintConstants(values);
		this.#tableRevision++;
		this.#primaryTrace?.appended("bigint-constants");
		return start;
	}

	_appendSourcePositions(
		mutation: CoreStoreMutation,
		positions: ReadonlyArray<CoreSourcePosition>,
	): number {
		this.#requireMutation(mutation);
		if (this.#sealed) throw new Error("Core program is sealed");
		const writes = this.#primaryTurn?.writes;
		if (writes !== undefined) return writes.appendPositions(positions);
		const start = this.#tables.appendSourcePositions(positions);
		this.#tableRevision++;
		this.#primaryTrace?.appended("source-positions");
		return start;
	}

	_bumpVersions(
		mutation: CoreStoreMutation,
		domains: ReadonlySet<CoreProgramChangeDomain>,
	): void {
		this.#requireMutation(mutation);
		const writes = this.#primaryTurn?.writes;
		if (writes === undefined) for (const domain of domains) this.#versions[domain]++;
		else writes.bumpVersions(domains);
		this.#primaryTrace?.programVersionsBumped(domains, writes !== undefined);
	}

	/** Functions whose editor has not committed yet, so the program-flow log omits their edits. */
	get editingFunctions(): ReadonlySet<CoreFunctionId> {
		return this.#primaryTurn === undefined ? this.#editing : this.#primaryEditing;
	}

	_editorOpened(mutation: CoreStoreMutation, functionId: CoreFunctionId): void {
		this.#requireMutation(mutation);
		(this.#primaryTurn === undefined ? this.#editing : this.#primaryEditing).add(
			functionId,
		);
	}

	_editorClosed(mutation: CoreStoreMutation, functionId: CoreFunctionId): void {
		this.#requireMutation(mutation);
		(this.#primaryTurn === undefined ? this.#editing : this.#primaryEditing).delete(
			functionId,
		);
	}

	_recordFunctionChange(
		mutation: CoreStoreMutation,
		functionId: CoreFunctionId,
		domains: ReadonlySet<CoreChangeDomain>,
	): void {
		this.#requireMutation(mutation);
		if (domains.size === 0) return;
		let mask = 0;
		for (const domain of domains) mask |= programFlowDomainBit(domain);
		const writes = this.#primaryTurn?.writes;
		if (writes === undefined) this.#publishFunctionChange(functionId, domains, mask);
		else writes.recordFunctionChange(functionId, domains, mask);
		this.#primaryTrace?.functionChanged(functionId, mask, writes !== undefined);
	}

	#publishFunctionChange(
		functionId: CoreFunctionId,
		domains: Iterable<CoreChangeDomain>,
		mask: CoreProgramFlowDomainMask,
	): void {
		for (const domain of domains) this.#functionVersions[domain]++;
		this.#programFlowFunctions.push(functionId);
		this.#programFlowDomainMasks.push(mask);
	}

	#requireMutation(mutation: CoreStoreMutation): void {
		if (mutation !== CORE_STORE_MUTATION)
			throw new Error("Core store mutation is private");
	}
}

export type SealedCoreProgram = CoreProgram & { readonly sealed: true };

export const CORE_FUNCTION_VERSION_DOMAINS = FUNCTION_DOMAINS;

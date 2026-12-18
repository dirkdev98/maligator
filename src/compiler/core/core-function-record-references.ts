import { CORE_DEAD_INSTRUCTION_CODE } from "./core-function-kernel.ts";
import type { CoreFunctionRecord } from "./core-function-record.ts";
import {
	CORE_FUNCTION_INDEX_LIST_ATTRIBUTES,
	CORE_RECORD_OWN_DATA_EFFECT_FACT,
} from "./core-internal-attributes.ts";
import { coreFunctionId } from "./core-ir.ts";
import type {
	CoreAttributeObject,
	CoreAttributeValue,
	CoreFact,
	CoreInstructionAttributes,
} from "./core-ir.ts";
import * as Op from "./core-opcode-ids.ts";

export type CoreRecordReferenceKind =
	| "function"
	| "string"
	| "bigint"
	| "template"
	| "global"
	| "capture-owner"
	| "captured-binding"
	| "shape"
	| "source-position"
	| "source-call"
	| "commonjs-module";

export interface CoreRecordReferenceMapper {
	readonly restoring: boolean;
	map(
		kind: CoreRecordReferenceKind,
		value: unknown,
		field: string,
		owner?: number,
	): number;
	shape(fn: unknown, instruction: unknown, field: string): readonly [number, number];
	reject(
		kind: CoreRecordReferenceKind | "fact" | "record",
		field: string,
		reason: string,
	): never;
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
]);

const FUNCTION_LIST_ATTRIBUTES = new Set<string>(CORE_FUNCTION_INDEX_LIST_ATTRIBUTES);

// Fact payloads have open types. Each persisted kind needs a known reference contract.
const LOCAL_FACT_KINDS = new Set([
	"builtin-callback-effects",
	"exact-collection-builtin-effects",
	"known-builtin-effects",
	"own-data-cell",
	"primitive-effects",
]);

const REQUIRED_ATTRIBUTES = new Map<
	number,
	ReadonlyArray<readonly [attribute: string, reference: CoreRecordReferenceKind]>
>([
	[Op.loadGlobal, [["index", "global"]]],
	[Op.storeGlobal, [["index", "global"]]],
	[Op.loadGlobalIndex, [["index", "global"]]],
	[Op.loadCaptured, [["index", "captured-binding"]]],
	[Op.storeCaptured, [["index", "captured-binding"]]],
	[Op.createPrivateNames, [["capturedIndices", "captured-binding"]]],
	[Op.createFunction, [["functionIndex", "function"]]],
	[Op.guardFunctionIndex, [["functionIndex", "function"]]],
	[
		Op.guardClosureEnvironment,
		[
			["functionIndex", "function"],
			["ownerFunctionIndex", "capture-owner"],
		],
	],
	[Op.createModuleNamespace, [["exports", "global"]]],
	[
		Op.createTemplateObject,
		[
			["cacheSlot", "global"],
			["cookedIndices", "string"],
			["rawIndices", "string"],
		],
	],
	[Op.createString, [["stringIndex", "string"]]],
	[Op.createBigint, [["bigintIndex", "bigint"]]],
	[Op.instantiateLiteralTemplate, [["templateOffset", "template"]]],
	[Op.queryStaticData, [["templateOffset", "template"]]],
	[Op.callForeign, [["foreignSlot", "global"]]],
	[Op.envPush, [["scopeId", "capture-owner"]]],
	[Op.envCopy, [["scopeId", "capture-owner"]]],
]);

function mapChanged<T>(
	values: ReadonlyArray<T>,
	map: (entry: T, index: number) => T,
): ReadonlyArray<T> {
	let result: Array<T> | undefined;
	for (let index = 0; index < values.length; index++) {
		if (!Object.hasOwn(values, index)) continue;
		const value = values[index]!;
		const next = map(value, index);
		if (!Object.is(value, next)) (result ??= values.slice())[index] = next;
	}
	return result ?? values;
}

function mapList(
	refs: CoreRecordReferenceMapper,
	kind: CoreRecordReferenceKind,
	value: CoreAttributeValue,
	field: string,
	owner?: number,
	allowMissing = false,
): ReadonlyArray<CoreAttributeValue> {
	if (!Array.isArray(value)) refs.reject(kind, field, "invalid-list");
	const entries = value as ReadonlyArray<CoreAttributeValue>;
	let result: Array<CoreAttributeValue> | undefined;
	for (let index = 0; index < entries.length; index++) {
		const entry = entries[index];
		const next =
			allowMissing && entry === -1
				? entry
				: refs.map(kind, entry, `${field}[${index}]`, owner);
		if (next !== entry) (result ??= entries.slice())[index] = next;
	}
	return result ?? entries;
}

function mapInstruction(
	refs: CoreRecordReferenceMapper,
	attributes: CoreInstructionAttributes | undefined,
	opcode: number,
	instruction: number,
): CoreInstructionAttributes | undefined {
	const field = `instructionPayload[${instruction}]`;
	const captured = opcode === Op.loadCaptured || opcode === Op.storeCaptured;
	const privateNames = opcode === Op.createPrivateNames;
	const scope = captured || privateNames;
	let owner: number | undefined;
	let mappedOwner: number | undefined;

	const visit = (
		value: CoreAttributeValue,
		path: string,
		attribute: string,
		depth: number,
	): CoreAttributeValue => {
		if (value === undefined) return value;
		if (STRING_ATTRIBUTES.has(attribute))
			return attribute === "methodStringIndex" && value === -1
				? value
				: refs.map("string", value, path);
		if (STRING_LIST_ATTRIBUTES.has(attribute))
			return mapList(
				refs,
				"string",
				value,
				path,
				undefined,
				attribute === "keyIndices" || attribute === "cookedIndices",
			);
		if (FUNCTION_ATTRIBUTES.has(attribute)) {
			if (depth === 1 && scope && attribute === "functionIndex") return mappedOwner!;
			if (opcode === Op.guardClosureEnvironment && attribute === "ownerFunctionIndex")
				return refs.map("capture-owner", value, path);
			return refs.map("function", value, path);
		}
		if (attribute === "numericSortCallback" && typeof value === "number")
			return refs.map("function", value, path);
		if (FUNCTION_LIST_ATTRIBUTES.has(attribute))
			return mapList(refs, "function", value, path);
		switch (attribute) {
			case "bigintIndex":
				return refs.map("bigint", value, path);
			case "templateOffset":
				return refs.map("template", value, path);
			case "cacheSlot":
				return opcode === Op.createModuleNamespace && value === -1
					? value
					: refs.map("global", value, path);
			case "foreignSlot":
				return refs.map("global", value, path);
			case "sourceCall":
				return refs.map("source-call", value, path);
			case "scopeId":
				if (depth === 1 && (opcode === Op.envPush || opcode === Op.envCopy))
					return refs.map("capture-owner", value, path);
				break;
			case "index":
				if (depth !== 1) break;
				if (captured) return refs.map("captured-binding", value, path, owner);
				if (
					opcode === Op.loadGlobal ||
					opcode === Op.storeGlobal ||
					opcode === Op.loadGlobalIndex
				)
					return refs.map("global", value, path);
				break;
			case "slot":
				if (opcode === Op.createModuleNamespace) return refs.map("global", value, path);
				break;
			case "capturedIndices":
				if (depth === 1 && privateNames)
					return mapList(refs, "captured-binding", value, path, owner);
				break;
			case "value":
				if (
					depth === 1 &&
					opcode === Op.createNumber &&
					attributes?.commonJSModule === true
				)
					return refs.map("commonjs-module", value, path);
				break;
		}
		if (typeof value === "number") {
			if (attribute.endsWith("FunctionIndex"))
				refs.reject("function", path, "unclassified-reference");
			if (attribute.endsWith("StringIndex"))
				refs.reject("string", path, "unclassified-reference");
		}
		if (depth > 256) refs.reject("function", path, "attribute-nesting-limit");
		if (Array.isArray(value))
			return mapChanged(value as ReadonlyArray<CoreAttributeValue>, (entry, index) =>
				visit(entry, `${path}[${index}]`, "", depth + 1),
			);
		if (value === null || typeof value !== "object") return value;
		const object = value as CoreAttributeObject;
		let result: Record<string, CoreAttributeValue> | undefined;
		const shape =
			Object.hasOwn(object, "shapeFunctionIndex") ||
			Object.hasOwn(object, "shapeInstruction")
				? refs.shape(object.shapeFunctionIndex, object.shapeInstruction, path)
				: undefined;
		for (const [key, entry] of Object.entries(object)) {
			const next =
				shape !== undefined && key === "shapeFunctionIndex"
					? shape[0]
					: shape !== undefined && key === "shapeInstruction"
						? shape[1]
						: visit(entry, `${path}.${key}`, key, depth + 1);
			if (!Object.is(next, entry)) (result ??= { ...object })[key] = next;
		}
		return result ?? object;
	};

	if (scope) {
		const originalOwner = attributes?.functionIndex;
		mappedOwner = refs.map("capture-owner", originalOwner, `${field}.functionIndex`);
		owner = refs.restoring ? mappedOwner : (originalOwner as number);
	}
	for (const [required, kind] of REQUIRED_ATTRIBUTES.get(opcode) ?? []) {
		if (attributes?.[required] === undefined)
			refs.reject(kind, `${field}.${required}`, "missing-reference-field");
	}
	if (opcode === Op.createModuleNamespace) {
		const exports = attributes?.exports;
		if (!Array.isArray(exports))
			refs.reject("global", `${field}.exports`, "invalid-list");
		for (let index = 0; index < exports.length; index++) {
			const entry = (exports as ReadonlyArray<CoreAttributeValue>)[index];
			if (entry === null || typeof entry !== "object" || Array.isArray(entry))
				refs.reject("global", `${field}.exports[${index}]`, "invalid-namespace-export");
			const exported = entry as CoreAttributeObject;
			if (exported.slot === undefined || exported.nameStringIndex === undefined)
				refs.reject("global", `${field}.exports[${index}]`, "invalid-namespace-export");
		}
	}
	return visit(attributes, field, "", 0) as CoreInstructionAttributes | undefined;
}

function mapFact(
	refs: CoreRecordReferenceMapper,
	fact: CoreFact | undefined,
	index: number,
): CoreFact | undefined {
	if (fact === undefined || LOCAL_FACT_KINDS.has(fact.kind)) return fact;
	const field = `facts[${index}]`;
	if (fact.kind !== CORE_RECORD_OWN_DATA_EFFECT_FACT)
		refs.reject("fact", field, "unknown-fact-schema");
	const key = refs.map("string", fact.value, `${field}.value`);
	if (
		fact.validity.kind !== "summary" ||
		fact.validity.digest !== `${CORE_RECORD_OWN_DATA_EFFECT_FACT}:${String(fact.value)}`
	)
		refs.reject("fact", field, "invalid-returned-record-key-digest");
	return key === fact.value
		? fact
		: {
				...fact,
				value: key,
				validity: {
					kind: "summary",
					digest: `${CORE_RECORD_OWN_DATA_EFFECT_FACT}:${key}`,
				},
			};
}

export function mapCoreFunctionRecordReferences(
	record: CoreFunctionRecord,
	refs: CoreRecordReferenceMapper,
): CoreFunctionRecord {
	const functionId = coreFunctionId(refs.map("function", record.function, "function"));
	const owner = refs.restoring ? functionId : record.function;
	const metadata = record.metadata;
	const columns = record.columns;
	let payload: Array<CoreInstructionAttributes | undefined> | undefined;
	for (let index = 0; index < columns.instructionOpcode.length; index++) {
		const opcode = columns.instructionOpcode[index]!;
		const attributes = columns.instructionPayload[index];
		if (opcode < 0 && attributes !== undefined) {
			// Retiring an instruction discards its opcode. A leftover index has no
			// namespace contract without it.
			refs.reject(
				"record",
				`instructionPayload[${index}]`,
				opcode === CORE_DEAD_INSTRUCTION_CODE
					? "unclassified-dead-payload"
					: "unexpected-terminator-payload",
			);
		}
		if (opcode < 0) continue;
		const next = mapInstruction(refs, attributes, opcode, index);
		if (next !== attributes)
			(payload ??= columns.instructionPayload.slice())[index] = next;
	}
	return {
		...record,
		function: functionId,
		metadata: {
			...metadata,
			nameStringIndex: refs.map(
				"string",
				metadata.nameStringIndex,
				"metadata.nameStringIndex",
			),
			mappedArgumentSlots: mapChanged(metadata.mappedArgumentSlots, (slot, index) =>
				slot === -1
					? slot
					: refs.map(
							"captured-binding",
							slot,
							`metadata.mappedArgumentSlots[${index}]`,
							owner,
						),
			),
		},
		columns: {
			...columns,
			instructionSourcePosition: mapChanged(
				columns.instructionSourcePosition,
				(position, index) =>
					position === -1
						? position
						: refs.map(
								"source-position",
								position,
								`instructionSourcePosition[${index}]`,
								owner,
							),
			),
			instructionPayload: payload ?? columns.instructionPayload,
			terminatorEdgeCaseValue: mapChanged(
				columns.terminatorEdgeCaseValue,
				(value, index) =>
					value?.kind === "string"
						? {
								...value,
								index: refs.map(
									"string",
									value.index,
									`terminatorEdgeCaseValue[${index}].index`,
								),
							}
						: value,
			),
			facts: mapChanged(columns.facts, (fact, index) => mapFact(refs, fact, index)),
		},
	};
}

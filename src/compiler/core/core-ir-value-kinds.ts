import {
	builtinNormalResultKinds,
	builtinResultIntegerRange,
	builtinPreservesIntegerInput,
} from "../shared/builtin-registry.ts";
import { compilerFactIsWorldInvariant } from "../shared/compiler-facts.ts";
import type { CompilerTypeofResult } from "../shared/compiler-instruction.ts";
import {
	COMPILER_VALUE_KIND_BIGINT,
	COMPILER_VALUE_KIND_BOOLEAN,
	COMPILER_VALUE_KIND_NULL,
	COMPILER_VALUE_KIND_NULLISH,
	COMPILER_VALUE_KIND_NUMBER,
	COMPILER_VALUE_KIND_NUMERIC_PRIMITIVE,
	COMPILER_VALUE_KIND_TO_NUMBER_PRIMITIVE,
	COMPILER_VALUE_KIND_TO_STRING_PRIMITIVE,
	compilerOperatorInputKindsHaveExactNativeSemantics,
	compilerComparisonInputKindsAvoidObjectCoercion,
	compilerOperatorIsNullishEquality,
	compilerOperatorIsPrimitiveStringConcatenation,
	compilerOperatorFixedResultKind,
	compilerNumericResultKind,
	COMPILER_NUMERIC_UNARY_OPERATORS as NUMERIC_UNARY_OPERATORS,
	COMPILER_NUMERIC_BINARY_OPERATORS as NUMERIC_BINARY_OPERATORS,
	COMPILER_VALUE_KIND_OBJECT,
	COMPILER_VALUE_KIND_STRING,
	COMPILER_VALUE_KIND_SYMBOL,
	COMPILER_VALUE_KIND_UNREGISTERED_SYMBOL,
	COMPILER_VALUE_KIND_REGISTERED_SYMBOL,
	COMPILER_VALUE_KIND_TOP,
	COMPILER_VALUE_KIND_UNDEFINED,
	compilerValueKindMaskIsSubset,
	compilerValueKindsHaveEmptyPrimitiveWrappers,
	compilerValueKindMaskIsValid,
	compilerTypeofComparison,
	compilerTypeofResult,
} from "../shared/compiler-value-kinds.ts";
import type {
	CompilerOperatorInputKindMasks,
	CompilerValueKindMask,
} from "../shared/compiler-value-kinds.ts";
import { debugEnabled } from "../shared/debug-env.ts";
import { NO_EFFECT_SUMMARY } from "../shared/effect-summary.ts";
import type { CompilerIntegerRange } from "../shared/integer-range.ts";
import {
	COMPILER_STRING_LENGTH_RANGE,
	COMPILER_UINT32_RANGE,
	compilerIntegerRangeIsInt32,
	compilerIntegerRangeIsValid,
	compilerIntegerRangeComparison,
} from "../shared/integer-range.ts";
import { validateStaticQueryTemplate } from "../shared/literal-template-data.ts";
import { STATIC_DATA_QUERY_POLL_INTERVAL } from "../shared/static-data-query.ts";
import type { CoreAnalysisDefinition } from "./core-analysis-manager.ts";
import {
	coreBuiltinCallInput,
	coreBuiltinResultProjection,
} from "./core-builtin-result-projections.ts";
import { coreClosedGlobalSlotMembership } from "./core-compilation.ts";
import type {
	CoreCompilationContext,
	CoreInitializedCapturedRead,
} from "./core-compilation.ts";
import { analyzeCoreConditionalValueKinds } from "./core-conditional-value-kinds.ts";
import type { CoreConditionalValueKinds } from "./core-conditional-value-kinds.ts";
import { coreNumericTypedArrayKind } from "./core-heap-brands.ts";
import type { CoreHeapBrandState, CoreExactHeapBrand } from "./core-heap-brands.ts";
import {
	coreHostCallbackMemberCandidate,
	coreHostObjectResult,
} from "./core-host-object-results.ts";
import {
	corePlatformSourceResult,
	coreHostResult,
	coreHostArrayIndex,
	coreHostResultSlots,
} from "./core-host-results.ts";
import {
	CORE_CALL_RESULT_KIND_ATTRIBUTE,
	CORE_AWAIT_RESULT_KIND_ATTRIBUTE,
	CORE_RECORD_FIELD_KIND_ATTRIBUTE,
	CORE_NORMAL_RESULT_INTEGER_RANGE_ATTRIBUTE,
	CORE_EXACT_TYPED_ARRAY_KIND_ATTRIBUTE,
	CORE_REPLAYABLE_TYPEOF_ATTRIBUTE,
} from "./core-internal-attributes.ts";
import type { CoreCallGraphIndex } from "./core-ir-call-targets.ts";
import {
	CORE_CONTROL_FLOW_BUNDLE_ANALYSIS,
	coreCanonicalValueRoots,
	coreTerminatorInput,
} from "./core-ir-control-flow.ts";
import type {
	CoreControlFlow,
	CoreControlEdge,
	CoreControlPoint,
} from "./core-ir-control-flow.ts";
import { analyzeCoreValueClasses } from "./core-ir-value-classes.ts";
import type { CoreValueClassAnalysis } from "./core-ir-value-classes.ts";
import type {
	CoreBlockId,
	CoreFunctionId,
	CoreInstructionEffects,
	CoreInstructionId,
	CoreOpcodeId,
	CoreOpcodeRegistry,
	CoreValueId,
} from "./core-ir.ts";
import { coreFunctionId, coreInstructionId } from "./core-ir.ts";
import {
	coreEvaluatorGlobalWrites,
	coreModuleGlobalLoadInitialized,
} from "./core-module-globals.ts";
import * as Op from "./core-opcode-ids.ts";
import { CORE_OPTIMIZATION_OWNER } from "./core-optimization-owners.ts";
import type { CoreOptimizationOwnerRunner } from "./core-optimization-owners.ts";
import { corePrivateFieldFacts } from "./core-private-field-facts.ts";
import type {
	CoreValueAlternatives,
	CoreProgramFlowValueKinds,
	CoreProgramFlowValueKindSemantics,
	CoreProgramFlowValueKindInputs,
	CoreProgramFlowValueKindState,
	CorePromiseCallbackResult,
} from "./core-program-flow.ts";
import {
	CORE_UNKNOWN_PROMISE,
	coreIntrinsicPromiseStaticCall,
	corePromiseAdoptedKinds,
	corePromiseArrayInputs,
	corePromiseContinuation,
	corePromiseIsProven,
	corePromiseValueIsPrivate,
	coreSuccessfulAwaitInput,
} from "./core-promise-facts.ts";
import type { CorePromiseArgumentUse } from "./core-promise-facts.ts";
import type { CoreRecordValueKind } from "./core-record-value-kinds.ts";
import {
	coreReturnedValueDefinition,
	coreRecordReturnKindInputs,
	coreRecordFieldReads,
	coreReturnedRecordKinds,
} from "./core-record-value-kinds.ts";
import { coreExactArrayFromCallResult } from "./core-static-values.ts";
import { CORE_PROGRAM_FLOW_BODY } from "./core-store.ts";
import type { CoreFunctionStore, CoreProgram } from "./core-store.ts";
import {
	coreWeakCollectionKey,
	coreWeakKeyNormalResultKinds,
} from "./core-weak-collection-facts.ts";

export const CORE_PRIMITIVE_EFFECT_FACT = "primitive-effects";

// Static queries can poll internally even when their key conversion cannot throw or reenter.
const STATIC_OWN_KEY_EFFECTS: CoreInstructionEffects = Object.freeze({
	...NO_EFFECT_SUMMARY,
	mayGc: true,
});

export type CoreExactScalarKind = "int32" | "number" | "boolean" | "string";

export interface CoreValueKindAnalysis {
	readonly statistics: {
		readonly integerQueries: number;
		readonly integerValues: number;
		readonly integerSnapshotBytes: number;
	};
	kindMask(value: CoreValueId): CompilerValueKindMask;
	latticeMask(value: CoreValueId): CompilerValueKindMask;
	scalarKind(value: CoreValueId): Exclude<CoreExactScalarKind, "int32"> | undefined;
	exactScalar(value: CoreValueId): CoreExactScalarKind | undefined;
}

export interface CoreValueKindInputs {
	readonly runOwner?: CoreOptimizationOwnerRunner;
	readonly onIntegerWork?: (values: number) => void;
	readonly parameterMasks?: ReadonlyArray<CompilerValueKindMask>;
	readonly receiverMask?: CompilerValueKindMask;
	readonly parameterFulfillmentKinds?: ReadonlyArray<number>;
	readonly operationFulfillmentKind?: (
		instruction: CoreInstructionId,
	) => number | undefined;
	readonly recomputeAwaitKinds?: boolean;
	readonly promiseArgumentIsPrivate?: (
		instruction: CoreInstructionId,
		operand: number,
	) => CorePromiseArgumentUse | undefined;
	readonly promiseCallback?: (
		value: CoreValueId,
	) => CorePromiseCallbackResult | undefined;
	readonly controlEdges?: ReadonlySet<CoreControlEdge>;
	readonly operationResultValue?: (
		instruction: CoreInstructionId,
		result: CoreValueId,
	) => CoreValueId | undefined;
	readonly operationResultMask?: (
		instruction: CoreInstructionId,
		result: CoreValueId,
	) => CompilerValueKindMask | undefined;
	/** Whether an operation whose result is a Number always produces an int32. */
	readonly operationResultInt32?: (instruction: CoreInstructionId) => boolean;
	readonly operationResultAlternatives?: (
		instruction: CoreInstructionId,
		result: CoreValueId,
	) => CoreValueAlternatives | undefined;
	/** What a keyed read returns when its key is a number, if the receiver's elements are known. */
	readonly elementLoadMask?: (
		instruction: CoreInstructionId,
	) => CompilerValueKindMask | undefined;
	/**
	 * What a keyed read of a numeric TypedArray returns for a Number key. Any other
	 * key can reach an expando or a prototype member.
	 */
	readonly typedElementLoadMask?: (
		instruction: CoreInstructionId,
	) => CompilerValueKindMask | undefined;
}

const NON_COERCING_UNARY_OPERATORS: ReadonlySet<string> = new Set([
	"!",
	"typeof",
	"void",
]);
const SIGNED_INT32_BINARY_OPERATORS: ReadonlySet<string> = new Set([
	"&",
	"|",
	"^",
	"<<",
	">>",
]);

function numberIsExactInt32(value: unknown): boolean {
	return (
		typeof value === "number" &&
		Number.isInteger(value) &&
		value >= -0x8000_0000 &&
		value <= 0x7fff_ffff &&
		!Object.is(value, -0)
	);
}

function representationKind(
	fn: CoreFunctionStore,
	value: CoreValueId,
): CompilerValueKindMask | undefined {
	switch (fn.valueRepresentation(value)) {
		case "f64":
		case "i32":
			return COMPILER_VALUE_KIND_NUMBER;
		case "boolean":
			return COMPILER_VALUE_KIND_BOOLEAN;
		case "string":
		case "string-span":
			return COMPILER_VALUE_KIND_STRING;
		case "projected-elements":
		case "dense-elements":
		case "scalarized-object":
			return COMPILER_VALUE_KIND_OBJECT;
		case "boxed":
			return undefined;
	}
}

function publishedResultKind(
	fn: CoreFunctionStore,
	instruction: CoreInstructionId,
	id: CoreOpcodeId,
): CompilerValueKindMask | undefined {
	const opcode = id | 0;
	if (
		opcode === Op.callForeign ||
		opcode === Op.callKnown ||
		fn.registry.byId(id).callTransfer?.result === "call-completion"
	) {
		const mask = fn.instructionAttributes(instruction)[CORE_CALL_RESULT_KIND_ATTRIBUTE];
		if (typeof mask === "number" && compilerValueKindMaskIsValid(mask)) return mask;
	}
	if (opcode !== Op.loadProperty && opcode !== Op.loadPropertyStatic) return undefined;
	const mask = fn.instructionAttributes(instruction)[CORE_RECORD_FIELD_KIND_ATTRIBUTE];
	return typeof mask === "number" && compilerValueKindMaskIsValid(mask)
		? mask
		: undefined;
}

/** The result equals this operand only when that operand is a proved primitive integer. */
export function coreIntegerPreservedResultInput(
	fn: CoreFunctionStore,
	instruction: CoreInstructionId,
): CoreValueId | undefined {
	const opcode = fn.instructionCode(instruction) | 0;
	if (opcode < 0) return undefined;
	if (opcode !== Op.mathUnaryNumber && opcode !== Op.callKnown) return undefined;
	const attributes = fn.instructionAttributes(instruction);
	if (opcode === Op.callKnown) {
		const projection = coreBuiltinResultProjection(fn, instruction);
		if (projection !== undefined) {
			const resultKinds = builtinNormalResultKinds(attributes.operation as string);
			return (projection.identityKinds === undefined ||
				(projection.identityKinds & COMPILER_VALUE_KIND_NUMBER) !== 0) &&
				(resultKinds === undefined || (resultKinds & COMPILER_VALUE_KIND_NUMBER) !== 0)
				? projection.input
				: undefined;
		}
	}
	if (
		attributes.construct ||
		attributes.argumentMode !== undefined ||
		typeof attributes.operation !== "string" ||
		!builtinPreservesIntegerInput(attributes.operation)
	)
		return undefined;
	const input = opcode === Op.mathUnaryNumber ? 0 : 1;
	return fn.kernel.instructionOperandCount(instruction) <= input
		? undefined
		: fn.kernel.operandAt(fn.kernel.instructionOperandStart(instruction) + input);
}

export function coreInstructionResultIntegerRange(
	fn: CoreFunctionStore,
	instruction: CoreInstructionId,
): CompilerIntegerRange | undefined {
	const attributes = fn.instructionAttributes(instruction);
	const range = attributes[CORE_NORMAL_RESULT_INTEGER_RANGE_ATTRIBUTE];
	if (range !== undefined && compilerIntegerRangeIsValid(range)) {
		const kind =
			attributes[CORE_AWAIT_RESULT_KIND_ATTRIBUTE] ??
			publishedResultKind(fn, instruction, fn.instructionOpcode(instruction));
		if (kind === COMPILER_VALUE_KIND_NUMBER) return range;
	}
	if (typeof attributes.operation !== "string" || attributes.construct) return undefined;
	const opcode = fn.instructionOpcode(instruction) | 0;
	return opcode === Op.callKnown || opcode === Op.mathUnaryNumber
		? builtinResultIntegerRange(attributes.operation)
		: undefined;
}

export function coreInstructionLengthIntegerRange(
	program: CoreProgram,
	fn: CoreFunctionStore,
	instruction: CoreInstructionId,
	kinds?: Pick<CoreValueKindAnalysis, "kindMask">,
): CompilerIntegerRange | undefined {
	// A running template length past the string limit throws instead of producing a value.
	if (fn.instructionCode(instruction) === Op.stringConcatLength)
		return COMPILER_STRING_LENGTH_RANGE;
	if (fn.instructionCode(instruction) !== Op.loadPropertyStatic) return undefined;
	const attributes = fn.instructionAttributes(instruction);
	const key = attributes.stringIndex;
	if (
		typeof key !== "number" ||
		program.stringConstants[key]?.length !== 6 ||
		program.stringConstantText(key) !== "length"
	)
		return undefined;
	if (attributes.exactArrayLength === true) return COMPILER_UINT32_RANGE;
	if (attributes.primitiveStringLength === true) return COMPILER_STRING_LENGTH_RANGE;
	const receiver = fn.kernel.operandAt(fn.kernel.instructionOperandStart(instruction));
	const mask = kinds?.kindMask(receiver) ?? COMPILER_VALUE_KIND_TOP;
	// Nullish receivers throw; only the String alternative contributes normal lengths.
	return (mask & COMPILER_VALUE_KIND_STRING) !== 0 &&
		(mask & ~(COMPILER_VALUE_KIND_STRING | COMPILER_VALUE_KIND_NULLISH)) === 0
		? COMPILER_STRING_LENGTH_RANGE
		: undefined;
}

function staticOpcodeKind(opcode: number): CompilerValueKindMask | undefined {
	switch (opcode | 0) {
		case Op.createUndefined:
			return COMPILER_VALUE_KIND_UNDEFINED;
		case Op.createNull:
			return COMPILER_VALUE_KIND_NULL;
		case Op.createBoolean:
			return COMPILER_VALUE_KIND_BOOLEAN;
		case Op.createF64:
		case Op.createNumber:
		case Op.loadArgumentCount:
		case Op.mathUnaryNumber:
		case Op.mathBinaryNumber:
		case Op.preparedStringCompare:
		case Op.preciseNumberSum:
		case Op.stringConcatLength:
			return COMPILER_VALUE_KIND_NUMBER;
		case Op.createString:
		case Op.concatStrings:
			return COMPILER_VALUE_KIND_STRING;
		case Op.createBigint:
			return COMPILER_VALUE_KIND_BIGINT;
		case Op.createPrivateName:
		case Op.createPrivateNames:
			return COMPILER_VALUE_KIND_UNREGISTERED_SYMBOL;
		case Op.createFunction:
		case Op.createArray:
		case Op.createArrayFromIterable:
		case Op.baseConstructResult:
		case Op.createBaseConstructReceiver:
		case Op.copyDataProperties:
		case Op.forInKeys:
		case Op.createObject:
		case Op.createObjectWithStaticKeys:
		case Op.createObjectShaped:
		case Op.createModuleNamespace:
		case Op.createTemplateObject:
		case Op.instantiateLiteralTemplate:
			return COMPILER_VALUE_KIND_OBJECT;
		case Op.deleteProperty:
		case Op.forInHas:
		case Op.guardBaseConstructorLayout:
		case Op.guardBoundFunction:
		case Op.guardClosureEnvironment:
		case Op.guardFunctionIndex:
		case Op.isEmpty:
		case Op.typeofCompare:
			return COMPILER_VALUE_KIND_BOOLEAN;
		default:
			return undefined;
	}
}

function declaredValueKind(fn: CoreFunctionStore, value: CoreValueId): number {
	const representation = representationKind(fn, value);
	if (representation !== undefined) return representation;
	const definition = coreReturnedValueDefinition(fn, value);
	if (definition === undefined) return COMPILER_VALUE_KIND_TOP;
	const opcode = fn.instructionOpcode(definition) | 0;
	const operator = fn.instructionAttributes(definition).operator;
	return (
		staticOpcodeKind(opcode) ??
		((opcode === Op.unary || opcode === Op.binary) && typeof operator === "string"
			? compilerOperatorFixedResultKind(
					opcode === Op.unary ? "unary" : "binary",
					operator,
				)
			: undefined) ??
		COMPILER_VALUE_KIND_TOP
	);
}

const KIND_TRANSFER_JOIN = 1;
const KIND_TRANSFER_COPY = 2;
const KIND_TRANSFER_NUMERIC_UNARY = 3;
const KIND_TRANSFER_BINARY = 4;
const KIND_TRANSFER_ADD = 5;
const KIND_TRANSFER_ELEMENT = 6;
const KIND_TRANSFER_TYPED_ELEMENT = 7;
const KIND_TRANSFER_PROPERTY_KEY = 8;
const KIND_TRANSFER_NORMAL_RESULT_JOIN = 9;
const KIND_TRANSFER_STRING_LENGTH = 10;
const KIND_TRANSFER_WEAK_GET = 11;
const KIND_TRANSFER_WEAK_PREDICATE = 12;
const KIND_TRANSFER_WEAK_MUTATOR = 13;
const KIND_TRANSFER_NORMAL_PROJECTION = 14;
const KIND_TRANSFER_SYMBOL_KEY_FOR = 15;
const KIND_TRANSFER_AWAIT = 16;
const KIND_TRANSFER_PROMISE_RESOLVE = 17;
const KIND_TRANSFER_PROMISE_CONTINUATION = 18;
const KIND_TRANSFER_PROMISE_AGGREGATE = 19;

// A non-number key on an Array whose holders are all known reads its length, a
// prototype member or nothing, since no one gave it other named properties.
const NAMED_ARRAY_PROPERTY_KINDS =
	COMPILER_VALUE_KIND_NUMBER | COMPILER_VALUE_KIND_OBJECT | COMPILER_VALUE_KIND_UNDEFINED;

function transferredKind(
	kind: number,
	constant: number,
	inputs: ArrayLike<number>,
	start: number,
	count: number,
	mask: (value: CoreValueId, point?: CoreControlPoint) => number,
	inputPoints?: ReadonlyArray<CoreControlPoint | undefined>,
): number {
	if (kind === KIND_TRANSFER_JOIN || kind === KIND_TRANSFER_NORMAL_RESULT_JOIN) {
		for (let index = 0; index < count; index++)
			constant |= mask(
				inputs[start + index]! as CoreValueId,
				kind === KIND_TRANSFER_NORMAL_RESULT_JOIN
					? inputPoints?.[start + index]
					: undefined,
			);
		return constant;
	}
	const left = mask(inputs[start]! as CoreValueId);
	if (kind === KIND_TRANSFER_COPY) return left;
	if (kind === KIND_TRANSFER_NORMAL_PROJECTION)
		return left === 0
			? 0
			: compilerValueKindMaskIsSubset(left, constant)
				? left
				: constant;
	if (kind === KIND_TRANSFER_SYMBOL_KEY_FOR)
		return (
			constant &
			(((left & COMPILER_VALUE_KIND_REGISTERED_SYMBOL) !== 0
				? COMPILER_VALUE_KIND_STRING
				: 0) |
				((left & COMPILER_VALUE_KIND_UNREGISTERED_SYMBOL) !== 0
					? COMPILER_VALUE_KIND_UNDEFINED
					: 0))
		);
	if (kind >= KIND_TRANSFER_WEAK_GET && kind <= KIND_TRANSFER_WEAK_MUTATOR)
		return (
			constant &
			coreWeakKeyNormalResultKinds(
				kind === KIND_TRANSFER_WEAK_GET
					? "get"
					: kind === KIND_TRANSFER_WEAK_PREDICATE
						? "predicate"
						: "mutator",
				left,
			)
		);
	if (kind === KIND_TRANSFER_STRING_LENGTH) {
		// Nullish receivers throw before producing a result; primitive String length is immutable.
		if ((left & ~(COMPILER_VALUE_KIND_STRING | COMPILER_VALUE_KIND_NULLISH)) !== 0)
			return constant;
		return (left & COMPILER_VALUE_KIND_STRING) !== 0
			? constant & COMPILER_VALUE_KIND_NUMBER
			: 0;
	}
	// Compact index keys retain Number storage; only existing Strings and Symbols preserve their kind.
	if (kind === KIND_TRANSFER_PROPERTY_KEY)
		return (left & ~(COMPILER_VALUE_KIND_STRING | COMPILER_VALUE_KIND_SYMBOL)) === 0
			? left
			: COMPILER_VALUE_KIND_TOP;
	if (kind === KIND_TRANSFER_ELEMENT)
		return (left & ~COMPILER_VALUE_KIND_NUMBER) === 0
			? constant
			: constant | NAMED_ARRAY_PROPERTY_KINDS;
	// A Number key always takes the integer-indexed path, which never reads the prototype.
	if (kind === KIND_TRANSFER_TYPED_ELEMENT)
		return (left & ~COMPILER_VALUE_KIND_NUMBER) === 0
			? constant
			: COMPILER_VALUE_KIND_TOP;
	if (kind === KIND_TRANSFER_NUMERIC_UNARY)
		return compilerNumericResultKind("unary", left);
	const right = mask(inputs[start + 1]! as CoreValueId);
	return compilerNumericResultKind(
		kind === KIND_TRANSFER_BINARY ? "binary" : "add",
		left,
		right,
	);
}

function isNumberValue(fn: CoreFunctionStore, value: CoreValueId): boolean {
	const representation = fn.valueRepresentation(value);
	if (representation === "f64" || representation === "i32") return true;
	if (fn.kernel.valueDefinitionKind(value) !== 1) return false;
	const definition = coreInstructionId(fn.kernel.valueDefinitionOwner(value));
	if (fn.instructionCode(definition) < 0) return false;
	const opcode = fn.instructionOpcode(definition) | 0;
	return (
		opcode === Op.createF64 ||
		opcode === Op.createNumber ||
		fn.registry.get("createI32")?.id === opcode
	);
}

function isLengthProperty(
	program: CoreProgram,
	fn: CoreFunctionStore,
	instruction: CoreInstructionId,
): boolean {
	const stringIndex = fn.instructionAttributes(instruction).stringIndex;
	return (
		typeof stringIndex === "number" && stringConstantIs(program, stringIndex, "length")
	);
}

function stringConstantIs(
	program: CoreProgram,
	index: number,
	expected: string,
): boolean {
	const units = program.stringConstants[index];
	return (
		units?.length === expected.length &&
		units.every((unit, offset) => unit === expected.charCodeAt(offset))
	);
}

export interface CorePrivateArrayUseSummary {
	readonly allocation: CoreInstructionId;
	readonly root: CoreValueId;
	readonly lengthLoads: ReadonlyArray<CoreInstructionId>;
	readonly elementLoads: ReadonlyArray<CoreInstructionId>;
	readonly elementStores: ReadonlyArray<CoreInstructionId>;
}

export type CorePrivateNumericArray = CorePrivateArrayUseSummary;

interface CorePrivateArraySeed {
	readonly allocation: CoreInstructionId;
	readonly root: CoreValueId;
}

function privateArrayUses(
	program: CoreProgram,
	fn: CoreFunctionStore,
	cfg: CoreControlFlow,
	seeds: ReadonlyArray<CorePrivateArraySeed>,
	options: {
		readonly numberValue?: (value: CoreValueId) => boolean;
		readonly contents?: "numeric" | "unknown";
		readonly staticElementReads?: boolean;
		readonly allowReturn?: boolean;
		readonly roots?: ReadonlyMap<CoreValueId, CoreValueId>;
	} = {},
): ReadonlyArray<CorePrivateArrayUseSummary> {
	if (seeds.length === 0) return [];
	const numberValue = options.numberValue ?? ((value) => isNumberValue(fn, value));
	const roots = options.roots ?? coreCanonicalValueRoots(fn, cfg);
	const root = (value: CoreValueId): CoreValueId => roots.get(value) ?? value;
	const candidates = new Map<
		CoreValueId,
		{
			allocation: CoreInstructionId;
			lengthLoads: Array<CoreInstructionId>;
			elementLoads: Array<CoreInstructionId>;
			elementStores: Array<CoreInstructionId>;
		}
	>();
	for (const seed of seeds) {
		candidates.set(root(seed.root), {
			allocation: seed.allocation,
			lengthLoads: [],
			elementLoads: [],
			elementStores: [],
		});
	}
	if (candidates.size === 0) return [];

	const reject = new Set<CoreValueId>();
	for (const block of fn.blockIds()) {
		const incoming = cfg.predecessors[block] ?? [];
		if (incoming.length === 0) continue;
		const parameterStart = fn.kernel.blockParameterStart(block);
		const parameterCount = fn.kernel.blockParameterCount(block);
		for (let index = 0; index < parameterCount; index++) {
			const row = parameterStart + index;
			if (fn.kernel.blockParameterRole(row) === 1) continue;
			const parameterRoot = root(fn.kernel.blockParameterValue(row));
			for (const edge of incoming) {
				const argument = cfg.edges.argument(
					edge,
					cfg.edges.kind(edge) === "exceptional" ? index - 1 : index,
				);
				if (argument === undefined) continue;
				const argumentRoot = root(argument);
				if (candidates.has(argumentRoot) && parameterRoot !== argumentRoot) {
					reject.add(argumentRoot);
				}
			}
		}
	}
	for (const block of fn.blockIds()) {
		const input = coreTerminatorInput(fn, fn.blockTerminator(block));
		if (input.kind === "return" && options.allowReturn) continue;
		const observed =
			input.kind === "branch" || input.kind === "guard"
				? input.condition
				: input.kind === "switch"
					? input.discriminant
					: input.kind === "return" || input.kind === "throw"
						? input.value
						: undefined;
		if (observed === undefined) continue;
		const valueRoot = root(observed);
		if (candidates.has(valueRoot)) reject.add(valueRoot);
	}
	for (const instruction of fn.instructionIds()) {
		const opcode = fn.instructionCode(instruction) | 0;
		if (opcode < 0) continue;
		const operandStart = fn.kernel.instructionOperandStart(instruction);
		const operandCount = fn.kernel.instructionOperandCount(instruction);
		for (let position = 0; position < operandCount; position++) {
			const valueRoot = root(fn.kernel.operandAt(operandStart + position));
			const candidate = candidates.get(valueRoot);
			if (candidate === undefined || reject.has(valueRoot)) continue;
			if (
				position === 0 &&
				(opcode === Op.move || opcode === Op.rootUse || opcode === Op.throwIfTdz)
			)
				continue;
			if (
				position === 0 &&
				opcode === Op.loadPropertyStatic &&
				isLengthProperty(program, fn, instruction)
			) {
				candidate.lengthLoads.push(instruction);
				continue;
			}
			if (
				position === 0 &&
				options.staticElementReads &&
				opcode === Op.loadPropertyStatic &&
				coreHostArrayIndex(program, fn, instruction) !== undefined
			) {
				candidate.elementLoads.push(instruction);
				continue;
			}
			if (
				position === 0 &&
				opcode === Op.loadProperty &&
				operandCount === 2 &&
				numberValue(fn.kernel.operandAt(operandStart + 1))
			) {
				candidate.elementLoads.push(instruction);
				continue;
			}
			if (
				position === 0 &&
				opcode === Op.storeProperty &&
				operandCount === 3 &&
				numberValue(fn.kernel.operandAt(operandStart + 1)) &&
				(options.contents === "unknown" ||
					numberValue(fn.kernel.operandAt(operandStart + 2)))
			) {
				candidate.elementStores.push(instruction);
				continue;
			}
			reject.add(valueRoot);
		}
	}
	return Object.freeze(
		[...candidates].flatMap(([valueRoot, candidate]) =>
			reject.has(valueRoot)
				? []
				: [
						Object.freeze({
							allocation: candidate.allocation,
							root: valueRoot,
							lengthLoads: Object.freeze(candidate.lengthLoads),
							elementLoads: Object.freeze(candidate.elementLoads),
							elementStores: Object.freeze(candidate.elementStores),
						}),
					],
		),
	);
}

function privateNumericArraySeeds(fn: CoreFunctionStore): Array<CorePrivateArraySeed> {
	const seeds: Array<CorePrivateArraySeed> = [];
	for (const instruction of fn
		.opcodeSites()
		.instructions([Op.createArray as CoreOpcodeId])) {
		if (
			fn.instructionAttributes(instruction).length !== 0 ||
			fn.kernel.instructionResultCount(instruction) !== 1
		)
			continue;
		seeds.push({
			allocation: instruction,
			root: fn.kernel.resultAt(fn.kernel.instructionResultStart(instruction)),
		});
	}
	return seeds;
}

function privatePackedRestArraySeeds(fn: CoreFunctionStore): Array<CorePrivateArraySeed> {
	const seeds: Array<CorePrivateArraySeed> = [];
	for (const instruction of fn
		.opcodeSites()
		.instructions([Op.createRestArguments as CoreOpcodeId])) {
		if (fn.kernel.instructionResultCount(instruction) !== 1) continue;
		seeds.push({
			allocation: instruction,
			root: fn.kernel.resultAt(fn.kernel.instructionResultStart(instruction)),
		});
	}
	return seeds;
}

function privateArrayFromSeeds(
	program: CoreProgram,
	fn: CoreFunctionStore,
	cfg: CoreControlFlow,
	context: CoreCompilationContext,
): Array<CorePrivateArraySeed> {
	const seeds: Array<CorePrivateArraySeed> = [];
	let roots: ReadonlyMap<CoreValueId, CoreValueId> | undefined;
	for (const instruction of fn.instructionIds()) {
		const opcode = fn.instructionCode(instruction) | 0;
		if (opcode < 0) continue;
		if (
			opcode !== Op.call &&
			(opcode !== Op.callKnown ||
				fn.instructionAttributes(instruction).operation !== "Array.from")
		)
			continue;
		roots ??= coreCanonicalValueRoots(fn, cfg);
		const result = coreExactArrayFromCallResult(program, fn, roots, context, instruction);
		if (result === undefined) continue;
		seeds.push({ allocation: instruction, root: result });
	}
	return seeds;
}

function privateArrayPolicyIsLocked(context: CoreCompilationContext): boolean {
	return (
		context.facts.world.primordialPolicy === "locked" &&
		compilerFactIsWorldInvariant(context.facts.protectors.get("array-elements"))
	);
}

export function corePrivateNumericArrays(
	program: CoreProgram,
	fn: CoreFunctionStore,
	cfg: CoreControlFlow,
	context: CoreCompilationContext,
): ReadonlyArray<CorePrivateNumericArray> {
	return privateArrayPolicyIsLocked(context)
		? privateArrayUses(program, fn, cfg, privateNumericArraySeeds(fn))
		: [];
}

export function corePrivateArrayLengthCandidates(
	program: CoreProgram,
	fn: CoreFunctionStore,
	cfg: CoreControlFlow,
	context: CoreCompilationContext,
): ReadonlyArray<CorePrivateArrayUseSummary> {
	if (!privateArrayPolicyIsLocked(context)) return [];
	return privateArrayUses(
		program,
		fn,
		cfg,
		[
			...privateNumericArraySeeds(fn),
			...privateArrayFromSeeds(program, fn, cfg, context),
		],
		{ contents: "unknown" },
	);
}

export function corePrivateHostArrayUses(
	program: CoreProgram,
	fn: CoreFunctionStore,
	cfg: CoreControlFlow,
	context: CoreCompilationContext,
	seeds: ReadonlyArray<CorePrivateArraySeed>,
	numberValue: (value: CoreValueId) => boolean,
	allowReturn = false,
): ReadonlyArray<CorePrivateArrayUseSummary> {
	if (!privateArrayPolicyIsLocked(context)) return [];
	return privateArrayUses(program, fn, cfg, seeds, {
		numberValue,
		contents: "unknown",
		staticElementReads: true,
		allowReturn,
	}).filter((candidate) => candidate.elementStores.length === 0);
}

export function corePrivateNumericArrayLoads(
	program: CoreProgram,
	fn: CoreFunctionStore,
	cfg: CoreControlFlow,
	context: CoreCompilationContext,
): ReadonlySet<CoreInstructionId> {
	return new Set(
		corePrivateNumericArrays(program, fn, cfg, context).flatMap(
			(array) => array.elementLoads,
		),
	);
}

/**
 * Answers `corePrivateNumericArrayLoads(...).has(load)` for one `loadProperty` at a
 * time. Almost no load reads a private array, so the whole-function use scan runs
 * only for a load that passes the scan's own element-load criteria: a numeric key
 * and a receiver whose canonical root is a seed's root.
 */
function privateNumericArrayLoadQuery(
	program: CoreProgram,
	fn: CoreFunctionStore,
	cfg: CoreControlFlow,
	context: CoreCompilationContext,
): (load: CoreInstructionId) => boolean {
	if (!privateArrayPolicyIsLocked(context)) return () => false;
	const seeds = privateNumericArraySeeds(fn);
	if (seeds.length === 0) return () => false;
	const roots = coreCanonicalValueRoots(fn, cfg);
	const seedRoots = new Set(seeds.map((seed) => roots.get(seed.root) ?? seed.root));
	let loads: ReadonlySet<CoreInstructionId> | undefined;
	return (load) => {
		if (fn.kernel.instructionOperandCount(load) !== 2) return false;
		const operandStart = fn.kernel.instructionOperandStart(load);
		const receiver = fn.kernel.operandAt(operandStart);
		if (
			!seedRoots.has(roots.get(receiver) ?? receiver) ||
			!isNumberValue(fn, fn.kernel.operandAt(operandStart + 1))
		)
			return false;
		loads ??= new Set(
			privateArrayUses(program, fn, cfg, seeds, { roots }).flatMap(
				(array) => array.elementLoads,
			),
		);
		return loads.has(load);
	};
}

export function corePrivatePackedRestArrays(
	program: CoreProgram,
	fn: CoreFunctionStore,
	control: () => CoreControlFlow,
	context: CoreCompilationContext,
	numberValue: (value: CoreValueId) => boolean,
): ReadonlyArray<CorePrivateArrayUseSummary> {
	if (!privateArrayPolicyIsLocked(context)) return [];
	const seeds = privatePackedRestArraySeeds(fn);
	if (seeds.length === 0) return [];
	return privateArrayUses(program, fn, control(), seeds, {
		numberValue,
	}).filter((array) => array.elementStores.length === 0);
}

interface KindTransferBuffer {
	inputPoints?: Array<CoreControlPoint | undefined>;
	readonly kinds: Array<number>;
	readonly outputs: Array<CoreValueId>;
	readonly constants: Array<CompilerValueKindMask>;
	readonly inputStarts: Array<number>;
	readonly inputCounts: Array<number>;
	readonly inputs: Array<CoreValueId>;
}

function addKindTransfer(
	buffer: KindTransferBuffer,
	kind: number,
	output: CoreValueId,
	constant: CompilerValueKindMask,
	inputs?: ReadonlyArray<CoreValueId>,
): void {
	buffer.kinds.push(kind);
	buffer.outputs.push(output);
	buffer.constants.push(constant);
	buffer.inputStarts.push(buffer.inputs.length);
	buffer.inputCounts.push(inputs?.length ?? 0);
	if (inputs !== undefined) {
		for (const input of inputs) buffer.inputs.push(input);
	}
}

function addOperationKindTransfer(
	buffer: KindTransferBuffer,
	kind: number,
	output: CoreValueId,
	fn: CoreFunctionStore,
	instruction: CoreInstructionId,
): void {
	const operandStart = fn.kernel.instructionOperandStart(instruction);
	const operandCount = fn.kernel.instructionOperandCount(instruction);
	buffer.kinds.push(kind);
	buffer.outputs.push(output);
	buffer.constants.push(0);
	buffer.inputStarts.push(buffer.inputs.length);
	buffer.inputCounts.push(operandCount);
	for (let index = 0; index < operandCount; index++) {
		buffer.inputs.push(fn.kernel.operandAt(operandStart + index));
	}
}

function addOperationTransfer(
	program: CoreProgram,
	buffer: KindTransferBuffer,
	masks: Uint16Array,
	fn: CoreFunctionStore,
	instruction: CoreInstructionId,
	output: CoreValueId,
	instructionCode: CoreOpcodeId,
	inputs?: CoreValueKindInputs,
): void {
	const representation = representationKind(fn, output);
	if (representation !== undefined) {
		masks[output] = masks[output]! | representation;
		return;
	}
	const opcode = instructionCode | 0;
	if (opcode === Op.awaitFulfilled) {
		const published =
			fn.instructionAttributes(instruction)[CORE_AWAIT_RESULT_KIND_ATTRIBUTE];
		if (inputs?.recomputeAwaitKinds !== true && compilerValueKindMaskIsValid(published)) {
			masks[output] = published;
			return;
		}
		const awaited = coreSuccessfulAwaitInput(fn, instruction);
		if (awaited === undefined) masks[output] = COMPILER_VALUE_KIND_TOP;
		else addKindTransfer(buffer, KIND_TRANSFER_AWAIT, output, 0, [awaited]);
		return;
	}
	const staticKind = staticOpcodeKind(opcode);
	if (staticKind !== undefined) {
		masks[output] = masks[output]! | staticKind;
		return;
	}
	if (opcode === Op.queryStaticData) {
		const kind = fn.instructionAttributes(instruction).queryKind;
		masks[output] =
			masks[output]! |
			(kind === "index-of" || kind === "last-index-of"
				? COMPILER_VALUE_KIND_NUMBER
				: COMPILER_VALUE_KIND_BOOLEAN);
		return;
	}
	if (
		opcode === Op.loadPropertyStatic &&
		(fn.instructionAttributes(instruction).exactArrayLength === true ||
			fn.instructionAttributes(instruction).primitiveStringLength === true)
	) {
		masks[output] = masks[output]! | COMPILER_VALUE_KIND_NUMBER;
		return;
	}
	if (
		opcode === Op.construct ||
		opcode === Op.constructSpread ||
		opcode === Op.constructSpreadIterable ||
		opcode === Op.constructRestArguments ||
		(opcode === Op.callKnown && fn.instructionAttributes(instruction).construct === true)
	) {
		masks[output] = masks[output]! | COMPILER_VALUE_KIND_OBJECT;
		return;
	}
	if (opcode === Op.loadThis && inputs?.receiverMask !== undefined) {
		masks[output] = masks[output]! | inputs.receiverMask;
		return;
	}
	const callMask = publishedResultKind(fn, instruction, instructionCode);
	const contextual = inputs?.operationResultMask?.(instruction, output);
	const alternatives = inputs?.operationResultAlternatives?.(instruction, output);
	if (alternatives !== undefined) {
		// Alternatives only contribute once their producer has a normal result.
		if (!alternatives.hasNormalResult) return;
		// Recompute the complete flow before publishing a new normal-result bound.
		const index = buffer.kinds.length;
		addKindTransfer(buffer, KIND_TRANSFER_NORMAL_RESULT_JOIN, output, contextual ?? 0);
		buffer.inputCounts[index] = alternatives.values.length;
		for (const alternative of alternatives.values) {
			(buffer.inputPoints ??= [])[buffer.inputs.length] =
				alternative.edge ?? fn.instructionBlock(alternative.instruction);
			buffer.inputs.push(alternative.value);
		}
		return;
	}
	// Published field bounds are outputs of this flow and cannot seed it after edits.
	const supplied =
		contextual !== undefined &&
		(opcode === Op.loadProperty || opcode === Op.loadPropertyStatic)
			? contextual
			: callMask === undefined
				? contextual
				: contextual === undefined
					? callMask
					: callMask & contextual;
	if (opcode === Op.loadPropertyStatic) {
		const index = fn.instructionAttributes(instruction).stringIndex;
		if (
			typeof index === "number" &&
			program.stringConstants[index]?.length === 6 &&
			program.stringConstantText(index) === "length"
		) {
			addKindTransfer(
				buffer,
				KIND_TRANSFER_STRING_LENGTH,
				output,
				supplied ?? COMPILER_VALUE_KIND_TOP,
				[fn.kernel.operandAt(fn.kernel.instructionOperandStart(instruction))],
			);
			return;
		}
	}
	const weakKey =
		opcode === Op.callKnown ? coreWeakCollectionKey(fn, instruction) : undefined;
	if (
		opcode === Op.callKnown &&
		!fn.instructionAttributes(instruction).construct &&
		fn.instructionAttributes(instruction).operation === "Symbol.keyFor"
	) {
		const key = coreBuiltinCallInput(fn, instruction, 1);
		if (key !== undefined) {
			if (key.input !== undefined)
				addKindTransfer(
					buffer,
					KIND_TRANSFER_SYMBOL_KEY_FOR,
					output,
					supplied ?? COMPILER_VALUE_KIND_TOP,
					[key.input],
				);
			return;
		}
	}
	if (weakKey !== undefined) {
		if (weakKey.input === undefined)
			masks[output] =
				masks[output]! |
				((supplied ?? COMPILER_VALUE_KIND_TOP) &
					coreWeakKeyNormalResultKinds(weakKey.result, COMPILER_VALUE_KIND_UNDEFINED));
		else
			addKindTransfer(
				buffer,
				weakKey.result === "get"
					? KIND_TRANSFER_WEAK_GET
					: weakKey.result === "predicate"
						? KIND_TRANSFER_WEAK_PREDICATE
						: KIND_TRANSFER_WEAK_MUTATOR,
				output,
				supplied ?? COMPILER_VALUE_KIND_TOP,
				[weakKey.input],
			);
		return;
	}
	if (supplied !== undefined) {
		masks[output] = masks[output]! | supplied;
		return;
	}
	const elements = inputs?.elementLoadMask?.(instruction);
	if (elements !== undefined) {
		addKindTransfer(buffer, KIND_TRANSFER_ELEMENT, output, elements, [
			fn.kernel.operandAt(fn.kernel.instructionOperandStart(instruction) + 1),
		]);
		return;
	}
	const typedElements = inputs?.typedElementLoadMask?.(instruction);
	if (typedElements !== undefined) {
		addKindTransfer(buffer, KIND_TRANSFER_TYPED_ELEMENT, output, typedElements, [
			fn.kernel.operandAt(fn.kernel.instructionOperandStart(instruction) + 1),
		]);
		return;
	}
	if (opcode === Op.callKnown) {
		const attributes = fn.instructionAttributes(instruction);
		const mask =
			!attributes.construct && typeof attributes.operation === "string"
				? builtinNormalResultKinds(attributes.operation)
				: undefined;
		const projection = coreBuiltinResultProjection(fn, instruction);
		if (
			mask !== undefined &&
			projection?.input !== undefined &&
			projection.identityKinds === mask
		) {
			addKindTransfer(buffer, KIND_TRANSFER_NORMAL_PROJECTION, output, mask, [
				projection.input,
			]);
			return;
		}
		if (mask !== undefined) {
			masks[output] = masks[output]! | mask;
			return;
		}
		if (projection !== undefined && projection.identityKinds === undefined) {
			if (projection.input === undefined)
				masks[output] = masks[output]! | COMPILER_VALUE_KIND_UNDEFINED;
			else addKindTransfer(buffer, KIND_TRANSFER_COPY, output, 0, [projection.input]);
			return;
		}
	}
	const forwarded = inputs?.operationResultValue?.(instruction, output);
	if (forwarded !== undefined) {
		addKindTransfer(buffer, KIND_TRANSFER_COPY, output, 0, [forwarded]);
		return;
	}
	const operandCount = fn.kernel.instructionOperandCount(instruction);
	if (opcode === Op.toPropertyKey && operandCount === 2) {
		addKindTransfer(buffer, KIND_TRANSFER_PROPERTY_KEY, output, 0, [
			fn.kernel.operandAt(fn.kernel.instructionOperandStart(instruction) + 1),
		]);
		return;
	}
	if (opcode === Op.move && operandCount === 1) {
		addOperationKindTransfer(buffer, KIND_TRANSFER_COPY, output, fn, instruction);
		return;
	}
	const operator =
		opcode === Op.unary || opcode === Op.binary
			? fn.instructionAttributes(instruction).operator
			: undefined;
	if (opcode === Op.unary && operandCount === 1 && typeof operator === "string") {
		const constant = compilerOperatorFixedResultKind("unary", operator);
		if (constant !== undefined) {
			masks[output] = masks[output]! | constant;
		} else if (NUMERIC_UNARY_OPERATORS.has(operator)) {
			addOperationKindTransfer(
				buffer,
				KIND_TRANSFER_NUMERIC_UNARY,
				output,
				fn,
				instruction,
			);
		} else {
			masks[output] = COMPILER_VALUE_KIND_TOP;
		}
		return;
	}
	if (opcode === Op.binary && operandCount === 2 && typeof operator === "string") {
		if (
			compilerOperatorFixedResultKind("binary", operator) === COMPILER_VALUE_KIND_BOOLEAN
		) {
			masks[output] = masks[output]! | COMPILER_VALUE_KIND_BOOLEAN;
		} else if (operator === "+") {
			addOperationKindTransfer(buffer, KIND_TRANSFER_ADD, output, fn, instruction);
		} else if (NUMERIC_BINARY_OPERATORS.has(operator)) {
			addOperationKindTransfer(buffer, KIND_TRANSFER_BINARY, output, fn, instruction);
		} else {
			masks[output] = COMPILER_VALUE_KIND_TOP;
		}
		return;
	}
	masks[output] = COMPILER_VALUE_KIND_TOP;
}

const INTEGER_PROOF_EXACT = -1;

function valueKindSnapshot(
	masks: Uint16Array,
	integerRecipes: Int32Array,
	joinInputs: Uint32Array,
	runOwner?: CoreOptimizationOwnerRunner,
	onIntegerWork?: (values: number) => void,
): CoreValueKindAnalysis {
	let integerQueries = 0,
		integerValues = 0;
	const mask = (value: CoreValueId) => masks[value] ?? 0;
	const scalarKind = (
		value: CoreValueId,
	): Exclude<CoreExactScalarKind, "int32"> | undefined => {
		const kind = mask(value);
		if (kind === COMPILER_VALUE_KIND_NUMBER) return "number";
		if (kind === COMPILER_VALUE_KIND_BOOLEAN) return "boolean";
		if (kind === COMPILER_VALUE_KIND_STRING) return "string";
		return undefined;
	};
	// Below the packed join offsets, a live recipe names its position on the component stack.
	const visitingBase = -joinInputs.length - 3;
	const proveInteger = (value: CoreValueId): boolean => {
		const members: Array<CoreValueId> = [];
		const stack: Array<{
			recipe: number;
			next: number;
			end: number;
			first: number;
			low: number;
			seeded: boolean;
			unknown: boolean;
		}> = [];
		const push = (value: CoreValueId) => {
			const recipe = integerRecipes[value]!;
			const offset = recipe > 0 ? 0 : -recipe - 3;
			const first = members.length;
			stack.push({
				recipe,
				next: recipe > 0 ? 0 : offset + 1,
				end: recipe > 0 ? 1 : offset + 1 + joinInputs[offset]!,
				first,
				low: first,
				seeded: false,
				unknown: false,
			});
			integerRecipes[value] = visitingBase - first;
			members.push(value);
			integerValues++;
		};
		push(value);
		while (stack.length > 0) {
			const current = stack[stack.length - 1]!;
			if (current.next < current.end) {
				const input = (
					current.recipe > 0 ? current.recipe - 1 : joinInputs[current.next]!
				) as CoreValueId;
				current.next++;
				const recipe = integerRecipes[input] ?? 0;
				if (recipe === INTEGER_PROOF_EXACT) current.seeded = true;
				else if (recipe === 0) current.unknown = true;
				else if (recipe <= visitingBase)
					current.low = Math.min(current.low, visitingBase - recipe);
				else push(input);
				continue;
			}
			stack.pop();
			const parent = stack.at(-1);
			if (current.low === current.first) {
				// Copies and joins preserve an integer around a cycle if every external input
				// is exact. A cycle with no external input cannot establish its own proof.
				const exact = current.seeded && !current.unknown;
				for (let index = current.first; index < members.length; index++)
					integerRecipes[members[index]!] = exact ? INTEGER_PROOF_EXACT : 0;
				members.length = current.first;
				if (parent !== undefined) {
					if (exact) parent.seeded = true;
					else parent.unknown = true;
				}
			} else if (parent !== undefined) {
				parent.low = Math.min(parent.low, current.low);
				parent.seeded ||= current.seeded;
				parent.unknown ||= current.unknown;
			}
		}
		return integerRecipes[value] === INTEGER_PROOF_EXACT;
	};
	return Object.freeze({
		statistics: Object.freeze({
			get integerQueries() {
				return integerQueries;
			},
			get integerValues() {
				return integerValues;
			},
			integerSnapshotBytes: integerRecipes.byteLength + joinInputs.byteLength,
		}),
		kindMask(value: CoreValueId) {
			return mask(value) || COMPILER_VALUE_KIND_TOP;
		},
		latticeMask: mask,
		scalarKind,
		exactScalar(value: CoreValueId) {
			const kind = scalarKind(value);
			if (kind !== "number") return kind;
			integerQueries++;
			const recipe = integerRecipes[value]!;
			if (recipe === INTEGER_PROOF_EXACT) return "int32";
			if (recipe === 0) return "number";
			const before = integerValues;
			const exact =
				runOwner === undefined
					? proveInteger(value)
					: runOwner(CORE_OPTIMIZATION_OWNER.localValueKinds, () => proveInteger(value));
			onIntegerWork?.(integerValues - before);
			return exact ? "int32" : "number";
		},
	});
}

function valueKindRevisits(transfers: KindTransferBuffer, valueCapacity: number) {
	if (transfers.inputs.length === 0) return undefined;
	const heads = new Int32Array(valueCapacity);
	for (let index = 0; index < transfers.outputs.length; index++)
		heads[transfers.outputs[index]!] = index + 1;
	let needsRevisits = false;
	for (let index = 0; index < transfers.outputs.length && !needsRevisits; index++) {
		const start = transfers.inputStarts[index]!;
		const end = start + transfers.inputCounts[index]!;
		for (let cursor = start; cursor < end; cursor++) {
			if (heads[transfers.inputs[cursor]!]! <= index) continue;
			needsRevisits = true;
			break;
		}
	}
	if (!needsRevisits) return undefined;
	// A row with a later or cyclic producer must wake when its inputs change.
	// Reuse the producer-order scratch for the heads of the reverse edges.
	heads.fill(-1);
	const consumers = new Uint32Array(transfers.inputs.length);
	const next = new Int32Array(transfers.inputs.length);
	for (let index = 0; index < transfers.outputs.length; index++) {
		const start = transfers.inputStarts[index]!;
		const end = start + transfers.inputCounts[index]!;
		for (let cursor = start; cursor < end; cursor++) {
			const input = transfers.inputs[cursor]!;
			consumers[cursor] = index;
			next[cursor] = heads[input]!;
			heads[input] = cursor;
		}
	}
	return { heads, consumers, next, queued: new Uint8Array(transfers.outputs.length) };
}

function solveCoreValueKinds(
	program: CoreProgram,
	fn: CoreFunctionStore,
	cfg: CoreControlFlow,
	inputs?: CoreValueKindInputs,
	demandedValues?: ReadonlyArray<CoreValueId>,
) {
	const masks = new Uint16Array(fn.valueCapacity);
	const fulfillmentKinds =
		inputs?.operationFulfillmentKind === undefined
			? undefined
			: new Uint16Array(fn.valueCapacity);
	let promiseContinuations:
		| Map<number, NonNullable<ReturnType<typeof corePromiseContinuation>>>
		| undefined;
	const integerRecipes = new Int32Array(
		demandedValues === undefined ? fn.valueCapacity : 0,
	);
	const numericIntegerSeeds: Array<CoreValueId> = [];
	const joinInputs: Array<number> = [];
	const integerJoin = (values: ReadonlyArray<CoreValueId>): number => {
		if (values.length === 0) return 0;
		if (values.length === 1) return values[0]! + 1;
		const recipe = -joinInputs.length - 3;
		joinInputs.push(values.length);
		for (const value of values) joinInputs.push(value);
		return recipe;
	};
	const transfers: KindTransferBuffer = {
		kinds: [],
		outputs: [],
		constants: [],
		inputStarts: [],
		inputCounts: [],
		inputs: [],
	};
	const formalParameters = new Int32Array(fn.valueCapacity);
	formalParameters.fill(-1);
	for (let index = 0; index < fn.parameterCount; index++) {
		formalParameters[fn.kernel.functionParameter(index)] = index;
	}
	const filteredIncoming = new Map<CoreBlockId, ReadonlyArray<CoreControlEdge>>();
	const addParameter = (block: CoreBlockId, index: number): void => {
		let incoming = filteredIncoming.get(block);
		if (incoming === undefined) {
			// A no-throw proof can retire a catch edge before its outgoing edges are removed.
			incoming = (cfg.predecessors[block] ?? []).filter(
				(edge) =>
					cfg.reachable.has(cfg.edges.from(edge)) &&
					(inputs?.controlEdges === undefined || inputs.controlEdges.has(edge)),
			);
			filteredIncoming.set(block, incoming);
		}
		const parameterStart = fn.kernel.blockParameterStart(block);
		const row = parameterStart + index;
		const parameter = fn.kernel.blockParameterValue(row);
		const representation = representationKind(fn, parameter);
		if (demandedValues === undefined && fn.valueRepresentation(parameter) === "i32")
			integerRecipes[parameter] = INTEGER_PROOF_EXACT;
		const formalIndex = formalParameters[parameter]!;
		const boundary =
			formalIndex >= 0 ||
			fn.kernel.blockParameterRole(row) === 1 ||
			incoming.length === 0;
		let incomingValues: Array<CoreValueId> | undefined;
		if (
			!boundary &&
			(representation === undefined ||
				(demandedValues === undefined && representation === COMPILER_VALUE_KIND_NUMBER))
		) {
			incomingValues = [];
			for (const edge of incoming) {
				const value = cfg.edges.argument(
					edge,
					cfg.edges.kind(edge) === "exceptional" ? index - 1 : index,
				);
				if (value !== undefined) incomingValues.push(value);
			}
			if (
				demandedValues === undefined &&
				representation === COMPILER_VALUE_KIND_NUMBER &&
				fn.valueRepresentation(parameter) !== "i32"
			)
				integerRecipes[parameter] = integerJoin(incomingValues);
		}
		if (representation !== undefined || boundary) {
			const kind =
				representation ??
				(formalIndex < 0
					? COMPILER_VALUE_KIND_TOP
					: (inputs?.parameterMasks?.[formalIndex] ?? COMPILER_VALUE_KIND_TOP));
			masks[parameter] = masks[parameter]! | kind;
			if (fulfillmentKinds !== undefined) {
				const fulfillment = inputs?.parameterFulfillmentKinds?.[formalIndex];
				fulfillmentKinds[parameter] =
					fulfillment !== undefined &&
					corePromiseValueIsPrivate(
						program,
						fn,
						parameter,
						inputs?.promiseArgumentIsPrivate,
					)
						? fulfillment
						: CORE_UNKNOWN_PROMISE;
			}
			return;
		}
		addKindTransfer(transfers, KIND_TRANSFER_JOIN, parameter, 0, incomingValues);
	};
	const addOutput = (
		instruction: CoreInstructionId,
		output: CoreValueId,
		instructionCode: CoreOpcodeId,
	): void => {
		const opcode = instructionCode | 0;
		if (fulfillmentKinds !== undefined && opcode !== Op.move) {
			const promise = coreIntrinsicPromiseStaticCall(fn, instruction);
			const continuation = corePromiseContinuation(program, fn, instruction);
			const returned = inputs!.operationFulfillmentKind!(instruction);
			const privateResult =
				(promise !== undefined ||
					continuation !== undefined ||
					(returned !== undefined && corePromiseIsProven(returned))) &&
				corePromiseValueIsPrivate(program, fn, output, inputs?.promiseArgumentIsPrivate);
			fulfillmentKinds[output] = privateResult
				? (returned ?? CORE_UNKNOWN_PROMISE)
				: CORE_UNKNOWN_PROMISE;
			if (privateResult && promise?.operation === "Promise.reject") {
				fulfillmentKinds[output] = 0;
				masks[output] = COMPILER_VALUE_KIND_OBJECT;
				return;
			}
			if (
				privateResult &&
				(promise?.operation === "Promise.all" ||
					promise?.operation === "Promise.allSettled" ||
					promise?.operation === "Promise.allSettledKeyed")
			) {
				masks[output] = COMPILER_VALUE_KIND_OBJECT;
				fulfillmentKinds[output] = COMPILER_VALUE_KIND_OBJECT;
				return;
			}
			if (
				privateResult &&
				(promise?.operation === "Promise.allKeyed" ||
					promise?.operation === "Promise.any" ||
					promise?.operation === "Promise.race" ||
					promise?.operation === "Promise.try")
			) {
				masks[output] = COMPILER_VALUE_KIND_OBJECT;
				if (
					promise.operation === "Promise.allKeyed" &&
					promise.firstArgument !== undefined &&
					knownKeyedInputHasNoThen(promise.firstArgument)
				) {
					fulfillmentKinds[output] = COMPILER_VALUE_KIND_OBJECT;
					return;
				}
				if (promise.operation === "Promise.any" || promise.operation === "Promise.race") {
					const array =
						promise.firstArgument === undefined
							? undefined
							: corePromiseArrayInputs(fn, promise.firstArgument);
					const elements =
						promise.fixedInputs ??
						(array?.call === instruction ? array.elements : undefined);
					if (elements !== undefined) {
						fulfillmentKinds[output] = array?.holes ? COMPILER_VALUE_KIND_UNDEFINED : 0;
						if (elements.length !== 0)
							addKindTransfer(
								transfers,
								KIND_TRANSFER_PROMISE_AGGREGATE,
								output,
								0,
								elements,
							);
						return;
					}
				}
				fulfillmentKinds[output] =
					promise.operation !== "Promise.try"
						? COMPILER_VALUE_KIND_TOP
						: promise.firstArgument === undefined
							? 0
							: (inputs?.promiseCallback?.(promise.firstArgument)?.resolvedKind ??
								CORE_UNKNOWN_PROMISE);
				return;
			}
			if (privateResult && continuation !== undefined) {
				const { receiver, first, second } = continuation;
				(promiseContinuations ??= new Map()).set(transfers.kinds.length, continuation);
				fulfillmentKinds[output] = 0;
				const operands = [receiver];
				if (first !== undefined) operands.push(first);
				if (second !== undefined) operands.push(second);
				addKindTransfer(
					transfers,
					KIND_TRANSFER_PROMISE_CONTINUATION,
					output,
					0,
					operands,
				);
				return;
			}
			if (privateResult && promise?.operation === "Promise.resolve") {
				masks[output] = COMPILER_VALUE_KIND_OBJECT;
				fulfillmentKinds[output] =
					promise.firstArgument === undefined ? COMPILER_VALUE_KIND_UNDEFINED : 0;
				if (promise.firstArgument !== undefined)
					addKindTransfer(transfers, KIND_TRANSFER_PROMISE_RESOLVE, output, 0, [
						promise.firstArgument,
					]);
				return;
			}
		}
		addOperationTransfer(
			program,
			transfers,
			masks,
			fn,
			instruction,
			output,
			instructionCode,
			inputs,
		);
		if (demandedValues !== undefined) return;
		const attributes = fn.instructionAttributes(instruction);
		const operator = attributes.operator;
		const preservedInput =
			opcode === Op.mathUnaryNumber || opcode === Op.callKnown
				? coreIntegerPreservedResultInput(fn, instruction)
				: undefined;
		if (
			fn.valueRepresentation(output) === "i32" ||
			compilerIntegerRangeIsInt32(coreInstructionResultIntegerRange(fn, instruction)) ||
			((opcode === Op.createNumber || opcode === Op.createF64) &&
				numberIsExactInt32(attributes.value)) ||
			inputs?.operationResultInt32?.(instruction) === true
		) {
			integerRecipes[output] = INTEGER_PROOF_EXACT;
		} else if (preservedInput !== undefined) {
			integerRecipes[output] = preservedInput + 1;
		} else if (opcode === Op.move && fn.valueRepresentation(output) === "f64") {
			integerRecipes[output] =
				fn.kernel.operandAt(fn.kernel.instructionOperandStart(instruction)) + 1;
		} else if (
			(opcode === Op.unary && operator === "~") ||
			(opcode === Op.binary &&
				typeof operator === "string" &&
				SIGNED_INT32_BINARY_OPERATORS.has(operator))
		) {
			numericIntegerSeeds.push(output);
		}
	};
	const computed =
		demandedValues === undefined ? undefined : new Uint8Array(fn.valueCapacity);
	if (computed !== undefined) {
		const pending = [...demandedValues!];
		for (let cursor = 0; cursor < pending.length; cursor++) {
			const value = pending[cursor]!;
			if (computed[value] !== 0) continue;
			computed[value] = 1;
			const inputStart = transfers.inputs.length;
			const owner = fn.kernel.valueDefinitionOwner(value);
			if (fn.kernel.valueDefinitionKind(value) === 0)
				addParameter(owner as CoreBlockId, fn.kernel.valueDefinitionIndex(value));
			else {
				const instruction = coreInstructionId(owner);
				addOutput(instruction, value, fn.instructionOpcode(instruction));
			}
			for (let index = inputStart; index < transfers.inputs.length; index++)
				pending.push(transfers.inputs[index]!);
		}
	} else
		for (let blockIndex = 0; blockIndex < fn.blockCapacity; blockIndex++) {
			const block = blockIndex as CoreBlockId;
			if (fn.kernel.blockLive(block) === 0) continue;
			for (let index = 0; index < fn.kernel.blockParameterCount(block); index++)
				addParameter(block, index);
			for (
				let instructionIndex = fn.kernel.blockFirstInstruction(block);
				instructionIndex >= 0;
				instructionIndex = fn.kernel.instructionNext(
					instructionIndex as CoreInstructionId,
				)
			) {
				const instruction = instructionIndex as CoreInstructionId;
				const opcode = fn.kernel.instructionOpcode(instruction) | 0;
				if (opcode < 0) continue;
				const resultStart = fn.kernel.instructionResultStart(instruction);
				const resultCount = fn.kernel.instructionResultCount(instruction);
				for (let index = 0; index < resultCount; index++) {
					const output = fn.kernel.resultAt(resultStart + index);
					addOutput(instruction, output, opcode as CoreOpcodeId);
				}
			}
		}
	const revisits = valueKindRevisits(transfers, fn.valueCapacity);
	const transferKinds = transfers.kinds;
	const transferOutputs = transfers.outputs;
	const transferConstants = transfers.constants;
	const transferInputStarts = transfers.inputStarts;
	const transferInputCounts = transfers.inputCounts;
	const transferInputs = transfers.inputs;
	let conditional: CoreConditionalValueKinds | undefined;

	const mask = (value: CoreValueId, point?: CoreControlPoint): number => {
		const kind = masks[value] ?? 0;
		if (point === undefined || kind === 0) return kind;
		const declared = declaredValueKind(fn, value);
		if ((declared & (declared - 1)) === 0) return kind;
		// Structural bounds stay fixed while the value lattice grows, including through recursive fields.
		return (
			kind &
			(conditional ??= analyzeCoreConditionalValueKinds(program, fn, cfg, (value) =>
				declaredValueKind(fn, value),
			)).kindMask(value, point)
		);
	};
	const deferred: Array<number> = [];
	const initialCount = transferOutputs.length;
	for (let cursor = 0; cursor < initialCount + deferred.length; cursor++) {
		const index = cursor < initialCount ? cursor : deferred[cursor - initialCount]!;
		if (cursor >= initialCount) revisits!.queued[index] = 0;
		const output = transferOutputs[index]!;
		const transfer = transferKinds[index]!;
		const start = transferInputStarts[index]!;
		const count = transferInputCounts[index]!;
		const previousFulfillment = fulfillmentKinds?.[output];
		if (fulfillmentKinds !== undefined && previousFulfillment !== CORE_UNKNOWN_PROMISE) {
			if (
				transfer === KIND_TRANSFER_JOIN ||
				(transfer === KIND_TRANSFER_COPY &&
					fn.instructionOpcode(
						coreInstructionId(fn.kernel.valueDefinitionOwner(output)),
					) === Op.move)
			) {
				for (let offset = 0; offset < count; offset++) {
					const input = transferInputs[start + offset]!;
					if ((masks[input]! & COMPILER_VALUE_KIND_OBJECT) !== 0)
						fulfillmentKinds[output] =
							fulfillmentKinds[output]! | fulfillmentKinds[input]!;
				}
			} else if (transfer === KIND_TRANSFER_PROMISE_RESOLVE) {
				const input = transferInputs[start]!;
				const source = fulfillmentKinds[input]!;
				fulfillmentKinds[output] =
					(masks[input]! & COMPILER_VALUE_KIND_OBJECT) !== 0 &&
					!corePromiseIsProven(source)
						? CORE_UNKNOWN_PROMISE
						: awaitMask(input);
			} else if (transfer === KIND_TRANSFER_PROMISE_AGGREGATE) {
				for (let offset = 0; offset < count; offset++) {
					const input = transferInputs[start + offset]!;
					fulfillmentKinds[output] =
						fulfillmentKinds[output]! |
						corePromiseAdoptedKinds(awaitMask(input), CORE_UNKNOWN_PROMISE);
				}
			}
		}
		const continuation = promiseContinuations?.get(index);
		const incoming =
			continuation !== undefined
				? continuationKind(continuation, output)
				: transfer === KIND_TRANSFER_PROMISE_RESOLVE ||
					  transfer === KIND_TRANSFER_PROMISE_AGGREGATE ||
					  masks[output] === COMPILER_VALUE_KIND_TOP
					? 0
					: transfer === KIND_TRANSFER_AWAIT
						? awaitMask(transferInputs[start]!)
						: transferredKind(
								transfer,
								transferConstants[index]!,
								transferInputs,
								start,
								count,
								mask,
								transfers.inputPoints,
							);
		const next = masks[output]! | incoming;
		if (next === masks[output] && previousFulfillment === fulfillmentKinds?.[output])
			continue;
		masks[output] = next;
		if (revisits === undefined) continue;
		for (let use = revisits.heads[output]!; use >= 0; use = revisits.next[use]!) {
			const consumer = revisits.consumers[use]!;
			// The rest of the original sweep is already pending in row order.
			if (consumer > cursor || revisits.queued[consumer] !== 0) continue;
			revisits.queued[consumer] = 1;
			deferred.push(consumer);
		}
	}
	for (const value of numericIntegerSeeds)
		if (masks[value] === COMPILER_VALUE_KIND_NUMBER)
			integerRecipes[value] = INTEGER_PROOF_EXACT;
	for (
		let index = 0;
		demandedValues === undefined && index < transferOutputs.length;
		index++
	) {
		const output = transferOutputs[index]!;
		const kind = transferKinds[index]!;
		if (
			masks[output] !== COMPILER_VALUE_KIND_NUMBER ||
			integerRecipes[output] !== 0 ||
			(kind !== KIND_TRANSFER_JOIN && kind !== KIND_TRANSFER_COPY)
		)
			continue;
		const definitionKind = fn.kernel.valueDefinitionKind(output);
		if (
			definitionKind !== 0 &&
			(definitionKind !== 1 ||
				fn.instructionOpcode(
					coreInstructionId(fn.kernel.valueDefinitionOwner(output)),
				) !== Op.move)
		)
			continue;
		const start = transferInputStarts[index]!,
			count = transferInputCounts[index]!;
		if (count === 1) integerRecipes[output] = transferInputs[start]! + 1;
		else if (count > 1) {
			integerRecipes[output] = -joinInputs.length - 3;
			joinInputs.push(count);
			for (let offset = 0; offset < count; offset++)
				joinInputs.push(transferInputs[start + offset]!);
		}
	}
	return {
		masks,
		fulfillmentKinds,
		integerRecipes,
		joinInputs: Uint32Array.from(joinInputs),
		computed,
	};

	function awaitMask(value: CoreValueId): number {
		const immediate = masks[value]!;
		const primitives = immediate & ~COMPILER_VALUE_KIND_OBJECT;
		return (immediate & COMPILER_VALUE_KIND_OBJECT) === 0
			? primitives
			: primitives |
					((fulfillmentKinds?.[value] ?? COMPILER_VALUE_KIND_TOP) &
						COMPILER_VALUE_KIND_TOP);
	}

	function knownKeyedInputHasNoThen(value: CoreValueId): boolean {
		if (
			fn.kernel.valueDefinitionKind(value) !== 1 ||
			fn.valueUseCount(value) !== 1 ||
			fn.kernel.valueHandlerUseCount(value) !== 0
		)
			return false;
		const producer = coreInstructionId(fn.kernel.valueDefinitionOwner(value));
		if (fn.instructionOpcode(producer) !== Op.createObjectShaped) return false;
		const keys = fn.instructionAttributes(producer).keyStringIndices;
		return (
			Array.isArray(keys) &&
			keys.every(
				(key) => typeof key === "number" && program.stringConstantText(key) !== "then",
			)
		);
	}

	function continuationKind(
		{
			method,
			receiver,
			first,
			second,
		}: NonNullable<ReturnType<typeof corePromiseContinuation>>,
		output: CoreValueId,
	): number {
		const immediate = masks[receiver]!;
		if (immediate === 0) return 0;
		const source = fulfillmentKinds![receiver]!;
		if (immediate !== COMPILER_VALUE_KIND_OBJECT || !corePromiseIsProven(source)) {
			fulfillmentKinds![output] = CORE_UNKNOWN_PROMISE;
			return COMPILER_VALUE_KIND_TOP;
		}
		const handler = (value: CoreValueId | undefined, passthrough: number): number => {
			if (value === undefined) return passthrough;
			const kind = masks[value]!;
			if (kind === 0) return 0;
			if ((kind & COMPILER_VALUE_KIND_OBJECT) === 0) return passthrough;
			const callback = inputs?.promiseCallback?.(value);
			if (callback === undefined) return COMPILER_VALUE_KIND_TOP;
			if (method === "finally")
				return callback.returnsQuiescentValue ? passthrough : COMPILER_VALUE_KIND_TOP;
			return callback.settledKind | (callback.maySkip ? passthrough : 0);
		};
		const passthrough = corePromiseAdoptedKinds(source, CORE_UNKNOWN_PROMISE);
		const result =
			method === "catch"
				? passthrough | handler(first, 0)
				: method === "finally"
					? handler(first, passthrough)
					: (source === 0 ? 0 : handler(first, passthrough)) | handler(second, 0);
		fulfillmentKinds![output] = fulfillmentKinds![output]! | result;
		return COMPILER_VALUE_KIND_OBJECT;
	}
}

export function analyzeCoreValueKinds(
	program: CoreProgram,
	fn: CoreFunctionStore,
	cfg: CoreControlFlow,
	inputs?: CoreValueKindInputs,
): CoreValueKindAnalysis {
	const { masks, integerRecipes, joinInputs } = solveCoreValueKinds(
		program,
		fn,
		cfg,
		inputs,
	);
	return valueKindSnapshot(
		masks,
		integerRecipes,
		joinInputs,
		inputs?.runOwner,
		inputs?.onIntegerWork,
	);
}

function integerWorkRecorder(
	recordResult: ((result: unknown) => void) | undefined,
): ((values: number) => void) | undefined {
	return recordResult === undefined
		? undefined
		: (values) => recordResult({ integerValues: values });
}

/**
 * Captured cells that hold only Numbers or only Strings once initialized, for reads
 * that cannot precede that.
 */
export interface CoreCapturedCellKinds {
	/** The proven kind of a `loadCaptured`, Number or String, or `undefined`. */
	loadKind(
		fn: CoreFunctionStore,
		load: CoreInstructionId,
	): CompilerValueKindMask | undefined;
	/** Whether a `loadCaptured` of a proven Number cell always reads an int32. */
	loadInt32(fn: CoreFunctionStore, load: CoreInstructionId): boolean;
}

/**
 * A captured cell: its owner and slot index packed into one number. Owners are
 * function indices, or negative program-wide ids of block scopes.
 */
type CapturedCell = number;

/**
 * Per kind, a store keeps its cell of that kind when every listed cell is of it;
 * `null` never does.
 */
interface CapturedKindStore {
	readonly cell: CapturedCell;
	readonly number: ReadonlyArray<CapturedCell> | null;
	readonly string: ReadonlyArray<CapturedCell> | null;
	readonly int32: CapturedInt32Requirements | null;
}

/** A stored int32 needs the Number proof of some cells and the int32 proof of others. */
interface CapturedInt32Requirements {
	readonly numbers: ReadonlyArray<CapturedCell>;
	readonly int32: ReadonlyArray<CapturedCell>;
}

/** One function's part of the proof. */
export type CoreCapturedKindContribution = CapturedKindContribution;

interface CapturedKindContribution {
	readonly dynamicScope: boolean;
	readonly aliased: ReadonlyArray<CapturedCell>;
	readonly stores: ReadonlyArray<CapturedKindStore>;
}

/** The cells each function reads only after their initialization, by function id. */
type InitializedCapturedReads = ReadonlyMap<number, ReadonlySet<CapturedCell>>;

interface ProvenCapturedCellKinds {
	readonly numbers: ReadonlySet<CapturedCell>;
	readonly strings: ReadonlySet<CapturedCell>;
	/** The Number cells that hold only int32 values. */
	readonly int32: ReadonlySet<CapturedCell>;
	readonly cells: CoreCapturedCellKinds;
}

/**
 * The proof of one program generation, brought up to date from the program-flow
 * log: only functions whose bodies changed since `revision` are rescanned.
 */
interface CapturedCellKindProof {
	readonly generation: number;
	readonly initializedReads: InitializedCapturedReads;
	revision: number;
	/** Function ids at or above this were created after the last scan. */
	functionCapacity: number;
	/** Non-empty contributions only, so a re-proof never visits the other functions. */
	readonly contributions: Map<CoreFunctionId, CapturedKindContribution>;
	/** Functions scanned under an open editor; their edits reach the log only at commit. */
	provisional: Set<CoreFunctionId>;
	proven: ProvenCapturedCellKinds;
}

const NO_CAPTURED_CELL_KINDS: CoreCapturedCellKinds = Object.freeze({
	loadKind: () => undefined,
	loadInt32: () => false,
});
const NO_PROVEN_CAPTURED_CELL_KINDS: ProvenCapturedCellKinds = Object.freeze({
	numbers: new Set<CapturedCell>(),
	strings: new Set<CapturedCell>(),
	int32: new Set<CapturedCell>(),
	cells: NO_CAPTURED_CELL_KINDS,
});
// Both limits lie far beyond any program the compiler can hold, and keep the packed cell exact.
const CAPTURED_CELL_INDEX_LIMIT = 2 ** 26;
const CAPTURED_CELL_OWNER_LIMIT = 2 ** 26;
const NUMBER_PRESERVING_UNARY_OPERATORS: ReadonlySet<string> = new Set([
	"increment",
	"decrement",
	"-",
	"~",
	"tonumeric",
]);
const NUMBER_PRESERVING_BINARY_OPERATORS: ReadonlySet<string> = new Set([
	"+",
	"-",
	"*",
	"/",
	"%",
	"**",
	"&",
	"|",
	"^",
	"<<",
	">>",
]);
const NO_CAPTURED_KIND_CONTRIBUTION: CapturedKindContribution = Object.freeze({
	dynamicScope: false,
	aliased: [],
	stores: [],
});
// The optimizer edits bodies thousands of times per program, and each edit invalidates
// the analysis, so the proof is kept per program and updated from the edited functions.
const capturedCellKindProofs = new WeakMap<CoreProgram, CapturedCellKindProof>();
const initializedCapturedReadsBySource = new WeakMap<
	ReadonlyArray<CoreInitializedCapturedRead>,
	InitializedCapturedReads
>();

function sameCells(
	left: ReadonlyArray<CapturedCell>,
	right: ReadonlyArray<CapturedCell>,
): boolean {
	return (
		left.length === right.length && left.every((value, index) => value === right[index])
	);
}

function sameRequirements(
	left: ReadonlyArray<CapturedCell> | null,
	right: ReadonlyArray<CapturedCell> | null,
): boolean {
	return left === null || right === null ? left === right : sameCells(left, right);
}

function sameInt32Requirements(
	left: CapturedInt32Requirements | null,
	right: CapturedInt32Requirements | null,
): boolean {
	return left === null || right === null
		? left === right
		: sameCells(left.numbers, right.numbers) && sameCells(left.int32, right.int32);
}

function sameCapturedKindContribution(
	left: CapturedKindContribution,
	right: CapturedKindContribution,
): boolean {
	return (
		left.dynamicScope === right.dynamicScope &&
		sameCells(left.aliased, right.aliased) &&
		left.stores.length === right.stores.length &&
		left.stores.every((store, index) => {
			const other = right.stores[index]!;
			return (
				store.cell === other.cell &&
				sameRequirements(store.number, other.number) &&
				sameRequirements(store.string, other.string) &&
				sameInt32Requirements(store.int32, other.int32)
			);
		})
	);
}

function packCapturedCell(owner: number, index: number): CapturedCell {
	if (
		!(Math.abs(owner) < CAPTURED_CELL_OWNER_LIMIT) ||
		!(index >= 0 && index < CAPTURED_CELL_INDEX_LIMIT)
	)
		throw new Error(`Captured cell ${owner}:${index} exceeds the packed cell range`);
	return owner * CAPTURED_CELL_INDEX_LIMIT + index;
}

function capturedCell(
	fn: CoreFunctionStore,
	instruction: CoreInstructionId,
): CapturedCell {
	const attributes = fn.instructionAttributes(instruction);
	return packCapturedCell(attributes.functionIndex as number, attributes.index as number);
}

function initializedCapturedReads(
	context: CoreCompilationContext,
): InitializedCapturedReads | undefined {
	const reads = context.data.initializedCapturedReads;
	if (reads === undefined || reads.length === 0) return undefined;
	let membership = initializedCapturedReadsBySource.get(reads);
	if (membership === undefined) {
		const cells = new Map<number, Set<CapturedCell>>();
		for (const read of reads) {
			let functionCells = cells.get(read.function);
			if (functionCells === undefined) {
				functionCells = new Set();
				cells.set(read.function, functionCells);
			}
			functionCells.add(packCapturedCell(read.owner, read.index));
		}
		membership = cells;
		initializedCapturedReadsBySource.set(reads, membership);
	}
	return membership;
}

function capturedLoadInitialized(
	fn: CoreFunctionStore,
	load: CoreInstructionId,
	initializedReads: InitializedCapturedReads,
): boolean {
	return initializedReads.get(fn.id)?.has(capturedCell(fn, load)) === true;
}

function isCapturedEmptyInitialization(
	fn: CoreFunctionStore,
	value: CoreValueId,
): boolean {
	if (fn.kernel.valueDefinitionKind(value) !== 1) return false;
	const definition = coreInstructionId(fn.kernel.valueDefinitionOwner(value));
	const opcode = fn.instructionOpcode(definition) | 0;
	if (opcode === Op.createEmpty) return true;
	return (
		opcode === Op.move &&
		isCapturedEmptyInitialization(
			fn,
			fn.kernel.operandAt(fn.kernel.instructionOperandStart(definition)),
		)
	);
}

/**
 * The cells a stored value's result of `kind` depends on, or `null` when no cell
 * proof can give it that kind. Reads that may precede initialization see the TDZ
 * marker or `undefined`, so only initialized reads can contribute a kind.
 */
function capturedKindRequirements(
	fn: CoreFunctionStore,
	value: CoreValueId,
	kind: CompilerValueKindMask,
	initializedReads: InitializedCapturedReads,
	memo: Map<CoreValueId, ReadonlyArray<CapturedCell> | null>,
): ReadonlyArray<CapturedCell> | null {
	const known = memo.get(value);
	if (known !== undefined) return known;
	// Instruction results form a DAG; parameters and block parameters stay unproven.
	let result: ReadonlyArray<CapturedCell> | null = null;
	if (fn.kernel.valueDefinitionKind(value) === 1) {
		const definition = coreInstructionId(fn.kernel.valueDefinitionOwner(value));
		const opcode = fn.instructionOpcode(definition) | 0;
		const operand = (index: number) =>
			capturedKindRequirements(
				fn,
				fn.kernel.operandAt(fn.kernel.instructionOperandStart(definition) + index),
				kind,
				initializedReads,
				memo,
			);
		const attributes = fn.instructionAttributes(definition);
		const operator = attributes.operator;
		if (staticOpcodeKind(opcode) === kind) result = [];
		else if (opcode === Op.move) result = operand(0);
		else if (opcode === Op.loadCaptured)
			result = capturedLoadInitialized(fn, definition, initializedReads)
				? [capturedCell(fn, definition)]
				: null;
		else if (
			opcode === Op.callKnown &&
			attributes.construct !== true &&
			typeof attributes.operation === "string" &&
			builtinNormalResultKinds(attributes.operation) === kind
		)
			result = [];
		else if (kind === COMPILER_VALUE_KIND_STRING)
			// ToPrimitive returns a String operand unchanged, so `+` then concatenates.
			result =
				opcode === Op.binary && operator === "+" ? (operand(0) ?? operand(1)) : null;
		else if (opcode === Op.loadPropertyStatic)
			result =
				attributes.exactArrayLength === true || attributes.primitiveStringLength === true
					? []
					: null;
		else if (opcode === Op.unary && typeof operator === "string")
			// ToNumber rejects a BigInt, so unary plus is a Number whenever it completes.
			result =
				operator === "+"
					? []
					: NUMBER_PRESERVING_UNARY_OPERATORS.has(operator)
						? operand(0)
						: null;
		else if (opcode === Op.binary && typeof operator === "string") {
			if (operator === ">>>") result = [];
			else if (operator === "+") {
				const left = operand(0);
				const right = left === null ? null : operand(1);
				result = left === null || right === null ? null : [...left, ...right];
			} else if (NUMBER_PRESERVING_BINARY_OPERATORS.has(operator))
				result = eitherCapturedRequirement(operand(0), operand(1));
		}
	}
	memo.set(value, result);
	return result;
}

/**
 * Every arithmetic and bitwise operator but `+` throws a TypeError when it mixes a
 * BigInt with a Number, so one Number operand proves a Number result.
 */
function eitherCapturedRequirement(
	left: ReadonlyArray<CapturedCell> | null,
	right: ReadonlyArray<CapturedCell> | null,
): ReadonlyArray<CapturedCell> | null {
	if (left === null) return right;
	return right === null || left.length <= right.length ? left : right;
}

/**
 * What a stored value's int32 Number depends on, or `null` when no cell proof can
 * give it one. A signed bitwise result is an int32 whenever it is a Number.
 */
function capturedInt32Requirements(
	fn: CoreFunctionStore,
	value: CoreValueId,
	initializedReads: InitializedCapturedReads,
	numberMemo: Map<CoreValueId, ReadonlyArray<CapturedCell> | null>,
	memo: Map<CoreValueId, CapturedInt32Requirements | null>,
): CapturedInt32Requirements | null {
	const known = memo.get(value);
	if (known !== undefined) return known;
	let result: CapturedInt32Requirements | null = null;
	if (fn.kernel.valueDefinitionKind(value) === 1) {
		const definition = coreInstructionId(fn.kernel.valueDefinitionOwner(value));
		const opcode = fn.instructionOpcode(definition) | 0;
		const operandValue = (index: number) =>
			fn.kernel.operandAt(fn.kernel.instructionOperandStart(definition) + index);
		const numbers = (index: number) =>
			capturedKindRequirements(
				fn,
				operandValue(index),
				COMPILER_VALUE_KIND_NUMBER,
				initializedReads,
				numberMemo,
			);
		const attributes = fn.instructionAttributes(definition);
		const operator = attributes.operator;
		const bitwise = (requirement: ReadonlyArray<CapturedCell> | null) =>
			requirement === null ? null : { numbers: requirement, int32: [] };
		if (opcode === Op.createNumber || opcode === Op.createF64)
			result = numberIsExactInt32(attributes.value) ? { numbers: [], int32: [] } : null;
		else if (opcode === Op.move)
			result = capturedInt32Requirements(
				fn,
				operandValue(0),
				initializedReads,
				numberMemo,
				memo,
			);
		else if (opcode === Op.loadCaptured)
			result = capturedLoadInitialized(fn, definition, initializedReads)
				? { numbers: [], int32: [capturedCell(fn, definition)] }
				: null;
		else if (opcode === Op.unary && operator === "~") result = bitwise(numbers(0));
		else if (
			opcode === Op.binary &&
			typeof operator === "string" &&
			SIGNED_INT32_BINARY_OPERATORS.has(operator)
		)
			result = bitwise(eitherCapturedRequirement(numbers(0), numbers(1)));
	}
	memo.set(value, result);
	return result;
}

function capturedKindContribution(
	fn: CoreFunctionStore,
	initializedReads: InitializedCapturedReads,
): CapturedKindContribution {
	let dynamicScope = false;
	const aliased: Array<CapturedCell> = [];
	for (const index of fn.metadata.mappedArgumentSlots)
		if (index >= 0) aliased.push(packCapturedCell(fn.id, index));
	const stores: Array<CapturedKindStore> = [];
	const numberMemo = new Map<CoreValueId, ReadonlyArray<CapturedCell> | null>();
	const stringMemo = new Map<CoreValueId, ReadonlyArray<CapturedCell> | null>();
	const int32Memo = new Map<CoreValueId, CapturedInt32Requirements | null>();
	const sites = fn.opcodeSites();
	for (const opcode of sites.opcodes)
		if (fn.registry.byId(opcode).opcode.startsWith("with")) dynamicScope = true;
	for (const instruction of sites.instructions([
		Op.createPrivateNames as CoreOpcodeId,
		Op.storeCaptured as CoreOpcodeId,
	])) {
		const opcode = fn.instructionCode(instruction) | 0;
		if (opcode === Op.createPrivateNames) {
			const attributes = fn.instructionAttributes(instruction);
			for (const index of attributes.capturedIndices as ReadonlyArray<number>)
				aliased.push(packCapturedCell(attributes.functionIndex as number, index));
		} else if (opcode === Op.storeCaptured) {
			const value = fn.kernel.operandAt(fn.kernel.instructionOperandStart(instruction));
			if (isCapturedEmptyInitialization(fn, value)) continue;
			stores.push({
				cell: capturedCell(fn, instruction),
				number: capturedKindRequirements(
					fn,
					value,
					COMPILER_VALUE_KIND_NUMBER,
					initializedReads,
					numberMemo,
				),
				string: capturedKindRequirements(
					fn,
					value,
					COMPILER_VALUE_KIND_STRING,
					initializedReads,
					stringMemo,
				),
				int32: capturedInt32Requirements(
					fn,
					value,
					initializedReads,
					numberMemo,
					int32Memo,
				),
			});
		}
	}
	return !dynamicScope && aliased.length === 0 && stores.length === 0
		? NO_CAPTURED_KIND_CONTRIBUTION
		: { dynamicScope, aliased, stores };
}

/**
 * Prove captured cells whose every store holds a Number, or every store a String,
 * and the Number cells whose every store holds an int32, assuming the same of the
 * cells those stores read and dropping cells until the assumption holds. A closed
 * source exposes every store as Core `storeCaptured`, apart from mapped arguments,
 * private-name slots and `with` scopes, which disqualify. Before its first store a
 * cell holds the TDZ marker or `undefined`; neither is a heap value, and initialized
 * reads never observe them.
 */
export function analyzeCoreCapturedCellKinds(
	program: CoreProgram,
	context: CoreCompilationContext,
): CoreCapturedCellKinds {
	if (context.facts.closure.sourceClosure.kind !== "known") return NO_CAPTURED_CELL_KINDS;
	const initializedReads = initializedCapturedReads(context);
	if (initializedReads === undefined) return NO_CAPTURED_CELL_KINDS;
	const local = program.primaryWorkingFunction;
	if (local !== undefined)
		return projectCapturedCellKinds(program, initializedReads, local);
	return sharedCapturedCellKindProof(program, initializedReads).proven.cells;
}

function sharedCapturedCellKindProof(
	program: CoreProgram,
	initializedReads: InitializedCapturedReads,
): CapturedCellKindProof {
	let proof = capturedCellKindProofs.get(program);
	if (
		proof?.generation === program.generation &&
		proof.initializedReads === initializedReads
	)
		refreshCapturedCellKindProof(program, proof);
	else {
		proof = scanCapturedCellKindProof(program, initializedReads);
		capturedCellKindProofs.set(program, proof);
	}
	if (debugEnabled) checkCapturedCellKindProof(program, proof);
	return proof;
}

function projectCapturedCellKinds(
	program: CoreProgram,
	initializedReads: InitializedCapturedReads,
	local: CoreFunctionStore,
): CoreCapturedCellKinds {
	const reads = program.primaryReads!;
	const scope = reads.scope();
	const localContribution = capturedKindContribution(local, initializedReads);
	const projected = (proof: CapturedCellKindProof): ProvenCapturedCellKinds =>
		projectCapturedKindProof(proof, local.id, localContribution, initializedReads);
	const snapshot = program._withPrimaryCommittedState(() =>
		projected(sharedCapturedCellKindProof(program, initializedReads)),
	);
	let validated: ProvenCapturedCellKinds | undefined;
	const current = () =>
		(validated ??= projected(sharedCapturedCellKindProof(program, initializedReads)));
	const answer = capturedCellKindAnswer;
	const initialized = (fn: CoreFunctionStore, load: CoreInstructionId) =>
		fn.instructionOpcode(load) === Op.loadCaptured &&
		capturedLoadInitialized(fn, load, initializedReads);
	return {
		loadKind(fn, load) {
			if (!initialized(fn, load)) return undefined;
			const cell = capturedCell(fn, load);
			const result = answer(snapshot, cell);
			reads.record(
				"captured-kind",
				`${scope}:kind:${cell}`,
				() => answer(current(), cell) === result,
				reads.journals
					? {
							type: "captured-kind",
							fn: local.id,
							contribution: localContribution,
							cell,
							query: "kind",
							answer: result ?? null,
						}
					: undefined,
			);
			return result;
		},
		loadInt32(fn, load) {
			if (!initialized(fn, load)) return false;
			const cell = capturedCell(fn, load);
			const result = snapshot.int32.has(cell);
			reads.record(
				"captured-kind",
				`${scope}:int32:${cell}`,
				() => current().int32.has(cell) === result,
				reads.journals
					? {
							type: "captured-kind",
							fn: local.id,
							contribution: localContribution,
							cell,
							query: "int32",
							answer: result,
						}
					: undefined,
			);
			return result;
		},
	};
}

/** The committed proof with `fn`'s part replaced by `contribution`. */
function projectCapturedKindProof(
	proof: CapturedCellKindProof,
	fn: CoreFunctionId,
	contribution: CapturedKindContribution,
	initializedReads: InitializedCapturedReads,
): ProvenCapturedCellKinds {
	const previous = proof.contributions.get(fn) ?? NO_CAPTURED_KIND_CONTRIBUTION;
	if (sameCapturedKindContribution(previous, contribution)) return proof.proven;
	const contributions = [];
	for (const [id, other] of proof.contributions) if (id !== fn) contributions.push(other);
	contributions.push(contribution);
	return proveCapturedCellKinds(contributions, initializedReads);
}

function capturedCellKindAnswer(
	proof: ProvenCapturedCellKinds,
	cell: CapturedCell,
): CompilerValueKindMask | undefined {
	return proof.numbers.has(cell)
		? COMPILER_VALUE_KIND_NUMBER
		: proof.strings.has(cell)
			? COMPILER_VALUE_KIND_STRING
			: undefined;
}

/** A captured-kind read as data: the function's contribution it projected and the answer. */
export interface CoreCapturedKindReadData {
	readonly fn: CoreFunctionId;
	readonly contribution: CoreCapturedKindContribution;
	readonly cell: number;
	readonly query: "kind" | "int32";
	readonly answer: number | boolean | null;
}

/**
 * Checks captured-kind reads recorded as data against the committed proof, as their
 * closures would. One checker serves one validation pass: it projects each contribution
 * once, like a closure set sharing its scope's projection.
 */
export function coreCapturedKindReadChecker(
	program: CoreProgram,
	context: CoreCompilationContext,
): (read: CoreCapturedKindReadData) => boolean {
	const projections = new Map<CoreCapturedKindContribution, ProvenCapturedCellKinds>();
	return (read) => {
		const initializedReads =
			context.facts.closure.sourceClosure.kind === "known"
				? initializedCapturedReads(context)
				: undefined;
		if (initializedReads === undefined) return false;
		let proven = projections.get(read.contribution);
		if (proven === undefined)
			projections.set(
				read.contribution,
				(proven = projectCapturedKindProof(
					sharedCapturedCellKindProof(program, initializedReads),
					read.fn,
					read.contribution,
					initializedReads,
				)),
			);
		return read.query === "kind"
			? (capturedCellKindAnswer(proven, read.cell) ?? null) === read.answer
			: proven.int32.has(read.cell) === read.answer;
	};
}

/** Proven captured-cell kinds as packed cells, as a reader's `loadKind` sees them. */
export interface CoreCapturedCellKindSnapshot {
	readonly numbers: ReadonlySet<number>;
	readonly strings: ReadonlySet<number>;
	readonly int32: ReadonlySet<number>;
}

/**
 * A captured-cell kind proof of its own that follows the program like the shared one.
 * The primary trace's stale-answer probe refreshes it at session boundaries, which leaves
 * the shared proof, and so every session's own rescans, as the compile left them.
 * Undefined when the context proves no captured-cell kinds.
 */
export function coreCapturedCellKindProbe(
	program: CoreProgram,
	context: CoreCompilationContext,
): (() => CoreCapturedCellKindSnapshot) | undefined {
	if (context.facts.closure.sourceClosure.kind !== "known") return undefined;
	const initializedReads = initializedCapturedReads(context);
	if (initializedReads === undefined) return undefined;
	let proof: CapturedCellKindProof | undefined;
	return () => {
		if (proof?.generation === program.generation)
			refreshCapturedCellKindProof(program, proof);
		else proof = scanCapturedCellKindProof(program, initializedReads);
		return proof.proven;
	};
}

/** The packed captured cells `fn` loads, named as `coreCapturedCellKindProbe` names them. */
export function coreLoadedCapturedCells(fn: CoreFunctionStore): Array<number> {
	return fn
		.opcodeSites()
		.instructions([Op.loadCaptured as CoreOpcodeId])
		.map((instruction) => capturedCell(fn, instruction));
}

function scanCapturedCellKindProof(
	program: CoreProgram,
	initializedReads: InitializedCapturedReads,
): CapturedCellKindProof {
	const contributions = new Map<CoreFunctionId, CapturedKindContribution>();
	const provisional = new Set<CoreFunctionId>();
	for (const functionId of program.functionIds()) {
		const fn = program.function(functionId);
		if (fn.hasActiveEditor) provisional.add(functionId);
		const contribution = capturedKindContribution(fn, initializedReads);
		if (contribution !== NO_CAPTURED_KIND_CONTRIBUTION)
			contributions.set(functionId, contribution);
	}
	return {
		generation: program.generation,
		initializedReads,
		revision: program.programFlowRevision,
		functionCapacity: program.functionCapacity,
		contributions,
		provisional,
		proven: proveCapturedCellKinds(contributions.values(), initializedReads),
	};
}

/**
 * Rescan the functions whose bodies changed since the proof's log revision, and
 * prove again only when one of their contributions changed. Metadata such as
 * mapped argument slots changes with the body domain, so the body log covers it.
 */
function refreshCapturedCellKindProof(
	program: CoreProgram,
	proof: CapturedCellKindProof,
): void {
	const dirty = proof.provisional;
	proof.provisional = new Set();
	const revision = program.programFlowRevision;
	for (let entry = proof.revision; entry < revision; entry++)
		if ((program.programFlowDomainMaskAt(entry) & CORE_PROGRAM_FLOW_BODY) !== 0)
			dirty.add(program.programFlowFunctionAt(entry));
	proof.revision = revision;
	for (const functionId of program.editingFunctions) dirty.add(functionId);
	for (let id = proof.functionCapacity; id < program.functionCapacity; id++)
		dirty.add(coreFunctionId(id));
	proof.functionCapacity = program.functionCapacity;
	let changed = false;
	for (const functionId of dirty) {
		const previous = proof.contributions.get(functionId) ?? NO_CAPTURED_KIND_CONTRIBUTION;
		let scanned = NO_CAPTURED_KIND_CONTRIBUTION;
		if (program.hasFunction(functionId)) {
			const fn = program.function(functionId);
			if (fn.hasActiveEditor) proof.provisional.add(functionId);
			scanned = capturedKindContribution(fn, proof.initializedReads);
		}
		if (sameCapturedKindContribution(previous, scanned)) continue;
		if (scanned === NO_CAPTURED_KIND_CONTRIBUTION) proof.contributions.delete(functionId);
		else proof.contributions.set(functionId, scanned);
		changed = true;
	}
	if (changed)
		proof.proven = proveCapturedCellKinds(
			proof.contributions.values(),
			proof.initializedReads,
		);
}

function sameCellSet(left: ReadonlySet<CapturedCell>, right: ReadonlySet<CapturedCell>) {
	return left.size === right.size && [...right].every((cell) => left.has(cell));
}

/**
 * Debug builds compare the incremental proof with one built from scratch, since
 * an edit the log missed would leave a stale kind proof and wrong unboxed code.
 */
function checkCapturedCellKindProof(
	program: CoreProgram,
	proof: CapturedCellKindProof,
): void {
	const fresh = scanCapturedCellKindProof(program, proof.initializedReads);
	for (const functionId of program.functionIds())
		if (
			!sameCapturedKindContribution(
				proof.contributions.get(functionId) ?? NO_CAPTURED_KIND_CONTRIBUTION,
				fresh.contributions.get(functionId) ?? NO_CAPTURED_KIND_CONTRIBUTION,
			)
		)
			throw new Error(
				`Captured-cell kind proof kept a stale scan of Core function ${functionId}`,
			);
	if (
		!sameCellSet(proof.proven.numbers, fresh.proven.numbers) ||
		!sameCellSet(proof.proven.strings, fresh.proven.strings) ||
		!sameCellSet(proof.proven.int32, fresh.proven.int32)
	)
		throw new Error("Captured-cell kind proof differs from a full recomputation");
}

function proveCapturedCellKind(
	contributions: ReadonlyArray<CapturedKindContribution>,
	excluded: (cell: CapturedCell) => boolean,
	requirements: (store: CapturedKindStore) => ReadonlyArray<CapturedCell> | null,
): Set<CapturedCell> {
	const stores = new Map<CapturedCell, Array<ReadonlyArray<CapturedCell>>>();
	const rejected = new Set<CapturedCell>();
	for (const scan of contributions)
		for (const store of scan.stores) {
			const requires = requirements(store);
			if (requires === null) rejected.add(store.cell);
			else {
				const cellStores = stores.get(store.cell) ?? [];
				cellStores.push(requires);
				stores.set(store.cell, cellStores);
			}
		}
	const proven = new Set<CapturedCell>();
	for (const cell of stores.keys())
		if (!rejected.has(cell) && !excluded(cell)) proven.add(cell);
	for (let changed = true; changed;) {
		changed = false;
		for (const cell of proven)
			if (
				stores
					.get(cell)!
					.some((requires) => requires.some((source) => !proven.has(source)))
			) {
				proven.delete(cell);
				changed = true;
			}
	}
	return proven;
}

function proveCapturedCellKinds(
	contributionValues: Iterable<CapturedKindContribution>,
	initializedReads: InitializedCapturedReads,
): ProvenCapturedCellKinds {
	const contributions = [...contributionValues];
	const aliased = new Set<CapturedCell>();
	for (const scan of contributions) {
		if (scan.dynamicScope) return NO_PROVEN_CAPTURED_CELL_KINDS;
		for (const cell of scan.aliased) aliased.add(cell);
	}
	const isAliased = (cell: CapturedCell) => aliased.has(cell);
	const numbers = proveCapturedCellKind(
		contributions,
		isAliased,
		(store) => store.number,
	);
	const strings = proveCapturedCellKind(
		contributions,
		isAliased,
		(store) => store.string,
	);
	if (numbers.size === 0 && strings.size === 0) return NO_PROVEN_CAPTURED_CELL_KINDS;
	const int32 = proveCapturedCellKind(
		contributions,
		(cell) => !numbers.has(cell),
		({ int32 }) =>
			int32 === null || !int32.numbers.every((cell) => numbers.has(cell))
				? null
				: int32.int32,
	);
	return Object.freeze({
		numbers,
		strings,
		int32,
		cells: Object.freeze({
			loadKind(fn: CoreFunctionStore, load: CoreInstructionId) {
				if (
					fn.instructionOpcode(load) !== Op.loadCaptured ||
					!capturedLoadInitialized(fn, load, initializedReads)
				)
					return undefined;
				const cell = capturedCell(fn, load);
				// A cell in both sets only copies other such cells, so no store ever runs.
				return numbers.has(cell)
					? COMPILER_VALUE_KIND_NUMBER
					: strings.has(cell)
						? COMPILER_VALUE_KIND_STRING
						: undefined;
			},
			loadInt32(fn: CoreFunctionStore, load: CoreInstructionId) {
				return (
					fn.instructionOpcode(load) === Op.loadCaptured &&
					capturedLoadInitialized(fn, load, initializedReads) &&
					int32.has(capturedCell(fn, load))
				);
			},
		}),
	});
}

export const CORE_CAPTURED_CELL_KIND_ANALYSIS: CoreAnalysisDefinition<CoreCapturedCellKinds> =
	{
		key: "captured-cell-kinds",
		scope: "program",
		programDependencies: ["functions"],
		programFunctionDependencies: ["body"],
		contextIdentity: (context) => context,
		compute({ program, context }) {
			return analyzeCoreCapturedCellKinds(program, context);
		},
	};

export const CORE_LOCAL_VALUE_KIND_ANALYSIS: CoreAnalysisDefinition<CoreValueKindAnalysis> =
	{
		key: "local-value-kinds",
		scope: "function",
		owner: CORE_OPTIMIZATION_OWNER.localValueKinds,
		programDependencies: ["functions"],
		programFunctionDependencies: ["body"],
		functionDependencies: [
			"body",
			"cfg",
			"exceptionFlow",
			"memoryEffects",
			"normalResults",
			"representations",
		],
		contextIdentity: (context) => context,
		compute({ program, context, request, get, runOwner, recordResult }) {
			if (request.scope !== "function") throw new Error("Expected function analysis");
			return analyzeCoreLocalValueKinds(
				program,
				program.function(request.function),
				get(CORE_CONTROL_FLOW_BUNDLE_ANALYSIS, request).exceptional(),
				context,
				() => get(CORE_CAPTURED_CELL_KIND_ANALYSIS, { scope: "program" }),
				{ runOwner, onIntegerWork: integerWorkRecorder(recordResult) },
			);
		},
	};

/**
 * The value kinds of `fn` under the facts its compilation context proves about module
 * bindings, captured cells and private fields. Specialization discovery outside the
 * analysis manager, such as plan verification, takes the same facts, since a candidate
 * whose shape depends on a kind must come out the same in planning and verification.
 */
export function analyzeCoreLocalValueKinds(
	program: CoreProgram,
	fn: CoreFunctionStore,
	cfg: CoreControlFlow,
	context: CoreCompilationContext,
	capturedCellKinds: () => CoreCapturedCellKinds,
	reporting?: Pick<CoreValueKindInputs, "runOwner" | "onIntegerWork">,
): CoreValueKindAnalysis {
	let numericArrayLoad: ((load: CoreInstructionId) => boolean) | undefined;
	const fields = corePrivateFieldFacts(program);
	const elementLoadMask =
		fields === undefined
			? undefined
			: (instruction: CoreInstructionId) => fields.elementMask(fn, instruction);
	// Memory planning records the receiver's exact TypedArray kind on the load itself.
	const typedElementLoadMask = (instruction: CoreInstructionId) =>
		fn.instructionOpcode(instruction) === Op.loadProperty &&
		coreNumericTypedArrayKind(
			fn.instructionAttributes(instruction)[CORE_EXACT_TYPED_ARRAY_KIND_ATTRIBUTE],
		) !== undefined
			? COMPILER_VALUE_KIND_NUMBER | COMPILER_VALUE_KIND_UNDEFINED
			: undefined;
	let capturedCells: CoreCapturedCellKinds | undefined;
	const operationResultInt32 = (instruction: CoreInstructionId) =>
		fn.instructionOpcode(instruction) === Op.loadCaptured &&
		(capturedCells ??= capturedCellKinds()).loadInt32(fn, instruction);
	const operationResultMask = (instruction: CoreInstructionId) => {
		const opcode = fn.instructionOpcode(instruction) | 0;
		if (opcode === Op.loadPrivate) return fields?.readMask(fn, instruction);
		if (opcode === Op.loadCaptured)
			return (capturedCells ??= capturedCellKinds()).loadKind(fn, instruction);
		if (opcode !== Op.loadProperty) return undefined;
		return (numericArrayLoad ??= privateNumericArrayLoadQuery(program, fn, cfg, context))(
			instruction,
		)
			? COMPILER_VALUE_KIND_NUMBER | COMPILER_VALUE_KIND_UNDEFINED
			: undefined;
	};
	const evaluatorGlobals = coreEvaluatorGlobalWrites(program, context, fn);
	const operationResultAlternatives = (
		instruction: CoreInstructionId,
	): CoreValueAlternatives | undefined => {
		if (fn.instructionOpcode(instruction) !== Op.loadGlobal) return undefined;
		const index = fn.instructionAttributes(instruction).index;
		if (typeof index !== "number") return undefined;
		const cell = evaluatorGlobals.get(index);
		return cell !== undefined &&
			coreModuleGlobalLoadInitialized(fn, cfg, cell, instruction)
			? { values: cell.stores, hasNormalResult: true }
			: undefined;
	};
	if (context.data.singleAssignmentGlobalSlots.length === 0) {
		return analyzeCoreValueKinds(program, fn, cfg, {
			operationResultMask,
			operationResultInt32,
			operationResultAlternatives,
			elementLoadMask,
			typedElementLoadMask,
			...reporting,
		});
	}
	const closedGlobals = coreClosedGlobalSlotMembership(context);
	const stores = new Map<
		number,
		{
			readonly instruction: CoreInstructionId;
			readonly value: CoreValueId;
		} | null
	>();
	const emptyInitialization = (value: CoreValueId): boolean => {
		if (fn.kernel.valueDefinitionKind(value) !== 1) return false;
		const definition = coreInstructionId(fn.kernel.valueDefinitionOwner(value));
		const opcode = fn.instructionOpcode(definition) | 0;
		if (opcode === Op.createEmpty) return true;
		const source =
			fn.kernel.instructionOperandCount(definition) === 0
				? undefined
				: fn.kernel.operandAt(fn.kernel.instructionOperandStart(definition));
		return opcode === Op.move && source !== undefined && emptyInitialization(source);
	};
	let storesIndexed = false;
	const indexStores = () => {
		if (storesIndexed) return;
		const storeGlobalOpcode = fn.registry.get("storeGlobal")?.id;
		for (
			let instructionIndex = 0;
			storeGlobalOpcode !== undefined && instructionIndex < fn.instructionCapacity;
			instructionIndex++
		) {
			const instruction = instructionIndex as CoreInstructionId;
			if (
				fn.kernel.instructionLive(instruction) === 0 ||
				fn.kernel.instructionOpcode(instruction) !== storeGlobalOpcode
			)
				continue;
			const index = fn.instructionAttributes(instruction).index;
			const value =
				fn.kernel.instructionOperandCount(instruction) === 0
					? undefined
					: fn.kernel.operandAt(fn.kernel.instructionOperandStart(instruction));
			if (
				typeof index !== "number" ||
				value === undefined ||
				!closedGlobals.has(index) ||
				emptyInitialization(value)
			)
				continue;
			stores.set(index, stores.has(index) ? null : { instruction, value });
		}
		storesIndexed = true;
	};
	let instructionOrder: Int32Array | undefined;
	const getInstructionOrder = (): Int32Array => {
		if (instructionOrder !== undefined) return instructionOrder;
		const positions = new Int32Array(fn.instructionCapacity);
		positions.fill(-1);
		for (let blockIndex = 0; blockIndex < fn.blockCapacity; blockIndex++) {
			const block = blockIndex as CoreBlockId;
			if (fn.kernel.blockLive(block) === 0) continue;
			let order = 0;
			for (
				let instructionIndex = fn.kernel.blockFirstInstruction(block);
				instructionIndex >= 0;
				instructionIndex = fn.kernel.instructionNext(
					instructionIndex as CoreInstructionId,
				)
			) {
				positions[instructionIndex] = order++;
			}
		}
		return (instructionOrder = positions);
	};
	const operationResultValue = (
		instruction: CoreInstructionId,
	): CoreValueId | undefined => {
		if (fn.instructionOpcode(instruction) !== Op.loadGlobal) return undefined;
		const index = fn.instructionAttributes(instruction).index;
		if (typeof index !== "number" || !closedGlobals.has(index)) return undefined;
		indexStores();
		const store = stores.get(index);
		if (store === undefined || store === null) return undefined;
		const storeBlock = fn.instructionBlock(store.instruction);
		const loadBlock = fn.instructionBlock(instruction);
		const dominates =
			storeBlock === loadBlock
				? getInstructionOrder()[store.instruction]! < getInstructionOrder()[instruction]!
				: cfg.instructionDominatesBlock(storeBlock, loadBlock);
		return dominates ? store.value : undefined;
	};
	return analyzeCoreValueKinds(program, fn, cfg, {
		operationResultMask,
		operationResultInt32,
		operationResultAlternatives,
		elementLoadMask,
		typedElementLoadMask,
		operationResultValue,
		...reporting,
	});
}

export interface CoreProgramFunctionValueKinds extends Pick<
	CoreValueKindAnalysis,
	"kindMask"
> {
	heapBrand(value: CoreValueId): CoreHeapBrandState;
	fulfillmentKind(value: CoreValueId): number;
	latticeMask(
		this: void,
		value: CoreValueId,
		point?: CoreControlPoint,
	): CompilerValueKindMask;
}
export type CoreProgramValueKinds =
	CoreProgramFlowValueKinds<CoreProgramFunctionValueKinds>;
export type CoreProgramValueKindState = CoreProgramFlowValueKindState<
	CoreProgramFunctionValueKinds,
	CoreCallGraphIndex
>;

export const CORE_VALUE_KIND_OBSERVATION_OPCODE_NAMES = [
	"unary",
	"binary",
	"typeofCompare",
	"callKnown",
] as const;

type CoreValueKindObservationOpcode =
	(typeof CORE_VALUE_KIND_OBSERVATION_OPCODE_NAMES)[number];
const observationOpcodesByRegistry = new WeakMap<
	CoreOpcodeRegistry,
	ReadonlyArray<CoreValueKindObservationOpcode | undefined>
>();

export function coreValueKindObservationOpcodes(
	registry: CoreOpcodeRegistry,
): ReadonlyArray<CoreValueKindObservationOpcode | undefined> {
	const prior = observationOpcodesByRegistry.get(registry);
	if (prior !== undefined) return prior;
	const names: Array<CoreValueKindObservationOpcode | undefined> = [];
	let complete = true;
	for (const name of CORE_VALUE_KIND_OBSERVATION_OPCODE_NAMES) {
		const opcode = registry.get(name)?.id;
		if (opcode === undefined) complete = false;
		else names[opcode] = name;
	}
	// A partial registry can still register a missing opcode. Assigned IDs are permanent.
	if (complete) observationOpcodesByRegistry.set(registry, names);
	return names;
}

export const CORE_PROGRAM_FLOW_VALUE_KIND_SEMANTICS: CoreProgramFlowValueKindSemantics<CoreProgramFunctionValueKinds> =
	Object.freeze({
		observationValues(program: CoreProgram, fn: CoreFunctionStore) {
			const values = new Set<CoreValueId>(coreRecordReturnKindInputs(fn));
			const observationOpcodes = coreValueKindObservationOpcodes(fn.registry);
			const awaitOpcode = fn.registry.get("awaitFulfilled")?.id;
			for (const instruction of fn.instructionIds()) {
				if (fn.kernel.instructionOpcode(instruction) === awaitOpcode) {
					values.add(fn.kernel.resultAt(fn.kernel.instructionResultStart(instruction)));
					continue;
				}
				const opcode = observationOpcodes[fn.kernel.instructionOpcode(instruction)];
				if (opcode === undefined) continue;
				if (opcode === "callKnown") {
					const key = coreWeakCollectionKey(fn, instruction)?.input;
					if (key !== undefined) values.add(key);
				}
				const request = (value: CoreValueId) => {
					values.add(value);
					return COMPILER_VALUE_KIND_TOP;
				};
				coreValueKindObservation(program, fn, instruction, request);
				coreTypeofObservation(fn, instruction, request);
			}
			return [...values];
		},
		analyze(
			program: CoreProgram,
			fn: CoreFunctionStore,
			cfg: CoreControlFlow,
			inputs: CoreProgramFlowValueKindInputs,
		) {
			const fields = corePrivateFieldFacts(program);
			const { masks, computed, fulfillmentKinds } = solveCoreValueKinds(
				program,
				fn,
				cfg,
				fields === undefined
					? { ...inputs, recomputeAwaitKinds: true }
					: {
							...inputs,
							recomputeAwaitKinds: true,
							operationResultMask: (instruction, result) =>
								inputs.operationResultMask?.(instruction, result) ??
								fields.readMask(fn, instruction),
							elementLoadMask: (instruction) =>
								inputs.elementLoadMask?.(instruction) ??
								fields.elementMask(fn, instruction),
						},
				inputs.demandedValues,
			);
			const mask = (value: CoreValueId): number => {
				if (computed![value] !== 1)
					throw new Error(`Unrequested program value kind ${value}`);
				return masks[value]!;
			};
			let conditional: CoreConditionalValueKinds | undefined;
			let classes: CoreValueClassAnalysis | undefined;
			return Object.freeze({
				heapBrand(value: CoreValueId): CoreHeapBrandState {
					if (fn.kernel.valueDefinitionKind(value) === 1) {
						const instruction = coreInstructionId(fn.kernel.valueDefinitionOwner(value));
						const opcode = fn.instructionOpcodeName(instruction);
						if (opcode.startsWith("create") && opcode !== "createArray") return undefined;
					}
					return (classes ??= analyzeCoreValueClasses(
						program,
						fn.id,
						inputs.context,
						undefined,
						undefined,
						undefined,
						{
							controlFlow: cfg,
							operationResultBrand: inputs.operationResultHeapBrand,
							operationResultAlternatives: inputs.operationResultAlternatives,
						},
					)).heapBrandState(value);
				},
				kindMask: (value: CoreValueId) => mask(value) || COMPILER_VALUE_KIND_TOP,
				fulfillmentKind(value: CoreValueId) {
					return (mask(value) & COMPILER_VALUE_KIND_OBJECT) === 0
						? 0
						: (fulfillmentKinds?.[value] ?? CORE_UNKNOWN_PROMISE);
				},
				latticeMask(value: CoreValueId, point?: CoreControlPoint) {
					const kind = mask(value);
					// An unsolved value cannot acquire a normal result from a branch restriction.
					if (point === undefined || (kind & (kind - 1)) === 0) return kind;
					return (conditional ??= analyzeCoreConditionalValueKinds(
						program,
						fn,
						cfg,
						(value) => (computed![value] === 1 ? masks[value]! : COMPILER_VALUE_KIND_TOP),
					)).kindMask(value, point);
				},
			});
		},
		latticeMask(analysis: CoreProgramFunctionValueKinds, value: CoreValueId) {
			return analysis.latticeMask(value);
		},
		fulfillmentKind(analysis: CoreProgramFunctionValueKinds, value: CoreValueId) {
			return analysis.fulfillmentKind(value);
		},
		adoptedKind(analysis: CoreProgramFunctionValueKinds, value: CoreValueId) {
			return corePromiseAdoptedKinds(
				analysis.latticeMask(value),
				analysis.fulfillmentKind(value),
			);
		},
		heapBrand(analysis: CoreProgramFunctionValueKinds, value: CoreValueId) {
			return analysis.heapBrand(value);
		},
		recordReads(fn: CoreFunctionStore, control: () => CoreControlFlow) {
			return coreRecordFieldReads(fn, control);
		},
		returnRecord(
			_program: CoreProgram,
			fn: CoreFunctionStore,
			control: CoreControlFlow,
			analysis: CoreProgramFunctionValueKinds,
			call: (instruction: CoreInstructionId) => CoreRecordValueKind,
		) {
			return coreReturnedRecordKinds(
				fn,
				control,
				{
					mask: (value, consumer, edge) =>
						analysis.latticeMask(
							value,
							edge ??
								(consumer === undefined ? undefined : fn.instructionBlock(consumer)),
						),
					heapBrand: (value) => analysis.heapBrand(value),
				},
				call,
			);
		},
		returnDependencies(fn: CoreFunctionStore) {
			const fields = coreRecordReturnKindInputs(fn);
			const binary = fn.registry.get("binary")?.id;
			if (fields.length === 0 || binary === undefined) return fields;
			// Field kinds are read at their consumers, where an equality branch bounds the
			// compared values by each other's kinds.
			const values = [...fields];
			for (const instruction of fn.opcodeSites().instructions([binary])) {
				const operator = fn.instructionAttributes(instruction).operator;
				if (
					operator !== "===" &&
					operator !== "!==" &&
					operator !== "==" &&
					operator !== "!="
				)
					continue;
				const start = fn.kernel.instructionOperandStart(instruction);
				values.push(fn.kernel.operandAt(start), fn.kernel.operandAt(start + 1));
			}
			return values;
		},
		promiseArrayDependencies(fn: CoreFunctionStore, instruction: CoreInstructionId) {
			const promise = coreIntrinsicPromiseStaticCall(fn, instruction);
			if (
				(promise?.operation !== "Promise.any" && promise?.operation !== "Promise.race") ||
				promise.firstArgument === undefined
			)
				return undefined;
			const array = corePromiseArrayInputs(fn, promise.firstArgument);
			return array?.call === instruction ? array.elements : undefined;
		},
		top: COMPILER_VALUE_KIND_TOP,
		object: COMPILER_VALUE_KIND_OBJECT,
		undefined: COMPILER_VALUE_KIND_UNDEFINED,
	});

// Undefined requests propagation; a fixed TOP means propagation cannot refine the value.
export function coreValueKindDemand(
	program: CoreProgram,
	fn: CoreFunctionStore,
	control: () => CoreControlFlow,
	targets: CoreCallGraphIndex,
	externallyReachable: boolean,
	context?: CoreCompilationContext,
): (value: CoreValueId) => CompilerValueKindMask | undefined {
	const hostSlots = context === undefined ? undefined : coreHostResultSlots(context);
	const fixed = new Map<CoreValueId, CompilerValueKindMask | undefined>();
	const visiting = new Set<CoreValueId>();
	const masks = new Uint16Array(fn.valueCapacity);
	const transfers: KindTransferBuffer = {
		kinds: [],
		outputs: [],
		constants: [],
		inputStarts: [],
		inputCounts: [],
		inputs: [],
	};
	let recordReads: ReturnType<typeof coreRecordFieldReads> | undefined;
	const platformResult =
		context === undefined
			? undefined
			: (instruction: CoreInstructionId) =>
					corePlatformSourceResult(program, fn, instruction, targets, context);
	const parameters = new Set<CoreValueId>();
	for (let index = 0; index < fn.parameterCount; index++)
		parameters.add(fn.kernel.functionParameter(index));
	const stack: Array<{ value: CoreValueId; transfer: number; next: number }> = [];
	const push = (value: CoreValueId): void => {
		const representation = representationKind(fn, value);
		if (representation !== undefined) {
			fixed.set(value, representation);
			return;
		}
		const transfer = transfers.outputs.length;
		const definitionKind = fn.kernel.valueDefinitionKind(value);
		if (definitionKind === 0) {
			if (parameters.has(value)) {
				fixed.set(value, externallyReachable ? COMPILER_VALUE_KIND_TOP : undefined);
				return;
			}
			const block = fn.kernel.valueDefinitionOwner(value) as CoreBlockId;
			const index = fn.kernel.valueDefinitionIndex(value);
			const row = fn.kernel.blockParameterStart(block) + index;
			if (fn.kernel.blockParameterRole(row) === 1) {
				fixed.set(value, COMPILER_VALUE_KIND_TOP);
				return;
			}
			const cfg = control();
			const incoming = (cfg.predecessors[block] ?? []).filter((edge) =>
				cfg.reachable.has(cfg.edges.from(edge)),
			);
			if (incoming.length === 0) {
				fixed.set(value, COMPILER_VALUE_KIND_TOP);
				return;
			}
			const values: Array<CoreValueId> = [];
			for (const edge of incoming) {
				const input = cfg.edges.argument(
					edge,
					cfg.edges.kind(edge) === "exceptional" ? index - 1 : index,
				);
				if (input !== undefined) values.push(input);
			}
			addKindTransfer(transfers, KIND_TRANSFER_JOIN, value, 0, values);
		} else if (definitionKind === 1) {
			const instruction = coreInstructionId(fn.kernel.valueDefinitionOwner(value));
			const opcode = fn.instructionOpcode(instruction) | 0;
			if (
				opcode === Op.awaitFulfilled ||
				coreHostObjectResult(
					program,
					fn,
					instruction,
					hostSlots,
					undefined,
					platformResult,
				) !== undefined ||
				(context?.facts.world.primordialPolicy === "locked" &&
					coreHostCallbackMemberCandidate(program, fn, instruction)) ||
				(hostSlots !== undefined &&
					coreHostResult(program, fn, instruction, hostSlots, true, true) !==
						undefined) ||
				platformResult?.(instruction) !== undefined
			) {
				fixed.set(value, undefined);
				return;
			}
			let demand = false;
			addOperationTransfer(
				program,
				transfers,
				masks,
				fn,
				instruction,
				value,
				opcode as CoreOpcodeId,
				{
					operationResultMask(instruction) {
						const callKind = publishedResultKind(
							fn,
							instruction,
							fn.instructionOpcode(instruction),
						);
						if (callKind !== undefined) return callKind;
						if (fn.instructionOpcode(instruction) === Op.loadThis) {
							demand = !externallyReachable;
							return COMPILER_VALUE_KIND_TOP;
						}
						const read =
							fn.instructionOpcode(instruction) === Op.loadPropertyStatic ||
							fn.instructionOpcode(instruction) === Op.loadProperty
								? (recordReads ??= coreRecordFieldReads(fn, control)).get(instruction)
								: undefined;
						if (read !== undefined) {
							demand = read.producers.every((producer) => {
								const site = targets.site(fn.id, producer);
								return (
									site !== undefined &&
									!site.targets.opaque &&
									(site.targets.anyScript
										? targets.sourceClosed
										: site.targets.functions.length > 0)
								);
							});
							return COMPILER_VALUE_KIND_TOP;
						}
						const site = targets.site(fn.id, instruction);
						if (site === undefined) return undefined;
						demand =
							!site.targets.opaque &&
							(site.targets.anyScript
								? targets.sourceClosed
								: site.targets.functions.length > 0);
						return COMPILER_VALUE_KIND_TOP;
					},
				},
			);
			if (demand || transfer === transfers.outputs.length) {
				fixed.set(value, demand ? undefined : masks[value]!);
				return;
			}
		} else {
			fixed.set(value, undefined);
			return;
		}
		visiting.add(value);
		stack.push({ value, transfer, next: 0 });
	};
	return (value) => {
		if (!fixed.has(value)) push(value);
		while (stack.length > 0) {
			const frame = stack[stack.length - 1]!;
			const start = transfers.inputStarts[frame.transfer]!;
			const count = transfers.inputCounts[frame.transfer]!;
			if (!fixed.has(frame.value) && frame.next < count) {
				const input = transfers.inputs[start + frame.next]!;
				if (!fixed.has(input)) {
					if (visiting.has(input)) fixed.set(input, undefined);
					else push(input);
					continue;
				}
				if (fixed.get(input) === undefined) fixed.set(frame.value, undefined);
				else frame.next++;
				continue;
			}
			if (!fixed.has(frame.value))
				fixed.set(
					frame.value,
					transferredKind(
						transfers.kinds[frame.transfer]!,
						transfers.constants[frame.transfer]!,
						transfers.inputs,
						start,
						count,
						(input) => fixed.get(input)!,
					),
				);
			visiting.delete(frame.value);
			stack.pop();
		}
		const result = fixed.get(value);
		return result === undefined ? undefined : result || COMPILER_VALUE_KIND_TOP;
	};
}

function coreTypeofComparison(
	mask: CompilerValueKindMask,
	expected: string,
): boolean | undefined {
	switch (expected) {
		case "undefined":
		case "object":
		case "boolean":
		case "number":
		case "string":
		case "symbol":
		case "bigint":
		case "function":
			return compilerTypeofComparison(mask, expected);
		default:
			return false;
	}
}

function coreStringConstant(
	program: CoreProgram,
	fn: CoreFunctionStore,
	value: CoreValueId,
): string | undefined {
	if (fn.kernel.valueDefinitionKind(value) !== 1) return undefined;
	const definition = coreInstructionId(fn.kernel.valueDefinitionOwner(value));
	if (fn.instructionCode(definition) !== Op.createString) return undefined;
	const stringIndex = fn.instructionAttributes(definition).stringIndex;
	if (typeof stringIndex !== "number") return undefined;
	const units = program.stringConstants[stringIndex];
	return units === undefined ? undefined : program.stringConstantText(stringIndex);
}

function observedTypeofComparison(
	input: CoreValueId,
	expected: string,
	kindMask: (value: CoreValueId) => CompilerValueKindMask,
	callability?: (value: CoreValueId) => boolean | undefined,
): boolean | undefined {
	const callable = callability?.(input);
	if (callable === true) return expected === "function";
	if (callable === false && expected === "function") return false;
	const mask = kindMask(input);
	if (
		callable === false &&
		expected === "object" &&
		compilerValueKindMaskIsSubset(
			mask,
			COMPILER_VALUE_KIND_OBJECT | COMPILER_VALUE_KIND_NULL,
		)
	)
		return true;
	return coreTypeofComparison(mask, expected);
}

export function coreValueKindObservationCandidate(
	fn: CoreFunctionStore,
	instruction: CoreInstructionId,
	opcode: string,
): boolean {
	if (fn.kernel.instructionResultCount(instruction) !== 1) return false;
	const attributes = fn.instructionAttributes(instruction);
	if (opcode === "typeofCompare") return true;
	if (opcode === "unary")
		return attributes.operator === "!" || attributes.operator === "typeof";
	if (opcode === "binary")
		return (
			attributes.operator === "==" ||
			attributes.operator === "!=" ||
			attributes.operator === "===" ||
			attributes.operator === "!=="
		);
	return (
		opcode === "callKnown" &&
		!attributes.construct &&
		attributes.argumentMode === undefined &&
		(attributes.operation === "Number.isNaN" ||
			attributes.operation === "Number.isFinite" ||
			attributes.operation === "Number.isInteger" ||
			attributes.operation === "Number.isSafeInteger" ||
			attributes.operation === "Array.isArray" ||
			attributes.operation === "ArrayBuffer.isView" ||
			attributes.operation === "JSON.isRawJSON" ||
			attributes.operation === "Object.is")
	);
}

/** The string a `typeof` instruction produces when its operand's kind or callability
 * decides it. */
export function coreTypeofObservation(
	fn: CoreFunctionStore,
	instruction: CoreInstructionId,
	kindMask: (value: CoreValueId) => CompilerValueKindMask,
	callability?: (value: CoreValueId) => boolean | undefined,
): CompilerTypeofResult | undefined {
	if (
		fn.instructionOpcodeName(instruction) !== "unary" ||
		fn.instructionAttributes(instruction).operator !== "typeof" ||
		fn.kernel.instructionOperandCount(instruction) !== 1 ||
		fn.kernel.instructionResultCount(instruction) !== 1
	)
		return undefined;
	const input = fn.kernel.operandAt(fn.kernel.instructionOperandStart(instruction));
	const callable = callability?.(input);
	if (callable === true) return "function";
	const mask = kindMask(input);
	if (
		callable === false &&
		mask !== 0 &&
		compilerValueKindMaskIsSubset(
			mask,
			COMPILER_VALUE_KIND_OBJECT | COMPILER_VALUE_KIND_NULL,
		)
	)
		return "object";
	return compilerTypeofResult(mask);
}

export function coreValueKindObservation(
	program: CoreProgram,
	fn: CoreFunctionStore,
	instruction: CoreInstructionId,
	kindMask: (value: CoreValueId) => CompilerValueKindMask,
	integerRange?: (
		value: CoreValueId,
		consumer: CoreInstructionId,
	) => CompilerIntegerRange | undefined,
	identity?: (value: CoreValueId) => CoreValueId,
	heapBrand?: (value: CoreValueId) => CoreExactHeapBrand | undefined,
	callability?: (value: CoreValueId) => boolean | undefined,
	replayableKindMask?: (value: CoreValueId) => CompilerValueKindMask,
): boolean | undefined {
	if (
		fn.instructionKind(instruction) !== "operation" ||
		fn.kernel.instructionResultCount(instruction) !== 1
	)
		return undefined;
	const opcode = fn.instructionOpcodeName(instruction);
	const operandStart = fn.kernel.instructionOperandStart(instruction);
	const operandCount = fn.kernel.instructionOperandCount(instruction);
	const operand = (index: number): CoreValueId | undefined =>
		index < operandCount ? fn.kernel.operandAt(operandStart + index) : undefined;
	if (opcode === "typeofCompare") {
		const input = operand(0);
		const attributes = fn.instructionAttributes(instruction);
		const expected = attributes.expected;
		if (input === undefined || typeof expected !== "string") return undefined;
		const replayable = attributes[CORE_REPLAYABLE_TYPEOF_ATTRIBUTE] === true;
		if (replayable && replayableKindMask === undefined) return undefined;
		const equal = observedTypeofComparison(
			input,
			expected,
			replayable ? replayableKindMask! : kindMask,
			replayable ? undefined : callability,
		);
		return equal === undefined
			? undefined
			: fn.instructionAttributes(instruction).negated === true
				? !equal
				: equal;
	}
	if (opcode === "unary" && fn.instructionAttributes(instruction).operator === "!") {
		const input = operand(0);
		if (input === undefined) return undefined;
		if (callability?.(input) === true) return false;
		const mask = kindMask(input);
		return compilerValueKindMaskIsSubset(mask, COMPILER_VALUE_KIND_NULLISH)
			? true
			: compilerValueKindMaskIsSubset(
						mask,
						COMPILER_VALUE_KIND_OBJECT | COMPILER_VALUE_KIND_SYMBOL,
				  )
				? false
				: undefined;
	}
	if (opcode === "callKnown") {
		const attributes = fn.instructionAttributes(instruction);
		if (attributes.construct || attributes.argumentMode !== undefined) return undefined;
		switch (attributes.operation) {
			case "Number.isNaN":
			case "Number.isFinite":
			case "Number.isInteger":
			case "Number.isSafeInteger": {
				const input = operand(1);
				const mask =
					input === undefined ? COMPILER_VALUE_KIND_UNDEFINED : kindMask(input);
				if (
					compilerValueKindMaskIsSubset(
						mask,
						COMPILER_VALUE_KIND_TOP & ~COMPILER_VALUE_KIND_NUMBER,
					)
				)
					return false;
				return input !== undefined && integerRange?.(input, instruction) !== undefined
					? attributes.operation !== "Number.isNaN"
					: undefined;
			}
		}
		if (
			attributes.operation === "Array.isArray" ||
			attributes.operation === "ArrayBuffer.isView" ||
			attributes.operation === "JSON.isRawJSON"
		) {
			const input = operand(1);
			const brand = input === undefined ? undefined : heapBrand?.(input);
			if (brand !== undefined) {
				if (attributes.operation === "Array.isArray") return brand === "Array";
				if (attributes.operation === "ArrayBuffer.isView")
					return coreNumericTypedArrayKind(brand) !== undefined;
				return false;
			}
			const mask = input === undefined ? COMPILER_VALUE_KIND_UNDEFINED : kindMask(input);
			return compilerValueKindMaskIsSubset(
				mask,
				COMPILER_VALUE_KIND_TOP & ~COMPILER_VALUE_KIND_OBJECT,
			)
				? false
				: undefined;
		}
		if (attributes.operation !== "Object.is") return undefined;
		const left = operand(1);
		const right = operand(2);
		if (left === right) return true;
		if (
			left !== undefined &&
			right !== undefined &&
			identity !== undefined &&
			identity(left) === identity(right)
		)
			return true;
		const leftMask = left === undefined ? COMPILER_VALUE_KIND_UNDEFINED : kindMask(left);
		const rightMask =
			right === undefined ? COMPILER_VALUE_KIND_UNDEFINED : kindMask(right);
		if (
			((leftMask || COMPILER_VALUE_KIND_TOP) & (rightMask || COMPILER_VALUE_KIND_TOP)) ===
			0
		)
			return false;
		if (
			leftMask === rightMask &&
			(leftMask === COMPILER_VALUE_KIND_UNDEFINED ||
				leftMask === COMPILER_VALUE_KIND_NULL)
		)
			return true;
		if (
			left !== undefined &&
			right !== undefined &&
			leftMask === COMPILER_VALUE_KIND_NUMBER &&
			rightMask === leftMask
		) {
			const compared = compilerIntegerRangeComparison(
				"===",
				integerRange?.(left, instruction),
				integerRange?.(right, instruction),
			);
			if (compared !== undefined) return compared;
		}
		return left !== undefined &&
			right !== undefined &&
			distinctFreshAllocations(fn, identity?.(left) ?? left, identity?.(right) ?? right)
			? false
			: undefined;
	}
	if (opcode !== "binary" || operandCount !== 2) return undefined;
	const operator = fn.instructionAttributes(instruction).operator;
	const left = operand(0)!;
	const right = operand(1)!;
	if (
		integerRange !== undefined &&
		(operator === "<" || operator === "<=" || operator === ">" || operator === ">=")
	) {
		const range = integerRange(left, instruction);
		if (range !== undefined)
			return compilerIntegerRangeComparison(
				operator,
				range,
				integerRange(right, instruction),
			);
	}
	if (
		operator === "==" ||
		operator === "!=" ||
		operator === "===" ||
		operator === "!=="
	) {
		if (
			(left === right ||
				(identity !== undefined && identity(left) === identity(right))) &&
			(compilerValueKindMaskIsSubset(
				kindMask(left) & kindMask(right),
				COMPILER_VALUE_KIND_TOP & ~COMPILER_VALUE_KIND_NUMBER,
			) ||
				integerRange?.(left, instruction) !== undefined ||
				integerRange?.(right, instruction) !== undefined)
		)
			return operator === "==" || operator === "===";
		if (
			distinctFreshAllocations(fn, identity?.(left) ?? left, identity?.(right) ?? right)
		)
			return operator === "!=" || operator === "!==";
	}
	if (operator === "==" || operator === "!=") {
		const left = kindMask(operand(0)!);
		const right = kindMask(operand(1)!);
		const nullish = (mask: number) =>
			mask !== 0 && compilerValueKindMaskIsSubset(mask, COMPILER_VALUE_KIND_NULLISH);
		// No object emulates undefined here, so only undefined and null loosely equal them.
		const equal =
			nullish(left) && nullish(right)
				? true
				: (nullish(left) && (right & COMPILER_VALUE_KIND_NULLISH) === 0) ||
					  (nullish(right) && (left & COMPILER_VALUE_KIND_NULLISH) === 0)
					? false
					: undefined;
		return equal === undefined ? undefined : operator === "==" ? equal : !equal;
	}
	if (operator !== "===" && operator !== "!==") return undefined;
	const typeofResult = (value: CoreValueId, other: CoreValueId): boolean | undefined => {
		if (fn.kernel.valueDefinitionKind(value) !== 1) return undefined;
		const definition = coreInstructionId(fn.kernel.valueDefinitionOwner(value));
		if (
			fn.instructionKind(definition) !== "operation" ||
			fn.instructionOpcodeName(definition) !== "unary" ||
			fn.instructionAttributes(definition).operator !== "typeof"
		)
			return undefined;
		const input =
			fn.kernel.instructionOperandCount(definition) === 0
				? undefined
				: fn.kernel.operandAt(fn.kernel.instructionOperandStart(definition));
		const expected = coreStringConstant(program, fn, other);
		if (input === undefined || expected === undefined) return undefined;
		return observedTypeofComparison(input, expected, kindMask, callability);
	};
	const leftKind = kindMask(left);
	const singleton = (mask: number) =>
		mask === COMPILER_VALUE_KIND_UNDEFINED || mask === COMPILER_VALUE_KIND_NULL;
	const equal =
		typeofResult(left, right) ??
		typeofResult(right, left) ??
		((leftKind & kindMask(right)) === 0
			? false
			: singleton(leftKind) && leftKind === kindMask(right)
				? true
				: undefined);
	return equal === undefined ? undefined : operator === "===" ? equal : !equal;
}

function distinctFreshAllocations(
	fn: CoreFunctionStore,
	left: CoreValueId,
	right: CoreValueId,
): boolean {
	if (left === right) return false;
	return valueIsFreshAllocation(fn, left) && valueIsFreshAllocation(fn, right);
}

function valueIsFreshAllocation(fn: CoreFunctionStore, value: CoreValueId): boolean {
	if (fn.kernel.valueDefinitionKind(value) !== 1) return false;
	const instruction = coreInstructionId(fn.kernel.valueDefinitionOwner(value));
	return fn.registry.byId(fn.instructionOpcode(instruction)).allocation !== undefined;
}

export function coreExactOperatorInputKindMasks(
	fn: CoreFunctionStore,
	instruction: CoreInstructionId,
): CompilerOperatorInputKindMasks | undefined {
	const refinement = fn.instructionEffectRefinement(instruction);
	if (refinement === undefined) return undefined;
	const fact = fn.fact(refinement.proof);
	const masks = fact.value;
	return fact.kind === CORE_PRIMITIVE_EFFECT_FACT &&
		Array.isArray(masks) &&
		masks.every((mask) => compilerValueKindMaskIsValid(mask, { allowTop: true })) &&
		compilerOperatorInputKindsHaveExactNativeSemantics(
			fn.instructionOpcodeName(instruction),
			fn.instructionAttributes(instruction).operator,
			masks,
		)
		? masks
		: undefined;
}

export function coreBoxedNumberUnitOperand(
	fn: CoreFunctionStore,
	instruction: CoreInstructionId,
): { input: CoreValueId; literal: 1 | -1; literalIndex: 0 | 1 } | undefined {
	const operator = fn.instructionAttributes(instruction).operator;
	if (operator !== "+" && operator !== "-") return undefined;
	const masks = coreExactOperatorInputKindMasks(fn, instruction);
	if (
		masks?.length !== 2 ||
		masks[0] !== COMPILER_VALUE_KIND_NUMBER ||
		masks[1] !== COMPILER_VALUE_KIND_NUMBER
	)
		return undefined;
	const start = fn.kernel.instructionOperandStart(instruction);
	const withLiteral = (literalIndex: 0 | 1) => {
		const input = fn.kernel.operandAt(start + 1 - literalIndex);
		if (fn.valueRepresentation(input) !== "boxed") return undefined;
		const value = fn.kernel.operandAt(start + literalIndex);
		if (fn.kernel.valueDefinitionKind(value) !== 1) return undefined;
		const definition = coreInstructionId(fn.kernel.valueDefinitionOwner(value));
		const opcode = fn.instructionOpcodeName(definition);
		if (opcode !== "createNumber" && opcode !== "createF64") return undefined;
		const literal = fn.instructionAttributes(definition).value;
		if (literal === 1 || literal === -1) return { input, literal, literalIndex } as const;
	};
	return withLiteral(1) ?? (operator === "+" ? withLiteral(0) : undefined);
}

export function corePrimitiveEffectRefinement(
	program: CoreProgram,
	fn: CoreFunctionStore,
	instruction: CoreInstructionId,
	masks: ReadonlyArray<CompilerValueKindMask>,
): CoreInstructionEffects | undefined {
	const opcode = fn.instructionOpcodeName(instruction);
	if (
		opcode === "queryStaticData" &&
		fn.instructionAttributes(instruction).queryKind === "has-own" &&
		masks.length === 2 &&
		compilerValueKindMaskIsSubset(
			masks[0]!,
			COMPILER_VALUE_KIND_STRING | COMPILER_VALUE_KIND_SYMBOL,
		)
	) {
		const offset = fn.instructionAttributes(instruction).templateOffset;
		if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0)
			return undefined;
		const count = program.literalTemplateData[offset + 1];
		if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0)
			return undefined;
		if (count >= STATIC_DATA_QUERY_POLL_INTERVAL) return STATIC_OWN_KEY_EFFECTS;
		const template = validateStaticQueryTemplate(
			program.literalTemplateData,
			offset,
			"has-own",
		);
		if (
			template.stringReferences.some(
				({ index }) => index >= program.stringConstants.length,
			)
		)
			return undefined;
		return NO_EFFECT_SUMMARY;
	}
	if (
		opcode === "deleteProperty" &&
		masks.length === 2 &&
		compilerValueKindsHaveEmptyPrimitiveWrappers(masks[0]!) &&
		compilerValueKindMaskIsSubset(
			masks[1]!,
			COMPILER_VALUE_KIND_TOP & ~COMPILER_VALUE_KIND_OBJECT,
		)
	)
		return NO_EFFECT_SUMMARY;
	const operator = fn.instructionAttributes(instruction).operator;
	let primitive = false;
	let gcFree = false;
	let mayThrow = false;
	if (opcode === "unary" && masks.length === 1 && typeof operator === "string") {
		const numericPrimitive = compilerValueKindMaskIsSubset(
			masks[0]!,
			COMPILER_VALUE_KIND_TO_NUMBER_PRIMITIVE,
		);
		const stringPrimitive =
			operator === "tostring" &&
			compilerValueKindMaskIsSubset(masks[0]!, COMPILER_VALUE_KIND_TO_STRING_PRIMITIVE);
		const coercion =
			(NUMERIC_UNARY_OPERATORS.has(operator) || operator === "tostring") &&
			compilerValueKindMaskIsSubset(
				masks[0]!,
				COMPILER_VALUE_KIND_TOP & ~COMPILER_VALUE_KIND_OBJECT,
			);
		primitive = NON_COERCING_UNARY_OPERATORS.has(operator) || coercion;
		gcFree =
			NON_COERCING_UNARY_OPERATORS.has(operator) ||
			(NUMERIC_UNARY_OPERATORS.has(operator) && numericPrimitive) ||
			(stringPrimitive && masks[0] === COMPILER_VALUE_KIND_STRING);
		mayThrow =
			(coercion && !(operator === "tostring" ? stringPrimitive : numericPrimitive)) ||
			(operator === "tostring" && (masks[0]! & COMPILER_VALUE_KIND_BIGINT) !== 0);
	} else if (opcode === "binary" && masks.length === 2 && typeof operator === "string") {
		const left = masks[0]!,
			right = masks[1]!;
		const strict = operator === "===" || operator === "!==";
		const equality = strict || operator === "==" || operator === "!=";
		const nonReentrantComparison = compilerComparisonInputKindsAvoidObjectCoercion(
			operator,
			masks,
		);
		const comparisonThrows =
			nonReentrantComparison &&
			!equality &&
			((left | right) & COMPILER_VALUE_KIND_SYMBOL) !== 0;
		// StringToBigInt owns parsing storage and can fail even without user coercion.
		const comparisonMaterializes =
			((left & COMPILER_VALUE_KIND_STRING) !== 0 &&
				(right & COMPILER_VALUE_KIND_BIGINT) !== 0) ||
			((right & COMPILER_VALUE_KIND_STRING) !== 0 &&
				(left & COMPILER_VALUE_KIND_BIGINT) !== 0);
		const numericPrimitives = masks.every((mask) =>
			compilerValueKindMaskIsSubset(mask, COMPILER_VALUE_KIND_NUMERIC_PRIMITIVE),
		);
		const stringConcatenation =
			(operator === "+" &&
				masks.every((mask) =>
					compilerValueKindMaskIsSubset(mask, COMPILER_VALUE_KIND_STRING),
				)) ||
			compilerOperatorIsPrimitiveStringConcatenation(opcode, operator, masks);
		primitive =
			nonReentrantComparison ||
			(NUMERIC_BINARY_OPERATORS.has(operator) && numericPrimitives) ||
			stringConcatenation ||
			compilerOperatorInputKindsHaveExactNativeSemantics(opcode, operator, masks);
		gcFree =
			strict ||
			(nonReentrantComparison && !comparisonThrows && !comparisonMaterializes) ||
			compilerOperatorIsNullishEquality(opcode, operator, masks) ||
			(numericPrimitives && NUMERIC_BINARY_OPERATORS.has(operator));
		mayThrow =
			stringConcatenation || comparisonThrows || (!strict && comparisonMaterializes);
	}
	if (!primitive) return undefined;
	const baseline = fn.registry.byId(fn.instructionOpcode(instruction)).effects;
	return {
		reads: baseline.reads.filter((domain) => domain !== "host"),
		writes: baseline.writes.filter((domain) => domain !== "host"),
		mayThrow: mayThrow && baseline.mayThrow,
		maySuspend: baseline.maySuspend,
		mayGc: gcFree ? false : baseline.mayGc,
		callsUserCode: false,
	};
}

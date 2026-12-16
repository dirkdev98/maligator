import { ffiScalarSymbol, isFfiScalarEntry } from "../../build-config-values.ts";
import type {
	FfiDirectEntry,
	FfiScalarEntry,
	FfiScalarParameter,
	FfiViewArray,
} from "../../build-config-values.ts";
import { coreRegionStrategy } from "../core/core-ir-region-strategies.ts";
import {
	CORE_STRING_METHOD_CHAIN_OPERATIONS,
	CORE_STRING_SPAN_RANGE_METHODS,
	CORE_STRING_SPLIT_LENGTH_READ_LIMIT,
} from "../core/core-ir-regions.ts";
import type {
	CoreCollectionBuiltinOperation,
	CorePropertyPlacement,
} from "../core/core-ir-regions.ts";
import { NODE_EXPORT_GROUPS } from "../frontend/builtin-member-data.ts";
import type { HostExportSelection } from "../frontend/host-export-uses.ts";
import { DATA_VIEW_ACCESSOR_TYPES } from "../shared/builtin-registry.ts";
import {
	NUMERIC_TYPED_ARRAY_KINDS,
	COMPILER_CLASS_ACCESSOR_COMPARISONS,
	linkClassAccessorSite,
} from "../shared/compiler-instruction.ts";
import type {
	CompilerClassAccessor,
	CompilerClassAccessorStep,
	CompilerClassAccessorValue,
	CompilerClassLayoutSite,
	CompilerExactCollectionBrand,
	CompilerNumericTypedArrayKind,
} from "../shared/compiler-instruction.ts";
import type { InstructionFacts } from "../shared/instruction-facts.ts";
import type { CompilerIntegerRange } from "../shared/integer-range.ts";
import {
	COMPILER_INT32_RANGE,
	COMPILER_UINT32_RANGE,
	compilerIntegerRangesEqual,
	compilerIntegerRangeIsValid,
} from "../shared/integer-range.ts";
import { primordialNodeAt } from "../shared/primordial-catalog.ts";
import {
	readCompilerProfiling,
	writeCompilerProfiling,
} from "./compiler-profile-codec.ts";
import type { CoreTargetClassLayout } from "./core-target-ir.ts";
import type { NativeCallbackTransportPlan } from "./lower-native-callbacks.ts";
import type { NativeCallTransportPlan } from "./lower-native-calls.ts";
import type { NativeCaptureAccessPlan } from "./lower-native-captures.ts";
import {
	NATIVE_PROPERTY_UPDATE_OPERATORS,
	NATIVE_NUMBER_PREDICATE_MODES,
} from "./lower-native-fast-paths.ts";
import type {
	NativeLiteralPropertyDefinitionPlan,
	NativeMathCallPlan,
	NativeNumberPredicatePlan,
	NativeArrayPresencePlan,
	NativeArrayPairDestructurePlan,
	NativePropertyProjectionPlan,
	NativePropertyNumericUpdatePlan,
	NativeNumberRecordRegionPlan,
	NativeNumericLoopRegionPlan,
	NativePropertyReadRegionPlan,
	NativePropertyReadPairPlan,
	NativePropertyProjectionOperand,
	NativePairedArrayLoopPlan,
	NativeConstructorInitializationPlan,
	NativePrivateFieldReservePlan,
} from "./lower-native-fast-paths.ts";
import type { NativeStackObjectStoragePlan } from "./lower-native-objects.ts";
import type { NativeStoragePlan } from "./lower-native-storage.ts";
import {
	certifyNativeStorage,
	validateNativeProgramStorage,
} from "./lower-native-storage.ts";
import {
	NATIVE_STRING_TRANSFORM_KINDS,
	NATIVE_STRING_NORMALIZATION_FORMS,
	NATIVE_STRING_CASE_LOCALES,
	NATIVE_STRING_HTML_TAGS,
	NATIVE_STRING_HTML_ATTRIBUTES,
} from "./lower-native-string-transforms.ts";
import type { NativeStringTransformPlan } from "./lower-native-string-transforms.ts";
import { nativeSuspensionIps } from "./lower-native-suspension.ts";
import type { NativeSuspensionPlan } from "./lower-native-suspension.ts";
import {
	NATIVE_ENUMERATION_ENTRY_FIELD_CAPACITY,
	NATIVE_ENUMERATION_SNAPSHOT_KINDS,
} from "./native-object-enumeration-snapshot.ts";
import { validateNativeStackObject } from "./native-stack-object.ts";
import { validateNativeStringSpan } from "./native-string-span.ts";
import { NATIVE_VALUE_CONVERSIONS } from "./native-value-transport.ts";
import type { Reader } from "./program-image-codec.ts";
import {
	copyRuntimeImageWire,
	readRuntimeImage,
	readRuntimeFunction,
	writeRuntimeFunction,
	Writer,
	writeRuntimeImage,
} from "./program-image-codec.ts";
import {
	validateNativeInstructionFacts,
	nativeFrameRootRegisters,
	nativeLoopUpdateTransportsValue,
	stackObjectKeys,
	targetCopyEdgeReaches,
	validateNativeBodyAbis,
	validateNativeDirectEntry,
	validateNativeFieldCalls,
	validateNativeRecordCalls,
	validateNativeLiteralSwitches,
	validateNativeNumericSortCallback,
	vmBigIntWrapCarryIsValid,
	vmBigIntWrapLeavesAreValid,
	vmBigIntWrapPairIsValid,
	vmRegionActions,
	vmRegExpProjectionLoadMatches,
	vmRegionActionsAreCurrent,
	vmGuardIsWorldInvariant,
	vmStringMethodChainAdmitsCall,
	VM_GUARDED_BUILTIN_OPERATIONS,
	VM_NUMERIC_FUSION_GUARDS,
} from "./program-image.ts";
import type {
	NativeFunctionPlan,
	NativeInstructionPlan,
	NativeRecordUses,
	ProgramImage,
	VmBigIntWrapCarry,
	VmBigIntWrapLeaf,
	VmGuardedBuiltinCall,
	VmRegisterRepresentation,
	VmRegion,
	VmSemanticProtectorFact,
} from "./program-image.ts";
import {
	decodeVmValueOperand,
	validateVmShapeCases,
	validateRuntimeImageMetadata,
	vmExceptionHandlerTargets,
} from "./runtime-image.ts";
import type {
	BytecodeFunction,
	BytecodeInstruction,
	ClosureCaptureValue,
	RuntimeImage,
} from "./runtime-image.ts";

/** Host-compiler cache format. This metadata never reaches the VM loader. */
export const COMPILER_ARTIFACT_MAGIC = 0x434c414d; // "MALC" little-endian
// Internal artifacts are hard cut-overs: stale cache entries rebuild.
export const COMPILER_ARTIFACT_VERSION = 538;

/** Direct entries of C library bindings, as `binding-unit.ts` names them. */
const FOREIGN_CALL_SYMBOL = /^mal_ffi_direct\d+_\w+$/;

function writeFfiScalarValue(w: Writer, type: FfiScalarEntry["result"]): void {
	w.u8(
		type.kind === "undefined"
			? 0
			: type.kind === "boolean"
				? 1
				: type.kind === "number"
					? 2
					: 3,
	);
	if (type.kind === "integer") {
		w.u8(type.bits);
		w.u8(type.signed ? 1 : 0);
	}
}

/** View arrays by their serialized index. */
const FFI_VIEW_ARRAY_TAGS: ReadonlyArray<FfiViewArray> = [
	"Int8Array",
	"Uint8Array",
	"Int16Array",
	"Uint16Array",
	"Int32Array",
	"Uint32Array",
	"BigInt64Array",
	"BigUint64Array",
	"Float32Array",
	"Float64Array",
];

function writeFfiScalarParameter(w: Writer, type: FfiScalarParameter): void {
	if (type.kind !== "view") {
		writeFfiScalarValue(w, type);
		return;
	}
	w.u8(4);
	w.u8(FFI_VIEW_ARRAY_TAGS.indexOf(type.array));
	w.u8(type.writable ? 1 : 0);
	w.i32(type.sameLength ?? -1);
}

function readFfiScalarParameter(
	r: Reader,
): FfiScalarParameter | FfiScalarEntry["result"] {
	const tag = r.u8();
	if (tag !== 4) return readFfiScalarTag(r, tag);
	const array = FFI_VIEW_ARRAY_TAGS[r.u8()];
	const writable = r.u8();
	const sameLength = r.i32();
	if (array === undefined || writable > 1)
		throw new RangeError("program-image-codec: invalid scalar FFI view");
	return {
		kind: "view",
		array,
		writable: writable === 1,
		...(sameLength === -1 ? {} : { sameLength }),
	};
}

function readFfiScalarValue(r: Reader): FfiScalarEntry["result"] {
	return readFfiScalarTag(r, r.u8());
}

function readFfiScalarTag(r: Reader, tag: number): FfiScalarEntry["result"] {
	if (tag === 0) return { kind: "undefined" };
	if (tag === 1) return { kind: "boolean" };
	if (tag === 2) return { kind: "number" };
	if (tag === 3) {
		const bits = r.u8(),
			signed = r.u8();
		if (bits < 1 || bits > 32 || signed > 1)
			throw new RangeError("program-image-codec: invalid scalar FFI type");
		return { kind: "integer", bits, signed: signed === 1 };
	}
	throw new RangeError("program-image-codec: invalid scalar FFI type");
}

function validateClosureCaptureOwners(
	owners: ReadonlyArray<number>,
	functionIndex: number,
	functionCount: number,
): void {
	if (
		owners.some(
			(owner, index) =>
				!Number.isInteger(owner) ||
				// The three lowest int32 ids identify dynamic and compact displays.
				owner <= -0x7ffffffe ||
				owner >= functionCount ||
				owner === functionIndex ||
				(index > 0 && owner <= owners[index - 1]!),
		)
	) {
		throw new RangeError("program-image-codec: invalid closure capture owners");
	}
}

function validateClosureCaptureValues(
	values: ReadonlyArray<ClosureCaptureValue>,
	functionIndex: number,
	functions: ReadonlyArray<BytecodeFunction>,
): void {
	const fn = functions[functionIndex]!;
	if (
		values.length === 0 ||
		values.length > 16 ||
		fn.isAsync ||
		fn.isGenerator ||
		fn.isClassConstructor ||
		fn.isDerivedConstructor ||
		fn.capturedCount !== 0 ||
		fn.mappedArgumentSlots.length !== 0
	) {
		throw new RangeError("program-image-codec: invalid closure capture values");
	}
	const captures = new Set<string>();
	for (const [ordinal, value] of values.entries()) {
		const { ownerFunctionIndex: owner, capturedIndex: index } = value;
		const previous = values[ordinal - 1];
		if (
			!Number.isInteger(owner) ||
			owner < 0 ||
			owner >= functions.length ||
			owner === functionIndex ||
			!Number.isInteger(index) ||
			index < 0 ||
			index >= functions[owner]!.capturedCount ||
			!fn.closureCaptureOwners?.includes(owner) ||
			(previous !== undefined &&
				(owner < previous.ownerFunctionIndex ||
					(owner === previous.ownerFunctionIndex && index <= previous.capturedIndex)))
		) {
			throw new RangeError("program-image-codec: invalid closure capture values");
		}
		captures.add(`${owner}:${index}`);
	}
	const reads = new Set<string>();
	for (const instruction of fn.instructions) {
		if (
			instruction.opcode === "STORE_CAPTURED" ||
			instruction.opcode === "CREATE_FUNCTION" ||
			instruction.opcode === "CREATE_PRIVATE_NAMES" ||
			instruction.opcode.startsWith("ENV_") ||
			instruction.opcode.startsWith("WITH_")
		) {
			throw new RangeError("program-image-codec: invalid closure capture value body");
		}
		if (instruction.opcode === "LOAD_CAPTURED") {
			const key = `${instruction.ownerFunctionIndex}:${instruction.index}`;
			if (!captures.has(key)) {
				throw new RangeError("program-image-codec: uncovered closure capture value load");
			}
			reads.add(key);
		}
	}
	if (reads.size !== captures.size) {
		throw new RangeError("program-image-codec: unread closure capture value");
	}
}

const MAX_REGION_ANCHORS = 8;
const MAX_REGION_CLAIMS = 96;
const MAX_REGION_ORDINARY_BLOCKS = 64;
const MAX_STRING_SPLIT_CURSOR_LENGTH_LOADS = 64;
const TAGGED_GUARDED_BUILTIN_OPERATIONS = [
	"WeakMap.prototype.get",
	"WeakMap.prototype.has",
	"WeakMap.prototype.delete",
	"WeakSet.prototype.has",
	"WeakSet.prototype.delete",
	"WeakMap.prototype.set",
	"WeakSet.prototype.add",
	"Map.prototype.get",
	"Map.prototype.set",
	"Set.prototype.add",
	"Map.prototype.has",
	"Map.prototype.delete",
	"Set.prototype.has",
	"Set.prototype.delete",
	"Map.prototype.forEach",
	"Set.prototype.forEach",
	"String.prototype.split",
	"String.prototype.trim",
	"String.prototype.trimStart",
	"String.prototype.trimEnd",
	"String.prototype.trimLeft",
	"String.prototype.trimRight",
	"String.prototype.toString",
	"String.prototype.valueOf",
	"String.prototype.slice",
	"String.prototype.substring",
	"String.prototype.substr",
	...VM_GUARDED_BUILTIN_OPERATIONS.filter((operation) => operation.startsWith("Math.")),
	"RegExp.prototype.exec",
	"String.prototype.match",
	...VM_GUARDED_BUILTIN_OPERATIONS.filter(
		(operation) =>
			operation.startsWith("Array.prototype.") && operation !== "Array.prototype.push",
	),
	...VM_GUARDED_BUILTIN_OPERATIONS.filter(
		(operation) =>
			operation.startsWith("TypedArray.") ||
			operation.startsWith("ArrayOrTypedArray.") ||
			operation === "Collection.prototype.forEach",
	),
	...VM_GUARDED_BUILTIN_OPERATIONS.filter((operation) => operation.startsWith("Number.")),
	...VM_GUARDED_BUILTIN_OPERATIONS.filter(
		(operation) => operation === "Boolean" || operation.startsWith("Boolean."),
	),
	...VM_GUARDED_BUILTIN_OPERATIONS.filter((operation) =>
		operation.startsWith("DataView.prototype."),
	),
	...VM_GUARDED_BUILTIN_OPERATIONS.filter((operation) =>
		operation.startsWith("Buffer.prototype."),
	),
	"Object.is",
	"RegExp.prototype.test",
	"String.prototype.toLowerCase",
	"String.prototype.toUpperCase",
	"String.prototype.indexOf",
	"String.prototype.lastIndexOf",
	"String.prototype.includes",
	"String.prototype.startsWith",
	"String.prototype.endsWith",
	"String.prototype.codePointAt",
	"String.prototype.charAt",
	"String.prototype.padStart",
	"String.prototype.padEnd",
] as const;
const ARRAY_ITERATION_CALLBACK_OPERATIONS: ReadonlySet<string> = new Set([
	"Array.prototype.forEach",
	"Map.prototype.forEach",
	"Set.prototype.forEach",
	"Array.prototype.some",
	"Array.prototype.every",
	"Array.prototype.find",
	"Array.prototype.findIndex",
	"Array.prototype.map",
	"Array.prototype.filter",
	"Array.prototype.reduce",
	"Array.prototype.reduceRight",
	"TypedArray.prototype.forEach",
	"TypedArray.prototype.some",
	"TypedArray.prototype.every",
	"TypedArray.prototype.find",
	"TypedArray.prototype.findIndex",
	"TypedArray.prototype.map",
	"TypedArray.prototype.filter",
	"TypedArray.prototype.findLast",
	"TypedArray.prototype.findLastIndex",
	"Collection.prototype.forEach",
	"ArrayOrTypedArray.prototype.some",
	"ArrayOrTypedArray.prototype.every",
	"ArrayOrTypedArray.prototype.find",
	"ArrayOrTypedArray.prototype.findIndex",
	"ArrayOrTypedArray.prototype.map",
	"ArrayOrTypedArray.prototype.filter",
	"ArrayOrTypedArray.prototype.findLast",
	"ArrayOrTypedArray.prototype.findLastIndex",
	"TypedArray.prototype.reduce",
	"TypedArray.prototype.reduceRight",
	"ArrayOrTypedArray.prototype.reduce",
	"ArrayOrTypedArray.prototype.reduceRight",
	"Array.prototype.findLast",
	"Array.prototype.findLastIndex",
	"Array.prototype.flatMap",
]);

function sameOptionalFunctionTargets(
	left: ReadonlyArray<number> | undefined,
	right: ReadonlyArray<number> | undefined,
): boolean {
	const leftTargets = left ?? [];
	const rightTargets = right ?? [];
	return (
		leftTargets.length === rightTargets.length &&
		leftTargets.every((target, index) => target === rightTargets[index])
	);
}

function taggedNumericTypedArrayKind(kind: CompilerNumericTypedArrayKind): number {
	const tag = NUMERIC_TYPED_ARRAY_KINDS.indexOf(kind);
	if (tag < 0) throw new RangeError("program-image-codec: invalid TypedArray kind");
	return tag;
}

function numericTypedArrayKindFromTag(tag: number): CompilerNumericTypedArrayKind {
	const kind = NUMERIC_TYPED_ARRAY_KINDS[tag];
	if (kind === undefined) {
		throw new RangeError("program-image-codec: invalid TypedArray kind tag");
	}
	return kind;
}

function taggedGuardedBuiltinOperation(operation: string | undefined): number {
	if (
		operation === undefined ||
		operation === "Array.prototype.push" ||
		operation === "String.prototype.charCodeAt"
	) {
		return 0;
	}
	const index = (TAGGED_GUARDED_BUILTIN_OPERATIONS as ReadonlyArray<string>).indexOf(
		operation,
	);
	if (index < 0)
		throw new RangeError(`program-image-codec: unsupported builtin ${operation}`);
	return index + 1;
}

function collectionReceiverFromTag(
	tag: number,
): CompilerExactCollectionBrand | undefined {
	return tag === 1
		? "Map"
		: tag === 2
			? "Set"
			: tag === 3
				? "WeakMap"
				: tag === 4
					? "WeakSet"
					: undefined;
}

function isCollectionOperation(
	operation: unknown,
): operation is CoreCollectionBuiltinOperation {
	return (
		operation === "Map.prototype.get" ||
		operation === "Map.prototype.set" ||
		operation === "Map.prototype.has" ||
		operation === "Map.prototype.delete" ||
		operation === "Set.prototype.add" ||
		operation === "Set.prototype.has" ||
		operation === "Set.prototype.delete" ||
		operation === "WeakMap.prototype.get" ||
		operation === "WeakMap.prototype.has" ||
		operation === "WeakMap.prototype.delete" ||
		operation === "WeakSet.prototype.has" ||
		operation === "WeakSet.prototype.delete" ||
		operation === "WeakMap.prototype.set" ||
		operation === "WeakSet.prototype.add"
	);
}

function collectionOperationFromTag(
	tag: number,
): Extract<VmRegion, { kind: "builtin-collection-call-chain" }>["operation"] {
	const operation = TAGGED_GUARDED_BUILTIN_OPERATIONS[tag - 1];
	if (!isCollectionOperation(operation)) {
		throw new RangeError("program-image-codec: invalid collection operation tag");
	}
	return operation;
}

function stringSplitCursorGuardMasks(
	license: Extract<VmRegion, { kind: "string-split-cursor" }>["license"],
): { dependencyMask: number; obligationMask: number } {
	let dependencyMask = 0;
	for (const dependency of license.guard.dependencies) {
		if (dependency.kind === "world" && dependency.fact === "primordials.locked") {
			dependencyMask |= 1;
		} else if (dependency.kind === "epoch" && dependency.family === "watched-methods") {
			dependencyMask |= 4;
		} else {
			throw new RangeError(
				"program-image-codec: unsupported String.split cursor dependency",
			);
		}
	}
	let obligationMask = 0;
	for (const obligation of license.guard.obligations) {
		obligationMask |= obligation === "fallback" ? 1 : 2;
	}
	if (
		license.genericTwin !== "retained" ||
		license.materialization !== "on-demand" ||
		(dependencyMask !== 1 && dependencyMask !== 4) ||
		obligationMask !== 3
	) {
		throw new RangeError("program-image-codec: invalid String.split cursor guard plan");
	}
	return { dependencyMask, obligationMask };
}

function stringSplitProjectionGuardMasks(
	license: Extract<VmRegion, { kind: "string-split-projection" }>["license"],
): { dependencyMask: number; obligationMask: number } {
	let dependencyMask = 0;
	for (const dependency of license.guard.dependencies) {
		if (dependency.kind === "world" && dependency.fact === "primordials.locked") {
			dependencyMask |= 1;
		} else if (dependency.kind === "epoch" && dependency.family === "watched-methods") {
			dependencyMask |= 4;
		} else {
			throw new RangeError(
				"program-image-codec: unsupported String.split projection dependency",
			);
		}
	}
	let obligationMask = 0;
	for (const obligation of license.guard.obligations) {
		obligationMask |= obligation === "fallback" ? 1 : 2;
	}
	if (
		license.genericTwin !== "retained" ||
		license.materialization !== "whole-region" ||
		(dependencyMask !== 1 && dependencyMask !== 4) ||
		obligationMask !== 3
	) {
		throw new RangeError(
			"program-image-codec: invalid String.split projection guard plan",
		);
	}
	return { dependencyMask, obligationMask };
}

function regexpExecProjectionGuardMasks(
	license: Extract<VmRegion, { kind: "regexp-exec-projection" }>["license"],
): { dependencyMask: number; obligationMask: number } {
	let dependencyMask = 0;
	for (const dependency of license.guard.dependencies) {
		if (dependency.kind === "world" && dependency.fact === "primordials.locked") {
			dependencyMask |= 1;
		} else if (dependency.kind === "epoch" && dependency.family === "watched-methods") {
			dependencyMask |= 4;
		} else {
			throw new RangeError(
				"program-image-codec: unsupported RegExp.exec projection dependency",
			);
		}
	}
	let obligationMask = 0;
	for (const obligation of license.guard.obligations) {
		obligationMask |= obligation === "fallback" ? 1 : 2;
	}
	if (
		license.genericTwin !== "retained" ||
		license.materialization !== "whole-region" ||
		(dependencyMask !== 1 && dependencyMask !== 4) ||
		obligationMask !== 3
	) {
		throw new RangeError(
			"program-image-codec: invalid RegExp.exec projection guard plan",
		);
	}
	return { dependencyMask, obligationMask };
}

function regexpIteratorProjectionGuardMasks(
	license: Extract<VmRegion, { kind: "regexp-iterator-projection" }>["license"],
): { dependencyMask: number; obligationMask: number } {
	let dependencyMask = 0;
	for (const dependency of license.guard.dependencies) {
		if (dependency.kind === "world" && dependency.fact === "primordials.locked") {
			dependencyMask |= 1;
		} else if (dependency.kind === "epoch" && dependency.family === "watched-methods") {
			dependencyMask |= 4;
		} else {
			throw new RangeError(
				"program-image-codec: unsupported RegExp iterator projection dependency",
			);
		}
	}
	let obligationMask = 0;
	for (const obligation of license.guard.obligations) {
		obligationMask |= obligation === "fallback" ? 1 : 2;
	}
	if (
		license.genericTwin !== "retained" ||
		license.materialization !== "on-demand" ||
		(dependencyMask !== 1 && dependencyMask !== 4) ||
		obligationMask !== 3
	) {
		throw new RangeError(
			"program-image-codec: invalid RegExp iterator projection guard plan",
		);
	}
	return { dependencyMask, obligationMask };
}

/**
 * Re-check a decoded `call-fallback` placement. Core owns the proof that the load
 * is dead on the fast path; the wire boundary re-proves only what a corrupt or
 * stale image could break — that the deferred load produces the call's callee and
 * shares its handler coverage, so its throw is still caught in the same place.
 */
function propertyPlacementHolds(
	fn: BytecodeFunction,
	placement: CorePropertyPlacement,
	propertyIp: number,
	callIp: number,
): boolean {
	if (placement === "in-place") return true;
	if (placement !== "call-fallback") return false;
	const property = fn.instructions[propertyIp];
	const call = fn.instructions[callIp];
	if (property?.opcode !== "LOAD_PROPERTY_STATIC" || call?.opcode !== "CALL")
		return false;
	if (call.callee !== property.dst) return false;
	const covering = (ip: number): string =>
		fn.handlers
			.filter((handler) => ip >= handler.startIp && ip < handler.endIp)
			.map((handler) => handler.handlerIp)
			.sort((left, right) => left - right)
			.join(",");
	return covering(propertyIp) === covering(callIp);
}

/** Core's property-producer placement travels as a closed two-value tag. */
function readPropertyPlacement(r: Reader): CorePropertyPlacement {
	const tag = r.u8();
	if (tag > 1)
		throw new RangeError("program-image-codec: invalid region property placement");
	return tag === 1 ? "call-fallback" : "in-place";
}

function writePropertyPlacement(w: Writer, placement: CorePropertyPlacement): void {
	if (placement !== "in-place" && placement !== "call-fallback") {
		throw new RangeError("program-image-codec: invalid region property placement");
	}
	w.u8(placement === "call-fallback" ? 1 : 0);
}

function stringSpanGuardMasks(
	license: Extract<VmRegion, { kind: "string-span" }>["license"],
): { dependencyMask: number; obligationMask: number } {
	let dependencyMask = 0;
	for (const dependency of license.guard.dependencies) {
		if (dependency.kind === "world" && dependency.fact === "primordials.locked") {
			dependencyMask |= 1;
		} else if (dependency.kind === "epoch" && dependency.family === "watched-methods") {
			dependencyMask |= 4;
		} else {
			throw new RangeError("program-image-codec: unsupported string-span dependency");
		}
	}
	let obligationMask = 0;
	for (const obligation of license.guard.obligations) {
		obligationMask |= obligation === "fallback" ? 1 : 2;
	}
	if (
		license.genericTwin !== "retained" ||
		license.materialization !== "on-demand" ||
		(dependencyMask !== 1 && dependencyMask !== 4) ||
		obligationMask !== 3
	) {
		throw new RangeError("program-image-codec: invalid string-span guard plan");
	}
	return { dependencyMask, obligationMask };
}

function stringMethodChainGuardMasks(
	license: Extract<VmRegion, { kind: "string-method-chain" }>["license"],
): { dependencyMask: number; obligationMask: number } {
	let dependencyMask = 0;
	for (const dependency of license.guard.dependencies) {
		if (dependency.kind === "world" && dependency.fact === "primordials.locked") {
			dependencyMask |= 1;
		} else if (dependency.kind === "epoch" && dependency.family === "watched-methods") {
			dependencyMask |= 4;
		} else {
			throw new RangeError(
				"program-image-codec: unsupported String method chain dependency",
			);
		}
	}
	let obligationMask = 0;
	for (const obligation of license.guard.obligations) {
		obligationMask |= obligation === "fallback" ? 1 : 2;
	}
	if (
		license.genericTwin !== "retained" ||
		license.materialization !== "none" ||
		license.admission.mode !== "capture" ||
		(dependencyMask !== 1 && dependencyMask !== 4) ||
		obligationMask !== 1
	) {
		throw new RangeError("program-image-codec: invalid String method chain guard plan");
	}
	return { dependencyMask, obligationMask };
}

function builtinCollectionCallChainGuardMasks(
	license: Extract<VmRegion, { kind: "builtin-collection-call-chain" }>["license"],
): { dependencyMask: number; obligationMask: number } {
	let dependencyMask = 0;
	for (const dependency of license.guard.dependencies) {
		if (dependency.kind === "world" && dependency.fact === "primordials.locked") {
			dependencyMask |= 1;
		} else if (dependency.kind === "epoch" && dependency.family === "watched-methods") {
			dependencyMask |= 4;
		} else {
			throw new RangeError(
				"program-image-codec: unsupported builtin collection chain dependency",
			);
		}
	}
	let obligationMask = 0;
	for (const obligation of license.guard.obligations) {
		obligationMask |= obligation === "fallback" ? 1 : 2;
	}
	if (
		license.genericTwin !== "retained" ||
		license.materialization !== "none" ||
		license.admission.mode !== "capture" ||
		(dependencyMask !== 1 && dependencyMask !== 4) ||
		obligationMask !== 1
	) {
		throw new RangeError("program-image-codec: invalid builtin collection chain guard");
	}
	return { dependencyMask, obligationMask };
}

function iteratorEntryPairGuardMasks(
	license: Extract<VmRegion, { kind: "iterator-entry-pair-virtualization" }>["license"],
): { dependencyMask: number; obligationMask: number } {
	let dependencyMask = 0;
	for (const dependency of license.guard.dependencies) {
		if (dependency.kind === "world" && dependency.fact === "primordials.locked") {
			dependencyMask |= 1;
		} else if (dependency.kind === "epoch" && dependency.family === "watched-methods") {
			dependencyMask |= 4;
		} else {
			throw new RangeError(
				"program-image-codec: unsupported iterator entry-pair dependency",
			);
		}
	}
	let obligationMask = 0;
	for (const obligation of license.guard.obligations) {
		obligationMask |= obligation === "fallback" ? 1 : 2;
	}
	if (
		license.genericTwin !== "retained" ||
		license.materialization !== "on-demand" ||
		license.admission.mode !== "capture" ||
		(dependencyMask !== 1 && dependencyMask !== 4) ||
		obligationMask !== 3
	) {
		throw new RangeError("program-image-codec: invalid iterator entry-pair guard");
	}
	return { dependencyMask, obligationMask };
}

function stackObjectPlanGuardMasks(
	license: Extract<VmRegion, { kind: "stack-object-plan" }>["license"],
): { dependencyMask: number; obligationMask: number } {
	let dependencyMask = 0;
	for (const dependency of license.guard.dependencies) {
		if (dependency.kind === "world" && dependency.fact === "primordials.locked") {
			dependencyMask |= 1;
		} else if (dependency.kind === "epoch" && dependency.family === "primitive-methods") {
			dependencyMask |= 2;
		} else {
			throw new RangeError("program-image-codec: unsupported stack-object dependency");
		}
	}
	let obligationMask = 0;
	for (const obligation of license.guard.obligations) {
		obligationMask |= obligation === "fallback" ? 1 : 2;
	}
	if (
		license.genericTwin !== "retained" ||
		(license.materialization !== "none" && license.materialization !== "on-demand") ||
		![0, 1, 2].includes(dependencyMask) ||
		obligationMask !== (license.materialization === "none" ? 1 : 3)
	) {
		throw new RangeError("program-image-codec: invalid stack-object guard plan");
	}
	return { dependencyMask, obligationMask };
}

const SEMANTIC_PROTECTOR_TAGS = {
	"primitive-methods": 1,
	"watched-methods": 2,
	"array-elements": 3,
} as const;

function semanticProtectorGuardMasks(fact: VmSemanticProtectorFact): {
	dependencyMask: number;
	obligationMask: number;
} {
	let dependencyMask = 0;
	for (const dependency of fact.guard.dependencies) {
		if (dependency.kind === "world" && dependency.fact === "primordials.locked") {
			dependencyMask |= 1;
		} else if (dependency.kind === "epoch" && dependency.family === fact.family) {
			dependencyMask |= 1 << SEMANTIC_PROTECTOR_TAGS[fact.family];
		} else {
			throw new RangeError(
				"program-image-codec: mismatched semantic protector dependency",
			);
		}
	}
	let obligationMask = 0;
	for (const obligation of fact.guard.obligations) {
		obligationMask |= obligation === "fallback" ? 1 : 2;
	}
	const epochMask = 1 << SEMANTIC_PROTECTOR_TAGS[fact.family];
	if ((dependencyMask !== 1 && dependencyMask !== epochMask) || obligationMask !== 1) {
		throw new RangeError("program-image-codec: invalid semantic protector fact");
	}
	return { dependencyMask, obligationMask };
}

export function serializeCompilerArtifact(
	image: ProgramImage,
	options: { debugInfo?: boolean } = {},
): Uint8Array {
	const writer = writeCompilerArtifactRuntime(image, options);
	writeCompilerArtifactNative(writer, image, options);
	return writer.finish();
}

/** Encode the compiler and runtime wires from one portable image body. */
export function serializeProgramImageArtifacts(
	image: ProgramImage,
	options: { debugInfo?: boolean } = {},
): { compilerWire: Uint8Array; runtimeWire: Uint8Array } {
	const writer = writeCompilerArtifactRuntime(image, options);
	const runtimeWire = copyRuntimeImageWire(writer);
	writeCompilerArtifactNative(writer, image, options);
	return { compilerWire: writer.finish(), runtimeWire };
}

function writeCompilerArtifactRuntime(
	image: ProgramImage,
	options: { debugInfo?: boolean },
): Writer {
	for (const [index, fn] of image.runtime.functions.entries()) {
		if (fn.closureCaptureOwners !== undefined)
			validateClosureCaptureOwners(
				fn.closureCaptureOwners,
				index,
				image.runtime.functions.length,
			);
		if (fn.closureCaptureValues !== undefined)
			validateClosureCaptureValues(
				fn.closureCaptureValues,
				index,
				image.runtime.functions,
			);
	}
	const writer = new Writer();
	writeRuntimeImage(
		writer,
		image.runtime,
		COMPILER_ARTIFACT_MAGIC,
		COMPILER_ARTIFACT_VERSION,
		options,
	);
	return writer;
}

function writeCompilerArtifactNative(
	writer: Writer,
	image: ProgramImage,
	options: { debugInfo?: boolean },
): void {
	const bodies = image.native.functions.map((fn) => fn.body);
	validateRuntimeImageMetadata({ ...image.runtime, functions: bodies });
	validateNativeBodyAbis(image.runtime.functions, bodies);
	writer.u32(bodies.length);
	for (const body of bodies)
		writeRuntimeFunction(writer, body, options.debugInfo !== false);
	writeCompilerArtifact(writer, { ...image.runtime, functions: bodies }, image);
	validateNativeProgramStorage(image.native, image.runtime.stringConstants);
}
function writeNativeStorage(w: Writer, storage: NativeStoragePlan | undefined): void {
	if (storage === undefined)
		throw new Error("Compiler artifact requires native storage plans");
	w.u8(storage.stackRoots === "conservative" ? 1 : 0);
	w.u8(storage.captures.ownsEnvironment ? 1 : 0);
	w.u8(storage.captures.initialization === "complete-layout" ? 1 : 0);
	w.i32Array([...storage.captures.layout]);
	w.u32(storage.captures.owners.length);
	for (const owner of storage.captures.owners) {
		w.i32(owner.ownerFunctionIndex);
		w.i32(owner.lookupIndex);
	}
	w.u32(storage.captures.copiedValues.length);
	for (const value of storage.captures.copiedValues) {
		w.i32(value.ownerFunctionIndex);
		w.i32(value.capturedIndex);
	}
	w.i32Array([...storage.captures.copiedClosureIps]);
	w.u32(storage.rootSlotCount);
	for (const values of [
		storage.rootRegisters,
		storage.rootSlots,
		storage.privateRegisters,
		storage.privateCallResultIps,
		storage.entryStableRootRegisters,
		storage.rootPublicationContinuations,
		storage.expressionIps,
		storage.definitionInitializedRegisters,
		storage.rematerializedConstantIps,
	])
		w.i32Array([...values]);
	w.u8(storage.numericWorker === undefined ? 0 : 1);
	if (storage.numericWorker !== undefined) {
		w.i32Array([...storage.numericWorker.expressionIps]);
		w.i32Array([...storage.numericWorker.definitionInitializedRegisters]);
		w.i32Array([...storage.numericWorker.rematerializedConstantIps]);
		w.i32Array([...storage.numericWorker.fallthroughJumpIps]);
		w.i32Array([...storage.numericWorker.pollingIps]);
	}
	w.u32(storage.propertyProjections.length);
	for (const plan of storage.propertyProjections) {
		w.i32(plan.id);
		w.i32(plan.object);
		w.u32(plan.loads.length);
		for (const load of plan.loads) {
			w.i32(load.ip);
			w.i32(load.icIndex);
		}
		w.u32(plan.steps.length);
		for (const step of plan.steps) {
			w.i32(step.ip);
			for (const operand of [step.left, step.right]) {
				w.u8(operand.kind === "load" ? 0 : operand.kind === "step" ? 1 : 2);
				w.i32(operand.kind === "register" ? operand.register : operand.index);
			}
		}
		w.i32Array([...plan.boxedRegisters]);
		w.i32Array([...plan.skippedIps]);
		w.i32Array([...plan.claimedIps]);
		w.i32Array([...plan.borrowedRegisters]);
		w.u8(0);
		w.i32(plan.terminalStore?.ip ?? -1);
	}
	w.u32(storage.propertyNumericUpdates.length);
	for (const plan of storage.propertyNumericUpdates) {
		w.i32(plan.id);
		w.i32(plan.loadIp);
		w.i32(plan.storeIp);
		w.i32(plan.operationIp);
		w.i32(plan.constantIp ?? -1);
		w.i32Array([...plan.claimedIps]);
		w.i32Array([...plan.borrowedRegisters]);
		w.u32(plan.materializations.length);
		for (const value of plan.materializations) {
			w.i32(value.ip);
			w.i32(value.register);
			w.u8(value.value === "old" ? 0 : 1);
		}
		w.u8(0);
		w.u8(plan.operation.kind === "unary" ? 0 : 1);
		w.u8(NATIVE_PROPERTY_UPDATE_OPERATORS.indexOf(plan.operation.operator));
		if (plan.operation.kind === "binary") {
			w.u8(plan.operation.propertyIsLeft ? 1 : 0);
			w.u8(plan.operation.right.kind === "literal" ? 0 : 1);
			if (plan.operation.right.kind === "literal") w.f64(plan.operation.right.value);
			else w.i32(plan.operation.right.register);
		}
	}
	w.u32(storage.propertyReadRegions.length);
	for (const plan of storage.propertyReadRegions) {
		w.i32(plan.id);
		w.i32(plan.object);
		w.i32(plan.endIp);
		w.u32(plan.loads.length);
		for (const load of plan.loads) {
			w.i32(load.ip);
			w.i32(load.icIndex);
		}
		w.i32Array([...plan.claimedIps]);
		w.i32Array([...plan.borrowedRegisters]);
		w.u8(0);
	}
	w.u32(storage.propertyReadPairs.length);
	for (const plan of storage.propertyReadPairs) {
		w.i32(plan.id);
		w.i32(plan.object);
		w.i32(plan.prototypeMember ?? -1);
		w.u32(plan.loads.length);
		for (const load of plan.loads) {
			w.i32(load.ip);
			w.i32(load.icIndex);
		}
		w.i32Array([...plan.claimedIps]);
		w.i32Array([...plan.borrowedRegisters]);
		w.u8(0);
	}
	w.u32(storage.numberRecordRegions.length);
	for (const plan of storage.numberRecordRegions) {
		w.i32(plan.id);
		w.i32(plan.object);
		w.i32(plan.exitIp);
		w.u32(plan.fields.length);
		for (const field of plan.fields) {
			w.i32(field.stringIndex);
			w.i32(field.icIndex);
			w.u8(field.stored ? 1 : 0);
		}
		w.i32Array([...plan.inputs]);
		w.i32Array([...plan.outputs]);
		w.i32Array([...plan.claimedIps]);
		w.i32Array([...plan.borrowedRegisters]);
		w.u8(0);
	}
	w.u32(storage.numericLoopRegions.length);
	for (const plan of storage.numericLoopRegions) {
		switch (plan.kind) {
			case "integer":
				w.u8(0);
				break;
			case "fixed-numeric":
				w.u8(1);
				break;
			case "array-iteration":
				w.u8(2);
				break;
			case "number-record":
				w.u8(3);
				w.i32(plan.storeIp);
				break;
		}
		if (plan.kind === "array-iteration") {
			w.i32(plan.initializeIp);
			w.i32(plan.iterator);
			w.u8(plan.privateColumns === true ? 1 : 0);
			w.i32Array([...(plan.columnsProducers ?? [])]);
			w.i32Array([...(plan.records ?? [])]);
			w.u8(plan.recordGraph === undefined ? 0 : 1);
			if (plan.recordGraph !== undefined) {
				w.u32(plan.recordGraph.references.length);
				for (const ref of plan.recordGraph.references) {
					w.i32(ref.register);
					w.i32(ref.field);
					w.u8(ref.nullable ? 1 : 0);
				}
				w.u32(plan.recordGraph.fields.length);
				for (const field of plan.recordGraph.fields) {
					w.i32(field.object);
					w.i32(field.instructionIp);
					w.u8(field.kind === "number" ? 0 : field.kind === "boolean" ? 1 : 2);
					w.u8(field.stored ? 1 : 0);
				}
			}
		}
		if (plan.kind === "fixed-numeric") {
			w.u32(plan.int32PrefixLength ?? 0);
			const counter = plan.counter;
			w.u8(counter === undefined ? 0 : 1);
			if (counter !== undefined) {
				w.i32(counter.index);
				w.i32(counter.bound);
				w.i32(counter.boundObject ?? -1);
				w.i32(counter.comparison);
				w.i32(counter.limitOffset);
				w.i32(counter.stride);
			}
			w.i32Array([...(plan.records ?? [])]);
			w.u32(plan.views.length);
			for (const view of plan.views) {
				w.i32(view.object);
				w.u8(view.writable ? 1 : 0);
				w.i32(view.minOffset);
				w.i32(view.maxOffset);
				w.u8(view.checked === true ? 1 : 0);
				w.u8(view.text === true ? 1 : 0);
				w.i32(view.byteScale ?? 0);
				// Zero is no lend; a lent view's tag is its array's index plus one.
				w.u8(view.lend === undefined ? 0 : FFI_VIEW_ARRAY_TAGS.indexOf(view.lend) + 1);
				w.u8(view.lentOnly === true ? 1 : 0);
				// Zero is no prediction; a predicted view's tag is its kind's plus one.
				w.u8(
					view.expectedKind === undefined
						? 0
						: taggedNumericTypedArrayKind(view.expectedKind) + 1,
				);
			}
			w.u32(plan.dataViewCalls?.length ?? 0);
			for (const call of plan.dataViewCalls ?? []) {
				w.i32(call.ip);
				w.u8(call.set ? 1 : 0);
				w.u8(DATA_VIEW_ACCESSOR_TYPES.indexOf(call.type));
			}
			w.i32Array([...(plan.foreignCalls ?? [])]);
		}
		w.i32(plan.id);
		w.i32(plan.entryIp);
		w.i32Array([...plan.inputs]);
		w.i32Array([...plan.carried]);
		w.u32(plan.exits.length);
		for (const exit of plan.exits) {
			w.i32(exit.targetIp);
			w.i32Array([...exit.outputs]);
		}
		w.i32Array([...plan.claimedIps]);
		w.i32Array([...plan.borrowedRegisters]);
		w.i32Array([...(plan.slotSites ?? [])]);
		w.i32Array([...(plan.invariantLoads ?? [])]);
		w.i32Array([...(plan.calleeGuards ?? [])]);
		w.i32Array([...(plan.builtinCalls ?? [])]);
		w.i32Array([...(plan.kept ?? [])]);
		w.i32Array([...(plan.elided ?? [])]);
		w.u8(0);
	}
	w.u32(storage.pairedArrayLoops.length);
	for (const plan of storage.pairedArrayLoops) {
		for (const value of [
			plan.id,
			plan.lengthLoadIp,
			plan.primaryLoadIp,
			plan.primaryObject,
			plan.secondaryLoadIp,
			plan.secondaryObject,
			plan.key,
		])
			w.i32(value);
		w.i32Array([...plan.claimedIps]);
		w.i32Array([...plan.borrowedRegisters]);
	}
	w.u8(storage.constructorInitialization === undefined ? 0 : 1);
	if (storage.constructorInitialization !== undefined) {
		const plan = storage.constructorInitialization;
		w.i32(plan.id);
		w.i32Array([...plan.stores]);
		w.i32Array([...plan.claimedIps]);
		w.i32Array([...plan.borrowedRegisters]);
	}
	w.u8(storage.privateFieldReserve === undefined ? 0 : 1);
	if (storage.privateFieldReserve !== undefined) {
		const plan = storage.privateFieldReserve;
		w.i32(plan.id);
		w.i32(plan.count);
		w.i32Array([...plan.claimedIps]);
		w.i32Array([...plan.borrowedRegisters]);
	}
	w.u8(storage.suspension === undefined ? 0 : 1);
	if (storage.suspension !== undefined) {
		const plan = storage.suspension;
		w.i32(plan.slotCount);
		w.i32Array([...plan.immediateAwaitCalls]);
		w.u8(plan.retainsReceiver ? 1 : 0);
		w.u32(plan.points.length);
		for (const point of plan.points) {
			w.i32(point.instructionIp);
			w.i32Array([...point.registers]);
			w.i32Array([...(point.replayIps ?? [])]);
			w.i32Array([...(point.skipRestoreSlots ?? [])]);
			w.i32Array([...(point.skipSaveSlots ?? [])]);
		}
	}
	w.i32Array([...storage.directHeapObjectIps]);
	w.u32(storage.stackObjects.length);
	for (const plan of storage.stackObjects) {
		w.i32(plan.allocationIp);
		w.u32(plan.slotRepresentations.length);
		for (const rep of plan.slotRepresentations)
			w.u8(["int32", "number", "boolean", "boxed", "string"].indexOf(rep));
	}
	w.u32(storage.callTransports.length);
	for (const plan of storage.callTransports) {
		w.i32(plan.instructionIp);
		w.u32(plan.targets.length);
		for (const target of plan.targets) {
			w.i32(target.functionIndex);
			w.i32(target.entryId);
			w.u32(target.arguments.length);
			for (const mode of target.arguments) w.u8(NATIVE_VALUE_CONVERSIONS.indexOf(mode));
			w.u8(
				["int32", "number", "boolean", "boxed", "string"].indexOf(
					target.resultRepresentation,
				),
			);
			w.u8(NATIVE_VALUE_CONVERSIONS.indexOf(target.result));
			w.u32(target.fields.length);
			for (const field of target.fields) {
				w.i32(field.slot);
				w.u8(NATIVE_VALUE_CONVERSIONS.indexOf(field.conversion));
			}
		}
	}
	w.u32(storage.callbackTransports.length);
	for (const plan of storage.callbackTransports) {
		w.i32(plan.instructionIp);
		w.i32(plan.functionIndex);
		w.i32(plan.entryId);
		w.i32(plan.argumentCount ?? -1);
		w.u32(plan.parameters.length);
		for (const rep of [...plan.parameters, plan.resultRepresentation])
			w.u8(["int32", "number", "boolean", "boxed", "string"].indexOf(rep));
		w.u8(plan.numericReduction === true ? 1 : 0);
	}
	w.u32(storage.arrayPresence.length);
	for (const plan of storage.arrayPresence) {
		w.i32(plan.membershipIp);
		w.i32(plan.loadIp);
		w.i32Array([...plan.claimedIps]);
		w.i32Array([...plan.borrowedRegisters]);
	}
	w.u32(storage.arrayPairDestructure.length);
	for (const plan of storage.arrayPairDestructure) {
		for (const key of [
			"regionIndex",
			"initializeIp",
			"firstStepIp",
			"secondStepIp",
			"closeIp",
			"continuationIp",
		] as const)
			w.i32(plan[key]);
		w.i32Array([...plan.claimedIps]);
		w.i32Array([...plan.borrowedRegisters]);
	}
	w.u32(storage.literalPropertyDefinitions.length);
	for (const plan of storage.literalPropertyDefinitions) {
		w.i32(plan.instructionIp);
		w.i32(plan.stringIndex);
	}
	w.u32(storage.mathCalls.length);
	for (const plan of storage.mathCalls) {
		w.i32(plan.instructionIp);
		w.u8(
			(VM_GUARDED_BUILTIN_OPERATIONS as ReadonlyArray<string>).indexOf(plan.operation),
		);
		w.u8(plan.arity);
	}
	w.u32(storage.numberPredicates.length);
	for (const plan of storage.numberPredicates) {
		w.i32(plan.instructionIp);
		w.u8(NATIVE_NUMBER_PREDICATE_MODES.indexOf(plan.mode));
	}
	w.u32(storage.spanContinuations.length);
	for (const plan of storage.spanContinuations) {
		w.i32(plan.producerIp);
		w.u8(["split", "regexp", "range"].indexOf(plan.sourceKind));
		w.u8(
			plan.rangeOperation === undefined
				? 0
				: CORE_STRING_SPAN_RANGE_METHODS.indexOf(plan.rangeOperation) + 1,
		);
		w.i32(plan.sourceCallIp);
		w.i32Array([...plan.claimedIps]);
		w.i32Array([...plan.borrowedRegisters]);
		w.u32(plan.consumers.length);
		for (const consumer of plan.consumers) {
			w.i32(consumer.ip);
			w.i32(consumer.value);
			w.u8(
				[
					"length",
					"equal",
					"number",
					"parseInt",
					"parseFloat",
					"isFinite",
					"isNaN",
					"materialize",
					"replaceProperty",
					"replaceCall",
					"replaceAllProperty",
					"replaceAllCall",
					"concatProperty",
					"concatCall",
					"repeatProperty",
					"repeatCall",
					"padStartProperty",
					"padStartCall",
					"padEndProperty",
					"padEndCall",
					"toLowerCaseProperty",
					"toLowerCaseCall",
					"toUpperCaseProperty",
					"toUpperCaseCall",
					"normalizeProperty",
					"normalizeCall",
					"localeCompareProperty",
					"localeCompareCall",
					"localeComparePrepared",
					"toLocaleLowerCaseProperty",
					"toLocaleLowerCaseCall",
					"toLocaleUpperCaseProperty",
					"toLocaleUpperCaseCall",
					"isWellFormedProperty",
					"isWellFormedCall",
					"toWellFormedProperty",
					"toWellFormedCall",
					"charCodeAtProperty",
					"charCodeAtCall",
					"codePointAtProperty",
					"codePointAtCall",
					"charAtProperty",
					"charAtCall",
					"atProperty",
					"indexOfProperty",
					"lastIndexOfProperty",
					"includesProperty",
					"startsWithProperty",
					"endsWithProperty",
					"atCall",
					"indexOfCall",
					"lastIndexOfCall",
					"includesCall",
					"startsWithCall",
					"endsWithCall",
					"rangeProperty",
					"rangeCall",
				].indexOf(consumer.kind),
			);
		}
	}
	w.u32(storage.arrayInitializations.length);
	for (const plan of storage.arrayInitializations) {
		w.i32(plan.allocationIp);
		w.u8(plan.mode === "prepared" ? 0 : 1);
		w.i32Array([...plan.stores]);
		w.i32Array([...plan.values]);
		w.i32Array([...plan.claimedIps]);
		w.i32Array([...plan.borrowedRegisters]);
	}
	w.u32(storage.mapEntries.length);
	for (const plan of storage.mapEntries) {
		w.i32(plan.getIp);
		w.i32(plan.setIp);
		w.i32Array([...plan.claimedIps]);
		w.i32Array([...plan.borrowedRegisters]);
	}
	w.u32(storage.objectEnumerationSnapshots.length);
	for (const plan of storage.objectEnumerationSnapshots) {
		w.i32(plan.callIp);
		w.u8(NATIVE_ENUMERATION_SNAPSHOT_KINDS.indexOf(plan.kind));
		w.i32Array([...plan.lengthIps]);
		w.i32Array([...plan.elementIps]);
		w.u32(plan.entryProjections.length);
		for (const projection of plan.entryProjections) {
			w.i32(projection.elementIp);
			w.u32(projection.fields.length);
			for (const field of projection.fields) {
				w.i32(field.ip);
				w.u8(field.field);
			}
		}
		w.i32Array([...plan.claimedIps]);
		w.i32Array([...plan.borrowedRegisters]);
	}
	w.u32(storage.stringTransforms.length);
	for (const plan of storage.stringTransforms) {
		w.i32(plan.instructionIp);
		w.u8(NATIVE_STRING_TRANSFORM_KINDS.indexOf(plan.kind));
		w.u8(plan.receiver === "string" ? 0 : 1);
		switch (plan.kind) {
			case "html":
				w.u8(NATIVE_STRING_HTML_TAGS.indexOf(plan.tag));
				w.u8(
					plan.attribute === undefined
						? 0
						: NATIVE_STRING_HTML_ATTRIBUTES.indexOf(plan.attribute) + 1,
				);
				break;
			case "trim":
				w.u8(plan.start ? 1 : 0);
				w.u8(plan.end ? 1 : 0);
				break;
			case "normalize":
				w.u8(NATIVE_STRING_NORMALIZATION_FORMS.indexOf(plan.form));
				break;
			case "case":
				w.u8(plan.upper ? 1 : 0);
				w.u8(NATIVE_STRING_CASE_LOCALES.indexOf(plan.locale));
				break;
		}
	}
	w.u8(storage.controlFlow === undefined ? 0 : 1);
	if (storage.controlFlow !== undefined) {
		w.u32(storage.controlFlow.branches.length);
		for (const branch of storage.controlFlow.branches) {
			w.i32(branch.instructionIp);
			w.i32(branch.targetIp);
		}
		w.i32Array([...storage.controlFlow.unreachableIps]);
	}
	w.i32Array([...storage.elidedPureIps]);
	w.i32Array([...storage.unusedRegisters]);
	w.u32(storage.stringComparisons.length);
	for (const comparison of storage.stringComparisons) {
		w.i32(comparison.instructionIp);
		w.i32(comparison.operand);
		w.i32(comparison.length);
		w.u8(comparison.kind === "boxed" ? 0 : comparison.kind === "strings" ? 1 : 2);
	}
}

function writeIntegerRanges(
	w: Writer,
	ranges: ReadonlyArray<CompilerIntegerRange | undefined> | undefined,
): void {
	w.u32(ranges?.length ?? 0);
	for (const range of ranges ?? []) {
		if (range === undefined) w.u8(0);
		else if (compilerIntegerRangesEqual(range, COMPILER_INT32_RANGE)) w.u8(1);
		else if (compilerIntegerRangesEqual(range, COMPILER_UINT32_RANGE)) w.u8(2);
		else {
			w.u8(3);
			w.f64(range.minimum);
			w.f64(range.maximum);
		}
	}
}

function readIntegerRanges(
	r: Reader,
): ReadonlyArray<CompilerIntegerRange | undefined> | undefined {
	const count = r.count(1);
	if (count === 0) return undefined;
	return Array.from({ length: count }, () => {
		const tag = r.u8();
		if (tag === 0) return undefined;
		if (tag === 1) return COMPILER_INT32_RANGE;
		if (tag === 2) return COMPILER_UINT32_RANGE;
		if (tag !== 3) throw new RangeError("program-image-codec: invalid integer range tag");
		const range: CompilerIntegerRange = {
			minimum: r.f64(),
			maximum: r.f64(),
			exactSafeIntegers: true,
			excludesNegativeZero: true,
		};
		if (!compilerIntegerRangeIsValid(range))
			throw new RangeError("program-image-codec: invalid integer range");
		return range;
	});
}

function readNativeStorage(r: Reader): NativeStoragePlan {
	const conservativeStackRoots = r.u8();
	if (conservativeStackRoots > 1) throw new RangeError("Invalid native stack-root mode");
	const ownsEnvironment = r.u8();
	const initialization = r.u8();
	if (ownsEnvironment > 1 || initialization > 1)
		throw new RangeError("Invalid native capture access selection");
	const captures: NativeCaptureAccessPlan = {
		ownsEnvironment: ownsEnvironment === 1,
		initialization: initialization === 1 ? "complete-layout" : "lookup",
		layout: r.i32Array(),
		owners: Array.from({ length: r.count(2) }, () => ({
			ownerFunctionIndex: r.i32(),
			lookupIndex: r.i32(),
		})),
		copiedValues: Array.from({ length: r.count(2) }, () => ({
			ownerFunctionIndex: r.i32(),
			capturedIndex: r.i32(),
		})),
		copiedClosureIps: r.i32Array(),
		fallback: "owner-lookup",
	};
	const storage = {
		stackRoots:
			conservativeStackRoots === 1 ? ("conservative" as const) : ("precise" as const),
		captures,
		rootSlotCount: r.u32(),
		rootRegisters: r.i32Array(),
		rootSlots: r.i32Array(),
		privateRegisters: r.i32Array(),
		privateCallResultIps: r.i32Array(),
		entryStableRootRegisters: r.i32Array(),
		rootPublicationContinuations: r.i32Array(),
		expressionIps: r.i32Array(),
		definitionInitializedRegisters: r.i32Array(),
		rematerializedConstantIps: r.i32Array(),
	};
	const numericWorker = r.u8();
	if (numericWorker > 1) throw new RangeError("Invalid native numeric worker selection");
	const worker =
		numericWorker === 0
			? undefined
			: {
					expressionIps: r.i32Array(),
					definitionInitializedRegisters: r.i32Array(),
					rematerializedConstantIps: r.i32Array(),
					fallthroughJumpIps: r.i32Array(),
					pollingIps: r.i32Array(),
				};
	const propertyProjections: Array<NativePropertyProjectionPlan> = [];
	const count = r.count(10);
	for (let index = 0; index < count; index++) {
		const id = r.i32();
		const object = r.i32();
		const loads = Array.from({ length: r.count(2) }, () => ({
			ip: r.i32(),
			icIndex: r.i32(),
		}));
		const operand = (): NativePropertyProjectionOperand => {
			const tag = r.u8();
			const value = r.i32();
			if (tag > 2) throw new RangeError("Invalid native projection operand");
			return tag === 2
				? { kind: "register", register: value }
				: { kind: tag === 0 ? "load" : "step", index: value };
		};
		const steps = Array.from({ length: r.count(5) }, () => ({
			ip: r.i32(),
			left: operand(),
			right: operand(),
		}));
		const boxedRegisters = r.i32Array();
		const skippedIps = r.i32Array();
		const claimedIps = r.i32Array();
		const borrowedRegisters = r.i32Array();
		if (r.u8() !== 0) throw new RangeError("Invalid native projection fallback");
		const storeIp = r.i32();
		if (storeIp < -1) throw new RangeError("Invalid native projection terminal store");
		propertyProjections.push({
			id,
			object,
			loads,
			steps,
			boxedRegisters,
			skippedIps,
			claimedIps,
			borrowedRegisters,
			fallback: "original-instructions",
			...(storeIp < 0 ? {} : { terminalStore: { ip: storeIp } }),
		});
	}
	const propertyNumericUpdates: Array<NativePropertyNumericUpdatePlan> = [];
	for (let i = 0, count = r.count(10); i < count; i++) {
		const id = r.i32(),
			loadIp = r.i32(),
			storeIp = r.i32(),
			operationIp = r.i32(),
			constantIp = r.i32();
		if (constantIp < -1) throw new RangeError("Invalid native update constant");
		const claimedIps = r.i32Array(),
			borrowedRegisters = r.i32Array();
		const materializations = Array.from({ length: r.count(3) }, () => {
			const ip = r.i32(),
				register = r.i32(),
				tag = r.u8();
			if (tag > 1) throw new RangeError("Invalid native update materialization");
			return { ip, register, value: tag === 0 ? ("old" as const) : ("new" as const) };
		});
		if (r.u8() !== 0) throw new RangeError("Invalid native update fallback");
		const kind = r.u8(),
			operator = NATIVE_PROPERTY_UPDATE_OPERATORS[r.u8()];
		if (operator === undefined) throw new RangeError("Invalid native update operator");
		let operation: NativePropertyNumericUpdatePlan["operation"];
		if (kind === 0) {
			if (operator !== "increment" && operator !== "decrement")
				throw new RangeError("Invalid native update unary operation");
			operation = { kind: "unary", operator };
		} else if (kind === 1) {
			const left = r.u8(),
				right = r.u8();
			if (left > 1 || right > 1) throw new RangeError("Invalid native update operand");
			operation = {
				kind: "binary",
				operator,
				propertyIsLeft: left === 1,
				right:
					right === 0
						? { kind: "literal", value: r.f64() }
						: { kind: "register", register: r.i32() },
			};
		} else throw new RangeError("Invalid native update operation");
		propertyNumericUpdates.push({
			id,
			loadIp,
			storeIp,
			operationIp,
			...(constantIp < 0 ? {} : { constantIp }),
			claimedIps,
			borrowedRegisters,
			materializations,
			operation,
			fallback: "original-instructions",
		});
	}

	const propertyReadRegions: Array<NativePropertyReadRegionPlan> = [];
	for (let i = 0, count = r.count(7); i < count; i++) {
		const id = r.i32(),
			object = r.i32(),
			endIp = r.i32();
		const loads = Array.from({ length: r.count(2) }, () => ({
			ip: r.i32(),
			icIndex: r.i32(),
		}));
		const claimedIps = r.i32Array(),
			borrowedRegisters = r.i32Array();
		if (r.u8() !== 0) throw new RangeError("Invalid native read region continuation");
		propertyReadRegions.push({
			id,
			object,
			endIp,
			loads,
			claimedIps,
			borrowedRegisters,
			continuation: "remaining-instructions",
		});
	}

	const propertyReadPairs: Array<NativePropertyReadPairPlan> = [];
	for (let i = 0, count = r.count(6); i < count; i++) {
		const id = r.i32(),
			object = r.i32(),
			prototypeMember = r.i32();
		if (prototypeMember < -1) throw new RangeError("Invalid prototype member name");
		const loads = Array.from({ length: r.count(2) }, () => ({
			ip: r.i32(),
			icIndex: r.i32(),
		}));
		const claimedIps = r.i32Array(),
			borrowedRegisters = r.i32Array();
		if (r.u8() !== 0) throw new RangeError("Invalid native read pair fallback");
		propertyReadPairs.push({
			id,
			object,
			...(prototypeMember < 0 ? {} : { prototypeMember }),
			loads,
			claimedIps,
			borrowedRegisters,
			fallback: "original-instructions",
		});
	}
	const numberRecordRegions: Array<NativeNumberRecordRegionPlan> = [];
	for (let i = 0, count = r.count(9); i < count; i++) {
		const id = r.i32(),
			object = r.i32(),
			exitIp = r.i32();
		const fields = Array.from({ length: r.count(3) }, () => {
			const stringIndex = r.i32(),
				icIndex = r.i32(),
				stored = r.u8();
			if (stored > 1) throw new RangeError("Invalid native number record field");
			return { stringIndex, icIndex, stored: stored === 1 };
		});
		const inputs = r.i32Array(),
			outputs = r.i32Array(),
			claimedIps = r.i32Array(),
			borrowedRegisters = r.i32Array();
		if (r.u8() !== 0) throw new RangeError("Invalid native number record fallback");
		numberRecordRegions.push({
			id,
			object,
			exitIp,
			fields,
			inputs,
			outputs,
			claimedIps,
			borrowedRegisters,
			fallback: "original-instructions",
		});
	}
	const numericLoopRegions: Array<NativeNumericLoopRegionPlan> = [];
	// The integer variant carries only the kind tag before the shared fields.
	for (let i = 0, count = r.count(13); i < count; i++) {
		const kindTag = r.u8();
		if (kindTag > 3) throw new RangeError("Invalid native numeric loop kind");
		const simpleStorage =
			kindTag === 0
				? { kind: "integer" as const }
				: kindTag === 3
					? { kind: "number-record" as const, storeIp: r.i32() }
					: undefined;
		const storage =
			simpleStorage !== undefined
				? simpleStorage
				: kindTag === 2
					? (() => {
							const initializeIp = r.i32(),
								iterator = r.i32(),
								privateColumns = r.u8(),
								columnsProducers = r.i32Array(),
								records = r.i32Array();
							const graphTag = r.u8();
							if (
								graphTag > 1 ||
								privateColumns > 1 ||
								(columnsProducers.length > 0 &&
									(privateColumns === 0 ||
										columnsProducers.length > 4 ||
										new Set(columnsProducers).size !== columnsProducers.length ||
										columnsProducers.some((ip) => ip < 0)))
							)
								throw new RangeError("Invalid record iteration graph");
							const recordGraph =
								graphTag === 0
									? undefined
									: {
											references: Array.from({ length: r.count(3) }, () => {
												const register = r.i32(),
													field = r.i32(),
													nullable = r.u8();
												if (nullable > 1)
													throw new RangeError("Invalid record iteration reference");
												return { register, field, nullable: nullable === 1 };
											}),
											fields: Array.from({ length: r.count(4) }, () => {
												const object = r.i32(),
													instructionIp = r.i32(),
													kind = r.u8(),
													stored = r.u8();
												if (kind > 2 || stored > 1)
													throw new RangeError("Invalid record iteration field");
												return {
													object,
													instructionIp,
													kind:
														kind === 0
															? ("number" as const)
															: kind === 1
																? ("boolean" as const)
																: ("reference" as const),
													stored: stored === 1,
												};
											}),
										};
							return {
								kind: "array-iteration" as const,
								initializeIp,
								iterator,
								...(privateColumns === 1 ? { privateColumns: true as const } : {}),
								...(columnsProducers.length === 0 ? {} : { columnsProducers }),
								...(records.length === 0 ? {} : { records }),
								...(recordGraph === undefined ? {} : { recordGraph }),
							};
						})()
					: (() => {
							const int32PrefixLength = r.u32();
							const counted = r.u8();
							if (counted > 1) throw new RangeError("Invalid numeric loop counter");
							const counter =
								counted === 0
									? undefined
									: (() => {
											const index = r.i32(),
												bound = r.i32(),
												boundObject = r.i32();
											return {
												index,
												bound,
												...(boundObject === -1 ? {} : { boundObject }),
												comparison: r.i32(),
												limitOffset: r.i32(),
												stride: r.i32(),
											};
										})();
							const records = r.i32Array();
							const storage = {
								kind: "fixed-numeric" as const,
								...(int32PrefixLength === 0 ? {} : { int32PrefixLength }),
								...(counter === undefined ? {} : { counter }),
								...(records.length === 0 ? {} : { records }),
								views: Array.from({ length: r.count(10) }, () => {
									const object = r.i32(),
										writable = r.u8();
									if (writable > 1) throw new RangeError("Invalid numeric loop view");
									const minOffset = r.i32(),
										maxOffset = r.i32(),
										checked = r.u8(),
										text = r.u8(),
										byteScale = r.i32(),
										lendTag = r.u8(),
										lentOnly = r.u8(),
										expectedTag = r.u8();
									const lend =
										lendTag === 0 ? undefined : FFI_VIEW_ARRAY_TAGS[lendTag - 1];
									if (
										checked > 1 ||
										text > 1 ||
										byteScale < 0 ||
										(lendTag !== 0 && lend === undefined) ||
										lentOnly > (lend === undefined ? 0 : 1)
									)
										throw new RangeError("Invalid numeric loop view");
									return {
										object,
										writable: writable === 1,
										minOffset,
										maxOffset,
										...(checked === 1 ? { checked: true as const } : {}),
										...(text === 1 ? { text: true as const } : {}),
										...(byteScale === 0 ? {} : { byteScale }),
										...(lend === undefined ? {} : { lend }),
										...(lentOnly === 1 ? { lentOnly: true as const } : {}),
										...(expectedTag === 0
											? {}
											: {
													expectedKind: numericTypedArrayKindFromTag(expectedTag - 1),
												}),
									};
								}),
							};
							const dataViewCalls = Array.from({ length: r.count(3) }, () => {
								const ip = r.i32(),
									set = r.u8(),
									type = DATA_VIEW_ACCESSOR_TYPES[r.u8()];
								if (set > 1 || type === undefined)
									throw new RangeError("Invalid numeric loop DataView call");
								return { ip, set: set === 1, type };
							});
							const foreignCalls = r.i32Array();
							return {
								...storage,
								...(dataViewCalls.length === 0 ? {} : { dataViewCalls }),
								...(foreignCalls.length === 0 ? {} : { foreignCalls }),
							};
						})();
		const id = r.i32(),
			entryIp = r.i32(),
			inputs = r.i32Array(),
			carried = r.i32Array();
		const exits = Array.from({ length: r.count(2) }, () => {
			const targetIp = r.i32();
			return { targetIp, outputs: r.i32Array() };
		});
		const claimedIps = r.i32Array(),
			borrowedRegisters = r.i32Array(),
			slotSites = r.i32Array(),
			invariantLoads = r.i32Array(),
			calleeGuards = r.i32Array(),
			builtinCalls = r.i32Array(),
			kept = r.i32Array(),
			elided = r.i32Array();
		if (r.u8() !== 0) throw new RangeError("Invalid native integer loop fallback");
		numericLoopRegions.push({
			...storage,
			id,
			entryIp,
			inputs,
			carried,
			exits,
			claimedIps,
			borrowedRegisters,
			fallback: "original-instructions",
			...(slotSites.length === 0 ? {} : { slotSites }),
			...(invariantLoads.length === 0 ? {} : { invariantLoads }),
			...(calleeGuards.length === 0 ? {} : { calleeGuards }),
			...(builtinCalls.length === 0 ? {} : { builtinCalls }),
			...(kept.length === 0 ? {} : { kept }),
			...(elided.length === 0 ? {} : { elided }),
		});
	}
	const pairedArrayLoops: Array<NativePairedArrayLoopPlan> = Array.from(
		{ length: r.count(9) },
		() => ({
			id: r.i32(),
			lengthLoadIp: r.i32(),
			primaryLoadIp: r.i32(),
			primaryObject: r.i32(),
			secondaryLoadIp: r.i32(),
			secondaryObject: r.i32(),
			key: r.i32(),
			claimedIps: r.i32Array(),
			borrowedRegisters: r.i32Array(),
		}),
	);
	const constructorTag = r.u8();
	if (constructorTag > 1)
		throw new RangeError("Invalid native constructor initialization tag");
	const constructorInitialization: NativeConstructorInitializationPlan | undefined =
		constructorTag === 0
			? undefined
			: {
					id: r.i32(),
					stores: r.i32Array(),
					claimedIps: r.i32Array(),
					borrowedRegisters: r.i32Array(),
				};
	const privateTag = r.u8();
	if (privateTag > 1) throw new RangeError("Invalid native private field reserve tag");
	const privateFieldReserve: NativePrivateFieldReservePlan | undefined =
		privateTag === 0
			? undefined
			: {
					id: r.i32(),
					count: r.i32(),
					claimedIps: r.i32Array(),
					borrowedRegisters: r.i32Array(),
				};
	const suspensionTag = r.u8();
	if (suspensionTag > 1) throw new RangeError("Invalid native suspension plan tag");
	let suspension: NativeSuspensionPlan | undefined;
	if (suspensionTag === 1) {
		const slotCount = r.i32();
		const immediateAwaitCalls = r.i32Array();
		const receiverTag = r.u8();
		if (receiverTag > 1) throw new RangeError("Invalid native suspension receiver tag");
		const points = Array.from({ length: r.count(5) }, () => {
			const instructionIp = r.i32();
			const registers = r.i32Array();
			const replayIps = r.i32Array();
			const skipRestoreSlots = r.i32Array();
			const skipSaveSlots = r.i32Array();
			return {
				instructionIp,
				registers,
				...(replayIps.length === 0 ? {} : { replayIps }),
				...(skipRestoreSlots.length === 0 ? {} : { skipRestoreSlots }),
				...(skipSaveSlots.length === 0 ? {} : { skipSaveSlots }),
			};
		});
		suspension = {
			points,
			immediateAwaitCalls,
			slotCount,
			retainsReceiver: receiverTag === 1,
		};
	}
	const directHeapObjectIps = r.i32Array();
	const stackObjects: Array<NativeStackObjectStoragePlan> = Array.from(
		{ length: r.count(2) },
		() => ({
			allocationIp: r.i32(),
			slotRepresentations: Array.from({ length: r.count(1) }, () => {
				const rep = (["int32", "number", "boolean", "boxed", "string"] as const)[r.u8()];
				if (rep === undefined)
					throw new RangeError("Invalid native stack field representation");
				return rep;
			}),
		}),
	);
	const readConversion = () => {
		const mode = NATIVE_VALUE_CONVERSIONS[r.u8()];
		if (mode === undefined) throw new RangeError("Invalid native call conversion");
		return mode;
	};
	const callTransports: Array<NativeCallTransportPlan> = Array.from(
		{ length: r.count(2) },
		() => ({
			instructionIp: r.i32(),
			targets: Array.from({ length: r.count(6) }, () => {
				const functionIndex = r.i32(),
					entryId = r.i32();
				const arguments_ = Array.from({ length: r.count(1) }, readConversion);
				const resultRepresentation = (
					["int32", "number", "boolean", "boxed", "string"] as const
				)[r.u8()];
				if (resultRepresentation === undefined)
					throw new RangeError("Invalid native call result representation");
				return {
					functionIndex,
					entryId,
					arguments: arguments_,
					resultRepresentation,
					result: readConversion(),
					fields: Array.from({ length: r.count(2) }, () => ({
						slot: r.i32(),
						conversion: readConversion(),
					})),
				};
			}),
		}),
	);

	const readCallbackRepresentation = () => {
		const rep = (["int32", "number", "boolean", "boxed", "string"] as const)[r.u8()];
		if (rep === undefined) throw new RangeError("Invalid native callback representation");
		return rep;
	};
	const callbackTransports: Array<NativeCallbackTransportPlan> = Array.from(
		{ length: r.count(7) },
		() => {
			const instructionIp = r.i32(),
				functionIndex = r.i32(),
				entryId = r.i32();
			const argumentCount = r.i32();
			if (argumentCount < -1)
				throw new RangeError("Invalid native callback argument count");
			const parameters = Array.from({ length: r.count(1) }, readCallbackRepresentation);
			const resultRepresentation = readCallbackRepresentation();
			const numericReduction = r.u8();
			if (numericReduction > 1) throw new RangeError("Invalid native numeric reduction");
			return {
				instructionIp,
				functionIndex,
				entryId,
				...(argumentCount < 0 ? {} : { argumentCount }),
				parameters,
				resultRepresentation,
				...(numericReduction === 1 ? { numericReduction: true as const } : {}),
			};
		},
	);
	const arrayPresence: Array<NativeArrayPresencePlan> = Array.from(
		{ length: r.count(4) },
		() => ({
			membershipIp: r.i32(),
			loadIp: r.i32(),
			claimedIps: r.i32Array(),
			borrowedRegisters: r.i32Array(),
			fallback: "original-instructions",
		}),
	);
	const arrayPairDestructure: Array<NativeArrayPairDestructurePlan> = Array.from(
		{ length: r.count(8) },
		() => ({
			regionIndex: r.i32(),
			initializeIp: r.i32(),
			firstStepIp: r.i32(),
			secondStepIp: r.i32(),
			closeIp: r.i32(),
			continuationIp: r.i32(),
			claimedIps: r.i32Array(),
			borrowedRegisters: r.i32Array(),
			fallback: "original-iterator-protocol",
		}),
	);
	const literalPropertyDefinitions: Array<NativeLiteralPropertyDefinitionPlan> =
		Array.from({ length: r.count(2) }, () => ({
			instructionIp: r.i32(),
			stringIndex: r.i32(),
		}));
	const mathCalls: Array<NativeMathCallPlan> = Array.from({ length: r.count(3) }, () => {
		const instructionIp = r.i32(),
			operation = VM_GUARDED_BUILTIN_OPERATIONS[r.u8()],
			arity = r.u8();
		if (operation === undefined || (arity !== 1 && arity !== 2))
			throw new Error("program-image-codec: invalid Math call plan");
		return {
			instructionIp,
			operation,
			arity,
		};
	});
	const numberPredicates: Array<NativeNumberPredicatePlan> = Array.from(
		{ length: r.count(2) },
		() => {
			const instructionIp = r.i32();
			const mode = NATIVE_NUMBER_PREDICATE_MODES[r.u8()];
			if (mode === undefined)
				throw new RangeError("Invalid native Number predicate mode");
			return { instructionIp, mode };
		},
	);
	const spanContinuations = Array.from({ length: r.count(7) }, () => {
		const producerIp = r.i32();
		const sourceKind = (["split", "regexp", "range"] as const)[r.u8()];
		const rangeKind = r.u8();
		if (rangeKind > CORE_STRING_SPAN_RANGE_METHODS.length)
			throw new RangeError("Invalid span range operation");
		const rangeOperation =
			rangeKind === 0 ? undefined : CORE_STRING_SPAN_RANGE_METHODS[rangeKind - 1]!;
		if (sourceKind === undefined)
			throw new RangeError("Invalid span continuation source");
		return {
			producerIp,
			sourceKind,
			...(rangeOperation === undefined ? {} : { rangeOperation }),
			sourceCallIp: r.i32(),
			claimedIps: r.i32Array(),
			borrowedRegisters: r.i32Array(),
			consumers: Array.from({ length: r.count(3) }, () => {
				const ip = r.i32(),
					value = r.i32(),
					kind = (
						[
							"length",
							"equal",
							"number",
							"parseInt",
							"parseFloat",
							"isFinite",
							"isNaN",
							"materialize",
							"replaceProperty",
							"replaceCall",
							"replaceAllProperty",
							"replaceAllCall",
							"concatProperty",
							"concatCall",
							"repeatProperty",
							"repeatCall",
							"padStartProperty",
							"padStartCall",
							"padEndProperty",
							"padEndCall",
							"toLowerCaseProperty",
							"toLowerCaseCall",
							"toUpperCaseProperty",
							"toUpperCaseCall",
							"normalizeProperty",
							"normalizeCall",
							"localeCompareProperty",
							"localeCompareCall",
							"localeComparePrepared",
							"toLocaleLowerCaseProperty",
							"toLocaleLowerCaseCall",
							"toLocaleUpperCaseProperty",
							"toLocaleUpperCaseCall",
							"isWellFormedProperty",
							"isWellFormedCall",
							"toWellFormedProperty",
							"toWellFormedCall",
							"charCodeAtProperty",
							"charCodeAtCall",
							"codePointAtProperty",
							"codePointAtCall",
							"charAtProperty",
							"charAtCall",
							"atProperty",
							"indexOfProperty",
							"lastIndexOfProperty",
							"includesProperty",
							"startsWithProperty",
							"endsWithProperty",
							"atCall",
							"indexOfCall",
							"lastIndexOfCall",
							"includesCall",
							"startsWithCall",
							"endsWithCall",
							"rangeProperty",
							"rangeCall",
						] as const
					)[r.u8()];
				if (kind === undefined)
					throw new RangeError("Invalid span continuation consumer");
				return { ip, value, kind };
			}),
		};
	});
	const arrayInitializations = Array.from({ length: r.count(6) }, () => {
		const allocationIp = r.i32();
		const mode = (["prepared", "incremental"] as const)[r.u8()];
		if (mode === undefined) throw new RangeError("Invalid Array initialization mode");
		return {
			allocationIp,
			mode,
			stores: r.i32Array(),
			values: r.i32Array(),
			claimedIps: r.i32Array(),
			borrowedRegisters: r.i32Array(),
		};
	});
	const mapEntries = Array.from({ length: r.count(4) }, () => ({
		getIp: r.i32(),
		setIp: r.i32(),
		claimedIps: r.i32Array(),
		borrowedRegisters: r.i32Array(),
	}));
	const objectEnumerationSnapshots = Array.from({ length: r.count(7) }, () => {
		const callIp = r.i32();
		const kind = NATIVE_ENUMERATION_SNAPSHOT_KINDS[r.u8()];
		if (kind === undefined)
			throw new RangeError("Invalid native Object enumeration snapshot kind");
		const lengthIps = r.i32Array(),
			elementIps = r.i32Array(),
			projectionCount = r.count(4);
		if (projectionCount > 1)
			throw new RangeError("Invalid native enumeration pair projection count");
		const entryProjections = Array.from({ length: projectionCount }, () => {
			const elementIp = r.i32(),
				fieldCount = r.count(2);
			if (fieldCount === 0 || fieldCount > NATIVE_ENUMERATION_ENTRY_FIELD_CAPACITY)
				throw new RangeError("Invalid native enumeration pair field count");
			const fields = Array.from({ length: fieldCount }, () => {
				const ip = r.i32(),
					field = r.u8();
				if (field > 1) throw new RangeError("Invalid native enumeration pair field");
				return { ip, field: field as 0 | 1 };
			});
			return { elementIp, fields };
		});
		return {
			callIp,
			kind,
			lengthIps,
			elementIps,
			entryProjections,
			claimedIps: r.i32Array(),
			borrowedRegisters: r.i32Array(),
			fallback: "original-instructions" as const,
		};
	});
	const stringTransforms: Array<NativeStringTransformPlan> = Array.from(
		{ length: r.count(3) },
		() => {
			const instructionIp = r.i32(),
				kind = NATIVE_STRING_TRANSFORM_KINDS[r.u8()],
				receiver = r.u8();
			if (kind === undefined || receiver > 1)
				throw new RangeError("Invalid native String transform selection");
			const site = {
				instructionIp,
				receiver: receiver === 0 ? ("string" as const) : ("guarded" as const),
				fallback: "original-call" as const,
			};
			const flag = () => {
				const value = r.u8();
				if (value > 1) throw new RangeError("Invalid native String transform flag");
				return value === 1;
			};
			switch (kind) {
				case "html": {
					const tag = NATIVE_STRING_HTML_TAGS[r.u8()],
						attributeIndex = r.u8();
					const attribute = NATIVE_STRING_HTML_ATTRIBUTES[attributeIndex - 1];
					if (tag === undefined || (attributeIndex > 0 && attribute === undefined))
						throw new RangeError("Invalid native String HTML selection");
					return {
						...site,
						kind,
						tag,
						...(attribute === undefined ? {} : { attribute }),
					};
				}
				case "trim":
					return { ...site, kind, start: flag(), end: flag() };
				case "normalize": {
					const form = NATIVE_STRING_NORMALIZATION_FORMS[r.u8()];
					if (form === undefined)
						throw new RangeError("Invalid native String normalization selection");
					return { ...site, kind, form };
				}
				case "case": {
					const upper = flag(),
						locale = NATIVE_STRING_CASE_LOCALES[r.u8()];
					if (locale === undefined)
						throw new RangeError("Invalid native String case selection");
					return { ...site, kind, upper, locale };
				}
				default:
					return { ...site, kind };
			}
		},
	);
	const hasControlFlow = r.u8();
	if (hasControlFlow > 1) throw new RangeError("Invalid native control-flow selection");
	const controlFlow =
		hasControlFlow === 0
			? undefined
			: {
					branches: Array.from({ length: r.count(2) }, () => ({
						instructionIp: r.i32(),
						targetIp: r.i32(),
					})),
					unreachableIps: r.i32Array(),
				};
	return {
		...storage,
		elidedPureIps: r.i32Array(),
		unusedRegisters: r.i32Array(),
		stringComparisons: Array.from({ length: r.count(4) }, () => {
			const instructionIp = r.i32(),
				operand = r.i32(),
				length = r.i32(),
				kind = r.u8();
			if (kind > 2) throw new RangeError("Invalid native String comparison kind");
			return {
				instructionIp,
				operand,
				length,
				kind: kind === 0 ? "boxed" : kind === 1 ? "strings" : "identity",
			};
		}),
		...(controlFlow === undefined ? {} : { controlFlow }),
		literalPropertyDefinitions,
		mathCalls,
		numberPredicates,
		stringTransforms,
		arrayInitializations,
		mapEntries,
		objectEnumerationSnapshots,
		spanContinuations,
		arrayPresence,
		arrayPairDestructure,
		callTransports,
		callbackTransports,
		directHeapObjectIps,
		stackObjects,
		numericWorker: worker,
		suspension,
		propertyProjections,
		propertyNumericUpdates,
		propertyReadRegions,
		propertyReadPairs,
		numberRecordRegions,
		numericLoopRegions,
		pairedArrayLoops,
		...(constructorInitialization === undefined ? {} : { constructorInitialization }),
		...(privateFieldReserve === undefined ? {} : { privateFieldReserve }),
	};
}

function writeNativeRootExclusions(
	w: Writer,
	rootRegisters: ReadonlyArray<number>,
	phaseRegisters: ReadonlyArray<number>,
): void {
	const excludedCount = rootRegisters.length - phaseRegisters.length;
	w.u32(excludedCount);
	if (excludedCount === 0) return;
	let phaseIndex = 0;
	for (const register of rootRegisters) {
		if (phaseRegisters[phaseIndex] === register) phaseIndex++;
		else w.i32(register);
	}
}

function readNativeRootPhase(
	r: Reader,
	rootRegisters: ReadonlyArray<number>,
): Array<number> {
	const excludedCount = r.count(1);
	if (excludedCount > rootRegisters.length) {
		throw new RangeError("program-image-codec: invalid native root exclusions");
	}
	if (excludedCount === 0) return rootRegisters.slice();
	const phaseRegisters = new Array<number>(rootRegisters.length - excludedCount);
	let rootIndex = 0;
	let phaseIndex = 0;
	for (let excludedIndex = 0; excludedIndex < excludedCount; excludedIndex++) {
		const excluded = r.i32();
		while (rootIndex < rootRegisters.length && rootRegisters[rootIndex]! < excluded) {
			phaseRegisters[phaseIndex++] = rootRegisters[rootIndex++]!;
		}
		if (rootRegisters[rootIndex] !== excluded) {
			throw new RangeError("program-image-codec: invalid native root exclusions");
		}
		rootIndex++;
	}
	while (rootIndex < rootRegisters.length) {
		phaseRegisters[phaseIndex++] = rootRegisters[rootIndex++]!;
	}
	return phaseRegisters;
}

function validateClassLayout(layout: CoreTargetClassLayout, def: RuntimeImage): void {
	const { constructor, keys, methods } = layout;
	if (
		!Number.isInteger(constructor) ||
		constructor < 0 ||
		constructor >= def.functions.length ||
		methods.length % 2 !== 0 ||
		keys.some((key) =>
			key >= 0 ? key >= def.stringConstants.length : ~key >= def.globalCount,
		) ||
		methods.some((value, index) =>
			index % 2 === 0
				? value < 0 || value >= def.stringConstants.length
				: value < 0 || value >= def.functions.length,
		) ||
		(layout.accessors !== undefined &&
			(layout.accessors.length !== methods.length / 2 ||
				layout.accessors.some(
					(accessor) =>
						accessor !== null &&
						!classAccessorIsValid(accessor, keys.length, def.stringConstants.length),
				)))
	)
		throw new RangeError("program-image-codec: invalid class layout");
}

function classAccessorIsValid(
	accessor: CompilerClassAccessor,
	slotCount: number,
	stringCount: number,
): boolean {
	let steps = 0;
	const value = (operand: CompilerClassAccessorValue): boolean => {
		switch (operand.kind) {
			case "argument":
				return (
					Number.isInteger(operand.index) && operand.index >= 0 && operand.index < 256
				);
			case "step":
				return (
					Number.isInteger(operand.index) && operand.index >= 0 && operand.index < steps
				);
			case "int32":
				return (operand.value | 0) === operand.value;
			case "string":
				return (
					Number.isInteger(operand.stringIndex) &&
					operand.stringIndex >= 0 &&
					operand.stringIndex < stringCount
				);
			default:
				return true;
		}
	};
	for (const step of accessor.steps) {
		const valid =
			step.kind === "slot"
				? Number.isInteger(step.slot) && step.slot >= 0 && step.slot < slotCount
				: step.kind === "named"
					? value(step.object) &&
						Number.isInteger(step.stringIndex) &&
						step.stringIndex >= 0 &&
						step.stringIndex < stringCount
					: step.kind === "element"
						? value(step.object) && value(step.key)
						: step.kind === "compare"
							? COMPILER_CLASS_ACCESSOR_COMPARISONS.includes(step.operator) &&
								value(step.left) &&
								value(step.right)
							: step.kind === "require"
								? value(step.condition)
								: value(step.condition) &&
									value(step.consequent) &&
									value(step.alternate);
		if (!valid) return false;
		steps++;
	}
	return value(accessor.result);
}

const CLASS_ACCESSOR_VALUE_KINDS = [
	"receiver",
	"argument",
	"step",
	"int32",
	"string",
	"undefined",
	"null",
] as const;

function writeClassAccessorValue(w: Writer, value: CompilerClassAccessorValue): void {
	w.u8(CLASS_ACCESSOR_VALUE_KINDS.indexOf(value.kind));
	w.i32(
		value.kind === "argument" || value.kind === "step"
			? value.index
			: value.kind === "int32"
				? value.value
				: value.kind === "string"
					? value.stringIndex
					: 0,
	);
}

function readClassAccessorValue(r: Reader): CompilerClassAccessorValue {
	const kind = CLASS_ACCESSOR_VALUE_KINDS[r.u8()];
	const payload = r.i32();
	switch (kind) {
		case "argument":
		case "step":
			return { kind, index: payload };
		case "int32":
			return { kind, value: payload };
		case "string":
			return { kind, stringIndex: payload };
		case "receiver":
		case "undefined":
		case "null":
			return { kind };
		default:
			throw new RangeError("program-image-codec: invalid class accessor value");
	}
}

const CLASS_ACCESSOR_STEP_KINDS = [
	"slot",
	"named",
	"element",
	"compare",
	"require",
	"select",
] as const;

function writeClassAccessor(w: Writer, accessor: CompilerClassAccessor): void {
	w.u32(accessor.steps.length);
	for (const step of accessor.steps) {
		w.u8(CLASS_ACCESSOR_STEP_KINDS.indexOf(step.kind));
		switch (step.kind) {
			case "slot":
				w.u32(step.slot);
				break;
			case "named":
				writeClassAccessorValue(w, step.object);
				w.u32(step.stringIndex);
				break;
			case "element":
				writeClassAccessorValue(w, step.object);
				writeClassAccessorValue(w, step.key);
				break;
			case "compare":
				w.u8(COMPILER_CLASS_ACCESSOR_COMPARISONS.indexOf(step.operator));
				writeClassAccessorValue(w, step.left);
				writeClassAccessorValue(w, step.right);
				break;
			case "require":
				writeClassAccessorValue(w, step.condition);
				w.u8(step.truthy ? 1 : 0);
				break;
			case "select":
				writeClassAccessorValue(w, step.condition);
				writeClassAccessorValue(w, step.consequent);
				writeClassAccessorValue(w, step.alternate);
				break;
		}
	}
	writeClassAccessorValue(w, accessor.result);
}

function readClassAccessor(r: Reader): CompilerClassAccessor {
	const steps: Array<CompilerClassAccessorStep> = [];
	const count = r.count(2);
	for (let index = 0; index < count; index++) {
		const kind = CLASS_ACCESSOR_STEP_KINDS[r.u8()];
		switch (kind) {
			case "slot":
				steps.push({ kind, slot: r.u32() });
				break;
			case "named":
				steps.push({ kind, object: readClassAccessorValue(r), stringIndex: r.u32() });
				break;
			case "element":
				steps.push({
					kind,
					object: readClassAccessorValue(r),
					key: readClassAccessorValue(r),
				});
				break;
			case "compare": {
				const operator = COMPILER_CLASS_ACCESSOR_COMPARISONS[r.u8()];
				if (operator === undefined)
					throw new RangeError("program-image-codec: invalid class accessor comparison");
				steps.push({
					kind,
					operator,
					left: readClassAccessorValue(r),
					right: readClassAccessorValue(r),
				});
				break;
			}
			case "require":
				steps.push({ kind, condition: readClassAccessorValue(r), truthy: r.u8() === 1 });
				break;
			case "select":
				steps.push({
					kind,
					condition: readClassAccessorValue(r),
					consequent: readClassAccessorValue(r),
					alternate: readClassAccessorValue(r),
				});
				break;
			default:
				throw new RangeError("program-image-codec: invalid class accessor step");
		}
	}
	return { steps, result: readClassAccessorValue(r) };
}

const CLASS_LAYOUT_SITE_KINDS = ["slot", "method", "accessor"] as const;

function validateClassLayoutSite(
	site: CompilerClassLayoutSite,
	opcode: string,
	layouts: ReadonlyArray<CoreTargetClassLayout> | undefined,
): void {
	if (
		site.candidates.length === 0 ||
		site.candidates.length > 255 ||
		(site.kind === "method" && opcode !== "LOAD_PROPERTY_STATIC") ||
		(site.kind === "accessor") !== (opcode === "CALL") ||
		site.candidates.some(({ layout, index }) => {
			const target = layouts?.[layout];
			return (
				target === undefined ||
				!Number.isInteger(index) ||
				index < 0 ||
				index >= (site.kind === "slot" ? target.keys.length : target.methods.length / 2)
			);
		}) ||
		(site.row !== undefined &&
			(site.kind !== "accessor" || !Number.isInteger(site.row) || site.row < 0))
	)
		throw new RangeError("program-image-codec: invalid class layout site");
}

function writeNativeRecordUses(w: Writer, uses: NativeRecordUses): void {
	for (const accesses of [uses.loads, uses.stores]) {
		w.u32(accesses.length);
		for (const access of accesses) {
			w.u32(access.instructionIp);
			w.u32(access.field);
		}
	}
	w.u32(uses.observerIps.length);
	for (const ip of uses.observerIps) w.u32(ip);
	w.u32(uses.passes?.length ?? 0);
	for (const pass of uses.passes ?? []) {
		w.u32(pass.callIp);
		w.u32(pass.argument);
	}
}

function readNativeRecordUses(r: Reader): NativeRecordUses {
	const accesses = () =>
		Array.from({ length: r.count(2) }, () => ({
			instructionIp: r.u32(),
			field: r.u32(),
		}));
	const loads = accesses();
	const stores = accesses();
	const observerIps = Array.from({ length: r.count(1) }, () => r.u32());
	const passes = Array.from({ length: r.count(2) }, () => ({
		callIp: r.u32(),
		argument: r.u32(),
	}));
	return { loads, stores, observerIps, ...(passes.length === 0 ? {} : { passes }) };
}

function writeCompilerArtifact(
	w: Writer,
	def: RuntimeImage,
	compiler: ProgramImage,
): void {
	writeCompilerProfiling(w, compiler);
	const memberNames = compiler.native.builtinMemberNames;
	w.u32(memberNames === undefined ? 0 : memberNames.length + 1);
	for (const name of memberNames ?? []) {
		w.u32(name.length);
		for (let unit = 0; unit < name.length; unit++) w.u16(name.charCodeAt(unit));
	}
	const hostExports = compiler.native.hostExportSelections ?? [];
	w.u32(hostExports.length);
	for (const { id, names } of hostExports) {
		w.u32(names.length + 1);
		for (const name of [id, ...names]) {
			w.u32(name.length);
			for (let unit = 0; unit < name.length; unit++) w.u16(name.charCodeAt(unit));
		}
	}
	const semanticProtectors = [...compiler.native.semanticProtectors];
	if (
		semanticProtectors.length > 3 ||
		new Set(semanticProtectors.map((fact) => fact.family)).size !==
			semanticProtectors.length
	) {
		throw new RangeError("program-image-codec: duplicate semantic protector facts");
	}
	w.u32(semanticProtectors.length);
	for (const fact of semanticProtectors) {
		const { dependencyMask, obligationMask } = semanticProtectorGuardMasks(fact);
		w.u8(SEMANTIC_PROTECTOR_TAGS[fact.family]);
		w.u8(dependencyMask);
		w.u8(obligationMask);
	}
	const classLayouts = compiler.native.classLayouts ?? [];
	w.u32(classLayouts.length);
	for (const layout of classLayouts) {
		validateClassLayout(layout, def);
		w.i32(layout.constructor);
		w.i32Array([...layout.keys]);
		w.i32Array([...layout.methods]);
		w.u8(layout.accessors === undefined ? 0 : 1);
		for (const accessor of layout.accessors ?? []) {
			w.u8(accessor === null ? 0 : 1);
			if (accessor !== null) writeClassAccessor(w, accessor);
		}
	}

	// The compiler artifact appends native-only plans to the runtime payload. Its
	// distinct magic prevents this richer artifact from ever reaching the VM loader.
	w.u32(compiler.native.functions.length);
	for (const [functionIndex, fn] of def.functions.entries()) {
		const native = compiler.native.functions[functionIndex];
		if (native?.functionIndex !== functionIndex) {
			throw new RangeError("program-image-codec: native function plan mismatch");
		}
		w.u8(fn.closureCaptureOwners === undefined ? 0 : 1);
		if (fn.closureCaptureOwners !== undefined) {
			validateClosureCaptureOwners(
				fn.closureCaptureOwners,
				functionIndex,
				def.functions.length,
			);
			w.i32Array(fn.closureCaptureOwners);
		}
		w.u8(fn.closureCaptureValues === undefined ? 0 : 1);
		if (fn.closureCaptureValues !== undefined) {
			validateClosureCaptureValues(fn.closureCaptureValues, functionIndex, def.functions);
			w.u32(fn.closureCaptureValues.length);
			for (const value of fn.closureCaptureValues) {
				w.i32(value.ownerFunctionIndex);
				w.i32(value.capturedIndex);
			}
		}
		validateNativeFieldCalls(fn, native, compiler.native.functions);
		validateNativeRecordCalls(fn, native, compiler.native.functions);
		validateNativeLiteralSwitches(fn, native);
		if (
			native.registerRepresentations.length !== fn.registerCount ||
			native.registerRepresentations.some(
				(representation, register) =>
					representationTag(representation) < 0 ||
					(register < fn.parameterCount && representation !== "boxed"),
			)
		) {
			throw new RangeError("program-image-codec: invalid register representations");
		}
		nativeFrameRootRegisters(fn, native);
		w.i32Array(native.storageValues === undefined ? [] : [...native.storageValues]);
		writeNativeStorage(w, native.storage);
		w.u32(native.gc.safepoints.length);
		for (const safepoint of native.gc.safepoints) {
			w.u8(
				safepoint.kind === "operation" ? 0 : safepoint.kind === "loop-backedge" ? 1 : 2,
			);
			w.i32(safepoint.instructionIp);
			w.i32Array([...safepoint.rootRegisters]);
			writeNativeRootExclusions(
				w,
				safepoint.rootRegisters,
				safepoint.incomingRootRegisters,
			);
			writeNativeRootExclusions(
				w,
				safepoint.rootRegisters,
				safepoint.outgoingRootRegisters,
			);
		}

		w.u32(native.registerRepresentations.length);
		for (const representation of native.registerRepresentations) {
			w.u8(representationTag(representation));
		}

		if (native.directEntries.length > 4) {
			throw new RangeError("program-image-codec: too many native direct entries");
		}
		w.u32(native.literalSwitches?.length ?? 0);
		for (const site of native.literalSwitches ?? []) {
			w.u8(site.kind === "number" ? 0 : 1);
			w.u32(site.instructionIp);
			w.u32(site.endIp);
			w.u32(site.selector);
			w.u32(site.defaultIp);
			w.u32(site.cases.length);
			if (site.kind === "number")
				for (const label of site.cases) {
					w.i32(label.value);
					w.u32(label.targetIp);
				}
			else
				for (const label of site.cases) {
					w.u32(label.stringIndex);
					w.u32(label.targetIp);
				}
		}
		w.u32(native.fieldCalls?.length ?? 0);
		for (const site of native.fieldCalls ?? []) {
			w.u32(site.allocationIp);
			w.u32(site.callIp);
			w.u32(site.valueRepresentations.length);
			for (const rep of site.valueRepresentations) w.u8(representationTag(rep));
			w.u32(site.entries.length);
			for (const entry of site.entries) {
				w.u32(entry.functionIndex);
				w.u32(entry.entryId);
			}
		}
		w.u32(native.recordCalls?.length ?? 0);
		for (const site of native.recordCalls ?? []) {
			w.u32(site.callIp);
			writeNativeRecordUses(w, site);
		}
		w.u32(native.recordObjects?.length ?? 0);
		for (const site of native.recordObjects ?? []) {
			w.u32(site.allocationIp);
			writeNativeRecordStorage(w, site.storage);
			writeNativeRecordUses(w, site);
		}
		w.u8(
			(native.specializedOnly ? 1 : native.unreachable ? 2 : 0) |
				(native.runOnce ? 4 : native.commonJsInitializer ? 8 : 0),
		);
		w.u32(native.directEntries.length);
		for (const [entryIndex, entry] of native.directEntries.entries()) {
			if (
				entry.id !== entryIndex ||
				entry.parameterRepresentations.length !== fn.parameterCount ||
				entry.registerRepresentations.length !== fn.registerCount ||
				entry.parameterRepresentations.some(
					(representation, register) =>
						representationTag(representation) < 0 ||
						entry.registerRepresentations[register] !== representation,
				) ||
				entry.registerRepresentations.some(
					(representation) => representationTag(representation) < 0,
				) ||
				representationTag(entry.resultRepresentation) < 0
			) {
				throw new RangeError("program-image-codec: invalid native direct entry");
			}
			validateNativeDirectEntry(fn, entry, compiler.native.functions);
			nativeFrameRootRegisters(fn, entry);
			writeNativeStorage(w, entry.storage);
			w.u32(entry.id);
			w.u8(representationTag(entry.resultRepresentation));
			w.u32(entry.parameterRepresentations.length);
			for (const representation of entry.parameterRepresentations) {
				w.u8(representationTag(representation));
			}
			w.i32(entry.argumentRepresentations?.length ?? -1);
			for (const representation of entry.argumentRepresentations ?? [])
				w.u8(representationTag(representation));
			w.u8(entry.canonicalDispatch === true ? 1 : 0);
			w.u32(entry.fieldParameters?.sources.length ?? 0);
			for (const { parameter, key } of entry.fieldParameters?.sources ?? []) {
				w.u32(parameter);
				w.u32(key);
			}
			for (const rep of entry.fieldParameters?.representations ?? [])
				w.u8(representationTag(rep));
			w.u32(entry.fieldParameters?.loads.length ?? 0);
			for (const load of entry.fieldParameters?.loads ?? []) {
				w.u32(load.instructionIp);
				w.u32(load.field);
			}
			w.u32(entry.resultFields?.keys.length ?? 0);
			for (const key of entry.resultFields?.keys ?? []) w.u32(key);
			writeNativeRecordStorage(w, entry.resultFields?.storage ?? []);
			w.u32(entry.resultFields?.allocationIps.length ?? 0);
			for (const ip of entry.resultFields?.allocationIps ?? []) w.u32(ip);
			w.u8(entry.resultFields?.escapes ? 1 : 0);
			w.u32(entry.resultFields?.shapes?.length ?? 0);
			for (const shape of entry.resultFields?.shapes ?? []) {
				w.u32(shape.length);
				for (const field of shape) w.u32(field);
			}
			w.u32(entry.resultFields?.forwards?.length ?? 0);
			for (const forward of entry.resultFields?.forwards ?? []) {
				w.u32(forward.callIp);
				w.u32(forward.functionIndex);
			}
			w.u32(entry.recordParameters?.length ?? 0);
			for (const parameter of entry.recordParameters ?? []) {
				w.u32(parameter.index);
				writeNativeRecordStorage(w, parameter.storage);
				w.u32(parameter.keys.length);
				for (const key of parameter.keys) w.u32(key);
				w.u32(parameter.shapes?.length ?? 0);
				for (const shape of parameter.shapes ?? []) {
					w.u32(shape.length);
					for (const field of shape) w.u32(field);
				}
				writeNativeRecordUses(w, parameter);
			}
			w.u32(entry.constantBooleans?.length ?? 0);
			for (const { instructionIp, value } of entry.constantBooleans ?? []) {
				if (
					fn.instructions[instructionIp]?.opcode !== "BINARY" ||
					typeof value !== "boolean"
				)
					throw new Error("program-image-codec: invalid direct-entry comparison");
				w.i32(instructionIp);
				w.u8(value ? 1 : 0);
			}
			w.u32(entry.instructionFacts?.length ?? 0);
			for (const {
				instructionIp,
				masks,
				results,
				inputIntegerRanges,
				resultIntegerRanges,
				effectMask,
			} of entry.instructionFacts ?? []) {
				w.u32(instructionIp);
				w.u32(masks.length);
				for (const mask of masks) w.u16(mask);
				w.u32(results.length);
				for (const mask of results) w.u16(mask);
				writeIntegerRanges(w, inputIntegerRanges);
				writeIntegerRanges(w, resultIntegerRanges);
				w.u32(effectMask);
			}
			w.u32(entry.callOverrides?.length ?? 0);
			for (const call of entry.callOverrides ?? []) {
				w.u32(call.instructionIp);
				w.u32(call.functionIndex);
				w.u32(call.entryId);
				w.u8(call.guarded ? 1 : 0);
			}
			w.u32(entry.registerRepresentations.length);
			for (const representation of entry.registerRepresentations) {
				w.u8(representationTag(representation));
			}
			w.u32(entry.gc.safepoints.length);
			for (const safepoint of entry.gc.safepoints) {
				if (safepoint.kind === "conservative") {
					throw new RangeError(
						"program-image-codec: direct-entry safepoints must carry exact roots",
					);
				}
				w.u8(safepoint.kind === "operation" ? 0 : 1);
				w.i32(safepoint.instructionIp);
				w.i32Array([...safepoint.rootRegisters]);
				writeNativeRootExclusions(
					w,
					safepoint.rootRegisters,
					safepoint.incomingRootRegisters,
				);
				writeNativeRootExclusions(
					w,
					safepoint.rootRegisters,
					safepoint.outgoingRootRegisters,
				);
			}
		}

		validateNativeInstructionFacts(fn, native.facts, native.instructions);
		w.u8(native.facts === undefined ? 0 : 1);
		if (native.facts !== undefined) {
			const rows = native.facts.flatMap((facts, ip) =>
				facts === undefined ? [] : [{ facts, ip }],
			);
			w.u32(rows.length);
			for (const { facts, ip } of rows) {
				w.u32(ip);
				w.u8(facts.effectMask === undefined ? 0 : 1);
				if (facts.effectMask !== undefined) w.u32(facts.effectMask);
				for (const masks of [facts.inputKindMasks, facts.resultKindMasks]) {
					w.u8(masks === undefined ? 0 : 1);
					if (masks !== undefined) {
						w.u32(masks.length);
						for (const mask of masks) w.u16(mask);
					}
				}
				writeIntegerRanges(w, facts.inputIntegerRanges);
				writeIntegerRanges(w, facts.resultIntegerRanges);
				w.u8(facts.registers === undefined ? 0 : 1);
				if (facts.registers !== undefined) {
					w.i32Array([...facts.registers]);
					w.u32(facts.inputOffset!);
				}
			}
		}

		if (native.instructions.length !== fn.instructions.length) {
			throw new RangeError("program-image-codec: native instruction-plan count mismatch");
		}
		const instructionMetadata = native.instructions.flatMap((plan, instructionIndex) =>
			plan === undefined ? [] : [{ plan, instructionIndex }],
		);
		w.u32(instructionMetadata.length);
		for (const { plan, instructionIndex } of instructionMetadata) {
			const instruction = fn.instructions[instructionIndex]!;
			w.u32(instructionIndex);
			if (plan.kind === "call" && instruction.opcode === "CALL") {
				const guardedFunctionIndices = plan.guardedFunctionIndices;
				const guardedBuiltin = plan.guardedBuiltinCall;
				const guardedOperation = guardedBuiltin?.operation;
				const guardedDependency = guardedBuiltin?.guard.dependencies[0];
				const receiverBrandTag =
					plan.exactCollectionReceiver === "Map"
						? 1
						: plan.exactCollectionReceiver === "Set"
							? 2
							: plan.exactCollectionReceiver === "WeakMap"
								? 3
								: plan.exactCollectionReceiver === "WeakSet"
									? 4
									: 0;
				const validCollectionReceiver =
					plan.exactCollectionReceiver === undefined ||
					(receiverBrandTag !== 0 && isCollectionOperation(guardedOperation));
				if (
					!validCollectionReceiver ||
					plan.directFunctionIndex !== instruction.exactFunctionIndex ||
					!sameOptionalFunctionTargets(
						guardedFunctionIndices,
						instruction.guardedFunctionIndices,
					) ||
					(plan.directFunctionIndex !== undefined &&
						(!Number.isInteger(plan.directFunctionIndex) ||
							plan.directFunctionIndex < 0 ||
							plan.directFunctionIndex >= def.functions.length)) ||
					(guardedFunctionIndices !== undefined &&
						(plan.directFunctionIndex !== undefined ||
							guardedFunctionIndices.length < 1 ||
							guardedFunctionIndices.length > 4 ||
							guardedFunctionIndices.some(
								(target, index) =>
									!Number.isSafeInteger(target) ||
									target < 0 ||
									target >= def.functions.length ||
									(index > 0 && target <= guardedFunctionIndices[index - 1]!),
							))) ||
					(plan.directEntryId !== undefined &&
						((plan.directFunctionIndex === undefined &&
							guardedFunctionIndices?.length !== 1) ||
							!Number.isInteger(plan.directEntryId) ||
							plan.directEntryId < 0 ||
							compiler.native.functions[
								plan.directFunctionIndex ?? guardedFunctionIndices![0]!
							]?.directEntries[plan.directEntryId]?.id !== plan.directEntryId)) ||
					(plan.directCallTargetFunctionIndex !== undefined &&
						(!Number.isInteger(plan.directCallTargetFunctionIndex) ||
							plan.directCallTargetFunctionIndex < 0 ||
							plan.directCallTargetFunctionIndex >= def.functions.length ||
							plan.directFunctionCall !== true)) ||
					(plan.directCallbackFunctionIndex !== undefined &&
						(!Number.isInteger(plan.directCallbackFunctionIndex) ||
							plan.directCallbackFunctionIndex < 0 ||
							plan.directCallbackFunctionIndex >= def.functions.length ||
							guardedOperation === undefined ||
							!ARRAY_ITERATION_CALLBACK_OPERATIONS.has(guardedOperation))) ||
					(guardedBuiltin !== undefined &&
						(guardedBuiltin.guard.dependencies.length !== 1 ||
							guardedBuiltin.guard.obligations.length !== 1 ||
							guardedBuiltin.guard.obligations[0] !== "fallback" ||
							guardedDependency === undefined ||
							(guardedDependency.kind === "world"
								? guardedDependency.fact !== "primordials.locked"
								: guardedDependency.family !== "watched-methods")))
				) {
					throw new RangeError(
						"program-image-codec: invalid CALL specialization metadata",
					);
				}
				if (
					plan.directStringCharCodeAtPosition !== undefined &&
					guardedOperation !== "String.prototype.charCodeAt"
				) {
					throw new RangeError(
						"program-image-codec: mismatched guarded builtin metadata",
					);
				}
				w.u8(1);
				w.i32(plan.directFunctionIndex ?? -1);
				w.i32Array([...(guardedFunctionIndices ?? [])]);
				w.i32(plan.directCallTargetFunctionIndex ?? -1);
				w.i32(plan.directCallbackFunctionIndex ?? -1);
				w.i32(plan.directEntryId ?? -1);
				if (
					plan.directClosureOwner !== undefined &&
					(plan.directFunctionIndex === undefined ||
						!Number.isInteger(plan.directClosureOwner) ||
						plan.directClosureOwner < 0 ||
						plan.directClosureOwner >= def.functions.length)
				)
					throw new RangeError("program-image-codec: invalid direct closure call");
				w.i32(plan.directClosureOwner ?? -1);
				const numericCallback = plan.numericSortCallback;
				if (numericCallback !== undefined)
					validateNativeNumericSortCallback(numericCallback, compiler.native.functions);
				w.u8(
					numericCallback === undefined
						? 0
						: (numericCallback.operation === "sort" ? 1 : 2) +
								(numericCallback.viaCall ? 2 : 0),
				);
				if (numericCallback !== undefined) {
					w.u8(numericCallback.entries.length);
					for (const entry of numericCallback.entries) {
						w.i32(entry.functionIndex);
						w.i32(entry.entryId);
					}
				}

				const foreign = plan.foreignCall;
				if (
					foreign?.scalar !== undefined &&
					!isFfiScalarEntry(foreign.scalar, foreign.symbol, foreign.arity)
				)
					throw new RangeError("program-image-codec: invalid scalar FFI metadata");
				if (
					foreign !== undefined &&
					(!FOREIGN_CALL_SYMBOL.test(foreign.symbol) ||
						!Number.isInteger(foreign.arity) ||
						foreign.arity < 0 ||
						plan.directFunctionIndex !== undefined ||
						guardedFunctionIndices !== undefined ||
						plan.directFunctionCall === true ||
						guardedBuiltin !== undefined ||
						numericCallback !== undefined)
				) {
					throw new RangeError("program-image-codec: invalid foreign CALL metadata");
				}
				w.u8(
					(plan.directFunctionCall === true ? 1 : 0) |
						(guardedOperation === "Array.prototype.push" ? 2 : 0) |
						(guardedOperation === "String.prototype.charCodeAt" ? 4 : 0) |
						(foreign === undefined ? 0 : 8) |
						(plan.directStringCharCodeAtPosition === "inBounds" ? 32 : 0) |
						(guardedDependency?.kind === "world" ? 64 : 0) |
						(plan.exactCollectionReceiver === undefined ? 0 : 128),
				);
				w.u8(taggedGuardedBuiltinOperation(guardedOperation));
				if (receiverBrandTag !== 0) w.u8(receiverBrandTag);
				if (foreign !== undefined) {
					w.u32(foreign.symbol.length);
					for (let index = 0; index < foreign.symbol.length; index++)
						w.u8(foreign.symbol.charCodeAt(index));
					w.i32(foreign.arity);
					w.u8(foreign.scalar === undefined ? 0 : 1);
					if (foreign.scalar !== undefined) {
						w.u32(foreign.scalar.parameters.length);
						for (const parameter of foreign.scalar.parameters)
							writeFfiScalarParameter(w, parameter);
						writeFfiScalarValue(w, foreign.scalar.result);
					}
				}
			} else if (plan.kind === "construct" && instruction.opcode === "CONSTRUCT") {
				if (
					!Number.isInteger(plan.directFunctionIndex) ||
					plan.directFunctionIndex < 0 ||
					plan.directFunctionIndex >= def.functions.length ||
					plan.directFunctionIndex !== instruction.exactFunctionIndex
				) {
					throw new RangeError("program-image-codec: invalid direct CONSTRUCT target");
				}
				w.u8(2);
				w.i32(plan.directFunctionIndex);
			} else if (
				plan.kind === "private-array-store" &&
				instruction.opcode === "DEFINE_PROPERTY"
			) {
				if (
					(plan.mode !== "indexed" && plan.mode !== "append") ||
					!instruction.enumerable ||
					!instruction.writable ||
					!instruction.configurable
				)
					throw new RangeError(
						"program-image-codec: invalid private Array store metadata",
					);
				w.u8(28);
				w.u8(plan.mode === "indexed" ? 0 : 1);
			} else if (
				plan.kind === "fresh-dense-reserve" &&
				instruction.opcode === "CREATE_ARRAY"
			) {
				if (!Number.isInteger(plan.length) || plan.length < 1 || plan.length > 65_536) {
					throw new RangeError(
						"program-image-codec: invalid indexed-fill reserve metadata",
					);
				}
				w.u8(12);
				w.i32(plan.length);
			} else if (
				plan.kind === "exact-array-length" &&
				(instruction.opcode === "LOAD_PROPERTY_STATIC" ||
					instruction.opcode === "LOAD_PROPERTY_STATIC_ARRAY_LENGTH")
			) {
				if (
					String.fromCharCode(...(def.stringConstants[instruction.stringIndex] ?? [])) !==
					"length"
				) {
					throw new RangeError("program-image-codec: invalid exact Array length hint");
				}
				w.u8(14);
			} else if (
				plan.kind === "exact-contained-array-element" &&
				instruction.opcode === "LOAD_PROPERTY"
			) {
				w.u8(15);
			} else if (
				plan.kind === "exact-array-element" &&
				(instruction.opcode === "LOAD_PROPERTY" ||
					instruction.opcode === "STORE_PROPERTY")
			) {
				w.u8(25);
			} else if (
				plan.kind === "exact-packed-rest-array-element" &&
				instruction.opcode === "LOAD_PROPERTY"
			) {
				w.u8(19);
				w.u32(plan.startIndex);
			} else if (
				plan.kind === "exact-packed-rest-array-length" &&
				instruction.opcode === "LOAD_PROPERTY_STATIC"
			) {
				if (
					String.fromCharCode(...(def.stringConstants[instruction.stringIndex] ?? [])) !==
					"length"
				) {
					throw new RangeError("program-image-codec: invalid packed rest length hint");
				}
				w.u8(20);
				w.u32(plan.startIndex);
			} else if (
				plan.kind === "virtual-packed-rest-array" &&
				instruction.opcode === "CREATE_REST_ARGUMENTS" &&
				plan.startIndex === instruction.startIndex
			) {
				w.u8(21);
				w.u32(plan.startIndex);
			} else if (
				plan.kind === "direct-closure" &&
				instruction.opcode === "CREATE_FUNCTION"
			) {
				w.u8(22);
			} else if (
				plan.kind === "closure-materialization" &&
				instruction.opcode === "LOAD_CAPTURED"
			) {
				if (
					!Number.isInteger(plan.functionIndex) ||
					plan.functionIndex < 0 ||
					plan.functionIndex >= def.functions.length
				)
					throw new RangeError("program-image-codec: invalid closure materialization");
				w.u8(23);
				w.u32(plan.functionIndex);
			} else if (
				plan.kind === "exact-typed-array-element" &&
				(instruction.opcode === "LOAD_PROPERTY" ||
					instruction.opcode === "STORE_PROPERTY")
			) {
				w.u8(16);
				w.u8(taggedNumericTypedArrayKind(plan.elementKind));
			} else if (
				plan.kind === "contained-fixed-typed-array-element" &&
				(instruction.opcode === "LOAD_PROPERTY" ||
					instruction.opcode === "STORE_PROPERTY")
			) {
				w.u8(17);
				w.u8(taggedNumericTypedArrayKind(plan.elementKind));
				w.u8(plan.inBounds ? 1 : 0);
			} else if (
				plan.kind === "contained-fixed-typed-array-length" &&
				(instruction.opcode === "LOAD_PROPERTY_STATIC" ||
					instruction.opcode === "LOAD_PROPERTY_STATIC_ARRAY_LENGTH")
			) {
				if (
					String.fromCharCode(...(def.stringConstants[instruction.stringIndex] ?? [])) !==
					"length"
				) {
					throw new RangeError(
						"program-image-codec: invalid contained TypedArray length hint",
					);
				}
				w.u8(18);
			} else if (
				plan.kind === "primitive-string-length" &&
				instruction.opcode === "LOAD_PROPERTY_STATIC"
			) {
				if (
					String.fromCharCode(...(def.stringConstants[instruction.stringIndex] ?? [])) !==
					"length"
				) {
					throw new RangeError(
						"program-image-codec: invalid primitive-String length hint",
					);
				}
				w.u8(11);
			} else if (plan.kind === "return-completion" && instruction.opcode === "RETURN") {
				w.u8(27);
				w.u8(plan.result === "object" ? 0 : 1);
			} else if (
				plan.kind === "known-own-data" &&
				(instruction.opcode === "LOAD_PROPERTY_STATIC" ||
					instruction.opcode === "LOAD_PROPERTY_STATIC_KNOWN_OWN_SLOT" ||
					instruction.opcode === "STORE_PROPERTY_STATIC" ||
					instruction.opcode === "STORE_PROPERTY_STATIC_KNOWN_OWN_SLOT")
			) {
				w.u8(26);
			} else if (
				plan.kind === "exact-own-slot" &&
				(instruction.opcode === "LOAD_PROPERTY_STATIC" ||
					instruction.opcode === "LOAD_PROPERTY_STATIC_KNOWN_OWN_SLOT" ||
					instruction.opcode === "STORE_PROPERTY_STATIC" ||
					instruction.opcode === "STORE_PROPERTY_STATIC_KNOWN_OWN_SLOT")
			) {
				if (
					!Number.isSafeInteger(plan.slot) ||
					plan.slot < 0 ||
					plan.slot > 0xffff_ffff
				) {
					throw new RangeError("program-image-codec: invalid exact own slot");
				}
				w.u8(13);
				w.u32(plan.slot);
			} else if (
				plan.kind === "unsigned-arithmetic" &&
				instruction.opcode === "BINARY" &&
				["+", "-", "*", "%"].includes(instruction.operator)
			) {
				w.u8(18);
			} else if (
				plan.kind === "class-layout" &&
				(instruction.opcode === "LOAD_PROPERTY_STATIC" ||
					instruction.opcode === "STORE_PROPERTY_STATIC" ||
					instruction.opcode === "LOAD_PRIVATE" ||
					instruction.opcode === "STORE_PRIVATE" ||
					instruction.opcode === "CALL")
			) {
				validateClassLayoutSite(
					plan.site,
					instruction.opcode,
					compiler.native.classLayouts,
				);
				w.u8(24);
				w.u8(CLASS_LAYOUT_SITE_KINDS.indexOf(plan.site.kind));
				w.u8(plan.site.candidates.length);
				for (const candidate of plan.site.candidates) {
					w.u32(candidate.layout);
					w.u32(candidate.index);
				}
				if (plan.site.kind === "accessor") w.i32(plan.site.row ?? -1);
			} else {
				throw new RangeError(
					"program-image-codec: native instruction plan opcode mismatch",
				);
			}
		}

		const regions = [...native.specializations];
		if (!vmRegionActionsAreCurrent(regions, native.regionActions)) {
			throw new RangeError("program-image-codec: stale native region actions");
		}
		w.u32(regions.length);
		const claimedRegionInstructions = new Set<number>();
		for (const region of regions) {
			validateRegion(
				fn,
				region,
				claimedRegionInstructions,
				def.stringConstants,
				def.bigintConstants,
				native.instructions,
				native.registerRepresentations,
			);
			const kindTag = coreRegionStrategy(region.kind).artifactTag;
			const representationTag = kindTag;
			const materializationTag =
				region.license.materialization === "none"
					? 0
					: region.license.materialization === "on-demand"
						? 1
						: 2;
			const { dependencyMask, obligationMask } =
				region.kind === "string-split-cursor"
					? stringSplitCursorGuardMasks(region.license)
					: region.kind === "string-split-projection"
						? stringSplitProjectionGuardMasks(region.license)
						: region.kind === "regexp-exec-projection"
							? regexpExecProjectionGuardMasks(region.license)
							: region.kind === "regexp-iterator-projection"
								? regexpIteratorProjectionGuardMasks(region.license)
								: region.kind === "string-span"
									? stringSpanGuardMasks(region.license)
									: region.kind === "string-method-chain"
										? stringMethodChainGuardMasks(region.license)
										: region.kind === "builtin-collection-call-chain"
											? builtinCollectionCallChainGuardMasks(region.license)
											: region.kind === "iterator-entry-pair-virtualization"
												? iteratorEntryPairGuardMasks(region.license)
												: region.kind === "stack-object-plan"
													? stackObjectPlanGuardMasks(region.license)
													: region.kind === "iterator-result-virtualization"
														? { dependencyMask: 0, obligationMask: 3 }
														: { dependencyMask: 0, obligationMask: 1 };
			w.u8(kindTag);
			w.u8(region.composition === "overlay" ? 1 : 0);
			w.i32Array([...region.anchors]);
			w.i32Array([...region.claimedIps]);
			w.i32Array([...region.controlFlow.ordinaryBlockIps]);
			w.i32Array([...region.controlFlow.exceptionalHandlerIps]);
			w.u32(region.cost.score);
			w.u32(region.cost.metadataOperations);
			w.u8(representationTag);
			w.u8(region.license.genericTwin === "retained" ? 1 : 0);
			w.u8(materializationTag);
			w.u8(dependencyMask);
			w.u8(obligationMask);
			w.u8(
				region.license.admission.mode === "stable"
					? 1
					: region.license.admission.mode === "capture"
						? 2
						: 0,
			);
			w.i32(region.license.admission.anchorIp);
			switch (region.kind) {
				case "indexed-length-loop":
					w.u8(region.runtimeGuard === "array-or-numeric-typed-array" ? 1 : 0);
					w.u32(region.sites.length);
					for (const site of region.sites) {
						w.i32(site.loadIp);
						w.i32(site.comparisonIp);
						w.u8(site.lengthPosition);
						w.u8(site.reverseInduction === undefined ? 0 : 1);
						if (site.reverseInduction !== undefined) {
							w.i32(site.reverseInduction.coercionIp);
							w.i32(site.reverseInduction.updateIp);
						}
						w.u32(site.elements.length);
						for (const element of site.elements) {
							w.i32(element.ip);
							w.u8(element.kind === "load" ? 1 : 2);
							w.u8(element.arrayIndexIsUint32 ? 1 : 0);
							w.i32(element.indexIp ?? -1);
						}
					}
					break;
				case "string-split-cursor":
					w.i32(region.propertyIp);
					writePropertyPlacement(w, region.propertyPlacement);
					w.u8(region.splitIdentity === "authority-invariant" ? 1 : 0);
					w.u8(region.trimIdentity === "authority-invariant" ? 1 : 0);
					w.i32(region.callee);
					w.i32(region.receiver);
					w.i32(region.separator);
					w.i32Array([...region.resultRegisters]);
					w.i32(region.index);
					w.i32(region.incrementIp);
					w.i32(region.advanceIp ?? -1);
					w.i32(region.elementIp);
					w.i32(region.trimPropertyIp);
					w.i32(region.trimIcIndex);
					w.i32(region.trimCallIp);
					w.i32Array([...region.primitiveStringLengthIps]);
					w.i32(region.exitIp);
					break;
				case "string-split-projection":
					w.i32(region.propertyIp);
					writePropertyPlacement(w, region.propertyPlacement);
					w.u8(region.splitIdentity === "authority-invariant" ? 1 : 0);
					w.i32(region.callIp);
					w.i32(region.callee);
					w.i32(region.receiver);
					w.i32(region.separatorIp);
					w.i32(region.separatorStringIndex);
					w.i32Array([...region.resultRegisters]);
					w.u32(region.loads.length);
					for (const load of region.loads) {
						w.i32(load.ip);
						w.u8(load.kind === "element" ? 1 : 2);
						w.i32(load.kind === "element" ? load.keyIp : -1);
						w.i32(load.kind === "element" ? load.index : -1);
						w.i32(load.dst);
					}
					break;
				case "numeric-fusion":
					w.u8(NUMERIC_FUSION_GUARD_TAGS[region.runtimeGuard]);
					w.u32(region.pairs.length);
					for (const pair of region.pairs) {
						w.i32(pair.firstIp);
						w.i32(pair.finishIp);
						w.u8(pair.firstUsePosition);
					}
					if (region.representation === "bigint-wrap-u64") {
						const leaves = region.bigIntWrapLeaves!;
						w.u32(leaves.length);
						for (const leaf of leaves) {
							w.i32(leaf.nodeIp);
							w.u8(leaf.position);
							w.i32(leaf.definitionIp);
							w.u8(leaf.kind === "constant" ? 0 : 1);
							if (leaf.kind === "constant") w.u64(leaf.bits);
						}
						const carry = region.carried;
						w.u8(carry === undefined ? 0 : 1);
						if (carry !== undefined) {
							w.i32(carry.nodeIp);
							w.u8(carry.position);
							w.i32(carry.register);
							w.u8(carry.width);
							w.u8(carry.signed ? 1 : 0);
							w.i32(carry.exitIp ?? -1);
						}
					}
					break;
				case "regexp-exec-projection":
					w.i32(region.propertyIp);
					writePropertyPlacement(w, region.propertyPlacement);
					w.i32(region.callIp);
					w.u8(region.lockedFreshLiteral ? 1 : 0);
					w.i32(region.lockedLiteral?.constructorIntrinsicIp ?? -1);
					w.i32(region.lockedLiteral?.constructIp ?? -1);
					w.i32(region.callee);
					w.i32(region.receiver);
					w.i32(region.input);
					w.i32(region.result);
					w.i32Array([...region.resultRegisters]);
					w.i32Array([...region.groupsRegisters]);
					w.u32(region.nullChecks.length);
					for (const check of region.nullChecks) {
						w.i32(check.comparisonIp);
						w.i32(check.nullIp);
					}
					w.u8(region.lastIndexEffect === "retained-call-twin" ? 1 : 0);
					w.u32(region.loads.length);
					for (const load of region.loads) {
						w.i32(load.ip);
						w.i32(load.keyIp);
						w.u8(
							load.selector.kind === "capture"
								? 0
								: load.selector.kind === "match-index"
									? 1
									: load.selector.kind === "groups"
										? 2
										: 3,
						);
						w.i32(
							load.selector.kind === "capture"
								? load.selector.index
								: load.selector.kind === "named-capture"
									? load.selector.nameStringIndex
									: -1,
						);
						w.i32(load.dst);
						const consumer = load.consumer;
						w.u8(
							consumer === undefined
								? 0
								: consumer.kind === "length"
									? 1
									: consumer.kind === "charCodeAtZero"
										? 2
										: consumer.kind === "number"
											? 3
											: 4,
						);
						if (consumer?.kind === "length") {
							w.i32(consumer.propertyIp);
						} else if (consumer?.kind === "charCodeAtZero") {
							w.i32(consumer.propertyIp);
							w.i32(consumer.callIp);
							w.i32(consumer.zeroIp ?? -1);
							w.u8(consumer.methodIdentity === "authority-invariant" ? 1 : 0);
						} else if (consumer?.kind === "number") {
							w.i32(consumer.intrinsicIp);
							w.i32(consumer.callIp);
						} else if (consumer?.kind === "asciiCaseLength") {
							w.i32(consumer.upperPropertyIp);
							w.i32(consumer.upperCallIp);
							w.i32(consumer.lowerPropertyIp);
							w.i32(consumer.lowerIcIndex);
							w.i32(consumer.lowerCallIp);
							w.i32Array([...consumer.resultMoveIps]);
							w.i32(consumer.lengthPropertyIp);
							w.u8(consumer.methodIdentity === "authority-invariant" ? 1 : 0);
						}
					}
					break;
				case "regexp-iterator-projection":
					w.i32(region.stepIp);
					w.i32(region.doneBranchIp);
					w.i32(region.exitIp);
					w.i32(region.iterator);
					w.i32(region.next);
					w.i32(region.value);
					w.i32(region.done);
					w.i32Array([...region.resultRegisters]);
					w.u8(region.statefulEffect === "iterator-last-index-retained-step" ? 1 : 0);
					w.u8(region.runtimeGuard === "exact-brand-next-realm-regexp" ? 1 : 0);
					w.u32(region.loads.length);
					for (const load of region.loads) {
						w.i32(load.ip);
						w.i32(load.keyIp);
						w.i32(load.captureIndex);
						w.i32(load.dst);
						w.i32(load.numberIntrinsicIp);
						w.i32(load.numberCallIp);
					}
					break;
				case "string-span":
					w.u8(CORE_STRING_SPAN_RANGE_METHODS.indexOf(region.rangeOperation));
					w.i32(region.propertyIp);
					writePropertyPlacement(w, region.propertyPlacement);
					w.u8(region.builtinIdentities === "authority-invariant" ? 1 : 0);
					w.i32(region.callIp);
					w.i32(region.receiver);
					w.i32Array([...region.resultRegisters]);
					w.u32(region.consumers.length);
					for (const consumer of region.consumers) {
						w.i32(consumer.ip);
						w.i32(consumer.value);
						w.u8(
							[
								"length",
								"equal",
								"number",
								"parseInt",
								"parseFloat",
								"isFinite",
								"isNaN",
								"materialize",
								"replaceProperty",
								"replaceCall",
								"replaceAllProperty",
								"replaceAllCall",
								"concatProperty",
								"concatCall",
								"repeatProperty",
								"repeatCall",
								"padStartProperty",
								"padStartCall",
								"padEndProperty",
								"padEndCall",
								"toLowerCaseProperty",
								"toLowerCaseCall",
								"toUpperCaseProperty",
								"toUpperCaseCall",
								"normalizeProperty",
								"normalizeCall",
								"localeCompareProperty",
								"localeCompareCall",
								"localeComparePrepared",
								"toLocaleLowerCaseProperty",
								"toLocaleLowerCaseCall",
								"toLocaleUpperCaseProperty",
								"toLocaleUpperCaseCall",
								"isWellFormedProperty",
								"isWellFormedCall",
								"toWellFormedProperty",
								"toWellFormedCall",
								"charCodeAtProperty",
								"charCodeAtCall",
								"codePointAtProperty",
								"codePointAtCall",
								"charAtProperty",
								"charAtCall",
								"atProperty",
								"indexOfProperty",
								"lastIndexOfProperty",
								"includesProperty",
								"startsWithProperty",
								"endsWithProperty",
								"atCall",
								"indexOfCall",
								"lastIndexOfCall",
								"includesCall",
								"startsWithCall",
								"endsWithCall",
							].indexOf(consumer.kind),
						);
					}
					break;
				case "string-method-chain":
					w.i32(region.propertyIp);
					w.i32(region.callIp);
					w.u8(CORE_STRING_METHOD_CHAIN_OPERATIONS.indexOf(region.operation));
					w.u8(region.methodIdentity === "authority-invariant" ? 1 : 0);
					w.u8(region.runtimeGuard === "primitive-string-receiver" ? 1 : 0);
					w.u8(region.evaluationOrder === "capture-property-before-arguments" ? 1 : 0);
					w.i32(region.propertyIcIndex);
					w.i32(region.callee);
					w.i32(region.receiver);
					w.i32(region.result);
					break;
				case "builtin-collection-call-chain":
					w.i32(region.propertyIp);
					w.i32(region.callIp);
					w.u8(taggedGuardedBuiltinOperation(region.operation));
					w.u8(region.runtimeGuard === "exact-collection-method" ? 1 : 0);
					w.u8(region.calleeGuard === "elided" ? 1 : 0);
					w.u8(region.evaluationOrder === "capture-property-before-arguments" ? 1 : 0);
					w.i32(region.propertyIcIndex);
					w.i32(region.callee);
					w.i32(region.receiver);
					w.i32(region.result);
					break;
				case "array-values-iterator-cursor":
				case "string-iterator-cursor":
				case "typed-array-iterator-cursor":
				case "map-iterator-cursor":
				case "set-iterator-cursor":
					w.i32(region.initializeIp);
					w.i32Array([...region.stepIps]);
					w.i32(region.iterator);
					w.i32(region.next);
					w.u8(region.runtimeGuard === "exact-iterator-brand-next-target" ? 1 : 0);
					w.u8(
						region.stateSynchronization === "authoritative-language-object"
							? 1
							: region.stateSynchronization === "materialize-before-observation"
								? 2
								: 0,
					);
					w.u8(region.suspension === "forbidden" ? 1 : 0);
					if (
						region.kind === "array-values-iterator-cursor" ||
						region.kind === "map-iterator-cursor" ||
						region.kind === "set-iterator-cursor"
					) {
						w.i32Array([...region.closeIps]);
					}
					break;
				case "iterator-result-virtualization":
					w.i32Array([...region.stepIps]);
					w.u8(region.runtimeGuard === "exact-builtin-iterator-next" ? 1 : 0);
					w.u8(region.correspondence === "done-value-observation" ? 1 : 0);
					w.u8(region.fallback === "materialize-result-then-observe" ? 1 : 0);
					break;
				case "iterator-entry-pair-virtualization":
					w.i32(region.cursorInitializeIp);
					w.i32(region.outerStepIp);
					w.i32(region.innerInitializeIp);
					w.i32Array([...region.innerStepIps]);
					w.i32Array([...region.innerCloseIps]);
					w.u8(region.runtimeGuard === "exact-entry-pair-cursor" ? 1 : 0);
					w.u8(region.correspondence === "entry-pair-elements" ? 1 : 0);
					w.u8(region.stateSynchronization === "authoritative-language-object" ? 1 : 0);
					w.u8(region.fallback === "materialize-entry-pair-then-iterate" ? 1 : 0);
					break;
				case "stack-object-plan":
					w.u32(region.sites.length);
					for (const site of region.sites) {
						w.i32(site.allocationIp);
						w.u8(site.mode === "elided" ? 0 : 1);
						w.i32(site.slotCount);
						// Only a call allocation has keys apart from its instruction.
						w.i32Array([...(site.keys ?? [])]);
						w.u32(site.accesses.length);
						for (const access of site.accesses) {
							w.i32(access.ip);
							w.i32(access.slot);
						}
						w.i32(site.inheritedAccessIp ?? -1);
						w.u32(site.materializations.length);
						for (const materialization of site.materializations) {
							w.i32(materialization.ip);
							w.u8({ return: 1, observe: 2, lend: 3 }[materialization.kind]);
							if (materialization.kind !== "return")
								w.i32Array([...materialization.values!]);
						}
					}
					break;
			}
		}
	}
}

function validateRegionEnvelope(
	fn: BytecodeFunction,
	region: VmRegion,
	claimed: Set<number>,
): void {
	const instructionIpValid = (ip: number) =>
		Number.isSafeInteger(ip) && ip >= 0 && ip < fn.instructions.length;
	if (
		region.anchors.length === 0 ||
		region.anchors.length > MAX_REGION_ANCHORS ||
		new Set(region.anchors).size !== region.anchors.length ||
		region.anchors.some((ip) => !instructionIpValid(ip)) ||
		region.claimedIps.length === 0 ||
		region.claimedIps.length > MAX_REGION_CLAIMS ||
		new Set(region.claimedIps).size !== region.claimedIps.length ||
		region.claimedIps.some(
			(ip) =>
				!instructionIpValid(ip) || (region.composition !== "overlay" && claimed.has(ip)),
		) ||
		region.anchors.some((ip) => !region.claimedIps.includes(ip)) ||
		region.controlFlow.ordinaryBlockIps.length === 0 ||
		region.controlFlow.ordinaryBlockIps.length > MAX_REGION_ORDINARY_BLOCKS ||
		new Set(region.controlFlow.ordinaryBlockIps).size !==
			region.controlFlow.ordinaryBlockIps.length ||
		region.controlFlow.ordinaryBlockIps.some((ip) => !instructionIpValid(ip)) ||
		region.controlFlow.exceptionalHandlerIps.length > MAX_REGION_ORDINARY_BLOCKS ||
		new Set(region.controlFlow.exceptionalHandlerIps).size !==
			region.controlFlow.exceptionalHandlerIps.length ||
		region.controlFlow.exceptionalHandlerIps.some(
			(ip) =>
				!instructionIpValid(ip) ||
				region.controlFlow.ordinaryBlockIps.includes(ip) ||
				!fn.handlers.some((handler) => handler.handlerIp === ip),
		) ||
		(region.kind !== "regexp-iterator-projection" &&
			region.kind !== "string-span" &&
			region.kind !== "string-method-chain" &&
			region.kind !== "builtin-collection-call-chain" &&
			region.kind !== "iterator-entry-pair-virtualization" &&
			region.kind !== "iterator-result-virtualization" &&
			region.kind !== "array-values-iterator-cursor" &&
			region.kind !== "string-iterator-cursor" &&
			region.kind !== "typed-array-iterator-cursor" &&
			region.kind !== "map-iterator-cursor" &&
			region.kind !== "set-iterator-cursor" &&
			region.controlFlow.exceptionalHandlerIps.length !== 0) ||
		!Number.isSafeInteger(region.cost.score) ||
		region.cost.score <= 0 ||
		region.cost.score > 0xffff_ffff ||
		!Number.isSafeInteger(region.cost.metadataOperations) ||
		region.cost.metadataOperations <= 0 ||
		region.cost.metadataOperations > MAX_REGION_CLAIMS ||
		!instructionIpValid(region.license.admission.anchorIp) ||
		!region.claimedIps.includes(region.license.admission.anchorIp)
	) {
		throw new RangeError("program-image-codec: invalid region envelope");
	}
}

function nativeCallPlanAt(
	plans: ReadonlyArray<NativeInstructionPlan | undefined>,
	ip: number,
): Extract<NativeInstructionPlan, { kind: "call" }> | undefined {
	const plan = plans[ip];
	return plan?.kind === "call" ? plan : undefined;
}

function validateRegion(
	fn: BytecodeFunction,
	region: VmRegion,
	claimed: Set<number>,
	stringConstants: ReadonlyArray<ReadonlyArray<number>>,
	bigintConstants: ReadonlyArray<bigint>,
	nativeInstructions: ReadonlyArray<NativeInstructionPlan | undefined>,
	registerRepresentations: ReadonlyArray<VmRegisterRepresentation>,
): void {
	validateRegionEnvelope(fn, region, claimed);
	switch (region.kind) {
		case "indexed-length-loop":
			validateIndexedLengthLoopRegion(
				fn,
				region,
				stringConstants,
				registerRepresentations,
			);
			break;
		case "string-split-cursor":
			validateStringSplitCursorRegion(fn, region, nativeInstructions);
			break;
		case "string-split-projection":
			validateStringSplitProjectionRegion(
				fn,
				region,
				stringConstants,
				nativeInstructions,
			);
			break;
		case "regexp-exec-projection":
			validateRegExpExecProjectionRegion(fn, region, stringConstants, nativeInstructions);
			break;
		case "regexp-iterator-projection":
			validateRegExpIteratorProjectionRegion(fn, region);
			break;
		case "string-span":
			validateStringSpanRegion(fn, region, stringConstants, nativeInstructions);
			break;
		case "string-method-chain":
			validateStringMethodChainRegion(fn, region, stringConstants, nativeInstructions);
			break;
		case "builtin-collection-call-chain":
			validateBuiltinCollectionCallChainRegion(
				fn,
				region,
				stringConstants,
				nativeInstructions,
			);
			break;
		case "array-values-iterator-cursor":
		case "string-iterator-cursor":
		case "typed-array-iterator-cursor":
		case "map-iterator-cursor":
		case "set-iterator-cursor":
			validateIteratorCursorRegion(fn, region);
			break;
		case "iterator-result-virtualization":
			validateIteratorResultVirtualizationRegion(fn, region);
			break;
		case "iterator-entry-pair-virtualization":
			validateIteratorEntryPairVirtualizationRegion(fn, region);
			break;
		case "stack-object-plan":
			validateStackObjectPlanRegion(fn, region);
			break;
		case "numeric-fusion":
			validateNumericFusionRegion(fn, region, bigintConstants, registerRepresentations);
			break;
	}
	if (region.composition !== "overlay") {
		for (const ip of region.claimedIps) claimed.add(ip);
	}
}

const NUMERIC_FUSION_GUARD_TAGS: Readonly<
	Record<Extract<VmRegion, { kind: "numeric-fusion" }>["runtimeGuard"], number>
> = { "primitive-number-operands": 1, "int32-operands": 2, "bigint-operands": 3 };

const NUMERIC_FUSION_TAGS: ReadonlyArray<
	| Pick<Extract<VmRegion, { kind: "numeric-fusion" }>, "representation" | "runtimeGuard">
	| undefined
> = [
	undefined,
	{ representation: "binary-pairs-f64", runtimeGuard: "primitive-number-operands" },
	{ representation: "binary-pairs-truncating-i32", runtimeGuard: "int32-operands" },
	{ representation: "bigint-wrap-u64", runtimeGuard: "bigint-operands" },
];

function validateNumericFusionRegion(
	fn: BytecodeFunction,
	region: Extract<VmRegion, { kind: "numeric-fusion" }>,
	bigintConstants: ReadonlyArray<bigint>,
	registerRepresentations: ReadonlyArray<VmRegisterRepresentation>,
): void {
	// A chain's pairs share their link ips: each pair starts where the previous one finished.
	const payloadIps = [
		...region.pairs.map((pair) => pair.firstIp),
		region.pairs.at(-1)?.finishIp ?? -1,
		...(region.bigIntWrapLeaves ?? []).flatMap((leaf) =>
			leaf.kind === "number-source" ? [leaf.definitionIp] : [],
		),
	];
	const startOperators = new Set([
		"+",
		"-",
		"*",
		"/",
		"%",
		"&",
		"|",
		"^",
		"<<",
		">>",
		">>>",
	]);
	const finishOperators = new Set([
		...startOperators,
		"<",
		"<=",
		">",
		">=",
		"==",
		"!=",
		"===",
		"!==",
	]);
	if (
		region.composition !== "overlay" ||
		region.license.guard.dependencies.length !== 0 ||
		region.license.guard.obligations.length !== 1 ||
		region.license.guard.obligations[0] !== "fallback" ||
		region.license.genericTwin !== "retained" ||
		region.license.materialization !== "none" ||
		VM_NUMERIC_FUSION_GUARDS[region.representation] === undefined ||
		region.runtimeGuard !== VM_NUMERIC_FUSION_GUARDS[region.representation] ||
		region.pairs.length === 0 ||
		region.pairs.length > 32 ||
		region.pairs.some(
			(pair, index) => index > 0 && pair.firstIp !== region.pairs[index - 1]!.finishIp,
		) ||
		region.anchors.length !== 2 ||
		region.anchors[0] !== region.pairs[0]!.firstIp ||
		region.anchors[1] !== region.pairs[0]!.finishIp ||
		new Set(payloadIps).size !== payloadIps.length ||
		payloadIps.length !== region.claimedIps.length ||
		payloadIps.some((ip) => !region.claimedIps.includes(ip)) ||
		region.cost.score !== region.pairs.length ||
		region.cost.metadataOperations !== payloadIps.length ||
		(region.representation === "bigint-wrap-u64") !==
			(region.bigIntWrapLeaves !== undefined) ||
		!vmBigIntWrapCarryIsValid(fn, region, registerRepresentations) ||
		(region.bigIntWrapLeaves !== undefined &&
			!vmBigIntWrapLeavesAreValid(
				fn,
				region.pairs,
				region.bigIntWrapLeaves,
				bigintConstants,
			)) ||
		region.pairs.some((pair, index) => {
			const first = fn.instructions[pair.firstIp];
			const finish = fn.instructions[pair.finishIp];
			if (region.representation === "bigint-wrap-u64")
				return (
					pair.firstIp >= pair.finishIp ||
					!vmBigIntWrapPairIsValid(
						first,
						finish,
						pair.firstUsePosition,
						index === region.pairs.length - 1,
					)
				);
			return (
				first?.opcode !== "BINARY" ||
				finish?.opcode !== "BINARY" ||
				!startOperators.has(first.operator) ||
				!finishOperators.has(finish.operator) ||
				(region.representation === "binary-pairs-truncating-i32" &&
					(!["+", "-"].includes(first.operator) ||
						!(
							index + 1 === region.pairs.length ? ["&", "|", "^", "<<", ">>"] : ["+", "-"]
						).includes(finish.operator))) ||
				(pair.firstUsePosition !== 1 && pair.firstUsePosition !== 2) ||
				(pair.firstUsePosition === 1 ? finish.left : finish.right) !== first.dst ||
				pair.firstIp >= pair.finishIp
			);
		})
	) {
		throw new RangeError("program-image-codec: invalid numeric-fusion region");
	}
}

function bytecodeReachability(fn: BytecodeFunction) {
	const handlers =
		fn.handlers.length === 0
			? []
			: vmExceptionHandlerTargets(fn.instructions.length, fn.handlers);
	return (
		pending: Array<number>,
		targets: ReadonlySet<number>,
		skip?: { readonly ip: number; readonly allowThrow: boolean },
	): boolean => {
		const visited = new Set<number>();
		while (pending.length > 0) {
			const ip = pending.pop()!;
			if (visited.has(ip)) continue;
			visited.add(ip);
			const instruction = fn.instructions[ip];
			if (instruction === undefined) continue;
			const skipped = ip === skip?.ip;
			const handler = handlers[ip];
			if (handler !== undefined && (!skipped || skip?.allowThrow === true))
				pending.push(handler);
			if (skipped) continue;
			if (targets.has(ip)) return true;
			const { opcode } = instruction;
			if (opcode === "JUMP" || opcode === "JUMP_IF") pending.push(instruction.targetIp);
			if (
				opcode !== "JUMP" &&
				opcode !== "RETURN" &&
				opcode !== "THROW" &&
				opcode !== "TERMINAL_YIELD"
			)
				pending.push(ip + 1);
		}
		return false;
	};
}

function bytecodeInstructionDominates(
	fn: BytecodeFunction,
	dominatorIp: number,
	dominatedIp: number,
): boolean {
	const target = new Set([dominatedIp]);
	const reaches = bytecodeReachability(fn);
	return (
		dominatorIp !== dominatedIp &&
		reaches([0], target) &&
		!reaches([0], target, { ip: dominatorIp, allowThrow: false })
	);
}

function bytecodeRegionSpansSuspension(
	fn: BytecodeFunction,
	initializeIp: number,
	uses: ReadonlyArray<number>,
): boolean {
	if (!fn.isGenerator && !fn.isAsync) return false;
	const resumeIps = nativeSuspensionIps(fn).map((ip) => ip + 1);
	return (
		resumeIps.length > 0 &&
		bytecodeReachability(fn)(resumeIps, new Set(uses), {
			ip: initializeIp,
			allowThrow: true,
		})
	);
}

function validateIndexedLengthLoopRegion(
	fn: BytecodeFunction,
	region: Extract<VmRegion, { kind: "indexed-length-loop" }>,
	stringConstants: ReadonlyArray<ReadonlyArray<number>>,
	registerRepresentations: ReadonlyArray<VmRegisterRepresentation>,
): void {
	const payloadIps = region.sites.flatMap(
		({ loadIp, comparisonIp, reverseInduction, elements }) => [
			loadIp,
			comparisonIp,
			...(reverseInduction === undefined
				? []
				: [reverseInduction.coercionIp, reverseInduction.updateIp]),
			...elements.flatMap(({ ip, indexIp }) =>
				indexIp === undefined ? [ip] : [indexIp, ip],
			),
		],
	);
	const elementCount = region.sites.reduce(
		(total, site) => total + site.elements.length,
		0,
	);
	if (
		region.composition !== undefined ||
		region.license.guard.dependencies.length !== 0 ||
		region.license.guard.obligations.length !== 1 ||
		region.license.guard.obligations[0] !== "fallback" ||
		region.license.genericTwin !== "retained" ||
		region.license.materialization !== "none" ||
		region.representation !== "live-indexed-length-loops" ||
		region.runtimeGuard !== "array-or-numeric-typed-array" ||
		region.sites.length === 0 ||
		region.sites.length > 32 ||
		region.anchors.length !== 2 ||
		region.anchors[0] !== region.sites[0]!.loadIp ||
		region.anchors[1] !== region.sites[0]!.comparisonIp ||
		new Set(payloadIps).size !== payloadIps.length ||
		payloadIps.length !== region.claimedIps.length ||
		payloadIps.some((ip) => !region.claimedIps.includes(ip)) ||
		region.cost.score !==
			region.sites.length * 4 +
				region.sites.filter(({ reverseInduction }) => reverseInduction !== undefined)
					.length *
					4 +
				elementCount * 3 ||
		region.cost.metadataOperations !== payloadIps.length ||
		region.sites.some((site) => {
			const { loadIp, comparisonIp, lengthPosition, reverseInduction, elements } = site;
			const load = fn.instructions[loadIp];
			const comparison = fn.instructions[comparisonIp];
			const other =
				comparison?.opcode === "BINARY"
					? lengthPosition === 1
						? comparison.right
						: comparison.left
					: -1;
			const length =
				comparison?.opcode === "BINARY"
					? lengthPosition === 1
						? comparison.left
						: comparison.right
					: -1;
			const coercion =
				reverseInduction === undefined
					? undefined
					: fn.instructions[reverseInduction.coercionIp];
			const update =
				reverseInduction === undefined
					? undefined
					: fn.instructions[reverseInduction.updateIp];
			return (
				(load?.opcode !== "LOAD_PROPERTY_STATIC" &&
					load?.opcode !== "LOAD_PROPERTY_STATIC_ARRAY_LENGTH") ||
				String.fromCharCode(...(stringConstants[load.stringIndex] ?? [])) !== "length" ||
				comparison?.opcode !== "BINARY" ||
				!["<", "<=", ">", ">=", "==", "!=", "===", "!=="].includes(comparison.operator) ||
				(lengthPosition !== 1 && lengthPosition !== 2) ||
				(reverseInduction === undefined
					? length !== load.dst ||
						(registerRepresentations[other] !== "int32" &&
							registerRepresentations[other] !== "number")
					: comparison.operator !== ">" ||
						coercion?.opcode !== "UNARY" ||
						coercion.operator !== "tonumeric" ||
						update?.opcode !== "UNARY" ||
						update.operator !== "decrement" ||
						coercion.dst !== update.src ||
						!nativeLoopUpdateTransportsValue(
							fn,
							reverseInduction.updateIp,
							-1,
							comparisonIp,
							length,
						)) ||
				!bytecodeInstructionDominates(fn, loadIp, comparisonIp) ||
				bytecodeRegionSpansSuspension(fn, loadIp, [
					comparisonIp,
					...(reverseInduction === undefined
						? []
						: [reverseInduction.coercionIp, reverseInduction.updateIp]),
					...elements.map(({ ip }) => ip),
				]) ||
				elements.length > 8 ||
				elements.some(({ ip, kind, arrayIndexIsUint32, indexIp }) => {
					const element = fn.instructions[ip];
					const indexed = indexIp === undefined ? undefined : fn.instructions[indexIp];
					return (
						ip <= comparisonIp ||
						typeof arrayIndexIsUint32 !== "boolean" ||
						(arrayIndexIsUint32 &&
							!(
								(lengthPosition === 1 && comparison.operator === ">") ||
								(lengthPosition === 2 && comparison.operator === "<")
							)) ||
						(kind === "load"
							? element?.opcode !== "LOAD_PROPERTY"
							: element?.opcode !== "STORE_PROPERTY") ||
						(element?.opcode === "LOAD_PROPERTY" || element?.opcode === "STORE_PROPERTY"
							? element.object !== load.object ||
								(reverseInduction === undefined
									? element.key !== other
									: indexIp === undefined
										? element.key !== length
										: indexed?.opcode !== "BINARY" ||
											indexed.operator !== "-" ||
											indexed.left !== length ||
											element.key !== indexed.dst)
							: true)
					);
				})
			);
		})
	) {
		throw new RangeError("program-image-codec: invalid indexed-length-loop region");
	}
}

function validateStackObjectPlanRegion(
	fn: BytecodeFunction,
	region: Extract<VmRegion, { kind: "stack-object-plan" }>,
): void {
	const { dependencyMask } = stackObjectPlanGuardMasks(region.license);
	const payload = new Set<number>();
	const allocationIps = new Set<number>();
	let inheritedAccessCount = 0;
	let materializationCount = 0;
	let totalSlots = 0;
	let valid =
		region.representation === "activation-local-fixed-shape-objects" &&
		region.sites.length > 0 &&
		region.sites.length <= 8 &&
		region.anchors.length === region.sites.length &&
		region.controlFlow.exceptionalHandlerIps.length === 0;
	for (let siteIndex = 0; siteIndex < region.sites.length; siteIndex++) {
		const site = region.sites[siteIndex]!;
		const allocation = fn.instructions[site.allocationIp];
		const keys = allocation === undefined ? undefined : stackObjectKeys(allocation, site);
		if (
			allocationIps.has(site.allocationIp) ||
			(site.mode !== "elided" && site.mode !== "activation-local") ||
			(site.mode === "elided" &&
				(site.accesses.length !== 0 ||
					site.inheritedAccessIp !== undefined ||
					site.materializations.length !== 0)) ||
			region.anchors[siteIndex] !== site.allocationIp ||
			keys === undefined ||
			keys.length !== site.slotCount ||
			site.slotCount < 0 ||
			site.slotCount > 256
		) {
			valid = false;
		}
		validateNativeStackObject(fn.instructions, site, fn.handlers);
		allocationIps.add(site.allocationIp);
		totalSlots += site.slotCount;
		payload.add(site.allocationIp);
		for (const access of site.accesses) {
			const instruction = fn.instructions[access.ip];
			if (
				(instruction?.opcode !== "LOAD_PROPERTY_STATIC" &&
					instruction?.opcode !== "STORE_PROPERTY_STATIC" &&
					instruction?.opcode !== "LOAD_PROPERTY_STATIC_KNOWN_OWN_SLOT" &&
					instruction?.opcode !== "STORE_PROPERTY_STATIC_KNOWN_OWN_SLOT") ||
				access.slot < 0 ||
				access.slot >= site.slotCount ||
				keys?.[access.slot] !== instruction.stringIndex ||
				payload.has(access.ip)
			) {
				valid = false;
			}
			payload.add(access.ip);
		}
		if (site.inheritedAccessIp !== undefined) {
			inheritedAccessCount++;
			if (
				fn.instructions[site.inheritedAccessIp]?.opcode !== "LOAD_PROPERTY_STATIC" ||
				payload.has(site.inheritedAccessIp)
			) {
				valid = false;
			}
			payload.add(site.inheritedAccessIp);
		}
		for (const materialization of site.materializations) {
			materializationCount++;
			const instruction = fn.instructions[materialization.ip];
			const lend = materialization.kind === "lend";
			if (
				(materialization.kind === "return"
					? instruction?.opcode !== "RETURN"
					: materialization.values === undefined ||
						materialization.values.length === 0 ||
						(lend && instruction?.opcode !== "CALL")) ||
				(!lend && payload.has(materialization.ip))
			) {
				valid = false;
			}
			// Lends are unclaimed: several plans may lend to one call.
			if (!lend) payload.add(materialization.ip);
		}
	}
	if (
		totalSlots > 256 ||
		(inheritedAccessCount === 0 ? dependencyMask !== 0 : dependencyMask === 0) ||
		(region.license.materialization === "on-demand") !==
			(materializationCount > 0 || inheritedAccessCount > 0) ||
		region.cost.metadataOperations !== payload.size ||
		payload.size !== region.claimedIps.length ||
		region.claimedIps.some((ip) => !payload.has(ip)) ||
		region.claimedIps.some((ip) => !region.controlFlow.ordinaryBlockIps.includes(ip))
	) {
		valid = false;
	}
	if (!valid)
		throw new RangeError("program-image-codec: invalid stack-object plan region");
}

function validateStringSpanRegion(
	fn: BytecodeFunction,
	region: Extract<VmRegion, { kind: "string-span" }>,
	stringConstants: ReadonlyArray<ReadonlyArray<number>>,
	nativeInstructions: ReadonlyArray<NativeInstructionPlan | undefined>,
): void {
	stringSpanGuardMasks(region.license);
	validateNativeStringSpan(fn.instructions, region, stringConstants, fn.handlers);
	const call = fn.instructions[region.callIp];
	const plan = nativeCallPlanAt(nativeInstructions, region.callIp);
	const identity =
		call?.opcode === "CALL_KNOWN" ||
		(plan?.guardedBuiltinCall !== undefined &&
			vmGuardIsWorldInvariant(plan.guardedBuiltinCall.guard))
			? "authority-invariant"
			: "runtime-guarded";
	const handlers = new Set(
		fn.handlers
			.filter((handler) =>
				region.claimedIps.some((ip) => ip >= handler.startIp && ip < handler.endIp),
			)
			.map((handler) => handler.handlerIp),
	);
	if (
		region.builtinIdentities !== identity ||
		(call?.opcode === "CALL" &&
			plan?.guardedBuiltinCall?.operation !==
				`String.prototype.${region.rangeOperation}`) ||
		handlers.size !== region.controlFlow.exceptionalHandlerIps.length ||
		region.controlFlow.exceptionalHandlerIps.some((ip) => !handlers.has(ip))
	)
		throw new RangeError("program-image-codec: invalid string-span authority");
}

function validateStringMethodChainRegion(
	fn: BytecodeFunction,
	region: Extract<VmRegion, { kind: "string-method-chain" }>,
	stringConstants: ReadonlyArray<ReadonlyArray<number>>,
	nativeInstructions: ReadonlyArray<NativeInstructionPlan | undefined>,
): void {
	stringMethodChainGuardMasks(region.license);
	const property = fn.instructions[region.propertyIp];
	const call = fn.instructions[region.callIp];
	const callPlan = nativeCallPlanAt(nativeInstructions, region.callIp);
	const expectedMethodIdentity =
		callPlan?.guardedBuiltinCall !== undefined &&
		vmGuardIsWorldInvariant(callPlan.guardedBuiltinCall.guard)
			? "authority-invariant"
			: "runtime-guarded";
	const activeHandlers = new Set<number>();
	for (const ip of region.claimedIps) {
		for (const handler of fn.handlers) {
			if (ip >= handler.startIp && ip < handler.endIp) {
				activeHandlers.add(handler.handlerIp);
			}
		}
	}
	if (
		region.representation !== "captured-string-method" ||
		region.anchors.length !== 2 ||
		region.anchors[0] !== region.propertyIp ||
		region.anchors[1] !== region.callIp ||
		region.claimedIps.length !== 2 ||
		!region.claimedIps.includes(region.propertyIp) ||
		!region.claimedIps.includes(region.callIp) ||
		region.license.admission.anchorIp !== region.propertyIp ||
		property?.opcode !== "LOAD_PROPERTY_STATIC" ||
		String.fromCharCode(...(stringConstants[property.stringIndex] ?? [])) !==
			region.operation.split(".").at(-1) ||
		property.icIndex !== region.propertyIcIndex ||
		call?.opcode !== "CALL" ||
		!vmStringMethodChainAdmitsCall(callPlan, region.operation) ||
		(region.operation === "String.prototype.charCodeAt" && call.arguments.length > 1) ||
		property.dst !== call.callee ||
		property.object !== call.thisValue ||
		region.propertyIp >= region.callIp ||
		region.methodIdentity !== expectedMethodIdentity ||
		region.runtimeGuard !== "primitive-string-receiver" ||
		region.evaluationOrder !== "capture-property-before-arguments" ||
		region.callee !== call.callee ||
		region.receiver !== call.thisValue ||
		region.result !== call.dst ||
		region.cost.score !== 12 ||
		region.cost.metadataOperations !== 2 ||
		activeHandlers.size !== region.controlFlow.exceptionalHandlerIps.length ||
		region.controlFlow.exceptionalHandlerIps.some((ip) => !activeHandlers.has(ip))
	) {
		throw new RangeError("program-image-codec: invalid String method chain region");
	}
}

function validateBuiltinCollectionCallChainRegion(
	fn: BytecodeFunction,
	region: Extract<VmRegion, { kind: "builtin-collection-call-chain" }>,
	stringConstants: ReadonlyArray<ReadonlyArray<number>>,
	nativeInstructions: ReadonlyArray<NativeInstructionPlan | undefined>,
): void {
	const { dependencyMask } = builtinCollectionCallChainGuardMasks(region.license);
	const property = fn.instructions[region.propertyIp];
	const call = fn.instructions[region.callIp];
	const callPlan = nativeCallPlanAt(nativeInstructions, region.callIp);
	const activeHandlers = new Set<number>();
	for (const ip of region.claimedIps) {
		for (const handler of fn.handlers) {
			if (ip >= handler.startIp && ip < handler.endIp)
				activeHandlers.add(handler.handlerIp);
		}
	}
	if (
		region.representation !== "captured-collection-method" ||
		region.anchors.length !== 2 ||
		region.anchors[0] !== region.propertyIp ||
		region.anchors[1] !== region.callIp ||
		region.claimedIps.length !== 2 ||
		!region.claimedIps.includes(region.propertyIp) ||
		!region.claimedIps.includes(region.callIp) ||
		region.license.admission.anchorIp !== region.propertyIp ||
		property?.opcode !== "LOAD_PROPERTY_STATIC" ||
		String.fromCharCode(...(stringConstants[property.stringIndex] ?? [])) !==
			region.operation.split(".").at(-1) ||
		property.icIndex !== region.propertyIcIndex ||
		call?.opcode !== "CALL" ||
		callPlan?.guardedBuiltinCall?.operation !== region.operation ||
		property.dst !== call.callee ||
		property.object !== call.thisValue ||
		region.propertyIp >= region.callIp ||
		region.runtimeGuard !== "exact-collection-method" ||
		(region.calleeGuard !== "required" &&
			(region.calleeGuard !== "elided" ||
				dependencyMask !== 1 ||
				callPlan?.exactCollectionReceiver !== region.operation.split(".")[0])) ||
		region.evaluationOrder !== "capture-property-before-arguments" ||
		region.callee !== call.callee ||
		region.receiver !== call.thisValue ||
		region.result !== call.dst ||
		region.cost.score !== 14 ||
		region.cost.metadataOperations !== 2 ||
		activeHandlers.size !== region.controlFlow.exceptionalHandlerIps.length ||
		region.controlFlow.exceptionalHandlerIps.some((ip) => !activeHandlers.has(ip))
	) {
		throw new RangeError("program-image-codec: invalid builtin collection chain region");
	}
}

type VmIteratorCursorRegion = Extract<
	VmRegion,
	{
		kind:
			| "array-values-iterator-cursor"
			| "string-iterator-cursor"
			| "typed-array-iterator-cursor"
			| "map-iterator-cursor"
			| "set-iterator-cursor";
	}
>;

function validateIteratorCursorRegion(
	fn: BytecodeFunction,
	region: VmIteratorCursorRegion,
): void {
	const expected = {
		"array-values-iterator-cursor": ["array-values-authoritative-cursor", "array-values"],
		"string-iterator-cursor": ["string-authoritative-cursor", "string"],
		"typed-array-iterator-cursor": [
			"typed-array-authoritative-cursor",
			"typed-array-values",
		],
		"map-iterator-cursor": ["map-authoritative-cursor", "map"],
		"set-iterator-cursor": ["set-authoritative-cursor", "set"],
	} as const;
	const [representation, protocol] = expected[region.kind];
	const initialize = fn.instructions[region.initializeIp];
	const deferrable =
		region.kind === "array-values-iterator-cursor" ||
		region.kind === "map-iterator-cursor" ||
		region.kind === "set-iterator-cursor";
	const closeIps = deferrable ? region.closeIps : [];
	const payload = [region.initializeIp, ...region.stepIps, ...closeIps];
	const activeHandlers = new Set<number>();
	for (const ip of payload) {
		for (const handler of fn.handlers) {
			if (ip >= handler.startIp && ip < handler.endIp) {
				activeHandlers.add(handler.handlerIp);
			}
		}
	}
	if (
		region.representation !== representation ||
		region.protocol !== protocol ||
		region.runtimeGuard !== "exact-iterator-brand-next-target" ||
		(region.stateSynchronization !== "authoritative-language-object" && !deferrable) ||
		(region.stateSynchronization === "authoritative-language-object" &&
			closeIps.length !== 0) ||
		closeIps.length > 32 ||
		closeIps.some((ip) => fn.instructions[ip]?.opcode !== "ITERATOR_CLOSE") ||
		region.suspension !== "forbidden" ||
		region.composition !== undefined ||
		region.license.guard.dependencies.length !== 0 ||
		region.license.guard.obligations.length !== 1 ||
		region.license.guard.obligations[0] !== "fallback" ||
		region.license.genericTwin !== "retained" ||
		region.license.materialization !== "none" ||
		region.license.admission.mode !== "stable" ||
		region.license.admission.anchorIp !== region.initializeIp ||
		region.anchors.length !== 2 ||
		region.anchors[0] !== region.initializeIp ||
		region.anchors[1] !== region.stepIps[0] ||
		initialize?.opcode !== "GET_ITERATOR" ||
		initialize.iteratorDst !== region.iterator ||
		initialize.nextDst !== region.next ||
		region.stepIps.length === 0 ||
		region.stepIps.length > 32 ||
		bytecodeRegionSpansSuspension(fn, region.initializeIp, payload) ||
		new Set(payload).size !== payload.length ||
		payload.length !== region.claimedIps.length ||
		payload.some((ip) => !region.claimedIps.includes(ip)) ||
		region.stepIps.some((ip) => {
			const step = fn.instructions[ip];
			return (
				step?.opcode !== "ITERATOR_STEP" ||
				step.iterator !== region.iterator ||
				step.next !== region.next
			);
		}) ||
		region.cost.score !== region.stepIps.length * 8 ||
		region.cost.metadataOperations !== payload.length ||
		activeHandlers.size !== region.controlFlow.exceptionalHandlerIps.length ||
		region.controlFlow.exceptionalHandlerIps.some((ip) => !activeHandlers.has(ip))
	) {
		throw new RangeError(`program-image-codec: invalid ${region.kind} region`);
	}
}

function validateIteratorResultVirtualizationRegion(
	fn: BytecodeFunction,
	region: Extract<VmRegion, { kind: "iterator-result-virtualization" }>,
): void {
	const activeHandlers = new Set<number>();
	for (const ip of region.stepIps) {
		for (const handler of fn.handlers) {
			if (ip >= handler.startIp && ip < handler.endIp) {
				activeHandlers.add(handler.handlerIp);
			}
		}
	}
	if (
		region.representation !== "virtual-iterator-result" ||
		region.composition !== "overlay" ||
		region.runtimeGuard !== "exact-builtin-iterator-next" ||
		region.correspondence !== "done-value-observation" ||
		region.fallback !== "materialize-result-then-observe" ||
		region.license.guard.dependencies.length !== 0 ||
		region.license.guard.obligations.length !== 2 ||
		region.license.guard.obligations[0] !== "fallback" ||
		region.license.guard.obligations[1] !== "materialize" ||
		region.license.genericTwin !== "retained" ||
		region.license.materialization !== "on-demand" ||
		region.license.admission.mode !== "stable" ||
		region.license.admission.anchorIp !== region.stepIps[0] ||
		region.anchors.length !== 1 ||
		region.anchors[0] !== region.stepIps[0] ||
		region.stepIps.length === 0 ||
		region.stepIps.length > 64 ||
		new Set(region.stepIps).size !== region.stepIps.length ||
		region.stepIps.length !== region.claimedIps.length ||
		region.stepIps.some(
			(ip) =>
				!region.claimedIps.includes(ip) ||
				fn.instructions[ip]?.opcode !== "ITERATOR_STEP",
		) ||
		region.cost.score !== region.stepIps.length * 6 ||
		region.cost.metadataOperations !== region.stepIps.length ||
		activeHandlers.size !== region.controlFlow.exceptionalHandlerIps.length ||
		region.controlFlow.exceptionalHandlerIps.some((ip) => !activeHandlers.has(ip))
	) {
		throw new RangeError(
			"program-image-codec: invalid iterator-result virtualization region",
		);
	}
}

function validateIteratorEntryPairVirtualizationRegion(
	fn: BytecodeFunction,
	region: Extract<VmRegion, { kind: "iterator-entry-pair-virtualization" }>,
): void {
	iteratorEntryPairGuardMasks(region.license);
	const cursorInitialize = fn.instructions[region.cursorInitializeIp];
	const outerStep = fn.instructions[region.outerStepIp];
	const innerInitialize = fn.instructions[region.innerInitializeIp];
	const payload = [
		region.cursorInitializeIp,
		region.outerStepIp,
		region.innerInitializeIp,
		...region.innerStepIps,
		...region.innerCloseIps,
	];
	const activeHandlers = new Set<number>();
	for (const ip of payload) {
		for (const handler of fn.handlers) {
			if (ip >= handler.startIp && ip < handler.endIp)
				activeHandlers.add(handler.handlerIp);
		}
	}
	if (
		region.representation !== "virtual-iterator-entry-pair" ||
		region.composition !== "overlay" ||
		region.runtimeGuard !== "exact-entry-pair-cursor" ||
		region.correspondence !== "entry-pair-elements" ||
		region.stateSynchronization !== "authoritative-language-object" ||
		region.fallback !== "materialize-entry-pair-then-iterate" ||
		region.license.admission.anchorIp !== region.outerStepIp ||
		region.anchors.length !== 2 ||
		region.anchors[0] !== region.outerStepIp ||
		region.anchors[1] !== region.innerInitializeIp ||
		region.innerStepIps.length !== 2 ||
		region.innerCloseIps.length > 8 ||
		bytecodeRegionSpansSuspension(fn, region.cursorInitializeIp, payload) ||
		new Set(payload).size !== payload.length ||
		payload.length !== region.claimedIps.length ||
		payload.some((ip) => !region.claimedIps.includes(ip)) ||
		cursorInitialize?.opcode !== "GET_ITERATOR" ||
		outerStep?.opcode !== "ITERATOR_STEP" ||
		outerStep.iterator !== cursorInitialize.iteratorDst ||
		outerStep.next !== cursorInitialize.nextDst ||
		innerInitialize?.opcode !== "GET_ITERATOR" ||
		innerInitialize.source !== outerStep.valueDst ||
		region.innerStepIps.some((ip) => {
			const step = fn.instructions[ip];
			return (
				step?.opcode !== "ITERATOR_STEP" ||
				step.iterator !== innerInitialize.iteratorDst ||
				step.next !== innerInitialize.nextDst
			);
		}) ||
		region.innerCloseIps.some((ip) => {
			const close = fn.instructions[ip];
			return (
				close?.opcode !== "ITERATOR_CLOSE" ||
				close.iterator !== innerInitialize.iteratorDst
			);
		}) ||
		region.cost.score !== 32 ||
		region.cost.metadataOperations !== payload.length ||
		activeHandlers.size !== region.controlFlow.exceptionalHandlerIps.length ||
		region.controlFlow.exceptionalHandlerIps.some((ip) => !activeHandlers.has(ip))
	) {
		throw new RangeError("program-image-codec: invalid iterator entry-pair region");
	}
}

function validateRegExpExecProjectionRegion(
	fn: BytecodeFunction,
	region: Extract<VmRegion, { kind: "regexp-exec-projection" }>,
	stringConstants: ReadonlyArray<ReadonlyArray<number>>,
	nativeInstructions: ReadonlyArray<NativeInstructionPlan | undefined>,
): void {
	regexpExecProjectionGuardMasks(region.license);
	const property = fn.instructions[region.propertyIp];
	const call = fn.instructions[region.callIp];
	const callPlan = nativeCallPlanAt(nativeInstructions, region.callIp);
	const aliases = new Set(region.resultRegisters);
	let valid =
		region.representation === "regexp-capture-spans" &&
		region.lastIndexEffect === "retained-call-twin" &&
		region.anchors.length === (region.loads.length === 0 ? 1 : 2) &&
		region.anchors[0] === region.callIp &&
		region.anchors[1] === region.loads[0]?.ip &&
		(call?.opcode === "CALL" || call?.opcode === "CALL_KNOWN") &&
		call.arguments.length === 1 &&
		(call.opcode === "CALL_KNOWN"
			? call.operation === "RegExp.prototype.exec" &&
				!call.construct &&
				call.argumentMode === undefined &&
				region.propertyIp === -1
			: property?.opcode === "LOAD_PROPERTY_STATIC" &&
				((callPlan?.guardedBuiltinCall?.operation === "RegExp.prototype.exec" &&
					String.fromCharCode(...(stringConstants[property.stringIndex] ?? [])) ===
						"exec") ||
					(region.loads.length === 0 &&
						region.nullChecks.length > 0 &&
						callPlan?.guardedBuiltinCall?.operation === "String.prototype.match" &&
						String.fromCharCode(...(stringConstants[property.stringIndex] ?? [])) ===
							"match")) &&
				property.dst === call.callee &&
				property.object === call.thisValue) &&
		// Encoding invariant, not a placement decision: reverse-postorder layout emits a
		// producer's block before its consumer's, so an in-place load precedes its call.
		// Whether the load runs there at all is `propertyPlacement`, checked next.
		region.propertyIp < region.callIp &&
		propertyPlacementHolds(
			fn,
			region.propertyPlacement,
			region.propertyIp,
			region.callIp,
		) &&
		(region.propertyPlacement !== "call-fallback" || region.lockedFreshLiteral) &&
		region.callee === (call.opcode === "CALL" ? call.callee : -1) &&
		region.receiver === call.thisValue &&
		region.input === call.arguments[0] &&
		region.result === call.dst &&
		aliases.has(call.dst) &&
		region.resultRegisters.length > 0 &&
		region.resultRegisters.length <= MAX_REGION_CLAIMS &&
		new Set(region.resultRegisters).size === region.resultRegisters.length &&
		region.resultRegisters.every(
			(register) =>
				Number.isInteger(register) && register >= 0 && register < fn.registerCount,
		) &&
		region.loads.length <= 8 &&
		region.groupsRegisters.length <= MAX_REGION_CLAIMS &&
		new Set(region.groupsRegisters).size === region.groupsRegisters.length &&
		region.groupsRegisters.every(
			(register) =>
				Number.isInteger(register) && register >= 0 && register < fn.registerCount,
		);
	for (const check of region.nullChecks) {
		const comparison = fn.instructions[check.comparisonIp];
		const nullValue = fn.instructions[check.nullIp];
		if (
			comparison?.opcode !== "BINARY" ||
			(comparison.operator !== "===" && comparison.operator !== "!==") ||
			nullValue?.opcode !== "CREATE_NULL" ||
			(!aliases.has(comparison.left) && !aliases.has(comparison.right)) ||
			(comparison.left !== nullValue.dst && comparison.right !== nullValue.dst)
		) {
			valid = false;
		}
	}
	if (region.lockedFreshLiteral !== (region.lockedLiteral !== undefined)) valid = false;
	if (region.lockedLiteral !== undefined) {
		const intrinsic = fn.instructions[region.lockedLiteral.constructorIntrinsicIp];
		const construct = fn.instructions[region.lockedLiteral.constructIp];
		if (
			!region.license.guard.dependencies.every(
				(dependency) => dependency.kind === "world",
			) ||
			!(
				(intrinsic?.opcode === "LOAD_INTRINSIC" && intrinsic.intrinsic === "RegExp") ||
				(intrinsic?.opcode === "LOAD_PRIMORDIAL" &&
					primordialNodeAt(intrinsic.nodeIndex)?.[0] === "RegExp")
			) ||
			!(construct?.opcode === "CONSTRUCT"
				? construct.callee === intrinsic.dst
				: construct?.opcode === "CALL_KNOWN" &&
					construct.operation === "RegExp" &&
					construct.construct === true &&
					construct.argumentMode === undefined &&
					construct.thisValue === intrinsic.dst) ||
			(construct?.opcode !== "CONSTRUCT" && construct?.opcode !== "CALL_KNOWN") ||
			construct.dst !== region.receiver
		) {
			valid = false;
		}
	}
	const payload = new Set<number>(
		[region.propertyIp, region.callIp].filter((ip) => ip >= 0),
	);
	for (const check of region.nullChecks) {
		payload.add(check.comparisonIp);
		payload.add(check.nullIp);
	}
	if (region.lockedLiteral !== undefined) {
		payload.add(region.lockedLiteral.constructorIntrinsicIp);
		payload.add(region.lockedLiteral.constructIp);
	}
	const loadIps = new Set<number>();
	const expectedProjectedStringMethodIdentity = vmGuardIsWorldInvariant(
		region.license.guard,
	)
		? "authority-invariant"
		: "runtime-guarded";
	const staticPropertyMatches = (
		instruction: BytecodeInstruction | undefined,
		object: number,
		name: string,
	): instruction is Extract<BytecodeInstruction, { opcode: "LOAD_PROPERTY_STATIC" }> =>
		instruction?.opcode === "LOAD_PROPERTY_STATIC" &&
		instruction.object === object &&
		String.fromCharCode(...(stringConstants[instruction.stringIndex] ?? [])) === name;
	for (const load of region.loads) {
		payload.add(load.ip);
		if (load.keyIp >= 0) payload.add(load.keyIp);
		if (
			!vmRegExpProjectionLoadMatches(
				fn.instructions,
				load,
				aliases,
				new Set(region.groupsRegisters),
				stringConstants,
			) ||
			loadIps.has(load.ip)
		)
			valid = false;
		loadIps.add(load.ip);
		const consumer = load.consumer;
		if (consumer?.kind === "length") {
			payload.add(consumer.propertyIp);
			const length = fn.instructions[consumer.propertyIp];
			valid &&= staticPropertyMatches(length, load.dst, "length");
		} else if (consumer?.kind === "charCodeAtZero") {
			payload.add(consumer.propertyIp);
			payload.add(consumer.callIp);
			if (consumer.zeroIp !== undefined) payload.add(consumer.zeroIp);
			const propertyInstruction = fn.instructions[consumer.propertyIp];
			const callInstruction = fn.instructions[consumer.callIp];
			const argument =
				callInstruction?.opcode === "CALL" && callInstruction.arguments[0] !== undefined
					? decodeVmValueOperand(callInstruction.arguments[0])
					: undefined;
			const zero =
				consumer.zeroIp === undefined ? undefined : fn.instructions[consumer.zeroIp];
			const zeroArgument =
				argument?.kind === "number" && Object.is(argument.value, 0)
					? true
					: argument?.kind === "register" &&
						zero?.opcode === "CREATE_NUMBER" &&
						Object.is(zero.value, 0) &&
						argument.register === zero.dst;
			valid &&=
				consumer.methodIdentity === expectedProjectedStringMethodIdentity &&
				staticPropertyMatches(propertyInstruction, load.dst, "charCodeAt") &&
				callInstruction?.opcode === "CALL" &&
				callInstruction.callee === propertyInstruction.dst &&
				callInstruction.thisValue === load.dst &&
				callInstruction.arguments.length === 1 &&
				zeroArgument;
		} else if (consumer?.kind === "number") {
			if (consumer.intrinsicIp >= 0) payload.add(consumer.intrinsicIp);
			payload.add(consumer.callIp);
			const intrinsic = fn.instructions[consumer.intrinsicIp];
			const numberCall = fn.instructions[consumer.callIp];
			const argument =
				(numberCall?.opcode === "CALL" || numberCall?.opcode === "CALL_KNOWN") &&
				numberCall.arguments[0] !== undefined
					? decodeVmValueOperand(numberCall.arguments[0])
					: undefined;
			valid &&=
				(numberCall?.opcode === "CALL" || numberCall?.opcode === "CALL_KNOWN") &&
				(numberCall.opcode === "CALL_KNOWN"
					? numberCall.operation === "Number" &&
						!numberCall.construct &&
						numberCall.argumentMode === undefined &&
						consumer.intrinsicIp === -1
					: intrinsic?.opcode === "LOAD_INTRINSIC" &&
						intrinsic.intrinsic === "Number" &&
						numberCall.callee === intrinsic.dst) &&
				numberCall.arguments.length === 1 &&
				argument?.kind === "register" &&
				argument.register === load.dst;
		} else if (consumer?.kind === "asciiCaseLength") {
			for (const ip of [
				consumer.upperPropertyIp,
				consumer.upperCallIp,
				consumer.lowerPropertyIp,
				consumer.lowerCallIp,
				...consumer.resultMoveIps,
				consumer.lengthPropertyIp,
			]) {
				payload.add(ip);
			}
			const upperProperty = fn.instructions[consumer.upperPropertyIp];
			const upperCall = fn.instructions[consumer.upperCallIp];
			const lowerProperty = fn.instructions[consumer.lowerPropertyIp];
			const lowerCall = fn.instructions[consumer.lowerCallIp];
			let lowerResult = lowerCall?.opcode === "CALL" ? lowerCall.dst : -1;
			let movesValid = lowerResult >= 0;
			for (const ip of consumer.resultMoveIps) {
				const move = fn.instructions[ip];
				if (move?.opcode !== "MOVE" || move.src !== lowerResult) {
					movesValid = false;
					break;
				}
				lowerResult = move.dst;
			}
			const lengthProperty = fn.instructions[consumer.lengthPropertyIp];
			valid &&=
				consumer.methodIdentity === expectedProjectedStringMethodIdentity &&
				staticPropertyMatches(upperProperty, load.dst, "toUpperCase") &&
				upperCall?.opcode === "CALL" &&
				upperCall.callee === upperProperty.dst &&
				upperCall.thisValue === load.dst &&
				upperCall.arguments.length === 0 &&
				staticPropertyMatches(lowerProperty, upperCall.dst, "toLowerCase") &&
				lowerCall?.opcode === "CALL" &&
				lowerCall.callee === lowerProperty.dst &&
				lowerCall.thisValue === upperCall.dst &&
				lowerCall.arguments.length === 0 &&
				movesValid &&
				staticPropertyMatches(lengthProperty, lowerResult, "length");
		}
	}
	if (
		!valid ||
		region.cost.metadataOperations !== payload.size ||
		payload.size !== region.claimedIps.length ||
		region.claimedIps.some((ip) => !payload.has(ip))
	) {
		throw new RangeError("program-image-codec: invalid RegExp.exec projection region");
	}
}

function validateRegExpIteratorProjectionRegion(
	fn: BytecodeFunction,
	region: Extract<VmRegion, { kind: "regexp-iterator-projection" }>,
): void {
	regexpIteratorProjectionGuardMasks(region.license);
	const step = fn.instructions[region.stepIp];
	const doneBranch = fn.instructions[region.doneBranchIp];
	const aliases = new Set(region.resultRegisters);
	let valid =
		region.representation === "regexp-iterator-capture-spans" &&
		region.statefulEffect === "iterator-last-index-retained-step" &&
		region.runtimeGuard === "exact-brand-next-realm-regexp" &&
		region.anchors.length === 3 &&
		region.anchors[0] === region.stepIp &&
		region.anchors[1] === region.doneBranchIp &&
		region.anchors[2] === region.loads[0]?.ip &&
		step?.opcode === "ITERATOR_STEP" &&
		doneBranch?.opcode === "JUMP_IF" &&
		// Encoding only: Core certifies the step as the last instruction of its block and
		// the branch as that block's terminator, so the pair is emitted back to back.
		region.doneBranchIp === region.stepIp + 1 &&
		doneBranch.cond === step.doneDst &&
		targetCopyEdgeReaches(fn, doneBranch.targetIp, region.exitIp) &&
		region.iterator === step.iterator &&
		region.next === step.next &&
		region.value === step.valueDst &&
		region.done === step.doneDst &&
		aliases.has(step.valueDst) &&
		region.resultRegisters.length > 0 &&
		region.resultRegisters.length <= MAX_REGION_CLAIMS &&
		new Set(region.resultRegisters).size === region.resultRegisters.length &&
		region.resultRegisters.every(
			(register) =>
				Number.isInteger(register) && register >= 0 && register < fn.registerCount,
		) &&
		region.loads.length > 0 &&
		region.loads.length <= 8 &&
		region.controlFlow.exceptionalHandlerIps.length > 0;
	const payload = new Set<number>([region.stepIp, region.doneBranchIp]);
	const indices = new Set<number>();
	for (const load of region.loads) {
		const capture = fn.instructions[load.ip];
		const key = fn.instructions[load.keyIp];
		const intrinsic = fn.instructions[load.numberIntrinsicIp];
		const call = fn.instructions[load.numberCallIp];
		const argument =
			(call?.opcode === "CALL" || call?.opcode === "CALL_KNOWN") &&
			call.arguments[0] !== undefined
				? decodeVmValueOperand(call.arguments[0])
				: undefined;
		if (
			capture?.opcode !== "LOAD_PROPERTY" ||
			!aliases.has(capture.object) ||
			capture.dst !== load.dst ||
			key?.opcode !== "CREATE_NUMBER" ||
			key.dst !== capture.key ||
			key.value !== load.captureIndex ||
			!Number.isInteger(load.captureIndex) ||
			load.captureIndex <= 0 ||
			load.captureIndex > 0xffff ||
			indices.has(load.captureIndex) ||
			(call?.opcode !== "CALL" && call?.opcode !== "CALL_KNOWN") ||
			(call.opcode === "CALL_KNOWN"
				? call.operation !== "Number" ||
					call.construct ||
					call.argumentMode !== undefined ||
					load.numberIntrinsicIp !== -1
				: intrinsic?.opcode !== "LOAD_INTRINSIC" ||
					intrinsic.intrinsic !== "Number" ||
					call.callee !== intrinsic.dst) ||
			call.arguments.length !== 1 ||
			argument?.kind !== "register" ||
			argument.register !== load.dst
		) {
			valid = false;
		}
		indices.add(load.captureIndex);
		payload.add(load.ip);
		payload.add(load.keyIp);
		if (load.numberIntrinsicIp >= 0) payload.add(load.numberIntrinsicIp);
		payload.add(load.numberCallIp);
	}
	const activeHandlers = new Set<number>();
	for (const ip of region.claimedIps) {
		for (const handler of fn.handlers) {
			if (ip >= handler.startIp && ip < handler.endIp) {
				activeHandlers.add(handler.handlerIp);
			}
		}
	}
	if (
		!valid ||
		activeHandlers.size !== region.controlFlow.exceptionalHandlerIps.length ||
		region.controlFlow.exceptionalHandlerIps.some((ip) => !activeHandlers.has(ip)) ||
		region.cost.metadataOperations !== payload.size ||
		payload.size !== region.claimedIps.length ||
		region.claimedIps.some((ip) => !payload.has(ip))
	) {
		throw new RangeError(
			"program-image-codec: invalid RegExp iterator projection region",
		);
	}
}

function validateStringSplitProjectionRegion(
	fn: BytecodeFunction,
	region: Extract<VmRegion, { kind: "string-split-projection" }>,
	stringConstants: ReadonlyArray<ReadonlyArray<number>>,
	nativeInstructions: ReadonlyArray<NativeInstructionPlan | undefined>,
): void {
	const { dependencyMask } = stringSplitProjectionGuardMasks(region.license);
	const stringConstantEquals = (index: number, value: string): boolean => {
		const constant = stringConstants[index];
		return (
			constant?.length === value.length &&
			constant.every((codeUnit, offset) => codeUnit === value.charCodeAt(offset))
		);
	};
	const callIp = region.anchors[0]!;
	const firstLoadIp = region.anchors[1]!;
	const call = fn.instructions[callIp];
	const callPlan = nativeCallPlanAt(nativeInstructions, callIp);
	const property = region.propertyIp < 0 ? undefined : fn.instructions[region.propertyIp];
	const separatorProducer = fn.instructions[region.separatorIp];
	const registerValid = (register: number) =>
		Number.isInteger(register) && register >= 0 && register < fn.registerCount;
	const callMatches =
		call?.opcode === "CALL"
			? (dependencyMask === 1 || dependencyMask === 4) &&
				region.propertyIp >= 0 &&
				property?.opcode === "LOAD_PROPERTY_STATIC" &&
				property.dst === region.callee &&
				property.object === region.receiver &&
				stringConstantEquals(property.stringIndex, "split") &&
				call.callee === region.callee &&
				call.thisValue === region.receiver &&
				callPlan?.guardedBuiltinCall?.operation === "String.prototype.split" &&
				callPlan.guardedBuiltinCall.guard.dependencies.length === 1 &&
				(dependencyMask === 1
					? callPlan.guardedBuiltinCall.guard.dependencies[0]?.kind === "world"
					: callPlan.guardedBuiltinCall.guard.dependencies[0]?.kind === "epoch" &&
						callPlan.guardedBuiltinCall.guard.dependencies[0]?.family ===
							"watched-methods") &&
				callPlan.guardedBuiltinCall.guard.obligations.length === 1 &&
				callPlan.guardedBuiltinCall.guard.obligations[0] === "fallback"
			: call?.opcode === "CALL_KNOWN" &&
				dependencyMask === 1 &&
				region.propertyIp === -1 &&
				region.callee === -1 &&
				call.operation === "String.prototype.split" &&
				call.thisValue === region.receiver;
	const expectedSplitIdentity =
		call?.opcode === "CALL_KNOWN" ||
		(call?.opcode === "CALL" &&
			callPlan?.guardedBuiltinCall !== undefined &&
			vmGuardIsWorldInvariant(callPlan.guardedBuiltinCall.guard))
			? "authority-invariant"
			: "runtime-guarded";
	const separator =
		(call?.opcode === "CALL" || call?.opcode === "CALL_KNOWN") &&
		call.arguments.length === 1
			? decodeVmValueOperand(call.arguments[0]!)
			: undefined;
	const separatorMatches =
		separator?.kind === "string"
			? separator.index === region.separatorStringIndex
			: separator?.kind === "register" &&
				separatorProducer?.opcode === "CREATE_STRING" &&
				separatorProducer.dst === separator.register &&
				separatorProducer.stringIndex === region.separatorStringIndex;
	const resultRegisters = new Set(region.resultRegisters);
	let operationsValid = true;
	for (const load of region.loads) {
		const instruction = fn.instructions[load.ip];
		if (
			(instruction?.opcode !== "LOAD_PROPERTY" &&
				instruction?.opcode !== "LOAD_PROPERTY_STATIC") ||
			!resultRegisters.has(instruction.object) ||
			instruction.dst !== load.dst
		) {
			operationsValid = false;
			break;
		}
		if (load.kind === "length") {
			if (
				instruction.opcode !== "LOAD_PROPERTY_STATIC" ||
				!stringConstantEquals(instruction.stringIndex, "length")
			) {
				operationsValid = false;
				break;
			}
		} else {
			const key = fn.instructions[load.keyIp];
			if (
				instruction.opcode !== "LOAD_PROPERTY" ||
				!Number.isInteger(load.index) ||
				load.index < 0 ||
				load.index > 0xffff ||
				key?.opcode !== "CREATE_NUMBER" ||
				key.dst !== instruction.key ||
				key.value !== load.index
			) {
				operationsValid = false;
				break;
			}
		}
	}
	const elementLoads = region.loads.filter((load) => load.kind === "element");
	const lengthLoads = region.loads.filter((load) => load.kind === "length");
	const operationIps = [
		...(region.propertyIp < 0 ? [] : [region.propertyIp]),
		region.separatorIp,
		region.callIp,
		...region.loads.flatMap((load) =>
			load.kind === "element" ? [load.keyIp, load.ip] : [load.ip],
		),
	];
	if (
		region.representation !== "projected-elements" ||
		region.license.materialization !== "whole-region" ||
		region.anchors.length !== 2 ||
		region.callIp !== callIp ||
		firstLoadIp !== region.loads[0]?.ip ||
		!callMatches ||
		(call?.opcode !== "CALL" && call?.opcode !== "CALL_KNOWN") ||
		call.arguments.length !== 1 ||
		!registerValid(region.receiver) ||
		region.resultRegisters.length === 0 ||
		region.resultRegisters.length > MAX_REGION_CLAIMS ||
		resultRegisters.size !== region.resultRegisters.length ||
		region.resultRegisters.some((register) => !registerValid(register)) ||
		!resultRegisters.has(call.dst) ||
		region.separatorStringIndex < 0 ||
		region.separatorStringIndex >= stringConstants.length ||
		stringConstants[region.separatorStringIndex]?.length === 0 ||
		!separatorMatches ||
		region.splitIdentity !== expectedSplitIdentity ||
		!propertyPlacementHolds(fn, region.propertyPlacement, region.propertyIp, callIp) ||
		(region.propertyPlacement === "call-fallback" &&
			region.splitIdentity !== "authority-invariant") ||
		region.loads.length === 0 ||
		elementLoads.length > 8 ||
		lengthLoads.length > CORE_STRING_SPLIT_LENGTH_READ_LIMIT ||
		new Set(elementLoads.map((load) => load.index)).size !== elementLoads.length ||
		new Set(region.loads.map((load) => load.ip)).size !== region.loads.length ||
		region.loads.some(
			(load, index) =>
				load.ip <= callIp || (index > 0 && region.loads[index - 1]!.ip >= load.ip),
		) ||
		!operationsValid ||
		region.cost.metadataOperations !== operationIps.length ||
		new Set(operationIps).size !== operationIps.length ||
		operationIps.length !== region.claimedIps.length ||
		operationIps.some((ip) => !region.claimedIps.includes(ip))
	) {
		throw new RangeError(
			"program-image-codec: invalid String.split projection region metadata",
		);
	}
}

function validateStringSplitCursorRegion(
	fn: BytecodeFunction,
	region: Extract<VmRegion, { kind: "string-split-cursor" }>,
	nativeInstructions: ReadonlyArray<NativeInstructionPlan | undefined>,
): void {
	stringSplitCursorGuardMasks(region.license);
	const callIp = region.anchors[0]!;
	const headerBranchIp = region.anchors[1]!;
	const lengthIp = region.anchors[2]!;
	const backedgeIp = region.anchors[3]!;
	const call = fn.instructions[callIp];
	const callPlan = nativeCallPlanAt(nativeInstructions, callIp);
	const headerBranch = fn.instructions[headerBranchIp];
	const property = region.propertyIp < 0 ? undefined : fn.instructions[region.propertyIp];
	const length = fn.instructions[lengthIp];
	// Encoding only: Core's cursor certificate fixes the header and latch shape, so
	// the wire form names the length load, header branch, and backedge and derives the
	// compare, exit jump, and increment from their fixed offsets. A shape that does not
	// match rejects the image; nothing here decides whether the region applies.
	const compare = fn.instructions[lengthIp + 1];
	const exitJump = fn.instructions[headerBranchIp + 1];
	const element = fn.instructions[region.elementIp];
	const trimProperty = fn.instructions[region.trimPropertyIp];
	const trimCall = fn.instructions[region.trimCallIp];
	const trimCallPlan = nativeCallPlanAt(nativeInstructions, region.trimCallIp);
	const increment = fn.instructions[region.incrementIp];
	const advanceIp = region.advanceIp;
	const advance = advanceIp === undefined ? undefined : fn.instructions[advanceIp];
	const backedge = fn.instructions[backedgeIp];
	const backedgeReachesHeader = (() => {
		if (backedge?.opcode !== "JUMP") return false;
		const visited = new Set<number>();
		let ip = backedge.targetIp;
		while (ip !== lengthIp) {
			if (visited.has(ip)) return false;
			visited.add(ip);
			const instruction = fn.instructions[ip];
			if (instruction?.opcode === "MOVE") {
				ip++;
				continue;
			}
			if (instruction?.opcode !== "JUMP") return false;
			ip = instruction.targetIp;
		}
		return true;
	})();
	const operationIps = [
		...(region.propertyIp < 0 ? [] : [region.propertyIp]),
		callIp,
		lengthIp,
		lengthIp + 1,
		headerBranchIp,
		region.elementIp,
		region.trimPropertyIp,
		region.trimCallIp,
		...region.primitiveStringLengthIps,
		...(advanceIp === undefined ? [] : [advanceIp]),
		region.incrementIp,
		backedgeIp,
	];
	const registerValid = (value: number) =>
		Number.isInteger(value) && value >= 0 && value < fn.registerCount;
	const resultRegisters = new Set(region.resultRegisters);
	const callMatches =
		call?.opcode === "CALL"
			? region.propertyIp >= 0 &&
				property?.opcode === "LOAD_PROPERTY_STATIC" &&
				property.dst === region.callee &&
				property.object === region.receiver &&
				call.callee === region.callee &&
				callPlan?.guardedBuiltinCall?.operation === "String.prototype.split"
			: call?.opcode === "CALL_KNOWN" &&
				region.propertyIp === -1 &&
				region.callee === -1 &&
				call.operation === "String.prototype.split";
	const expectedSplitIdentity =
		call?.opcode === "CALL_KNOWN" ||
		(call?.opcode === "CALL" &&
			callPlan?.guardedBuiltinCall !== undefined &&
			vmGuardIsWorldInvariant(callPlan.guardedBuiltinCall.guard))
			? "authority-invariant"
			: "runtime-guarded";
	const expectedTrimIdentity =
		trimCall?.opcode === "CALL" &&
		trimCallPlan?.guardedBuiltinCall !== undefined &&
		vmGuardIsWorldInvariant(trimCallPlan.guardedBuiltinCall.guard)
			? "authority-invariant"
			: "runtime-guarded";
	const primitiveLengthIps = new Set(region.primitiveStringLengthIps);
	let primitiveLengthsValid =
		primitiveLengthIps.size === region.primitiveStringLengthIps.length;
	const trimAliases = new Set<number>(trimCall?.opcode === "CALL" ? [trimCall.dst] : []);
	for (let ip = region.trimCallIp + 1; primitiveLengthsValid && ip <= backedgeIp; ip++) {
		const instruction = fn.instructions[ip];
		if (instruction === undefined) {
			primitiveLengthsValid = false;
			break;
		}
		if (primitiveLengthIps.has(ip)) {
			primitiveLengthsValid =
				instruction.opcode === "LOAD_PROPERTY_STATIC" &&
				nativeInstructions[ip]?.kind === "primitive-string-length" &&
				trimAliases.has(instruction.object);
		}
		const moveAlias = instruction.opcode === "MOVE" && trimAliases.has(instruction.src);
		if ("dst" in instruction && trimAliases.has(instruction.dst)) {
			trimAliases.delete(instruction.dst);
		}
		if (moveAlias && instruction.opcode === "MOVE") trimAliases.add(instruction.dst);
	}
	if (
		region.representation !== "split-cursor-spans" ||
		region.license.materialization !== "on-demand" ||
		region.anchors.length !== 4 ||
		!callMatches ||
		region.splitIdentity !== expectedSplitIdentity ||
		region.trimIdentity !== expectedTrimIdentity ||
		call === undefined ||
		(call.opcode !== "CALL" && call.opcode !== "CALL_KNOWN") ||
		call.thisValue !== region.receiver ||
		call.argumentCount !== 1 ||
		call.arguments[0] !== region.separator ||
		region.resultRegisters.length === 0 ||
		region.resultRegisters.length > MAX_REGION_CLAIMS ||
		resultRegisters.size !== region.resultRegisters.length ||
		region.resultRegisters.some((register) => !registerValid(register)) ||
		!resultRegisters.has(call.dst) ||
		!registerValid(region.index) ||
		length?.opcode !== "LOAD_PROPERTY_STATIC" ||
		!resultRegisters.has(length.object) ||
		compare?.opcode !== "BINARY" ||
		compare.operator !== "<" ||
		compare.right !== length.dst ||
		compare.left !== region.index ||
		headerBranchIp !== lengthIp + 2 ||
		headerBranch?.opcode !== "JUMP_IF" ||
		headerBranch.cond !== compare.dst ||
		!targetCopyEdgeReaches(fn, headerBranch.targetIp, region.elementIp) ||
		exitJump?.opcode !== "JUMP" ||
		!targetCopyEdgeReaches(fn, exitJump.targetIp, region.exitIp) ||
		element?.opcode !== "LOAD_PROPERTY" ||
		!resultRegisters.has(element.object) ||
		element.key !== region.index ||
		region.trimPropertyIp !== region.elementIp + 1 ||
		trimProperty?.opcode !== "LOAD_PROPERTY_STATIC" ||
		trimProperty.object !== element.dst ||
		trimProperty.icIndex !== region.trimIcIndex ||
		region.trimCallIp !== region.trimPropertyIp + 1 ||
		trimCall?.opcode !== "CALL" ||
		trimCall.callee !== trimProperty.dst ||
		trimCall.thisValue !== element.dst ||
		trimCall.argumentCount !== 0 ||
		trimCallPlan?.guardedBuiltinCall?.operation !== "String.prototype.trim" ||
		increment?.opcode !== "UNARY" ||
		increment.operator !== "increment" ||
		increment.src !==
			(advanceIp === undefined
				? region.index
				: advance?.opcode === "UNARY"
					? advance.dst
					: -1) ||
		(advanceIp !== undefined &&
			(advance?.opcode !== "UNARY" ||
				advance.operator !== "tonumeric" ||
				advance.src !== region.index)) ||
		!nativeLoopUpdateTransportsValue(
			fn,
			region.incrementIp,
			backedgeIp,
			lengthIp,
			region.index,
		) ||
		!backedgeReachesHeader ||
		backedgeIp <= region.trimCallIp ||
		region.exitIp < 0 ||
		region.exitIp > fn.instructions.length ||
		region.primitiveStringLengthIps.length > MAX_STRING_SPLIT_CURSOR_LENGTH_LOADS ||
		!primitiveLengthsValid ||
		!propertyPlacementHolds(fn, region.propertyPlacement, region.propertyIp, callIp) ||
		(region.propertyPlacement === "call-fallback" &&
			region.splitIdentity !== "authority-invariant") ||
		new Set(operationIps).size !== operationIps.length ||
		operationIps.length !== region.claimedIps.length ||
		operationIps.some(
			(ip) => ip < 0 || ip >= fn.instructions.length || !region.claimedIps.includes(ip),
		) ||
		region.cost.metadataOperations !== operationIps.length
	) {
		throw new RangeError(
			"program-image-codec: invalid String.split cursor region metadata",
		);
	}
}

export interface CompilerArtifactReadOptions {
	/**
	 * The caller checked the bytes' digest under this compiler build's producer
	 * identity, so their native storage plans are ones this build lowered. They are
	 * certified instead of re-derived, which is most of a large artifact's decode
	 * time. Structural checks still run.
	 */
	readonly trustedProducer?: boolean;
}

export function deserializeCompilerArtifact(
	bytes: Uint8Array,
	options: CompilerArtifactReadOptions = {},
): ProgramImage {
	const { reader, runtime } = readRuntimeImage(
		bytes,
		COMPILER_ARTIFACT_MAGIC,
		COMPILER_ARTIFACT_VERSION,
	);
	const count = reader.count(1);
	if (count !== runtime.functions.length)
		throw new RangeError("Invalid native body table");
	const bodies = Array.from({ length: count }, () => readRuntimeFunction(reader));
	validateNativeBodyAbis(runtime.functions, bodies);
	validateRuntimeImageMetadata({ ...runtime, functions: bodies });
	return readCompilerArtifact(
		reader,
		runtime,
		{ ...runtime, functions: bodies },
		options.trustedProducer === true,
	);
}

function readCompilerArtifact(
	r: Reader,
	runtimeImage: RuntimeImage,
	nativeImage: RuntimeImage,
	trustedProducer: boolean,
): ProgramImage {
	const { functions, stringConstants, bigintConstants } = nativeImage;
	const profiling = readCompilerProfiling(r, runtimeImage.functions, functions);
	const memberNameCount = r.u32();
	const builtinMemberNames = memberNameCount === 0 ? undefined : ([] as Array<string>);
	for (let index = 1; index < memberNameCount; index++) {
		const name = Array.from({ length: r.count(2) }, () =>
			String.fromCharCode(r.u16()),
		).join("");
		builtinMemberNames!.push(name);
	}
	const hostExports: Array<HostExportSelection> = [];
	const hostExportCount = r.count(1);
	for (let index = 0; index < hostExportCount; index++) {
		const [id, ...names] = Array.from({ length: r.count(1) }, () =>
			Array.from({ length: r.count(2) }, () => String.fromCharCode(r.u16())).join(""),
		);
		const group = id === undefined ? undefined : NODE_EXPORT_GROUPS.get(id);
		if (
			id === undefined ||
			group === undefined ||
			names.length === 0 ||
			new Set(names).size !== names.length ||
			names.some((name) => !group.some(([key]) => key === name)) ||
			hostExports.some((selection) => selection.id === id)
		)
			throw new RangeError("program-image-codec: invalid Node export selection");
		hostExports.push({ id, names });
	}
	const semanticProtectorCount = r.count(3);
	if (semanticProtectorCount > 3) {
		throw new RangeError("program-image-codec: too many semantic protector facts");
	}
	const semanticProtectors: Array<VmSemanticProtectorFact> = [];
	const seenSemanticProtectors = new Set<VmSemanticProtectorFact["family"]>();
	for (let index = 0; index < semanticProtectorCount; index++) {
		const tag = r.u8();
		const family =
			tag === 1
				? "primitive-methods"
				: tag === 2
					? "watched-methods"
					: tag === 3
						? "array-elements"
						: undefined;
		const dependencyMask = r.u8();
		const obligationMask = r.u8();
		if (
			family === undefined ||
			seenSemanticProtectors.has(family) ||
			(dependencyMask !== 1 && dependencyMask !== 1 << tag) ||
			obligationMask !== 1
		) {
			throw new RangeError("program-image-codec: invalid semantic protector fact");
		}
		seenSemanticProtectors.add(family);
		semanticProtectors.push({
			family,
			guard: {
				dependencies: [
					dependencyMask === 1
						? { kind: "world", fact: "primordials.locked" }
						: { kind: "epoch", family },
				],
				obligations: ["fallback"],
			},
		});
	}

	const classLayouts: Array<CoreTargetClassLayout> = [];
	const classLayoutCount = r.count(4);
	for (let index = 0; index < classLayoutCount; index++) {
		const constructor = r.i32(),
			keys = r.i32Array(),
			methods = r.i32Array();
		const accessors =
			r.u8() === 0
				? undefined
				: Array.from({ length: methods.length >> 1 }, () =>
						r.u8() === 0 ? null : readClassAccessor(r),
					);
		const layout: CoreTargetClassLayout = {
			constructor,
			keys,
			methods,
			...(accessors === undefined ? {} : { accessors }),
		};
		validateClassLayout(layout, nativeImage);
		classLayouts.push(layout);
	}

	const compilerMetadataFunctionCount = r.count(1);
	if (compilerMetadataFunctionCount !== functions.length) {
		throw new Error("program-image-codec: compiler metadata function count mismatch");
	}
	const nativeFunctions: Array<NativeFunctionPlan> = [];
	for (const [functionIndex, fn] of functions.entries()) {
		const closureCaptureTag = r.u8();
		if (closureCaptureTag !== 0 && closureCaptureTag !== 1) {
			throw new RangeError("program-image-codec: invalid closure capture tag");
		}
		if (closureCaptureTag === 1) {
			const owners = r.i32Array();
			validateClosureCaptureOwners(owners, functionIndex, functions.length);
			fn.closureCaptureOwners = owners;
		}
		const captureValuesTag = r.u8();
		if (captureValuesTag !== 0 && captureValuesTag !== 1) {
			throw new RangeError("program-image-codec: invalid closure capture values tag");
		}
		if (captureValuesTag === 1) {
			const count = r.count(2);
			if (count === 0 || count > 16) {
				throw new RangeError("program-image-codec: invalid closure capture values");
			}
			const values = Array.from({ length: count }, () => ({
				ownerFunctionIndex: r.i32(),
				capturedIndex: r.i32(),
			}));
			validateClosureCaptureValues(values, functionIndex, functions);
			fn.closureCaptureValues = values;
		}
		const storageValues = r.i32Array();
		const storage = readNativeStorage(r);
		if (storageValues.length !== 0 && storageValues.length !== fn.registerCount)
			throw new RangeError("Invalid native SSA storage identity");
		const safepointCount = r.count(5);
		const safepoints: Array<NativeFunctionPlan["gc"]["safepoints"][number]> = [];
		for (let safepointIndex = 0; safepointIndex < safepointCount; safepointIndex++) {
			const kindTag = r.u8();
			const instructionIp = r.i32();
			const rootRegisters = r.i32Array();
			const incomingRootRegisters = readNativeRootPhase(r, rootRegisters);
			const outgoingRootRegisters = readNativeRootPhase(r, rootRegisters);
			if (
				kindTag > 2 ||
				instructionIp < 0 ||
				instructionIp >= fn.instructions.length ||
				rootRegisters.some((register) => register < 0 || register >= fn.registerCount)
			) {
				throw new RangeError("program-image-codec: invalid native safepoint metadata");
			}
			safepoints.push({
				kind:
					kindTag === 0 ? "operation" : kindTag === 1 ? "loop-backedge" : "conservative",
				instructionIp,
				rootRegisters,
				incomingRootRegisters,
				outgoingRootRegisters,
			});
		}

		const representationCount = r.count(1);
		if (representationCount !== fn.registerCount) {
			throw new Error("program-image-codec: register representation count mismatch");
		}
		const registerRepresentations = Array.from(
			{ length: representationCount },
			(_, register) => {
				const tag = r.u8();
				if (tag === 0) return "boxed" as const;
				if (register < fn.parameterCount) {
					throw new Error("program-image-codec: non-boxed parameter representation");
				}
				if (tag === 1) return "number" as const;
				if (tag === 2) return "boolean" as const;
				if (tag === 3) return "int32" as const;
				if (tag === 4) return "string" as const;
				throw new Error("program-image-codec: invalid register representation tag");
			},
		);
		const literalSwitchCount = r.count(6);
		const literalSwitches = Array.from({ length: literalSwitchCount }, () => {
			const kind = r.u8();
			if (kind !== 0 && kind !== 1)
				throw new RangeError("Invalid native literal switch kind");
			const site = {
				instructionIp: r.u32(),
				endIp: r.u32(),
				selector: r.u32(),
				defaultIp: r.u32(),
			};
			return kind === 0
				? {
						...site,
						kind: "number" as const,
						cases: Array.from({ length: r.count(2) }, () => ({
							value: r.i32(),
							targetIp: r.u32(),
						})),
					}
				: {
						...site,
						kind: "string" as const,
						cases: Array.from({ length: r.count(2) }, () => ({
							stringIndex: r.u32(),
							targetIp: r.u32(),
						})),
					};
		});
		const readRepresentation = ():
			| "boxed"
			| "int32"
			| "number"
			| "boolean"
			| "string" => {
			const tag = r.u8();
			if (tag === 0) return "boxed";
			if (tag === 1) return "number";
			if (tag === 2) return "boolean";
			if (tag === 3) return "int32";
			if (tag === 4) return "string";
			throw new Error("program-image-codec: invalid direct-entry representation tag");
		};
		const fieldCallCount = r.count(4);
		const fieldCalls = Array.from({ length: fieldCallCount }, () => ({
			allocationIp: r.u32(),
			callIp: r.u32(),
			valueRepresentations: Array.from({ length: r.count(1) }, readRepresentation),
			entries: Array.from({ length: r.count(2) }, () => ({
				functionIndex: r.u32(),
				entryId: r.u32(),
			})),
		}));
		const recordCallCount = r.count(5);
		const recordCalls = Array.from({ length: recordCallCount }, () => ({
			callIp: r.u32(),
			...readNativeRecordUses(r),
		}));
		const recordObjects = Array.from({ length: r.count(6) }, () => ({
			allocationIp: r.u32(),
			storage: readNativeRecordStorage(r),
			...readNativeRecordUses(r),
		}));
		const bodyFlags = r.u8();
		const bodyReachability = bodyFlags & 3;
		if (bodyFlags > 11 || bodyReachability === 3)
			throw new RangeError("invalid native body flags");
		const directEntryCount = r.count(1);
		if (directEntryCount > 4) {
			throw new RangeError("program-image-codec: too many native direct entries");
		}
		const directEntries: Array<NativeFunctionPlan["directEntries"][number]> = [];

		for (let entryIndex = 0; entryIndex < directEntryCount; entryIndex++) {
			const storage = readNativeStorage(r);
			const id = r.u32();
			const resultRepresentation = readRepresentation();
			const parameterCount = r.count(1);
			if (id !== entryIndex || parameterCount !== fn.parameterCount) {
				throw new Error("program-image-codec: invalid direct-entry signature");
			}
			const parameterRepresentations = Array.from(
				{ length: parameterCount },
				readRepresentation,
			);
			const argumentCount = r.i32();
			if (argumentCount < -1 || argumentCount > 16)
				throw new Error("program-image-codec: invalid direct-entry arity");
			const argumentRepresentations =
				argumentCount < 0
					? undefined
					: Array.from({ length: argumentCount }, readRepresentation);
			const dispatchTag = r.u8();
			if (dispatchTag > 1) throw new Error("program-image-codec: invalid entry dispatch");
			const canonicalDispatch = dispatchTag === 1;
			// Each field includes a representation tag in the separate representation list.
			const fieldKeyCount = r.count(3);
			if (fieldKeyCount > 8) throw new Error("program-image-codec: invalid field count");
			const fieldSources = Array.from({ length: fieldKeyCount }, () => ({
				parameter: r.u32(),
				key: r.u32(),
			}));
			const fieldRepresentations = Array.from(
				{ length: fieldKeyCount },
				readRepresentation,
			);
			const fieldLoads = Array.from({ length: r.count(2) }, () => ({
				instructionIp: r.u32(),
				field: r.u32(),
			}));
			if (fieldKeyCount === 0 && fieldLoads.length > 0)
				throw new Error("program-image-codec: field loads lack keys");
			const fieldParameters =
				fieldKeyCount === 0
					? undefined
					: {
							sources: fieldSources,
							representations: fieldRepresentations,
							loads: fieldLoads,
						};
			const resultKeys = Array.from({ length: r.count(1) }, () => r.u32());
			const resultStorage = readNativeRecordStorage(r);
			if (resultKeys.length === 0 && resultStorage.length !== 0)
				throw new RangeError("Native record storage lacks result fields");
			const resultAllocationIps = Array.from({ length: r.count(1) }, () => r.u32());
			const resultEscapes = r.u8();
			if (resultEscapes > 1)
				throw new RangeError("program-image-codec: invalid record escapes");
			const resultShapes = Array.from({ length: r.count(1) }, () =>
				Array.from({ length: r.count(1) }, () => r.u32()),
			);
			const resultForwards = Array.from({ length: r.count(2) }, () => ({
				callIp: r.u32(),
				functionIndex: r.u32(),
			}));
			const recordParameters = Array.from({ length: r.count(8) }, () => ({
				index: r.u32(),
				storage: readNativeRecordStorage(r),
				keys: Array.from({ length: r.count(1) }, () => r.u32()),
				...((shapes: Array<Array<number>>) => (shapes.length === 0 ? {} : { shapes }))(
					Array.from({ length: r.count(1) }, () =>
						Array.from({ length: r.count(1) }, () => r.u32()),
					),
				),
				...readNativeRecordUses(r),
			}));
			const resultFields =
				resultKeys.length === 0 &&
				resultAllocationIps.length === 0 &&
				resultForwards.length === 0
					? undefined
					: {
							keys: resultKeys,
							storage: resultStorage,
							allocationIps: resultAllocationIps,
							...(resultShapes.length === 0 ? {} : { shapes: resultShapes }),
							...(resultEscapes === 1 ? { escapes: true as const } : {}),
							...(resultForwards.length === 0 ? {} : { forwards: resultForwards }),
						};
			const constantCount = r.count(2);
			const constantBooleans = Array.from({ length: constantCount }, () => {
				const instructionIp = r.i32();
				const value = r.u8();
				if (fn.instructions[instructionIp]?.opcode !== "BINARY" || value > 1)
					throw new Error("program-image-codec: invalid direct-entry comparison");
				return { instructionIp, value: value === 1 };
			});
			const instructionFacts = Array.from({ length: r.count(6) }, () => {
				const instructionIp = r.u32();
				const masks = Array.from({ length: r.count(2) }, () => r.u16());
				const results = Array.from({ length: r.count(2) }, () => r.u16());
				const inputIntegerRanges = readIntegerRanges(r);
				const resultIntegerRanges = readIntegerRanges(r);
				return {
					instructionIp,
					masks,
					results,
					...(inputIntegerRanges === undefined ? {} : { inputIntegerRanges }),
					...(resultIntegerRanges === undefined ? {} : { resultIntegerRanges }),
					effectMask: r.u32(),
				};
			});
			const callOverrides = Array.from({ length: r.count(4) }, () => {
				const instructionIp = r.u32();
				const functionIndex = r.u32();
				const entryId = r.u32();
				const guarded = r.u8();
				if (guarded > 1)
					throw new RangeError("program-image-codec: invalid direct-entry call guard");
				return {
					instructionIp,
					functionIndex,
					entryId,
					...(guarded ? { guarded: true as const } : {}),
				};
			});
			const directRegisterCount = r.count(1);
			if (directRegisterCount !== fn.registerCount) {
				throw new Error("program-image-codec: direct-entry register count mismatch");
			}
			const directRegisterRepresentations = Array.from(
				{ length: directRegisterCount },
				readRepresentation,
			);
			if (
				parameterRepresentations.some(
					(representation, register) =>
						directRegisterRepresentations[register] !== representation,
				)
			) {
				throw new Error("program-image-codec: invalid direct-entry register classes");
			}
			const directSafepointCount = r.count(5);
			const directSafepoints: Array<NativeFunctionPlan["gc"]["safepoints"][number]> = [];
			for (
				let safepointIndex = 0;
				safepointIndex < directSafepointCount;
				safepointIndex++
			) {
				const kindTag = r.u8();
				const instructionIp = r.i32();
				const rootRegisters = r.i32Array();
				const incomingRootRegisters = readNativeRootPhase(r, rootRegisters);
				const outgoingRootRegisters = readNativeRootPhase(r, rootRegisters);
				if (
					kindTag > 1 ||
					instructionIp < 0 ||
					instructionIp >= fn.instructions.length ||
					rootRegisters.some((register) => register < 0 || register >= fn.registerCount)
				) {
					throw new RangeError("program-image-codec: invalid direct-entry safepoint");
				}
				directSafepoints.push({
					kind: kindTag === 0 ? "operation" : "loop-backedge",
					instructionIp,
					rootRegisters,
					incomingRootRegisters,
					outgoingRootRegisters,
				});
			}
			const entry = {
				storage,
				id,
				parameterRepresentations,
				resultRepresentation,
				...(argumentRepresentations === undefined ? {} : { argumentRepresentations }),
				...(canonicalDispatch ? { canonicalDispatch: true as const } : {}),
				...(constantCount === 0 ? {} : { constantBooleans }),
				...(instructionFacts.length === 0 ? {} : { instructionFacts }),
				...(callOverrides.length === 0 ? {} : { callOverrides }),
				...(fieldParameters === undefined ? {} : { fieldParameters }),
				...(resultFields === undefined ? {} : { resultFields }),
				...(recordParameters.length === 0 ? {} : { recordParameters }),
				registerRepresentations: directRegisterRepresentations,
				gc: { safepoints: directSafepoints },
			};
			validateNativeDirectEntry(fn, entry);
			nativeFrameRootRegisters(fn, entry);
			directEntries.push(entry);
		}

		const hasFacts = r.u8();
		if (hasFacts > 1) throw new RangeError("program-image-codec: invalid facts tag");
		const facts =
			hasFacts === 0
				? undefined
				: new Array<InstructionFacts | undefined>(fn.instructions.length).fill(undefined);
		if (facts !== undefined) {
			let previousIp = -1;
			for (let count = r.count(7); count > 0; count--) {
				const ip = r.u32();
				if (ip <= previousIp || ip >= facts.length)
					throw new RangeError("program-image-codec: invalid facts index");
				previousIp = ip;
				const hasEffects = r.u8();
				if (hasEffects > 1)
					throw new RangeError("program-image-codec: invalid effects tag");
				const effectMask = hasEffects === 0 ? undefined : r.u32();
				const readOptional = <T>(read: () => T): T | undefined => {
					const tag = r.u8();
					if (tag > 1)
						throw new RangeError("program-image-codec: invalid fact dimension tag");
					return tag === 0 ? undefined : read();
				};
				const inputKindMasks = readOptional(() =>
					Array.from({ length: r.count(2) }, () => r.u16()),
				);
				const resultKindMasks = readOptional(() =>
					Array.from({ length: r.count(2) }, () => r.u16()),
				);
				const inputIntegerRanges = readIntegerRanges(r);
				const resultIntegerRanges = readIntegerRanges(r);
				const registers = readOptional(() => r.i32Array());
				const inputOffset = registers === undefined ? undefined : r.u32();
				facts[ip] = {
					...(effectMask === undefined ? {} : { effectMask }),
					...(inputKindMasks === undefined ? {} : { inputKindMasks }),
					...(resultKindMasks === undefined ? {} : { resultKindMasks }),
					...(inputIntegerRanges === undefined ? {} : { inputIntegerRanges }),
					...(resultIntegerRanges === undefined ? {} : { resultIntegerRanges }),
					...(registers === undefined ? {} : { registers, inputOffset }),
				};
			}
		}

		const nativeInstructions: Array<NativeInstructionPlan | undefined> = Array.from({
			length: fn.instructions.length,
		});
		const instructionMetadataCount = r.count(2);
		let previousInstructionMetadataIndex = -1;
		for (
			let metadataIndex = 0;
			metadataIndex < instructionMetadataCount;
			metadataIndex++
		) {
			const instructionIndex = r.u32();
			if (instructionIndex <= previousInstructionMetadataIndex) {
				throw new RangeError(
					"program-image-codec: unordered compiler instruction metadata",
				);
			}
			previousInstructionMetadataIndex = instructionIndex;
			const instruction = fn.instructions[instructionIndex];
			if (instruction === undefined) {
				throw new RangeError(
					"program-image-codec: compiler instruction metadata index out of range",
				);
			}
			const tag = r.u8();
			if (tag === 1 && instruction.opcode === "CALL") {
				const directFunctionIndex = r.i32();
				const guardedFunctionIndices = r.i32Array();
				const directCallTargetFunctionIndex = r.i32();
				const directCallbackFunctionIndex = r.i32();
				const directEntryId = r.i32();
				const directClosureOwner = r.i32();
				const numericCallbackTag = r.u8();
				if (numericCallbackTag > 4)
					throw new RangeError("Invalid numeric sort callback tag");
				const numericSortCallback =
					numericCallbackTag === 0
						? undefined
						: {
								operation:
									numericCallbackTag % 2 === 1
										? ("sort" as const)
										: ("toSorted" as const),
								...(numericCallbackTag > 2 ? { viaCall: true as const } : {}),
								entries: Array.from({ length: r.u8() }, () => ({
									functionIndex: r.i32(),
									entryId: r.i32(),
								})),
							};

				const flags = r.u8();
				const operationTag = r.u8();
				const receiverBrandTag = (flags & 128) === 0 ? 0 : r.u8();
				let foreignCall: Pick<FfiDirectEntry, "symbol" | "arity" | "scalar"> | undefined;
				if ((flags & 8) !== 0) {
					const length = r.count(1);
					let symbol = "";
					for (let index = 0; index < length; index++)
						symbol += String.fromCharCode(r.u8());
					foreignCall = { symbol, arity: r.i32() };
					const scalar = r.u8();
					if (scalar > 1)
						throw new RangeError("program-image-codec: invalid scalar FFI tag");
					if (scalar === 1) {
						const count = r.count(1);
						if (count !== foreignCall.arity)
							throw new RangeError("program-image-codec: invalid scalar FFI arity");
						const parameters: Array<FfiScalarParameter> = [];
						for (let index = 0; index < count; index++) {
							const parameter = readFfiScalarParameter(r);
							if (parameter.kind === "undefined")
								throw new RangeError("program-image-codec: invalid scalar FFI parameter");
							parameters.push(parameter);
						}
						const scalar = {
							symbol: ffiScalarSymbol(symbol),
							parameters,
							result: readFfiScalarValue(r),
						};
						if (!isFfiScalarEntry(scalar, symbol, foreignCall.arity))
							throw new RangeError("program-image-codec: invalid scalar FFI metadata");
						foreignCall = { ...foreignCall, scalar };
					}
				}
				const guardedBuiltinCount =
					((flags & 2) !== 0 ? 1 : 0) +
					((flags & 4) !== 0 ? 1 : 0) +
					(operationTag !== 0 ? 1 : 0);
				if (
					directFunctionIndex < -1 ||
					directFunctionIndex >= functions.length ||
					guardedFunctionIndices.length > 4 ||
					(directFunctionIndex >= 0 && guardedFunctionIndices.length !== 0) ||
					guardedFunctionIndices.some(
						(target, index) =>
							target < 0 ||
							target >= functions.length ||
							(index > 0 && target <= guardedFunctionIndices[index - 1]!),
					) ||
					directCallTargetFunctionIndex < -1 ||
					directCallTargetFunctionIndex >= functions.length ||
					directCallbackFunctionIndex < -1 ||
					directCallbackFunctionIndex >= functions.length ||
					directEntryId < -1 ||
					directClosureOwner < -1 ||
					directClosureOwner >= functions.length ||
					(directClosureOwner >= 0 && directFunctionIndex < 0) ||
					(directEntryId >= 0 &&
						((directFunctionIndex < 0 && guardedFunctionIndices.length !== 1) ||
							directEntryId >= 4)) ||
					(flags & 16) !== 0 ||
					(foreignCall !== undefined &&
						(!FOREIGN_CALL_SYMBOL.test(foreignCall.symbol) ||
							foreignCall.arity < 0 ||
							directFunctionIndex >= 0 ||
							guardedFunctionIndices.length !== 0 ||
							numericSortCallback !== undefined ||
							(flags & 1) !== 0 ||
							(flags & 6) !== 0 ||
							operationTag !== 0)) ||
					((flags & 32) !== 0 && (flags & 4) === 0) ||
					(directCallTargetFunctionIndex >= 0 && (flags & 1) === 0) ||
					operationTag > TAGGED_GUARDED_BUILTIN_OPERATIONS.length ||
					guardedBuiltinCount > 1 ||
					((flags & 64) !== 0 && guardedBuiltinCount !== 1) ||
					((flags & 128) !== 0 &&
						(guardedBuiltinCount !== 1 ||
							collectionReceiverFromTag(receiverBrandTag) === undefined ||
							!isCollectionOperation(
								TAGGED_GUARDED_BUILTIN_OPERATIONS[operationTag - 1],
							))) ||
					(directFunctionIndex < 0 ? undefined : directFunctionIndex) !==
						instruction.exactFunctionIndex ||
					!sameOptionalFunctionTargets(
						guardedFunctionIndices,
						instruction.guardedFunctionIndices,
					)
				) {
					throw new RangeError("program-image-codec: invalid CALL compiler metadata");
				}
				let guardedBuiltinCall: VmGuardedBuiltinCall | undefined;
				if (guardedBuiltinCount === 1) {
					const operation =
						(flags & 2) !== 0
							? "Array.prototype.push"
							: (flags & 4) !== 0
								? "String.prototype.charCodeAt"
								: TAGGED_GUARDED_BUILTIN_OPERATIONS[operationTag - 1]!;
					guardedBuiltinCall = {
						operation,
						guard: {
							dependencies: [
								(flags & 64) !== 0
									? { kind: "world", fact: "primordials.locked" }
									: { kind: "epoch", family: "watched-methods" },
							],
							obligations: ["fallback"],
						},
					};
				}
				if (
					directCallbackFunctionIndex >= 0 &&
					(guardedBuiltinCall === undefined ||
						!ARRAY_ITERATION_CALLBACK_OPERATIONS.has(guardedBuiltinCall.operation))
				) {
					throw new RangeError("program-image-codec: invalid exact callback metadata");
				}
				nativeInstructions[instructionIndex] = {
					kind: "call",
					...(directFunctionIndex < 0 ? {} : { directFunctionIndex }),
					...(guardedFunctionIndices.length === 0 ? {} : { guardedFunctionIndices }),
					...(directCallTargetFunctionIndex < 0 ? {} : { directCallTargetFunctionIndex }),
					...(directCallbackFunctionIndex < 0 ? {} : { directCallbackFunctionIndex }),
					...(directEntryId < 0 ? {} : { directEntryId }),
					...(directClosureOwner < 0 ? {} : { directClosureOwner }),
					...(numericSortCallback === undefined ? {} : { numericSortCallback }),
					...((flags & 1) === 0 ? {} : { directFunctionCall: true }),
					...((flags & 32) === 0 ? {} : { directStringCharCodeAtPosition: "inBounds" }),
					...((flags & 128) === 0
						? {}
						: {
								exactCollectionReceiver: collectionReceiverFromTag(receiverBrandTag)!,
							}),
					...(guardedBuiltinCall === undefined ? {} : { guardedBuiltinCall }),
					...(foreignCall === undefined ? {} : { foreignCall }),
				};
			} else if (tag === 2 && instruction.opcode === "CONSTRUCT") {
				const directFunctionIndex = r.i32();
				if (
					directFunctionIndex < 0 ||
					directFunctionIndex >= functions.length ||
					directFunctionIndex !== instruction.exactFunctionIndex
				) {
					throw new RangeError(
						"program-image-codec: invalid CONSTRUCT compiler metadata",
					);
				}
				nativeInstructions[instructionIndex] = {
					kind: "construct",
					directFunctionIndex,
				};
			} else if (tag === 28 && instruction.opcode === "DEFINE_PROPERTY") {
				const mode = r.u8();
				if (
					mode > 1 ||
					!instruction.enumerable ||
					!instruction.writable ||
					!instruction.configurable
				)
					throw new RangeError(
						"program-image-codec: invalid private Array store metadata",
					);
				nativeInstructions[instructionIndex] = {
					kind: "private-array-store",
					mode: mode === 0 ? "indexed" : "append",
				};
			} else if (tag === 12 && instruction.opcode === "CREATE_ARRAY") {
				const reserveLength = r.i32();
				if (reserveLength < 1 || reserveLength > 65_536) {
					throw new RangeError(
						"program-image-codec: invalid indexed-fill reserve metadata",
					);
				}
				nativeInstructions[instructionIndex] = {
					kind: "fresh-dense-reserve",
					length: reserveLength,
				};
			} else if (
				tag === 14 &&
				(instruction.opcode === "LOAD_PROPERTY_STATIC" ||
					instruction.opcode === "LOAD_PROPERTY_STATIC_ARRAY_LENGTH")
			) {
				if (
					String.fromCharCode(...(stringConstants[instruction.stringIndex] ?? [])) !==
					"length"
				) {
					throw new RangeError("program-image-codec: invalid exact Array length hint");
				}
				nativeInstructions[instructionIndex] = {
					kind: "exact-array-length",
				};
			} else if (tag === 15 && instruction.opcode === "LOAD_PROPERTY") {
				nativeInstructions[instructionIndex] = {
					kind: "exact-contained-array-element",
				};
			} else if (
				tag === 25 &&
				(instruction.opcode === "LOAD_PROPERTY" ||
					instruction.opcode === "STORE_PROPERTY")
			) {
				nativeInstructions[instructionIndex] = { kind: "exact-array-element" };
			} else if (tag === 19 && instruction.opcode === "LOAD_PROPERTY") {
				nativeInstructions[instructionIndex] = {
					kind: "exact-packed-rest-array-element",
					startIndex: r.u32(),
				};
			} else if (tag === 20 && instruction.opcode === "LOAD_PROPERTY_STATIC") {
				if (
					String.fromCharCode(...(stringConstants[instruction.stringIndex] ?? [])) !==
					"length"
				) {
					throw new RangeError("program-image-codec: invalid packed rest length hint");
				}
				nativeInstructions[instructionIndex] = {
					kind: "exact-packed-rest-array-length",
					startIndex: r.u32(),
				};
			} else if (tag === 22 && instruction.opcode === "CREATE_FUNCTION") {
				nativeInstructions[instructionIndex] = { kind: "direct-closure" };
			} else if (tag === 23 && instruction.opcode === "LOAD_CAPTURED") {
				const functionIndex = r.u32();
				if (functionIndex >= functions.length)
					throw new RangeError("program-image-codec: invalid closure materialization");
				nativeInstructions[instructionIndex] = {
					kind: "closure-materialization",
					functionIndex,
				};
			} else if (tag === 21 && instruction.opcode === "CREATE_REST_ARGUMENTS") {
				const startIndex = r.u32();
				if (startIndex !== instruction.startIndex)
					throw new RangeError("program-image-codec: invalid virtual packed rest hint");
				nativeInstructions[instructionIndex] = {
					kind: "virtual-packed-rest-array",
					startIndex,
				};
			} else if (
				tag === 16 &&
				(instruction.opcode === "LOAD_PROPERTY" ||
					instruction.opcode === "STORE_PROPERTY")
			) {
				nativeInstructions[instructionIndex] = {
					kind: "exact-typed-array-element",
					elementKind: numericTypedArrayKindFromTag(r.u8()),
				};
			} else if (
				tag === 17 &&
				(instruction.opcode === "LOAD_PROPERTY" ||
					instruction.opcode === "STORE_PROPERTY")
			) {
				const elementKind = numericTypedArrayKindFromTag(r.u8());
				const inBounds = r.u8();
				if (inBounds > 1)
					throw new RangeError("program-image-codec: invalid typed array bounds proof");
				nativeInstructions[instructionIndex] = {
					kind: "contained-fixed-typed-array-element",
					elementKind,
					...(inBounds === 1 ? { inBounds: true } : {}),
				};
			} else if (
				tag === 18 &&
				(instruction.opcode === "LOAD_PROPERTY_STATIC" ||
					instruction.opcode === "LOAD_PROPERTY_STATIC_ARRAY_LENGTH")
			) {
				if (
					String.fromCharCode(...(stringConstants[instruction.stringIndex] ?? [])) !==
					"length"
				) {
					throw new RangeError(
						"program-image-codec: invalid contained TypedArray length hint",
					);
				}
				nativeInstructions[instructionIndex] = {
					kind: "contained-fixed-typed-array-length",
				};
			} else if (tag === 11 && instruction.opcode === "LOAD_PROPERTY_STATIC") {
				if (
					String.fromCharCode(...(stringConstants[instruction.stringIndex] ?? [])) !==
					"length"
				) {
					throw new RangeError(
						"program-image-codec: invalid primitive-String length hint",
					);
				}
				nativeInstructions[instructionIndex] = {
					kind: "primitive-string-length",
				};
			} else if (tag === 27 && instruction.opcode === "RETURN") {
				const result = r.u8();
				if (result > 1) throw new RangeError("Invalid native return completion tag");
				nativeInstructions[instructionIndex] = {
					kind: "return-completion",
					result: result === 0 ? "object" : "primitive",
				};
			} else if (
				tag === 26 &&
				(instruction.opcode === "LOAD_PROPERTY_STATIC" ||
					instruction.opcode === "LOAD_PROPERTY_STATIC_KNOWN_OWN_SLOT" ||
					instruction.opcode === "STORE_PROPERTY_STATIC" ||
					instruction.opcode === "STORE_PROPERTY_STATIC_KNOWN_OWN_SLOT")
			) {
				nativeInstructions[instructionIndex] = { kind: "known-own-data" };
			} else if (
				tag === 13 &&
				(instruction.opcode === "LOAD_PROPERTY_STATIC" ||
					instruction.opcode === "LOAD_PROPERTY_STATIC_KNOWN_OWN_SLOT" ||
					instruction.opcode === "STORE_PROPERTY_STATIC" ||
					instruction.opcode === "STORE_PROPERTY_STATIC_KNOWN_OWN_SLOT")
			) {
				nativeInstructions[instructionIndex] = {
					kind: "exact-own-slot",
					slot: r.u32(),
				};
			} else if (
				tag === 24 &&
				(instruction.opcode === "LOAD_PROPERTY_STATIC" ||
					instruction.opcode === "STORE_PROPERTY_STATIC" ||
					instruction.opcode === "LOAD_PRIVATE" ||
					instruction.opcode === "STORE_PRIVATE" ||
					instruction.opcode === "CALL")
			) {
				const kind = CLASS_LAYOUT_SITE_KINDS[r.u8()];
				if (kind === undefined)
					throw new RangeError("program-image-codec: invalid class layout site");
				const count = r.u8();
				const candidates = Array.from({ length: count }, () => ({
					layout: r.u32(),
					index: r.u32(),
				}));
				let site: CompilerClassLayoutSite = { kind, candidates };
				if (kind === "accessor") {
					const row = r.i32();
					site = { kind, candidates, ...(row < 0 ? {} : { row }) };
				}
				validateClassLayoutSite(site, instruction.opcode, classLayouts);
				if (kind === "accessor") site = linkClassAccessorSite(site, classLayouts);
				nativeInstructions[instructionIndex] = { kind: "class-layout", site };
			} else if (
				tag === 18 &&
				instruction.opcode === "BINARY" &&
				["+", "-", "*", "%"].includes(instruction.operator)
			) {
				nativeInstructions[instructionIndex] = { kind: "unsigned-arithmetic" };
			} else {
				throw new RangeError(
					"program-image-codec: compiler instruction metadata opcode mismatch",
				);
			}
		}
		validateNativeInstructionFacts(fn, facts, nativeInstructions);
		const regionCount = r.count(17);
		const regions: Array<VmRegion> = [];
		if (regionCount > 0) {
			const claimed = new Set<number>();
			for (let regionIndex = 0; regionIndex < regionCount; regionIndex++) {
				const kindTag = r.u8();
				const compositionTag = r.u8();
				const anchors = r.i32Array();
				const claimedIps = r.i32Array();
				const ordinaryBlockIps = r.i32Array();
				const exceptionalHandlerIps = r.i32Array();
				const score = r.u32();
				const metadataOperations = r.u32();
				const representationTag = r.u8();
				const genericTwinTag = r.u8();
				const materializationTag = r.u8();
				const dependencyMask = r.u8();
				const obligationMask = r.u8();
				const admissionTag = r.u8();
				const admissionAnchorIp = r.i32();
				const admission = {
					anchorIp: admissionAnchorIp,
					mode:
						admissionTag === 1
							? ("stable" as const)
							: admissionTag === 2
								? ("capture" as const)
								: ("per-use" as const),
				};
				const stringSplitCursorContract =
					kindTag === 2 &&
					representationTag === 2 &&
					materializationTag === 1 &&
					(dependencyMask === 1 || dependencyMask === 4) &&
					obligationMask === 3;
				const stringSplitProjectionContract =
					kindTag === 4 &&
					representationTag === 4 &&
					materializationTag === 2 &&
					(dependencyMask === 1 || dependencyMask === 4) &&
					obligationMask === 3;
				const regexpExecProjectionContract =
					kindTag === 5 &&
					representationTag === 5 &&
					materializationTag === 2 &&
					(dependencyMask === 1 || dependencyMask === 4) &&
					obligationMask === 3;
				const regexpIteratorProjectionContract =
					kindTag === 6 &&
					representationTag === 6 &&
					materializationTag === 1 &&
					(dependencyMask === 1 || dependencyMask === 4) &&
					obligationMask === 3;
				const stringSpanContract =
					kindTag === 7 &&
					representationTag === 7 &&
					materializationTag === 1 &&
					(dependencyMask === 1 || dependencyMask === 4) &&
					obligationMask === 3;
				const stackObjectPlanContract =
					kindTag === 11 &&
					representationTag === 11 &&
					[0, 1, 2].includes(dependencyMask) &&
					((materializationTag === 0 && obligationMask === 1) ||
						(materializationTag === 1 && obligationMask === 3));
				const numericFusionContract =
					kindTag === 14 &&
					representationTag === 14 &&
					materializationTag === 0 &&
					dependencyMask === 0 &&
					obligationMask === 1;
				const indexedLengthLoopContract =
					kindTag === 15 &&
					representationTag === 15 &&
					materializationTag === 0 &&
					dependencyMask === 0 &&
					obligationMask === 1;
				const stringMethodChainContract =
					kindTag === 16 &&
					representationTag === 16 &&
					materializationTag === 0 &&
					(dependencyMask === 1 || dependencyMask === 4) &&
					obligationMask === 1 &&
					admissionTag === 2;
				const iteratorCursorContract =
					kindTag >= 17 &&
					kindTag <= 21 &&
					representationTag === kindTag &&
					materializationTag === 0 &&
					dependencyMask === 0 &&
					obligationMask === 1 &&
					admissionTag === 1;
				const iteratorResultVirtualizationContract =
					kindTag === 22 &&
					representationTag === 22 &&
					materializationTag === 1 &&
					dependencyMask === 0 &&
					obligationMask === 3 &&
					admissionTag === 1;
				const builtinCollectionCallChainContract =
					kindTag === 23 &&
					representationTag === 23 &&
					materializationTag === 0 &&
					(dependencyMask === 1 || dependencyMask === 4) &&
					obligationMask === 1 &&
					admissionTag === 2;
				const iteratorEntryPairContract =
					kindTag === 24 &&
					representationTag === 24 &&
					materializationTag === 1 &&
					(dependencyMask === 1 || dependencyMask === 4) &&
					obligationMask === 3 &&
					admissionTag === 2;
				if (
					compositionTag > 1 ||
					(compositionTag === 1) !==
						(numericFusionContract ||
							iteratorResultVirtualizationContract ||
							iteratorEntryPairContract) ||
					genericTwinTag !== 1 ||
					admissionTag > 2 ||
					(!stringSplitCursorContract &&
						!stringSplitProjectionContract &&
						!regexpExecProjectionContract &&
						!regexpIteratorProjectionContract &&
						!stringSpanContract &&
						!stackObjectPlanContract &&
						!numericFusionContract &&
						!indexedLengthLoopContract &&
						!stringMethodChainContract &&
						!iteratorCursorContract &&
						!iteratorResultVirtualizationContract &&
						!builtinCollectionCallChainContract &&
						!iteratorEntryPairContract)
				) {
					throw new RangeError("program-image-codec: invalid function region contract");
				}
				let region: VmRegion;
				if (kindTag === 2) {
					const propertyIp = r.i32();
					const propertyPlacement = readPropertyPlacement(r);
					const splitIdentityTag = r.u8();
					const trimIdentityTag = r.u8();
					const callee = r.i32();
					const receiver = r.i32();
					const separator = r.i32();
					const resultRegisters = r.i32Array();
					const index = r.i32();
					const incrementIp = r.i32();
					const advanceIp = r.i32();
					const elementIp = r.i32();
					const trimPropertyIp = r.i32();
					const trimIcIndex = r.i32();
					const trimCallIp = r.i32();
					const primitiveStringLengthIps = r.i32Array();
					const exitIp = r.i32();
					if (
						splitIdentityTag > 1 ||
						trimIdentityTag > 1 ||
						primitiveStringLengthIps.length > MAX_STRING_SPLIT_CURSOR_LENGTH_LOADS
					) {
						throw new RangeError(
							"program-image-codec: invalid String.split cursor header",
						);
					}
					region = {
						kind: "string-split-cursor",
						license: {
							guard: {
								dependencies:
									dependencyMask === 1
										? [
												{
													kind: "world" as const,
													fact: "primordials.locked" as const,
												},
											]
										: [
												{
													kind: "epoch" as const,
													family: "watched-methods" as const,
												},
											],
								obligations: ["fallback" as const, "materialize" as const],
							},
							genericTwin: "retained",
							materialization: "on-demand",
							admission,
						},
						representation: "split-cursor-spans",
						anchors,
						claimedIps,
						controlFlow: { ordinaryBlockIps, exceptionalHandlerIps },
						cost: { score, metadataOperations },
						propertyIp,
						propertyPlacement,
						splitIdentity:
							splitIdentityTag === 1 ? "authority-invariant" : "runtime-guarded",
						trimIdentity:
							trimIdentityTag === 1 ? "authority-invariant" : "runtime-guarded",
						callee,
						receiver,
						separator,
						resultRegisters,
						index,
						incrementIp,
						...(advanceIp < 0 ? {} : { advanceIp }),
						elementIp,
						trimPropertyIp,
						trimIcIndex,
						trimCallIp,
						primitiveStringLengthIps,
						exitIp,
					};
				} else if (kindTag === 4) {
					const propertyIp = r.i32();
					const propertyPlacement = readPropertyPlacement(r);
					const splitIdentityTag = r.u8();
					const callIp = r.i32();
					const callee = r.i32();
					const receiver = r.i32();
					const separatorIp = r.i32();
					const separatorStringIndex = r.i32();
					const resultRegisters = r.i32Array();
					if (splitIdentityTag > 1) {
						throw new RangeError(
							"program-image-codec: invalid String.split identity decision",
						);
					}
					const loadCount = r.count(5);
					const loads: Array<
						Extract<VmRegion, { kind: "string-split-projection" }>["loads"][number]
					> = [];
					for (let loadIndex = 0; loadIndex < loadCount; loadIndex++) {
						const ip = r.i32();
						const loadKindTag = r.u8();
						const keyIp = r.i32();
						const index = r.i32();
						const dst = r.i32();
						if (
							(loadKindTag !== 1 && loadKindTag !== 2) ||
							(loadKindTag === 2 && (keyIp !== -1 || index !== -1))
						) {
							throw new RangeError(
								"program-image-codec: invalid String.split projection load",
							);
						}
						loads.push(
							loadKindTag === 1
								? { ip, kind: "element", keyIp, index, dst }
								: { ip, kind: "length", dst },
						);
					}
					region = {
						kind: "string-split-projection",
						license: {
							guard: {
								dependencies:
									dependencyMask === 1
										? [
												{
													kind: "world" as const,
													fact: "primordials.locked" as const,
												},
											]
										: [
												{
													kind: "epoch" as const,
													family: "watched-methods" as const,
												},
											],
								obligations: ["fallback", "materialize"],
							},
							genericTwin: "retained",
							materialization: "whole-region",
							admission,
						},
						representation: "projected-elements",
						anchors,
						claimedIps,
						controlFlow: { ordinaryBlockIps, exceptionalHandlerIps },
						cost: { score, metadataOperations },
						propertyIp,
						propertyPlacement,
						splitIdentity:
							splitIdentityTag === 1 ? "authority-invariant" : "runtime-guarded",
						callIp,
						callee,
						receiver,
						separatorIp,
						separatorStringIndex,
						resultRegisters,
						loads,
					};
				} else if (kindTag === 5) {
					const propertyIp = r.i32();
					const propertyPlacement = readPropertyPlacement(r);
					const callIp = r.i32();
					const lockedFreshLiteral = r.u8();
					const constructorIntrinsicIp = r.i32();
					const constructIp = r.i32();
					const callee = r.i32();
					const receiver = r.i32();
					const input = r.i32();
					const result = r.i32();
					const resultRegisters = r.i32Array();
					const groupsRegisters = r.i32Array();
					// Each signed instruction offset can occupy a single byte.
					const nullChecks = Array.from({ length: r.count(2) }, () => ({
						comparisonIp: r.i32(),
						nullIp: r.i32(),
					}));
					const lastIndexEffect = r.u8();
					const loadCount = r.count(6);
					const loads: Array<
						Extract<VmRegion, { kind: "regexp-exec-projection" }>["loads"][number]
					> = [];
					for (let loadIndex = 0; loadIndex < loadCount; loadIndex++) {
						const ip = r.i32();
						const keyIp = r.i32();
						const selectorTag = r.u8();
						const selectorValue = r.i32();
						if (
							selectorTag > 3 ||
							((selectorTag === 1 || selectorTag === 2) && selectorValue !== -1)
						)
							throw new RangeError("program-image-codec: invalid RegExp.exec selector");
						const selector: Extract<
							VmRegion,
							{ kind: "regexp-exec-projection" }
						>["loads"][number]["selector"] =
							selectorTag === 0
								? { kind: "capture", index: selectorValue }
								: selectorTag === 1
									? { kind: "match-index" }
									: selectorTag === 2
										? { kind: "groups" }
										: { kind: "named-capture", nameStringIndex: selectorValue };
						const dst = r.i32();
						const consumerTag = r.u8();
						let consumer:
							| Extract<
									VmRegion,
									{ kind: "regexp-exec-projection" }
							  >["loads"][number]["consumer"]
							| undefined;
						if (consumerTag === 1) {
							consumer = { kind: "length", propertyIp: r.i32() };
						} else if (consumerTag === 2) {
							const propertyIp = r.i32();
							const callIp = r.i32();
							const zeroIp = r.i32();
							const methodIdentityTag = r.u8();
							if (methodIdentityTag > 1) {
								throw new RangeError(
									"program-image-codec: invalid projected String method identity",
								);
							}
							consumer = {
								kind: "charCodeAtZero",
								methodIdentity:
									methodIdentityTag === 1 ? "authority-invariant" : "runtime-guarded",
								propertyIp,
								callIp,
								...(zeroIp < 0 ? {} : { zeroIp }),
							};
						} else if (consumerTag === 3) {
							consumer = {
								kind: "number",
								intrinsicIp: r.i32(),
								callIp: r.i32(),
							};
						} else if (consumerTag === 4) {
							const upperPropertyIp = r.i32();
							const upperCallIp = r.i32();
							const lowerPropertyIp = r.i32();
							const lowerIcIndex = r.i32();
							const lowerCallIp = r.i32();
							const resultMoveIps = r.i32Array();
							const lengthPropertyIp = r.i32();
							const methodIdentityTag = r.u8();
							if (methodIdentityTag > 1) {
								throw new RangeError(
									"program-image-codec: invalid projected String method identity",
								);
							}
							consumer = {
								kind: "asciiCaseLength",
								methodIdentity:
									methodIdentityTag === 1 ? "authority-invariant" : "runtime-guarded",
								upperPropertyIp,
								upperCallIp,
								lowerPropertyIp,
								lowerIcIndex,
								lowerCallIp,
								resultMoveIps,
								lengthPropertyIp,
							};
						} else if (consumerTag !== 0) {
							throw new RangeError(
								"program-image-codec: invalid RegExp.exec consumer tag",
							);
						}
						loads.push({
							ip,
							keyIp,
							selector,
							dst,
							...(consumer ? { consumer } : {}),
						});
					}
					if (
						lockedFreshLiteral > 1 ||
						lastIndexEffect !== 1 ||
						(lockedFreshLiteral === 0
							? constructorIntrinsicIp !== -1 || constructIp !== -1
							: constructorIntrinsicIp < 0 || constructIp < 0)
					) {
						throw new RangeError(
							"program-image-codec: invalid RegExp.exec projection header",
						);
					}
					region = {
						kind: "regexp-exec-projection",
						license: {
							guard: {
								dependencies:
									dependencyMask === 1
										? [{ kind: "world", fact: "primordials.locked" }]
										: [{ kind: "epoch", family: "watched-methods" }],
								obligations: ["fallback", "materialize"],
							},
							genericTwin: "retained",
							materialization: "whole-region",
							admission,
						},
						representation: "regexp-capture-spans",
						anchors,
						claimedIps,
						controlFlow: { ordinaryBlockIps, exceptionalHandlerIps },
						cost: { score, metadataOperations },
						propertyIp,
						propertyPlacement,
						callIp,
						lockedFreshLiteral: lockedFreshLiteral === 1,
						...(lockedFreshLiteral === 0
							? {}
							: { lockedLiteral: { constructorIntrinsicIp, constructIp } }),
						callee,
						receiver,
						input,
						result,
						resultRegisters,
						groupsRegisters,
						nullChecks,
						lastIndexEffect: "retained-call-twin",
						loads,
					};
				} else if (kindTag === 6) {
					const stepIp = r.i32();
					const doneBranchIp = r.i32();
					const exitIp = r.i32();
					const iterator = r.i32();
					const next = r.i32();
					const value = r.i32();
					const done = r.i32();
					const resultRegisters = r.i32Array();
					const statefulEffect = r.u8();
					const runtimeGuard = r.u8();
					const loadCount = r.count(6);
					const loads: Array<
						Extract<VmRegion, { kind: "regexp-iterator-projection" }>["loads"][number]
					> = [];
					for (let load = 0; load < loadCount; load++) {
						loads.push({
							ip: r.i32(),
							keyIp: r.i32(),
							captureIndex: r.i32(),
							dst: r.i32(),
							numberIntrinsicIp: r.i32(),
							numberCallIp: r.i32(),
						});
					}
					if (statefulEffect !== 1 || runtimeGuard !== 1) {
						throw new RangeError(
							"program-image-codec: invalid RegExp iterator projection header",
						);
					}
					region = {
						kind: "regexp-iterator-projection",
						license: {
							guard: {
								dependencies:
									dependencyMask === 1
										? [{ kind: "world", fact: "primordials.locked" }]
										: [{ kind: "epoch", family: "watched-methods" }],
								obligations: ["fallback", "materialize"],
							},
							genericTwin: "retained",
							materialization: "on-demand",
							admission,
						},
						representation: "regexp-iterator-capture-spans",
						anchors,
						claimedIps,
						controlFlow: { ordinaryBlockIps, exceptionalHandlerIps },
						cost: { score, metadataOperations },
						stepIp,
						doneBranchIp,
						exitIp,
						iterator,
						next,
						value,
						done,
						resultRegisters,
						statefulEffect: "iterator-last-index-retained-step",
						runtimeGuard: "exact-brand-next-realm-regexp",
						loads,
					};
				} else if (kindTag === 7) {
					const rangeOperation = CORE_STRING_SPAN_RANGE_METHODS[r.u8()];
					const propertyIp = r.i32();
					const propertyPlacement = readPropertyPlacement(r);
					const builtinIdentitiesTag = r.u8();
					const callIp = r.i32();
					const receiver = r.i32();
					const resultRegisters = r.i32Array();
					const count = r.count(3);
					if (
						rangeOperation === undefined ||
						builtinIdentitiesTag > 1 ||
						count === 0 ||
						count > 16
					)
						throw new RangeError("program-image-codec: invalid string-span payload");
					const consumers: Array<
						Extract<VmRegion, { kind: "string-span" }>["consumers"][number]
					> = [];
					for (let index = 0; index < count; index++) {
						const ip = r.i32(),
							value = r.i32(),
							tag = r.u8();
						const kind = (
							[
								"length",
								"equal",
								"number",
								"parseInt",
								"parseFloat",
								"isFinite",
								"isNaN",
								"materialize",
								"replaceProperty",
								"replaceCall",
								"replaceAllProperty",
								"replaceAllCall",
								"concatProperty",
								"concatCall",
								"repeatProperty",
								"repeatCall",
								"padStartProperty",
								"padStartCall",
								"padEndProperty",
								"padEndCall",
								"toLowerCaseProperty",
								"toLowerCaseCall",
								"toUpperCaseProperty",
								"toUpperCaseCall",
								"normalizeProperty",
								"normalizeCall",
								"localeCompareProperty",
								"localeCompareCall",
								"localeComparePrepared",
								"toLocaleLowerCaseProperty",
								"toLocaleLowerCaseCall",
								"toLocaleUpperCaseProperty",
								"toLocaleUpperCaseCall",
								"isWellFormedProperty",
								"isWellFormedCall",
								"toWellFormedProperty",
								"toWellFormedCall",
								"charCodeAtProperty",
								"charCodeAtCall",
								"codePointAtProperty",
								"codePointAtCall",
								"charAtProperty",
								"charAtCall",
								"atProperty",
								"indexOfProperty",
								"lastIndexOfProperty",
								"includesProperty",
								"startsWithProperty",
								"endsWithProperty",
								"atCall",
								"indexOfCall",
								"lastIndexOfCall",
								"includesCall",
								"startsWithCall",
								"endsWithCall",
							] as const
						)[tag];
						if (kind === undefined)
							throw new RangeError("program-image-codec: invalid string-span consumer");
						consumers.push({ ip, value, kind });
					}
					region = {
						kind: "string-span",
						rangeOperation,
						license: {
							guard: {
								dependencies:
									dependencyMask === 1
										? [{ kind: "world", fact: "primordials.locked" }]
										: [{ kind: "epoch", family: "watched-methods" }],
								obligations: ["fallback", "materialize"],
							},
							genericTwin: "retained",
							materialization: "on-demand",
							admission,
						},
						representation: "primitive-string-span",
						anchors,
						claimedIps,
						controlFlow: { ordinaryBlockIps, exceptionalHandlerIps },
						cost: { score, metadataOperations },
						propertyIp,
						propertyPlacement,
						builtinIdentities:
							builtinIdentitiesTag === 1 ? "authority-invariant" : "runtime-guarded",
						callIp,
						receiver,
						resultRegisters,
						consumers,
					};
				} else if (kindTag === 11) {
					const siteCount = r.count(7);
					if (siteCount === 0 || siteCount > 8) {
						throw new RangeError("program-image-codec: invalid stack-object site count");
					}
					const sites: Array<
						Extract<VmRegion, { kind: "stack-object-plan" }>["sites"][number]
					> = [];
					for (let siteIndex = 0; siteIndex < siteCount; siteIndex++) {
						const allocationIp = r.i32();
						const modeTag = r.u8();
						if (modeTag > 1) {
							throw new RangeError("program-image-codec: invalid stack-object mode");
						}
						const slotCount = r.i32();
						const keys = r.i32Array();
						const accessCount = r.count(2);
						const accesses: Array<{ ip: number; slot: number }> = [];
						for (let access = 0; access < accessCount; access++) {
							accesses.push({ ip: r.i32(), slot: r.i32() });
						}
						const inheritedAccessIp = r.i32();
						const materializationCount = r.count(2);
						const materializations: Array<
							Extract<
								VmRegion,
								{ kind: "stack-object-plan" }
							>["sites"][number]["materializations"][number]
						> = [];
						for (
							let materialization = 0;
							materialization < materializationCount;
							materialization++
						) {
							const ip = r.i32();
							const tag = r.u8();
							const kind = (["return", "observe", "lend"] as const)[tag - 1];
							if (kind === undefined) {
								throw new RangeError(
									"program-image-codec: invalid stack-object materialization",
								);
							}
							materializations.push({
								ip,
								kind,
								...(kind === "return" ? {} : { values: r.i32Array() }),
							});
						}
						sites.push({
							allocationIp,
							mode: modeTag === 0 ? "elided" : "activation-local",
							slotCount,
							...(keys.length === 0 ? {} : { keys }),
							accesses,
							...(inheritedAccessIp < 0 ? {} : { inheritedAccessIp }),
							materializations,
						});
					}
					region = {
						kind: "stack-object-plan",
						license: {
							guard: {
								dependencies:
									dependencyMask === 0
										? []
										: dependencyMask === 1
											? [{ kind: "world", fact: "primordials.locked" }]
											: [{ kind: "epoch", family: "primitive-methods" }],
								obligations:
									materializationTag === 0 ? ["fallback"] : ["fallback", "materialize"],
							},
							genericTwin: "retained",
							materialization: materializationTag === 0 ? "none" : "on-demand",
							admission,
						},
						representation: "activation-local-fixed-shape-objects",
						anchors,
						claimedIps,
						controlFlow: { ordinaryBlockIps, exceptionalHandlerIps },
						cost: { score, metadataOperations },
						sites,
					};
				} else if (kindTag === 14) {
					const runtimeGuardTag = r.u8();
					const pairCount = r.count(3);
					const pairs: Array<
						Extract<VmRegion, { kind: "numeric-fusion" }>["pairs"][number]
					> = [];
					for (let pair = 0; pair < pairCount; pair++) {
						const firstIp = r.i32();
						const finishIp = r.i32();
						const firstUsePosition = r.u8();
						if (firstUsePosition !== 1 && firstUsePosition !== 2) {
							throw new RangeError(
								"program-image-codec: invalid numeric-fusion use position",
							);
						}
						pairs.push({ firstIp, finishIp, firstUsePosition });
					}
					const fusion = NUMERIC_FUSION_TAGS[runtimeGuardTag];
					if (fusion === undefined) {
						throw new RangeError("program-image-codec: invalid numeric-fusion guard");
					}
					let bigIntWrapLeaves: Array<VmBigIntWrapLeaf> | undefined;
					let carried: VmBigIntWrapCarry | undefined;
					if (fusion.representation === "bigint-wrap-u64") {
						const leafCount = r.count(4);
						if (leafCount > pairCount + 1)
							throw new RangeError(
								"program-image-codec: invalid numeric-fusion leaf count",
							);
						bigIntWrapLeaves = [];
						for (let index = 0; index < leafCount; index++) {
							const nodeIp = r.i32();
							const position = r.u8();
							const definitionIp = r.i32();
							const tag = r.u8();
							if ((position !== 0 && position !== 1) || tag > 1)
								throw new RangeError("program-image-codec: invalid numeric-fusion leaf");
							const common = { nodeIp, position, definitionIp } as const;
							bigIntWrapLeaves.push(
								tag === 0
									? { ...common, kind: "constant", bits: r.u64() }
									: { ...common, kind: "number-source" },
							);
						}
						const carryTag = r.u8();
						if (carryTag > 1)
							throw new RangeError(
								"program-image-codec: invalid numeric-fusion carry tag",
							);
						if (carryTag === 1) {
							const nodeIp = r.i32();
							const position = r.u8();
							const register = r.i32();
							const width = r.u8();
							const signed = r.u8();
							const exitIp = r.i32();
							if ((position !== 0 && position !== 1) || signed > 1 || exitIp < -1)
								throw new RangeError("program-image-codec: invalid numeric-fusion carry");
							carried = {
								nodeIp,
								position,
								register,
								width,
								signed: signed === 1,
								...(exitIp === -1 ? {} : { exitIp }),
							};
						}
					}
					region = {
						kind: "numeric-fusion",
						license: {
							guard: { dependencies: [], obligations: ["fallback"] },
							genericTwin: "retained",
							materialization: "none",
							admission,
						},
						representation: fusion.representation,
						composition: "overlay",
						anchors,
						claimedIps,
						controlFlow: { ordinaryBlockIps, exceptionalHandlerIps },
						cost: { score, metadataOperations },
						runtimeGuard: fusion.runtimeGuard,
						pairs,
						...(bigIntWrapLeaves === undefined ? {} : { bigIntWrapLeaves }),
						...(carried === undefined ? {} : { carried }),
					};
				} else if (kindTag === 15) {
					const runtimeGuardTag = r.u8();
					const siteCount = r.count(5);
					const sites: Array<
						Extract<VmRegion, { kind: "indexed-length-loop" }>["sites"][number]
					> = [];
					for (let site = 0; site < siteCount; site++) {
						const loadIp = r.i32();
						const comparisonIp = r.i32();
						const lengthPosition = r.u8();
						const reverseTag = r.u8();
						if (reverseTag > 1) {
							throw new RangeError(
								"program-image-codec: invalid array-length induction kind",
							);
						}
						const reverseInduction =
							reverseTag === 0 ? undefined : { coercionIp: r.i32(), updateIp: r.i32() };
						const elementCount = r.count(4);
						const elements: Array<{
							ip: number;
							kind: "load" | "store";
							arrayIndexIsUint32: boolean;
							indexIp?: number;
						}> = [];
						for (let element = 0; element < elementCount; element++) {
							const ip = r.i32();
							const kindTag = r.u8();
							const arrayIndexTag = r.u8();
							const indexIp = r.i32();
							if ((kindTag !== 1 && kindTag !== 2) || arrayIndexTag > 1) {
								throw new RangeError(
									"program-image-codec: invalid array-length element kind",
								);
							}
							elements.push({
								ip,
								kind: kindTag === 1 ? "load" : "store",
								arrayIndexIsUint32: arrayIndexTag === 1,
								...(indexIp < 0 ? {} : { indexIp }),
							});
						}
						if (lengthPosition !== 1 && lengthPosition !== 2) {
							throw new RangeError(
								"program-image-codec: invalid array-length operand position",
							);
						}
						sites.push({
							loadIp,
							comparisonIp,
							lengthPosition,
							...(reverseInduction === undefined ? {} : { reverseInduction }),
							elements,
						});
					}
					if (runtimeGuardTag !== 1) {
						throw new RangeError(
							"program-image-codec: invalid indexed-length-loop guard",
						);
					}
					region = {
						kind: "indexed-length-loop",
						license: {
							guard: { dependencies: [], obligations: ["fallback"] },
							genericTwin: "retained",
							materialization: "none",
							admission,
						},
						representation: "live-indexed-length-loops",
						anchors,
						claimedIps,
						controlFlow: { ordinaryBlockIps, exceptionalHandlerIps },
						cost: { score, metadataOperations },
						runtimeGuard: "array-or-numeric-typed-array",
						sites,
					};
				} else if (kindTag === 16) {
					const propertyIp = r.i32();
					const callIp = r.i32();
					const operation = CORE_STRING_METHOD_CHAIN_OPERATIONS[r.u8()];
					const methodIdentityTag = r.u8();
					const runtimeGuardTag = r.u8();
					const evaluationOrderTag = r.u8();
					const propertyIcIndex = r.i32();
					const callee = r.i32();
					const receiver = r.i32();
					const result = r.i32();
					if (
						operation === undefined ||
						methodIdentityTag > 1 ||
						runtimeGuardTag !== 1 ||
						evaluationOrderTag !== 1
					) {
						throw new RangeError(
							"program-image-codec: invalid String method chain header",
						);
					}
					region = {
						kind: "string-method-chain",
						license: {
							guard: {
								dependencies:
									dependencyMask === 1
										? [{ kind: "world", fact: "primordials.locked" }]
										: [{ kind: "epoch", family: "watched-methods" }],
								obligations: ["fallback"],
							},
							genericTwin: "retained",
							materialization: "none",
							admission,
						},
						representation: "captured-string-method",
						anchors,
						claimedIps,
						controlFlow: { ordinaryBlockIps, exceptionalHandlerIps },
						cost: { score, metadataOperations },
						propertyIp,
						callIp,
						operation,
						methodIdentity:
							methodIdentityTag === 1 ? "authority-invariant" : "runtime-guarded",
						runtimeGuard: "primitive-string-receiver",
						evaluationOrder: "capture-property-before-arguments",
						propertyIcIndex,
						callee,
						receiver,
						result,
					};
				} else if (kindTag >= 17 && kindTag <= 21) {
					const initializeIp = r.i32();
					const stepIps = r.i32Array();
					const iterator = r.i32();
					const next = r.i32();
					const runtimeGuardTag = r.u8();
					const stateSynchronizationTag = r.u8();
					const suspensionTag = r.u8();
					const deferrable = kindTag === 17 || kindTag === 20 || kindTag === 21;
					const closeIps = deferrable ? r.i32Array() : [];
					const stateSynchronization =
						stateSynchronizationTag === 2
							? ("materialize-before-observation" as const)
							: ("authoritative-language-object" as const);
					if (
						runtimeGuardTag !== 1 ||
						(stateSynchronizationTag !== 1 &&
							(stateSynchronizationTag !== 2 || !deferrable)) ||
						suspensionTag !== 1
					) {
						throw new RangeError("program-image-codec: invalid iterator cursor header");
					}
					const common = {
						license: {
							guard: { dependencies: [], obligations: ["fallback" as const] },
							genericTwin: "retained" as const,
							materialization: "none" as const,
							admission,
						},
						anchors,
						claimedIps,
						controlFlow: { ordinaryBlockIps, exceptionalHandlerIps },
						cost: { score, metadataOperations },
						initializeIp,
						stepIps,
						iterator,
						next,
						runtimeGuard: "exact-iterator-brand-next-target" as const,
						stateSynchronization: "authoritative-language-object" as const,
						suspension: "forbidden" as const,
					};
					if (kindTag === 17) {
						region = {
							...common,
							kind: "array-values-iterator-cursor",
							representation: "array-values-authoritative-cursor",
							protocol: "array-values",
							stateSynchronization,
							closeIps,
						};
					} else if (kindTag === 18) {
						region = {
							...common,
							kind: "string-iterator-cursor",
							representation: "string-authoritative-cursor",
							protocol: "string",
						};
					} else if (kindTag === 19) {
						region = {
							...common,
							kind: "typed-array-iterator-cursor",
							representation: "typed-array-authoritative-cursor",
							protocol: "typed-array-values",
						};
					} else if (kindTag === 20) {
						region = {
							...common,
							kind: "map-iterator-cursor",
							representation: "map-authoritative-cursor",
							protocol: "map",
							stateSynchronization,
							closeIps,
						};
					} else {
						region = {
							...common,
							kind: "set-iterator-cursor",
							representation: "set-authoritative-cursor",
							protocol: "set",
							stateSynchronization,
							closeIps,
						};
					}
				} else if (kindTag === 22) {
					const stepIps = r.i32Array();
					const runtimeGuardTag = r.u8();
					const correspondenceTag = r.u8();
					const fallbackTag = r.u8();
					if (runtimeGuardTag !== 1 || correspondenceTag !== 1 || fallbackTag !== 1) {
						throw new RangeError(
							"program-image-codec: invalid iterator-result virtualization header",
						);
					}
					region = {
						kind: "iterator-result-virtualization",
						license: {
							guard: {
								dependencies: [],
								obligations: ["fallback", "materialize"],
							},
							genericTwin: "retained",
							materialization: "on-demand",
							admission,
						},
						representation: "virtual-iterator-result",
						composition: "overlay",
						anchors,
						claimedIps,
						controlFlow: { ordinaryBlockIps, exceptionalHandlerIps },
						cost: { score, metadataOperations },
						stepIps,
						runtimeGuard: "exact-builtin-iterator-next",
						correspondence: "done-value-observation",
						fallback: "materialize-result-then-observe",
					};
				} else if (kindTag === 23) {
					const propertyIp = r.i32();
					const callIp = r.i32();
					const operation = collectionOperationFromTag(r.u8());
					const runtimeGuardTag = r.u8();
					const calleeGuardTag = r.u8();
					const evaluationOrderTag = r.u8();
					const propertyIcIndex = r.i32();
					const callee = r.i32();
					const receiver = r.i32();
					const result = r.i32();
					if (runtimeGuardTag !== 1 || calleeGuardTag > 1 || evaluationOrderTag !== 1) {
						throw new RangeError(
							"program-image-codec: invalid builtin collection chain header",
						);
					}
					region = {
						kind: "builtin-collection-call-chain",
						license: {
							guard: {
								dependencies:
									dependencyMask === 1
										? [{ kind: "world", fact: "primordials.locked" }]
										: [{ kind: "epoch", family: "watched-methods" }],
								obligations: ["fallback"],
							},
							genericTwin: "retained",
							materialization: "none",
							admission,
						},
						representation: "captured-collection-method",
						anchors,
						claimedIps,
						controlFlow: { ordinaryBlockIps, exceptionalHandlerIps },
						cost: { score, metadataOperations },
						propertyIp,
						callIp,
						operation,
						runtimeGuard: "exact-collection-method",
						calleeGuard: calleeGuardTag === 1 ? "elided" : "required",
						evaluationOrder: "capture-property-before-arguments",
						propertyIcIndex,
						callee,
						receiver,
						result,
					};
				} else if (kindTag === 24) {
					const cursorInitializeIp = r.i32();
					const outerStepIp = r.i32();
					const innerInitializeIp = r.i32();
					const innerStepIps = r.i32Array();
					const innerCloseIps = r.i32Array();
					const runtimeGuardTag = r.u8();
					const correspondenceTag = r.u8();
					const synchronizationTag = r.u8();
					const fallbackTag = r.u8();
					if (
						innerStepIps.length !== 2 ||
						innerCloseIps.length > 8 ||
						runtimeGuardTag !== 1 ||
						correspondenceTag !== 1 ||
						synchronizationTag !== 1 ||
						fallbackTag !== 1
					) {
						throw new RangeError(
							"program-image-codec: invalid iterator entry-pair header",
						);
					}
					region = {
						kind: "iterator-entry-pair-virtualization",
						license: {
							guard: {
								dependencies:
									dependencyMask === 1
										? [{ kind: "world", fact: "primordials.locked" }]
										: [{ kind: "epoch", family: "watched-methods" }],
								obligations: ["fallback", "materialize"],
							},
							genericTwin: "retained",
							materialization: "on-demand",
							admission,
						},
						representation: "virtual-iterator-entry-pair",
						composition: "overlay",
						anchors,
						claimedIps,
						controlFlow: { ordinaryBlockIps, exceptionalHandlerIps },
						cost: { score, metadataOperations },
						cursorInitializeIp,
						outerStepIp,
						innerInitializeIp,
						innerStepIps: [innerStepIps[0]!, innerStepIps[1]!],
						innerCloseIps,
						runtimeGuard: "exact-entry-pair-cursor",
						correspondence: "entry-pair-elements",
						stateSynchronization: "authoritative-language-object",
						fallback: "materialize-entry-pair-then-iterate",
					};
				} else {
					throw new RangeError("program-image-codec: invalid function region kind");
				}
				validateRegion(
					fn,
					region,
					claimed,
					stringConstants,
					bigintConstants,
					nativeInstructions,
					registerRepresentations,
				);
				regions.push(region);
			}
		}
		const nativeFunction: NativeFunctionPlan = {
			storage,
			body: fn,
			...(profiling.compilerSiteIds?.[functionIndex] === undefined
				? {}
				: { compilerSiteIds: profiling.compilerSiteIds[functionIndex] }),
			...(storageValues.length === 0 ? {} : { storageValues }),
			...(bodyReachability === 1 ? { specializedOnly: true as const } : {}),
			...(bodyReachability === 2 ? { unreachable: true as const } : {}),
			...((bodyFlags & 4) !== 0 ? { runOnce: true as const } : {}),
			...((bodyFlags & 8) !== 0 ? { commonJsInitializer: true as const } : {}),
			functionIndex,
			mode: fn.isGenerator || fn.isAsync ? "resumable" : "direct",
			registerRepresentations,
			directEntries,
			...(fieldCallCount === 0 ? {} : { fieldCalls }),
			...(recordCallCount === 0 ? {} : { recordCalls }),
			...(recordObjects.length === 0 ? {} : { recordObjects }),
			...(literalSwitchCount === 0 ? {} : { literalSwitches }),
			gc: { safepoints },
			instructions: nativeInstructions,
			...(facts === undefined ? {} : { facts }),
			specializations: regions,
			regionActions: vmRegionActions(regions),
		};
		nativeFrameRootRegisters(fn, nativeFunction);
		nativeFunctions.push(nativeFunction);
	}
	for (const native of nativeFunctions) {
		for (const entry of native.directEntries)
			validateNativeDirectEntry(functions[native.functionIndex]!, entry, nativeFunctions);
		validateNativeFieldCalls(functions[native.functionIndex]!, native, nativeFunctions);
		validateNativeRecordCalls(functions[native.functionIndex]!, native, nativeFunctions);
		validateNativeLiteralSwitches(functions[native.functionIndex]!, native);
		for (const plan of native.instructions) {
			if (plan?.kind !== "call") continue;
			if (plan.numericSortCallback !== undefined)
				validateNativeNumericSortCallback(plan.numericSortCallback, nativeFunctions);
			if (plan.directEntryId !== undefined) {
				const target =
					plan.directFunctionIndex ??
					(plan.guardedFunctionIndices?.length === 1
						? plan.guardedFunctionIndices[0]
						: undefined);
				if (
					target === undefined ||
					nativeFunctions[target]?.directEntries[plan.directEntryId]?.id !==
						plan.directEntryId
				) {
					throw new RangeError(
						"program-image-codec: direct-entry call names an unknown ABI",
					);
				}
			}
		}
	}
	if (r.remaining() !== 0) {
		throw new Error("program-image-codec: trailing data");
	}

	const definition: ProgramImage = {
		runtime: runtimeImage,
		...(profiling.profiling === undefined ? {} : { profiling: profiling.profiling }),
		native: {
			semanticProtectors,
			functions: nativeFunctions,
			...(builtinMemberNames === undefined ? {} : { builtinMemberNames }),
			...(hostExports.length === 0 ? {} : { hostExportSelections: hostExports }),
			...(classLayouts.length === 0 ? {} : { classLayouts }),
		},
		diagnostics: {},
	};
	for (const [index, fn] of runtimeImage.functions.entries()) {
		fn.closureCaptureOwners = functions[index]!.closureCaptureOwners;
		fn.closureCaptureValues = functions[index]!.closureCaptureValues;
		if (fn.closureCaptureValues !== undefined)
			validateClosureCaptureValues(
				fn.closureCaptureValues,
				index,
				runtimeImage.functions,
			);
	}
	validateVmShapeCases(runtimeImage);
	if (trustedProducer)
		certifyNativeStorage(definition.native, runtimeImage.stringConstants);
	else validateNativeProgramStorage(definition.native, runtimeImage.stringConstants);
	return definition;
}

function writeNativeRecordStorage(
	w: Writer,
	fields: ReadonlyArray<{
		readonly kindMask: number;
		readonly representation: VmRegisterRepresentation;
		readonly integerRange?: CompilerIntegerRange;
	}>,
): void {
	w.u32(fields.length);
	for (const field of fields) {
		w.u32(field.kindMask);
		w.u8(representationTag(field.representation));
	}
	if (fields.length > 0)
		writeIntegerRanges(
			w,
			fields.some((field) => field.integerRange !== undefined)
				? fields.map((field) => field.integerRange)
				: undefined,
		);
}
function readNativeRecordStorage(r: Reader) {
	const fields = Array.from({ length: r.count(2) }, () => ({
		kindMask: r.u32(),
		representation: readRecordStorageRepresentation(r.u8()),
	}));
	if (fields.length === 0) return fields;
	const ranges = readIntegerRanges(r);
	if (ranges !== undefined && ranges.length !== fields.length)
		throw new RangeError("Native record storage range arity mismatch");
	return fields.map((field, index) => ({
		...field,
		...(ranges?.[index] === undefined ? {} : { integerRange: ranges[index] }),
	}));
}

function readRecordStorageRepresentation(tag: number): VmRegisterRepresentation {
	if (tag === 3) return "int32";
	if (tag === 0) return "boxed";
	if (tag === 1) return "number";
	if (tag === 2) return "boolean";
	if (tag === 4) return "string";
	throw new RangeError("Invalid native record storage representation");
}

function representationTag(representation: string): number {
	return representation === "boxed"
		? 0
		: representation === "int32"
			? 3
			: representation === "number"
				? 1
				: representation === "boolean"
					? 2
					: representation === "string"
						? 4
						: -1;
}

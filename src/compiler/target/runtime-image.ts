import type { PlatformData } from "../../platform/catalog.ts";
import { coreDeferredHostSlots } from "../core/core-compilation.ts";
import type { CoreCompilationContext } from "../core/core-compilation.ts";
import { CORE_MAX_SHAPED_OBJECT_SLOTS } from "../core/core-constructor-layout.ts";
import {
	BIGINT_INSTALLER,
	DATE_INSTALLER,
	DISPOSABLE_STACK_INSTALLER,
	INTRINSIC_INSTALLERS,
	JSON_INSTALLER,
	MAP_INSTALLER,
	SET_INSTALLER,
	TEMPORAL_INSTALLER,
} from "../frontend/engine-components.ts";
import {
	BUFFER_INSTALLER_SYMBOL,
	FETCH_MEMBER_PROVIDERS,
	HOST_PERSONALITY_INSTALLER,
	HOST_PERSONALITY_INSTALLERS,
	hostInstallerSymbol,
	installerUsesHostPersonality,
	installerUsesNodePersonality,
	NODE_BUILTIN_LOADER_INSTALLER,
	NODE_CONSOLE_HOOKS_INSTALLER,
	NODE_ERROR_HOOKS_INSTALLER,
	NODE_FETCH_BODY_BUFFER_INSTALLER,
	FILE_HANDLE_STREAM_MEMBERS,
	NODE_FS_FULL_EXPORTS,
	NODE_FS_INSTALLER,
	NODE_FS_NAMED_INSTALLER,
	NODE_FS_PROMISES_CORE_INSTALLER,
	NODE_FS_PROMISES_INSTALLER,
	NODE_FS_READ_STREAM_INSTALLER,
	NODE_PERSONALITY_INSTALLER,
	PROCESS_ENV_INSTALLER,
	PROCESS_INSTALLER_SYMBOL,
	REGEXP_INSTALLER,
	UNICODE_NORMALIZATION_INSTALLER,
	WEB_FETCH_INSTALLER,
	WEB_FETCH_STREAMS_INSTALLER,
	WEB_STREAM_PROVIDERS,
	WEB_STREAM_TRANSFER_INSTALLER,
	WORKER_MESSAGING_INSTALLERS,
} from "../frontend/host-modules.ts";
import { directBuiltinOperationIds } from "../shared/builtin-registry.ts";
import type { DirectBuiltinOperationId } from "../shared/builtin-registry.ts";
import { knownBuiltinCallProves } from "../shared/compiler-facts.ts";
import {
	MAX_PRECISE_NUMBER_SUM_INPUTS,
	MAX_STRING_CODE_UNITS,
	MAX_STRING_CONCAT_INPUTS,
	PROBE_READ_KINDS,
	probeReadKindIsNamed,
} from "../shared/compiler-instruction.ts";
import type {
	CompilerImmediateValue,
	CompilerInstruction,
	GuardedSemanticEpochFamily,
	NamedProbeReadKind,
} from "../shared/compiler-instruction.ts";
import { verificationEnabled } from "../shared/debug-env.ts";
import type { KnownBuiltinError } from "../shared/known-builtin-errors.ts";
import type { KnownArgumentMode } from "../shared/known-operations.ts";
import {
	copyLiteralTemplateData,
	compactLiteralTemplateSegments,
	remapLiteralTemplateConstants,
	validateStaticQueryTemplate,
} from "../shared/literal-template-data.ts";
import { wellKnownSymbolDescription } from "../shared/primordial-catalog.ts";
import { staticDataQueryKinds } from "../shared/static-data-query.ts";
import type { StaticDataQueryKind } from "../shared/static-data-query.ts";
import { isStringCollationPlan } from "../shared/string-collation-plan.ts";
import { compactRuntimeCaptureStorage } from "./compact-capture-storage.ts";
import type { CoreTargetFamilySchedule } from "./core-target-family-job.ts";
import { serialCoreTargetFamilySchedule } from "./core-target-family-job.ts";
import { targetInstructionUsesPropertyCache } from "./core-target-ir.ts";
import { executionFunctionIndex } from "./execution-ir.ts";
import type { ExecutionFunction, ExecutionProgram } from "./execution-ir.ts";
import { executionSafepointRoots } from "./execution-liveness.ts";
import {
	encodeRuntimeBodyColumns,
	relocateRuntimeBodyColumns,
} from "./runtime-body-columns.ts";
import type { RuntimeBodyColumns } from "./runtime-body-columns.ts";
import { verifyExecutionProgram } from "./verify-execution.ts";

/** Portable VM image contract and lowering. No native ABI or region plan belongs here. */

type CompilerBinaryOperator = Extract<
	CompilerInstruction,
	{ type: "binary" }
>["operator"];
type CompilerUnaryOperator = Extract<CompilerInstruction, { type: "unary" }>["operator"];
type CompilerIntrinsic = Extract<
	CompilerInstruction,
	{ type: "loadIntrinsic" }
>["intrinsic"];
type CompilerTypeofResult = Extract<
	CompilerInstruction,
	{ type: "typeofCompare" }
>["expected"];

const VM_VALUE_UNDEFINED = -1;
const VM_VALUE_NULL = -2;
const VM_VALUE_FALSE = -3;
const VM_VALUE_TRUE = -4;
const VM_VALUE_STRING_BASE = -5;
const VM_VALUE_MAX_PAYLOAD = 0x0fff_ffff;
const VM_VALUE_STRING_MIN = VM_VALUE_STRING_BASE - VM_VALUE_MAX_PAYLOAD;
const VM_VALUE_I28_BASE = -0x2000_0000;
const VM_VALUE_I28_MIN = VM_VALUE_I28_BASE - VM_VALUE_MAX_PAYLOAD;

export type DecodedVmValueOperand =
	| { kind: "register"; register: number }
	| { kind: "undefined" }
	| { kind: "null" }
	| { kind: "boolean"; value: boolean }
	| { kind: "number"; value: number }
	| { kind: "string"; index: number };

export function encodeVmValueOperand(
	register: number,
	value: CompilerImmediateValue | undefined,
): number {
	if (value === undefined) return register;
	switch (value.kind) {
		case "undefined":
			return VM_VALUE_UNDEFINED;
		case "null":
			return VM_VALUE_NULL;
		case "boolean":
			return value.value ? VM_VALUE_TRUE : VM_VALUE_FALSE;
		case "string":
			return VM_VALUE_STRING_BASE - value.index;
		case "number": {
			const zigzag = value.value >= 0 ? value.value * 2 : -value.value * 2 - 1;
			return VM_VALUE_I28_BASE - zigzag;
		}
	}
}

export function decodeVmValueOperand(operand: number): DecodedVmValueOperand {
	if (operand >= 0) return { kind: "register", register: operand };
	switch (operand) {
		case VM_VALUE_UNDEFINED:
			return { kind: "undefined" };
		case VM_VALUE_NULL:
			return { kind: "null" };
		case VM_VALUE_FALSE:
			return { kind: "boolean", value: false };
		case VM_VALUE_TRUE:
			return { kind: "boolean", value: true };
	}
	if (operand <= VM_VALUE_STRING_BASE && operand >= VM_VALUE_STRING_MIN) {
		return { kind: "string", index: VM_VALUE_STRING_BASE - operand };
	}
	if (operand <= VM_VALUE_I28_BASE && operand >= VM_VALUE_I28_MIN) {
		const payload = VM_VALUE_I28_BASE - operand;
		return {
			kind: "number",
			value: payload % 2 === 0 ? payload / 2 : -(payload + 1) / 2,
		};
	}
	throw new Error(`Invalid VM value operand ${operand}`);
}

/** The string-pool index a tagged value operand names, or -1 for other operands. */
export function vmValueOperandStringIndex(operand: number): number {
	return operand <= VM_VALUE_STRING_BASE && operand >= VM_VALUE_STRING_MIN
		? VM_VALUE_STRING_BASE - operand
		: -1;
}

export function vmStringValueOperand(index: number): number {
	return VM_VALUE_STRING_BASE - index;
}

export function rebaseVmValueOperand(operand: number, stringBase: number): number {
	const decoded = decodeVmValueOperand(operand);
	return decoded.kind === "string"
		? VM_VALUE_STRING_BASE - (decoded.index + stringBase)
		: operand;
}

function validateVmValueOperand(
	definition: RuntimeImage,
	fn: BytecodeFunction,
	operand: number,
): void {
	if (!Number.isSafeInteger(operand)) throw new RangeError("invalid VM value operand");
	let decoded: DecodedVmValueOperand;
	try {
		decoded = decodeVmValueOperand(operand);
	} catch {
		throw new RangeError("invalid VM value operand");
	}
	if (
		(decoded.kind === "register" && decoded.register >= fn.registerCount) ||
		(decoded.kind === "string" && decoded.index >= definition.stringConstants.length)
	) {
		throw new RangeError("invalid VM value operand");
	}
}

type VmCallInstruction = Extract<
	BytecodeInstruction,
	{ opcode: "CALL" | "CALL_KNOWN" | "CONSTRUCT" }
>;

function isVmCallInstruction(
	instruction: BytecodeInstruction,
): instruction is VmCallInstruction {
	return (
		instruction.opcode === "CALL" ||
		instruction.opcode === "CALL_KNOWN" ||
		instruction.opcode === "CONSTRUCT"
	);
}

function vmValueOperandEntries(
	instruction: VmCallInstruction,
): ReadonlyArray<{ readonly name: string; readonly operand: number }> {
	const entries: Array<{ name: string; operand: number }> = [];
	if (instruction.opcode !== "CALL_KNOWN") {
		entries.push({ name: "callee", operand: instruction.callee });
	}
	if (instruction.opcode !== "CONSTRUCT") {
		entries.push({ name: "thisValue", operand: instruction.thisValue });
	}
	for (const [index, operand] of instruction.arguments.entries()) {
		entries.push({ name: `arguments[${index}]`, operand });
	}
	return entries;
}

function visitVmValueOperands(
	instruction: VmCallInstruction,
	visit: (operand: number) => void,
): void {
	if (instruction.opcode !== "CALL_KNOWN") visit(instruction.callee);
	if (instruction.opcode !== "CONSTRUCT") visit(instruction.thisValue);
	for (const operand of instruction.arguments) visit(operand);
}

/** Reject malformed tagged operands before they can reach portable or native output. */
export function validateVmValueOperands(definition: RuntimeImage): void {
	for (const fn of definition.functions) {
		const validate = (operand: number): void =>
			validateVmValueOperand(definition, fn, operand);
		for (const instruction of fn.instructions) {
			if (!isVmCallInstruction(instruction)) continue;
			visitVmValueOperands(instruction, validate);
			if (instruction.argumentCount !== instruction.arguments.length) {
				throw new RangeError("invalid VM value operand count");
			}
			if (
				instruction.opcode === "CALL_KNOWN" &&
				instruction.specialized !== undefined &&
				(instruction.specialized !== instruction.operation ||
					!(VM_DIRECT_BUILTIN_OPERATIONS as ReadonlyArray<string>).includes(
						instruction.specialized,
					) ||
					instruction.construct ||
					instruction.argumentMode !== undefined)
			)
				throw new RangeError("invalid known builtin specialization");
			if (instruction.opcode === "CALL" && instruction.guardedMathCall !== undefined) {
				const guardedMathCall = instruction.guardedMathCall;
				const valid =
					guardedMathCall.kind === "unary"
						? instruction.argumentCount === 1 &&
							(VM_MATH_UNARY_NUMBER_OPERATIONS as ReadonlyArray<string>).includes(
								guardedMathCall.operation,
							)
						: guardedMathCall.kind === "binary" &&
							instruction.argumentCount === 2 &&
							(VM_MATH_BINARY_NUMBER_OPERATIONS as ReadonlyArray<string>).includes(
								guardedMathCall.operation,
							);
				if (!valid) throw new RangeError("invalid guarded Math call");
			}
			if (
				instruction.opcode === "CALL" &&
				instruction.guardedBuiltinCall !== undefined &&
				(!(VM_GUARDED_BUILTIN_CALL_OPERATIONS as ReadonlyArray<string>).includes(
					instruction.guardedBuiltinCall.operation,
				) ||
					instruction.guardedMathCall !== undefined ||
					(instruction.guardedBuiltinCall.operation === "Array.prototype.push" &&
						instruction.argumentCount > 4))
			) {
				throw new RangeError("invalid guarded builtin call");
			}
		}
	}
}

/** No-fallback numeric Math operation order used by VM instructions and MALW. */
export const VM_MATH_UNARY_NUMBER_OPERATIONS = [
	"Math.abs",
	"Math.floor",
	"Math.ceil",
	"Math.trunc",
	"Math.sqrt",
	"Math.cbrt",
	"Math.sign",
	"Math.log",
	"Math.log2",
	"Math.log10",
	"Math.exp",
	"Math.sin",
	"Math.cos",
	"Math.tan",
	"Math.asin",
	"Math.acos",
	"Math.atan",
	"Math.sinh",
	"Math.cosh",
	"Math.tanh",
	"Math.asinh",
	"Math.acosh",
	"Math.atanh",
	"Math.log1p",
	"Math.expm1",
	"Math.fround",
	"Math.round",
] as const;

export const VM_MATH_BINARY_NUMBER_OPERATIONS = ["Math.min", "Math.max"] as const;

export const VM_GUARDED_BUILTIN_CALL_OPERATIONS = [
	"Map.prototype.get",
	"Map.prototype.set",
	"Map.prototype.has",
	"Map.prototype.delete",
	"Set.prototype.add",
	"Set.prototype.has",
	"Set.prototype.delete",
	"Array.prototype.push",
	"Array.prototype.at",
	"Number.prototype.toString",
	"Number.prototype.toFixed",
	"Number.prototype.toExponential",
	"Number.prototype.toPrecision",
	"Number.isNaN",
	"Number.isFinite",
	"Number.isInteger",
	"Number.isSafeInteger",
	"Boolean",
	"Boolean.prototype.valueOf",
	"Boolean.prototype.toString",
	"Array.prototype.pop",
	"Array.prototype.shift",
	"Array.prototype.unshift",
	"WeakMap.prototype.get",
	"WeakMap.prototype.has",
	"WeakMap.prototype.delete",
	"WeakSet.prototype.has",
	"WeakSet.prototype.delete",
	"WeakMap.prototype.set",
	"WeakSet.prototype.add",
] as const;

export interface VmKnownOwnSlotCandidate {
	readonly shapeFunctionIndex: number;
	readonly shapeCacheIndex: number;
	readonly slot: number;
}

export interface VmShapeCaseCandidate {
	readonly shapeFunctionIndex: number;
	readonly shapeCacheIndex: number;
}

/** Portable VM state consumed by both the interpreter and compiled code. */
export interface RuntimeImage {
	/** Absolute source entry used for Node-compatible process.argv[1]. */
	entrypointPath: string;
	/** ES module entries evaluate inside a microtask checkpoint. */
	moduleEntry?: true;
	/**
	 * Language features the build's engine policy allows, absent when it allows them
	 * all. Every runtime archive contains both, so the image carries the policy
	 * and the isolate started from it enforces it (runtime/src/vm.h MalEnginePolicy).
	 */
	enginePolicy?: RuntimeEnginePolicy;
	functionCount: number;
	functions: Array<BytecodeFunction>;
	/**
	 * Encoded bodies by function position, from conversion. The wire writer copies one
	 * only while its function keeps the converted instructions.
	 */
	bodyColumns?: ReadonlyArray<RuntimeBodyColumns | undefined>;
	stringConstants: Array<Array<number>>;
	bigintConstants: Array<bigint>;
	literalTemplateData: Array<number>;
	precompiledLiteralShapes: Array<VmPrecompiledLiteralShape>;
	globalCount: number;
	files: Array<string>;
	sourcePositions: Array<{
		line: number;
		column: number;
		inlinedFunctionIndex?: number;
		callerPosId?: number;
	}>;
	cjsModuleFunctionIndices: Array<number>;
	sourceBuiltinProviders: Array<{
		id: string;
		functionIndex: number;
		state: Array<{ name: string; slot: number }>;
		imports: Array<{ module: string; name: string; slot: number }>;
	}>;
	hostInstalls: Array<{
		installer: string;
		exports: Array<{
			name: string;
			slot: number;
			constant?: PlatformData;
			data?: PlatformData;
		}>;
	}>;
	/**
	 * Present on an image of a relocatable program. The loader aliases each import
	 * to the slot (or CommonJS module) an earlier image published under the same
	 * module path, kind, and name, then publishes this image's exports.
	 */
	moduleLinks?: {
		imports: Array<RuntimeModuleLink>;
		exports: Array<RuntimeModuleLink>;
	};
}

export interface RuntimeEnginePolicy {
	regexp: boolean;
	eval: boolean;
}

/** MalEnginePolicy bits in runtime/src/vm.h; each withholds one feature. */
export const ENGINE_POLICY_NO_REGEXP = 1;
export const ENGINE_POLICY_NO_EVAL = 2;

/** The image's MalEnginePolicy bits, as the wire header and a C image record them. */
export function enginePolicyBits(image: Pick<RuntimeImage, "enginePolicy">): number {
	const policy = image.enginePolicy;
	if (policy === undefined) return 0;
	return (
		(policy.regexp ? 0 : ENGINE_POLICY_NO_REGEXP) |
		(policy.eval ? 0 : ENGINE_POLICY_NO_EVAL)
	);
}

export interface RuntimeModuleLink {
	kind: "binding" | "namespace" | "cjs";
	module: string;
	name: string;
	/** A global slot, or a CommonJS module id. */
	slot: number;
}

/** Exact builtin calls whose dynamic property/callback seam was erased in Core. */
export const VM_DIRECT_BUILTIN_OPERATIONS = directBuiltinOperationIds;

export type VmMathUnaryNumberOperation = (typeof VM_MATH_UNARY_NUMBER_OPERATIONS)[number];
export type VmMathBinaryNumberOperation =
	(typeof VM_MATH_BINARY_NUMBER_OPERATIONS)[number];
type VmDirectBuiltinOperation = DirectBuiltinOperationId;

export type VmGuardedMathCall =
	| { kind: "unary"; operation: VmMathUnaryNumberOperation }
	| { kind: "binary"; operation: VmMathBinaryNumberOperation };

export interface VmGuardedBuiltinCall {
	readonly operation: (typeof VM_GUARDED_BUILTIN_CALL_OPERATIONS)[number];
}

export function vmGuardedCallSideTag(
	mathCall: VmGuardedMathCall | undefined,
	builtinCall: VmGuardedBuiltinCall | undefined,
): number {
	if (mathCall !== undefined && builtinCall !== undefined) {
		throw new RangeError("invalid guarded call");
	}
	if (builtinCall !== undefined) {
		const operation = (
			VM_GUARDED_BUILTIN_CALL_OPERATIONS as ReadonlyArray<string>
		).indexOf(builtinCall.operation);
		if (operation < 0) throw new RangeError("invalid guarded builtin call");
		return VM_MATH_UNARY_NUMBER_OPERATIONS.length + operation + 1;
	}
	if (mathCall === undefined) return 0;
	const operations =
		mathCall.kind === "unary"
			? (VM_MATH_UNARY_NUMBER_OPERATIONS as ReadonlyArray<string>)
			: (VM_MATH_BINARY_NUMBER_OPERATIONS as ReadonlyArray<string>);
	const operation = operations.indexOf(mathCall.operation);
	if (operation < 0) throw new RangeError("invalid guarded Math call");
	return mathCall.kind === "unary" ? operation + 1 : -(operation + 1);
}

function vmMathUnaryNumberOperation(operation: string): VmMathUnaryNumberOperation {
	if ((VM_MATH_UNARY_NUMBER_OPERATIONS as ReadonlyArray<string>).includes(operation)) {
		return operation as VmMathUnaryNumberOperation;
	}
	throw new Error(`Unknown unary numeric Math operation ${operation}`);
}

function vmMathBinaryNumberOperation(operation: string): VmMathBinaryNumberOperation {
	if ((VM_MATH_BINARY_NUMBER_OPERATIONS as ReadonlyArray<string>).includes(operation)) {
		return operation as VmMathBinaryNumberOperation;
	}
	throw new Error(`Unknown binary numeric Math operation ${operation}`);
}

export interface VmPrecompiledLiteralShape {
	readonly functionIndex: number;
	readonly shapeCacheIndex: number;
	readonly keyStringIndices: ReadonlyArray<number>;
}

/**
 * Keep inline with the C struct
 */
export interface BytecodeExceptionHandler {
	startIp: number;
	endIp: number;
	handlerIp: number;
}

/** Resolve the innermost active handler for every VM instruction. */
export function vmExceptionHandlerTargets(
	instructionCount: number,
	handlers: ReadonlyArray<BytecodeExceptionHandler>,
): Array<number | undefined> {
	const ordered = [...handlers].sort(
		(left, right) => left.startIp - right.startIp || right.endIp - left.endIp,
	);
	const active: Array<BytecodeExceptionHandler> = [];
	const targets = new Array<number | undefined>(instructionCount);
	let next = 0;
	for (let ip = 0; ip < instructionCount; ip++) {
		while (active.length > 0 && active[active.length - 1]!.endIp <= ip) active.pop();
		while (next < ordered.length && ordered[next]!.startIp <= ip) {
			const handler = ordered[next++]!;
			const parent = active[active.length - 1];
			if (parent !== undefined && handler.endIp > parent.endIp) {
				throw new Error("Crossing exception-handler ranges");
			}
			active.push(handler);
		}
		targets[ip] = active[active.length - 1]?.handlerIp;
	}
	return targets;
}

export const ARGUMENT_SNAPSHOT_SOURCE_COUNT = -1;
export const ARGUMENT_SNAPSHOT_SOURCE_SCRATCH = -2;

/** One operation in the cycle-safe parallel move performed at frame entry. */
export interface VmArgumentSnapshotMove {
	/** A negative value saves the source to scratch; `~destination` is restored later. */
	destination: number;
	/** Argument index, or one of the ARGUMENT_SNAPSHOT_SOURCE_* sentinels. */
	source: number;
}

export interface VmSafepointRootMap {
	instructionIp: number;
	rootRegisters: Array<number>;
	/** Write-only roots reset before the operation can collect. */
	clearRegisters?: Array<number>;
}

const trustedVmSafepointRootMaps = new WeakMap<BytecodeFunction, string>();

// Root maps follow the instruction stream and frame layout, so names, positions and
// profile sites may change without revoking them.
function vmSafepointRootMapTrustFingerprint(fn: BytecodeFunction): string {
	return JSON.stringify([
		fn.instructions,
		fn.handlers,
		fn.gcSafepoints,
		fn.registerCount,
		fn.parameterCount,
		fn.needsArguments,
		fn.mappedArguments,
		fn.mappedArgumentSlots,
		fn.argumentSnapshotCount,
		fn.argumentSnapshotPlan,
		fn.isGenerator,
		fn.isAsync,
	]);
}

// A copy that keeps the source's instruction stream inherits its trust record; the
// consumer's check still compares contents, so a stale source cannot pass through.
function inheritVmSafepointRootMapTrust(
	source: BytecodeFunction,
	copy: BytecodeFunction,
): void {
	const fingerprint = trustedVmSafepointRootMaps.get(source);
	if (fingerprint !== undefined) trustedVmSafepointRootMaps.set(copy, fingerprint);
}

/** Trust never survives serialization or structural cloning. */
export function vmSafepointRootMapsAreTrusted(fn: BytecodeFunction): boolean {
	const trustedFingerprint = trustedVmSafepointRootMaps.get(fn);
	if (trustedFingerprint === undefined) return false;
	try {
		return trustedFingerprint === vmSafepointRootMapTrustFingerprint(fn);
	} catch {
		return false;
	}
}

export interface ClosureCaptureValue {
	readonly ownerFunctionIndex: number;
	readonly capturedIndex: number;
}

/** Keep inline with the C struct. */
export function vmInstructionUsesPropertyCache(
	instruction: BytecodeInstruction,
): instruction is Extract<BytecodeInstruction, { icIndex: number }> {
	return "icIndex" in instruction;
}

export interface BytecodeFunction {
	nameStringIndex: number;
	isGenerator: boolean;
	isAsync: boolean;
	parameterCount: number;
	mappedArguments: boolean;
	mappedArgumentSlots: Array<number>;
	length: number;
	registerCount: number;
	/** Exact live traced registers at portable GC-capable instructions. */
	gcSafepoints?: Array<VmSafepointRootMap>;
	capturedCount: number;
	/** External lexical owners; undefined retains the dynamic environment chain. */
	closureCaptureOwners?: Array<number>;
	/** Immutable values initialized before every creation of this closure. */
	closureCaptureValues?: Array<ClosureCaptureValue>;
	strict: boolean;

	/**
	 * Whether the function may retain passed arguments after frame entry. Entry
	 * snapshots do not require the retained slice.
	 */
	needsArguments: boolean;

	/** Number of leading raw-argument snapshot instructions run at frame entry. */
	argumentSnapshotCount: number;

	/** Precomputed parallel-move schedule for the entry snapshot prefix. */
	argumentSnapshotPlan: Array<VmArgumentSnapshotMove>;

	/**
	 * A derived class constructor: `this` starts uninitialized (TDZ) and is bound
	 * only by super(), so the construct site allocates no eager `this` and reads
	 * of `this` before super() throw ReferenceError.
	 */
	isDerivedConstructor: boolean;

	/**
	 * A class constructor (base or derived): its `prototype` property is
	 * non-writable (MakeConstructor with writablePrototype = false), unlike a
	 * normal function's writable prototype.
	 */
	isClassConstructor: boolean;

	/** Hidden slot capacity reserved before a base constructor begins. */
	constructorSlotReserve: number;

	/**
	 * Whether this function owns a `prototype` property. False for methods,
	 * getters, setters and arrows (not constructors); true for normal functions,
	 * class constructors and generators. (Async non-generators are excluded at
	 * runtime by kind.)
	 */
	hasPrototype: boolean;
	propertyIcCount: number;

	/** Number of VM-local entries in this function's literal-shape cache. */
	literalShapeCount: number;

	instructions: Array<BytecodeInstruction>;
	handlers: Array<BytecodeExceptionHandler>;

	/**
	 * Debug-info: index into RuntimeImage.files for this function's source file.
	 */
	fileIndex: number;

	/**
	 * Debug-info: parallel to `instructions` — positions[i] is the source-position
	 * id (index into RuntimeImage.sourcePositions) of instruction i, or -1 when
	 * unknown (e.g. prologue code before the first statement marker). Built from
	 * the stripped `sourcePos` markers. The VM resolves a frame's position by its
	 * instruction pointer; the native backend emits coalesced `pos` writes from it.
	 */
	positions: Array<number>;
	/** Dense profile site for each instruction, or -1 when no source is known. */
	profileSiteIds?: Array<number>;
}

/** Closure metadata does not change instruction liveness or safepoint roots. */
export function withClosureCaptureOwners(
	fn: BytecodeFunction,
	closureCaptureOwners: Array<number> | undefined,
): BytecodeFunction {
	const result = { ...fn, closureCaptureOwners };
	inheritVmSafepointRootMapTrust(fn, result);
	return result;
}

/** Capture descriptors preserve the instruction and safepoint contracts. */
export function withClosureCaptureValues(
	fn: BytecodeFunction,
	closureCaptureValues: Array<ClosureCaptureValue> | undefined,
): BytecodeFunction {
	const result = { ...fn, closureCaptureValues };
	inheritVmSafepointRootMapTrust(fn, result);
	return result;
}

/** CALL_REST_ARGUMENTS's MAL_REST_FORWARD_* flags. */
export function restForwardFlags(instruction: {
	readonly apply: boolean;
	readonly opcode?: string;
	readonly mappedCallee?: number;
	readonly argumentsObject: boolean;
	readonly sourceArguments?: ReadonlyArray<number>;
}): number {
	return (
		(instruction.apply ? 1 : 0) |
		(instruction.argumentsObject ? 2 : 0) |
		(instruction.sourceArguments === undefined ? 0 : 4) |
		(instruction.opcode === "CONSTRUCT_REST_ARGUMENTS" ? 8 : 0) |
		(instruction.mappedCallee === undefined ? 0 : 16)
	);
}

/** -1 never retains; INT32_MAX retains every incoming argument; otherwise the largest static index. */
export function computeArgumentRetentionLimit(
	fn: Pick<BytecodeFunction, "argumentSnapshotCount" | "instructions">,
): number {
	let maximum = -1;
	for (let ip = fn.argumentSnapshotCount; ip < fn.instructions.length; ip++) {
		const instruction = fn.instructions[ip]!;
		switch (instruction.opcode) {
			case "CALL_REST_ARGUMENTS":
			case "CONSTRUCT_REST_ARGUMENTS":
				if (instruction.sourceArguments === undefined) return 0x7fffffff;
				break;
			case "CREATE_ARGUMENTS_OBJECT":
			case "CREATE_REST_ARGUMENTS":
			case "CONSTRUCT_SUPER_FORWARD":
			case "LOAD_ARGUMENT":
			case "LOAD_DYNAMIC_ARGUMENT":
				return 0x7fffffff;
			case "LOAD_STATIC_ARGUMENT":
				maximum = Math.max(maximum, instruction.index);
		}
	}
	return maximum;
}

/**
 * Schedule the snapshot prefix as a parallel move. Snapshot destinations are a
 * dense, distinct range after the pinned parameters, which lets frame setup
 * preserve them without a per-call initialized-register bitmap.
 */
export function buildArgumentSnapshotPlan(
	fn: Pick<
		BytecodeFunction,
		"argumentSnapshotCount" | "instructions" | "parameterCount" | "registerCount"
	>,
): Array<VmArgumentSnapshotMove> {
	const snapshots: Array<{ destination: number; source: number | null }> = [];
	if (
		!Number.isInteger(fn.argumentSnapshotCount) ||
		fn.argumentSnapshotCount < 0 ||
		fn.argumentSnapshotCount > fn.instructions.length
	) {
		throw new RangeError("invalid argument snapshot count");
	}
	if (fn.parameterCount + fn.argumentSnapshotCount > fn.registerCount) {
		throw new RangeError("argument snapshot destinations exceed register count");
	}
	for (let i = 0; i < fn.argumentSnapshotCount; i++) {
		const instruction = fn.instructions[i];
		if (
			instruction?.opcode !== "LOAD_ARGUMENT_COUNT" &&
			instruction?.opcode !== "LOAD_ARGUMENT"
		) {
			throw new RangeError("argument snapshot prefix mismatch");
		}
		const destination = instruction.dst;
		if (destination !== fn.parameterCount + i) {
			throw new RangeError(
				"argument snapshot destinations must be dense after parameters",
			);
		}
		if (
			instruction.opcode === "LOAD_ARGUMENT" &&
			(!Number.isInteger(instruction.index) || instruction.index > 0x7fffffff)
		) {
			throw new RangeError("invalid argument snapshot source index");
		}
		if (instruction.opcode === "LOAD_ARGUMENT" && instruction.index < 0) {
			throw new RangeError("negative argument index");
		}
		snapshots.push({
			destination,
			source: instruction.opcode === "LOAD_ARGUMENT" ? instruction.index : null,
		});
	}
	const next = fn.instructions[fn.argumentSnapshotCount];
	if (next?.opcode === "LOAD_ARGUMENT_COUNT" || next?.opcode === "LOAD_ARGUMENT") {
		throw new RangeError("argument snapshot prefix mismatch");
	}

	const remaining = [...snapshots];
	const plan: Array<VmArgumentSnapshotMove> = [];
	const emitDirect = (move: (typeof remaining)[number]): void => {
		plan.push({
			destination: move.destination,
			source: move.source ?? ARGUMENT_SNAPSHOT_SOURCE_COUNT,
		});
	};
	const readyIndex = (): number => {
		const sources = new Set(
			remaining.flatMap((move) => (move.source === null ? [] : [move.source])),
		);
		return remaining.findIndex((move) => !sources.has(move.destination));
	};

	while (remaining.length > 0) {
		// A present self-move is already in place; when missing, runtime writes
		// undefined. It never destroys a source and cannot participate in a cycle.
		const selfIndex = remaining.findIndex(
			(move) => move.source !== null && move.source === move.destination,
		);
		if (selfIndex >= 0) {
			emitDirect(remaining.splice(selfIndex, 1)[0]!);
			continue;
		}

		const ready = readyIndex();
		if (ready >= 0) {
			emitDirect(remaining.splice(ready, 1)[0]!);
			continue;
		}

		// Every remaining destination is still a source, so break one cycle. The
		// destination becomes safe after following ready moves around that cycle.
		const cycle = remaining.find((move) => move.source !== null);
		if (!cycle || cycle.source === null) {
			throw new Error("unable to schedule argument snapshots");
		}
		plan.push({ destination: ~cycle.destination, source: cycle.source });
		remaining.splice(remaining.indexOf(cycle), 1);
		while (remaining.some((move) => move.source === cycle.destination)) {
			const nextReady = readyIndex();
			if (nextReady < 0) {
				throw new Error("unable to resolve argument snapshot cycle");
			}
			emitDirect(remaining.splice(nextReady, 1)[0]!);
		}
		plan.push({
			destination: cycle.destination,
			source: ARGUMENT_SNAPSHOT_SOURCE_SCRATCH,
		});
	}

	return plan;
}

/**
 * Keep inline with the C struct
 */
export type BytecodeInstruction =
	| { opcode: "UNREACHABLE_METHOD" }
	| {
			opcode: "MOVE";
			dst: number;
			src: number;
	  }
	| {
			opcode: "BASE_CONSTRUCT_RESULT";
			dst: number;
			receiver: number;
			value: number;
	  }
	| {
			opcode: "RETURN";
			value: number;
	  }
	| {
			opcode: "JUMP_IF";
			cond: number;
			targetIp: number;
	  }
	| {
			opcode: "JUMP";
			targetIp: number;
	  }
	| {
			opcode: "CREATE_NUMBER";
			dst: number;
			value: number;
	  }
	| {
			opcode: "CREATE_F64";
			dst: number;
			value: number;
	  }
	| {
			opcode: "CREATE_BOOLEAN";
			dst: number;
			value: boolean;
	  }
	| {
			opcode: "CREATE_STRING";
			dst: number;
			stringIndex: number;
	  }
	| {
			opcode: "CREATE_BIGINT";
			dst: number;
			bigintIndex: number;
	  }
	| {
			opcode: "CREATE_OBJECT";
			dst: number;
			reserveSource: number;
			slotReserve: number;
	  }
	| {
			opcode: "CREATE_BASE_CONSTRUCT_RECEIVER";
			dst: number;
			newTarget: number;
			constructorSlotReserve: number;
	  }
	| {
			opcode: "CREATE_OBJECT_SHAPED";
			dst: number;
			count: number;
			// Nonnegative string constants and complemented well-known primordial node indices.
			keyIndices: Array<number>;
			valueRegisters: Array<number>;
			shapeCacheIndex: number;
	  }
	| {
			opcode: "CREATE_ARRAY";
			dst: number;
			length: number;
	  }
	| {
			opcode: "CREATE_ARRAY_FROM_ITERABLE";
			dst: number;
			src: number;
			/** Elements the literal appends after the spread, reserved as capacity. */
			reserve: number;
			/** Elements before the spread, already evaluated in source order. */
			prefixElements: Array<number>;
	  }
	| {
			opcode: "INSTANTIATE_LITERAL_TEMPLATE";
			cacheSlot?: number;
			dst: number;
			templateOffset: number;
	  }
	| {
			opcode: "GET_OWN_DESCRIPTOR_VALUE";
			dst: number;
			object: number;
			key: number;
			optional: boolean;
	  }
	| {
			opcode: "QUERY_STATIC_DATA";
			dst: number;
			needle: number;
			fromIndex: number;
			templateOffset: number;
			queryKind: StaticDataQueryKind;
	  }
	| {
			opcode: "CREATE_MODULE_NAMESPACE";
			cacheSlot: number;
			dst: number;
			nameIndices: Array<number>;
			slots: Array<number>;
	  }
	| {
			opcode: "CREATE_TEMPLATE_OBJECT";
			dst: number;
			cacheSlot: number;
			cookedIndices: Array<number>;
			rawIndices: Array<number>;
	  }
	| {
			opcode: "CREATE_UNDEFINED";
			dst: number;
	  }
	| {
			opcode: "CREATE_EMPTY";
			dst: number;
	  }
	| {
			opcode: "CREATE_NULL";
			dst: number;
	  }
	| {
			opcode: "CREATE_FUNCTION";
			dst: number;
			functionIndex: number;
	  }
	| {
			opcode: "CREATE_ARGUMENTS_OBJECT";
			dst: number;
	  }
	| {
			opcode: "LOAD_ARGUMENT_COUNT";
			dst: number;
	  }
	| {
			opcode: "LOAD_ARGUMENT";
			dst: number;
			index: number;
	  }
	| {
			opcode: "LOAD_DYNAMIC_ARGUMENT";
			dst: number;
			key: number;
	  }
	| {
			opcode: "LOAD_STATIC_ARGUMENT";
			dst: number;
			direct: number;
			fallback: number;
			index: number;
	  }
	| {
			opcode: "LOAD_THIS";
			dst: number;
	  }
	| {
			opcode: "LOAD_NEW_TARGET";
			dst: number;
	  }
	| {
			opcode: "LOAD_CALLEE";
			dst: number;
	  }
	| {
			opcode: "CALL";
			dst: number;
			callee: number;
			thisValue: number;
			exactFunctionIndex?: number;
			guardedFunctionIndices?: Array<number>;
			/** Advisory exact-callback probe; failure preserves the ordinary CALL. */
			guardedMathCall?: VmGuardedMathCall;
			/** Advisory builtin probe; failure preserves the ordinary CALL. */
			guardedBuiltinCall?: VmGuardedBuiltinCall;
			argumentCount: number;
			arguments: Array<number>;
	  }
	| {
			opcode: "MATH_UNARY_NUMBER";
			dst: number;
			src: number;
			operation: VmMathUnaryNumberOperation;
	  }
	| {
			opcode: "MATH_BINARY_NUMBER";
			dst: number;
			left: number;
			right: number;
			operation: VmMathBinaryNumberOperation;
	  }
	| {
			opcode: "PREPARED_STRING_COMPARE";
			dst: number;
			left: number;
			right: number;
			stringIndex: number;
			options: number;
	  }
	| {
			opcode: "BUILTIN_ERROR";
			dst: number;
			error: KnownBuiltinError;
	  }
	| {
			opcode: "PRECISE_NUMBER_SUM";
			dst: number;
			arguments: Array<number>;
	  }
	| {
			opcode: "STRING_CONCAT_LENGTH";
			dst: number;
			prefixLength: number;
			part: number;
			followingQuasiLength: number;
	  }
	| {
			opcode: "CONCAT_STRINGS";
			dst: number;
			arguments: Array<number>;
	  }
	| {
			opcode: "CALL_KNOWN";
			dst: number;
			thisValue: number;
			argumentCount: number;
			arguments: Array<number>;
			operation: string;
			construct?: true;
			argumentMode?: KnownArgumentMode;
			specialized?: VmDirectBuiltinOperation;
	  }
	| {
			opcode: "CONSTRUCT";
			dst: number;
			callee: number;
			exactFunctionIndex?: number;
			argumentCount: number;
			arguments: Array<number>;
	  }
	| {
			opcode: "THROW";
			value: number;
	  }
	| {
			opcode: "CATCH";
			dst: number;
	  }
	| {
			/** Legacy wire opcode; new lowering stores only the handler table. */
			opcode: "TRY_BEGIN";
			handlerIp: number;
	  }
	| {
			/** Legacy wire opcode; new lowering stores only the handler table. */
			opcode: "TRY_END";
	  }
	| {
			opcode: "GENERATOR_START";
	  }
	| {
			opcode: "ASYNC_START";
	  }
	| {
			opcode: "YIELD";
			yieldedSrc: number;
			valueDst: number;
			modeDst: number;
			delegatedResult: boolean;
			awaitOperand: boolean;
	  }
	| {
			opcode: "TERMINAL_YIELD";
			yieldedSrc: number;
	  }
	| {
			opcode: "AWAIT";
			awaitedSrc: number;
			valueDst: number;
			modeDst: number;
	  }
	| {
			opcode: "LOAD_PRIMORDIAL";
			dst: number;
			nodeIndex: number;
	  }
	| {
			opcode: "LOAD_INTRINSIC";
			dst: number;
			intrinsic: CompilerIntrinsic;
	  }
	| {
			opcode: "LOAD_CAPTURED";
			dst: number;
			ownerFunctionIndex: number;
			index: number;
	  }
	| {
			opcode: "GUARD_BASE_CONSTRUCTOR_LAYOUT";
			dst: number;
			callee: number;
			functionIndex: number;
			keyStringIndices: Array<number>;
			methodStringIndex: number;
			methodFunctionIndex: number;
			icIndex: number;
	  }
	| {
			opcode: "GUARD_FUNCTION_INDEX";
			dst: number;
			callee: number;
			functionIndex: number;
	  }
	| {
			opcode: "GUARD_CLOSURE_ENVIRONMENT";
			dst: number;
			callee: number;
			functionIndex: number;
			ownerFunctionIndex: number;
	  }
	| {
			opcode: "GUARD_BOUND_FUNCTION";
			dst: number;
			callee: number;
			boundArgumentCount: number;
	  }
	| { opcode: "LOAD_BOUND_FUNCTION_SLOT"; dst: number; callee: number; slot: number }
	| {
			opcode: "LOAD_GLOBAL_INDEX";
			dst: number;
			index: number;
	  }
	| {
			opcode: "LOAD_GLOBAL";
			dst: number;
			index: number;
	  }
	| {
			opcode: "STORE_CAPTURED";
			src: number;
			ownerFunctionIndex: number;
			index: number;
	  }
	| {
			opcode: "ENV_PUSH" | "ENV_COPY";
			scopeId: number;
			slotCount: number;
	  }
	| {
			opcode: "ENV_POP";
	  }
	| {
			opcode: "ENV_SAVE";
			dst: number;
	  }
	| {
			opcode: "ENV_RESTORE";
			src: number;
	  }
	| {
			opcode: "STORE_GLOBAL";
			src: number;
			index: number;
	  }
	| {
			opcode: "LOAD_PROPERTY";
			dst: number;
			object: number;
			key: number;
			icIndex: number;
	  }
	| {
			opcode: "LOAD_PROPERTY_STATIC";
			dst: number;
			object: number;
			stringIndex: number;
			icIndex: number;
	  }
	| {
			opcode: "LOAD_PROPERTY_STATIC_ARRAY_LENGTH";
			dst: number;
			object: number;
			stringIndex: number;
			icIndex: number;
	  }
	| {
			opcode: "LOAD_PROPERTY_STATIC_KNOWN_OWN_SLOT";
			dst: number;
			object: number;
			stringIndex: number;
			icIndex: number;
			/** Ordered exact shaped-literal guards tried before the generic fallback. */
			candidates: ReadonlyArray<VmKnownOwnSlotCandidate>;
	  }
	| {
			opcode: "SELECT_SHAPE_CASE";
			dst: number;
			object: number;
			/** Exact portable shaped-literal rows, in the order used by load slot tables. */
			candidates: ReadonlyArray<VmShapeCaseCandidate>;
	  }
	| {
			opcode: "LOAD_PROPERTY_STATIC_SHAPE_CASE";
			dst: number;
			object: number;
			shapeCase: number;
			stringIndex: number;
			icIndex: number;
			/** Own data slot for each candidate in the defining selector. */
			slots: ReadonlyArray<number>;
	  }
	| {
			opcode: "LOAD_SUPER_PROPERTY";
			icIndex: number;
			dst: number;
			object: number;
			key: number;
			receiver: number;
	  }
	| {
			opcode: "STORE_PROPERTY";
			object: number;
			key: number;
			value: number;
			icIndex: number;
	  }
	| {
			opcode: "STORE_PROPERTY_STATIC";
			object: number;
			value: number;
			stringIndex: number;
			icIndex: number;
	  }
	| {
			opcode: "STORE_PROPERTY_STATIC_KNOWN_OWN_SLOT";
			object: number;
			value: number;
			stringIndex: number;
			icIndex: number;
			/** Ordered exact shaped-literal guards tried before the generic fallback. */
			candidates: ReadonlyArray<VmKnownOwnSlotCandidate>;
	  }
	| {
			opcode: "TO_PROPERTY_KEY";
			dst: number;
			object: number;
			key: number;
	  }
	| {
			opcode: "STORE_SUPER_PROPERTY";
			object: number;
			key: number;
			value: number;
			receiver: number;
	  }
	| {
			opcode: "LOAD_PROTOTYPE";
			dst: number;
			object: number;
	  }
	| {
			opcode: "GET_ITERATOR";
			iteratorDst: number;
			nextDst: number;
			source: number;
	  }
	| {
			opcode: "GET_ASYNC_ITERATOR";
			iteratorDst: number;
			nextDst: number;
			source: number;
	  }
	| {
			opcode: "ITERATOR_NEXT";
			resultDst: number;
			iterator: number;
			next: number;
	  }
	| {
			opcode: "ITERATOR_STEP";
			valueDst: number;
			doneDst: number;
			iterator: number;
			next: number;
	  }
	| {
			opcode: "ITERATOR_CLOSE";
			iterator: number;
			normal: boolean;
	  }
	| {
			opcode: "FOR_IN_KEYS";
			dst: number;
			source: number;
	  }
	| {
			opcode: "FOR_IN_HAS";
			dst: number;
			object: number;
			key: number;
			keys: number;
	  }
	| {
			opcode: "CALL_SPREAD";
			dst: number;
			callee: number;
			thisValue: number;
			argumentsArray: number;
	  }
	| {
			opcode: "CALL_REST_ARGUMENTS";
			dst: number;
			callee: number;
			thisValue: number;
			receiver: number;
			startIndex: number;
			apply: boolean;
			argumentsObject: boolean;
			mappedCallee?: number;
			state: number;
			prefixArguments: Array<number>;
			/** An inlined activation's snapshots; absent means the current activation. */
			sourceArguments?: Array<number>;
	  }
	| {
			opcode: "CONSTRUCT_REST_ARGUMENTS";
			dst: number;
			callee: number;
			thisValue: number;
			receiver: number;
			startIndex: number;
			apply: boolean;
			argumentsObject: boolean;
			mappedCallee?: number;
			state: number;
			prefixArguments: Array<number>;
			/** An inlined activation's snapshots; absent means the current activation. */
			sourceArguments?: Array<number>;
	  }
	| {
			opcode: "CALL_SPREAD_ITERABLE";
			dst: number;
			callee: number;
			thisValue: number;
			iterable: number;
			prefixArguments: Array<number>;
	  }
	| {
			opcode: "CONSTRUCT_SPREAD_ITERABLE";
			dst: number;
			callee: number;
			iterable: number;
			prefixArguments: Array<number>;
	  }
	| {
			opcode: "CONSTRUCT_SPREAD";
			dst: number;
			callee: number;
			argumentsArray: number;
	  }
	| {
			opcode: "CONSTRUCT_SUPER";
			dst: number;
			parent: number;
			arguments: Array<number>;
	  }
	| {
			opcode: "CONSTRUCT_SUPER_FORWARD";
			dst: number;
			parent: number;
	  }
	| {
			opcode: "CONSTRUCT_SUPER_SPREAD";
			dst: number;
			parent: number;
			argumentsArray: number;
	  }
	| {
			opcode: "CONSTRUCT_SUPER_EXPLICIT";
			dst: number;
			parent: number;
			argumentsArray: number;
			newTarget: number;
			state: number;
			stateKey: number;
	  }
	| {
			opcode: "SET_THIS";
			value: number;
	  }
	| {
			opcode: "MERGE_DATA_PROPERTIES";
			target: number;
			src: number;
	  }
	| {
			opcode: "DELETE_PROPERTY";
			dst: number;
			object: number;
			key: number;
	  }
	| {
			opcode: "DEFINE_ACCESSOR";
			object: number;
			key: number;
			accessor: number;
			isSetter: boolean;
			enumerable: boolean;
	  }
	| {
			opcode: "DEFINE_PROPERTY";
			object: number;
			key: number;
			value: number;
			enumerable: boolean;
			writable: boolean;
			configurable: boolean;
	  }
	| {
			opcode: "SET_FUNCTION_NAME";
			func: number;
			key: number;
			// 0 = no prefix, 1 = "get ", 2 = "set ".
			prefix: number;
	  }
	| {
			opcode: "CREATE_PRIVATE_NAME";
			dst: number;
	  }
	| {
			opcode: "CREATE_PRIVATE_NAMES";
			ownerFunctionIndex: number;
			capturedIndices: Array<number>;
	  }
	| {
			opcode: "DEFINE_PRIVATE";
			object: number;
			key: number;
			value: number;
	  }
	| {
			opcode: "INIT_PRIVATE_FIELDS";
			object: number;
			keyRegisters: Array<number>;
	  }
	| {
			opcode: "LOAD_PRIVATE";
			dst: number;
			object: number;
			key: number;
			/** The field's value from an earlier read, or empty; the interpreter ignores it. */
			cached?: number;
	  }
	| {
			opcode: "STORE_PRIVATE";
			object: number;
			key: number;
			value: number;
	  }
	| {
			opcode: "CHECKED_INT32_ADD";
			dst: number;
			success: number;
			left: number;
			right: number;
	  }
	| { opcode: "READ_SERVICE_EPOCH"; dst: number }
	| { opcode: "GUARD_SERVICE_EPOCH"; dst: number; epoch: number }
	| { opcode: "GUARD_SEMANTIC_EPOCH"; dst: number; family: GuardedSemanticEpochFamily }
	| ({
			opcode: "PROBE_READ";
			dst: number;
			success: number;
			object: number;
			key: number;
	  } & (
			| { readKind: NamedProbeReadKind; stringIndex: number; icIndex: number }
			| { readKind: "private" | "indexed" | "has-instance"; stringIndex?: undefined }
	  ))
	| {
			opcode: "HAS_PRIVATE";
			dst: number;
			object: number;
			key: number;
	  }
	| {
			opcode: "SET_PROTOTYPE";
			object: number;
			prototype: number;
			literal: boolean;
	  }
	| {
			opcode: "LOAD_UNDECLARED";
			dst: number;
			nameStringIndex: number;
	  }
	| {
			opcode: "LOAD_GLOBAL_PROPERTY";
			dst: number;
			nameStringIndex: number;
	  }
	| {
			opcode: "STORE_GLOBAL_PROPERTY";
			src: number;
			nameStringIndex: number;
			declaration: boolean;
			declarationConfigurable: boolean;
	  }
	| {
			opcode: "DECLARE_GLOBAL_LEXICAL";
			nameStringIndex: number;
			index: number;
			immutable: boolean;
			checkOnly: boolean;
	  }
	| {
			opcode: "GLOBAL_BINDING_QUERY";
			dst: number;
			nameStringIndex: number;
			query: "typeof" | "has" | "delete";
	  }
	| {
			opcode: "INIT_GLOBAL_VARS";
			nameStringIndices: Array<number>;
			declarationConfigurable: boolean;
	  }
	| {
			opcode: "THROW_IF_TDZ";
			src: number;
			nameStringIndex: number;
	  }
	| {
			opcode: "WITH_ENTER";
			object: number;
			functionIndex: number;
			scopeIndex: number;
			recordKind: 0 | 2;
	  }
	| {
			opcode: "WITH_CAPTURE_OBJECT";
			dst: number;
			functionIndex: number;
			scopeIndex: number;
			recordKind: 0 | 2;
	  }
	| {
			opcode: "WITH_EXIT";
	  }
	| {
			opcode: "WITH_GET";
			dst: number;
			nameStringIndex: number;
			strict: boolean;
	  }
	| {
			opcode: "WITH_RESOLVE_BASE";
			dst: number;
			kindDst: number;
			nameStringIndex: number;
	  }
	| {
			opcode: "WITH_SET";
			found: number;
			value: number;
			nameStringIndex: number;
			strict: boolean;
	  }
	| {
			opcode: "IS_EMPTY";
			dst: number;
			src: number;
	  }
	| {
			opcode: "REQUIRE_COERCIBLE";
			src: number;
	  }
	| {
			opcode: "CHECK_SUPER_CLASS";
			parent: number;
	  }
	| {
			opcode: "CREATE_REST_ARGUMENTS";
			dst: number;
			startIndex: number;
	  }
	| {
			opcode: "ARRAY_REST";
			dst: number;
			src: number;
			startIndex: number;
	  }
	| {
			opcode: "COPY_DATA_PROPERTIES";
			copyMode: number;
			slotReserve: number;
			dst: number;
			src: number;
			excludedCount: number;
			excluded: Array<number>;
	  }
	| {
			opcode: "BINARY";
			dst: number;
			left: number;
			right: number;
			operator: CompilerBinaryOperator;
	  }
	| {
			opcode: "UNARY";
			dst: number;
			src: number;
			operator: CompilerUnaryOperator;
	  }
	| {
			opcode: "TYPEOF_COMPARE";
			dst: number;
			src: number;
			expected: CompilerTypeofResult;
			negated: boolean;
	  };

/** Every physical register defined by an instruction, including multi-result ops. */
export function vmInstructionWriteRegisters(
	instruction: BytecodeInstruction,
): ReadonlyArray<number> {
	switch (instruction.opcode) {
		case "YIELD":
		case "AWAIT":
			return [instruction.valueDst, instruction.modeDst];
		case "GET_ITERATOR":
		case "GET_ASYNC_ITERATOR":
			return [instruction.iteratorDst, instruction.nextDst];
		case "ITERATOR_NEXT":
			return [instruction.resultDst];
		case "ITERATOR_STEP":
			return [instruction.valueDst, instruction.doneDst];
		case "LOAD_STATIC_ARGUMENT":
			return [instruction.dst, instruction.fallback];
		case "CHECKED_INT32_ADD":
		case "PROBE_READ":
			return [instruction.dst, instruction.success];
		case "WITH_SET":
			return [instruction.found];
		case "WITH_RESOLVE_BASE":
			return [instruction.dst, instruction.kindDst];
		case "CALL_REST_ARGUMENTS":
		case "CONSTRUCT_REST_ARGUMENTS":
			return [instruction.dst, instruction.state];
		default: {
			const dst = (instruction as { readonly dst?: number }).dst;
			return dst === undefined ? [] : [dst];
		}
	}
}

const VM_REGISTER_USE_FIELDS = [
	"mappedCallee",
	"reserveSource",
	"state",
	"stateKey",
	"epoch",
	"prefixLength",
	"part",
	"src",
	"value",
	"cond",
	"callee",
	"thisValue",
	"object",
	"key",
	"left",
	"right",
	"receiver",
	"source",
	"target",
	"direct",
	"fallback",
	"iterator",
	"next",
	"accessor",
	"func",
	"parent",
	"newTarget",
	"found",
	"needle",
	"fromIndex",
	"prototype",
	"awaitedSrc",
	"yieldedSrc",
	"iterable",
	"argumentsArray",
	"shapeCase",
	"cached",
] as const;

const VM_REGISTER_USE_ARRAY_FIELDS = [
	"prefixArguments",
	"prefixElements",
	"sourceArguments",
	"arguments",
	"valueRegisters",
	"keyRegisters",
	"excluded",
] as const;

const NO_REGISTER_READS: ReadonlyArray<number> = Object.freeze([]);

type VmRegisterUseField =
	| (typeof VM_REGISTER_USE_FIELDS)[number]
	| (typeof VM_REGISTER_USE_ARRAY_FIELDS)[number];
type VmRegisterUseFields<Instruction> = Instruction extends {
	opcode: "CREATE_NUMBER" | "CREATE_F64" | "CREATE_BOOLEAN";
}
	? never
	: Instruction extends BytecodeInstruction
		? Extract<keyof Instruction, VmRegisterUseField>
		: never;
type CompleteVmReadShape<Instruction, Field extends VmRegisterUseField | null> =
	Exclude<VmRegisterUseFields<Instruction>, Field> extends never ? Field : never;

function simpleRegisterOperand(
	instruction: BytecodeInstruction,
): number | null | undefined {
	switch (instruction.opcode) {
		case "CATCH":
		case "CREATE_ARRAY":
		case "CREATE_BOOLEAN":
		case "CREATE_EMPTY":
		case "CREATE_F64":
		case "CREATE_FUNCTION":
		case "CREATE_NULL":
		case "CREATE_NUMBER":
		case "CREATE_PRIVATE_NAME":
		case "CREATE_STRING":
		case "CREATE_UNDEFINED":
		case "JUMP":
		case "LOAD_CAPTURED":
		case "LOAD_GLOBAL":
		case "LOAD_GLOBAL_INDEX":
		case "LOAD_INTRINSIC":
		case "LOAD_THIS":
		case "ENV_SAVE":
			return null satisfies CompleteVmReadShape<typeof instruction, null>;
		case "JUMP_IF":
			return instruction[
				"cond" satisfies CompleteVmReadShape<typeof instruction, "cond">
			];
		case "ITERATOR_CLOSE":
			return instruction[
				"iterator" satisfies CompleteVmReadShape<typeof instruction, "iterator">
			];
		case "LOAD_PROPERTY_STATIC":
		case "LOAD_PROPERTY_STATIC_ARRAY_LENGTH":
		case "LOAD_PROPERTY_STATIC_KNOWN_OWN_SLOT":
			return instruction[
				"object" satisfies CompleteVmReadShape<typeof instruction, "object">
			];
		case "CREATE_OBJECT":
			return instruction[
				"reserveSource" satisfies CompleteVmReadShape<typeof instruction, "reserveSource">
			];
		case "GET_ITERATOR":
			return instruction[
				"source" satisfies CompleteVmReadShape<typeof instruction, "source">
			];
		case "ENV_RESTORE":
		case "MOVE":
		case "REQUIRE_COERCIBLE":
		case "STORE_CAPTURED":
		case "STORE_GLOBAL":
		case "THROW_IF_TDZ":
		case "TYPEOF_COMPARE":
		case "UNARY":
			return instruction["src" satisfies CompleteVmReadShape<typeof instruction, "src">];
		case "RETURN":
		case "THROW":
			return instruction[
				"value" satisfies CompleteVmReadShape<typeof instruction, "value">
			];
		default:
			return undefined;
	}
}

/** Operand occurrences retain duplicates for native single-use expression planning. */
export function vmInstructionReadRegisters(
	instruction: BytecodeInstruction,
): ReadonlyArray<number> {
	const operand = simpleRegisterOperand(instruction);
	if (operand === null) return NO_REGISTER_READS;
	if (operand !== undefined) {
		return typeof operand === "number" && operand >= 0 ? [operand] : NO_REGISTER_READS;
	}
	const row = instruction as unknown as Record<string, unknown>;
	const registers: Array<number> = [];
	for (let index = 0; index < VM_REGISTER_USE_FIELDS.length; index++) {
		const field = VM_REGISTER_USE_FIELDS[index]!;
		const value = row[field];
		if (typeof value === "number" && value >= 0) registers.push(value);
	}
	for (let index = 0; index < VM_REGISTER_USE_ARRAY_FIELDS.length; index++) {
		const field = VM_REGISTER_USE_ARRAY_FIELDS[index]!;
		const values = row[field];
		if (Array.isArray(values)) {
			for (let offset = 0; offset < values.length; offset++) {
				const value: unknown = values[offset];
				if (typeof value === "number" && value >= 0) registers.push(value);
			}
		}
	}
	return registers;
}

export function vmInstructionUsesRegister(
	instruction: BytecodeInstruction,
	register: number,
): boolean {
	const operand = simpleRegisterOperand(instruction);
	if (operand !== undefined) return operand === register;
	const row = instruction as unknown as Record<string, unknown>;
	for (let index = 0; index < VM_REGISTER_USE_FIELDS.length; index++) {
		const field = VM_REGISTER_USE_FIELDS[index]!;
		if (row[field] === register) return true;
	}
	for (let index = 0; index < VM_REGISTER_USE_ARRAY_FIELDS.length; index++) {
		const field = VM_REGISTER_USE_ARRAY_FIELDS[index]!;
		const operands = row[field];
		if (Array.isArray(operands) && operands.includes(register)) return true;
	}
	return false;
}

/** Whether an instruction defines a physical register, including multi-result opcodes. */
export function vmInstructionDefinesRegister(
	instruction: BytecodeInstruction,
	register: number,
): boolean {
	return vmInstructionWriteRegisters(instruction).includes(register);
}

export function countPropertyIcSites(
	instructions: ReadonlyArray<BytecodeInstruction>,
): number {
	let count = 0;
	for (const instruction of instructions) {
		if (vmInstructionUsesPropertyCache(instruction)) count++;
	}
	return count;
}

export function validateVmPropertyCacheLayout(fn: BytecodeFunction): void {
	if (
		!Number.isSafeInteger(fn.propertyIcCount) ||
		fn.propertyIcCount < 0 ||
		fn.propertyIcCount > 0x7fffffff
	)
		throw new RangeError("invalid property IC count");
	const seen = new Set<number>();
	for (const instruction of fn.instructions) {
		if (!vmInstructionUsesPropertyCache(instruction)) continue;
		const index = instruction.icIndex;
		if (
			!Number.isSafeInteger(index) ||
			index < 0 ||
			index >= fn.propertyIcCount ||
			seen.has(index)
		)
			throw new RangeError(`invalid property IC index ${index}`);
		seen.add(index);
	}
}

function isNonnegativeSafeInteger(value: unknown): value is number {
	return (
		typeof value === "number" &&
		Number.isSafeInteger(value) &&
		value >= 0 &&
		!Object.is(value, -0)
	);
}

function vmNamedShapeKeyIdentity(units: ReadonlyArray<number>): string | undefined {
	if (
		units.length === 9 &&
		units.every((unit, offset) => unit === "__proto__".charCodeAt(offset))
	) {
		return undefined;
	}
	if (units.length > 0 && !(units.length > 1 && units[0] === 0x30)) {
		let index = 0;
		let digits = true;
		for (const unit of units) {
			if (unit < 0x30 || unit > 0x39) {
				digits = false;
				break;
			}
			index = index * 10 + (unit - 0x30);
			if (index > 0xffff_ffff) {
				digits = false;
				break;
			}
		}
		if (digits && index !== 0xffff_ffff) return undefined;
	}
	return units.join(",");
}

type VmKnownOwnSlotAccess = Extract<
	BytecodeInstruction,
	{
		readonly opcode:
			| "LOAD_PROPERTY_STATIC_KNOWN_OWN_SLOT"
			| "STORE_PROPERTY_STATIC_KNOWN_OWN_SLOT";
	}
>;

function validateVmShapeTable(
	definition: RuntimeImage,
	shapeCaseFunctions?: Array<number>,
): ReadonlyMap<string, VmPrecompiledLiteralShape> {
	const descriptors = new Map<string, VmPrecompiledLiteralShape>();
	for (const descriptor of definition.precompiledLiteralShapes) {
		const { functionIndex, shapeCacheIndex, keyStringIndices } = descriptor;
		const functionEntry = definition.functions[functionIndex];
		const identity = `${functionIndex}\0${shapeCacheIndex}`;
		if (
			!isNonnegativeSafeInteger(functionIndex) ||
			!isNonnegativeSafeInteger(shapeCacheIndex) ||
			functionEntry === undefined ||
			shapeCacheIndex >= functionEntry.literalShapeCount ||
			!Array.isArray(keyStringIndices) ||
			keyStringIndices.length < 1 ||
			keyStringIndices.length > 64 ||
			keyStringIndices.some(
				(index) =>
					!isNonnegativeSafeInteger(index) || index >= definition.stringConstants.length,
			) ||
			descriptors.has(identity)
		) {
			throw new RangeError("invalid precompiled literal shape");
		}
		const canonicalKeys = new Set<string>();
		for (const index of descriptor.keyStringIndices) {
			const units = definition.stringConstants[index]!;
			const key = vmNamedShapeKeyIdentity(units);
			if (key === undefined || canonicalKeys.has(key)) {
				throw new RangeError("invalid precompiled literal shape");
			}
			canonicalKeys.add(key);
		}
		descriptors.set(identity, descriptor);
	}
	const guardedAccesses: Array<VmKnownOwnSlotAccess> = [];
	for (const [functionIndex, fn] of definition.functions.entries()) {
		validateVmPropertyCacheLayout(fn);
		let shapeIndices: Set<number> | undefined;
		let hasShapeCases = false;
		for (const instruction of fn.instructions) {
			const opcode = instruction.opcode;
			if (opcode !== "CREATE_OBJECT_SHAPED") {
				if (
					opcode === "LOAD_PROPERTY_STATIC_KNOWN_OWN_SLOT" ||
					opcode === "STORE_PROPERTY_STATIC_KNOWN_OWN_SLOT"
				)
					guardedAccesses.push(instruction);
				else if (
					opcode === "SELECT_SHAPE_CASE" ||
					opcode === "LOAD_PROPERTY_STATIC_SHAPE_CASE"
				)
					hasShapeCases = true;
				continue;
			}
			if (
				!isNonnegativeSafeInteger(instruction.shapeCacheIndex) ||
				instruction.shapeCacheIndex >= fn.literalShapeCount ||
				shapeIndices?.has(instruction.shapeCacheIndex)
			) {
				throw new RangeError(
					`invalid literal shape index ${instruction.shapeCacheIndex}`,
				);
			}
			if (
				instruction.count !== instruction.keyIndices.length ||
				instruction.count !== instruction.valueRegisters.length ||
				instruction.keyIndices.some(
					(index) =>
						index < 0 &&
						(!Number.isSafeInteger(index) ||
							index < -0x80000000 ||
							wellKnownSymbolDescription(~index) === undefined),
				)
			) {
				throw new RangeError("invalid shaped object operands");
			}
			const descriptor = descriptors.get(
				`${functionIndex}\0${instruction.shapeCacheIndex}`,
			);
			if (
				descriptor !== undefined &&
				(descriptor.keyStringIndices.length !== instruction.count ||
					descriptor.keyStringIndices.some(
						(key, index) => key !== instruction.keyIndices[index],
					))
			)
				throw new RangeError("literal shape descriptor disagrees with allocation");
			(shapeIndices ??= new Set()).add(instruction.shapeCacheIndex);
		}
		if (
			!isNonnegativeSafeInteger(fn.literalShapeCount) ||
			(shapeIndices?.size ?? 0) > fn.literalShapeCount
		) {
			throw new RangeError("invalid literal shape cache layout");
		}
		if (hasShapeCases) shapeCaseFunctions?.push(functionIndex);
	}
	for (const instruction of guardedAccesses) {
		const rawCandidates: unknown = instruction.candidates;
		if (
			!isNonnegativeSafeInteger(instruction.stringIndex) ||
			instruction.stringIndex >= definition.stringConstants.length ||
			!Array.isArray(rawCandidates) ||
			rawCandidates.length < 1 ||
			rawCandidates.length > 4
		) {
			throw new RangeError("invalid known-own-slot access");
		}
		const candidates = rawCandidates as ReadonlyArray<unknown>;
		const identities = new Set<string>();
		for (const value of candidates) {
			if (typeof value !== "object" || value === null || Array.isArray(value)) {
				throw new RangeError("invalid known-own-slot access");
			}
			const candidate = value as Partial<VmKnownOwnSlotCandidate>;
			const { shapeFunctionIndex, shapeCacheIndex, slot } = candidate;
			if (
				Object.keys(value).length !== 3 ||
				!isNonnegativeSafeInteger(shapeFunctionIndex) ||
				!isNonnegativeSafeInteger(shapeCacheIndex) ||
				!isNonnegativeSafeInteger(slot)
			) {
				throw new RangeError("invalid known-own-slot access");
			}
			const identity = `${shapeFunctionIndex}\0${shapeCacheIndex}`;
			const descriptor = descriptors.get(identity);
			if (
				identities.has(identity) ||
				descriptor === undefined ||
				slot >= descriptor.keyStringIndices.length ||
				descriptor.keyStringIndices[slot] !== instruction.stringIndex
			) {
				throw new RangeError("invalid known-own-slot access");
			}
			identities.add(identity);
		}
	}
	return descriptors;
}

/** Reject malformed VM-level guarded slot references at every output boundary. */
export function validateVmKnownOwnSlots(definition: RuntimeImage): void {
	validateVmShapeTable(definition);
}

const VM_SHAPE_CASE_MIN_LOADS = 2;
const VM_SHAPE_CASE_MAX_LOADS = 16;
const VM_SHAPE_CASE_MAX_SPAN = 64;

function vmShapeCaseTransparent(instruction: BytecodeInstruction): boolean {
	switch (instruction.opcode) {
		case "MOVE":
		case "BASE_CONSTRUCT_RESULT":
		case "CREATE_NUMBER":
		case "CREATE_F64":
		case "CREATE_BOOLEAN":
		case "CREATE_UNDEFINED":
		case "CREATE_EMPTY":
		case "CREATE_NULL":
		case "GUARD_FUNCTION_INDEX":
		case "LOAD_CAPTURED":
		case "STORE_CAPTURED":
		case "LOAD_GLOBAL":
		case "STORE_GLOBAL":
		case "LOAD_INTRINSIC":
		case "LOAD_NEW_TARGET":
		case "LOAD_THIS":
		case "SET_THIS":
		case "IS_EMPTY":
		case "TYPEOF_COMPARE":
		case "MATH_UNARY_NUMBER":
		case "MATH_BINARY_NUMBER":
		case "WITH_EXIT":
		case "SELECT_SHAPE_CASE":
			return true;
		default:
			return false;
	}
}

/** Reject invalid advisory exact-target indices in a runtime image. */
export function validateVmExactCallTargets(definition: RuntimeImage): void {
	for (const fn of definition.functions) {
		for (const instruction of fn.instructions) {
			if (instruction.opcode !== "CALL" && instruction.opcode !== "CONSTRUCT") continue;
			if (
				instruction.exactFunctionIndex !== undefined &&
				(!isNonnegativeSafeInteger(instruction.exactFunctionIndex) ||
					instruction.exactFunctionIndex >= definition.functions.length)
			) {
				throw new RangeError("invalid exact script-function target");
			}
			if (
				instruction.opcode !== "CALL" ||
				instruction.guardedFunctionIndices === undefined
			) {
				continue;
			}
			const targets = instruction.guardedFunctionIndices;
			if (
				instruction.exactFunctionIndex !== undefined ||
				targets.length < 1 ||
				targets.length > 4 ||
				targets.some(
					(target, index) =>
						!isNonnegativeSafeInteger(target) ||
						target >= definition.functions.length ||
						(index > 0 && target <= targets[index - 1]!),
				)
			) {
				throw new RangeError("invalid guarded script-function targets");
			}
		}
	}
}

/** Validate portable map structure; semantic trust is not serializable. */
export function validateVmSafepointRootMaps(definition: RuntimeImage): void {
	for (const fn of definition.functions) {
		let previousIp = -1;
		for (const safepoint of fn.gcSafepoints ?? []) {
			if (
				!isNonnegativeSafeInteger(safepoint.instructionIp) ||
				safepoint.instructionIp >= fn.instructions.length ||
				safepoint.instructionIp <= previousIp
			) {
				throw new RangeError("invalid VM safepoint instruction");
			}
			previousIp = safepoint.instructionIp;
			let previousRegister = -1;
			for (const register of safepoint.rootRegisters) {
				if (
					!isNonnegativeSafeInteger(register) ||
					register >= fn.registerCount ||
					register <= previousRegister
				) {
					throw new RangeError(
						`invalid VM safepoint root register ${register} (${typeof register}, safe=${Number.isSafeInteger(register)}, negativeZero=${Object.is(register, -0)}) after ${previousRegister} at instruction ${safepoint.instructionIp} with ${fn.registerCount} registers`,
					);
				}
				previousRegister = register;
			}
			previousRegister = -1;
			let rootIndex = 0;
			for (const register of safepoint.clearRegisters ?? []) {
				while (
					rootIndex < safepoint.rootRegisters.length &&
					safepoint.rootRegisters[rootIndex]! < register
				)
					rootIndex++;
				if (
					rootIndex === safepoint.rootRegisters.length ||
					safepoint.rootRegisters[rootIndex] !== register ||
					register <= previousRegister
				) {
					throw new RangeError("invalid VM safepoint clear register");
				}
				previousRegister = register;
			}
		}
	}
}

/** Reject an exact Array-length opcode whose operands do not carry its proof. */
export function validateVmExactArrayLengthLoads(definition: RuntimeImage): void {
	const lengthKey = [0x6c, 0x65, 0x6e, 0x67, 0x74, 0x68];
	for (const fn of definition.functions) {
		for (const instruction of fn.instructions) {
			if (instruction.opcode !== "LOAD_PROPERTY_STATIC_ARRAY_LENGTH") continue;
			const key = definition.stringConstants[instruction.stringIndex];
			if (
				!isNonnegativeSafeInteger(instruction.dst) ||
				instruction.dst >= fn.registerCount ||
				!isNonnegativeSafeInteger(instruction.object) ||
				instruction.object >= fn.registerCount ||
				key === undefined ||
				key.length !== lengthKey.length ||
				key.some((unit, index) => unit !== lengthKey[index])
			) {
				throw new RangeError("invalid exact Array length operation");
			}
		}
	}
}

function vmShapeCaseUses(fn: BytecodeFunction): {
	readonly selectorUses: ReadonlyMap<number, ReadonlyArray<number>>;
	readonly ownedLoads: ReadonlySet<number>;
} {
	const selectorUses = new Map<number, Array<number>>();
	const ownedLoads = new Set<number>();
	const active = new Map<number, Array<number>>();
	for (const [ip, instruction] of fn.instructions.entries()) {
		if (instruction.opcode === "LOAD_PROPERTY_STATIC_SHAPE_CASE") {
			const uses = active.get(instruction.shapeCase);
			if (uses !== undefined) {
				ownedLoads.add(ip);
				// Register allocation may reuse the selector for this load's final result.
				uses.push(ip);
			}
		}
		for (const register of vmInstructionWriteRegisters(instruction))
			active.delete(register);
		if (active.size > 0)
			for (const register of vmInstructionReadRegisters(instruction)) {
				const uses = active.get(register);
				if (uses !== undefined && uses.at(-1) !== ip) uses.push(ip);
			}
		if (instruction.opcode === "SELECT_SHAPE_CASE") {
			const uses: Array<number> = [];
			selectorUses.set(ip, uses);
			active.set(instruction.dst, uses);
		}
	}
	return { selectorUses, ownedLoads };
}

export function validateVmShapeCases(definition: RuntimeImage): void {
	const shapeCaseFunctions: Array<number> = [];
	const descriptors = validateVmShapeTable(definition, shapeCaseFunctions);
	for (const functionIndex of shapeCaseFunctions) {
		const fn = definition.functions[functionIndex]!;
		const { selectorUses, ownedLoads } = vmShapeCaseUses(fn);
		for (const [selectorIp, rawSelector] of fn.instructions.entries()) {
			if (rawSelector.opcode !== "SELECT_SHAPE_CASE") continue;
			const rawCandidates: unknown = rawSelector.candidates;
			if (
				!isNonnegativeSafeInteger(rawSelector.dst) ||
				rawSelector.dst >= fn.registerCount ||
				!isNonnegativeSafeInteger(rawSelector.object) ||
				rawSelector.object >= fn.registerCount ||
				!Array.isArray(rawCandidates) ||
				rawCandidates.length < 1 ||
				rawCandidates.length > 4
			) {
				throw new RangeError("invalid shape-case selector");
			}
			const candidates = rawCandidates as ReadonlyArray<unknown>;
			const candidateDescriptors: Array<VmPrecompiledLiteralShape> = [];
			const identities = new Set<string>();
			for (const rawCandidate of candidates) {
				if (
					typeof rawCandidate !== "object" ||
					rawCandidate === null ||
					Array.isArray(rawCandidate)
				) {
					throw new RangeError("invalid shape-case selector");
				}
				const candidate = rawCandidate as Partial<VmShapeCaseCandidate>;
				if (
					Object.keys(rawCandidate).length !== 2 ||
					!isNonnegativeSafeInteger(candidate.shapeFunctionIndex) ||
					!isNonnegativeSafeInteger(candidate.shapeCacheIndex)
				) {
					throw new RangeError("invalid shape-case selector");
				}
				const identity = `${candidate.shapeFunctionIndex}\0${candidate.shapeCacheIndex}`;
				const descriptor = descriptors.get(identity);
				if (descriptor === undefined || identities.has(identity)) {
					throw new RangeError("invalid shape-case selector");
				}
				identities.add(identity);
				candidateDescriptors.push(descriptor);
			}

			const uses: Array<{
				readonly ip: number;
				readonly instruction: Extract<
					BytecodeInstruction,
					{ opcode: "LOAD_PROPERTY_STATIC_SHAPE_CASE" }
				>;
			}> = [];
			for (const ip of selectorUses.get(selectorIp)!) {
				const instruction = fn.instructions[ip]!;
				if (
					instruction.opcode !== "LOAD_PROPERTY_STATIC_SHAPE_CASE" ||
					instruction.shapeCase !== rawSelector.dst ||
					instruction.object !== rawSelector.object
				) {
					throw new RangeError(
						`invalid shape-case selector use in function ${functionIndex} at ${selectorIp}: ${instruction.opcode}`,
					);
				}
				uses.push({ ip, instruction });
			}
			if (
				uses.length < VM_SHAPE_CASE_MIN_LOADS ||
				uses.length > VM_SHAPE_CASE_MAX_LOADS ||
				uses.at(-1)!.ip - selectorIp > VM_SHAPE_CASE_MAX_SPAN
			) {
				throw new RangeError("invalid shape-case selector use count or span");
			}
			const useIps = new Set(uses.map(({ ip }) => ip));
			const lastUseIp = uses.at(-1)!.ip;
			for (let ip = selectorIp + 1; ip <= lastUseIp; ip++) {
				const instruction = fn.instructions[ip]!;
				// The selector licenses one exact live receiver value, not a physical
				// register forever. A definition of that register before a later use
				// would let a forged runtime image apply the old case to a new object.
				// The final use may overwrite the receiver after reading it.
				if (
					ip < lastUseIp &&
					vmInstructionDefinesRegister(instruction, rawSelector.object)
				) {
					throw new RangeError("shape-case selector receiver is redefined");
				}
				if (useIps.has(ip)) continue;
				if (!vmShapeCaseTransparent(instruction)) {
					throw new RangeError("shape-case selector crosses an invalid instruction");
				}
			}
			for (const { instruction } of uses) {
				const rawSlots: unknown = instruction.slots;
				if (
					!isNonnegativeSafeInteger(instruction.dst) ||
					instruction.dst >= fn.registerCount ||
					!isNonnegativeSafeInteger(instruction.object) ||
					instruction.object >= fn.registerCount ||
					!isNonnegativeSafeInteger(instruction.shapeCase) ||
					instruction.shapeCase >= fn.registerCount ||
					!isNonnegativeSafeInteger(instruction.stringIndex) ||
					instruction.stringIndex >= definition.stringConstants.length ||
					!Array.isArray(rawSlots) ||
					rawSlots.length !== candidateDescriptors.length
				) {
					throw new RangeError("invalid shape-case load");
				}
				for (const [candidateIndex, rawSlot] of rawSlots.entries()) {
					const descriptor = candidateDescriptors[candidateIndex]!;
					if (
						!isNonnegativeSafeInteger(rawSlot) ||
						rawSlot >= descriptor.keyStringIndices.length ||
						descriptor.keyStringIndices[rawSlot] !== instruction.stringIndex
					) {
						throw new RangeError("invalid shape-case load");
					}
				}
			}
		}
		for (const [ip, instruction] of fn.instructions.entries()) {
			if (instruction.opcode !== "LOAD_PROPERTY_STATIC_SHAPE_CASE") continue;
			if (!ownedLoads.has(ip)) {
				throw new RangeError("shape-case load has no selector");
			}
		}
	}
}

function validateVmSourcePositions(definition: RuntimeImage): void {
	for (const [positionId, position] of definition.sourcePositions.entries()) {
		if (
			!Number.isSafeInteger(position.line) ||
			position.line < 1 ||
			!Number.isSafeInteger(position.column) ||
			position.column < 0
		) {
			throw new RangeError(`invalid RuntimeImage source position ${positionId}`);
		}
		if (
			position.callerPosId !== undefined &&
			(!Number.isSafeInteger(position.callerPosId) ||
				position.callerPosId < 0 ||
				position.callerPosId >= definition.sourcePositions.length)
		) {
			throw new RangeError(
				`invalid RuntimeImage source position caller ${position.callerPosId}`,
			);
		}
		if (
			position.inlinedFunctionIndex !== undefined &&
			(!Number.isSafeInteger(position.inlinedFunctionIndex) ||
				position.inlinedFunctionIndex < 0 ||
				position.inlinedFunctionIndex >= definition.functionCount)
		) {
			throw new RangeError(
				`invalid RuntimeImage inline function ${position.inlinedFunctionIndex}`,
			);
		}
	}
}

/** Validate every proof-bearing runtime field before an output consumes it. */
export function validateRuntimeImageMetadata(definition: RuntimeImage): void {
	const providerIds = new Set<string>();
	for (const provider of definition.sourceBuiltinProviders) {
		if (
			!/^node:[a-zA-Z0-9_./-]+$/.test(provider.id) ||
			providerIds.has(provider.id) ||
			!Number.isSafeInteger(provider.functionIndex) ||
			provider.functionIndex < 0 ||
			provider.functionIndex >= definition.functions.length
		)
			throw new RangeError(`invalid RuntimeImage source builtin provider ${provider.id}`);
		const slots = new Set<number>();
		const stateNames = new Set<string>();
		for (const entry of provider.state) {
			if (
				entry.name.length === 0 ||
				entry.name.includes("\0") ||
				stateNames.has(entry.name) ||
				!Number.isSafeInteger(entry.slot) ||
				entry.slot < 0 ||
				entry.slot >= definition.globalCount ||
				slots.has(entry.slot)
			)
				throw new RangeError(`invalid RuntimeImage source builtin state ${entry.name}`);
			stateNames.add(entry.name);
			slots.add(entry.slot);
		}
		slots.clear();
		for (const entry of provider.imports) {
			if (
				!/^node:[a-zA-Z0-9_./-]+$/.test(entry.module) ||
				entry.name.length === 0 ||
				entry.name.includes("\0") ||
				!Number.isSafeInteger(entry.slot) ||
				entry.slot < 0 ||
				entry.slot >= definition.globalCount ||
				slots.has(entry.slot)
			)
				throw new RangeError(
					`invalid RuntimeImage source builtin import ${entry.module}:${entry.name}`,
				);
			slots.add(entry.slot);
		}
		providerIds.add(provider.id);
	}
	validateVmValueOperands(definition);
	validateVmExactCallTargets(definition);
	validateVmSafepointRootMaps(definition);
	validateVmExactArrayLengthLoads(definition);
	validateVmShapeCases(definition);
	validateVmSourcePositions(definition);
	for (const fn of definition.functions) {
		if (
			!isNonnegativeSafeInteger(fn.constructorSlotReserve) ||
			fn.constructorSlotReserve > CORE_MAX_SHAPED_OBJECT_SLOTS ||
			(fn.constructorSlotReserve !== 0 &&
				(fn.isGenerator ||
					fn.isAsync ||
					(!fn.isClassConstructor && (fn.isDerivedConstructor || !fn.hasPrototype))))
		)
			throw new RangeError("invalid constructor slot reserve");
		for (const instruction of fn.instructions) {
			if (instruction.opcode === "GUARD_BASE_CONSTRUCTOR_LAYOUT") {
				if (
					instruction.methodStringIndex < 0 !== instruction.methodFunctionIndex < 0 ||
					instruction.methodStringIndex < -1 ||
					instruction.methodStringIndex >= definition.stringConstants.length ||
					instruction.methodFunctionIndex < -1 ||
					instruction.methodFunctionIndex >= definition.functionCount
				)
					throw new RangeError("invalid constructor layout guard");
				continue;
			}
			if (instruction.opcode === "CHECKED_INT32_ADD") {
				if (
					instruction.dst === instruction.success ||
					[
						instruction.dst,
						instruction.success,
						instruction.left,
						instruction.right,
					].some(
						(register) =>
							!isNonnegativeSafeInteger(register) || register >= fn.registerCount,
					)
				)
					throw new RangeError("invalid checked integer addition registers");
				continue;
			}
			if (instruction.opcode === "PROBE_READ") {
				if (
					!PROBE_READ_KINDS.includes(instruction.readKind) ||
					[
						instruction.dst,
						instruction.success,
						instruction.object,
						instruction.key,
					].some(
						(register) =>
							!isNonnegativeSafeInteger(register) || register >= fn.registerCount,
					) ||
					(probeReadKindIsNamed(instruction.readKind)
						? !isNonnegativeSafeInteger(instruction.stringIndex) ||
							instruction.stringIndex >= definition.stringConstants.length
						: instruction.stringIndex !== undefined)
				)
					throw new RangeError("invalid data-read probe");
				continue;
			}
			if (instruction.opcode === "PRECISE_NUMBER_SUM") {
				if (
					instruction.arguments.length > MAX_PRECISE_NUMBER_SUM_INPUTS ||
					[instruction.dst, ...instruction.arguments].some(
						(register) =>
							!Number.isInteger(register) || register < 0 || register >= fn.registerCount,
					)
				)
					throw new RangeError("invalid precise sum operands");
			}
			if (instruction.opcode === "STRING_CONCAT_LENGTH") {
				if (
					!Number.isSafeInteger(instruction.followingQuasiLength) ||
					instruction.followingQuasiLength < 0 ||
					instruction.followingQuasiLength > MAX_STRING_CODE_UNITS ||
					[instruction.dst, instruction.prefixLength, instruction.part].some(
						(register) =>
							!Number.isInteger(register) || register < 0 || register >= fn.registerCount,
					)
				)
					throw new RangeError("invalid string concat length operands");
			}
			if (instruction.opcode === "CONCAT_STRINGS") {
				if (
					instruction.arguments.length < 2 ||
					instruction.arguments.length > MAX_STRING_CONCAT_INPUTS ||
					[instruction.dst, ...instruction.arguments].some(
						(register) =>
							!Number.isInteger(register) || register < 0 || register >= fn.registerCount,
					)
				)
					throw new RangeError("invalid string concat operands");
			}
			if (instruction.opcode === "PREPARED_STRING_COMPARE") {
				const units = definition.stringConstants[instruction.stringIndex];
				if (
					units === undefined ||
					units.length > 128 ||
					!Number.isInteger(instruction.stringIndex) ||
					instruction.stringIndex < 0 ||
					instruction.stringIndex > 0x03ffffff ||
					units.some((unit) => !Number.isInteger(unit) || unit < 0 || unit > 127) ||
					!isStringCollationPlan({
						locale: String.fromCharCode(...units),
						options: instruction.options,
					}) ||
					[instruction.dst, instruction.left, instruction.right].some(
						(register) =>
							!Number.isInteger(register) || register < 0 || register >= fn.registerCount,
					)
				)
					throw new RangeError("invalid string collation plan");
				continue;
			}
			if (instruction.opcode !== "QUERY_STATIC_DATA") continue;
			if (
				!staticDataQueryKinds.includes(instruction.queryKind) ||
				[instruction.dst, instruction.needle, instruction.fromIndex].some(
					(register) =>
						!Number.isInteger(register) || register < 0 || register >= fn.registerCount,
				)
			)
				throw new RangeError("invalid static query operands");
			const segment = validateStaticQueryTemplate(
				definition.literalTemplateData,
				instruction.templateOffset,
				instruction.queryKind,
			);
			if (
				segment.stringReferences.some(
					({ index }) =>
						!Number.isInteger(index) ||
						index < 0 ||
						index >= definition.stringConstants.length,
				) ||
				segment.bigintReferences.some(
					({ index }) =>
						!Number.isInteger(index) ||
						index < 0 ||
						index >= definition.bigintConstants.length,
				)
			)
				throw new RangeError("invalid static query constant reference");
		}
	}
}

export interface RuntimeImageConstantRetentionEntry {
	readonly index: number;
	readonly reasons: ReadonlyArray<string>;
}

export interface RuntimeImageConstantRetentionReport {
	readonly strings: {
		readonly originalCount: number;
		readonly retainedCount: number;
		readonly entries: ReadonlyArray<RuntimeImageConstantRetentionEntry>;
	};
	readonly bigints: {
		readonly originalCount: number;
		readonly retainedCount: number;
		readonly entries: ReadonlyArray<RuntimeImageConstantRetentionEntry>;
	};
	readonly literalTemplates: {
		readonly originalWordCount: number;
		readonly retainedWordCount: number;
		readonly entries: ReadonlyArray<{
			readonly offset: number;
			readonly reasons: ReadonlyArray<string>;
		}>;
	};
}

export interface RuntimeConstantRelocation {
	readonly changed: boolean;
	readonly stringOldToNew: ReadonlyMap<number, number>;
	readonly bigintOldToNew: ReadonlyMap<number, number>;
	readonly templateOldToNew: ReadonlyMap<number, number>;
}

export interface RuntimeImageConstantCompactionResult extends RuntimeConstantRelocation {
	readonly runtime: RuntimeImage;
	readonly report: RuntimeImageConstantRetentionReport;
}

const RUNTIME_STRING_INDEX_KEY_NAMES = [
	"keyStringIndex",
	"methodStringIndex",
	"nameStringIndex",
	"separatorStringIndex",
	"stringIndex",
] as const;
const RUNTIME_STRING_INDEX_KEYS: ReadonlySet<string> = new Set(
	RUNTIME_STRING_INDEX_KEY_NAMES,
);

const RUNTIME_STRING_INDEX_ARRAY_KEY_NAMES = [
	"cookedIndices",
	"keyIndices",
	"keyStringIndices",
	"nameIndices",
	"nameStringIndices",
	"rawIndices",
] as const;
const RUNTIME_STRING_INDEX_ARRAY_KEYS: ReadonlySet<string> = new Set(
	RUNTIME_STRING_INDEX_ARRAY_KEY_NAMES,
);

function addRuntimeConstantRetentionReason(
	reasons: Map<number, Set<string>>,
	poolLength: number,
	index: number,
	reason: string,
	kind: string,
): void {
	if (!Number.isSafeInteger(index) || index < 0 || index >= poolLength) {
		throw new RangeError(`invalid RuntimeImage ${kind} index ${index} at ${reason}`);
	}
	let entries = reasons.get(index);
	if (entries === undefined) {
		entries = new Set();
		reasons.set(index, entries);
	}
	entries.add(reason);
}

function visitRuntimeConstantReferences(
	value: unknown,
	path: string,
	noteString: (index: number, reason: string) => void,
	noteBigint: (index: number, reason: string) => void,
	noteTemplate: (offset: number, reason: string) => void,
	key?: string,
): void {
	if (typeof value === "number") {
		if (RUNTIME_STRING_INDEX_KEYS.has(key ?? "")) {
			if (key !== "methodStringIndex" || value >= 0) noteString(value, path);
		} else if (key === "bigintIndex") noteBigint(value, path);
		else if (key === "templateOffset") noteTemplate(value, path);
		return;
	}
	if (value === null || typeof value !== "object") return;
	if (Array.isArray(value)) {
		if (RUNTIME_STRING_INDEX_ARRAY_KEYS.has(key ?? "")) {
			for (const [index, entry] of value.entries()) {
				if (typeof entry !== "number") {
					throw new RangeError(`invalid RuntimeImage string index at ${path}[${index}]`);
				}
				if ((key === "cookedIndices" || key === "keyIndices") && entry < 0) continue;
				noteString(entry, `${path}[${index}]`);
			}
			return;
		}
		for (const [index, entry] of value.entries()) {
			visitRuntimeConstantReferences(
				entry,
				`${path}[${index}]`,
				noteString,
				noteBigint,
				noteTemplate,
			);
		}
		return;
	}
	for (const [entryKey, entry] of Object.entries(value)) {
		visitRuntimeConstantReferences(
			entry,
			`${path}.${entryKey}`,
			noteString,
			noteBigint,
			noteTemplate,
			entryKey,
		);
	}
}

function remapRuntimeConstantRequired(
	oldToNew: ReadonlyMap<number, number>,
	index: number,
	where: string,
): number {
	const mapped = oldToNew.get(index);
	if (mapped === undefined) {
		throw new Error(`RuntimeImage removed constant ${index} still named by ${where}`);
	}
	return mapped;
}

function remapRuntimeConstantReferences(
	value: unknown,
	stringOldToNew: ReadonlyMap<number, number>,
	bigintOldToNew: ReadonlyMap<number, number>,
	templateOldToNew: ReadonlyMap<number, number>,
	key?: string,
): unknown {
	if (typeof value === "number") {
		if (RUNTIME_STRING_INDEX_KEYS.has(key ?? "")) {
			if (key === "methodStringIndex" && value < 0) return value;
			return remapRuntimeConstantRequired(stringOldToNew, value, key!);
		}
		if (key === "bigintIndex") {
			return remapRuntimeConstantRequired(bigintOldToNew, value, key);
		}
		if (key === "templateOffset") {
			return remapRuntimeConstantRequired(templateOldToNew, value, key);
		}
		return value;
	}
	if (value === null || typeof value !== "object") return value;
	if (Array.isArray(value)) {
		if (RUNTIME_STRING_INDEX_ARRAY_KEYS.has(key ?? "")) {
			return value.map((index) =>
				typeof index === "number" &&
				(key === "cookedIndices" || key === "keyIndices") &&
				index < 0
					? index
					: remapRuntimeConstantRequired(stringOldToNew, index as number, key!),
			);
		}
		return value.map((entry) =>
			remapRuntimeConstantReferences(
				entry,
				stringOldToNew,
				bigintOldToNew,
				templateOldToNew,
			),
		);
	}
	const remapped: Record<string, unknown> = {};
	for (const [entryKey, entry] of Object.entries(value)) {
		remapped[entryKey] = remapRuntimeConstantReferences(
			entry,
			stringOldToNew,
			bigintOldToNew,
			templateOldToNew,
			entryKey,
		);
	}
	return remapped;
}

function compactRuntimeConstantPool<T>(
	values: ReadonlyArray<T>,
	live: ReadonlySet<number>,
	keyFor: (value: T) => string,
): { readonly values: ReadonlyArray<T>; readonly oldToNew: ReadonlyMap<number, number> } {
	const compacted: Array<T> = [];
	const oldToNew = new Map<number, number>();
	const canonicalIndices = new Map<string, number>();
	for (const [index, value] of values.entries()) {
		if (!live.has(index)) continue;
		const key = keyFor(value);
		let mapped = canonicalIndices.get(key);
		if (mapped === undefined) {
			mapped = compacted.length;
			compacted.push(value);
			canonicalIndices.set(key, mapped);
		}
		oldToNew.set(index, mapped);
	}
	return { values: compacted, oldToNew };
}

function runtimeConstantRetentionEntries(
	reasons: ReadonlyMap<number, ReadonlySet<string>>,
): ReadonlyArray<RuntimeImageConstantRetentionEntry> {
	return [...reasons.entries()]
		.sort(([left], [right]) => left - right)
		.map(([index, entries]) => ({ index, reasons: [...entries].sort() }));
}

function remapVmValueOperandConstants(
	operand: number,
	stringOldToNew: ReadonlyMap<number, number>,
	where: string,
): number {
	const decoded = decodeVmValueOperand(operand);
	if (decoded.kind !== "string") return operand;
	return encodeVmValueOperand(0, {
		kind: "string",
		index: remapRuntimeConstantRequired(stringOldToNew, decoded.index, where),
	});
}

function remapRuntimeInstructionConstants(
	instruction: BytecodeInstruction,
	stringOldToNew: ReadonlyMap<number, number>,
	bigintOldToNew: ReadonlyMap<number, number>,
	templateOldToNew: ReadonlyMap<number, number>,
	inPlace = false,
): BytecodeInstruction {
	const remapped = inPlace ? instruction : { ...instruction };
	const row = remapped as unknown as Record<string, unknown>;
	const fields = RUNTIME_INSTRUCTION_REMAP_FIELDS.get(instruction.opcode);
	if (fields !== undefined) {
		for (const field of fields) {
			if (!Object.hasOwn(row, field.key)) continue;
			const value = row[field.key];
			if (value === undefined || value === null) continue;
			if (inPlace && field.kind === "copy-list") continue;
			row[field.key] =
				field.kind === "operands"
					? (value as ReadonlyArray<number>).map((operand, index) =>
							remapVmValueOperandConstants(
								operand,
								stringOldToNew,
								`${instruction.opcode}.${field.key}[${index}]`,
							),
						)
					: field.kind === "copy-list"
						? (value as ReadonlyArray<number>).slice()
						: remapRuntimeConstantReferences(
								value,
								stringOldToNew,
								bigintOldToNew,
								templateOldToNew,
								field.key,
							);
		}
	}
	switch (remapped.opcode) {
		case "CALL":
		case "CONSTRUCT":
			remapped.callee = remapVmValueOperandConstants(
				remapped.callee,
				stringOldToNew,
				`${remapped.opcode}.callee`,
			);
			break;
	}
	switch (remapped.opcode) {
		case "CALL":
		case "CALL_KNOWN":
			remapped.thisValue = remapVmValueOperandConstants(
				remapped.thisValue,
				stringOldToNew,
				`${remapped.opcode}.thisValue`,
			);
	}
	return remapped;
}

function relocateRuntimeFunctionConstants(
	fn: BytecodeFunction,
	{ stringOldToNew, bigintOldToNew, templateOldToNew }: RuntimeConstantRelocation,
	inPlace: boolean,
): BytecodeFunction {
	const result = inPlace ? fn : { ...fn };
	result.nameStringIndex =
		fn.nameStringIndex < 0
			? fn.nameStringIndex
			: remapRuntimeConstantRequired(
					stringOldToNew,
					fn.nameStringIndex,
					"function nameStringIndex",
				);
	if (inPlace) {
		for (const instruction of fn.instructions) {
			if (
				RUNTIME_INSTRUCTION_CONSTANT_FIELDS.has(instruction.opcode) ||
				isVmCallInstruction(instruction)
			) {
				remapRuntimeInstructionConstants(
					instruction,
					stringOldToNew,
					bigintOldToNew,
					templateOldToNew,
					true,
				);
			}
		}
	} else {
		result.instructions = fn.instructions.map((instruction) =>
			remapRuntimeInstructionConstants(
				instruction,
				stringOldToNew,
				bigintOldToNew,
				templateOldToNew,
			),
		);
		if (vmSafepointRootMapsAreTrusted(fn)) {
			trustedVmSafepointRootMaps.set(result, vmSafepointRootMapTrustFingerprint(result));
		}
	}
	return result;
}

interface RuntimeConstantRetentionReasons {
	readonly strings: Map<number, Set<string>>;
	readonly bigints: Map<number, Set<string>>;
	readonly templates: Map<number, Set<string>>;
}

/** Name every retained constant reference; this walk also produces the precise range errors. */
function runtimeConstantRetentionReasons(
	definition: RuntimeImage,
): RuntimeConstantRetentionReasons {
	const strings = new Map<number, Set<string>>();
	const bigints = new Map<number, Set<string>>();
	const templates = new Map<number, Set<string>>();
	const noteString = (index: number, reason: string): void =>
		addRuntimeConstantRetentionReason(
			strings,
			definition.stringConstants.length,
			index,
			reason,
			"string",
		);
	const noteBigint = (index: number, reason: string): void =>
		addRuntimeConstantRetentionReason(
			bigints,
			definition.bigintConstants.length,
			index,
			reason,
			"bigint",
		);
	const noteTemplate = (offset: number, reason: string): void =>
		addRuntimeConstantRetentionReason(
			templates,
			definition.literalTemplateData.length,
			offset,
			reason,
			"literal-template",
		);
	for (const [functionIndex, fn] of definition.functions.entries()) {
		if (fn.nameStringIndex >= 0) {
			noteString(fn.nameStringIndex, `function ${functionIndex} nameStringIndex`);
		}
		for (const [instructionIndex, instruction] of fn.instructions.entries()) {
			const instructionPath = `function ${functionIndex} instruction ${instructionIndex} ${instruction.opcode}`;
			visitRuntimeConstantReferences(
				instruction,
				instructionPath,
				noteString,
				noteBigint,
				noteTemplate,
			);
			if (!isVmCallInstruction(instruction)) continue;
			for (const { name, operand } of vmValueOperandEntries(instruction)) {
				const decoded = decodeVmValueOperand(operand);
				if (decoded.kind === "string") {
					noteString(decoded.index, `${instructionPath}.${name}`);
				}
			}
		}
	}
	for (const [shapeIndex, shape] of definition.precompiledLiteralShapes.entries()) {
		visitRuntimeConstantReferences(
			shape,
			`precompiled literal shape ${shapeIndex}`,
			noteString,
			noteBigint,
			noteTemplate,
		);
	}
	compactLiteralTemplateSegments(
		definition.literalTemplateData,
		new Set(templates.keys()),
		"RuntimeImage literal-template",
		{
			string: (index, offset) => noteString(index, `literal template ${offset} string`),
			bigint: (index, offset) => noteBigint(index, `literal template ${offset} bigint`),
		},
	);
	return { strings, bigints, templates };
}

function visitRuntimeConstantIndices(
	value: unknown,
	note: (kind: "string" | "bigint" | "template", index: number) => void,
	key?: string,
): void {
	if (typeof value === "number") {
		if (RUNTIME_STRING_INDEX_KEYS.has(key ?? "")) {
			if (key !== "methodStringIndex" || value >= 0) note("string", value);
		} else if (key === "bigintIndex") note("bigint", value);
		else if (key === "templateOffset") note("template", value);
		return;
	}
	if (value === null || typeof value !== "object") return;
	if (Array.isArray(value)) {
		if (RUNTIME_STRING_INDEX_ARRAY_KEYS.has(key ?? "")) {
			for (const entry of value) {
				if (typeof entry !== "number") note("string", Number.NaN);
				else if ((key !== "cookedIndices" && key !== "keyIndices") || entry >= 0)
					note("string", entry);
			}
			return;
		}
		for (const entry of value) visitRuntimeConstantIndices(entry, note);
		return;
	}
	for (const [entryKey, entry] of Object.entries(value))
		visitRuntimeConstantIndices(entry, note, entryKey);
}

type RuntimeScalarStringIndexKey = (typeof RUNTIME_STRING_INDEX_KEY_NAMES)[number];
type RuntimeArrayStringIndexKey = (typeof RUNTIME_STRING_INDEX_ARRAY_KEY_NAMES)[number];
type RuntimeConstantIndexKey =
	| RuntimeScalarStringIndexKey
	| RuntimeArrayStringIndexKey
	| "bigintIndex"
	| "templateOffset";
type HasRuntimeConstantReference<Value> =
	Value extends ReadonlyArray<infer Element>
		? HasRuntimeConstantReference<Element>
		: Value extends object
			? true extends {
					[Key in keyof Value]-?: Key extends RuntimeConstantIndexKey
						? true
						: HasRuntimeConstantReference<Value[Key]>;
				}[keyof Value]
				? true
				: false
			: false;
type RuntimeConstantReferenceFields<Instruction> = {
	[Key in keyof Instruction]-?: Key extends RuntimeConstantIndexKey
		? Key
		: true extends HasRuntimeConstantReference<Instruction[Key]>
			? Key
			: never;
}[keyof Instruction];
type RuntimeConstantFieldKind<Key> = Key extends "bigintIndex"
	? "bigint"
	: Key extends "templateOffset"
		? "template"
		: Key extends "methodStringIndex"
			? "optional-string"
			: Key extends "cookedIndices" | "keyIndices"
				? "optional-strings"
				: Key extends RuntimeArrayStringIndexKey
					? "strings"
					: Key extends RuntimeScalarStringIndexKey
						? "string"
						: "nested";
// New constant-bearing instruction fields must acquire a visit plan at compile time.
type RuntimeInstructionConstantSchema = {
	[
		Instruction in BytecodeInstruction as RuntimeConstantReferenceFields<Instruction> extends never
			? never
			: Instruction["opcode"]
	]: {
		[Key in RuntimeConstantReferenceFields<Instruction>]-?: RuntimeConstantFieldKind<Key>;
	};
};

const RUNTIME_INSTRUCTION_CONSTANT_SCHEMA = {
	CREATE_STRING: { stringIndex: "string" },
	CREATE_BIGINT: { bigintIndex: "bigint" },
	CREATE_OBJECT_SHAPED: { keyIndices: "optional-strings" },
	INSTANTIATE_LITERAL_TEMPLATE: { templateOffset: "template" },
	QUERY_STATIC_DATA: { templateOffset: "template" },
	CREATE_MODULE_NAMESPACE: { nameIndices: "strings" },
	CREATE_TEMPLATE_OBJECT: { cookedIndices: "optional-strings", rawIndices: "strings" },
	PREPARED_STRING_COMPARE: { stringIndex: "string" },
	GUARD_BASE_CONSTRUCTOR_LAYOUT: {
		keyStringIndices: "strings",
		methodStringIndex: "optional-string",
	},
	LOAD_PROPERTY_STATIC: { stringIndex: "string" },
	LOAD_PROPERTY_STATIC_ARRAY_LENGTH: { stringIndex: "string" },
	LOAD_PROPERTY_STATIC_KNOWN_OWN_SLOT: { stringIndex: "string" },
	LOAD_PROPERTY_STATIC_SHAPE_CASE: { stringIndex: "string" },
	STORE_PROPERTY_STATIC: { stringIndex: "string" },
	STORE_PROPERTY_STATIC_KNOWN_OWN_SLOT: { stringIndex: "string" },
	PROBE_READ: { stringIndex: "string" },
	LOAD_UNDECLARED: { nameStringIndex: "string" },
	LOAD_GLOBAL_PROPERTY: { nameStringIndex: "string" },
	STORE_GLOBAL_PROPERTY: { nameStringIndex: "string" },
	DECLARE_GLOBAL_LEXICAL: { nameStringIndex: "string" },
	GLOBAL_BINDING_QUERY: { nameStringIndex: "string" },
	INIT_GLOBAL_VARS: { nameStringIndices: "strings" },
	THROW_IF_TDZ: { nameStringIndex: "string" },
	WITH_GET: { nameStringIndex: "string" },
	WITH_RESOLVE_BASE: { nameStringIndex: "string" },
	WITH_SET: { nameStringIndex: "string" },
} as const satisfies RuntimeInstructionConstantSchema;

interface RuntimeConstantFieldPlan {
	readonly key: string;
	readonly kind:
		| "string"
		| "optional-string"
		| "strings"
		| "optional-strings"
		| "bigint"
		| "template"
		| "nested";
}

const RUNTIME_INSTRUCTION_CONSTANT_FIELDS = new Map<
	string,
	ReadonlyArray<RuntimeConstantFieldPlan>
>(
	Object.entries(RUNTIME_INSTRUCTION_CONSTANT_SCHEMA).map(
		([opcode, fields]) =>
			[opcode, Object.entries(fields).map(([key, kind]) => ({ key, kind }))] as const,
	),
);

type RuntimeInstructionCopyFields<Instruction> = Exclude<
	{
		[Key in keyof Instruction]-?: NonNullable<Instruction[Key]> extends object
			? Key
			: never;
	}[keyof Instruction],
	RuntimeConstantReferenceFields<Instruction>
>;
type RuntimeInstructionCopySchema = {
	[
		Instruction in BytecodeInstruction as RuntimeInstructionCopyFields<Instruction> extends never
			? never
			: Instruction["opcode"]
	]: {
		[Key in RuntimeInstructionCopyFields<Instruction>]-?: Key extends "arguments"
			? Instruction["opcode"] extends "CALL" | "CALL_KNOWN" | "CONSTRUCT"
				? "operands"
				: "copy-list"
			: NonNullable<Instruction[Key]> extends ReadonlyArray<number>
				? "copy-list"
				: "nested";
	};
};

// Compacted instructions retain independent mutable payloads, including fields without constants.
const RUNTIME_INSTRUCTION_COPY_SCHEMA = {
	CREATE_OBJECT_SHAPED: { valueRegisters: "copy-list" },
	CREATE_MODULE_NAMESPACE: { slots: "copy-list" },
	CALL: {
		guardedFunctionIndices: "copy-list",
		guardedMathCall: "nested",
		guardedBuiltinCall: "nested",
		arguments: "operands",
	},
	PRECISE_NUMBER_SUM: { arguments: "copy-list" },
	CONCAT_STRINGS: { arguments: "copy-list" },
	CALL_KNOWN: { arguments: "operands" },
	CONSTRUCT: { arguments: "operands" },
	LOAD_PROPERTY_STATIC_KNOWN_OWN_SLOT: { candidates: "nested" },
	STORE_PROPERTY_STATIC_KNOWN_OWN_SLOT: { candidates: "nested" },
	SELECT_SHAPE_CASE: { candidates: "nested" },
	LOAD_PROPERTY_STATIC_SHAPE_CASE: { slots: "copy-list" },
	CALL_REST_ARGUMENTS: { prefixArguments: "copy-list", sourceArguments: "copy-list" },
	CONSTRUCT_REST_ARGUMENTS: {
		prefixArguments: "copy-list",
		sourceArguments: "copy-list",
	},
	CALL_SPREAD_ITERABLE: { prefixArguments: "copy-list" },
	CREATE_ARRAY_FROM_ITERABLE: { prefixElements: "copy-list" },
	CONSTRUCT_SPREAD_ITERABLE: { prefixArguments: "copy-list" },
	CONSTRUCT_SUPER: { arguments: "copy-list" },
	CREATE_PRIVATE_NAMES: { capturedIndices: "copy-list" },
	INIT_PRIVATE_FIELDS: { keyRegisters: "copy-list" },
	COPY_DATA_PROPERTIES: { excluded: "copy-list" },
} as const satisfies RuntimeInstructionCopySchema;

const RUNTIME_INSTRUCTION_REMAP_FIELDS = new Map<
	string,
	ReadonlyArray<{
		readonly key: string;
		readonly kind: RuntimeConstantFieldPlan["kind"] | "copy-list" | "operands";
	}>
>(RUNTIME_INSTRUCTION_CONSTANT_FIELDS);
for (const [opcode, fields] of Object.entries(RUNTIME_INSTRUCTION_COPY_SCHEMA)) {
	RUNTIME_INSTRUCTION_REMAP_FIELDS.set(opcode, [
		...(RUNTIME_INSTRUCTION_REMAP_FIELDS.get(opcode) ?? []),
		...Object.entries(fields).map(([key, kind]) => ({ key, kind })),
	]);
}

export function visitRuntimeInstructionConstantIndices(
	instruction: BytecodeInstruction,
	note: (kind: "string" | "bigint" | "template", index: number) => void,
): void {
	const fields = RUNTIME_INSTRUCTION_CONSTANT_FIELDS.get(instruction.opcode);
	if (fields === undefined) return;
	const row = instruction as unknown as Record<string, unknown>;
	for (let fieldIndex = 0; fieldIndex < fields.length; fieldIndex++) {
		const field = fields[fieldIndex]!;
		if (!Object.hasOwn(row, field.key)) continue;
		const value = row[field.key];
		switch (field.kind) {
			case "string":
			case "bigint":
			case "template":
				if (typeof value === "number") note(field.kind, value);
				break;
			case "optional-string":
				if (typeof value === "number" && value >= 0) note("string", value);
				break;
			case "strings":
			case "optional-strings":
				if (!Array.isArray(value)) break;
				for (let index = 0; index < value.length; index++) {
					const entry: unknown = value[index];
					if (typeof entry !== "number") note("string", Number.NaN);
					else if (field.kind === "strings" || entry >= 0) note("string", entry);
				}
				break;
			case "nested":
				visitRuntimeConstantIndices(value, note, field.key);
				break;
		}
	}
}

function planRuntimeImageConstantRelocation(definition: RuntimeImage) {
	const liveStrings = new Set<number>();
	const liveBigints = new Set<number>();
	const liveTemplates = new Set<number>();
	const pools = {
		string: [liveStrings, definition.stringConstants.length],
		bigint: [liveBigints, definition.bigintConstants.length],
		template: [liveTemplates, definition.literalTemplateData.length],
	} as const;
	const note = (kind: "string" | "bigint" | "template", index: number): void => {
		const [live, length] = pools[kind];
		if (!Number.isSafeInteger(index) || index < 0 || index >= length) {
			runtimeConstantRetentionReasons(definition);
			throw new RangeError(`invalid RuntimeImage ${kind} index ${index}`);
		}
		live.add(index);
	};
	const noteOperand = (operand: number): void => {
		if (operand >= VM_VALUE_STRING_MIN && operand <= VM_VALUE_STRING_BASE)
			note("string", VM_VALUE_STRING_BASE - operand);
	};
	for (const fn of definition.functions) {
		if (fn.nameStringIndex >= 0) note("string", fn.nameStringIndex);
		for (const instruction of fn.instructions) {
			visitRuntimeInstructionConstantIndices(instruction, note);
			if (isVmCallInstruction(instruction))
				visitVmValueOperands(instruction, noteOperand);
		}
	}
	for (const shape of definition.precompiledLiteralShapes)
		visitRuntimeConstantIndices(shape, note);
	const templates = compactLiteralTemplateSegments(
		definition.literalTemplateData,
		liveTemplates,
		"RuntimeImage literal-template",
		{
			string: (index) => note("string", index),
			bigint: (index) => note("bigint", index),
		},
	);
	const stringPool = compactRuntimeConstantPool(
		definition.stringConstants,
		liveStrings,
		(value) => value.join(","),
	);
	const bigintPool = compactRuntimeConstantPool(
		definition.bigintConstants,
		liveBigints,
		(value) => value.toString(),
	);
	const stringOldToNew = stringPool.oldToNew;
	const bigintOldToNew = bigintPool.oldToNew;
	const changed =
		stringPool.values.length !== definition.stringConstants.length ||
		bigintPool.values.length !== definition.bigintConstants.length ||
		templates.data.length !== definition.literalTemplateData.length;
	return {
		changed,
		stringOldToNew,
		bigintOldToNew,
		templateOldToNew: templates.oldToNew,
		stringPool,
		bigintPool,
		templates,
	};
}

function relocateRuntimeConstantPools(
	definition: RuntimeImage,
	{
		stringPool,
		bigintPool,
		templates,
		stringOldToNew,
		bigintOldToNew,
	}: ReturnType<typeof planRuntimeImageConstantRelocation>,
): Pick<
	RuntimeImage,
	| "stringConstants"
	| "bigintConstants"
	| "literalTemplateData"
	| "precompiledLiteralShapes"
> {
	return {
		stringConstants: stringPool.values.map((value) => [...value]),
		bigintConstants: [...bigintPool.values],
		literalTemplateData: remapLiteralTemplateConstants(
			templates.data,
			[...new Set(templates.oldToNew.values())],
			"RuntimeImage literal-template",
			(index) =>
				remapRuntimeConstantRequired(stringOldToNew, index, "literal-template string"),
			(index) =>
				remapRuntimeConstantRequired(bigintOldToNew, index, "literal-template bigint"),
		),
		precompiledLiteralShapes: definition.precompiledLiteralShapes.map((shape) => ({
			...shape,
			keyStringIndices: shape.keyStringIndices.map((index) =>
				remapRuntimeConstantRequired(
					stringOldToNew,
					index,
					"precompiled literal shape keyStringIndices",
				),
			),
		})),
	};
}

export function compactRuntimeImageConstants(
	definition: RuntimeImage,
): RuntimeImageConstantCompactionResult {
	validateRuntimeImageMetadata(definition);
	const plan = planRuntimeImageConstantRelocation(definition);
	const {
		changed,
		stringOldToNew,
		bigintOldToNew,
		templateOldToNew,
		stringPool,
		bigintPool,
		templates,
	} = plan;
	// Reasons exist for diagnostics; compiling never needs to name each reference.
	let reasons: RuntimeConstantRetentionReasons | undefined;
	const retention = (): RuntimeConstantRetentionReasons =>
		(reasons ??= runtimeConstantRetentionReasons(definition));
	const report: RuntimeImageConstantRetentionReport = {
		strings: {
			originalCount: definition.stringConstants.length,
			retainedCount: stringPool.values.length,
			get entries() {
				return runtimeConstantRetentionEntries(retention().strings);
			},
		},
		bigints: {
			originalCount: definition.bigintConstants.length,
			retainedCount: bigintPool.values.length,
			get entries() {
				return runtimeConstantRetentionEntries(retention().bigints);
			},
		},
		literalTemplates: {
			originalWordCount: definition.literalTemplateData.length,
			retainedWordCount: templates.data.length,
			get entries() {
				return [...retention().templates.entries()]
					.sort(([left], [right]) => left - right)
					.map(([offset, reasons]) => ({ offset, reasons: [...reasons].sort() }));
			},
		},
	};
	const relocation = { changed, stringOldToNew, bigintOldToNew, templateOldToNew };
	if (!changed) return { runtime: definition, report, ...relocation };
	const runtime = {
		...definition,
		...relocateRuntimeConstantPools(definition, plan),
		functions: definition.functions.map((fn) =>
			relocateRuntimeFunctionConstants(fn, relocation, false),
		),
	};
	validateRuntimeImageMetadata(runtime);
	return { runtime, report, ...relocation };
}

const NO_CACHE_POSITIONS: ReadonlyMap<number, number> = new Map();

/**
 * Number each function's property caches by semantic site. Bodies read the indices by
 * instruction position in block order, so a body converts from plain rows.
 */
function buildPropertyCacheLayout(programs: ReadonlyArray<RuntimeImageSource>) {
	const origins: Array<Set<number>> = [];
	const meanings: Array<Map<number, string>> = [];
	// Per program and function: pairs of instruction position and site origin.
	const sites = programs.map(({ functions }) =>
		functions.map((): Array<number> | undefined => undefined),
	);
	for (const [programIndex, { functions }] of programs.entries()) {
		for (const [index, fn] of functions.entries()) {
			const functionOrigins = origins[fn.functionIndex] ?? new Set<number>();
			origins[fn.functionIndex] = functionOrigins;
			const byInstruction = new Map(
				fn.propertyCacheOrigins.map((site) => [site.instruction, site.coreInstruction]),
			);
			if (byInstruction.size !== fn.propertyCacheOrigins.length)
				throw new Error(
					`Duplicate property-cache instruction in function ${fn.functionIndex}`,
				);
			const functionMeanings = meanings[fn.functionIndex] ?? new Map<number, string>();
			meanings[fn.functionIndex] = functionMeanings;
			const programSites = sites[programIndex]!;
			const seen = new Set<number>();
			let position = -1;
			for (const { instructions } of fn.blocks) {
				for (const instruction of instructions) {
					position++;
					if (!targetInstructionUsesPropertyCache(instruction)) continue;
					const origin = byInstruction.get(instruction);
					if (
						origin === undefined ||
						!Number.isSafeInteger(origin) ||
						origin < 0 ||
						seen.has(origin)
					)
						throw new Error(
							`Invalid property-cache origin in function ${fn.functionIndex}`,
						);
					const meaning = JSON.stringify([
						instruction.type,
						"stringIndex" in instruction ? instruction.stringIndex : undefined,
						instruction.type === "guardBaseConstructorLayout"
							? [
									instruction.functionIndex,
									instruction.keyStringIndices,
									instruction.methodStringIndex,
									instruction.methodFunctionIndex,
								]
							: undefined,
					]);
					const previous = functionMeanings.get(origin);
					if (previous !== undefined && previous !== meaning)
						throw new Error("Runtime targets disagree on a shared property cache");
					functionMeanings.set(origin, meaning);
					seen.add(origin);
					functionOrigins.add(origin);
					(programSites[index] ??= []).push(position, origin);
				}
			}
			if (byInstruction.size !== seen.size)
				throw new Error(`Unused property-cache origin in function ${fn.functionIndex}`);
		}
	}
	// Static cache hits omit key checks, so seeding and both targets must share semantic site identities.
	const indices = origins.map(
		(origins) =>
			new Map([...origins].sort((a, b) => a - b).map((origin, index) => [origin, index])),
	);
	return {
		indexByPosition: programs.map(({ functions }, programIndex) =>
			functions.map((fn, index): ReadonlyMap<number, number> => {
				const functionSites = sites[programIndex]![index];
				if (functionSites === undefined) return NO_CACHE_POSITIONS;
				const functionIndices = indices[fn.functionIndex]!;
				const byPosition = new Map<number, number>();
				for (let site = 0; site < functionSites.length; site += 2)
					byPosition.set(
						functionSites[site]!,
						functionIndices.get(functionSites[site + 1]!)!,
					);
				return byPosition;
			}),
		),
		counts: origins.map((origins) => origins.size),
	};
}

interface VmKnownShapeOrigin {
	readonly keyIndices: ReadonlyArray<number>;
	readonly shapeCacheIndex: number;
}

interface VmKnownShapeLayout {
	readonly origins: ReadonlyArray<ReadonlyMap<number, VmKnownShapeOrigin>>;
	/** Per program and function: shape cache index by literal instruction position. */
	readonly cacheIndexByPosition: ReadonlyArray<
		ReadonlyArray<ReadonlyMap<number, number>>
	>;
	readonly literalShapeCounts: ReadonlyArray<number>;
	readonly precompiledLiteralShapes: ReadonlyArray<VmPrecompiledLiteralShape>;
}

function isShapedLiteral(
	instruction: CompilerInstruction,
): instruction is Extract<
	CompilerInstruction,
	{ type: "createObjectShaped" | "createObjectWithStaticKeys" }
> {
	return (
		instruction.type === "createObjectShaped" ||
		instruction.type === "createObjectWithStaticKeys"
	);
}

function buildKnownShapeLayout(
	programs: ReadonlyArray<RuntimeImageSource>,
): VmKnownShapeLayout {
	const origins: Array<Map<number, VmKnownShapeOrigin>> = [];
	const literalShapeCounts: Array<number> = [];
	const referencedOrigins = new Set<string>();
	// Per program and function: block-order position of each shaped literal.
	const literalPositions = programs.map(({ functions }) =>
		functions.map((): Map<CompilerInstruction, number> | undefined => undefined),
	);
	for (const [programIndex, { functions }] of programs.entries()) {
		for (const [index, fn] of functions.entries()) {
			const programPositions = literalPositions[programIndex]!;
			let position = -1;
			for (const block of fn.blocks) {
				for (const instruction of block.instructions) {
					position++;
					if (isShapedLiteral(instruction))
						(programPositions[index] ??= new Map()).set(instruction, position);
					const candidates =
						instruction.type === "selectShapeCase"
							? instruction.shapeCaseCandidates
							: (instruction.type === "loadPropertyStatic" ||
										instruction.type === "storePropertyStatic") &&
								  instruction.knownOwnSlot !== undefined
								? instruction.knownOwnSlot.candidates
								: [];
					for (const candidate of candidates) {
						referencedOrigins.add(
							`${candidate.shapeFunctionIndex}\0${candidate.shapeInstruction}`,
						);
					}
				}
			}
			const functionOrigins =
				origins[fn.functionIndex] ?? new Map<number, VmKnownShapeOrigin>();
			origins[fn.functionIndex] = functionOrigins;
			for (const safepoint of fn.gc.safepoints) {
				if (safepoint.kind !== "operation" || !isShapedLiteral(safepoint.instruction))
					continue;
				const keys =
					safepoint.instruction.type === "createObjectShaped"
						? safepoint.instruction.keyStringIndices
						: safepoint.instruction.keyIndices;
				const previous = functionOrigins.get(safepoint.coreInstruction);
				if (
					previous !== undefined &&
					(previous.keyIndices.length !== keys.length ||
						previous.keyIndices.some((key, index) => key !== keys[index]))
				) {
					throw new Error("Runtime targets disagree on a shared literal shape");
				}
				functionOrigins.set(safepoint.coreInstruction, {
					keyIndices: keys,
					shapeCacheIndex: -1,
				});
			}
		}
	}
	const precompiledLiteralShapes: Array<VmPrecompiledLiteralShape> = [];
	// Both targets share the function cache, so allocation identity must survive block scheduling.
	for (const [functionIndex, functionOrigins] of origins.entries()) {
		for (const [shapeCacheIndex, [coreInstruction, origin]] of [
			...functionOrigins.entries(),
		]
			.sort(([left], [right]) => left - right)
			.entries()) {
			functionOrigins.set(coreInstruction, { ...origin, shapeCacheIndex });
			if (referencedOrigins.has(`${functionIndex}\0${coreInstruction}`)) {
				if (origin.keyIndices.some((key) => key < 0))
					throw new Error("Mixed literal shape reached a string-only slot plan");
				precompiledLiteralShapes.push({
					functionIndex,
					shapeCacheIndex,
					keyStringIndices: origin.keyIndices,
				});
			}
		}
		literalShapeCounts[functionIndex] = functionOrigins.size;
	}
	const cacheIndexByPosition = programs.map(({ functions }, programIndex) =>
		functions.map((fn, index) => {
			const positions = literalPositions[programIndex]![index];
			let byPosition: Map<number, number> | undefined;
			const seen = new Set<number>();
			for (const safepoint of fn.gc.safepoints) {
				if (safepoint.kind !== "operation" || !isShapedLiteral(safepoint.instruction))
					continue;
				if (seen.has(safepoint.coreInstruction))
					throw new Error(
						`Duplicate shaped-literal origin ${fn.functionIndex}:${safepoint.coreInstruction}`,
					);
				seen.add(safepoint.coreInstruction);
				const position = positions?.get(safepoint.instruction);
				// Bodies convert only block instructions; a safepoint outside them names no cache.
				if (position !== undefined)
					(byPosition ??= new Map()).set(
						position,
						origins[fn.functionIndex]!.get(safepoint.coreInstruction)!.shapeCacheIndex,
					);
			}
			return byPosition ?? NO_CACHE_POSITIONS;
		}),
	);
	return {
		origins,
		cacheIndexByPosition,
		literalShapeCounts,
		precompiledLiteralShapes,
	};
}

/**
 * Run-length compress a function's per-instruction position ids into
 * (start_ip, pos_id) entries: a new entry only where the position changes. The
 * runtime resolves a frame's position by finding the last entry with
 * start_ip <= instruction_pointer. Shared by the C-literal emitter (emit-program-image)
 * and the wire serializer (program-image-codec); it lives here, alongside the VM
 * image types, so the self-hostable codec cone never imports emit-program-image
 * (which pulls node:path + the render-native-c native backend).
 */
export function compressPositions(
	positions: ReadonlyArray<number>,
): Array<{ startIp: number; posId: number }> {
	const runs: Array<{ startIp: number; posId: number }> = [];
	for (let ip = 0; ip < positions.length; ++ip) {
		const posId = positions[ip]!;
		if (runs.length === 0 || runs[runs.length - 1]!.posId !== posId) {
			runs.push({ startIp: ip, posId });
		}
	}
	return runs;
}

/**
 * The position-table entry that compiled code publishes for each source position
 * id of `fn`, so generated C names only function-local indices. Native bodies are
 * lowered separately from `fn` but from the same Core instructions, so they reuse
 * its positions.
 */
export function positionTableEntries(
	fn: Pick<BytecodeFunction, "positions">,
): ReadonlyMap<number, number> {
	const entries = new Map<number, number>();
	for (const [entry, { posId }] of compressPositions(fn.positions).entries())
		if (posId >= 0 && !entries.has(posId)) entries.set(posId, entry);
	return entries;
}

export interface RuntimeFunctionLoweringPlan {
	readonly bytecode: BytecodeFunction;
	readonly blockStartIps: ReadonlyMap<number, number>;
	readonly instructionIndexByTargetInstruction: ReadonlyMap<CompilerInstruction, number>;
}

function retainExecutionSourcePositions(
	program: RuntimeImageSource,
	functions: ReadonlyArray<BytecodeFunction>,
): RuntimeImage["sourcePositions"] {
	const retained = new Set<number>();
	const retain = (positionId: number): void => {
		if (retained.has(positionId)) return;
		const position = program.core.sourcePositions[positionId];
		if (position === undefined) {
			throw new RangeError(`invalid Execution source position ${positionId}`);
		}
		retained.add(positionId);
		if (position.callerPosId !== undefined) retain(position.callerPosId);
	};
	const positionTables = new Set(functions.map((fn) => fn.positions));
	for (const positions of positionTables) {
		for (const positionId of positions) {
			if (positionId >= 0) retain(positionId);
		}
	}
	const retainedIds = [...retained].sort((left, right) => left - right);
	const relocatedIds = new Map(
		retainedIds.map((positionId, index) => [positionId, index]),
	);
	for (const positions of positionTables) {
		for (let ip = 0; ip < positions.length; ip++) {
			const positionId = positions[ip]!;
			if (positionId < 0) {
				positions[ip] = -1;
				continue;
			}
			const relocated = relocatedIds.get(positionId);
			if (relocated === undefined) {
				throw new RangeError(`unretained Execution source position ${positionId}`);
			}
			positions[ip] = relocated;
		}
	}
	return retainedIds.map((positionId) => {
		const position = program.core.sourcePositions[positionId]!;
		const callerPosId =
			position.callerPosId === undefined
				? undefined
				: relocatedIds.get(position.callerPosId);
		if (position.callerPosId !== undefined && callerPosId === undefined) {
			throw new RangeError(
				`unretained Execution caller position ${position.callerPosId}`,
			);
		}
		return {
			line: position.line,
			column: position.column,
			...(position.inlinedFunctionIndex === undefined
				? {}
				: {
						inlinedFunctionIndex: executionFunctionIndex(
							program.functionMap,
							position.inlinedFunctionIndex,
						),
					}),
			...(callerPosId === undefined ? {} : { callerPosId }),
		};
	});
}

export type RuntimeImageSource = Omit<ExecutionProgram, "core"> & {
	readonly core: Pick<
		ExecutionProgram["core"],
		| "stringConstants"
		| "bigintConstants"
		| "literalTemplateData"
		| "sourcePositions"
		| "globalCount"
	>;
};

/** One target body's conversion inputs, with caches keyed by instruction position in block order. */
interface RuntimeImageBodyRow {
	readonly fileIndex: number;
	readonly literalShapeCount: number;
	readonly propertyIcCount: number;
	readonly shapeCacheIndexByPosition: ReadonlyMap<number, number>;
	readonly propertyCacheIndexByPosition: ReadonlyMap<number, number>;
}

/**
 * One family's conversion inputs: its portable function and, when the native target
 * lowered separately, its native function. Plain data, so a family converts wherever
 * its inputs are sent.
 */
interface RuntimeImageFamilyInput {
	readonly runtime: RuntimeImageFamilyTarget | undefined;
	readonly native: RuntimeImageFamilyTarget | undefined;
}

interface RuntimeImageFamilyTarget {
	readonly fn: ExecutionFunction;
	readonly row: RuntimeImageBodyRow;
}

/** What every family's conversion reads, complete before the first job. */
interface RuntimeImageSharedTables {
	readonly stringConstants: ReadonlyArray<ReadonlyArray<number>>;
	/** Literal shape origins of every function, which known-shape candidates name. */
	readonly knownShapeOrigins: ReadonlyArray<ReadonlyMap<number, VmKnownShapeOrigin>>;
}

interface RuntimeImageFamilyBodies<T> {
	readonly runtime: BytecodeFunction | undefined;
	readonly runtimeColumns: RuntimeBodyColumns | undefined;
	readonly instructionIps: ReadonlyMap<CompilerInstruction, number> | undefined;
	readonly native: { readonly body: BytecodeFunction; readonly plan: T } | undefined;
}

/**
 * Build the native plan while its function's IP index and original constant IDs
 * are available. The callback borrows the index and returns a product referring
 * to the body, which this builder relocates before publication.
 *
 * The owner numbers files, shapes and property caches over all programs first. Each
 * family then converts in a job that reads only its own rows and the shared tables,
 * and the owner joins the bodies in function order. Constant relocation is planned
 * over the joined image and applied per family in a second job round.
 */
export function buildVerifiedRuntimeProducts<T>(
	program: RuntimeImageSource,
	native?: {
		readonly program: RuntimeImageSource;
		readonly lower: (fn: ExecutionFunction, plan: RuntimeFunctionLoweringPlan) => T;
	},
	trackInstructions = false,
	familySchedule: CoreTargetFamilySchedule = serialCoreTargetFamilySchedule,
) {
	const { core, context } = program;
	if (
		native !== undefined &&
		(native.program.core !== core || native.program.context !== context)
	)
		throw new Error("Runtime targets must share the same Core compilation");
	const sharedTarget = native?.program === program;
	const programs =
		native === undefined || sharedTarget ? [program] : [program, native.program];
	const files: Array<string> = [];
	const fileToIndex = new Map<string, number>();
	for (const { functions } of programs)
		for (const { sourcePath } of functions)
			if (!fileToIndex.has(sourcePath))
				fileToIndex.set(sourcePath, files.push(sourcePath) - 1);
	const layout = buildKnownShapeLayout(programs);
	const propertyCaches = buildPropertyCacheLayout(programs);
	const target = (
		programIndex: number,
		index: number,
	): RuntimeImageFamilyTarget | undefined => {
		const fn = programs[programIndex]?.functions[index];
		return fn === undefined
			? undefined
			: {
					fn,
					row: {
						fileIndex: fileToIndex.get(fn.sourcePath)!,
						literalShapeCount: layout.literalShapeCounts[fn.functionIndex]!,
						propertyIcCount: propertyCaches.counts[fn.functionIndex]!,
						shapeCacheIndexByPosition: layout.cacheIndexByPosition[programIndex]![index]!,
						propertyCacheIndexByPosition:
							propertyCaches.indexByPosition[programIndex]![index]!,
					},
				};
	};
	const families = Array.from(
		{ length: Math.max(...programs.map(({ functions }) => functions.length)) },
		(_, index): RuntimeImageFamilyInput => ({
			runtime: target(0, index),
			native: target(1, index),
		}),
	);
	const shared: RuntimeImageSharedTables = Object.freeze({
		stringConstants: core.stringConstants,
		knownShapeOrigins: layout.origins,
	});
	// Profiles read the identity-keyed instruction sites and return instruction IPs by
	// identity, so their families convert on the owner in function order.
	const schedule = trackInstructions ? serialCoreTargetFamilySchedule : familySchedule;
	const converted = schedule.run(families.length, (index) =>
		convertRuntimeImageFamily(
			families[index]!,
			shared,
			native?.lower,
			sharedTarget,
			trackInstructions,
		),
	);
	const instructionIps: Array<ReadonlyMap<CompilerInstruction, number>> = [];
	const nativeFunctions: Array<T> = [];
	const nativeBodies: Array<BytecodeFunction> = [];
	const runtimeFunctions: Array<BytecodeFunction> = [];
	const runtimeColumns: Array<RuntimeBodyColumns | undefined> = [];
	for (const [index, family] of converted.entries()) {
		const input = families[index]!;
		if (
			family === undefined ||
			(family.runtime === undefined) !== (input.runtime === undefined) ||
			(family.native === undefined) !==
				(native === undefined ||
					(sharedTarget ? input.runtime : input.native) === undefined)
		)
			throw new Error(`Runtime image family ${index} did not convert every target`);
		if (family.runtime !== undefined) {
			runtimeFunctions.push(family.runtime);
			runtimeColumns.push(family.runtimeColumns);
		}
		if (family.instructionIps !== undefined) instructionIps.push(family.instructionIps);
		if (family.native !== undefined) {
			nativeBodies.push(family.native.body);
			nativeFunctions.push(family.native.plan);
		}
	}
	// Portable cleanup replaces positions and control transfers. A shared native
	// body keeps its original control flow and must relocate positions independently.
	const functions = [...runtimeFunctions, ...nativeBodies];
	const nativeProgram = sharedTarget ? program : native?.program;
	const executedFunctions = [
		...runtimeFunctions.filter(
			(_, index) => program.functions[index]!.unreachable !== true,
		),
		...nativeBodies.filter(
			(_, index) => nativeProgram!.functions[index]!.unreachable !== true,
		),
	];
	const sourcePositions = retainExecutionSourcePositions(program, functions);
	const enginePolicy = {
		regexp: context.facts.world.ecmaFeatures.regexp,
		eval: context.facts.world.eval === "runtime",
	};
	const runtime: RuntimeImage = {
		entrypointPath: context.data.entrypointPath,
		...(context.data.moduleEntry ? { moduleEntry: true } : {}),
		...(enginePolicy.regexp && enginePolicy.eval ? {} : { enginePolicy }),
		functionCount: functions.length,
		functions,
		stringConstants: core.stringConstants.map((units) => [...units]),
		bigintConstants: [...core.bigintConstants],
		literalTemplateData: copyLiteralTemplateData(core.literalTemplateData),
		precompiledLiteralShapes: [...layout.precompiledLiteralShapes],
		globalCount: core.globalCount,
		cjsModuleFunctionIndices: context.data.cjsModuleFunctionIndices.map((coreFunction) =>
			executionFunctionIndex(program.functionMap, coreFunction),
		),
		sourceBuiltinProviders: (context.data.sourceBuiltinProviders ?? []).map(
			(provider) => ({
				id: provider.id,
				state: provider.state.map((entry) => ({
					name: JSON.stringify([entry.module, entry.kind, entry.name]),
					slot: entry.slot,
				})),
				imports: provider.imports.map((entry) => ({ ...entry })),
				functionIndex: executionFunctionIndex(
					program.functionMap,
					provider.functionIndex,
				),
			}),
		),
		hostInstalls: buildHostInstalls(context, executedFunctions),
		files,
		sourcePositions,
		...(context.data.moduleLinks === undefined
			? {}
			: {
					moduleLinks: {
						imports: context.data.moduleLinks.imports.map((link) => ({ ...link })),
						exports: context.data.moduleLinks.exports.map((link) => ({ ...link })),
					},
				}),
	};
	const plan = planRuntimeImageConstantRelocation(runtime);
	const { changed, stringOldToNew, bigintOldToNew, templateOldToNew } = plan;
	const relocation = { changed, stringOldToNew, bigintOldToNew, templateOldToNew };
	if (changed) {
		// Shape proofs name exact string IDs. Deduplication could hide a mismatch.
		if (stringOldToNew.size !== plan.stringPool.values.length)
			validateVmShapeCases(runtime);
		schedule.run(converted.length, (index) => {
			const {
				runtime: body,
				runtimeColumns: columns,
				native: nativeFamily,
			} = converted[index]!;
			if (nativeFamily !== undefined) {
				// A native overlay over the portable target can borrow its instructions.
				// Detach those before relocating the portable body in place.
				if (sharedTarget)
					Object.assign(
						nativeFamily.body,
						relocateRuntimeFunctionConstants(nativeFamily.body, relocation, false),
					);
				else relocateRuntimeFunctionConstants(nativeFamily.body, relocation, true);
			}
			if (body !== undefined) relocateRuntimeFunctionConstants(body, relocation, true);
			if (columns !== undefined) relocateRuntimeBodyColumns(columns, relocation);
		});
		Object.assign(runtime, relocateRuntimeConstantPools(runtime, plan));
	}
	validateRuntimeImageMetadata(runtime);
	runtime.functionCount = runtimeFunctions.length;
	runtime.functions = runtimeFunctions;
	if (RUNTIME_BODY_COLUMNS) runtime.bodyColumns = runtimeColumns;
	for (const fn of runtimeFunctions)
		trustedVmSafepointRootMaps.set(fn, vmSafepointRootMapTrustFingerprint(fn));
	return { runtime, relocation, nativeFunctions, instructionIps };
}

/**
 * Experiment: conversion also encodes each portable body as wire columns, relocation
 * rewrites their constant operands, and the wire writer copies them. Off by default.
 */
const RUNTIME_BODY_COLUMNS = false;

/**
 * Convert one family to bytecode for both targets and build its native plan. Reads
 * only the family's input and the shared tables and writes only the bodies it returns.
 */
function convertRuntimeImageFamily<T>(
	{ runtime, native }: RuntimeImageFamilyInput,
	shared: RuntimeImageSharedTables,
	lowerNative:
		| ((fn: ExecutionFunction, plan: RuntimeFunctionLoweringPlan) => T)
		| undefined,
	sharedTarget: boolean,
	trackInstructions: boolean,
): RuntimeImageFamilyBodies<T> {
	let nativeFamily: RuntimeImageFamilyBodies<T>["native"];
	let runtimeBody: BytecodeFunction | undefined;
	let runtimeColumns: RuntimeBodyColumns | undefined;
	let instructionIps: ReadonlyMap<CompilerInstruction, number> | undefined;
	if (runtime !== undefined) {
		const plan = lowerExecutionFunctionToBytecode(
			runtime.fn,
			runtime.row,
			shared,
			trackInstructions || sharedTarget,
		);
		if (sharedTarget) {
			const body = { ...plan.bytecode };
			nativeFamily = {
				body,
				plan: lowerNative!(runtime.fn, { ...plan, bytecode: body }),
			};
		}
		materializePortableSuspensionCleanup(
			runtime.fn,
			plan.bytecode,
			plan.instructionIndexByTargetInstruction,
			trackInstructions,
		);
		runtimeBody = plan.bytecode;
		if (RUNTIME_BODY_COLUMNS) runtimeColumns = encodeRuntimeBodyColumns(runtimeBody);
		if (trackInstructions) instructionIps = plan.instructionIndexByTargetInstruction;
	}
	if (native !== undefined) {
		const plan = lowerExecutionFunctionToBytecode(native.fn, native.row, shared, true);
		nativeFamily = { body: plan.bytecode, plan: lowerNative!(native.fn, plan) };
	}
	return { runtime: runtimeBody, runtimeColumns, instructionIps, native: nativeFamily };
}

/** Portable images cannot rely on trusted root maps to expire dead suspended temporaries. */
function materializePortableSuspensionCleanup(
	fn: ExecutionFunction,
	bytecode: BytecodeFunction,
	instructionIps: Map<CompilerInstruction, number>,
	trackInstructions: boolean,
): void {
	if (!fn.isAsync && !fn.isGenerator) return;
	const suspensions = new Set(
		fn.blocks.flatMap(({ instructions }) =>
			instructions.filter(({ type }) => type === "await" || type === "yield"),
		),
	);
	const roots = executionSafepointRoots(fn, suspensions);
	const traced = fn.registerRepresentations.flatMap((representation, register) =>
		representation === "boxed" || representation === "string" ? [register] : [],
	);
	const clears = new Map<number, ReadonlyArray<number>>();
	for (const instruction of suspensions) {
		const incoming = new Set(roots.get(instruction)!.incomingRootRegisters);
		const dead = traced.filter((register) => !incoming.has(register));
		if (dead.length > 0) clears.set(instructionIps.get(instruction)!, dead);
	}
	if (clears.size === 0) return;
	const entryIps: Array<number> = [];
	const operationIps: Array<number> = [];
	let next = 0;
	for (let ip = 0; ip < bytecode.instructions.length; ip++) {
		entryIps.push(next);
		next += clears.get(ip)?.length ?? 0;
		operationIps.push(next++);
	}
	entryIps.push(next);
	const entryIp = (ip: number): number => entryIps[ip]!;
	const operationIp = (ip: number): number => operationIps[ip]!;
	const instructions: Array<BytecodeInstruction> = [];
	const positions: Array<number> = [];
	for (const [ip, original] of bytecode.instructions.entries()) {
		for (const dst of clears.get(ip) ?? []) {
			instructions.push({ opcode: "CREATE_UNDEFINED", dst });
			if (bytecode.positions.length > 0) positions.push(-1);
		}
		const instruction =
			"targetIp" in original
				? { ...original, targetIp: entryIp(original.targetIp) }
				: original.opcode === "TRY_BEGIN"
					? { ...original, handlerIp: entryIp(original.handlerIp) }
					: original;
		instructions.push(instruction);
		if (bytecode.positions.length > 0) positions.push(bytecode.positions[ip]!);
	}
	Object.assign(bytecode, {
		instructions,
		positions,
		handlers: bytecode.handlers.map((handler) => ({
			startIp: entryIp(handler.startIp),
			endIp: entryIp(handler.endIp),
			handlerIp: entryIp(handler.handlerIp),
		})),
		...(bytecode.gcSafepoints === undefined
			? {}
			: {
					gcSafepoints: bytecode.gcSafepoints.map((row) => ({
						...row,
						instructionIp: operationIp(row.instructionIp),
					})),
				}),
	});
	if (trackInstructions) {
		for (const [instruction, ip] of instructionIps)
			instructionIps.set(instruction, operationIp(ip));
	}
}

export function lowerExecutionToRuntimeImage(program: ExecutionProgram): RuntimeImage {
	if (verificationEnabled()) verifyExecutionProgram(program);
	return compactRuntimeCaptureStorage(
		buildVerifiedRuntimeProducts(program).runtime,
		program.context,
	);
}

/**
 * The installers and slots the image's code can read. `functions` holds only bodies
 * some running code can create: a body kept as an inlining or guard source never
 * runs, so its reads must not link a host component.
 */
function buildHostInstalls(
	context: CoreCompilationContext,
	functions: ReadonlyArray<BytecodeFunction>,
): RuntimeImage["hostInstalls"] {
	// Only a linked multi-image build publishes module exports. A later image may read
	// a published slot, so a re-exported host export stays installed there; a
	// whole-program image keeps only the slots its own code reads.
	const readGlobalSlots = new Set<number>(
		(context.data.moduleLinks?.exports ?? []).flatMap((link) =>
			link.kind === "binding" ? [link.slot] : [],
		),
	);
	let usesDisposalCapability = false;
	for (const fn of functions) {
		for (const instruction of fn.instructions) {
			if (instruction.opcode === "LOAD_GLOBAL") {
				readGlobalSlots.add(instruction.index);
			} else if (instruction.opcode === "CREATE_MODULE_NAMESPACE") {
				for (const slot of instruction.slots) {
					readGlobalSlots.add(slot);
				}
			} else if (instruction.opcode === "CREATE_TEMPLATE_OBJECT") {
				readGlobalSlots.add(instruction.cacheSlot);
			} else if (
				instruction.opcode === "LOAD_INTRINSIC" &&
				instruction.intrinsic === "__newDisposeCapability"
			) {
				usesDisposalCapability = true;
			}
		}
	}

	const deferredSlots = coreDeferredHostSlots(context.data);
	const manifest: RuntimeImage["hostInstalls"] = [];
	const installFor = (installer: string) => {
		let install = manifest.find((entry) => entry.installer === installer);
		if (!install) {
			install = { installer, exports: [] };
			manifest.push(install);
		}
		return install;
	};
	const retained = context.data.retainedHostInstallers;
	const memberNames = context.data.builtinMemberNames;
	// A closed source that never names a FileHandle stream method links none of the
	// stream modules those methods reach.
	const fileHandleStreams =
		memberNames === undefined ||
		FILE_HANDLE_STREAM_MEMBERS.some((name) => memberNames.includes(name));
	for (const hostModule of context.data.hostInstallCandidates) {
		const usedExports: RuntimeImage["hostInstalls"][number]["exports"] = [];
		for (const entry of hostModule.exports) {
			if (readGlobalSlots.has(entry.slot) && !deferredSlots.has(entry.slot)) {
				usedExports.push(entry);
			}
		}
		if (usedExports.length === 0) continue;
		let installer = hostModule.installer;
		if (!hostModule.requiresCompleteModule && !retained.includes(installer)) {
			if (hostModule.selectiveInstaller !== undefined)
				installer = hostModule.selectiveInstaller;
			else if (
				installer === NODE_FS_INSTALLER &&
				usedExports.every(({ name }) => !NODE_FS_FULL_EXPORTS.has(name))
			)
				installer = NODE_FS_NAMED_INSTALLER;
			else if (installer === NODE_FS_PROMISES_INSTALLER && !fileHandleStreams)
				installer = NODE_FS_PROMISES_CORE_INSTALLER;
		}
		// The full fs installer initializes EventEmitter through node:stream.
		if (
			installer === NODE_FS_NAMED_INSTALLER &&
			usedExports.some(({ name }) => name === "watch" || name === "watchFile")
		) {
			installFor(hostInstallerSymbol("node:events"));
		}
		installFor(installer).exports.push(...usedExports);
	}

	const usesNode =
		retained.some(installerUsesNodePersonality) ||
		manifest.some(({ installer }) => installerUsesNodePersonality(installer));
	const usesHost =
		usesNode ||
		retained.some(installerUsesHostPersonality) ||
		manifest.some(({ installer }) => installerUsesHostPersonality(installer));
	if (usesHost) {
		// The personality sets the host behavior the other installers build on.
		manifest.unshift({
			installer: usesNode ? NODE_PERSONALITY_INSTALLER : HOST_PERSONALITY_INSTALLER,
			exports: [],
		});
	}
	const usesProcessEnv = retained.includes(PROCESS_ENV_INSTALLER);
	if (usesNode || usesProcessEnv) installFor(NODE_ERROR_HOOKS_INSTALLER);

	const bufferModule = hostInstallerSymbol("node:buffer");
	const hasBufferModule =
		manifest.some(({ installer }) => installer === bufferModule) ||
		retained.includes(bufferModule);
	const world = context.facts.world;
	for (const installer of retained) {
		if (HOST_PERSONALITY_INSTALLERS.includes(installer)) continue;
		if (usesNode && installer === NODE_CONSOLE_HOOKS_INSTALLER) continue;
		if (installer === PROCESS_ENV_INSTALLER && usesNode) {
			installFor(PROCESS_INSTALLER_SYMBOL);
			continue;
		}
		if (hasBufferModule && installer === BUFFER_INSTALLER_SYMBOL) continue;
		// An eval-enabled runtime supplies both engines even to spliced wire
		// images, whose loaders don't run a host manifest.
		if (
			installer === REGEXP_INSTALLER &&
			(!world.ecmaFeatures.regexp || world.eval === "runtime")
		)
			continue;
		if (installer === UNICODE_NORMALIZATION_INSTALLER && world.eval === "runtime")
			continue;
		installFor(installer);
	}
	if (usesDisposalCapability) installFor(DISPOSABLE_STACK_INSTALLER);
	if (
		(usesNode || usesProcessEnv) &&
		!hasBufferModule &&
		!retained.includes(BUFFER_INSTALLER_SYMBOL) &&
		manifest.some(({ installer }) => installer === WEB_FETCH_INSTALLER)
	) {
		installFor(NODE_FETCH_BODY_BUFFER_INSTALLER);
	}
	const selected = new Set(manifest.map(({ installer }) => installer));
	if ([...selected].some((installer) => FETCH_MEMBER_PROVIDERS.has(installer)))
		installFor(WEB_FETCH_STREAMS_INSTALLER);
	const usesWorkerImages = WORKER_MESSAGING_INSTALLERS.some((installer) =>
		selected.has(installer),
	);
	if (
		(usesWorkerImages || selected.has("mal_host_install_web_basics")) &&
		manifest.some(({ installer }) => WEB_STREAM_PROVIDERS.has(installer))
	)
		installFor(WEB_STREAM_TRANSFER_INSTALLER);
	if (
		world.ecmaFeatures.regexp &&
		world.eval !== "runtime" &&
		(usesWorkerImages ||
			[
				NODE_BUILTIN_LOADER_INSTALLER,
				hostInstallerSymbol("node:util"),
				hostInstallerSymbol("node:util/types"),
				hostInstallerSymbol("node:sys"),
				hostInstallerSymbol("node:v8"),
			].some((installer) => selected.has(installer)))
	) {
		// Util compiles a matcher for terminal escapes; deserialization can rebuild a RegExp.
		installFor(REGEXP_INSTALLER);
	}

	// Native producers include Temporal epoch values and Node's clocks, Buffer,
	// stat results, crypto and deserializers. These can create BigInt without a source literal.
	if (
		usesNode ||
		selected.has(TEMPORAL_INSTALLER) ||
		retained.includes(BUFFER_INSTALLER_SYMBOL)
	)
		installFor(BIGINT_INSTALLER);
	if (
		selected.has(NODE_BUILTIN_LOADER_INSTALLER) ||
		usesWorkerImages ||
		[...selected].some((installer) => installer.startsWith("mal_ffi_install_"))
	) {
		for (const installer of INTRINSIC_INSTALLERS) installFor(installer);
	} else {
		// Stats and X509Certificate can construct Dates without a source read
		// of the constructor. The v8 deserializer can get a Date from bytes.
		if (
			[
				NODE_FS_INSTALLER,
				NODE_FS_NAMED_INSTALLER,
				NODE_FS_READ_STREAM_INSTALLER,
				NODE_FS_PROMISES_INSTALLER,
				NODE_FS_PROMISES_CORE_INSTALLER,
				hostInstallerSymbol("node:crypto"),
				hostInstallerSymbol("node:constants"),
				hostInstallerSymbol("node:v8"),
			].some((installer) => selected.has(installer))
		)
			installFor(DATE_INSTALLER);
		// Node uses collections for process flags and utility objects; clone
		// needs Map for its traversal and can materialize either collection.
		if (usesNode || selected.has("mal_host_install_web_basics")) {
			installFor(MAP_INSTALLER);
			installFor(SET_INSTALLER);
		}
		// Fetch bodies and Node's formatting and stream methods call JSON.
		if (
			usesNode ||
			selected.has(NODE_CONSOLE_HOOKS_INSTALLER) ||
			selected.has(WEB_FETCH_INSTALLER) ||
			selected.has("mal_host_install_web_fetch_client") ||
			selected.has("mal_host_install_maligator_internal_fetch") ||
			selected.has("mal_host_install_maligator_internal_http")
		)
			installFor(JSON_INSTALLER);
	}

	return manifest;
}

function lowerExecutionFunctionToBytecode(
	fn: ExecutionFunction,
	{
		fileIndex,
		literalShapeCount,
		propertyIcCount,
		shapeCacheIndexByPosition,
		propertyCacheIndexByPosition,
	}: RuntimeImageBodyRow,
	{ stringConstants, knownShapeOrigins }: RuntimeImageSharedTables,
	fullIndex: boolean,
) {
	// Compile-only reachability, source-position, and exception-range markers carry
	// no executable opcode, so block start IPs count only instructions that survive
	// flattening.
	const blockStartIps = new Map<number, number>();
	let nextInstructionPointer = 0;

	for (let i = 0; i < fn.blocks.length; ++i) {
		blockStartIps.set(i, nextInstructionPointer);
		for (const instruction of fn.blocks[i]!.instructions) {
			if (
				instruction.type !== "sourcePos" &&
				instruction.type !== "rootUse" &&
				instruction.type !== "tryBegin" &&
				instruction.type !== "tryEnd"
			) {
				nextInstructionPointer += 1;
			}
		}
	}

	const instructions: Array<BytecodeInstruction> =
		fn.omittedBody === true ? [{ opcode: "UNREACHABLE_METHOD" }] : [];
	let physicalLiteralShapeCount = 0;
	const handlers: Array<BytecodeExceptionHandler> = [];
	const openExceptionRanges: Array<{ startIp: number; handlerIp: number }> = [];
	const positions: Array<number> = fn.omittedBody === true ? [-1] : [];
	const instructionIndexByTargetInstruction = new Map<CompilerInstruction, number>();
	// Only native plans and profiling need IPs for ordinary instructions.
	if (!fullIndex) {
		for (const { instruction } of fn.gc.safepoints)
			instructionIndexByTargetInstruction.set(instruction, -1);
	}
	let currentPos = -1;
	let position = -1;
	for (const block of fn.blocks) {
		currentPos = block.sourcePosition ?? currentPos;
		for (const instruction of block.instructions) {
			position++;
			if (instruction.type === "sourcePos") {
				currentPos = instruction.pos;
				continue;
			}
			if (instruction.type === "rootUse") continue;
			if (instruction.type === "tryBegin") {
				const handlerIp = blockStartIps.get(instruction.blocks[0]);
				if (handlerIp === undefined) {
					throw new Error(`Unknown handler target block ${instruction.blocks[0]}`);
				}
				openExceptionRanges.push({ startIp: instructions.length, handlerIp });
				continue;
			}
			if (instruction.type === "tryEnd") {
				const range = openExceptionRanges.pop();
				if (range === undefined) {
					throw new Error(`Unbalanced try marker at instruction ${instructions.length}`);
				}
				handlers.push({ ...range, endIp: instructions.length });
				continue;
			}
			const instructionIndex = instructions.length;
			if (
				fullIndex ||
				instructionIndexByTargetInstruction.has(instruction) ||
				((fn.isAsync || fn.isGenerator) &&
					(instruction.type === "await" ||
						instruction.type === "yield" ||
						instruction.type === "return" ||
						instruction.type === "throw"))
			) {
				instructionIndexByTargetInstruction.set(instruction, instructionIndex);
			}
			let vmInstruction: BytecodeInstruction;
			if (instruction.type === "selectShapeCase") {
				const candidates = instruction.shapeCaseCandidates.map((candidate) => {
					const origin = knownShapeOrigins[candidate.shapeFunctionIndex]?.get(
						candidate.shapeInstruction,
					);
					if (origin === undefined) {
						throw new Error(
							`Invalid shape-case origin ${candidate.shapeFunctionIndex}:${candidate.shapeInstruction}`,
						);
					}
					return {
						shapeFunctionIndex: candidate.shapeFunctionIndex,
						shapeCacheIndex: origin.shapeCacheIndex,
					};
				});
				vmInstruction = {
					opcode: "SELECT_SHAPE_CASE",
					dst: instruction.registers[0],
					object: instruction.registers[1],
					candidates,
				};
			} else {
				vmInstruction = lowerInstructionToBytecodeInstruction(blockStartIps, instruction);
			}
			if (
				(instruction.type === "loadPropertyStatic" ||
					instruction.type === "storePropertyStatic") &&
				instruction.knownOwnSlot
			) {
				const candidates = instruction.knownOwnSlot.candidates.map((candidate) => {
					const { shapeFunctionIndex, shapeInstruction, slot } = candidate;
					const origin = knownShapeOrigins[shapeFunctionIndex]?.get(shapeInstruction);
					if (
						origin === undefined ||
						!Number.isInteger(slot) ||
						slot < 0 ||
						slot >= origin.keyIndices.length ||
						origin.keyIndices[slot] !== instruction.stringIndex
					) {
						throw new Error(
							`Invalid known-own-slot access origin ${shapeFunctionIndex}:${shapeInstruction}:${slot}`,
						);
					}
					return { shapeFunctionIndex, shapeCacheIndex: origin.shapeCacheIndex, slot };
				});
				vmInstruction =
					instruction.type === "loadPropertyStatic"
						? {
								opcode: "LOAD_PROPERTY_STATIC_KNOWN_OWN_SLOT",
								dst: instruction.registers[0],
								object: instruction.registers[1],
								stringIndex: instruction.stringIndex,
								icIndex: -1,
								candidates,
							}
						: {
								opcode: "STORE_PROPERTY_STATIC_KNOWN_OWN_SLOT",
								object: instruction.registers[0],
								value: instruction.registers[1],
								stringIndex: instruction.stringIndex,
								icIndex: -1,
								candidates,
							};
			}
			if (vmInstructionUsesPropertyCache(vmInstruction)) {
				vmInstruction.icIndex = propertyCacheIndexByPosition.get(position)!;
			} else if (vmInstruction.opcode === "CREATE_OBJECT_SHAPED") {
				const index = shapeCacheIndexByPosition.get(position);
				if (index === undefined)
					throw new Error(
						`Missing shaped-literal origin in function ${fn.functionIndex}`,
					);
				vmInstruction.shapeCacheIndex = index;
				physicalLiteralShapeCount++;
			}
			instructions.push(vmInstruction);
			positions.push(currentPos);
		}
	}
	if (openExceptionRanges.length > 0) {
		throw new Error("Unbalanced try marker at end of function");
	}
	if (physicalLiteralShapeCount > literalShapeCount) {
		throw new Error(`Literal shape cache underflow in function ${fn.functionIndex}`);
	}
	// Classified length/legacy index reads form an entry prefix. Frame creation
	// snapshots that prefix before parameter initialization and starts interpretation
	// after it. Fused static reads retain arguments for their lazy missing-index path.
	let argumentSnapshotCount = 0;
	while (
		instructions[argumentSnapshotCount]?.opcode === "LOAD_ARGUMENT_COUNT" ||
		instructions[argumentSnapshotCount]?.opcode === "LOAD_ARGUMENT"
	) {
		argumentSnapshotCount++;
	}
	const needsArguments =
		computeArgumentRetentionLimit({
			argumentSnapshotCount,
			instructions,
		}) >= 0;
	const argumentSnapshotPlan = buildArgumentSnapshotPlan({
		argumentSnapshotCount,
		instructions,
		parameterCount: fn.parameterCount,
		registerCount: fn.registerCount,
	});
	const frameExitInstructions = (
		fn.isGenerator || fn.isAsync
			? fn.blocks.flatMap(({ instructions: blockInstructions }) =>
					blockInstructions.filter(
						(instruction) =>
							instruction.type === "return" || instruction.type === "throw",
					),
				)
			: []
	) satisfies Array<CompilerInstruction>;
	const frameExitRoots = executionSafepointRoots(fn, new Set(frameExitInstructions));
	const portableSafepoints = [
		...fn.gc.safepoints.map(({ instruction, rootRegisters }) => ({
			instruction,
			rootRegisters,
		})),
		...frameExitInstructions.map((instruction) => ({
			instruction,
			rootRegisters: frameExitRoots.get(instruction)?.rootRegisters ?? [],
		})),
	];
	const gcSafepoints = portableSafepoints
		.map(({ instruction: targetInstruction, rootRegisters }) => {
			const instructionIp = instructionIndexByTargetInstruction.get(targetInstruction);
			if (instructionIp === undefined || instructionIp < 0) {
				throw new Error("Execution safepoint has no portable instruction");
			}
			const instruction = instructions[instructionIp]!;
			const clearRegisters = vmInstructionWriteRegisters(instruction)
				.filter(
					(register) =>
						rootRegisters.includes(register) &&
						!vmInstructionUsesRegister(instruction, register),
				)
				.sort((left, right) => left - right);
			return {
				instructionIp,
				rootRegisters: [...rootRegisters],
				...(clearRegisters.length === 0 ? {} : { clearRegisters }),
			};
		})
		.sort((left, right) => left.instructionIp - right.instructionIp);

	const bytecode: BytecodeFunction = {
		nameStringIndex:
			stringConstants[fn.nameStringIndex]!.length === 0 ? -1 : fn.nameStringIndex,
		isGenerator: fn.isGenerator,
		isAsync: fn.isAsync,
		parameterCount: fn.parameterCount,
		mappedArguments: fn.mappedArguments,
		mappedArgumentSlots: [...fn.mappedArgumentSlots],
		length: fn.length,
		registerCount: fn.registerCount,
		// The image codec omits an empty list, so the producer does too.
		...(gcSafepoints.length === 0 ? {} : { gcSafepoints }),
		capturedCount: fn.capturedCount,
		strict: fn.strict,
		needsArguments,
		argumentSnapshotCount,
		argumentSnapshotPlan,
		isDerivedConstructor: fn.isDerivedConstructor,
		isClassConstructor: fn.isClassConstructor,
		constructorSlotReserve: fn.constructorSlotReserve,
		hasPrototype: fn.hasPrototype,
		propertyIcCount,
		literalShapeCount,
		instructions,
		handlers,
		fileIndex,
		positions,
	};
	return {
		bytecode,
		blockStartIps,
		instructionIndexByTargetInstruction,
	};
}

function lowerInstructionToBytecodeInstruction(
	blockStartIps: Map<number, number>,
	instruction: CompilerInstruction,
): BytecodeInstruction {
	switch (instruction.type) {
		case "sourcePos":
			// Markers are consumed into `positions` and stripped before this point.
			throw new Error("sourcePos marker must be stripped before lowering");
		case "rootUse":
			throw new Error("rootUse marker must be stripped before lowering");
		case "move":
			return {
				opcode: "MOVE",
				dst: instruction.registers[0],
				src: instruction.registers[1],
			};
		case "return":
			return {
				opcode: "RETURN",
				value: instruction.registers[0],
			};
		case "jumpIf": {
			const targetIp = blockStartIps.get(instruction.blocks[0]);
			if (targetIp === undefined) {
				throw new Error(`Unknown jump target block ${instruction.blocks[0]}`);
			}

			return {
				opcode: "JUMP_IF",
				cond: instruction.registers[0],
				targetIp,
			};
		}
		case "jump": {
			const targetIp = blockStartIps.get(instruction.blocks[0]);
			if (targetIp === undefined) {
				throw new Error(`Unknown jump target block ${instruction.blocks[0]}`);
			}

			return {
				opcode: "JUMP",
				targetIp,
			};
		}
		case "createNumber":
			return {
				opcode: "CREATE_NUMBER",
				dst: instruction.registers[0],
				value: instruction.value,
			};
		case "createF64":
			return {
				opcode: "CREATE_F64",
				dst: instruction.registers[0],
				value: instruction.value,
			};
		case "createBoolean":
			return {
				opcode: "CREATE_BOOLEAN",
				dst: instruction.registers[0],
				value: instruction.value,
			};
		case "createString":
			return {
				opcode: "CREATE_STRING",
				dst: instruction.registers[0],
				stringIndex: instruction.stringIndex,
			};
		case "createBigint":
			return {
				opcode: "CREATE_BIGINT",
				dst: instruction.registers[0],
				bigintIndex: instruction.bigintIndex,
			};
		case "createObject":
			return {
				opcode: "CREATE_OBJECT",
				dst: instruction.registers[0],
				reserveSource:
					instruction.slotReserve === undefined ? -1 : instruction.registers[1]!,
				slotReserve: instruction.slotReserve ?? 0,
			};
		case "createBaseConstructReceiver":
			return {
				opcode: "CREATE_BASE_CONSTRUCT_RECEIVER",
				dst: instruction.registers[0],
				newTarget: instruction.registers[1],
				constructorSlotReserve: instruction.constructorSlotReserve,
			};
		case "createObjectShaped":
		case "createObjectWithStaticKeys":
			return {
				opcode: "CREATE_OBJECT_SHAPED",
				dst: instruction.registers[0],
				count: instruction.registers.length - 1,
				keyIndices:
					instruction.type === "createObjectShaped"
						? instruction.keyStringIndices
						: instruction.keyIndices,
				valueRegisters: instruction.registers.slice(1),
				shapeCacheIndex: -1,
			};
		case "createArray": {
			return {
				opcode: "CREATE_ARRAY",
				dst: instruction.registers[0],
				length: instruction.length,
			};
		}
		case "createArrayFromIterable":
			return {
				opcode: "CREATE_ARRAY_FROM_ITERABLE",
				dst: instruction.registers[0],
				src: instruction.registers[1],
				reserve: instruction.reserve ?? 0,
				prefixElements: instruction.registers.slice(2),
			};
		case "instantiateLiteralTemplate":
			return {
				opcode: "INSTANTIATE_LITERAL_TEMPLATE",
				dst: instruction.registers[0],
				templateOffset: instruction.templateOffset,
				...(instruction.cacheSlot === undefined
					? {}
					: { cacheSlot: instruction.cacheSlot }),
			};
		case "getOwnDescriptorValue":
			return {
				opcode: "GET_OWN_DESCRIPTOR_VALUE",
				dst: instruction.registers[0],
				object: instruction.registers[1],
				key: instruction.registers[2],
				optional: instruction.optional,
			};
		case "queryStaticData":
			return {
				opcode: "QUERY_STATIC_DATA",
				dst: instruction.registers[0],
				needle: instruction.registers[1],
				fromIndex: instruction.registers[2],
				templateOffset: instruction.templateOffset,
				queryKind: instruction.queryKind,
			};
		case "createModuleNamespace":
			return {
				opcode: "CREATE_MODULE_NAMESPACE",
				cacheSlot: instruction.cacheSlot ?? -1,
				dst: instruction.registers[0],
				nameIndices: instruction.exports.map((entry) => entry.nameStringIndex),
				slots: instruction.exports.map((entry) => entry.slot),
			};
		case "createTemplateObject":
			return {
				opcode: "CREATE_TEMPLATE_OBJECT",
				dst: instruction.registers[0],
				cacheSlot: instruction.cacheSlot,
				cookedIndices: instruction.cookedIndices,
				rawIndices: instruction.rawIndices,
			};
		case "createUndefined":
			return {
				opcode: "CREATE_UNDEFINED",
				dst: instruction.registers[0],
			};
		case "createEmpty":
			return {
				opcode: "CREATE_EMPTY",
				dst: instruction.registers[0],
			};
		case "createNull":
			return {
				opcode: "CREATE_NULL",
				dst: instruction.registers[0],
			};
		case "createFunction":
			return {
				opcode: "CREATE_FUNCTION",
				dst: instruction.registers[0],
				functionIndex: instruction.functionIndex,
			};
		case "createArgumentsObject":
			return {
				opcode: "CREATE_ARGUMENTS_OBJECT",
				dst: instruction.registers[0],
			};
		case "loadArgumentCount":
			return {
				opcode: "LOAD_ARGUMENT_COUNT",
				dst: instruction.registers[0],
			};
		case "loadArgument":
			return {
				opcode: "LOAD_ARGUMENT",
				dst: instruction.registers[0],
				index: instruction.index,
			};
		case "loadDynamicArgument":
			return {
				opcode: "LOAD_DYNAMIC_ARGUMENT",
				dst: instruction.registers[0],
				key: instruction.registers[1],
			};
		case "loadStaticArgument":
			return {
				opcode: "LOAD_STATIC_ARGUMENT",
				dst: instruction.registers[0],
				direct: instruction.registers[2],
				fallback: instruction.registers[1],
				index: instruction.index,
			};
		case "loadThis":
			return {
				opcode: "LOAD_THIS",
				dst: instruction.registers[0],
			};
		case "baseConstructResult":
			return {
				opcode: "BASE_CONSTRUCT_RESULT",
				dst: instruction.registers[0],
				receiver: instruction.registers[1],
				value: instruction.registers[2],
			};
		case "loadNewTarget":
			return {
				opcode: "LOAD_NEW_TARGET",
				dst: instruction.registers[0],
			};
		case "guardFunctionIndex":
			return {
				opcode: "GUARD_FUNCTION_INDEX",
				dst: instruction.registers[0],
				callee: instruction.registers[1],
				functionIndex: instruction.functionIndex,
			};
		case "guardClosureEnvironment":
			return {
				opcode: "GUARD_CLOSURE_ENVIRONMENT",
				dst: instruction.registers[0],
				callee: instruction.registers[1],
				functionIndex: instruction.functionIndex,
				ownerFunctionIndex: instruction.ownerFunctionIndex,
			};
		case "guardBoundFunction":
			return {
				opcode: "GUARD_BOUND_FUNCTION",
				dst: instruction.registers[0],
				callee: instruction.registers[1],
				boundArgumentCount: instruction.boundArgumentCount,
			};
		case "loadBoundFunctionSlot":
			return {
				opcode: "LOAD_BOUND_FUNCTION_SLOT",
				dst: instruction.registers[0],
				callee: instruction.registers[1],
				slot: instruction.slot,
			};
		case "guardBaseConstructorLayout":
			return {
				opcode: "GUARD_BASE_CONSTRUCTOR_LAYOUT",
				dst: instruction.registers[0],
				callee: instruction.registers[1],
				functionIndex: instruction.functionIndex,
				keyStringIndices: [...instruction.keyStringIndices],
				methodStringIndex: instruction.methodStringIndex ?? -1,
				methodFunctionIndex: instruction.methodFunctionIndex ?? -1,
				icIndex: -1,
			};
		case "loadCallee":
			return {
				opcode: "LOAD_CALLEE",
				dst: instruction.registers[0],
			};
		case "call": {
			const knownCall = instruction.knownBuiltinCall;
			const knownOperation = knownCall?.operation;
			let guardedMathCall: VmGuardedMathCall | undefined;
			let guardedBuiltinCall: VmGuardedBuiltinCall | undefined;
			if (
				knownOperation !== undefined &&
				knownBuiltinCallProves(knownCall, knownOperation) &&
				knownCall?.identity.kind === "known" &&
				knownCall.identity.proof.obligations.some(({ kind }) => kind === "fallback")
			) {
				if (
					instruction.registers.length === 4 &&
					(VM_MATH_UNARY_NUMBER_OPERATIONS as ReadonlyArray<string>).includes(
						knownOperation,
					)
				) {
					guardedMathCall = {
						kind: "unary",
						operation: vmMathUnaryNumberOperation(knownOperation),
					};
				} else if (
					instruction.registers.length === 5 &&
					(VM_MATH_BINARY_NUMBER_OPERATIONS as ReadonlyArray<string>).includes(
						knownOperation,
					)
				) {
					guardedMathCall = {
						kind: "binary",
						operation: vmMathBinaryNumberOperation(knownOperation),
					};
				}
				if (
					(VM_GUARDED_BUILTIN_CALL_OPERATIONS as ReadonlyArray<string>).includes(
						knownOperation,
					) &&
					(knownOperation !== "Array.prototype.push" ||
						instruction.registers.length - 3 <= 4)
				) {
					guardedBuiltinCall = {
						operation: knownOperation as VmGuardedBuiltinCall["operation"],
					};
				}
			}
			return {
				opcode: "CALL",
				dst: instruction.registers[0],
				callee: encodeVmValueOperand(
					instruction.registers[1],
					instruction.immediateValues?.[1],
				),
				thisValue: encodeVmValueOperand(
					instruction.registers[2],
					instruction.immediateValues?.[2],
				),
				...(instruction.directFunctionIndex === undefined
					? {}
					: { exactFunctionIndex: instruction.directFunctionIndex }),
				...(instruction.guardedFunctionIndices === undefined
					? {}
					: { guardedFunctionIndices: [...instruction.guardedFunctionIndices] }),
				...(guardedMathCall === undefined ? {} : { guardedMathCall }),
				...(guardedBuiltinCall === undefined ? {} : { guardedBuiltinCall }),
				argumentCount: instruction.registers.length - 3,
				arguments: instruction.registers
					.slice(3)
					.map((register, index) =>
						encodeVmValueOperand(register, instruction.immediateValues?.[index + 3]),
					),
			};
		}
		case "mathUnaryNumber":
			return {
				opcode: "MATH_UNARY_NUMBER",
				dst: instruction.registers[0],
				src: instruction.registers[1],
				operation: vmMathUnaryNumberOperation(instruction.operation),
			};
		case "mathBinaryNumber":
			return {
				opcode: "MATH_BINARY_NUMBER",
				dst: instruction.registers[0],
				left: instruction.registers[1],
				right: instruction.registers[2],
				operation: vmMathBinaryNumberOperation(instruction.operation),
			};
		case "builtinError":
			return {
				opcode: "BUILTIN_ERROR",
				dst: instruction.registers[0],
				error: instruction.error,
			};
		case "preparedStringCompare":
			return {
				opcode: "PREPARED_STRING_COMPARE",
				dst: instruction.registers[0],
				left: instruction.registers[1],
				right: instruction.registers[2],
				stringIndex: instruction.stringIndex,
				options: instruction.options,
			};
		case "preciseNumberSum":
			return {
				opcode: "PRECISE_NUMBER_SUM",
				dst: instruction.registers[0],
				arguments: instruction.registers.slice(1),
			};
		case "stringConcatLength":
			return {
				opcode: "STRING_CONCAT_LENGTH",
				dst: instruction.registers[0],
				prefixLength: instruction.registers[1],
				part: instruction.registers[2],
				followingQuasiLength: instruction.followingQuasiLength,
			};
		case "concatStrings":
			return {
				opcode: "CONCAT_STRINGS",
				dst: instruction.registers[0],
				arguments: instruction.registers.slice(1),
			};
		case "callKnown":
			return {
				opcode: "CALL_KNOWN",
				dst: instruction.registers[0],
				thisValue: encodeVmValueOperand(
					instruction.registers[1],
					instruction.immediateValues?.[1],
				),
				argumentCount: instruction.registers.length - 2,
				arguments: instruction.registers
					.slice(2)
					.map((register, index) =>
						encodeVmValueOperand(register, instruction.immediateValues?.[index + 2]),
					),
				operation: instruction.operation,
				...(instruction.construct ? { construct: true } : {}),
				...(instruction.argumentMode === undefined
					? {}
					: { argumentMode: instruction.argumentMode }),
				...(instruction.specialized === undefined
					? {}
					: { specialized: instruction.specialized }),
			};
		case "construct":
			return {
				opcode: "CONSTRUCT",
				dst: instruction.registers[0],
				callee: encodeVmValueOperand(
					instruction.registers[1],
					instruction.immediateValues?.[1],
				),
				...(instruction.directFunctionIndex === undefined
					? {}
					: { exactFunctionIndex: instruction.directFunctionIndex }),
				argumentCount: instruction.registers.length - 2,
				arguments: instruction.registers
					.slice(2)
					.map((register, index) =>
						encodeVmValueOperand(register, instruction.immediateValues?.[index + 2]),
					),
			};
		case "throw":
			return {
				opcode: "THROW",
				value: instruction.registers[0],
			};
		case "catch":
			return {
				opcode: "CATCH",
				dst: instruction.registers[0],
			};
		case "tryBegin": {
			throw new Error("tryBegin marker must be stripped before lowering");
		}
		case "tryEnd":
			throw new Error("tryEnd marker must be stripped before lowering");
		case "generatorStart":
			return {
				opcode: "GENERATOR_START",
			};
		case "asyncStart":
			return {
				opcode: "ASYNC_START",
			};
		case "yield":
			if (instruction.terminal) {
				return {
					opcode: "TERMINAL_YIELD",
					yieldedSrc: instruction.registers[2],
				};
			}
			return {
				opcode: "YIELD",
				valueDst: instruction.registers[0],
				modeDst: instruction.registers[1],
				yieldedSrc: instruction.registers[2],
				delegatedResult: instruction.delegatedResult === true,
				awaitOperand: instruction.awaitOperand === true,
			};
		case "await":
			return {
				opcode: "AWAIT",
				valueDst: instruction.registers[0],
				modeDst: instruction.registers[1],
				awaitedSrc: instruction.registers[2],
			};
		case "awaitFulfilled":
			throw new Error("Successful await projection must lower to a move");
		case "loadPrimordial":
			return {
				opcode: "LOAD_PRIMORDIAL",
				dst: instruction.registers[0],
				nodeIndex: instruction.nodeIndex,
			};
		case "loadIntrinsic":
			return {
				opcode: "LOAD_INTRINSIC",
				dst: instruction.registers[0],
				intrinsic: instruction.intrinsic,
			};
		case "loadCaptured":
			return {
				opcode: "LOAD_CAPTURED",
				dst: instruction.registers[0],
				ownerFunctionIndex: getInstructionFunctionIndex({
					type: instruction.type,
					functionIndex: instruction.functionIndex,
				}),
				index: instruction.index,
			};
		case "storeCaptured":
			return {
				opcode: "STORE_CAPTURED",
				src: instruction.registers[0],
				ownerFunctionIndex: getInstructionFunctionIndex({
					type: instruction.type,
					functionIndex: instruction.functionIndex,
				}),
				index: instruction.index,
			};
		case "envPush":
			return {
				opcode: "ENV_PUSH",
				scopeId: instruction.scopeId,
				slotCount: instruction.slotCount,
			};
		case "envCopy":
			return {
				opcode: "ENV_COPY",
				scopeId: instruction.scopeId,
				slotCount: instruction.slotCount,
			};
		case "envPop":
			return { opcode: "ENV_POP" };
		case "envSave":
			return { opcode: "ENV_SAVE", dst: instruction.registers[0] };
		case "envRestore":
			return { opcode: "ENV_RESTORE", src: instruction.registers[0] };
		case "loadGlobalIndex":
			return {
				opcode: "LOAD_GLOBAL_INDEX",
				dst: instruction.registers[0],
				index: instruction.index,
			};
		case "loadGlobal":
			return {
				opcode: "LOAD_GLOBAL",
				dst: instruction.registers[0],
				index: instruction.index,
			};
		case "storeGlobal":
			return {
				opcode: "STORE_GLOBAL",
				src: instruction.registers[0],
				index: instruction.index,
			};
		case "loadProperty":
			return {
				opcode: "LOAD_PROPERTY",
				dst: instruction.registers[0],
				object: instruction.registers[1],
				key: instruction.registers[2],
				icIndex: -1,
			};
		case "loadPropertyStatic":
			return {
				opcode:
					instruction.exactArrayLength === true
						? "LOAD_PROPERTY_STATIC_ARRAY_LENGTH"
						: "LOAD_PROPERTY_STATIC",
				dst: instruction.registers[0],
				object: instruction.registers[1],
				stringIndex: instruction.stringIndex,
				icIndex: -1,
			};
		case "loadPropertyStaticShapeCase":
			return {
				opcode: "LOAD_PROPERTY_STATIC_SHAPE_CASE",
				dst: instruction.registers[0],
				object: instruction.registers[1],
				shapeCase: instruction.registers[2],
				stringIndex: instruction.stringIndex,
				icIndex: -1,
				slots: [...instruction.shapeCaseSlots],
			};
		case "selectShapeCase":
			throw new Error("selectShapeCase must resolve its shape origins before lowering");
		case "loadSuperProperty":
			return {
				opcode: "LOAD_SUPER_PROPERTY",
				icIndex: -1,
				dst: instruction.registers[0],
				object: instruction.registers[1],
				key: instruction.registers[2],
				receiver: instruction.registers[3],
			};
		case "storeProperty":
			return {
				opcode: "STORE_PROPERTY",
				object: instruction.registers[0],
				key: instruction.registers[1],
				value: instruction.registers[2],
				icIndex: -1,
			};
		case "storePropertyStatic":
			return {
				opcode: "STORE_PROPERTY_STATIC",
				object: instruction.registers[0],
				value: instruction.registers[1],
				stringIndex: instruction.stringIndex,
				icIndex: -1,
			};
		case "toPropertyKey":
			return {
				opcode: "TO_PROPERTY_KEY",
				dst: instruction.registers[0],
				object: instruction.registers[1],
				key: instruction.registers[2],
			};
		case "storeSuperProperty":
			return {
				opcode: "STORE_SUPER_PROPERTY",
				object: instruction.registers[0],
				key: instruction.registers[1],
				value: instruction.registers[2],
				receiver: instruction.registers[3],
			};
		case "loadPrototype":
			return {
				opcode: "LOAD_PROTOTYPE",
				dst: instruction.registers[0],
				object: instruction.registers[1],
			};
		case "getIterator":
			return {
				opcode: "GET_ITERATOR",
				iteratorDst: instruction.registers[0],
				nextDst: instruction.registers[1],
				source: instruction.registers[2],
			};
		case "getAsyncIterator":
			return {
				opcode: "GET_ASYNC_ITERATOR",
				iteratorDst: instruction.registers[0],
				nextDst: instruction.registers[1],
				source: instruction.registers[2],
			};
		case "iteratorNext":
			return {
				opcode: "ITERATOR_NEXT",
				resultDst: instruction.registers[0],
				iterator: instruction.registers[1],
				next: instruction.registers[2],
			};
		case "iteratorStep":
			return {
				opcode: "ITERATOR_STEP",
				valueDst: instruction.registers[0],
				doneDst: instruction.registers[1],
				iterator: instruction.registers[2],
				next: instruction.registers[3],
			};
		case "iteratorClose":
			return {
				opcode: "ITERATOR_CLOSE",
				iterator: instruction.registers[0],
				normal: instruction.normal === true,
			};
		case "forInKeys":
			return {
				opcode: "FOR_IN_KEYS",
				dst: instruction.registers[0],
				source: instruction.registers[1],
			};
		case "forInHas":
			return {
				opcode: "FOR_IN_HAS",
				dst: instruction.registers[0],
				object: instruction.registers[1],
				key: instruction.registers[2],
				keys: instruction.registers[3],
			};
		case "callSpread":
			return {
				opcode: "CALL_SPREAD",
				dst: instruction.registers[0],
				callee: instruction.registers[1],
				thisValue: instruction.registers[2],
				argumentsArray: instruction.registers[3],
			};
		case "callRestArguments":
		case "constructRestArguments":
			return {
				opcode:
					instruction.type === "constructRestArguments"
						? "CONSTRUCT_REST_ARGUMENTS"
						: "CALL_REST_ARGUMENTS",
				dst: instruction.registers[0],
				callee: instruction.registers[1],
				thisValue: instruction.registers[2],
				receiver: instruction.registers[3],
				startIndex: instruction.startIndex,
				apply: instruction.apply,
				argumentsObject: instruction.argumentsObject === true,
				...(instruction.mappedArguments === true
					? { mappedCallee: instruction.registers[5]! }
					: {}),
				state: instruction.registers[4],
				prefixArguments: instruction.registers.slice(
					instruction.mappedArguments === true ? 6 : 5,
					instruction.registers.length - (instruction.sourceArgumentCount ?? 0),
				),
				...(instruction.sourceArgumentCount === undefined
					? {}
					: {
							sourceArguments:
								instruction.sourceArgumentCount === 0
									? []
									: instruction.registers.slice(-instruction.sourceArgumentCount),
						}),
			};
		case "callSpreadIterable":
			return {
				opcode: "CALL_SPREAD_ITERABLE",
				dst: instruction.registers[0],
				callee: instruction.registers[1],
				thisValue: instruction.registers[2],
				iterable: instruction.registers[3],
				prefixArguments: instruction.registers.slice(4),
			};
		case "constructSpread":
			return {
				opcode: "CONSTRUCT_SPREAD",
				dst: instruction.registers[0],
				callee: instruction.registers[1],
				argumentsArray: instruction.registers[2],
			};
		case "constructSpreadIterable":
			return {
				opcode: "CONSTRUCT_SPREAD_ITERABLE",
				dst: instruction.registers[0],
				callee: instruction.registers[1],
				iterable: instruction.registers[2],
				prefixArguments: instruction.registers.slice(3),
			};
		case "constructSuper":
			return {
				opcode: "CONSTRUCT_SUPER",
				dst: instruction.registers[0],
				parent: instruction.registers[1],
				arguments: instruction.registers.slice(2),
			};
		case "constructSuperForward":
			return {
				opcode: "CONSTRUCT_SUPER_FORWARD",
				dst: instruction.registers[0],
				parent: instruction.registers[1],
			};
		case "constructSuperSpread":
			return {
				opcode: "CONSTRUCT_SUPER_SPREAD",
				dst: instruction.registers[0],
				parent: instruction.registers[1],
				argumentsArray: instruction.registers[2],
			};
		case "constructSuperExplicit":
			return {
				opcode: "CONSTRUCT_SUPER_EXPLICIT",
				dst: instruction.registers[0],
				parent: instruction.registers[1],
				argumentsArray: instruction.registers[2],
				newTarget: instruction.registers[3],
				state: instruction.registers[4],
				stateKey: instruction.registers[5],
			};
		case "setThis":
			return { opcode: "SET_THIS", value: instruction.registers[0] };
		case "mergeDataProperties":
			return {
				opcode: "MERGE_DATA_PROPERTIES",
				target: instruction.registers[0],
				src: instruction.registers[1],
			};
		case "deleteProperty":
			return {
				opcode: "DELETE_PROPERTY",
				dst: instruction.registers[0],
				object: instruction.registers[1],
				key: instruction.registers[2],
			};
		case "defineAccessor":
			return {
				opcode: "DEFINE_ACCESSOR",
				object: instruction.registers[0],
				key: instruction.registers[1],
				accessor: instruction.registers[2],
				isSetter: instruction.kind === "set",
				enumerable: instruction.enumerable,
			};
		case "defineProperty":
			return {
				opcode: "DEFINE_PROPERTY",
				object: instruction.registers[0],
				key: instruction.registers[1],
				value: instruction.registers[2],
				enumerable: instruction.enumerable,
				writable: instruction.writable ?? true,
				configurable: instruction.configurable ?? true,
			};
		case "setFunctionName":
			return {
				opcode: "SET_FUNCTION_NAME",
				func: instruction.registers[0],
				key: instruction.registers[1],
				prefix:
					instruction.namePrefix === "get" ? 1 : instruction.namePrefix === "set" ? 2 : 0,
			};
		case "createPrivateName":
			return {
				opcode: "CREATE_PRIVATE_NAME",
				dst: instruction.registers[0],
			};
		case "createPrivateNames":
			return {
				opcode: "CREATE_PRIVATE_NAMES",
				ownerFunctionIndex: instruction.functionIndex,
				capturedIndices: [...instruction.capturedIndices],
			};
		case "definePrivate":
			return {
				opcode: "DEFINE_PRIVATE",
				object: instruction.registers[0],
				key: instruction.registers[1],
				value: instruction.registers[2],
			};
		case "initPrivateFields":
			return {
				opcode: "INIT_PRIVATE_FIELDS",
				object: instruction.registers[0],
				keyRegisters: instruction.registers.slice(1),
			};
		case "loadPrivate":
			return {
				opcode: "LOAD_PRIVATE",
				dst: instruction.registers[0],
				object: instruction.registers[1],
				key: instruction.registers[2],
				...(instruction.registers.length === 4
					? { cached: instruction.registers[3] }
					: {}),
			};
		case "guardServiceEpoch":
			return {
				opcode: "GUARD_SERVICE_EPOCH",
				dst: instruction.registers[0],
				epoch: instruction.registers[1],
			};
		case "readServiceEpoch":
			return { opcode: "READ_SERVICE_EPOCH", dst: instruction.registers[0] };
		case "guardSemanticEpoch":
			return {
				opcode: "GUARD_SEMANTIC_EPOCH",
				dst: instruction.registers[0],
				family: instruction.family,
			};
		case "checkedInt32Add": {
			const [dst, success, left, right] = instruction.registers;
			return { opcode: "CHECKED_INT32_ADD", dst, success, left, right };
		}
		case "probeRead":
			return {
				opcode: "PROBE_READ",
				dst: instruction.registers[0],
				success: instruction.registers[1],
				object: instruction.registers[2],
				key: instruction.registers[3],
				...(probeReadKindIsNamed(instruction.readKind)
					? {
							readKind: instruction.readKind,
							stringIndex: instruction.stringIndex!,
							icIndex: -1,
						}
					: { readKind: instruction.readKind, stringIndex: undefined }),
			};
		case "storePrivate":
			return {
				opcode: "STORE_PRIVATE",
				object: instruction.registers[0],
				key: instruction.registers[1],
				value: instruction.registers[2],
			};
		case "hasPrivate":
			return {
				opcode: "HAS_PRIVATE",
				dst: instruction.registers[0],
				object: instruction.registers[1],
				key: instruction.registers[2],
			};
		case "setPrototype":
			return {
				opcode: "SET_PROTOTYPE",
				object: instruction.registers[0],
				prototype: instruction.registers[1],
				literal: instruction.literal,
			};
		case "loadUndeclared":
			return {
				opcode: "LOAD_UNDECLARED",
				dst: instruction.registers[0],
				nameStringIndex: instruction.nameStringIndex,
			};
		case "loadGlobalProperty":
			return {
				opcode: "LOAD_GLOBAL_PROPERTY",
				dst: instruction.registers[0],
				nameStringIndex: instruction.nameStringIndex,
			};
		case "storeGlobalProperty":
			return {
				opcode: "STORE_GLOBAL_PROPERTY",
				src: instruction.registers[0],
				nameStringIndex: instruction.nameStringIndex,
				declaration: instruction.declaration ?? false,
				declarationConfigurable: instruction.declarationConfigurable ?? false,
			};
		case "declareGlobalLexical":
			return {
				opcode: "DECLARE_GLOBAL_LEXICAL",
				nameStringIndex: instruction.nameStringIndex,
				index: instruction.index,
				immutable: instruction.immutable,
				checkOnly: instruction.checkOnly,
			};
		case "globalBindingQuery":
			return {
				opcode: "GLOBAL_BINDING_QUERY",
				dst: instruction.registers[0],
				nameStringIndex: instruction.nameStringIndex,
				query: instruction.query,
			};
		case "initGlobalVars":
			return {
				opcode: "INIT_GLOBAL_VARS",
				nameStringIndices: instruction.nameStringIndices,
				declarationConfigurable: instruction.declarationConfigurable,
			};
		case "throwIfTdz":
			return {
				opcode: "THROW_IF_TDZ",
				src: instruction.registers[0],
				nameStringIndex: instruction.nameStringIndex,
			};
		case "withEnter":
			return {
				opcode: "WITH_ENTER",
				object: instruction.registers[0],
				functionIndex: instruction.functionIndex,
				scopeIndex: instruction.scopeIndex,
				recordKind: instruction.recordKind,
			};
		case "withCaptureObject":
			return {
				opcode: "WITH_CAPTURE_OBJECT",
				dst: instruction.registers[0],
				functionIndex: instruction.functionIndex,
				scopeIndex: instruction.scopeIndex,
				recordKind: instruction.recordKind,
			};
		case "withExit":
			return { opcode: "WITH_EXIT" };
		case "withGet":
			return {
				opcode: "WITH_GET",
				dst: instruction.registers[0],
				nameStringIndex: instruction.nameStringIndex,
				strict: instruction.strict === true,
			};
		case "withResolveBase":
			return {
				opcode: "WITH_RESOLVE_BASE",
				dst: instruction.registers[0],
				kindDst: instruction.registers[1],
				nameStringIndex: instruction.nameStringIndex,
			};
		case "withSet":
			return {
				opcode: "WITH_SET",
				found: instruction.registers[0],
				value: instruction.registers[1],
				nameStringIndex: instruction.nameStringIndex,
				strict: instruction.strict === true,
			};
		case "isEmpty":
			return {
				opcode: "IS_EMPTY",
				dst: instruction.registers[0],
				src: instruction.registers[1],
			};
		case "requireCoercible":
			return {
				opcode: "REQUIRE_COERCIBLE",
				src: instruction.registers[0],
			};
		case "checkSuperClass":
			return {
				opcode: "CHECK_SUPER_CLASS",
				parent: instruction.registers[0],
			};
		case "createRestArgumentsState":
			return { opcode: "CREATE_UNDEFINED", dst: instruction.registers[0] };
		case "createRestArguments":
			return {
				opcode: "CREATE_REST_ARGUMENTS",
				dst: instruction.registers[0],
				startIndex: instruction.startIndex,
			};
		case "arrayRest":
			return {
				opcode: "ARRAY_REST",
				dst: instruction.registers[0],
				src: instruction.registers[1],
				startIndex: instruction.startIndex,
			};
		case "copyDataProperties":
			return {
				opcode: "COPY_DATA_PROPERTIES",
				copyMode:
					instruction.copyMode === "spread"
						? 1
						: instruction.copyMode === "assign"
							? 2
							: 0,
				slotReserve: instruction.slotReserve ?? 0,
				dst: instruction.registers[0],
				src: instruction.registers[1],
				excludedCount: instruction.registers.length - 2,
				excluded: instruction.registers.slice(2),
			};
		case "binary": {
			return {
				opcode: "BINARY",
				dst: instruction.registers[0],
				left: instruction.registers[1],
				right: instruction.registers[2],
				operator: instruction.operator,
			};
		}
		case "unary":
			return {
				opcode: "UNARY",
				dst: instruction.registers[0],
				src: instruction.registers[1],
				operator: instruction.operator,
			};
		case "typeofCompare":
			return {
				opcode: "TYPEOF_COMPARE",
				dst: instruction.registers[0],
				src: instruction.registers[1],
				expected: instruction.expected,
				negated: instruction.negated,
			};
		case "callForeign":
			throw new Error("Static foreign calls must expand before VM encoding");
		case "loadLocal":
		case "storeLocal":
			throw new Error(`Unexpected non-optimized local instruction ${instruction.type}`);
	}

	const unhandled: never = instruction;
	throw new Error(`Unknown instruction ${(unhandled as { type: string }).type}`);
}

function getInstructionFunctionIndex(instruction: {
	type: "loadCaptured" | "storeCaptured";
	functionIndex?: number;
}) {
	if (instruction.functionIndex === undefined) {
		throw new Error(`Missing function index for ${instruction.type}`);
	}

	return instruction.functionIndex;
}

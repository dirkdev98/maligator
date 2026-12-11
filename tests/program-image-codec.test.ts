import { describe, expect, it } from "vitest";
import { CORE_MAX_SHAPED_OBJECT_SLOTS } from "../src/compiler/core/core-constructor-layout.ts";
import { parseScript } from "../src/compiler/frontend/parser.ts";
import { analyzeSourceAndRunSemanticAnalysis } from "../src/compiler/frontend/semantic-analysis.ts";
import { compileSemanticProgramToProgramImage } from "../src/compiler/pipeline/compile-core.ts";
import { MAX_STRING_CODE_UNITS } from "../src/compiler/shared/compiler-instruction.ts";
import {
	COMPILER_ARTIFACT_MAGIC,
	COMPILER_ARTIFACT_VERSION,
	deserializeCompilerArtifact,
	serializeCompilerArtifact,
	serializeProgramImageArtifacts,
} from "../src/compiler/target/compiler-artifact-codec.ts";
import {
	deserializeRuntimeImage,
	readRuntimeImage,
	readRuntimeFunction,
	serializeRuntimeImage,
	Writer,
	WIRE_OPCODES,
	WIRE_VERSION,
} from "../src/compiler/target/program-image-codec.ts";
import { VM_GUARDED_BUILTIN_OPERATIONS } from "../src/compiler/target/program-image.ts";
import type {
	ProgramImage,
	NativeInstructionPlan,
	VmRegion,
} from "../src/compiler/target/program-image.ts";
import { createConservativeNativePlan } from "../src/compiler/target/program-image.ts";
import {
	ARGUMENT_SNAPSHOT_SOURCE_COUNT,
	ARGUMENT_SNAPSHOT_SOURCE_SCRATCH,
	buildArgumentSnapshotPlan,
	countPropertyIcSites,
	encodeVmValueOperand,
	validateVmShapeCases,
	vmSafepointRootMapsAreTrusted,
} from "../src/compiler/target/runtime-image.ts";
import type {
	BytecodeFunction,
	BytecodeInstruction,
} from "../src/compiler/target/runtime-image.ts";
import { testPropertyCacheCount } from "./helpers/program-image.ts";
import { testProgramImage, withNativeFunctionPlan } from "./helpers/program-image.ts";

// A definition exercising the tricky encodings: variable-length operand arrays
// (CALL / CREATE_OBJECT_SHAPED / CREATE_MODULE_NAMESPACE / CREATE_TEMPLATE_OBJECT /
// COPY_DATA_PROPERTIES / INIT_GLOBAL_VARS / CREATE_PRIVATE_NAMES /
// INIT_PRIVATE_FIELDS / GUARD_BASE_CONSTRUCTOR_LAYOUT), no-fallback numeric Math,
// the f64 / boolean / enum /
// u16-intrinsic operands,
// strings (incl. astral code units), bigints (incl. > 64 bits), handlers, the
// vestigial TRY_BEGIN (handlerIp dropped → 0), and debug tables.
const instructions: Array<BytecodeInstruction> = [
	{ opcode: "CREATE_NUMBER", dst: 0, value: 42 },
	{ opcode: "CREATE_F64", dst: 1, value: 3.5 },
	{ opcode: "CREATE_BOOLEAN", dst: 2, value: true },
	{ opcode: "CREATE_STRING", dst: 3, stringIndex: 1 },
	{ opcode: "CREATE_BIGINT", dst: 4, bigintIndex: 0 },
	{ opcode: "INSTANTIATE_LITERAL_TEMPLATE", dst: 4, templateOffset: 0 },
	{ opcode: "INSTANTIATE_LITERAL_TEMPLATE", dst: 4, templateOffset: 0, cacheSlot: 0 },
	{
		opcode: "CALL_KNOWN",
		dst: 4,
		thisValue: 0,
		arguments: [1, 2],
		argumentCount: 2,
		operation: "Object.prototype.__defineGetter__",
	},
	{ opcode: "LOAD_INTRINSIC", dst: 5, intrinsic: "Math" },
	{ opcode: "LOAD_INTRINSIC", dst: 6, intrinsic: "__arrayFlatMapAppend" },
	{ opcode: "MOVE", dst: 7, src: 0 },
	{ opcode: "BASE_CONSTRUCT_RESULT", dst: 7, receiver: 10, value: 3 },
	{ opcode: "LOAD_SUPER_PROPERTY", dst: 7, object: 10, key: 3, receiver: 10, icIndex: 3 },
	{
		opcode: "LOAD_PROPERTY_STATIC",
		dst: 7,
		object: 10,
		stringIndex: 1,
		icIndex: 0,
	},
	{
		opcode: "STORE_PROPERTY_STATIC",
		object: 10,
		value: 7,
		stringIndex: 1,
		icIndex: 1,
	},
	{ opcode: "BINARY", dst: 8, left: 0, right: 1, operator: ">>>" },
	{ opcode: "UNARY", dst: 9, src: 8, operator: "typeof" },
	{ opcode: "MATH_UNARY_NUMBER", dst: 9, src: 1, operation: "Math.floor" },
	{
		opcode: "MATH_BINARY_NUMBER",
		dst: 9,
		left: 0,
		right: 1,
		operation: "Math.max",
	},
	{
		opcode: "CALL_KNOWN",
		dst: 9,
		thisValue: 0,
		argumentCount: 2,
		arguments: [1, 2],
		operation: "String.prototype.split",
	},
	{
		opcode: "CALL_KNOWN",
		dst: 9,
		thisValue: 10,
		argumentCount: 3,
		arguments: [0, 1, 2],
		operation: "Array.prototype.push",
	},
	{
		opcode: "CALL_KNOWN",
		dst: 9,
		thisValue: 10,
		argumentCount: 2,
		arguments: [0, 3],
		operation: "Object.hasOwn",
	},
	{
		opcode: "CALL_KNOWN",
		dst: 9,
		thisValue: 3,
		argumentCount: 1,
		arguments: [0],
		operation: "String.prototype.charCodeAt",
	},
	{
		opcode: "CALL_KNOWN",
		dst: 9,
		thisValue: 10,
		argumentCount: 1,
		arguments: [0],
		operation: "Map.prototype.get",
	},
	{
		opcode: "CALL_KNOWN",
		dst: 9,
		thisValue: 10,
		argumentCount: 2,
		arguments: [0, 1],
		operation: "Map.prototype.set",
	},
	{
		opcode: "CALL_KNOWN",
		dst: 9,
		thisValue: 10,
		argumentCount: 1,
		arguments: [0],
		operation: "Object.keys",
	},
	{
		opcode: "CALL_KNOWN",
		dst: 9,
		thisValue: 10,
		argumentCount: 1,
		arguments: [0],
		operation: "Object.values",
	},
	{
		opcode: "TYPEOF_COMPARE",
		dst: 9,
		src: 8,
		expected: "number",
		negated: true,
	},
	{ opcode: "TRY_BEGIN", handlerIp: 0 },
	{
		opcode: "CREATE_OBJECT_SHAPED",
		dst: 10,
		count: 2,
		keyStringIndices: [0, 1],
		valueRegisters: [3, 7],
		shapeCacheIndex: 0,
	},
	{
		opcode: "CALL",
		dst: 11,
		callee: 5,
		thisValue: 10,
		argumentCount: 3,
		arguments: [0, 1, 2],
	},
	{
		opcode: "CREATE_TEMPLATE_OBJECT",
		dst: 12,
		cacheSlot: 2,
		cookedIndices: [0, -1, 1],
		rawIndices: [0, 1, 1],
	},
	{
		opcode: "CREATE_MODULE_NAMESPACE",
		cacheSlot: -1,
		dst: 13,
		nameIndices: [0, 1],
		slots: [4, 5],
	},
	{
		opcode: "COPY_DATA_PROPERTIES",
		copyMode: 0,
		slotReserve: 0,
		dst: 14,
		src: 10,
		excludedCount: 1,
		excluded: [3],
	},
	{
		opcode: "DEFINE_ACCESSOR",
		object: 10,
		key: 3,
		accessor: 5,
		isSetter: false,
		enumerable: true,
	},
	{ opcode: "ITERATOR_CLOSE", iterator: 10, normal: true },
	{ opcode: "SET_PROTOTYPE", object: 10, prototype: 13, literal: true },
	{ opcode: "LOAD_ARGUMENT_COUNT", dst: 14 },
	{ opcode: "LOAD_ARGUMENT", dst: 14, index: 2 },
	{ opcode: "LOAD_DYNAMIC_ARGUMENT", dst: 14, key: 1 },
	{
		opcode: "LOAD_STATIC_ARGUMENT",
		dst: 14,
		direct: -1,
		fallback: 13,
		index: 2,
	},
	{ opcode: "TRY_END" },
	{ opcode: "ENV_PUSH", scopeId: -2, slotCount: 1 },
	{ opcode: "ENV_SAVE", dst: 15 },
	{ opcode: "ENV_POP" },
	{ opcode: "ENV_RESTORE", src: 15 },
	{
		opcode: "INIT_GLOBAL_VARS",
		nameStringIndices: [0, 1],
		declarationConfigurable: true,
	},
	{
		opcode: "CREATE_PRIVATE_NAMES",
		ownerFunctionIndex: 0,
		capturedIndices: [0, 2],
	},
	{ opcode: "INIT_PRIVATE_FIELDS", object: 10, keyRegisters: [3, 7] },
	{
		opcode: "CALL_SPREAD_ITERABLE",
		dst: 11,
		callee: 5,
		thisValue: 10,
		iterable: 12,
		prefixArguments: [3, 7],
	},
	{
		opcode: "CONSTRUCT_SPREAD_ITERABLE",
		dst: 11,
		callee: 5,
		iterable: 12,
		prefixArguments: [3, 7],
	},
	{
		opcode: "CALL_REST_ARGUMENTS",
		dst: 11,
		callee: 5,
		thisValue: 10,
		receiver: 10,
		startIndex: 2,
		apply: false,
		argumentsObject: false,
		state: 12,
		prefixArguments: [3, 7],
	},
	{
		opcode: "CONSTRUCT_REST_ARGUMENTS",
		dst: 11,
		callee: 5,
		thisValue: 10,
		receiver: 10,
		startIndex: 2,
		apply: false,
		argumentsObject: false,
		state: 12,
		prefixArguments: [3, 7],
	},
	{
		opcode: "CALL_REST_ARGUMENTS",
		dst: 11,
		callee: 5,
		thisValue: 10,
		receiver: 10,
		startIndex: 0,
		apply: false,
		argumentsObject: true,
		state: 12,
		mappedCallee: 9,
		prefixArguments: [3, 7],
	},
	{
		opcode: "CALL_REST_ARGUMENTS",
		dst: 11,
		callee: 5,
		thisValue: 10,
		receiver: 3,
		startIndex: 0,
		apply: true,
		argumentsObject: true,
		state: 12,
		prefixArguments: [],
	},
	{
		opcode: "CALL_REST_ARGUMENTS",
		dst: 11,
		callee: 5,
		thisValue: 10,
		receiver: 3,
		startIndex: 0,
		apply: true,
		argumentsObject: true,
		state: 12,
		prefixArguments: [],
		sourceArguments: [0, 1, 2],
	},
	{
		opcode: "CALL_REST_ARGUMENTS",
		dst: 11,
		callee: 5,
		thisValue: 10,
		receiver: 10,
		startIndex: 0,
		apply: false,
		argumentsObject: false,
		state: 12,
		prefixArguments: [3],
		sourceArguments: [],
	},
	{
		opcode: "CONSTRUCT_SUPER_EXPLICIT",
		dst: 11,
		parent: 5,
		argumentsArray: 12,
		newTarget: 6,
		state: 8,
		stateKey: 9,
	},
	{
		opcode: "GUARD_BASE_CONSTRUCTOR_LAYOUT",
		dst: 14,
		callee: 5,
		functionIndex: 1,
		keyStringIndices: [0, 1],
		methodStringIndex: 0,
		methodFunctionIndex: 0,
		icIndex: 2,
	},
	{ opcode: "SET_THIS", value: 11 },
	{ opcode: "WITH_ENTER", object: 10, functionIndex: 0, scopeIndex: 91, recordKind: 0 },
	{
		opcode: "WITH_CAPTURE_OBJECT",
		dst: 7,
		functionIndex: 0,
		scopeIndex: 91,
		recordKind: 0,
	},
	{
		opcode: "WITH_CAPTURE_OBJECT",
		dst: 8,
		functionIndex: 1,
		scopeIndex: 17,
		recordKind: 2,
	},
	{ opcode: "WITH_RESOLVE_BASE", dst: 7, kindDst: 14, nameStringIndex: 1 },
	{ opcode: "WITH_EXIT" },
	{ opcode: "RETURN", value: 11 },
];

const mainFn: BytecodeFunction = {
	nameStringIndex: 0,
	isGenerator: false,
	isAsync: false,
	parameterCount: 1,
	mappedArguments: false,
	mappedArgumentSlots: [],
	length: 1,
	registerCount: 15,
	capturedCount: 0,
	strict: true,
	needsArguments: true,
	argumentSnapshotCount: 0,
	argumentSnapshotPlan: [],
	isDerivedConstructor: false,
	isClassConstructor: false,
	constructorSlotReserve: 0,
	hasPrototype: true,
	propertyIcCount: testPropertyCacheCount(instructions),
	literalShapeCount: 1,
	instructions,
	handlers: [{ startIp: 10, endIp: 19, handlerIp: 20 }],
	fileIndex: 0,
	// Canonical (compress→expand fixed-point) per-instruction positions.
	positions: instructions.map((_, ip) => (ip < 11 ? 0 : ip < 20 ? 1 : 2)),
};

const genFn: BytecodeFunction = {
	nameStringIndex: 2,
	isGenerator: true,
	isAsync: true,
	parameterCount: 0,
	mappedArguments: false,
	mappedArgumentSlots: [],
	length: 0,
	registerCount: 3,
	capturedCount: 1,
	strict: true,
	needsArguments: true,
	argumentSnapshotCount: 0,
	argumentSnapshotPlan: [],
	isDerivedConstructor: true,
	isClassConstructor: true,
	constructorSlotReserve: 0,
	hasPrototype: false,
	propertyIcCount: 0,
	literalShapeCount: 0,
	instructions: [
		{ opcode: "ASYNC_START" },
		{ opcode: "AWAIT", awaitedSrc: 0, valueDst: 1, modeDst: 2 },
		{
			opcode: "YIELD",
			yieldedSrc: 1,
			valueDst: 0,
			modeDst: 2,
			delegatedResult: true,
			awaitOperand: false,
		},
		{
			opcode: "YIELD",
			yieldedSrc: 1,
			valueDst: 0,
			modeDst: 2,
			delegatedResult: false,
			awaitOperand: true,
		},
		{ opcode: "TERMINAL_YIELD", yieldedSrc: 1 },
		{ opcode: "RETURN", value: 0 },
	],
	handlers: [],
	fileIndex: 1,
	positions: [0, 0, 0, 0, 0, 0],
};

const definition: ProgramImage = testProgramImage({
	entrypointPath: "/fixture/entry.mjs",
	functionCount: 2,
	functions: [mainFn, genFn],
	stringConstants: [
		[],
		[0x66, 0x6f, 0x6f], // "foo"
		[0xd83d, 0xde00], // astral pair
	],
	bigintConstants: [42n, -((1n << 521n) + 7n), 0n, (1n << 4096n) - 1n],
	literalTemplateData: [8, 2, 5, 1, 4, 0, 0x80000000],
	precompiledLiteralShapes: [],
	globalCount: 6,
	files: ["compiled://a.js", "compiled://b.ts"],
	sourcePositions: [
		{ line: 1, column: 0 },
		{ line: 2, column: 4 },
		{ line: 3, column: 8, inlinedFunctionIndex: 1, callerPosId: 0 },
	],
	cjsModuleFunctionIndices: [1],
	sourceBuiltinProviders: [],
	hostInstalls: [],
});

const hostDefinition: ProgramImage = withRuntime(definition, {
	hostInstalls: [
		{
			installer: "mal_host_install_node_path",
			exports: [
				{ name: "join", slot: 3 },
				{ name: "default", slot: 4 },
			],
		},
		{
			installer: "mal_host_install_process",
			exports: [{ name: "process", slot: 5 }],
		},
	],
});

function withRuntime(
	image: ProgramImage,
	overrides: Partial<ProgramImage["runtime"]>,
): ProgramImage {
	const runtime = { ...image.runtime, ...overrides };
	return {
		...image,
		runtime,
		native: {
			...image.native,
			functions: image.native.functions.map((fn, index) =>
				fn.body === image.runtime.functions[index]
					? { ...fn, body: runtime.functions[index]! }
					: fn,
			),
		},
	};
}

function withBytecodeFunctions(
	image: ProgramImage,
	functions: Array<BytecodeFunction>,
): ProgramImage {
	const sourcePositions = image.runtime.sourcePositions.map((position) =>
		position.inlinedFunctionIndex !== undefined &&
		position.inlinedFunctionIndex >= functions.length
			? {
					line: position.line,
					column: position.column,
					...(position.callerPosId === undefined
						? {}
						: { callerPosId: position.callerPosId }),
				}
			: position,
	);
	return {
		...image,
		runtime: {
			...image.runtime,
			functionCount: functions.length,
			functions,
			sourcePositions,
			cjsModuleFunctionIndices: image.runtime.cjsModuleFunctionIndices.filter(
				(index) => index < functions.length,
			),
		},
		native: createConservativeNativePlan(functions),
	};
}

function stackObjectDefinition(): ProgramImage {
	const stackFixture: BytecodeFunction & {
		registerRepresentations: Array<"boxed">;
		regions: Array<VmRegion>;
	} = {
		...mainFn,
		nameStringIndex: -1,
		parameterCount: 0,
		length: 0,
		registerCount: 4,
		needsArguments: false,
		instructions: [
			{ opcode: "CREATE_NUMBER", dst: 0, value: 41 },
			{ opcode: "CREATE_NUMBER", dst: 1, value: 42 },
			{
				opcode: "CREATE_OBJECT_SHAPED",
				dst: 2,
				count: 2,
				keyStringIndices: [0, 1],
				valueRegisters: [0, 1],
				shapeCacheIndex: 0,
			},
			{
				opcode: "LOAD_PROPERTY_STATIC",
				dst: 3,
				object: 2,
				stringIndex: 1,
				icIndex: 0,
			},
			{
				opcode: "STORE_PROPERTY_STATIC",
				object: 2,
				value: 0,
				stringIndex: 1,
				icIndex: 1,
			},
			{ opcode: "RETURN", value: 3 },
		],
		handlers: [],
		positions: [],
		registerRepresentations: ["boxed", "boxed", "boxed", "boxed"],
		regions: [
			{
				kind: "stack-object-plan",
				license: {
					guard: { dependencies: [], obligations: ["fallback"] },
					genericTwin: "retained",
					materialization: "none",
					admission: { anchorIp: 2, mode: "stable" },
				},
				representation: "activation-local-fixed-shape-objects",
				anchors: [2],
				claimedIps: [2, 3, 4],
				controlFlow: { ordinaryBlockIps: [2, 3, 4], exceptionalHandlerIps: [] },
				cost: { score: 2, metadataOperations: 3 },
				sites: [
					{
						allocationIp: 2,
						mode: "activation-local",
						slotCount: 2,
						accesses: [
							{ ip: 3, slot: 1 },
							{ ip: 4, slot: 1 },
						],
						materializations: [],
					},
				],
			},
		],
	};
	const { registerRepresentations, regions, ...stackFn } = stackFixture;
	return withNativeFunctionPlan(
		{
			...withRuntime(definition, {
				functionCount: 1,
				functions: [stackFn],
				stringConstants: [["first".charCodeAt(0)], ["second".charCodeAt(0)]],
				bigintConstants: [],
				literalTemplateData: [],
				globalCount: 0,
				files: [],
				sourcePositions: [],
				cjsModuleFunctionIndices: [],
				sourceBuiltinProviders: [],
			}),
			native: createConservativeNativePlan([stackFn]),
		},
		0,
		(plan) => ({
			...plan,
			registerRepresentations,
			specializations: regions,
		}),
	);
}

function knownOwnSlotDefinition(): ProgramImage {
	const base = stackObjectDefinition();
	const fn = base.runtime.functions[0]!;
	const instructions: Array<BytecodeInstruction> = [
		{ opcode: "CREATE_NUMBER", dst: 0, value: 41 },
		{ opcode: "CREATE_NUMBER", dst: 1, value: 42 },
		{
			opcode: "CREATE_OBJECT_SHAPED",
			dst: 2,
			count: 2,
			keyStringIndices: [0, 1],
			valueRegisters: [0, 1],
			shapeCacheIndex: 0,
		},
		{
			opcode: "CREATE_OBJECT_SHAPED",
			dst: 2,
			count: 1,
			keyStringIndices: [1],
			valueRegisters: [1],
			shapeCacheIndex: 1,
		},
		{
			opcode: "LOAD_PROPERTY_STATIC_KNOWN_OWN_SLOT",
			dst: 3,
			object: 2,
			stringIndex: 1,
			icIndex: 0,
			candidates: [
				{ shapeFunctionIndex: 0, shapeCacheIndex: 0, slot: 1 },
				{ shapeFunctionIndex: 0, shapeCacheIndex: 1, slot: 0 },
			],
		},
		{
			opcode: "STORE_PROPERTY_STATIC_KNOWN_OWN_SLOT",
			object: 2,
			value: 0,
			stringIndex: 1,
			icIndex: 1,
			candidates: [
				{ shapeFunctionIndex: 0, shapeCacheIndex: 0, slot: 1 },
				{ shapeFunctionIndex: 0, shapeCacheIndex: 1, slot: 0 },
			],
		},
		{ opcode: "RETURN", value: 3 },
	];
	return withBytecodeFunctions(
		withRuntime(base, {
			precompiledLiteralShapes: [
				{ functionIndex: 0, shapeCacheIndex: 0, keyStringIndices: [0, 1] },
				{ functionIndex: 0, shapeCacheIndex: 1, keyStringIndices: [1] },
			],
		}),
		[
			{
				...fn,
				propertyIcCount: testPropertyCacheCount(instructions),
				literalShapeCount: 2,
				instructions,
				positions: instructions.map(() => 0),
			},
		],
	);
}

function shapeCaseDefinition(): ProgramImage {
	const base = knownOwnSlotDefinition();
	const fn = base.runtime.functions[0]!;
	const instructions: Array<BytecodeInstruction> = [
		{ opcode: "CREATE_NUMBER", dst: 0, value: 41 },
		{ opcode: "CREATE_NUMBER", dst: 1, value: 42 },
		{
			opcode: "CREATE_OBJECT_SHAPED",
			dst: 2,
			count: 2,
			keyStringIndices: [0, 1],
			valueRegisters: [0, 1],
			shapeCacheIndex: 0,
		},
		{
			opcode: "SELECT_SHAPE_CASE",
			dst: 3,
			object: 2,
			candidates: [{ shapeFunctionIndex: 0, shapeCacheIndex: 0 }],
		},
		{
			opcode: "LOAD_PROPERTY_STATIC_SHAPE_CASE",
			dst: 4,
			object: 2,
			shapeCase: 3,
			stringIndex: 0,
			icIndex: 0,
			slots: [0],
		},
		{
			opcode: "LOAD_PROPERTY_STATIC_SHAPE_CASE",
			dst: 5,
			object: 2,
			shapeCase: 3,
			stringIndex: 1,
			icIndex: 1,
			slots: [1],
		},
		{ opcode: "RETURN", value: 5 },
	];
	const functions: Array<BytecodeFunction> = [
		{
			...fn,
			registerCount: 6,
			propertyIcCount: testPropertyCacheCount(instructions),
			literalShapeCount: 1,
			instructions,
			positions: instructions.map(() => 0),
		},
	];
	return withNativeFunctionPlan(
		{
			...withRuntime(base, {
				stringConstants: [[120], [121]],
				precompiledLiteralShapes: [
					{ functionIndex: 0, shapeCacheIndex: 0, keyStringIndices: [0, 1] },
				],
				functions,
			}),
			native: createConservativeNativePlan(functions),
		},
		0,
		(plan) => plan,
	);
}

function phasedRootsDefinition(): ProgramImage {
	const propertyInstructions: Array<BytecodeInstruction> = [
		{
			opcode: "LOAD_PROPERTY_STATIC",
			dst: 1,
			object: 0,
			stringIndex: 1,
			icIndex: 0,
		},
		{
			opcode: "LOAD_PROPERTY_STATIC",
			dst: 2,
			object: 1,
			stringIndex: 1,
			icIndex: 1,
		},
		{ opcode: "RETURN", value: 2 },
	];
	return withNativeFunctionPlan(
		withBytecodeFunctions(definition, [
			{
				...mainFn,
				registerCount: 3,
				instructions: propertyInstructions,
				handlers: [],
				positions: propertyInstructions.map(() => 0),
			},
		]),
		0,
		(plan) => {
			const gc = {
				safepoints: [0, 1].map((instructionIp) => ({
					kind: "operation" as const,
					instructionIp,
					rootRegisters: [instructionIp, instructionIp + 1],
					incomingRootRegisters: [instructionIp],
					outgoingRootRegisters: [instructionIp + 1],
				})),
			};
			return {
				...plan,
				gc,
				directEntries: [
					{
						id: 0,
						parameterRepresentations: ["boxed"],
						resultRepresentation: "boxed",
						registerRepresentations: plan.registerRepresentations,
						gc,
					},
				],
			};
		},
	);
}

function firstNativeSafepointReader(bytes: Uint8Array) {
	const { reader } = readRuntimeImage(
		bytes,
		COMPILER_ARTIFACT_MAGIC,
		COMPILER_ARTIFACT_VERSION,
	);
	const bodyCount = reader.count(1);
	for (let index = 0; index < bodyCount; index++) readRuntimeFunction(reader);
	expect(reader.u8(), "compiler profiling flags").toBe(0);
	expect(reader.u32(), "builtin member selection").toBe(0);
	expect(reader.u32(), "Node export selection").toBe(0);
	expect(reader.u32()).toBe(0); // Semantic protectors.
	expect(reader.u32()).toBe(0); // Class layouts.
	expect(reader.u32()).toBe(1); // Native functions.
	expect(reader.u8()).toBe(0); // Unknown closure requirements retain the chain.
	expect(reader.u8()).toBe(0); // No immutable value captures.
	expect(reader.i32Array()).toEqual([]);
	expect(reader.u8()).toBe(0); // Precise stack roots.
	expect(reader.u8()).toBe(0);
	expect(reader.u8()).toBe(0);
	expect(reader.i32Array()).toEqual([]);
	expect(reader.u32()).toBe(0);
	expect(reader.u32()).toBe(0);
	expect(reader.i32Array()).toEqual([]);
	reader.u32();
	for (let index = 0; index < 9; index++) reader.i32Array();
	expect(reader.u8()).toBe(0);
	expect(reader.u32()).toBe(0);
	expect(reader.u32()).toBe(0);
	expect(reader.u32()).toBe(0);
	expect(reader.u32()).toBe(0);
	expect(reader.u32()).toBe(0);
	expect(reader.u32()).toBe(0);
	expect(reader.u8()).toBe(0);
	expect(reader.u8()).toBe(0);
	expect(reader.u8()).toBe(0);
	expect(reader.i32Array()).toEqual([]);
	expect(reader.u32()).toBe(0);
	expect(reader.u32()).toBe(0);
	expect(reader.u32()).toBe(0);
	expect(reader.u32()).toBe(0);
	expect(reader.u32()).toBe(0);
	expect(reader.u32()).toBe(0);
	expect(reader.u32()).toBe(0);
	expect(reader.u32()).toBe(0);
	expect(reader.u32()).toBe(0);
	expect(reader.u32()).toBe(0);
	expect(reader.u32()).toBe(0);
	expect(reader.u32()).toBe(0);
	expect(reader.u32()).toBe(0);
	expect(reader.u32()).toBe(0);
	expect(reader.u8(), "No native control-flow specialization").toBe(0);
	expect(reader.u32(), "No elided native producers").toBe(0);
	expect(reader.u32(), "No unused native registers").toBe(0);
	expect(reader.u32(), "No native String comparisons").toBe(0);
	expect(reader.u32(), "Ordinary-entry safepoints").toBe(2);
	return reader;
}

describe("program-image-codec", () => {
	it.each([true, false])(
		"emits the standalone wire bytes with debug info %s",
		(debugInfo) => {
			const options = { debugInfo };
			const { compilerWire, runtimeWire } = serializeProgramImageArtifacts(
				definition,
				options,
			);
			expect(compilerWire).toEqual(serializeCompilerArtifact(definition, options));
			expect(runtimeWire).toEqual(serializeRuntimeImage(definition.runtime, options));
		},
	);

	it("returns independently owned compiler and runtime wires", () => {
		const { compilerWire, runtimeWire } = serializeProgramImageArtifacts(definition);
		expect(runtimeWire.buffer).not.toBe(compilerWire.buffer);
	});

	it("rejects invalid runtime metadata when encoding both wires", () => {
		const malformed = withBytecodeFunctions(definition, [
			{
				...mainFn,
				gcSafepoints: [{ instructionIp: 0, rootRegisters: [3, 3] }],
			},
		]);
		expect(() => serializeProgramImageArtifacts(malformed)).toThrow(
			"invalid VM safepoint root register",
		);
	});

	it("rejects a native body with an incompatible function ABI when encoding both wires", () => {
		const malformed = withNativeFunctionPlan(definition, 0, (plan) => ({
			...plan,
			body: { ...plan.body, strict: !plan.body.strict },
		}));
		expect(() => serializeProgramImageArtifacts(malformed)).toThrow(
			"Native body has an incompatible strict",
		);
	});

	it("round-trips distinct incoming and outgoing roots in ordinary and direct entries", () => {
		const image = phasedRootsDefinition();
		const bytes = serializeCompilerArtifact(image);
		const restored = deserializeCompilerArtifact(bytes);
		expect(restored.native.functions[0]!.gc).toEqual(image.native.functions[0]!.gc);
		expect(restored.native.functions[0]!.directEntries).toEqual(
			image.native.functions[0]!.directEntries,
		);
		expect(serializeCompilerArtifact(restored)).toEqual(bytes);
	});

	it("stores dense root phases as small exclusions from their sorted union", () => {
		const base = phasedRootsDefinition();
		const roots = Array.from({ length: 130 }, (_, register) => register);
		const registerRepresentations = roots.map(() => "boxed" as const);
		const gc = {
			safepoints: [
				{
					kind: "operation" as const,
					instructionIp: 0,
					rootRegisters: roots,
					incomingRootRegisters: roots.slice(0, -1),
					outgoingRootRegisters: roots.slice(1),
				},
				{
					kind: "operation" as const,
					instructionIp: 1,
					rootRegisters: roots,
					incomingRootRegisters: roots,
					outgoingRootRegisters: roots,
				},
			],
		};
		const image = withNativeFunctionPlan(
			withRuntime(base, {
				functions: base.runtime.functions.map((fn) => ({
					...fn,
					registerCount: roots.length,
				})),
			}),
			0,
			(plan, fn) => ({
				...plan,
				body: fn,
				registerRepresentations,
				gc,
				directEntries: plan.directEntries.map((entry) => ({
					...entry,
					registerRepresentations,
					gc,
				})),
			}),
		);
		const bytes = serializeCompilerArtifact(image);
		const reader = firstNativeSafepointReader(bytes);
		expect(reader.u8()).toBe(0);
		expect(reader.i32()).toBe(0);
		expect(reader.i32Array()).toEqual(roots);
		const firstPhaseStart = reader.remaining();
		expect(reader.i32Array()).toEqual([129]);
		expect(reader.i32Array()).toEqual([0]);
		expect(firstPhaseStart - reader.remaining()).toBe(5);
		expect(reader.u8()).toBe(0);
		expect(reader.i32()).toBe(1);
		expect(reader.i32Array()).toEqual(roots);
		const secondPhaseStart = reader.remaining();
		expect(reader.i32Array()).toEqual([]);
		expect(reader.i32Array()).toEqual([]);
		expect(secondPhaseStart - reader.remaining()).toBe(2);
		const restored = deserializeCompilerArtifact(bytes).native.functions[0]!;
		expect(restored.gc).toEqual(gc);
		expect(restored.directEntries[0]!.gc).toEqual(gc);
	});

	it.each(["incomingRootRegisters", "outgoingRootRegisters"] as const)(
		"rejects corrupt serialized %s exclusions",
		(phase) => {
			const image = phasedRootsDefinition();
			const bytes = serializeCompilerArtifact(image);
			const reader = firstNativeSafepointReader(bytes);
			expect(reader.u8()).toBe(0);
			expect(reader.i32()).toBe(0);
			expect(reader.i32Array()).toEqual([0, 1]);
			if (phase === "outgoingRootRegisters") expect(reader.i32Array()).toEqual([1]);
			expect(reader.u32()).toBe(1);
			const firstRootOffset = bytes.length - reader.remaining();
			bytes[firstRootOffset] = image.runtime.functions[0]!.registerCount * 2;
			expect(() => deserializeCompilerArtifact(bytes)).toThrow(
				"invalid native root exclusions",
			);
		},
	);

	it.each([
		{ reason: "duplicate", exclusions: [1, 1] },
		{ reason: "unsorted", exclusions: [1, 0] },
		{ reason: "absent from the union", exclusions: [2] },
		{ reason: "negative", exclusions: [-1] },
		{ reason: "larger than the union", exclusions: [0, 1, 2] },
	])("rejects $reason native root exclusions", ({ exclusions }) => {
		const bytes = serializeCompilerArtifact(phasedRootsDefinition());
		const reader = firstNativeSafepointReader(bytes);
		reader.u8();
		reader.i32();
		reader.i32Array();
		const start = bytes.length - reader.remaining();
		reader.i32Array();
		const end = bytes.length - reader.remaining();
		const writer = new Writer();
		writer.i32Array(exclusions);
		const corrupt = Uint8Array.from([
			...bytes.subarray(0, start),
			...writer.finish(),
			...bytes.subarray(end),
		]);
		expect(() => deserializeCompilerArtifact(corrupt)).toThrow(
			"invalid native root exclusions",
		);
	});

	it("rejects exclusion phases that both remove the same declared root", () => {
		const bytes = serializeCompilerArtifact(phasedRootsDefinition());
		const reader = firstNativeSafepointReader(bytes);
		reader.u8();
		reader.i32();
		reader.i32Array();
		expect(reader.u32()).toBe(1);
		bytes[bytes.length - reader.remaining()] = 0;
		expect(() => deserializeCompilerArtifact(bytes)).toThrow(
			"native GC roots must equal the incoming/outgoing root union",
		);
	});

	it("round-trips portable root maps as untrusted metadata", () => {
		const mapped = withBytecodeFunctions(definition, [
			{
				...mainFn,
				gcSafepoints: [
					{ instructionIp: 0, rootRegisters: [0, 3], clearRegisters: [3] },
					{ instructionIp: 27, rootRegisters: [5, 10, 11], clearRegisters: [5, 11] },
				],
			},
		]);
		const restored = deserializeCompilerArtifact(serializeCompilerArtifact(mapped));
		expect(restored.runtime.functions[0]!.gcSafepoints).toEqual(
			mapped.runtime.functions[0]!.gcSafepoints,
		);
		expect(vmSafepointRootMapsAreTrusted(restored.runtime.functions[0]!)).toBe(false);
	});

	it.each([
		{ roots: [3, 5, 10], cleared: [0] },
		{ roots: [3, 5, 10], cleared: [4] },
		{ roots: [3, 5, 10], cleared: [11] },
		{ roots: [3, 5, 10], cleared: [3, 3] },
		{ roots: [3, 5, 10], cleared: [10, 5] },
		{ roots: [3, 5, 10], cleared: [NaN] },
		{ roots: [3, 5, 10], cleared: [3.5] },
		{ roots: [], cleared: [3] },
	])(
		"rejects portable cleared roots $cleared outside the sorted root subset $roots",
		({ roots, cleared }) => {
			const malformed = withBytecodeFunctions(definition, [
				{
					...mainFn,
					gcSafepoints: [
						{ instructionIp: 0, rootRegisters: roots, clearRegisters: cleared },
					],
				},
			]);
			expect(() => serializeCompilerArtifact(malformed)).toThrow(
				"invalid VM safepoint clear register",
			);
		},
	);

	it("round-trips and validates tagged direct-builtin operands", () => {
		const call: BytecodeInstruction = {
			opcode: "CALL_KNOWN",
			dst: 0,
			thisValue: encodeVmValueOperand(-1, { kind: "undefined" }),
			argumentCount: 6,
			arguments: [
				1,
				encodeVmValueOperand(-1, { kind: "null" }),
				encodeVmValueOperand(-1, { kind: "boolean", value: false }),
				encodeVmValueOperand(-1, { kind: "boolean", value: true }),
				encodeVmValueOperand(-1, { kind: "number", value: -7 }),
				encodeVmValueOperand(-1, { kind: "string", index: 0 }),
			],
			operation: "Object.is",
		};
		const builtinFunction: BytecodeFunction = {
			...mainFn,
			registerCount: 2,
			instructions: [call],
			positions: [],
		};
		const valid = withRuntime(withBytecodeFunctions(definition, [builtinFunction]), {
			stringConstants: [[120]],
		});
		const restored = deserializeCompilerArtifact(
			serializeCompilerArtifact(valid, { debugInfo: false }),
		);
		expect(restored.runtime.functions[0]!.instructions).toEqual([call]);

		const withCall = (replacement: BytecodeInstruction): ProgramImage =>
			withRuntime(valid, {
				functions: [{ ...valid.runtime.functions[0]!, instructions: [replacement] }],
			});
		expect(() =>
			serializeCompilerArtifact(
				withCall({
					...call,
					thisValue: encodeVmValueOperand(-1, { kind: "string", index: 1 }),
				}),
			),
		).toThrow(/invalid VM value operand/);
		expect(() =>
			serializeCompilerArtifact(withCall({ ...call, arguments: [2], argumentCount: 1 })),
		).toThrow(/invalid VM value operand/);
		expect(() =>
			serializeCompilerArtifact(
				withCall({ ...call, arguments: [-300_000_000], argumentCount: 1 }),
			),
		).toThrow(/invalid VM value operand/);
	});

	it("lists each wire opcode once", () => {
		expect(new Set(WIRE_OPCODES).size).toBe(WIRE_OPCODES.length);
	});

	it("round-trips template construction and rejects invalid bounds and registers", () => {
		const withOperation = (replacement: BytecodeInstruction): ProgramImage =>
			withBytecodeFunctions(definition, [
				{ ...mainFn, registerCount: 3, positions: [], instructions: [replacement] },
			]);
		const length: BytecodeInstruction = {
			opcode: "STRING_CONCAT_LENGTH",
			dst: 0,
			prefixLength: 1,
			part: 2,
			followingQuasiLength: MAX_STRING_CODE_UNITS,
		};
		for (const operation of [
			length,
			{ ...length, followingQuasiLength: 0 },
			{ opcode: "CONCAT_STRINGS", dst: 0, arguments: [1, 2] },
			{ opcode: "CONCAT_STRINGS", dst: 0, arguments: Array<number>(64).fill(2) },
		] satisfies Array<BytecodeInstruction>) {
			const restored = deserializeCompilerArtifact(
				serializeCompilerArtifact(withOperation(operation), { debugInfo: false }),
			);
			expect(restored.runtime.functions[0]!.instructions).toEqual([operation]);
		}
		for (const invalid of [
			{ ...length, prefixLength: -1 },
			{ ...length, part: 3 },
			{ ...length, followingQuasiLength: -1 },
			{ ...length, followingQuasiLength: 0.5 },
			{ ...length, followingQuasiLength: MAX_STRING_CODE_UNITS + 1 },
			{ opcode: "CONCAT_STRINGS", dst: 0, arguments: [1] },
			{ opcode: "CONCAT_STRINGS", dst: 0, arguments: [1, -1] },
			{ opcode: "CONCAT_STRINGS", dst: 0, arguments: [1, 3] },
			{ opcode: "CONCAT_STRINGS", dst: 3, arguments: [1, 2] },
			{ opcode: "CONCAT_STRINGS", dst: 0, arguments: Array<number>(65).fill(2) },
		] satisfies Array<BytecodeInstruction>)
			expect(() => serializeCompilerArtifact(withOperation(invalid))).toThrow(
				/invalid string concat.*operands/,
			);
	});

	it("round-trips bounded precise sums and rejects invalid input registers", () => {
		const sum = { opcode: "PRECISE_NUMBER_SUM", dst: 0, arguments: [0, 1, 2] } as const;
		const withSum = (replacement: BytecodeInstruction): ProgramImage =>
			withBytecodeFunctions(definition, [
				{ ...mainFn, registerCount: 3, positions: [], instructions: [replacement] },
			]);
		for (const count of [0, 3, 64]) {
			const operation: BytecodeInstruction = {
				...sum,
				arguments: Array<number>(count).fill(2),
			};
			const restored = deserializeCompilerArtifact(
				serializeCompilerArtifact(withSum(operation), { debugInfo: false }),
			);
			expect(restored.runtime.functions[0]!.instructions).toEqual([operation]);
		}
		for (const invalid of [
			{ dst: -1, arguments: [0] },
			{ dst: 3, arguments: [0] },
			{ dst: 0, arguments: [-1] },
			{ dst: 0, arguments: [3] },
			{ dst: 0, arguments: Array<number>(65).fill(0) },
		])
			expect(() =>
				serializeCompilerArtifact(withSum({ opcode: "PRECISE_NUMBER_SUM", ...invalid })),
			).toThrow(/invalid precise sum operands/);
	});

	it("preserves checked integer addition operands and rejects aliased outputs", () => {
		const operation = {
			opcode: "CHECKED_INT32_ADD",
			dst: 1,
			success: 0,
			left: 1,
			right: 2,
		} satisfies BytecodeInstruction;
		const withAddition = (success: number) =>
			withBytecodeFunctions(definition, [
				{
					...mainFn,
					registerCount: 3,
					positions: [],
					instructions: [{ ...operation, success }],
				},
			]);
		const restored = deserializeCompilerArtifact(
			serializeCompilerArtifact(withAddition(operation.success)),
		);
		expect(restored.runtime.functions[0]!.instructions).toEqual([operation]);
		expect(() => serializeCompilerArtifact(withAddition(operation.dst))).toThrow(
			/invalid checked integer addition registers/,
		);
	});

	it("round-trips closure environment guards for function and per-iteration owners", () => {
		for (const ownerFunctionIndex of [0, -3]) {
			const operation = {
				opcode: "GUARD_CLOSURE_ENVIRONMENT",
				dst: 0,
				callee: 1,
				functionIndex: 0,
				ownerFunctionIndex,
			} satisfies BytecodeInstruction;
			const restored = deserializeCompilerArtifact(
				serializeCompilerArtifact(
					withBytecodeFunctions(definition, [
						{ ...mainFn, registerCount: 2, positions: [], instructions: [operation] },
					]),
					{ debugInfo: false },
				),
			);
			expect(restored.runtime.functions[0]!.instructions).toEqual([operation]);
		}
	});

	it("round-trips bound function guards and slot reads and rejects negative indices", () => {
		const withOperation = (replacement: BytecodeInstruction): ProgramImage =>
			withBytecodeFunctions(definition, [
				{ ...mainFn, registerCount: 2, positions: [], instructions: [replacement] },
			]);
		for (const operation of [
			{ opcode: "GUARD_BOUND_FUNCTION", dst: 0, callee: 1, boundArgumentCount: 0 },
			{ opcode: "GUARD_BOUND_FUNCTION", dst: 0, callee: 1, boundArgumentCount: 3 },
			{ opcode: "LOAD_BOUND_FUNCTION_SLOT", dst: 0, callee: 1, slot: 0 },
			{ opcode: "LOAD_BOUND_FUNCTION_SLOT", dst: 0, callee: 1, slot: 4 },
		] satisfies Array<BytecodeInstruction>) {
			const restored = deserializeCompilerArtifact(
				serializeCompilerArtifact(withOperation(operation), { debugInfo: false }),
			);
			expect(restored.runtime.functions[0]!.instructions).toEqual([operation]);
		}
		expect(() =>
			serializeCompilerArtifact(
				withOperation({
					opcode: "GUARD_BOUND_FUNCTION",
					dst: 0,
					callee: 1,
					boundArgumentCount: -1,
				}),
			),
		).toThrow(/invalid bound argument count/);
		expect(() =>
			serializeCompilerArtifact(
				withOperation({
					opcode: "LOAD_BOUND_FUNCTION_SLOT",
					dst: 0,
					callee: 1,
					slot: -1,
				}),
			),
		).toThrow(/invalid bound function slot/);
	});
	it("round-trips and rejects tampered known-own-slot access metadata", () => {
		const valid = knownOwnSlotDefinition();
		const ownData = withNativeFunctionPlan(valid, 0, (plan) => ({
			...plan,
			instructions: plan.body.instructions.map((instruction) =>
				instruction.opcode === "LOAD_PROPERTY_STATIC_KNOWN_OWN_SLOT"
					? { kind: "known-own-data" as const }
					: undefined,
			),
		}));
		expect(deserializeCompilerArtifact(serializeCompilerArtifact(ownData))).toEqual(
			ownData,
		);
		const wire = serializeCompilerArtifact(valid, { debugInfo: false });
		const restored = deserializeCompilerArtifact(wire);
		expect(restored.runtime.precompiledLiteralShapes).toEqual(
			valid.runtime.precompiledLiteralShapes,
		);
		expect(restored.runtime.functions[0]!.literalShapeCount).toBe(2);
		expect(
			restored.runtime.functions[0]!.instructions.find(
				(instruction) => instruction.opcode === "LOAD_PROPERTY_STATIC_KNOWN_OWN_SLOT",
			),
		).toMatchObject({
			stringIndex: 1,
			candidates: [
				{ shapeFunctionIndex: 0, shapeCacheIndex: 0, slot: 1 },
				{ shapeFunctionIndex: 0, shapeCacheIndex: 1, slot: 0 },
			],
		});
		expect(
			restored.runtime.functions[0]!.instructions.find(
				(instruction) => instruction.opcode === "STORE_PROPERTY_STATIC_KNOWN_OWN_SLOT",
			),
		).toMatchObject({
			stringIndex: 1,
			candidates: [
				{ shapeFunctionIndex: 0, shapeCacheIndex: 0, slot: 1 },
				{ shapeFunctionIndex: 0, shapeCacheIndex: 1, slot: 0 },
			],
		});

		const malformed = withRuntime(valid, {
			functions: valid.runtime.functions.map((fn, functionIndex) => ({
				...fn,
				instructions: fn.instructions.map((instruction) =>
					functionIndex === 0 &&
					instruction.opcode === "LOAD_PROPERTY_STATIC_KNOWN_OWN_SLOT"
						? {
								...instruction,
								candidates: [{ ...instruction.candidates[0]!, slot: 0 }],
							}
						: instruction,
				),
			})),
		});
		expect(() => serializeCompilerArtifact(malformed)).toThrow(
			/invalid known-own-slot access/,
		);
		const duplicate = withRuntime(valid, {
			functions: valid.runtime.functions.map((fn, functionIndex) => ({
				...fn,
				instructions: fn.instructions.map((instruction) =>
					functionIndex === 0 &&
					instruction.opcode === "LOAD_PROPERTY_STATIC_KNOWN_OWN_SLOT"
						? {
								...instruction,
								candidates: [instruction.candidates[0]!, instruction.candidates[0]!],
							}
						: instruction,
				),
			})),
		});
		expect(() => serializeCompilerArtifact(duplicate)).toThrow(
			/invalid known-own-slot access/,
		);
		const extraField = withRuntime(valid, {
			functions: valid.runtime.functions.map((fn, functionIndex) => ({
				...fn,
				instructions: fn.instructions.map((instruction) =>
					functionIndex === 0 &&
					instruction.opcode === "LOAD_PROPERTY_STATIC_KNOWN_OWN_SLOT"
						? {
								...instruction,
								candidates: [{ ...instruction.candidates[0]!, unexpected: true }],
							}
						: instruction,
				),
			})),
		});
		expect(() => serializeCompilerArtifact(extraField)).toThrow(
			/invalid known-own-slot access/,
		);
		const negativeZero = withRuntime(valid, {
			functions: valid.runtime.functions.map((fn, functionIndex) => ({
				...fn,
				instructions: fn.instructions.map((instruction) =>
					functionIndex === 0 &&
					instruction.opcode === "LOAD_PROPERTY_STATIC_KNOWN_OWN_SLOT"
						? {
								...instruction,
								candidates: [{ ...instruction.candidates[0]!, slot: -0 }],
							}
						: instruction,
				),
			})),
		});
		expect(() => serializeCompilerArtifact(negativeZero)).toThrow(
			/invalid known-own-slot access/,
		);

		const opcode = WIRE_OPCODES.indexOf("LOAD_PROPERTY_STATIC_KNOWN_OWN_SLOT");
		const encodedInstruction = [opcode, 6, 4, 2, 2, 0, 0, 2, 0, 2, 0];
		const instructionOffset = wire.findIndex((_, offset) =>
			encodedInstruction.every((byte, index) => wire[offset + index] === byte),
		);
		expect(instructionOffset).toBeGreaterThanOrEqual(0);
		const tampered = wire.slice();
		// Change the second candidate's slot ZigZag(0) to ZigZag(1), outside its shape.
		tampered[instructionOffset + encodedInstruction.length - 1] = 2;
		expect(() => deserializeCompilerArtifact(tampered)).toThrow(
			/invalid known-own-slot access/,
		);
	});

	it("rejects shape-case loads in a function without a selector", () => {
		const image = shapeCaseDefinition();
		const orphan = withRuntime(image, {
			functions: image.runtime.functions.map((fn) => ({
				...fn,
				instructions: fn.instructions.filter(
					(instruction) => instruction.opcode !== "SELECT_SHAPE_CASE",
				),
			})),
		});
		expect(() => serializeCompilerArtifact(orphan)).toThrow(
			/shape-case load has no selector/,
		);
	});

	it("round-trips and validates shared shape-case loads", () => {
		const valid = shapeCaseDefinition();
		const restored = deserializeCompilerArtifact(
			serializeCompilerArtifact(valid, { debugInfo: false }),
		);
		expect(restored.runtime.functions[0]!.instructions).toEqual(
			valid.runtime.functions[0]!.instructions,
		);

		const oneLoad = withRuntime(valid, {
			functions: valid.runtime.functions.map((fn) => ({
				...fn,
				instructions: fn.instructions
					.filter(
						(instruction) =>
							instruction.opcode !== "LOAD_PROPERTY_STATIC_SHAPE_CASE" ||
							instruction.stringIndex !== 1,
					)
					.map((instruction) =>
						instruction.opcode === "RETURN" ? { ...instruction, value: 4 } : instruction,
					),
			})),
		});
		expect(() => serializeCompilerArtifact(oneLoad)).toThrow(
			/shape-case selector use count/,
		);

		const wrongSlot = withRuntime(valid, {
			functions: valid.runtime.functions.map((fn) => ({
				...fn,
				instructions: fn.instructions.map((instruction) =>
					instruction.opcode === "LOAD_PROPERTY_STATIC_SHAPE_CASE" &&
					instruction.stringIndex === 1
						? { ...instruction, slots: [0] }
						: instruction,
				),
			})),
		});
		expect(() => serializeCompilerArtifact(wrongSlot)).toThrow(/invalid shape-case load/);

		const orphan = withRuntime(valid, {
			functions: valid.runtime.functions.map((fn) => ({
				...fn,
				instructions: fn.instructions.map((instruction) =>
					instruction.opcode === "LOAD_PROPERTY_STATIC_SHAPE_CASE"
						? { ...instruction, shapeCase: 0 }
						: instruction,
				),
			})),
		});
		expect(() => serializeCompilerArtifact(orphan)).toThrow(
			/shape-case selector use count/,
		);

		const barrierInstruction: BytecodeInstruction = {
			opcode: "CREATE_OBJECT",
			reserveSource: -1,
			slotReserve: 0,
			dst: 7,
		};
		const barrierFunctions = valid.runtime.functions.map((fn) => ({
			...fn,
			registerCount: 8,
			instructions: [
				...fn.instructions.slice(0, 4),
				barrierInstruction,
				...fn.instructions.slice(4),
			],
		}));
		const barrier = withBytecodeFunctions(valid, barrierFunctions);
		expect(() => serializeCompilerArtifact(barrier)).toThrow(
			/shape-case selector crosses an invalid instruction/,
		);

		const receiverRedefinition = withRuntime(valid, {
			functions: valid.runtime.functions.map((fn) => ({
				...fn,
				instructions: [
					...fn.instructions.slice(0, 5),
					{ opcode: "MOVE", dst: 2, src: 0 } as const,
					...fn.instructions.slice(5),
				],
			})),
		});
		expect(() => serializeCompilerArtifact(receiverRedefinition)).toThrow(
			/shape-case selector receiver is redefined/,
		);

		const encoded = serializeCompilerArtifact(valid, { debugInfo: false });
		const loadTag = WIRE_OPCODES.indexOf("LOAD_PROPERTY_STATIC_SHAPE_CASE");
		const encodedFirstLoad = [loadTag, 8, 4, 6, 0, 1, 0];
		const firstLoadOffset = encoded.findIndex((_, offset) =>
			encodedFirstLoad.every((byte, index) => encoded[offset + index] === byte),
		);
		expect(firstLoadOffset).toBeGreaterThanOrEqual(0);
		const receiverClobberWire = encoded.slice();
		// Make the first of two loads overwrite r2, the selector's receiver.
		receiverClobberWire[firstLoadOffset + 1] = 4;
		expect(() => deserializeCompilerArtifact(receiverClobberWire)).toThrow(
			/shape-case selector receiver is redefined/,
		);
	});

	it("checks full shape-selector lifetimes including a final load reusing its selector", () => {
		const image = shapeCaseDefinition();
		const original = image.runtime.functions[0]!.instructions;
		const runtime = (instructions: Array<BytecodeInstruction>) => ({
			...image.runtime,
			functions: image.runtime.functions.map((fn) => ({ ...fn, instructions })),
		});
		const padding: Array<BytecodeInstruction> = Array.from({ length: 1024 }, () => ({
			opcode: "CREATE_NUMBER",
			dst: 0,
			value: 3,
		}));
		expect(() => validateVmShapeCases(runtime([...padding, ...original]))).not.toThrow();
		expect(() =>
			validateVmShapeCases(
				runtime([...original.slice(0, -1), ...padding, { opcode: "RETURN", value: 3 }]),
			),
		).toThrow(/invalid shape-case selector use/);
		expect(() =>
			validateVmShapeCases(
				runtime([
					...original.slice(0, -1),
					{ opcode: "MOVE", dst: 3, src: 3 },
					original.at(-1)!,
				]),
			),
		).not.toThrow();
		expect(() =>
			validateVmShapeCases(
				runtime(
					original.map((instruction, ip) =>
						ip === 5 ? { ...instruction, dst: 3 } : instruction,
					),
				),
			),
		).not.toThrow();
		const mutable = runtime([...original]);
		expect(() => validateVmShapeCases(mutable)).not.toThrow();
		mutable.functions[0]!.instructions.push({ opcode: "RETURN", value: 3 });
		expect(() => validateVmShapeCases(mutable)).toThrow(
			/invalid shape-case selector use/,
		);
	});

	it("validates slots and lifetime certificates for a load overwriting its selector", () => {
		const image = shapeCaseDefinition();
		const original = image.runtime.functions[0]!.instructions;
		const load = original[5]!;
		if (load.opcode !== "LOAD_PROPERTY_STATIC_SHAPE_CASE")
			throw new Error("expected shape load");
		const finalLoad = { ...load, dst: load.shapeCase, icIndex: 2 };
		const check = (middle: Array<BytecodeInstruction>, last = finalLoad) =>
			validateVmShapeCases({
				...image.runtime,
				functions: image.runtime.functions.map((fn) => ({
					...fn,
					propertyIcCount: 3,
					instructions: [
						...original.slice(0, -1),
						...middle,
						last,
						{ opcode: "RETURN", value: 3 },
					],
				})),
			});
		expect(() => check([])).not.toThrow();
		expect(() => check([], { ...finalLoad, slots: [0] })).toThrow(
			/invalid shape-case load/,
		);
		expect(() => check([], { ...finalLoad, object: 0 })).toThrow(
			/invalid shape-case selector use/,
		);
		expect(() => check([{ opcode: "CREATE_UNDEFINED", dst: 2 }])).toThrow(
			/receiver is redefined/,
		);
		expect(() =>
			check([{ opcode: "CREATE_OBJECT", reserveSource: -1, slotReserve: 0, dst: 0 }]),
		).toThrow(/crosses an invalid instruction/);
		expect(() =>
			check(
				Array.from({ length: 65 }, () => ({ opcode: "CREATE_NUMBER", dst: 0, value: 3 })),
			),
		).toThrow(/use count or span/);
	});

	it("validates portable precompiled shape descriptors independently of bytecode", () => {
		const valid = knownOwnSlotDefinition();
		expect(() =>
			serializeCompilerArtifact(withRuntime(valid, { precompiledLiteralShapes: [] })),
		).toThrow(/invalid known-own-slot access/);
		expect(() =>
			serializeCompilerArtifact(
				withRuntime(valid, {
					precompiledLiteralShapes: [
						valid.runtime.precompiledLiteralShapes[0]!,
						valid.runtime.precompiledLiteralShapes[0]!,
					],
				}),
			),
		).toThrow(/invalid precompiled literal shape/);

		for (const units of [[0x30], [..."__proto__"].map((unit) => unit.charCodeAt(0))]) {
			expect(() =>
				serializeCompilerArtifact(
					withRuntime(valid, {
						stringConstants: [...valid.runtime.stringConstants, units],
						precompiledLiteralShapes: [
							{
								functionIndex: 0,
								shapeCacheIndex: 0,
								keyStringIndices: [valid.runtime.stringConstants.length],
							},
						],
					}),
				),
			).toThrow(/invalid precompiled literal shape/);
		}

		expect(() =>
			serializeCompilerArtifact(
				withRuntime(valid, {
					stringConstants: [
						...valid.runtime.stringConstants,
						[...valid.runtime.stringConstants[0]!],
					],
					precompiledLiteralShapes: [
						{
							functionIndex: 0,
							shapeCacheIndex: 0,
							keyStringIndices: [0, valid.runtime.stringConstants.length],
						},
					],
				}),
			),
		).toThrow(/invalid precompiled literal shape/);
	});

	it("round-trips a definition with debug info", () => {
		const restored = deserializeCompilerArtifact(
			serializeCompilerArtifact(definition, { debugInfo: true }),
		);
		expect(restored).toEqual(definition);
	});

	it.each([-1, 0, 7, CORE_MAX_SHAPED_OBJECT_SLOTS + 1])(
		"enforces bounded object slot reserves (%s)",
		(slotReserve) => {
			const operation: BytecodeInstruction = {
				opcode: "CREATE_OBJECT",
				dst: 0,
				reserveSource: 1,
				slotReserve,
			};
			const runtime = {
				...definition.runtime,
				functions: definition.runtime.functions.map((fn, index) =>
					index === 0 ? { ...fn, instructions: [operation], positions: [0] } : fn,
				),
			};
			const wire = serializeRuntimeImage(runtime);
			if (slotReserve < 0 || slotReserve > CORE_MAX_SHAPED_OBJECT_SLOTS)
				expect(() => deserializeRuntimeImage(wire)).toThrow(
					/invalid object slot reserve/,
				);
			else
				expect(deserializeRuntimeImage(wire).functions[0]!.instructions).toEqual([
					operation,
				]);
		},
	);

	it.each([0, 1, 2])("round-trips data-property copy mode %s", (copyMode) => {
		const operation: BytecodeInstruction = {
			opcode: "COPY_DATA_PROPERTIES",
			copyMode,
			slotReserve: CORE_MAX_SHAPED_OBJECT_SLOTS,
			dst: 0,
			src: 1,
			excludedCount: 0,
			excluded: [],
		};
		const runtime = {
			...definition.runtime,
			functions: definition.runtime.functions.map((fn, index) =>
				index === 0 ? { ...fn, instructions: [operation], positions: [0] } : fn,
			),
		};
		expect(
			deserializeRuntimeImage(serializeRuntimeImage(runtime)).functions[0]!.instructions,
		).toEqual([operation]);
	});

	it.each([
		{ copyMode: -1, slotReserve: 0, excludedCount: 0, excluded: [] },
		{ copyMode: 3, slotReserve: 0, excludedCount: 0, excluded: [] },
		{ copyMode: 1, slotReserve: -1, excludedCount: 0, excluded: [] },
		{
			copyMode: 1,
			slotReserve: CORE_MAX_SHAPED_OBJECT_SLOTS + 1,
			excludedCount: 0,
			excluded: [],
		},
		{ copyMode: 2, slotReserve: 0, excludedCount: 1, excluded: [2] },
	])("rejects invalid fresh-copy operands %j", (fields) => {
		const operation: BytecodeInstruction = {
			opcode: "COPY_DATA_PROPERTIES",
			dst: 0,
			src: 1,
			...fields,
		};
		const runtime = {
			...definition.runtime,
			functions: definition.runtime.functions.map((fn, index) =>
				index === 0 ? { ...fn, instructions: [operation], positions: [0] } : fn,
			),
		};
		expect(() => serializeRuntimeImage(runtime)).toThrow(
			/invalid data-property copy mode/,
		);
	});

	it("round-trips and validates constructor slot reserves", () => {
		const withReserve = (
			constructorSlotReserve: number,
			isDerivedConstructor = false,
			flags: Partial<BytecodeFunction> = {},
		) =>
			withRuntime(definition, {
				functions: definition.runtime.functions.map((fn, index) =>
					index === 0
						? {
								...fn,
								isClassConstructor: true,
								isDerivedConstructor,
								constructorSlotReserve,
								...flags,
							}
						: fn,
				),
			});
		const valid = withReserve(CORE_MAX_SHAPED_OBJECT_SLOTS);
		expect(
			deserializeCompilerArtifact(serializeCompilerArtifact(valid)).runtime.functions[0]!
				.constructorSlotReserve,
		).toBe(CORE_MAX_SHAPED_OBJECT_SLOTS);
		const derived = withReserve(7, true);
		expect(
			deserializeCompilerArtifact(serializeCompilerArtifact(derived)).runtime
				.functions[0]!.constructorSlotReserve,
		).toBe(7);
		const ordinary = withReserve(2, false, {
			isClassConstructor: false,
			hasPrototype: true,
		});
		expect(
			deserializeCompilerArtifact(serializeCompilerArtifact(ordinary)).runtime
				.functions[0]!.constructorSlotReserve,
		).toBe(2);
		for (const invalid of [
			withReserve(CORE_MAX_SHAPED_OBJECT_SLOTS + 1),
			withReserve(1, true, { isClassConstructor: false, hasPrototype: true }),
			withReserve(1, false, { isClassConstructor: false, hasPrototype: false }),
			withReserve(1, false, { isGenerator: true }),
			withReserve(1, false, { isAsync: true }),
		]) {
			expect(() => serializeCompilerArtifact(invalid)).toThrow(
				/invalid constructor slot reserve/,
			);
		}
	});

	it("round-trips portable exact and guarded script targets", () => {
		const exactInstructions: Array<BytecodeInstruction> = [
			{
				opcode: "CALL",
				dst: 0,
				callee: 1,
				thisValue: 2,
				exactFunctionIndex: 1,
				argumentCount: 0,
				arguments: [],
			},
			{
				opcode: "CONSTRUCT",
				dst: 0,
				callee: 1,
				exactFunctionIndex: 1,
				argumentCount: 0,
				arguments: [],
			},
			{
				opcode: "CALL",
				dst: 0,
				callee: 1,
				thisValue: 2,
				guardedFunctionIndices: [0, 1],
				argumentCount: 0,
				arguments: [],
			},
		];
		const runtimeProbe = withBytecodeFunctions(definition, [
			{
				...mainFn,
				instructions: exactInstructions,
				positions: [0, 0, 0],
				handlers: [],
			},
			genFn,
		]);
		const probe = withNativeFunctionPlan(runtimeProbe, 0, (plan) => ({
			...plan,
			instructions: plan.instructions.with(2, {
				kind: "call",
				guardedFunctionIndices: [0, 1],
			}),
		}));
		const restored = deserializeCompilerArtifact(serializeCompilerArtifact(probe));
		expect(restored.runtime.functions[0]!.instructions).toEqual(exactInstructions);
		expect(restored.native.functions[0]!.instructions[2]).toEqual({
			kind: "call",
			guardedFunctionIndices: [0, 1],
		});
	});

	it("round-trips and validates guarded numeric and collection call hints", () => {
		const calls: Array<BytecodeInstruction> = [
			{
				opcode: "CALL",
				dst: 0,
				callee: 1,
				thisValue: 2,
				guardedMathCall: { kind: "unary", operation: "Math.round" },
				argumentCount: 1,
				arguments: [3],
			},
			{
				opcode: "CALL",
				dst: 0,
				callee: 1,
				thisValue: 2,
				guardedMathCall: { kind: "binary", operation: "Math.max" },
				argumentCount: 2,
				arguments: [3, 4],
			},
			{
				opcode: "CALL",
				dst: 0,
				callee: 1,
				thisValue: 2,
				guardedBuiltinCall: { operation: "Map.prototype.set" },
				argumentCount: 2,
				arguments: [3, 4],
			},
			{
				opcode: "CALL",
				dst: 0,
				callee: 1,
				thisValue: 2,
				guardedBuiltinCall: { operation: "Array.prototype.push" },
				argumentCount: 4,
				arguments: [3, 4, 3, 4],
			},
			...(
				[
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
				] as const
			).flatMap((operation) =>
				[0, 1, 5].map((argumentCount): BytecodeInstruction => ({
					opcode: "CALL",
					dst: 0,
					callee: 1,
					thisValue: 2,
					guardedBuiltinCall: { operation },
					argumentCount,
					arguments: Array.from({ length: argumentCount }, () => 3),
				})),
			),
		];
		const withCalls = (instructions: Array<BytecodeInstruction>): ProgramImage =>
			withBytecodeFunctions(definition, [
				{
					...mainFn,
					registerCount: 5,
					instructions,
					positions: instructions.map(() => 0),
					handlers: [],
				},
			]);
		const restored = deserializeCompilerArtifact(
			serializeCompilerArtifact(withCalls(calls), { debugInfo: false }),
		);
		expect(restored.runtime.functions[0]!.instructions).toEqual(calls);
		expect(() =>
			serializeCompilerArtifact(
				withCalls([
					{
						opcode: "CALL",
						dst: 0,
						callee: 1,
						thisValue: 2,
						guardedMathCall: { kind: "unary", operation: "Math.round" },
						argumentCount: 2,
						arguments: [3, 4],
					},
				]),
			),
		).toThrow("invalid guarded Math call");
		expect(() =>
			serializeCompilerArtifact(
				withCalls([
					{
						opcode: "CALL",
						dst: 0,
						callee: 1,
						thisValue: 2,
						guardedMathCall: { kind: "unary", operation: "Math.round" },
						guardedBuiltinCall: { operation: "Map.prototype.get" },
						argumentCount: 1,
						arguments: [3],
					},
				]),
			),
		).toThrow("invalid guarded builtin call");
		expect(() =>
			serializeCompilerArtifact(
				withCalls([
					{
						opcode: "CALL",
						dst: 0,
						callee: 1,
						thisValue: 2,
						guardedBuiltinCall: { operation: "Array.prototype.push" },
						argumentCount: 5,
						arguments: [3, 4, 3, 4, 3],
					},
				]),
			),
		).toThrow("invalid guarded builtin call");
	});

	it("validates stack-object access keys at both wire boundaries", () => {
		const valid = stackObjectDefinition();
		const wire = serializeCompilerArtifact(valid, { debugInfo: false });
		expect(
			deserializeCompilerArtifact(wire).native.functions[0]!.specializations,
		).toEqual(valid.native.functions[0]!.specializations);

		const region = valid.native.functions[0]!.specializations[0]!;
		if (region.kind !== "stack-object-plan") throw new Error("expected stack region");
		const malformed = withNativeFunctionPlan(valid, 0, (plan) => ({
			...plan,
			specializations: [
				{
					...region,
					sites: [
						{
							...region.sites[0]!,
							accesses: [
								{ ip: 3, slot: 1 },
								{ ip: 4, slot: 0 },
							],
						},
					],
				},
			],
		}));
		expect(() => serializeCompilerArtifact(malformed, { debugInfo: false })).toThrow(
			/invalid stack-object plan region/,
		);

		const tampered = wire.slice();
		// The single site's access slot is followed by inheritedIp=-1 and an empty
		// materialization table. Change ZigZag(1) to ZigZag(0) without changing size.
		expect(tampered.at(-3)).toBe(2);
		tampered[tampered.length - 3] = 0;
		expect(() => deserializeCompilerArtifact(tampered)).toThrow(
			/invalid stack-object plan region/,
		);
	});

	it("requires one Core-selected physical representation per register", () => {
		expect(() =>
			serializeCompilerArtifact(
				withNativeFunctionPlan(definition, 0, (plan) => ({
					...plan,
					registerRepresentations: plan.registerRepresentations.slice(1),
				})),
			),
		).toThrow(/invalid register representations/);
		expect(() =>
			serializeCompilerArtifact(
				withNativeFunctionPlan(definition, 0, (plan) => ({
					...plan,
					registerRepresentations: plan.registerRepresentations.with(0, "number"),
				})),
			),
		).toThrow(/invalid register representations/);
	});

	it("round-trips every guarded builtin with world and epoch dependencies", () => {
		const operations = VM_GUARDED_BUILTIN_OPERATIONS;
		const dependencies = [
			{ kind: "world", fact: "primordials.locked" },
			{ kind: "epoch", family: "watched-methods" },
		] as const;
		for (const operation of operations) {
			for (const dependency of dependencies) {
				let replaced = false;
				const guardedDefinition = withNativeFunctionPlan(definition, 0, (plan, fn) => ({
					...plan,
					instructions: fn.instructions.map((instruction) => {
						if (replaced || instruction.opcode !== "CALL") return undefined;
						replaced = true;
						return {
							kind: "call",
							guardedBuiltinCall: {
								operation,
								guard: {
									dependencies: [dependency],
									obligations: ["fallback"],
								},
							},
						};
					}),
				}));
				expect(replaced).toBe(true);
				expect(
					deserializeCompilerArtifact(serializeCompilerArtifact(guardedDefinition)),
				).toEqual(guardedDefinition);
			}
		}
	});

	it("round-trips program-level semantic protector facts", () => {
		const semanticDefinition: ProgramImage = {
			...definition,
			native: {
				...definition.native,
				semanticProtectors: [
					{
						family: "primitive-methods",
						guard: {
							dependencies: [{ kind: "world", fact: "primordials.locked" }],
							obligations: ["fallback"],
						},
					},
					{
						family: "watched-methods",
						guard: {
							dependencies: [{ kind: "epoch", family: "watched-methods" }],
							obligations: ["fallback"],
						},
					},
					{
						family: "array-elements",
						guard: {
							dependencies: [{ kind: "epoch", family: "array-elements" }],
							obligations: ["fallback"],
						},
					},
				],
			},
		};
		expect(
			deserializeCompilerArtifact(serializeCompilerArtifact(semanticDefinition)),
		).toEqual(semanticDefinition);
	});
	it("retains native-code generation metadata for frontend cache hits", () => {
		const metadataInstructions: Array<BytecodeInstruction> = mainFn.instructions.map(
			(instruction) => {
				if (instruction.opcode === "LOAD_PROPERTY_STATIC") {
					return { ...instruction, stringIndex: 3 };
				}
				if (instruction.opcode === "CALL") {
					return { ...instruction, exactFunctionIndex: 1 };
				}
				return instruction;
			},
		);
		metadataInstructions.push({
			opcode: "CONSTRUCT",
			dst: 1,
			callee: 2,
			exactFunctionIndex: 0,
			argumentCount: 1,
			arguments: [3],
		});
		const nativeInstructions: Array<NativeInstructionPlan | undefined> =
			metadataInstructions.map((instruction) => {
				if (instruction.opcode === "LOAD_PROPERTY_STATIC") {
					return { kind: "primitive-string-length" };
				}
				if (instruction.opcode === "CALL") {
					return {
						kind: "call",
						directFunctionIndex: 1,
						directEntryId: 0,
						directFunctionCall: true,
						directCallTargetFunctionIndex: 0,
						guardedBuiltinCall: {
							operation: "String.prototype.charCodeAt",
							guard: {
								dependencies: [{ kind: "world", fact: "primordials.locked" }],
								obligations: ["fallback"],
							},
						},
						directStringCharCodeAtPosition: "inBounds",
					};
				}
				if (instruction.opcode === "CONSTRUCT") {
					return { kind: "construct", directFunctionIndex: 0 };
				}
				return undefined;
			});
		const cachedFunctions: Array<BytecodeFunction> = [
			{
				...mainFn,
				instructions: metadataInstructions,
				positions: [
					...mainFn.positions,
					...Array.from(
						{
							length: metadataInstructions.length - mainFn.instructions.length,
						},
						() => 2,
					),
				],
			},
			{
				...mainFn,
				registerCount: 2,
				capturedCount: 0,
				instructions: [
					{ opcode: "CREATE_STRING", dst: 1, stringIndex: 0 },
					{ opcode: "RETURN", value: 1 },
				],
				handlers: [],
				positions: [],
			},
		];
		const cachedDefinition = withNativeFunctionPlan(
			withBytecodeFunctions(
				withRuntime(definition, {
					stringConstants: [
						...definition.runtime.stringConstants,
						[..."length"].map((character) => character.charCodeAt(0)),
					],
				}),
				cachedFunctions,
			),
			0,
			(plan) => ({
				...plan,
				registerRepresentations: plan.registerRepresentations.map(
					(representation, register) =>
						register === 1 ? ("string" as const) : representation,
				),
				instructions: nativeInstructions,
			}),
		);

		const withEntry = withNativeFunctionPlan(cachedDefinition, 1, (plan) => ({
			...plan,
			directEntries: [
				{
					id: 0,
					parameterRepresentations: ["int32"],
					resultRepresentation: "string",
					registerRepresentations: ["int32", "string"],
					gc: { safepoints: [] },
				},
			],
		}));
		expect(deserializeCompilerArtifact(serializeCompilerArtifact(withEntry))).toEqual(
			withEntry,
		);
	});

	it("validates fresh dense indexed-fill reserve metadata", () => {
		const reserveDefinition = (reserveLength: number): ProgramImage =>
			withNativeFunctionPlan(
				withBytecodeFunctions(definition, [
					{
						...mainFn,
						registerCount: 1,
						instructions: [
							{
								opcode: "CREATE_ARRAY",
								dst: 0,
								length: 0,
							},
						],
						positions: [0],
						handlers: [],
					},
				]),
				0,
				(plan) => ({
					...plan,
					instructions: [{ kind: "fresh-dense-reserve", length: reserveLength }],
				}),
			);

		for (const invalid of [0, 65_537]) {
			expect(() => serializeCompilerArtifact(reserveDefinition(invalid))).toThrow(
				/invalid indexed-fill reserve metadata/,
			);
		}

		const malformed = serializeCompilerArtifact(reserveDefinition(1), {
			debugInfo: false,
		});
		// The instruction metadata ends in tag 12 + ZigZag i32(1), followed by
		// the empty tagged function-region table.
		expect(malformed.at(-3)).toBe(12);
		malformed[malformed.length - 2] = 0;
		expect(() => deserializeCompilerArtifact(malformed)).toThrow(
			/invalid indexed-fill reserve metadata/,
		);
	});

	it("round-trips portable exact Array length operations and rejects stale proofs", () => {
		const exactArrayLengthDefinition = (
			stringConstants: Array<Array<number>>,
			object = 1,
		): ProgramImage => {
			const image = withRuntime(
				withBytecodeFunctions(definition, [
					{
						...mainFn,
						registerCount: 2,
						instructions: [
							{ opcode: "CREATE_ARRAY", dst: 1, length: 3 },
							{
								opcode: "LOAD_PROPERTY_STATIC_ARRAY_LENGTH",
								dst: 0,
								object,
								stringIndex: 0,
								icIndex: 0,
							},
							{ opcode: "RETURN", value: 0 },
						],
						positions: [0, 0, 0],
						handlers: [],
					},
				]),
				{ stringConstants },
			);
			return withNativeFunctionPlan(image, 0, (plan) => ({
				...plan,
				instructions: [undefined, { kind: "exact-array-length" }, undefined],
			}));
		};
		const length = Array.from("length", (unit) => unit.charCodeAt(0));
		const valid = exactArrayLengthDefinition([length]);
		expect(deserializeCompilerArtifact(serializeCompilerArtifact(valid))).toEqual(valid);

		expect(() =>
			serializeCompilerArtifact(
				exactArrayLengthDefinition([Array.from("other", (unit) => unit.charCodeAt(0))]),
			),
		).toThrow(/invalid exact Array length operation/);
		expect(() =>
			serializeCompilerArtifact(exactArrayLengthDefinition([length], 2)),
		).toThrow(/invalid exact Array length operation/);
	});

	it("round-trips and rejects operation-local specialization facts", () => {
		const withInstruction = (
			instruction: BytecodeInstruction,
			nativeInstruction: NativeInstructionPlan,
		): ProgramImage =>
			withNativeFunctionPlan(
				withBytecodeFunctions(definition, [
					{
						...mainFn,
						registerCount: 4,
						instructions: [instruction],
						positions: [0],
						handlers: [],
					},
				]),
				0,
				(plan) => ({ ...plan, instructions: [nativeInstruction] }),
			);
		const privateStore: Extract<BytecodeInstruction, { opcode: "DEFINE_PROPERTY" }> = {
			opcode: "DEFINE_PROPERTY",
			object: 0,
			key: 1,
			value: 2,
			enumerable: true,
			writable: true,
			configurable: true,
		};
		for (const mode of ["indexed", "append"] as const) {
			const image = withInstruction(privateStore, { kind: "private-array-store", mode });
			expect(deserializeCompilerArtifact(serializeCompilerArtifact(image))).toEqual(
				image,
			);
			for (const flag of ["enumerable", "writable", "configurable"] as const)
				expect(() =>
					serializeCompilerArtifact(
						withInstruction(
							{ ...privateStore, [flag]: false },
							{ kind: "private-array-store", mode },
						),
					),
				).toThrow(/invalid private Array store/);
		}
		expect(() =>
			serializeCompilerArtifact(
				withInstruction(privateStore, {
					kind: "private-array-store",
					mode: "invalid",
				} as unknown as NativeInstructionPlan),
			),
		).toThrow(/invalid private Array store/);
		expect(() =>
			serializeCompilerArtifact(
				withInstruction(
					{ opcode: "CREATE_NUMBER", dst: 0, value: 1 },
					{ kind: "private-array-store", mode: "indexed" },
				),
			),
		).toThrow(/opcode mismatch/);
		const exactTypedArrayStore = withInstruction(
			{
				opcode: "STORE_PROPERTY",
				object: 0,
				key: 1,
				value: 2,
				icIndex: 0,
			},
			{ kind: "exact-typed-array-element", elementKind: "Uint16Array" },
		);
		const ownData = withInstruction(
			{
				opcode: "LOAD_PROPERTY_STATIC",
				dst: 0,
				object: 1,
				stringIndex: 1,
				icIndex: 0,
			},
			{ kind: "known-own-data" },
		);
		expect(deserializeCompilerArtifact(serializeCompilerArtifact(ownData))).toEqual(
			ownData,
		);
		expect(() =>
			serializeCompilerArtifact(
				withInstruction(
					{ opcode: "CREATE_NUMBER", dst: 0, value: 1 },
					{ kind: "known-own-data" },
				),
			),
		).toThrow(/opcode mismatch/);
		expect(
			deserializeCompilerArtifact(serializeCompilerArtifact(exactTypedArrayStore)),
		).toEqual(exactTypedArrayStore);
		const containedTypedArrayStore = withInstruction(
			{
				opcode: "STORE_PROPERTY",
				object: 0,
				key: 1,
				value: 2,
				icIndex: 0,
			},
			{ kind: "contained-fixed-typed-array-element", elementKind: "Uint16Array" },
		);
		expect(
			deserializeCompilerArtifact(serializeCompilerArtifact(containedTypedArrayStore)),
		).toEqual(containedTypedArrayStore);
		const packedRestArrayLoad = withInstruction(
			{
				opcode: "LOAD_PROPERTY",
				dst: 0,
				object: 1,
				key: 2,
				icIndex: 0,
			},
			{ kind: "exact-packed-rest-array-element", startIndex: 2 },
		);
		expect(
			deserializeCompilerArtifact(serializeCompilerArtifact(packedRestArrayLoad)),
		).toEqual(packedRestArrayLoad);
		const length = Array.from("length", (unit) => unit.charCodeAt(0));
		const containedTypedArrayLength = withRuntime(
			withInstruction(
				{
					opcode: "LOAD_PROPERTY_STATIC",
					dst: 0,
					object: 1,
					stringIndex: 0,
					icIndex: 0,
				},
				{ kind: "contained-fixed-typed-array-length" },
			),
			{ stringConstants: [length] },
		);
		expect(
			deserializeCompilerArtifact(serializeCompilerArtifact(containedTypedArrayLength)),
		).toEqual(containedTypedArrayLength);
		expect(() =>
			serializeCompilerArtifact(
				withRuntime(containedTypedArrayLength, {
					stringConstants: [Array.from("other", (unit) => unit.charCodeAt(0))],
				}),
			),
		).toThrow(/invalid contained TypedArray length hint/);

		expect(() =>
			serializeCompilerArtifact(
				withInstruction(
					{
						opcode: "LOAD_PROPERTY_STATIC",
						dst: 0,
						object: 1,
						stringIndex: 1,
						icIndex: 0,
					},
					{ kind: "primitive-string-length" },
				),
			),
		).toThrow(/invalid primitive-String length hint/);
		expect(() =>
			serializeCompilerArtifact(
				withInstruction(
					{
						opcode: "CALL",
						dst: 0,
						callee: 1,
						thisValue: 2,
						argumentCount: 0,
						arguments: [],
					},
					{ kind: "call", directCallTargetFunctionIndex: 0 },
				),
			),
		).toThrow(/invalid CALL specialization metadata/);
		expect(() =>
			serializeCompilerArtifact(
				withInstruction(
					{
						opcode: "CONSTRUCT",
						dst: 0,
						callee: 1,
						argumentCount: 0,
						arguments: [],
					},
					{ kind: "construct", directFunctionIndex: 1 },
				),
			),
		).toThrow(/invalid direct CONSTRUCT target/);
		expect(() =>
			serializeCompilerArtifact(
				withInstruction(
					{
						opcode: "CALL",
						dst: 0,
						callee: 1,
						thisValue: 2,
						exactFunctionIndex: 0,
						argumentCount: 0,
						arguments: [],
					},
					{ kind: "call" },
				),
			),
		).toThrow(/invalid CALL specialization metadata/);
		expect(() =>
			serializeCompilerArtifact(
				withInstruction(
					{
						opcode: "CALL",
						dst: 0,
						callee: 1,
						thisValue: 2,
						guardedFunctionIndices: [0],
						argumentCount: 0,
						arguments: [],
					},
					{ kind: "call" },
				),
			),
		).toThrow(/invalid CALL specialization metadata/);
	});

	it("rejects duplicate explicit property cache identities", () => {
		expect(countPropertyIcSites(instructions)).toBe(mainFn.propertyIcCount);
		const invalidInstructions = instructions.map((instruction) =>
			instruction.opcode === "LOAD_PROPERTY_STATIC"
				? { ...instruction, icIndex: 1 }
				: instruction,
		);
		expect(() =>
			serializeCompilerArtifact(
				withRuntime(definition, {
					functions: [{ ...mainFn, instructions: invalidInstructions }],
				}),
			),
		).toThrow("invalid property IC index 1");
	});

	it("rejects literal-shape cache indices outside the function cache", () => {
		const invalidInstructions = instructions.map((instruction) =>
			instruction.opcode === "CREATE_OBJECT_SHAPED"
				? { ...instruction, shapeCacheIndex: 1 }
				: instruction,
		);
		expect(() =>
			serializeCompilerArtifact(
				withRuntime(definition, {
					functions: [{ ...mainFn, instructions: invalidInstructions }],
				}),
			),
		).toThrow(/invalid literal shape index 1/);
	});

	it("round-trips and validates persisted argument snapshot prefixes", () => {
		const snapshotInstructions: Array<BytecodeInstruction> = [
			{ opcode: "LOAD_ARGUMENT_COUNT", dst: 1 },
			{ opcode: "LOAD_ARGUMENT", dst: 2, index: 4 },
			{ opcode: "RETURN", value: 2 },
		];
		const snapshotDefinition = withBytecodeFunctions(definition, [
			{
				...mainFn,
				argumentSnapshotCount: 2,
				argumentSnapshotPlan: [
					{ destination: 1, source: -1 },
					{ destination: 2, source: 4 },
				],
				registerCount: 3,
				instructions: snapshotInstructions,
				handlers: [],
				positions: snapshotInstructions.map(() => 0),
			},
		]);
		const restored = deserializeCompilerArtifact(
			serializeCompilerArtifact(snapshotDefinition),
		);
		expect(restored.runtime.functions[0]!.argumentSnapshotCount).toBe(2);
		expect(restored.runtime.functions[0]!.instructions).toEqual(snapshotInstructions);

		expect(() =>
			serializeCompilerArtifact(
				withRuntime(snapshotDefinition, {
					functions: [
						{
							...snapshotDefinition.runtime.functions[0]!,
							argumentSnapshotCount: 1,
						},
					],
				}),
			),
		).toThrow("argument snapshot prefix mismatch");
	});

	it("snapshots arguments whose registers form cycles without losing a value", () => {
		// Arguments start in the frame registers that the snapshot overwrites.
		const snapshot = (snapshotInstructions: Array<BytecodeInstruction>) => {
			const registers = snapshotInstructions.map((_, index) => `argument ${index}`);
			let scratch: string | undefined;
			for (const move of buildArgumentSnapshotPlan({
				argumentSnapshotCount: snapshotInstructions.length,
				instructions: snapshotInstructions,
				parameterCount: 0,
				registerCount: snapshotInstructions.length,
			})) {
				const value =
					move.source === ARGUMENT_SNAPSHOT_SOURCE_COUNT
						? "count"
						: move.source === ARGUMENT_SNAPSHOT_SOURCE_SCRATCH
							? scratch
							: registers[move.source];
				if (move.destination < 0) scratch = value;
				else registers[move.destination] = value!;
			}
			return registers;
		};

		expect(
			snapshot([
				{ opcode: "LOAD_ARGUMENT", dst: 0, index: 1 },
				{ opcode: "LOAD_ARGUMENT", dst: 1, index: 0 },
			]),
		).toEqual(["argument 1", "argument 0"]);
		expect(
			snapshot([
				{ opcode: "LOAD_ARGUMENT", dst: 0, index: 1 },
				{ opcode: "LOAD_ARGUMENT", dst: 1, index: 2 },
				{ opcode: "LOAD_ARGUMENT", dst: 2, index: 0 },
			]),
		).toEqual(["argument 1", "argument 2", "argument 0"]);
		expect(
			snapshot([
				{ opcode: "LOAD_ARGUMENT_COUNT", dst: 0 },
				{ opcode: "LOAD_ARGUMENT", dst: 1, index: 0 },
			]),
		).toEqual(["count", "argument 0"]);
	});

	it("is a fixed point (re-serializing yields identical bytes)", () => {
		const buf1 = serializeCompilerArtifact(definition, { debugInfo: true });
		const buf2 = serializeCompilerArtifact(deserializeCompilerArtifact(buf1), {
			debugInfo: true,
		});
		expect(Array.from(buf2)).toEqual(Array.from(buf1));
	});

	it("round-trips effect-only instruction facts at the end of a compiler artifact", () => {
		const image = withBytecodeFunctions(definition, [
			{
				...mainFn,
				registerCount: 3,
				propertyIcCount: 0,
				literalShapeCount: 0,
				instructions: [
					{ opcode: "MOVE", dst: 1, src: 0 },
					{ opcode: "MOVE", dst: 2, src: 1 },
					{ opcode: "RETURN", value: 2 },
				],
				handlers: [],
				positions: [],
			},
		]);
		const facts = [{ effectMask: 0 }, { effectMask: 0 }, undefined];
		const withFacts = withNativeFunctionPlan(image, 0, (plan) => ({ ...plan, facts }));
		const restored = deserializeCompilerArtifact(serializeCompilerArtifact(withFacts));
		expect(restored.native.functions[0]?.facts).toEqual(facts);
	});

	it("round-trips a RegExp.exec projection that only checks for null", () => {
		const source = `
			function matches(str) { return /b+c/.exec(str) !== null; }
			console.log(matches(process.argv[2]));
		`;
		const semantic = analyzeSourceAndRunSemanticAnalysis(
			source,
			"regexp-null-check.js",
			parseScript(source, { strict: false }),
		);
		const image = compileSemanticProgramToProgramImage(semantic, {
			optimization: "development",
		});
		const projections = (program: ProgramImage) =>
			program.native.functions.flatMap((fn) =>
				fn.specializations.filter((region) => region.kind === "regexp-exec-projection"),
			);
		const original = projections(image);
		expect(original).toContainEqual(
			expect.objectContaining({ nullChecks: [expect.anything()], loads: [] }),
		);
		const { compilerWire } = serializeProgramImageArtifacts(image);
		expect(projections(deserializeCompilerArtifact(compilerWire))).toEqual(original);
	});

	it("rejects stale compiler artifacts before interpreting primordial indices", () => {
		const buffer = serializeCompilerArtifact(definition);
		new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength).setUint32(
			4,
			COMPILER_ARTIFACT_VERSION - 1,
			true,
		);
		expect(() => deserializeCompilerArtifact(buffer)).toThrow(
			`version ${COMPILER_ARTIFACT_VERSION - 1}, expected ${COMPILER_ARTIFACT_VERSION}`,
		);
	});
	it("rejects stale runtime wires before interpreting primordial indices", () => {
		const buffer = serializeRuntimeImage(definition.runtime);
		new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength).setUint32(
			4,
			WIRE_VERSION - 1,
			true,
		);
		expect(() => deserializeRuntimeImage(buffer)).toThrow(
			`version ${WIRE_VERSION - 1}, expected ${WIRE_VERSION}`,
		);
	});

	it.each([
		{ regexp: false, eval: true },
		{ regexp: true, eval: false },
		{ regexp: false, eval: false },
	])("round-trips the engine policy %o", (enginePolicy) => {
		const runtime = { ...definition.runtime, enginePolicy };
		expect(deserializeRuntimeImage(serializeRuntimeImage(runtime)).enginePolicy).toEqual(
			enginePolicy,
		);
	});

	it("drops debug tables when debugInfo is false", () => {
		const restored = deserializeCompilerArtifact(
			serializeCompilerArtifact(definition, { debugInfo: false }),
		);
		expect(restored.runtime.files).toEqual([]);
		expect(restored.runtime.sourcePositions).toEqual([]);
		for (const fn of restored.runtime.functions) {
			expect(fn.positions).toEqual([]);
			expect(fn.fileIndex).toBe(0);
		}
		// Non-debug payload survives intact.
		expect(restored.runtime.functions[0]!.instructions).toEqual(mainFn.instructions);
		expect(restored.runtime.bigintConstants).toEqual(definition.runtime.bigintConstants);
		expect(restored.runtime.stringConstants).toEqual(definition.runtime.stringConstants);
	});

	it("uses canonical u32 LEB128 at count boundaries", () => {
		for (const [count, encoding] of [
			[0, [0]],
			[127, [127]],
			[128, [0x80, 1]],
			[16_383, [0xff, 0x7f]],
			[16_384, [0x80, 0x80, 1]],
		] as const) {
			const functions: Array<BytecodeFunction> = [];
			const probe: ProgramImage = {
				...withRuntime(definition, {
					functions: [],
					functionCount: 0,
					stringConstants: [],
					bigintConstants: [],
					literalTemplateData: new Array<number>(count).fill(0xffffffff),
					files: [],
					sourcePositions: [],
					cjsModuleFunctionIndices: [],
					sourceBuiltinProviders: [],
				}),
				native: createConservativeNativePlan(functions),
			};
			const wire = serializeCompilerArtifact(probe, { debugInfo: false });
			// Fixed magic/version, one-byte flags/engine policy/global/entry length, the
			// entry bytes, then one-byte string and bigint counts.
			const literalCountOffset =
				14 + new TextEncoder().encode(probe.runtime.entrypointPath).length;
			expect(
				Array.from(
					wire.subarray(literalCountOffset, literalCountOffset + encoding.length),
				),
			).toEqual(encoding);
			expect(deserializeCompilerArtifact(wire).runtime.literalTemplateData).toEqual(
				probe.runtime.literalTemplateData,
			);
		}
	});

	it("rejects truncated, overflowing, and non-canonical varints", () => {
		const wire = serializeCompilerArtifact(definition, { debugInfo: false });
		const replaceFlags = (bytes: Array<number>): Uint8Array =>
			Uint8Array.from([...wire.subarray(0, 8), ...bytes, ...wire.subarray(9)]);

		expect(() =>
			deserializeCompilerArtifact(Uint8Array.from([...wire.subarray(0, 8), 0x80])),
		).toThrow();
		expect(() =>
			deserializeCompilerArtifact(replaceFlags([0x80, 0x80, 0x80, 0x80, 0x10])),
		).toThrow(/invalid u32 varint/);
		expect(() => deserializeCompilerArtifact(replaceFlags([0x80, 0]))).toThrow(
			/non-canonical u32 varint/,
		);
	});

	it("rejects trailing data", () => {
		const wire = serializeCompilerArtifact(definition);
		expect(() => deserializeCompilerArtifact(Uint8Array.from([...wire, 0]))).toThrow(
			/trailing data/,
		);
	});

	it("rejects negative direct argument indices", () => {
		const probe = withBytecodeFunctions(definition, [
			{
				...mainFn,
				argumentSnapshotCount: 1,
				instructions: [{ opcode: "LOAD_ARGUMENT", dst: 1, index: -1 }],
			},
		]);
		expect(() => serializeCompilerArtifact(probe)).toThrow(/negative argument index/);
	});

	it("rejects out-of-range portable exact script-function targets", () => {
		const probe = withRuntime(definition, {
			functions: [
				{
					...mainFn,
					instructions: [
						{
							opcode: "CONSTRUCT",
							dst: 0,
							callee: 1,
							exactFunctionIndex: 1,
							argumentCount: 0,
							arguments: [],
						},
					],
				},
			],
			functionCount: 1,
		});
		expect(() => serializeCompilerArtifact(probe)).toThrow(
			/invalid exact script-function target/,
		);
	});

	it.each([
		[[0, 0], undefined],
		[[1, 0], undefined],
		[[0, 2], undefined],
		[[0, 1], 0],
	])("rejects non-canonical portable guarded script targets", (targets, exact) => {
		const probe = withRuntime(definition, {
			functions: definition.runtime.functions.map((fn, functionIndex) =>
				functionIndex !== 0
					? fn
					: {
							...fn,
							instructions: [
								{
									opcode: "CALL",
									dst: 0,
									callee: 1,
									thisValue: 2,
									...(exact === undefined ? {} : { exactFunctionIndex: exact }),
									guardedFunctionIndices: targets,
									argumentCount: 0,
									arguments: [],
								},
							],
						},
			),
		});
		expect(() => serializeCompilerArtifact(probe)).toThrow(
			/invalid guarded script-function targets/,
		);
	});

	it.each([
		[0, [], []],
		[65, new Array<number>(65).fill(0), new Array<number>(65).fill(0)],
		[2, [0], [0, 1]],
		[2, [0, 1], [0]],
	])(
		"rejects invalid shaped object operands",
		(count, keyStringIndices, valueRegisters) => {
			const probe = withBytecodeFunctions(definition, [
				{
					...mainFn,
					instructions: [
						{
							opcode: "CREATE_OBJECT_SHAPED",
							dst: 0,
							count,
							keyStringIndices,
							valueRegisters,
							shapeCacheIndex: 0,
						},
					],
				},
			]);
			expect(() => serializeCompilerArtifact(probe)).toThrow(
				/invalid shaped object operands/,
			);
		},
	);

	it("rejects a buffer with a bad magic", () => {
		const buf = serializeCompilerArtifact(definition);
		buf[0] = 0;
		expect(() => deserializeCompilerArtifact(buf)).toThrow(/bad magic/);
	});

	it("round-trips portable host install manifests", () => {
		const restored = deserializeCompilerArtifact(
			serializeCompilerArtifact(hostDefinition),
		);
		expect(restored.runtime.hostInstalls).toEqual(hostDefinition.runtime.hostInstalls);
	});

	it("rejects string constants above the runtime UTF-16 limit", () => {
		const oversized = withRuntime(definition, {
			stringConstants: [new Array<number>(MAX_STRING_CODE_UNITS + 1)],
		});
		expect(() => serializeCompilerArtifact(oversized)).toThrow(
			/string constant has .* UTF-16 code units/,
		);
	});

	it("retains host installs in a stripped runtime image", () => {
		const restored = deserializeCompilerArtifact(
			serializeCompilerArtifact(hostDefinition, { debugInfo: false }),
		);
		expect(restored.runtime.hostInstalls).toEqual(hostDefinition.runtime.hostInstalls);
	});

	it("round-trips a compact module export at the end of a runtime image", () => {
		const moduleLinks = {
			imports: [],
			exports: [{ kind: "binding" as const, module: "/a.js", name: "x", slot: 0 }],
		};
		const runtime = { ...definition.runtime, entrypointPath: "/a.js", moduleLinks };
		const restored = deserializeRuntimeImage(serializeRuntimeImage(runtime));
		expect(restored.moduleLinks).toEqual(moduleLinks);
	});
});

describe("source builtin wire descriptors", () => {
	const provider = {
		id: "node:fixture",
		functionIndex: 0,
		state: [{ name: "fixture", slot: 0 }],
		imports: [{ module: "node:assert", name: "default", slot: 0 }],
	};
	it("round trips provider factories and deferred import slots", () => {
		const runtime = { ...definition.runtime, sourceBuiltinProviders: [provider] };
		expect(
			deserializeRuntimeImage(serializeRuntimeImage(runtime)).sourceBuiltinProviders,
		).toEqual([provider]);
	});
	it.each([
		["canonical id", { ...provider, id: "fixture" }],
		[
			"function target",
			{ ...provider, functionIndex: definition.runtime.functions.length },
		],
		[
			"native import id",
			{ ...provider, imports: [{ ...provider.imports[0]!, module: "assert" }] },
		],
		[
			"empty import name",
			{ ...provider, imports: [{ ...provider.imports[0]!, name: "" }] },
		],
		[
			"import slot",
			{
				...provider,
				imports: [{ ...provider.imports[0]!, slot: definition.runtime.globalCount }],
			},
		],
		[
			"duplicate import slots",
			{ ...provider, imports: [provider.imports[0]!, provider.imports[0]!] },
		],
		["empty state name", { ...provider, state: [{ name: "", slot: 0 }] }],
		[
			"state slot",
			{ ...provider, state: [{ name: "fixture", slot: definition.runtime.globalCount }] },
		],
		[
			"duplicate state cells",
			{ ...provider, state: [provider.state[0]!, provider.state[0]!] },
		],
	] satisfies Array<[string, typeof provider]>)(
		"rejects an invalid %s",
		(_name, value) => {
			expect(() =>
				serializeRuntimeImage({ ...definition.runtime, sourceBuiltinProviders: [value] }),
			).toThrow(/source builtin/);
		},
	);
	it("rejects duplicate canonical providers", () => {
		expect(() =>
			serializeRuntimeImage({
				...definition.runtime,
				sourceBuiltinProviders: [provider, provider],
			}),
		).toThrow(/source builtin/);
	});
});

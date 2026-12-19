import { describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../src/build-config.ts";
import { parseScript } from "../src/compiler/frontend/parser.ts";
import { analyzeSourceAndRunSemanticAnalysis } from "../src/compiler/frontend/semantic-analysis.ts";
import { compileSemanticProgramToProgramImage } from "../src/compiler/pipeline/compile-core.ts";
import { compileEntrypoint } from "../src/compiler/pipeline/compile-program.ts";
import {
	directBuiltinOperationIds,
	exactBuiltinCallDescriptor,
} from "../src/compiler/shared/builtin-registry.ts";
import { compilerProgramFactsFromConfig } from "../src/compiler/shared/compiler-facts.ts";
import { knownOperationIndex } from "../src/compiler/shared/known-operations.ts";
import {
	deserializeCompilerArtifact,
	serializeCompilerArtifact,
} from "../src/compiler/target/compiler-artifact-codec.ts";
import {
	DEFAULT_TRANSLATION_UNIT_POLICY,
	MIN_CODE_UNITS_FOR_LINK_COMPANIONS,
	NATIVE_C_HEADER_LINES,
	emitBatch,
	emitBatchWithSharedPrefix,
	emitProgramImage,
	emitProgramTranslationUnits,
	emitRelocatableNativeOverlayTranslationUnits,
} from "../src/compiler/target/emit-program-image.ts";
import type { GeneratedTranslationUnit } from "../src/compiler/target/emit-program-image.ts";
import { generatedDeclarationSymbols } from "../src/compiler/target/generated-declaration-references.ts";
import { lowerNativeStorage } from "../src/compiler/target/lower-native-storage.ts";
import {
	vmRegionLicense,
	vmSemanticProtectorGuard,
} from "../src/compiler/target/program-image.ts";
import type { ProgramImage } from "../src/compiler/target/program-image.ts";
import { createConservativeNativePlan } from "../src/compiler/target/program-image.ts";
import {
	directCompiledEntryKey,
	emitCompiledFunction,
} from "../src/compiler/target/render-native-c.ts";
import type {
	BytecodeFunction,
	BytecodeInstruction,
} from "../src/compiler/target/runtime-image.ts";
import {
	encodeVmValueOperand,
	vmSafepointRootMapsAreTrusted,
} from "../src/compiler/target/runtime-image.ts";
import { mergeProgramImages } from "../src/test262/program-image-merge.ts";
import {
	privateRootRegisters,
	rootMaskBits,
	withoutNativeFastEntries,
} from "./helpers/native-c-source.ts";
import {
	resolveNativeLinks,
	resolveOverlayUnitLinks,
	resolveSplitUnitLinks,
	splitSymbolFunctionIndex,
	TEST_RELOCATION,
} from "./helpers/native-relocation.ts";
import { compilePreciseProgramImage } from "./helpers/precise-roots.ts";
import { testPropertyCacheCount } from "./helpers/program-image.ts";
import { testProgramImage, withNativeFunctionPlan } from "./helpers/program-image.ts";
import { inspectStaticValueFunction } from "./helpers/static-values.ts";

function emitProgramTranslationUnitSources(
	image: ProgramImage,
	options: Parameters<typeof emitProgramTranslationUnits>[1] = {},
	maximum?: number,
): Array<string> {
	return resolveSplitUnitLinks(
		image,
		emitProgramTranslationUnits(
			image,
			options,
			maximum === undefined
				? undefined
				: { targetCodeUnits: maximum, maximumNativeFunctionCodeUnits: maximum },
		).map((unit) => unit.sourceChunks.join("")),
	);
}

function malFunctionRows(source: string): Array<Record<string, string>> {
	const declaration = NATIVE_C_HEADER_LINES.find((line) =>
		line.startsWith("#define MAL_FUNCTION_ROW("),
	)!;
	const fields = /^#define MAL_FUNCTION_ROW\(([^)]+)\)/
		.exec(declaration)![1]!
		.split(", ")
		.map((parameter) => parameter.replace(/_value$/, ""));
	return [...source.matchAll(/^\s+MAL_FUNCTION_ROW\((.*)\),$/gm)].map((match) => {
		const values = match[1]!.split(", ");
		expect(values).toHaveLength(fields.length);
		return Object.fromEntries(fields.map((field, index) => [field, values[index]!]));
	});
}

function namedFunctionIndex(image: ProgramImage, name: string): number {
	const index = image.runtime.functions.findIndex(
		(fn) =>
			String.fromCharCode(
				...(image.runtime.stringConstants[fn.nameStringIndex] ?? []),
			) === name,
	);
	expect(index).toBeGreaterThanOrEqual(0);
	return index;
}

function boxedNativeDefinition(
	index: number,
	linkage: "static" | "external" | "either" = "either",
): RegExp {
	const storage =
		linkage === "static" ? "static " : linkage === "either" ? "(?:static )?" : "";
	return new RegExp(
		`^${storage}(?:__attribute__\\(\\([^\\n]*\\)\\) )*MalValue mal_compiled_${index}(?:_full)?\\(MalVm \\*vm, MalValue this_value, const MalValue \\*args, i32 arg_count, MalValue new_target, MalEnv \\*env, MalValue callee, void \\*entry_state\\) \\{$`,
		"m",
	);
}

function boxedNativeFunction(source: string, index: number): string {
	const definition = boxedNativeDefinition(index, "static").exec(source);
	expect(definition).not.toBeNull();
	const start = definition!.index;
	const end = source.indexOf("\n}", start);
	expect(end).toBeGreaterThan(start + definition![0].length);
	return source.slice(start, end + 2);
}

const instructions: Array<BytecodeInstruction> = [
	{ opcode: "CREATE_F64", dst: 0, value: -0 },
	{ opcode: "CREATE_F64", dst: 0, value: Number.POSITIVE_INFINITY },
	{ opcode: "CREATE_F64", dst: 0, value: Number.NaN },
	{
		opcode: "CREATE_OBJECT_SHAPED",
		dst: 1,
		count: 2,
		keyIndices: [1, 2],
		valueRegisters: [3, 4],
		shapeCacheIndex: 0,
	},
	{
		opcode: "CREATE_MODULE_NAMESPACE",
		cacheSlot: -1,
		dst: 2,
		nameIndices: [1, 2],
		slots: [5, 6],
	},
	{
		opcode: "CREATE_TEMPLATE_OBJECT",
		dst: 3,
		cacheSlot: 1,
		cookedIndices: [1, -1],
		rawIndices: [2, 3],
	},
	{
		opcode: "CALL",
		dst: 4,
		callee: 5,
		thisValue: 6,
		argumentCount: 2,
		arguments: [7, 8],
	},
	{ opcode: "CONSTRUCT", dst: 5, callee: 6, argumentCount: 1, arguments: [9] },
	{
		opcode: "COPY_DATA_PROPERTIES",
		copyMode: 0,
		slotReserve: 0,
		dst: 6,
		src: 7,
		excludedCount: 2,
		excluded: [10, 11],
	},
	{
		opcode: "INIT_GLOBAL_VARS",
		nameStringIndices: [0, 2, 3],
		declarationConfigurable: true,
	},
	{
		opcode: "CREATE_PRIVATE_NAMES",
		ownerFunctionIndex: 0,
		capturedIndices: [1, 4],
	},
	{ opcode: "INIT_PRIVATE_FIELDS", object: 6, keyRegisters: [8, 9] },
	{
		opcode: "TYPEOF_COMPARE",
		dst: 7,
		src: 6,
		expected: "number",
		negated: true,
	},
	{ opcode: "RETURN", value: 6 },
];

const fn: BytecodeFunction = {
	nameStringIndex: -1,
	isGenerator: false,
	isAsync: false,
	parameterCount: 0,
	mappedArguments: false,
	mappedArgumentSlots: [],
	length: 0,
	registerCount: 12,
	capturedCount: 5,
	strict: true,
	needsArguments: false,
	argumentSnapshotCount: 0,
	argumentSnapshotPlan: [],
	isDerivedConstructor: false,
	isClassConstructor: false,
	constructorSlotReserve: 0,
	hasPrototype: false,
	propertyIcCount: testPropertyCacheCount(instructions),
	literalShapeCount: 1,
	instructions,
	handlers: [],
	fileIndex: 0,
	positions: [],
};

const definition: ProgramImage = testProgramImage({
	entrypointPath: "/fixture/entry.mjs",
	functionCount: 1,
	functions: [fn],
	stringConstants: [[], ["a".charCodeAt(0)], ["b".charCodeAt(0)], ["c".charCodeAt(0)]],
	bigintConstants: [],
	literalTemplateData: [],
	precompiledLiteralShapes: [],
	globalCount: 7,
	files: [],
	sourcePositions: [],
	cjsModuleFunctionIndices: [],
	sourceBuiltinProviders: [],
	hostInstalls: [],
});

function nativeEntryBudgetImage(): ProgramImage {
	const seed = { ...fn, capturedCount: 0, registerCount: 3 };
	const functions: Array<BytecodeFunction> = [
		{
			...seed,
			instructions: [
				{ opcode: "CREATE_FUNCTION", dst: 0, functionIndex: 1 },
				{ opcode: "CREATE_UNDEFINED", dst: 1 },
				{
					opcode: "CALL",
					dst: 2,
					callee: 0,
					thisValue: 1,
					argumentCount: 0,
					arguments: [],
					exactFunctionIndex: 1,
				},
				{ opcode: "RETURN", value: 2 },
			],
		},
		{
			...seed,
			instructions: [
				{ opcode: "CREATE_F64", dst: 0, value: 3 },
				{ opcode: "CREATE_F64", dst: 1, value: 7 },
				...Array.from(
					{ length: 150 },
					() =>
						({
							opcode: "BINARY",
							operator: "+",
							dst: 0,
							left: 0,
							right: 1,
						}) as const,
				),
				{ opcode: "RETURN", value: 0 },
			],
		},
	];
	let image = testProgramImage({
		...definition.runtime,
		functions,
		functionCount: 2,
	});
	image = withNativeFunctionPlan(image, 0, (plan) => ({
		...plan,
		instructions: plan.instructions.with(2, {
			kind: "call",
			directFunctionIndex: 1,
			directEntryId: 0,
		}),
	}));
	image = withNativeFunctionPlan(image, 1, (plan) => ({
		...plan,
		registerRepresentations: ["number", "number", "boxed"],
		gc: { safepoints: [] },
		directEntries: [
			{
				id: 0,
				parameterRepresentations: [],
				resultRepresentation: "number",
				registerRepresentations: ["boxed", "boxed", "boxed"],
				gc: plan.gc,
			},
		],
	}));
	return image;
}

function specializations(definition: ProgramImage) {
	return definition.native.functions.flatMap((fn) => fn.specializations);
}

function classConstructorSlotReserve(source: string): number {
	const semantic = analyzeSourceAndRunSemanticAnalysis(
		source,
		"constructor-slot-reserve.js",
		parseScript(source, { strict: false }),
	);
	const constructors = compileSemanticProgramToProgramImage(
		semantic,
	).runtime.functions.filter((fn) => fn.isClassConstructor);
	expect(constructors).toHaveLength(1);
	return constructors[0]!.constructorSlotReserve;
}

function withSpecializations(
	definition: ProgramImage,
	functionIndex: number,
	next: ProgramImage["native"]["functions"][number]["specializations"],
): ProgramImage {
	return withNativeFunctionPlan(definition, functionIndex, (owner) => ({
		...owner,
		specializations: next,
	}));
}

describe("emit-program-image instruction packing", () => {
	it("does not bootstrap mutually recursive frameless entries from planned callees", () => {
		const source = `const first=function first(value){return second(value);};const second=function second(value){return first(value);};globalThis.first=first;globalThis.second=second;`;
		const image = compilePreciseProgramImage(
			analyzeSourceAndRunSemanticAnalysis(source, "/recursive-fast-entries.mjs"),
			{ coreOptimizationBenchmarkAblation: { family: "inlining-cross-call" } },
		);
		const indices = ["first", "second"].map((name) => namedFunctionIndex(image, name));
		const output = emitProgramImage(image);
		for (const [position, index] of indices.entries()) {
			expect(
				image.native.functions[index]!.instructions.some(
					(plan) =>
						plan?.kind === "call" && plan.directFunctionIndex === indices[1 - position],
				),
			).toBe(true);
			expect(output).not.toMatch(new RegExp(`\\bbool mal_compiled_${index}_try\\(`));
		}
	});

	it("settles a recursive fast entry that fits only while its own entry is unavailable", () => {
		const image = lowerNativeStorage(
			compileEntrypoint(
				new URL("./local/recursive-fast-entry-cycle.mjs", import.meta.url).pathname,
				{
					buildConfig: resolveBuildConfig({
						engine: { primordials: "locked", eval: false, realms: false },
					}),
				},
			),
		);
		const source = emitProgramImage(image, { compiled: true });
		expect(source).toMatch(
			new RegExp(`\\bbool mal_compiled_${namedFunctionIndex(image, "locStart")}_try\\(`),
		);
	});

	it("declares later frameless callees before their first use in standalone and batch C", () => {
		const image = lowerNativeStorage(
			compileEntrypoint(
				new URL("./local/frameless-forward-call.js", import.meta.url).pathname,
				{
					buildConfig: resolveBuildConfig({
						engine: { primordials: "locked", eval: false, realms: false },
					}),
					coreOptimizationBenchmarkAblation: { family: "inlining-cross-call" },
				},
			),
		);
		const shared = emitBatchWithSharedPrefix(
			[image],
			{ compiled: true },
			image.runtime.functions.length,
		);
		const standalone = emitProgramImage(image, { compiled: true });
		for (const name of ["caller", "middle", "later"])
			expect(standalone).toMatch(
				new RegExp(
					`\\bbool mal_compiled_${namedFunctionIndex(image, name)}_try\\([^\\n]+\\) \\{`,
				),
			);
		for (const sources of [
			[standalone],
			[emitBatch([image], { compiled: true })],
			[shared.body, shared.shared],
			emitProgramTranslationUnitSources(image, { compiled: true }),
		]) {
			let callCount = 0;
			for (const source of sources) {
				const calls = [
					...source.matchAll(/(?:!|return )(mal_compiled_[A-Za-z0-9_]+_try)\(/g),
				];
				callCount += calls.length;
				for (const call of calls) {
					const declaration = source.indexOf(`bool ${call[1]}(`);
					expect(declaration).toBeGreaterThanOrEqual(0);
					expect(declaration).toBeLessThan(call.index);
				}
			}
			expect(callCount).toBeGreaterThan(0);
		}
	});

	it("refreshes callers when newly admitted callee paths change the result ABI", () => {
		const image = lowerNativeStorage(
			compileEntrypoint(
				new URL("./local/frameless-forward-call.js", import.meta.url).pathname,
				{
					buildConfig: resolveBuildConfig({
						engine: { primordials: "locked", eval: false, realms: false },
					}),
					coreOptimizationBenchmarkAblation: { family: "inlining-cross-call" },
				},
			),
		);
		const source = emitProgramImage(image, { compiled: true });
		const caller = namedFunctionIndex(image, "caller");
		const middle = namedFunctionIndex(image, "middle");
		const callerBody = source.match(
			new RegExp(`bool mal_compiled_${caller}_try\\([^\\n]+\\) \\{([\\s\\S]*?)^}`, "m"),
		)![1]!;
		expect(callerBody).toMatch(
			new RegExp(`mal_compiled_${middle}_try\\([^\\n]+creation_env\\)`),
		);
	});

	it("preserves unrestricted dependencies beside undefined-only full calls", () => {
		const image = lowerNativeStorage(
			compileEntrypoint(
				new URL("./local/frameless-forward-call.js", import.meta.url).pathname,
				{
					buildConfig: resolveBuildConfig({
						engine: { primordials: "locked", eval: false, realms: false },
					}),
					coreOptimizationBenchmarkAblation: { family: "inlining-cross-call" },
				},
			),
		);
		const source = emitProgramImage(image, { compiled: true });
		const caller = namedFunctionIndex(image, "argumentCaller");
		const middle = namedFunctionIndex(image, "argumentMiddle");
		const callerBody = source.match(
			new RegExp(`bool mal_compiled_${caller}_try\\([^\\n]+\\) \\{([\\s\\S]*?)^}`, "m"),
		)![1]!;
		expect(callerBody).toMatch(
			new RegExp(`return mal_compiled_${middle}_try\\([^\\n]+, out\\);`),
		);
	});

	it.each([false, true])(
		"reports a renderer bailout only when the function exceeds its C budget, limited=%s",
		(limited) => {
			const declined: Array<string> = [];
			let image = testProgramImage({
				...definition.runtime,
				files: ["/fixture/entry.mjs"],
				functions: [
					{
						...fn,
						capturedCount: 0,
						registerCount: 3,
						literalShapeCount: 0,
						propertyIcCount: 0,
						instructions: [
							{ opcode: "CREATE_F64", dst: 0, value: 1 },
							{ opcode: "CREATE_F64", dst: 1, value: 2 },
							{ opcode: "BINARY", operator: "+", dst: 2, left: 0, right: 1 },
							{ opcode: "RETURN", value: 2 },
						],
					},
				],
			});
			image = withNativeFunctionPlan(image, 0, (plan) => ({
				...plan,
				registerRepresentations: ["number", "number", "int32"],
				gc: { safepoints: [] },
			}));
			const maximum = NATIVE_C_HEADER_LINES.join("\n").length + 512;
			emitProgramTranslationUnits(
				image,
				{
					onRendererBailout: ({ file, name }) => declined.push(`${file}:${name}`),
				},
				limited
					? {
							targetCodeUnits: maximum,
							maximumNativeFunctionCodeUnits: maximum,
						}
					: undefined,
			);
			expect(declined).toEqual(limited ? ["/fixture/entry.mjs:"] : []);
		},
	);
	it("uses one polling typed body with and without debug information", () => {
		const out = inspectStaticValueFunction(
			`function loop(value,count){for(let index=0;index<count;index++)value=value*1.25-0.5;return value;}
			globalThis.loop=loop;globalThis.result=loop(3,7);`,
			"loop",
		);
		const entry = out.native.directEntries.find(
			(candidate) => (candidate.storage?.numericWorker?.pollingIps.length ?? 0) > 0,
		)!;
		expect(entry).toBeDefined();
		expect(out.image.runtime.files.length).toBeGreaterThan(0);
		const observed = emitProgramTranslationUnitSources(out.image, {
			compiled: true,
		}).join("\n");
		const stripped = emitProgramTranslationUnitSources(out.image, {
			compiled: true,
			debugInfo: false,
		}).join("\n");
		const fileless = deserializeCompilerArtifact(
			serializeCompilerArtifact(out.image, { debugInfo: false }),
		);
		const filelessObserved = emitProgramTranslationUnitSources(fileless, {
			compiled: true,
		}).join("\n");
		const symbol = `mal_direct_${out.native.functionIndex}_${entry.id}`;
		const definition = new RegExp(`\\b${symbol}\\([^\\n]+\\) \\{([\\s\\S]*?)^}`, "gm");
		for (const source of [observed, stripped, filelessObserved]) {
			expect(source).toContain(`${symbol}(vm,`);
			const bodies = [...source.matchAll(definition)];
			expect(bodies).toHaveLength(1);
			expect(bodies[0]![1]).toContain("mal_gc_safepoint(vm)");
		}
	});

	it("reserves slots for constructor own-property writes with or without known heritage", () => {
		expect(
			classConstructorSlotReserve(`
				class Record {
					constructor(value) {
						this.first = value;
						this.second = value + 1;
						this.first = value + 2;
					}
				}
				globalThis.Record = Record;
			`),
		).toBe(2);
		expect(
			classConstructorSlotReserve(`
				class Record {
					first = 1;
					second = 2;
				}
				globalThis.Record = Record;
			`),
		).toBe(2);
		expect(
			classConstructorSlotReserve(`
				class Record extends Object {
					constructor(value) {
						super();
						this.first = value;
					}
				}
				globalThis.Record = Record;
			`),
		).toBe(1);
	});

	it.each([
		["function", 2],
		["function*", 0],
		["async function", 0],
	] as const)("reserves ordinary constructor capacity for %s", (kind, reserve) => {
		const source = `${kind} Pair(left, right) {
			this.left = left;
			this.right = right;
			this.left = left;
		}
		globalThis.Pair = Pair;`;
		const semantic = analyzeSourceAndRunSemanticAnalysis(
			source,
			"ordinary-constructor-capacity.js",
			parseScript(source, { strict: false }),
		);
		const image = compileSemanticProgramToProgramImage(semantic);
		const restored = deserializeCompilerArtifact(serializeCompilerArtifact(image));
		for (const current of [image, restored]) {
			const constructor = current.runtime.functions.find(
				(fn) =>
					String.fromCharCode(
						...(current.runtime.stringConstants[fn.nameStringIndex] ?? []),
					) === "Pair",
			);
			expect(constructor).toBeDefined();
			expect(constructor!.constructorSlotReserve).toBe(reserve);
		}
	});

	it("combines semantic dependencies with one retained region twin", () => {
		const license = vmRegionLicense(
			[
				{
					dependencies: [{ kind: "epoch", family: "watched-methods" }],
					obligations: ["fallback"],
				},
				{
					dependencies: [
						{ kind: "epoch", family: "watched-methods" },
						{ kind: "epoch", family: "primitive-methods" },
					],
					obligations: ["fallback"],
				},
			],
			"on-demand",
			{ anchorIp: 0, mode: "per-use" },
		);
		expect(license).toEqual({
			guard: {
				dependencies: [
					{ kind: "epoch", family: "primitive-methods" },
					{ kind: "epoch", family: "watched-methods" },
				],
				obligations: ["fallback", "materialize"],
			},
			genericTwin: "retained",
			materialization: "on-demand",
			admission: { anchorIp: 0, mode: "per-use" },
		});
	});

	it("validates program semantic facts through one query surface", () => {
		const locked = {
			dependencies: [{ kind: "world" as const, fact: "primordials.locked" as const }],
			obligations: ["fallback" as const],
		};
		expect(
			vmSemanticProtectorGuard(
				[{ family: "array-elements", guard: locked }],
				"array-elements",
			),
		).toEqual(locked);
		expect(() =>
			vmSemanticProtectorGuard(
				[
					{ family: "array-elements", guard: locked },
					{ family: "array-elements", guard: locked },
				],
				"array-elements",
			),
		).toThrow("Duplicate array-elements semantic facts");
		expect(() =>
			vmSemanticProtectorGuard(
				[
					{
						family: "array-elements",
						guard: {
							dependencies: [{ kind: "epoch", family: "watched-methods" }],
							obligations: ["fallback"],
						},
					},
				],
				"array-elements",
			),
		).toThrow("array-elements semantic fact has a mismatched dependency");
	});

	it("emits complete data-property descriptor attributes", () => {
		const descriptorDefinition = {
			...definition,
			runtime: {
				...definition.runtime,
				functions: [
					{
						...fn,
						instructions: [
							{
								opcode: "DEFINE_PROPERTY" as const,
								object: 1,
								key: 2,
								value: 3,
								enumerable: true,
								writable: false,
								configurable: false,
							},
						],
					},
				],
			},
		};
		expect(emitProgramImage(descriptorDefinition, { compiled: false })).toContain(
			".as.define_property = { .object = 1, .key = 2, .value = 3, .enumerable = true, .writable = false, .configurable = false }",
		);
	});

	it("uses static define helpers only for non-index string keys", () => {
		const emitDefine = (key: string): string => {
			const defineInstructions: Array<BytecodeInstruction> = [
				{ opcode: "CREATE_OBJECT", reserveSource: -1, slotReserve: 0, dst: 0 },
				{ opcode: "CREATE_UNDEFINED", dst: 2 },
				{ opcode: "CREATE_STRING", dst: 1, stringIndex: 0 },
				{
					opcode: "DEFINE_PROPERTY",
					object: 0,
					key: 1,
					value: 2,
					enumerable: true,
					writable: true,
					configurable: true,
				},
				{ opcode: "RETURN", value: 0 },
			];
			const defineFunction: BytecodeFunction = {
				...fn,
				capturedCount: 0,
				registerCount: 3,
				propertyIcCount: testPropertyCacheCount(defineInstructions),
				literalShapeCount: 0,
				instructions: defineInstructions,
				positions: defineInstructions.map(() => 0),
			};
			const image = testProgramImage({
				entrypointPath: "/fixture/static-define.mjs",
				functionCount: 1,
				functions: [defineFunction],
				stringConstants: [[...key].map((unit) => unit.charCodeAt(0))],
				bigintConstants: [],
				literalTemplateData: [],
				precompiledLiteralShapes: [],
				globalCount: 0,
				files: [],
				sourcePositions: [],
				cjsModuleFunctionIndices: [],
				sourceBuiltinProviders: [],
				hostInstalls: [],
			});
			return emitProgramImage(
				{
					...image,
					native: createConservativeNativePlan(
						[defineFunction],
						image.runtime.stringConstants,
					),
				},
				{ compiled: true },
			);
		};

		expect(emitDefine("field")).toContain("mal_vm_op_define_property_static_cached(");
		expect(emitDefine("0")).not.toContain("mal_vm_op_define_property_static_cached(");
		expect(emitDefine("4294967294")).not.toContain(
			"mal_vm_op_define_property_static_cached(",
		);
		expect(emitDefine("4294967295")).toContain(
			"mal_vm_op_define_property_static_cached(",
		);
	});

	it.each([false, true])(
		"emits registered builtin tags into interpreted C with specialization=%s",
		(specialized) => {
			for (const operation of directBuiltinOperationIds) {
				const emitted = emitProgramImage(
					{
						...definition,
						runtime: {
							...definition.runtime,
							functions: [
								{
									...fn,
									instructions: [
										{
											opcode: "CALL_KNOWN",
											dst: 0,
											thisValue: 1,
											argumentCount: 1,
											arguments: [2],
											operation,
											...(specialized ? { specialized: operation } : {}),
										},
									],
								},
							],
						},
					},
					{ compiled: false },
				);
				const tag = specialized
					? `${exactBuiltinCallDescriptor(operation)!.cOperation} + 1`
					: "0";
				expect(emitted).toContain(
					`.operation = ${knownOperationIndex(operation)! << 4}u | ((u32) (${tag}) << 24) }`,
				);
			}
		},
	);

	it.each([
		{ operation: "Number.isInteger", specialized: "Number.isFinite" },
		{ operation: "Number.isFinite", specialized: "Number.isFinite", construct: true },
		{
			operation: "Number.isFinite",
			specialized: "Number.isFinite",
			argumentMode: "iterable",
		},
	])(
		"rejects incompatible fixed builtin tags before static C emission: %j",
		(metadata) => {
			const instruction = {
				opcode: "CALL_KNOWN",
				dst: 0,
				thisValue: 1,
				argumentCount: 1,
				arguments: [2],
				...metadata,
			} as BytecodeInstruction;
			const image = {
				...definition,
				runtime: {
					...definition.runtime,
					functions: [{ ...fn, instructions: [instruction] }],
				},
			};
			expect(() => emitProgramImage(image, { compiled: false })).toThrow(
				"invalid known builtin specialization",
			);
		},
	);

	it("emits one flattened side table and raw f64 words", () => {
		const output = emitProgramImage(definition, { compiled: false });
		expect(output).toContain(
			"static const i32 mal_function_0_instruction_data[] = { 2, 1, 2, 3, 4, 2, 1, 2, 5, 6, 2, 1, -1, 2, 3, 2, -1, 0, 7, 8, 0, 1, -1, 0, 9, 2, 10, 11, 3, 0, 2, 3, 2, 1, 4, 2, 8, 9 };",
		);
		for (const offset of [0, 5, 10, 15, 21, 25, 28, 32, 35]) {
			expect(output).toContain(`.data_offset = ${offset}`);
		}
		expect(output).toContain(".bits_low = 0x00000000u, .bits_high = 0x80000000u");
		expect(output).toContain(".bits_low = 0x00000000u, .bits_high = 0x7ff00000u");
		expect(output).toContain(".bits_low = 0x00000000u, .bits_high = 0x7ff80000u");
		const [functionRow] = malFunctionRows(output);
		expect(functionRow?.instruction_data).toBe("mal_function_0_instruction_data");
		expect(functionRow?.instruction_data_count).toBe("38");
		expect(output).toContain(
			".as.init_global_vars = { .data_offset = 28, .declaration_configurable = true }",
		);
		expect(output).toContain(
			".as.create_private_names = { .owner_function_index = 0, .data_offset = 32 }",
		);
		expect(output).toContain(
			".as.init_private_fields = { .object = 6, .data_offset = 35 }",
		);
		expect(output).toContain(
			".as.typeof_compare = { .dst = 7, .src = 6, .expected = MAL_TYPEOF_NUMBER, .negated = true }",
		);
	});

	it("emits guarded known-own-slot accesses in monolithic and split outputs", () => {
		const specializedInstructions: Array<BytecodeInstruction> = [
			{
				opcode: "CREATE_OBJECT_SHAPED",
				dst: 1,
				count: 2,
				keyIndices: [1, 2],
				valueRegisters: [3, 4],
				shapeCacheIndex: 0,
			},
			{
				opcode: "LOAD_PROPERTY_STATIC_KNOWN_OWN_SLOT",
				dst: 5,
				object: 1,
				stringIndex: 2,
				icIndex: 0,
				candidates: [{ shapeFunctionIndex: 0, shapeCacheIndex: 0, slot: 1 }],
			},
			{
				opcode: "STORE_PROPERTY_STATIC_KNOWN_OWN_SLOT",
				object: 1,
				value: 3,
				stringIndex: 2,
				icIndex: 1,
				candidates: [{ shapeFunctionIndex: 0, shapeCacheIndex: 0, slot: 1 }],
			},
			{ opcode: "RETURN", value: 5 },
		];
		const specializedFunction: BytecodeFunction = {
			...fn,
			propertyIcCount: testPropertyCacheCount(specializedInstructions),
			instructions: specializedInstructions,
			positions: specializedInstructions.map(() => 0),
		};
		const specialized: ProgramImage = {
			...definition,
			runtime: {
				...definition.runtime,
				precompiledLiteralShapes: [
					{ functionIndex: 0, shapeCacheIndex: 0, keyStringIndices: [1, 2] },
				],
				functions: [specializedFunction],
			},
			native: createConservativeNativePlan([specializedFunction]),
		};
		const interpreted = emitProgramImage(specialized, { compiled: false });
		const compiled = emitProgramImage(specialized, { compiled: true });
		const split = emitProgramTranslationUnitSources(
			specialized,
			{ compiled: true },
			Number.MAX_SAFE_INTEGER,
		).join("\n");
		const splitInterpreted = emitProgramTranslationUnitSources(
			specialized,
			{ compiled: false },
			Number.MAX_SAFE_INTEGER,
		).join("\n");

		for (const output of [interpreted, splitInterpreted]) {
			expect(output).toContain("MAL_OP_LOAD_PROPERTY_STATIC_KNOWN_OWN_SLOT");
			expect(output).toContain("MAL_OP_STORE_PROPERTY_STATIC_KNOWN_OWN_SLOT");
			expect(output).toContain(".load_property_static_known_own_slot");
			expect(output).toContain(".store_property_static_known_own_slot");
			expect(output).toContain("2, 1, 0, 0, 1");
		}
		for (const output of [interpreted, compiled, split, splitInterpreted]) {
			expect(output).toContain(
				"MalPrecompiledLiteralShape mal_precompiled_literal_shapes",
			);
			expect(output).toContain(".function_index = 0, .shape_cache_index = 0");
			expect(output).toContain(".precompiled_literal_shape_count = 1");
		}
		for (const output of [compiled, split]) {
			// Compiled functions omit bytecode, but their compact seed metadata must
			// remain in the otherwise-unused instruction-data field so the packed
			// MalFunction row does not grow.
			const [functionRow] = malFunctionRows(output);
			expect(functionRow?.instruction_count).toBe("0");
			expect(functionRow?.instructions).toBe("nullptr");
			expect(functionRow?.instruction_data).toBe("mal_function_0_instruction_data");
			expect(functionRow?.instruction_data_count).toBe("13");
			expect(output).toContain("{ 2, 0, 2, 1, 0, 0, 1, 1, 2, 1, 0, 0, 1 }");
			expect(output).toContain("mal_vm_try_load_known_own_slots(vm,");
			expect(output).toMatch(
				/mal_vm_try_load_known_own_slots\(vm,[^\n]+&__property_ic\[0\]/,
			);
			expect(output).toContain("mal_vm_op_load_property_ic(vm,");
			expect(output).toContain("mal_vm_try_store_known_own_slots(vm,");
			expect(output).toMatch(
				/mal_vm_try_store_known_own_slots\(vm,[^\n]+&__property_ic\[1\]/,
			);
			expect(output).toContain("mal_vm_op_store_property_ic(vm,");
		}

		const syntheticInstructions: Array<BytecodeInstruction> = [
			{ opcode: "CREATE_UNDEFINED", dst: 1 },
			{
				opcode: "LOAD_PROPERTY_STATIC_KNOWN_OWN_SLOT",
				dst: 5,
				object: 1,
				stringIndex: 2,
				icIndex: 0,
				candidates: [{ shapeFunctionIndex: 0, shapeCacheIndex: 0, slot: 1 }],
			},
			{ opcode: "RETURN", value: 5 },
		];
		const syntheticFunction: BytecodeFunction = {
			...specialized.runtime.functions[0]!,
			propertyIcCount: testPropertyCacheCount(syntheticInstructions),
			literalShapeCount: 1,
			instructions: syntheticInstructions,
			positions: syntheticInstructions.map(() => 0),
		};
		const synthetic: ProgramImage = {
			...specialized,
			runtime: {
				...specialized.runtime,
				functions: [syntheticFunction],
			},
			native: createConservativeNativePlan([syntheticFunction]),
		};
		for (const output of [
			emitProgramImage(synthetic, { compiled: true }),
			emitProgramImage(synthetic, { compiled: false }),
		]) {
			expect(malFunctionRows(output)[0]?.literal_shape_count).toBe("1");
			expect(output).toContain(".shape_cache_index = 0");
		}

		const malformedFunction: BytecodeFunction = {
			...specializedFunction,
			instructions: specializedInstructions.map((instruction) =>
				instruction.opcode === "LOAD_PROPERTY_STATIC_KNOWN_OWN_SLOT"
					? {
							...instruction,
							candidates: [{ ...instruction.candidates[0]!, slot: 0 }],
						}
					: instruction,
			),
		};
		const malformed: ProgramImage = {
			...specialized,
			runtime: { ...specialized.runtime, functions: [malformedFunction] },
			native: createConservativeNativePlan([malformedFunction]),
		};
		expect(() => emitProgramImage(malformed)).toThrow(/invalid known-own-slot access/);
		expect(() => emitProgramTranslationUnitSources(malformed)).toThrow(
			/invalid known-own-slot access/,
		);

		const duplicateShapeRowInstructions = [
			specializedInstructions[0]!,
			{ ...specializedInstructions[0]!, dst: 2 },
			...specializedInstructions.slice(1),
		] as Array<BytecodeInstruction>;
		const duplicateShapeRowFunction: BytecodeFunction = {
			...specialized.runtime.functions[0]!,
			instructions: duplicateShapeRowInstructions,
			positions: duplicateShapeRowInstructions.map(() => 0),
		};
		const duplicateShapeRow: ProgramImage = {
			...specialized,
			runtime: {
				...specialized.runtime,
				functions: [duplicateShapeRowFunction],
			},
			native: createConservativeNativePlan([duplicateShapeRowFunction]),
		};
		expect(() => emitProgramImage(duplicateShapeRow)).toThrow(/literal shape index/);
	});

	it("emits and references shared side tables in batches", () => {
		const output = emitBatch([definition, definition], { compiled: false });
		const tables = [...output.matchAll(/^static const i32 (\w+)\[\] = \{/gm)].filter(
			([, symbol]) => symbol!.startsWith("mal_shared_insn_data_"),
		);
		expect(tables).toHaveLength(1);
		const [table] = tables;
		expect(malFunctionRows(output).map((row) => row.instruction_data)).toEqual([
			table![1],
			table![1],
		]);
	});

	it("emits a shared batch prefix that depends only on the prefix", () => {
		const script = (source: string, file: string) =>
			compileSemanticProgramToProgramImage(
				analyzeSourceAndRunSemanticAnalysis(
					source,
					file,
					parseScript(source, { strict: false }),
				),
			);
		const harness = script(
			"function check(value, expected) { if (value !== expected) throw new Error(String(value)); }",
			"harness.js",
		);
		const batch = (test: string) => {
			const merged = mergeProgramImages([harness, script(test, "test.js")]);
			return emitBatchWithSharedPrefix(
				[merged.image],
				{ compiled: true },
				merged.functionBases[1]!,
			);
		};
		const first = batch("check([1, 2].length, 2);");
		const second = batch(
			"let total = 0; for (const x of [1, 2, 3]) total += x; check(total, 6);",
		);

		expect(first.shared).toBe(second.shared);
		const definitions = (source: string) =>
			[
				...source.matchAll(
					/^(?:(?:__attribute__\S*|MAL_COMPILED_FRAME) )*MalValue (mal_compiled_\d+_0)\(.*\{$/gm,
				),
			].map((match) => match[1]!);
		const prefixSymbols = definitions(first.shared);
		expect(prefixSymbols.length).toBeGreaterThan(0);
		expect(definitions(first.body).length).toBeGreaterThan(0);
		for (const symbol of prefixSymbols) {
			expect(definitions(first.body)).not.toContain(symbol);
			expect(first.body).toMatch(new RegExp(`^MalValue ${symbol}\\([^{]*\\);$`, "m"));
		}
	});

	it("shares immutable capture descriptors in ordinary and batch function tables", () => {
		const leaf: BytecodeFunction = {
			...fn,
			capturedCount: 0,
			closureCaptureOwners: [0],
			closureCaptureValues: [{ ownerFunctionIndex: 0, capturedIndex: 1 }],
			instructions: [
				{ opcode: "LOAD_CAPTURED", dst: 0, ownerFunctionIndex: 0, index: 1 },
				{ opcode: "RETURN", value: 0 },
			],
		};
		const functions = [fn, leaf, { ...leaf }];
		const image: ProgramImage = {
			...definition,
			runtime: {
				...definition.runtime,
				functionCount: functions.length,
				functions,
			},
			native: createConservativeNativePlan(functions),
		};
		for (const output of [
			emitProgramImage(image, { compiled: false }),
			emitBatch([image], { compiled: false }),
		]) {
			const rows = malFunctionRows(output);
			expect(rows[0]!.closure_captures).toBe("nullptr");
			expect(rows[1]!.closure_captures).not.toBe("nullptr");
			expect(rows[1]!.closure_captures).toBe(rows[2]!.closure_captures);
			expect(rows[1]!.closure_capture_owner_count).toBe("1");
			expect(output.match(/static const MalClosureCaptureValue /g)).toHaveLength(1);
			expect(output.match(/static const MalClosureCaptureLayout /g)).toHaveLength(1);
			expect(output).toContain(".value_count = 1");
			expect(output).toContain("{ .owner_function_index = 0, .captured_index = 1 }");
		}
	});

	it("rejects malformed runtime proofs from ordinary and batch C output", () => {
		const invalidCallFunction: BytecodeFunction = {
			...fn,
			instructions: fn.instructions.map((instruction) =>
				instruction.opcode === "CALL"
					? { ...instruction, callee: fn.registerCount }
					: instruction,
			),
		};
		const invalidCall: ProgramImage = {
			...definition,
			runtime: { ...definition.runtime, functions: [invalidCallFunction] },
			native: createConservativeNativePlan([invalidCallFunction]),
		};

		const exactLengthInstructions: Array<BytecodeInstruction> = [
			{
				opcode: "LOAD_PROPERTY_STATIC_ARRAY_LENGTH",
				dst: 0,
				object: 1,
				stringIndex: 0,
				icIndex: 0,
			},
			{ opcode: "RETURN", value: 0 },
		];
		const invalidLengthFunction: BytecodeFunction = {
			...fn,
			registerCount: 2,
			propertyIcCount: testPropertyCacheCount(exactLengthInstructions),
			literalShapeCount: 0,
			instructions: exactLengthInstructions,
			positions: [0, 0],
			handlers: [],
		};
		const invalidLength: ProgramImage = {
			...definition,
			runtime: {
				...definition.runtime,
				stringConstants: [Array.from("other", (unit) => unit.charCodeAt(0))],
				functions: [invalidLengthFunction],
			},
			native: createConservativeNativePlan([invalidLengthFunction]),
		};

		for (const output of [
			(image: ProgramImage) => emitProgramImage(image),
			(image: ProgramImage) => emitBatch([image], { compiled: false }),
		]) {
			expect(() => output(invalidCall)).toThrow(/invalid VM value operand/);
			expect(() => output(invalidLength)).toThrow(/invalid exact Array length operation/);
		}
	});

	it("emits native bulk-private helper calls", () => {
		const output = emitProgramImage(definition);
		expect(output).toContain("mal_vm_op_create_private_names(vm, env, 0, 2");
		expect(output).toContain("mal_vm_op_init_private_fields(vm, r6, 2");
	});

	it("splits compiled functions into bounded external translation units", () => {
		const functions = Array.from({ length: 12 }, (_, index) => ({
			...fn,
			isAsync: index === 1,
			instructions:
				index === 1
					? ([
							{ opcode: "ASYNC_START" },
							...fn.instructions,
						] satisfies Array<BytecodeInstruction>)
					: [...fn.instructions],
		}));
		const splitDefinition = {
			...definition,
			runtime: {
				...definition.runtime,
				functionCount: functions.length,
				functions,
			},
			native: createConservativeNativePlan(functions),
		};
		const budget = 24_000;
		const units = emitProgramTranslationUnitSources(splitDefinition, {}, budget);

		expect(units.length).toBeGreaterThan(2);
		expect(units.every((unit) => unit.length <= budget)).toBe(true);
		expect(units[0]).toContain("#define MAL_DECLARE_COMPILED(name)");
		expect(units[0]).toContain("MAL_DECLARE_COMPILED(mal_compiled_0);");
		expect(units[0]).not.toMatch(boxedNativeDefinition(0));
		expect(units.slice(1).join("\n")).toMatch(boxedNativeDefinition(0, "external"));
		const metadataUnit = units.find((unit) =>
			unit.includes("const MalFunction mal_functions[]"),
		);
		expect(metadataUnit).toContain("MAL_DECLARE_COMPILED(mal_compiled_0);");
		expect(units.slice(1).join("\n")).not.toMatch(boxedNativeDefinition(0, "static"));
		expect(units[0]).toContain("MAL_DECLARE_COMPILED(mal_compiled_1);");
		expect(units.slice(1).join("\n")).toMatch(boxedNativeDefinition(1, "external"));
		expect(units.slice(1).join("\n")).not.toMatch(boxedNativeDefinition(1, "static"));
	});

	it("keeps emission behavior fixed while the soft target changes", () => {
		const functions = Array.from({ length: 24 }, () => ({
			...fn,
			instructions: [...fn.instructions],
		}));
		const image = {
			...definition,
			runtime: {
				...definition.runtime,
				functionCount: functions.length,
				functions,
			},
			native: createConservativeNativePlan(functions),
		};
		const emit = (targetCodeUnits: number) =>
			emitProgramTranslationUnits(
				image,
				{},
				{
					targetCodeUnits,
					maximumNativeFunctionCodeUnits: 200_000,
				},
			);
		const small = emit(12_000);
		const large = emit(80_000);
		for (const unit of [...small, ...large])
			expect(unit.sourceCodeUnits).toBe(unit.sourceChunks.join("").length);
		const behavior = (units: ReturnType<typeof emit>) => ({
			runtime: units.find((unit) => unit.kind === "runtime-image")!.sourceChunks.join(""),
			definitions: units
				.flatMap((unit) => unit.definitions)
				.map((item) => `${item.kind}:${item.symbol}:${item.sourceCodeUnits}`)
				.sort(),
		});

		expect(behavior(small)).toEqual(behavior(large));
		expect(small.length).toBeGreaterThan(large.length);
		expect(small.some((unit) => unit.kind === "data")).toBe(true);
		expect(small.some((unit) => unit.kind === "code")).toBe(true);
		for (const unit of small) {
			expect(
				unit.definitions.every((definition) =>
					unit.kind === "code"
						? definition.kind === "compiled function"
						: definition.kind === "data array",
				),
			).toBe(true);
		}
	});

	it("keeps a definition above the soft target native and isolated", () => {
		const instructions = [
			...Array.from({ length: 200 }, () => ({
				opcode: "CALL" as const,
				dst: 0,
				callee: 1,
				thisValue: 2,
				argumentCount: 0,
				arguments: [],
			})),
			{ opcode: "RETURN" as const, value: 0 },
		];
		const functions = [{ ...fn, capturedCount: 0, registerCount: 3, instructions }];
		const image = {
			...definition,
			runtime: { ...definition.runtime, functionCount: 1, functions },
			native: createConservativeNativePlan(functions),
		};
		const units = emitProgramTranslationUnits(
			image,
			{},
			{ targetCodeUnits: 20_000, maximumNativeFunctionCodeUnits: 200_000 },
		);
		const compiledUnit = units.find((unit) =>
			unit.definitions.some((item) => splitSymbolFunctionIndex(image, item.symbol) === 0),
		)!;

		expect(compiledUnit.sourceChunks.join("").length).toBeGreaterThan(20_000);
		expect(compiledUnit.definitions).toHaveLength(1);
		expect(compiledUnit.kind).toBe("code");
		expect(
			resolveSplitUnitLinks(
				image,
				units.map((unit) => unit.sourceChunks.join("")),
			).join("\n"),
		).toMatch(boxedNativeDefinition(0, "external"));
	});

	it("interprets a function whose unit exceeds the hard maximum by one code unit", () => {
		const instructions = [
			...Array.from({ length: 2_000 }, () => ({
				opcode: "CALL" as const,
				dst: 0,
				callee: 1,
				thisValue: 2,
				argumentCount: 0,
				arguments: [],
			})),
			{ opcode: "RETURN" as const, value: 0 },
		];
		const functions = [{ ...fn, capturedCount: 0, registerCount: 3, instructions }];
		const image = {
			...definition,
			runtime: { ...definition.runtime, functionCount: 1, functions },
			native: createConservativeNativePlan(functions),
		};
		const emit = (maximumNativeFunctionCodeUnits: number) =>
			emitProgramTranslationUnits(
				image,
				{},
				{ targetCodeUnits: 20_000, maximumNativeFunctionCodeUnits },
			);
		const compiledUnit = (units: ReturnType<typeof emit>) =>
			units.find((unit) =>
				unit.definitions.some(
					(item) => splitSymbolFunctionIndex(image, item.symbol) === 0,
				),
			);
		const unitCodeUnits = compiledUnit(emit(8 * 1024 * 1024))!.sourceChunks.join(
			"",
		).length;

		expect(compiledUnit(emit(unitCodeUnits))?.sourceChunks.join("").length).toBe(
			unitCodeUnits,
		);
		const interpreted = emit(unitCodeUnits - 1);
		expect(compiledUnit(interpreted)).toBeUndefined();
		expect(
			resolveSplitUnitLinks(
				image,
				interpreted.map((unit) => unit.sourceChunks.join("")),
			).join("\n"),
		).not.toContain("mal_compiled_0");
	});

	it("keeps hash-partitioned unit identities local when one function grows", () => {
		const functions = Array.from({ length: 64 }, () => ({
			...fn,
			instructions: [...fn.instructions],
		}));
		const image = {
			...definition,
			runtime: {
				...definition.runtime,
				functionCount: functions.length,
				functions,
			},
			native: createConservativeNativePlan(functions),
		};
		const changedFunctions = functions.with(10, {
			...functions[10]!,
			registerCount: 3,
			instructions: [
				...Array.from({ length: 20 }, () => ({
					opcode: "CALL" as const,
					dst: 0,
					callee: 1,
					thisValue: 2,
					argumentCount: 0,
					arguments: [],
				})),
				{ opcode: "RETURN" as const, value: 0 },
			],
		});
		const changed = {
			...image,
			runtime: { ...image.runtime, functions: changedFunctions },
			native: createConservativeNativePlan(changedFunctions),
		};
		const policy = {
			targetCodeUnits: 16_000,
			maximumNativeFunctionCodeUnits: 200_000,
		};
		const locations = (value: ProgramImage) =>
			new Map(
				emitProgramTranslationUnits(value, {}, policy).flatMap((unit) =>
					unit.kind === "code"
						? unit.definitions.map((item) => [item.symbol, unit.id] as const)
						: [],
				),
			);
		const before = locations(image);
		const after = locations(changed);
		const following = [...before].filter(
			([symbol]) =>
				symbol.startsWith("mal_compiled_") &&
				(splitSymbolFunctionIndex(image, symbol) ?? 0) > 10,
		);
		const stable = following.filter(([symbol, id]) => after.get(symbol) === id);

		expect(stable.length).toBeGreaterThan(0);
		expect(stable.length).toBeGreaterThan(following.length / 2);
	});

	it("keeps dependency units byte-identical when an application function changes", () => {
		const files = ["/app/main.mjs", "/app/node_modules/pkg/index.js", "internal:globals"];
		const functions = Array.from({ length: 48 }, (_, index) => ({
			...fn,
			fileIndex: index % files.length,
			instructions: [...fn.instructions],
		}));
		const imageWith = (body: ReadonlyArray<BytecodeFunction>): ProgramImage => ({
			...definition,
			runtime: {
				...definition.runtime,
				entrypointPath: "/app/main.mjs",
				files,
				functionCount: body.length,
				functions: [...body],
			},
			native: createConservativeNativePlan([...body]),
		});
		const grown = functions.with(9, {
			...functions[9]!,
			registerCount: 3,
			instructions: [
				...Array.from({ length: 20 }, () => ({
					opcode: "CALL" as const,
					dst: 0,
					callee: 1,
					thisValue: 2,
					argumentCount: 0,
					arguments: [],
				})),
				{ opcode: "RETURN" as const, value: 0 },
			],
		});
		const policy = {
			targetCodeUnits: 16_000,
			maximumNativeFunctionCodeUnits: 200_000,
		};
		const codeUnits = (value: ProgramImage) =>
			emitProgramTranslationUnits(value, {}, policy).filter(
				(unit) => unit.kind === "code",
			);
		const ownedByApplication = (symbol: string) =>
			(splitSymbolFunctionIndex(imageWith(functions), symbol) ?? 1) % files.length === 0;
		const before = codeUnits(imageWith(functions));
		const after = new Map(
			codeUnits(imageWith(grown)).map((unit) => [unit.id, unit.sourceChunks.join("")]),
		);
		const changed = before.filter(
			(unit) => after.get(unit.id) !== unit.sourceChunks.join(""),
		);

		expect(changed.length).toBeGreaterThan(0);
		for (const unit of changed)
			expect(unit.definitions.map((item) => item.symbol).every(ownedByApplication)).toBe(
				true,
			);
		expect(before.length).toBeGreaterThan(changed.length);
	});

	it("keeps the original link filename and function order below the companion threshold", () => {
		const functions: Array<BytecodeFunction> = [0, 1].map((fileIndex) => ({
			...fn,
			fileIndex,
			capturedCount: 0,
			registerCount: 1,
			instructions: [
				{ opcode: "CREATE_STRING", dst: 0, stringIndex: fileIndex + 1 },
				{ opcode: "RETURN", value: 0 },
			],
		}));
		const image = testProgramImage({
			...definition.runtime,
			entrypointPath: "/app/main.mjs",
			files: ["/app/main.mjs", "/app/node_modules/pkg/index.mjs"],
			functionCount: functions.length,
			functions,
		});
		const units = emitProgramTranslationUnits(image);
		const codeUnits = units.filter(({ kind }) => kind === "code");
		const compiled = codeUnits.flatMap((unit) => unit.definitions);
		const links = units.filter((unit) =>
			unit.definitions.some(({ symbol }) => symbol.endsWith("_link")),
		);

		expect(codeUnits.length).toBeLessThan(MIN_CODE_UNITS_FOR_LINK_COMPANIONS);
		expect(links.map((unit) => unit.id)).toEqual(["data-links-root"]);
		expect(links[0]!.definitions.map(({ symbol }) => symbol)).toEqual(
			functions.map((_, index) => {
				const fn = compiled.find(
					({ symbol }) => splitSymbolFunctionIndex(image, symbol) === index,
				)!;
				return `${fn.symbol}_link`;
			}),
		);
	});

	it("isolates an imported target's link data from a local edit once companions are used", () => {
		const makeCallee = (stringIndex: number): BytecodeFunction => ({
			...fn,
			fileIndex: 1,
			capturedCount: 0,
			registerCount: 1,
			instructions: [
				{ opcode: "CREATE_STRING", dst: 0, stringIndex },
				{ opcode: "RETURN", value: 0 },
			],
		});
		const seed = nativeEntryBudgetImage().runtime.functions;
		const caller = { ...seed[0]!, fileIndex: 0 };
		const fillers = Array.from(
			{ length: MIN_CODE_UNITS_FOR_LINK_COMPANIONS - 2 },
			() => ({ ...seed[1]!, fileIndex: 0 }),
		);
		const emit = (localStringIndex: number) => {
			const functions = [caller, makeCallee(2), makeCallee(localStringIndex), ...fillers];
			const image = withNativeFunctionPlan(
				testProgramImage({
					...definition.runtime,
					entrypointPath: "/app/main.mjs",
					files: ["/app/node_modules/pkg/index.mjs", "/app/main.mjs"],
					functionCount: functions.length,
					functions,
				}),
				0,
				(plan) => ({
					...plan,
					instructions: plan.instructions.with(2, {
						kind: "call",
						directFunctionIndex: 1,
					}),
				}),
			);
			const units = emitProgramTranslationUnits(
				image,
				{},
				{
					...DEFAULT_TRANSLATION_UNIT_POLICY,
					targetCodeUnits: 16_000,
				},
			);
			const codeUnits = units.filter(({ kind }) => kind === "code");
			const application = codeUnits.find((unit) => unit.id.startsWith("code-app-"))!;
			const linksOf = (functionIndex: number) => {
				const fn = application.definitions.find(
					({ symbol }) => splitSymbolFunctionIndex(image, symbol) === functionIndex,
				)!;
				return units.find((unit) =>
					unit.definitions.some(({ symbol }) => symbol === `${fn.symbol}_link`),
				);
			};
			return { count: codeUnits.length, target: linksOf(1), local: linksOf(2) };
		};

		const before = emit(1);
		const after = emit(3);

		expect(before.count).toBeGreaterThanOrEqual(MIN_CODE_UNITS_FOR_LINK_COMPANIONS);
		expect(before.target?.id).toMatch(/^data-links-code-app-/);
		expect(before.local?.id).toMatch(/^data-links-code-app-/);
		expect(after.target).toEqual(before.target);
		expect(after.local).not.toEqual(before.local);
	});

	it("keeps named function partition identities local across an insertion", () => {
		const firstNameIndex = definition.runtime.stringConstants.length;
		const names = Array.from({ length: 64 }, (_, index) => `function_${String(index)}`);
		const stringConstants = [
			...definition.runtime.stringConstants,
			...names.map((name) => [...name].map((character) => character.charCodeAt(0))),
			[..."inserted"].map((character) => character.charCodeAt(0)),
		];
		const functions = names.map((_name, index) => ({
			...fn,
			nameStringIndex: firstNameIndex + index,
			instructions: [...fn.instructions],
		}));
		const image = {
			...definition,
			runtime: {
				...definition.runtime,
				functionCount: functions.length,
				functions,
				stringConstants,
			},
			native: createConservativeNativePlan(functions),
		};
		const inserted = {
			...fn,
			nameStringIndex: stringConstants.length - 1,
			instructions: [...fn.instructions],
		};
		const insertedFunctions = [
			...functions.slice(0, 10),
			inserted,
			...functions.slice(10),
		];
		const changed = {
			...definition,
			runtime: {
				...definition.runtime,
				functionCount: insertedFunctions.length,
				functions: insertedFunctions,
				stringConstants,
			},
			native: createConservativeNativePlan(insertedFunctions),
		};
		const policy = {
			targetCodeUnits: 16_000,
			maximumNativeFunctionCodeUnits: 200_000,
		};
		const locations = (value: ProgramImage) => {
			const byName = new Map<string, string>();
			for (const unit of emitProgramTranslationUnits(value, {}, policy)) {
				if (unit.kind !== "code") continue;
				for (const item of unit.definitions) {
					if (!item.symbol.startsWith("mal_compiled_")) continue;
					const index = splitSymbolFunctionIndex(value, item.symbol);
					if (index === undefined) continue;
					const runtimeFunction = value.runtime.functions[index]!;
					const codeUnits =
						value.runtime.stringConstants[runtimeFunction.nameStringIndex]!;
					byName.set(String.fromCharCode(...codeUnits), unit.id);
				}
			}
			return byName;
		};
		const before = locations(image);
		const after = locations(changed);
		expect(new Set(before.keys())).toEqual(new Set(names));
		expect(new Set(after.keys())).toEqual(new Set([...names, "inserted"]));
		const stable = names.filter((name) => before.get(name) === after.get(name));

		expect(stable.length).toBeGreaterThan((names.length * 3) / 4);
	});

	it("emits the same code units for a program compiled from another directory beside the same toolchain", () => {
		const firstNameIndex = definition.runtime.stringConstants.length;
		const names = Array.from({ length: 48 }, (_, index) => `moved_${String(index)}`);
		const functions = names.map((_name, index) => ({
			...fn,
			fileIndex: index % 3,
			nameStringIndex: firstNameIndex + index,
			instructions: [...fn.instructions],
		}));
		const at = (root: string): ProgramImage => ({
			...definition,
			runtime: {
				...definition.runtime,
				entrypointPath: `${root}/main.mjs`,
				files: [
					`${root}/main.mjs`,
					`${root}/lib/helpers.mjs`,
					"/opt/maligator/src/pool.ts",
				],
				functionCount: functions.length,
				functions,
				stringConstants: [
					...definition.runtime.stringConstants,
					...names.map((name) => [...name].map((character) => character.charCodeAt(0))),
				],
			},
			native: createConservativeNativePlan(functions),
		});
		const policy = {
			targetCodeUnits: 16_000,
			maximumNativeFunctionCodeUnits: 200_000,
		};
		const codeUnits = (image: ProgramImage) =>
			emitProgramTranslationUnits(image, {}, policy)
				.filter((unit) => unit.kind === "code")
				.map((unit) => [unit.id, unit.sourceChunks.join("")]);

		const first = codeUnits(at("/tmp/run-a1b2"));

		expect(first.length).toBeGreaterThan(1);
		expect(codeUnits(at("/home/ci/work/fixtures/run-c3d4"))).toEqual(first);
	});

	it("keeps repeated data partition identities within filesystem limits", () => {
		const units = emitProgramTranslationUnits(
			{
				...definition,
				runtime: {
					...definition.runtime,
					stringConstants: Array.from({ length: 400 }, () =>
						Array.from({ length: 100 }, () => 120),
					),
				},
			},
			{},
			{ targetCodeUnits: 10_000, maximumNativeFunctionCodeUnits: 500_000 },
		);
		const dataUnits = units.filter((unit) => unit.kind === "data");

		expect(dataUnits.length).toBeGreaterThan(1);
		expect(dataUnits.every((unit) => unit.id.length < 128)).toBe(true);
		expect(dataUnits.every((unit) => unit.sourceChunks.join("").length <= 500_000)).toBe(
			true,
		);
	});

	it("charges split units only for declarations they reference", () => {
		const functions = Array.from({ length: 400 }, () => ({
			...fn,
			instructions: [
				{ opcode: "CREATE_UNDEFINED", dst: 0 } as const,
				{ opcode: "RETURN", value: 0 } as const,
			],
		}));
		const stringConstants = Array.from({ length: 300 }, (_, index) =>
			[...String(index).padEnd(40, "x")].map((character) => character.charCodeAt(0)),
		);
		const budget = 100_000;
		const units = emitProgramTranslationUnitSources(
			{
				...definition,
				runtime: {
					...definition.runtime,
					functionCount: functions.length,
					functions,
					stringConstants,
				},
				native: createConservativeNativePlan(functions),
			},
			{},
			budget,
		);
		const metadataUnits = units.filter(
			(unit) =>
				unit.includes("const MalFunction mal_functions[] =") ||
				unit.includes("void mal_initialize_mal_functions_chunk_"),
		);

		expect(units.every((unit) => unit.length <= budget)).toBe(true);
		expect(metadataUnits.length).toBeGreaterThan(0);
		expect(
			metadataUnits.some(
				(unit) => !unit.includes("extern const u8 mal_string_0_code_units[];"),
			),
		).toBe(true);
	});

	it("splits bytecode and debug leaf arrays into bounded translation units", () => {
		const functions = Array.from({ length: 20 }, () => ({
			...fn,
			instructions: [...fn.instructions],
			positions: instructions.map((_, index) => index),
		}));
		const splitDefinition = {
			...definition,
			runtime: {
				...definition.runtime,
				functionCount: functions.length,
				functions,
				sourcePositions: instructions.map((_, index) => ({
					line: index + 1,
					column: index,
				})),
			},
			native: createConservativeNativePlan(functions),
		};
		const budget = 30_000;
		const units = emitProgramTranslationUnitSources(
			splitDefinition,
			{ compiled: false },
			budget,
		);
		const data = units.slice(1).join("\n");

		expect(units.length).toBeGreaterThan(2);
		expect(units.every((unit) => unit.length <= budget)).toBe(true);
		expect(units[0]).toContain(
			"extern const MalInstruction mal_function_0_instructions[];",
		);
		expect(units[0]).not.toContain(
			"static const MalInstruction mal_function_0_instructions[] = {",
		);
		expect(data).toContain("const MalInstruction mal_function_0_instructions[] = {");
		expect(data).not.toContain(
			"static const MalInstruction mal_function_0_instructions[] = {",
		);
		expect(units[0]).toContain("extern const MalSourcePos mal_source_positions[];");
		expect(data).toContain("const MalSourcePos mal_source_positions[] = {");
	});

	it("splits oversized aggregate metadata into bounded initializers", () => {
		const functions = Array.from({ length: 400 }, () => ({
			...fn,
			instructions: [...fn.instructions],
		}));
		const sourcePositions = Array.from({ length: 3_000 }, (_, index) => ({
			line: index + 1,
			column: index % 80,
		}));
		const stringConstants = Array.from({ length: 600 }, (_, index) =>
			[...String(index).padEnd(80, "x")].map((character) => character.charCodeAt(0)),
		);
		const budget = 100_000;
		const units = emitProgramTranslationUnitSources(
			{
				...definition,
				runtime: {
					...definition.runtime,
					functionCount: functions.length,
					functions,
					sourcePositions,
					stringConstants,
				},
				native: createConservativeNativePlan(functions),
			},
			{},
			budget,
		);
		const definitionUnit = units[0]!;
		const dataUnits = units.slice(1).join("\n");

		expect(units.every((unit) => unit.length <= budget)).toBe(true);
		expect(definitionUnit).toContain("MalFunction mal_functions[400];");
		expect(definitionUnit).toContain("extern MalString mal_strings[];");
		expect(definitionUnit).toContain("MalSourcePos mal_source_positions[3000];");
		expect(definitionUnit).toContain(
			".initialize_generated_data = mal_initialize_generated_data",
		);
		expect(dataUnits).toContain("void mal_initialize_mal_functions_chunk_0(");
		expect(dataUnits).toContain("MalString mal_strings[] = {");
		expect(dataUnits).not.toContain("void mal_initialize_mal_strings_chunk_0(");
		expect(dataUnits).toContain("void mal_initialize_mal_source_positions_chunk_0(");
		expect(dataUnits).not.toContain("const MalFunction mal_functions[] =");
	});

	it("keeps an oversized compiled function as bounded bytecode", () => {
		const instructions = [
			...Array.from({ length: 200 }, () => ({
				opcode: "CALL" as const,
				dst: 0,
				callee: 1,
				thisValue: 2,
				argumentCount: 0,
				arguments: [],
			})),
			{ opcode: "RETURN" as const, value: 0 },
		];
		const functions = [
			{
				...fn,
				capturedCount: 0,
				registerCount: 3,
				instructions,
			},
		];
		const units = emitProgramTranslationUnitSources(
			{
				...definition,
				runtime: {
					...definition.runtime,
					functionCount: functions.length,
					functions,
				},
				native: createConservativeNativePlan(functions),
			},
			{},
			20_000,
		);
		const output = units.join("\n");

		expect(units.every((unit) => unit.length <= 20_000)).toBe(true);
		expect(output).not.toMatch(boxedNativeDefinition(0));
		expect(output).toContain("MalInstruction mal_function_0_instructions[201]");
		expect(output).toContain("void mal_initialize_mal_function_0_instructions_chunk_0(");
		expect(malFunctionRows(output)[0]?.compiled).toBe("nullptr");
	});

	it("keeps canonical and typed entry size limits independent at call sites", () => {
		const image = nativeEntryBudgetImage();
		const emit = (value: ProgramImage, budget: number) =>
			emitProgramTranslationUnitSources(value, {}, budget).join("\n");
		expect(emit(image, 60_000)).toContain("mal_direct_1_0(vm,");
		const bounded = emit(image, 15_000);
		expect(bounded).not.toContain("mal_direct_1_0");
		expect(bounded).toContain("mal_compiled_1(vm,");
		const boxed = withNativeFunctionPlan(image, 1, (plan) => ({
			...plan,
			registerRepresentations: ["boxed", "boxed", "boxed"],
			gc: plan.directEntries[0]!.gc,
		}));
		const rejected = emit(boxed, 15_000);
		expect(rejected).not.toContain("mal_compiled_1");
		expect(rejected).not.toContain("mal_direct_1_0");
		expect(rejected).toContain("mal_vm_call_direct(vm,");
	});

	it("publishes the generated symbol dependencies of canonical and typed entries", () => {
		const image = nativeEntryBudgetImage();
		const targets = new Set(image.native.functions.map((fn) => fn.functionIndex));
		const entries = new Map(
			image.native.functions.flatMap((fn) =>
				fn.directEntries.map(
					(entry) => [directCompiledEntryKey(fn.functionIndex, entry.id), entry] as const,
				),
			),
		);
		const rendered = image.native.functions
			.map((fn) =>
				emitCompiledFunction(
					fn,
					fn.functionIndex,
					"",
					false,
					"external",
					targets,
					image.native.semanticProtectors,
					entries,
				),
			)
			.filter((fn) => fn !== null);
		const parts = rendered.flatMap((fn) => [fn, ...fn.directEntries]);
		const declarations = new Set(parts.map((part) => part.symbol));
		for (const part of parts)
			expect(
				[...generatedDeclarationSymbols(part.source)]
					.filter((symbol) => declarations.has(symbol))
					.sort(),
			).toEqual(
				[...part.declarationSymbols].filter((symbol) => declarations.has(symbol)).sort(),
			);
	});

	it("withdraws compiled .call callbacks when the target exceeds the emission budget", () => {
		let image = nativeEntryBudgetImage();
		image = withNativeFunctionPlan(image, 0, (plan) => ({
			...plan,
			instructions: plan.instructions.with(2, {
				kind: "call",
				directFunctionCall: true,
				directCallTargetFunctionIndex: 1,
			}),
		}));
		image = withNativeFunctionPlan(image, 1, (plan) => ({
			...plan,
			registerRepresentations: ["boxed", "boxed", "boxed"],
			gc: plan.directEntries[0]!.gc,
			directEntries: [],
		}));
		const emit = (budget: number) =>
			emitProgramTranslationUnitSources(image, {}, budget).join("\n");
		expect(emit(60_000)).toMatch(
			/MAL_INTRINSIC_FUNCTION_PROTOTYPE_CALL\] && MAL_FUNCTION_INDEX_OF\([^)]+\) == 1\) \{[^}]*= mal_body_1\(vm,/,
		);
		const rejected = emit(15_000);
		expect(rejected).not.toContain("mal_body_1(");
		expect(rejected).not.toContain("mal_compiled_1");
		expect(rejected).not.toContain("mal_vm_call_function_call_direct_compiled(");
		expect(rejected).toMatch(/mal_vm_call_function_call_direct\(vm, 1,/);
	});

	it("reports exact typed calls without inventing a callee identity guard", () => {
		const image = nativeEntryBudgetImage();
		const caller = {
			...image.runtime.functions[0]!,
			profileSiteIds: [-1, -1, 0, -1],
		};
		const plan = { ...image.native.functions[0]!, body: caller };
		const entry = image.native.functions[1]!.directEntries[0]!;
		const compiled = emitCompiledFunction(
			plan,
			0,
			"",
			false,
			"static",
			new Set([1]),
			[],
			new Map([[directCompiledEntryKey(1, entry.id), entry]]),
		);
		expect(compiled?.profileDecisions).toContainEqual({
			instructionIndex: 2,
			operation: "call",
			code: "call.direct-native",
			outcome: "applied",
			details: { opcode: "CALL" },
		});
		const fallback = emitCompiledFunction(plan, 0, "", false);
		expect(fallback?.profileDecisions).toContainEqual({
			instructionIndex: 2,
			operation: "call",
			code: "call.direct-compiled",
			outcome: "guarded",
			reasonCode: "callee-identity-guard",
			details: { opcode: "CALL" },
		});
	});

	it("addresses a relocated sloppy direct callee's function and own frame at its relocated index", () => {
		const image = nativeEntryBudgetImage();
		const entry = image.native.functions[1]!.directEntries[0]!;
		const relocation = {
			...TEST_RELOCATION,
			symbolStems: ["caller", "callee"],
		};
		const emit = (directEntries: ReadonlyMap<string, typeof entry>) =>
			resolveNativeLinks(
				emitCompiledFunction(
					image.native.functions[0]!,
					0,
					"_eval_compiler",
					false,
					"external",
					new Set([1]),
					[],
					directEntries,
					relocation,
				)!,
			);
		const typed = emit(new Map([[directCompiledEntryKey(1, entry.id), entry]]));
		const canonical = emit(new Map());

		expect(typed).toContain("mal_direct_callee_0_eval_compiler(vm,");
		expect(canonical).toContain("mal_compiled_callee_eval_compiler(vm,");
		for (const source of [typed, canonical]) {
			expect(source).toContain(
				"&vm->runtime_image->functions[(__mal_relocation->function_base + 1)]",
			);
			expect(source).not.toMatch(/runtime_image->functions\[\d/);
		}
		const callee = resolveNativeLinks(
			emitCompiledFunction(
				image.native.functions[1]!,
				1,
				"_eval_compiler",
				false,
				"external",
				new Set([1]),
				[],
				new Map(),
				relocation,
			)!,
		);
		expect(callee).toMatch(
			/MAL_FRAME_ENTER_INDEX\(&__frame_record, \w+, \(__mal_relocation->function_base \+ 1\)\)/,
		);
		expect(callee).not.toMatch(/MAL_FRAME_ENTER(?:_INDEX)?\(&__frame_record, \w+, \d/);
	});

	it("rejects an invalid translation-unit budget", () => {
		expect(() => emitProgramTranslationUnitSources(definition, {}, 0)).toThrow(
			/positive integer/,
		);
	});

	it("retains a runtime image larger than its scheduling target", () => {
		const units = emitProgramTranslationUnits(
			definition,
			{},
			{
				targetCodeUnits: 100,
				maximumNativeFunctionCodeUnits: 100,
			},
		);
		const runtime = units.find((unit) => unit.kind === "runtime-image");
		expect(runtime).toBeDefined();
		expect(runtime!.sourceCodeUnits).toBeGreaterThan(100);
	});

	it("emits a wire-matched native overlay with relocated program coordinates", () => {
		const relocatableInstructions: Array<BytecodeInstruction> = [
			{ opcode: "CREATE_STRING", dst: 0, stringIndex: 1 },
			{ opcode: "LOAD_GLOBAL", dst: 1, index: 2 },
			{ opcode: "CREATE_FUNCTION", dst: 2, functionIndex: 0 },
			{ opcode: "RETURN", value: 1 },
		];
		const relocatableFunction: BytecodeFunction = {
			...fn,
			registerCount: 3,
			capturedCount: 1,
			instructions: relocatableInstructions,
			positions: [],
		};
		const relocatable: ProgramImage = {
			...definition,
			runtime: {
				...definition.runtime,
				functions: [relocatableFunction],
			},
			native: createConservativeNativePlan([relocatableFunction]),
		};
		const digest = "a".repeat(64);
		const output = resolveOverlayUnitLinks(
			emitRelocatableNativeOverlayTranslationUnits(relocatable, digest).map((unit) =>
				unit.sourceChunks.join(""),
			),
		);

		expect(output).toContain(`.wire_digest = "${digest}"`);
		expect(output).toContain("mal_eval_compiler_native_entries");
		expect(output).toContain("const MalNativeProgramRelocation *__mal_relocation");
		expect(output).toContain("__mal_relocation->function_base + 0");
		expect(output).toContain("__mal_relocation->global_base + 2");
		expect(output).toContain("__mal_relocation->string_base + 1");
		expect(output).not.toContain("mal_strings_eval_compiler");
		expect(output).not.toContain("mal_direct_");
	});

	it("renders relocatable bodies independently of their image coordinates", () => {
		const body = (
			stringIndex: number,
			globalIndex: number,
			functionIndex: number,
		): BytecodeFunction => ({
			...fn,
			registerCount: 3,
			capturedCount: 1,
			instructions: [
				{ opcode: "CREATE_STRING", dst: 0, stringIndex },
				{ opcode: "LOAD_GLOBAL", dst: 1, index: globalIndex },
				{ opcode: "CREATE_FUNCTION", dst: 2, functionIndex },
				{ opcode: "RETURN", value: 1 },
			],
			positions: [],
		});
		const render = (index: number, value: BytecodeFunction) =>
			emitCompiledFunction(
				createConservativeNativePlan([value]).functions[0]!,
				index,
				"_eval_compiler",
				false,
				"external",
				new Set(),
				[],
				new Map(),
				{ symbolStem: "stable", relocation: "&vm->compiler_native_relocation" },
			)!;
		const original = render(3, body(1, 2, 0));
		const shifted = render(7, body(4, 6, 9));

		expect(shifted.symbol).toBe(original.symbol);
		expect(shifted.source).toBe(original.source);
		expect(resolveNativeLinks(original)).toContain("(__mal_relocation->string_base + 1)");
		const relocated = resolveNativeLinks(shifted);
		expect(relocated).toContain("(__mal_relocation->string_base + 4)");
		expect(relocated).toContain("(__mal_relocation->global_base + 6)");
		expect(relocated).toContain("(__mal_relocation->function_base + 9)");
		expect(relocated).toContain("(__mal_relocation->function_base + 7)");
	});

	it("renders relocatable resumable, capturing and calling bodies independently of their index", () => {
		const relocated = (source: string, name: string) => {
			const image = compileSemanticProgramToProgramImage(
				analyzeSourceAndRunSemanticAnalysis(
					source,
					"resumable.js",
					parseScript(source, { strict: false }),
				),
			);
			const names = image.runtime.functions.map((candidate) =>
				String.fromCharCode(
					...(image.runtime.stringConstants[candidate.nameStringIndex] ?? []),
				),
			);
			const index = names.indexOf(name);
			const emitted = emitCompiledFunction(
				image.native.functions[index]!,
				index,
				"_eval_compiler",
				false,
				"external",
				new Set(),
				image.native.semanticProtectors,
				new Map(),
				{
					symbolStem: "stable",
					relocation: "&vm->compiler_native_relocation",
					// Overlay stems come from partition keys, which an insertion elsewhere keeps.
					symbolStems: names.map((functionName) => `named_${functionName || "script"}`),
				},
			);
			expect(emitted, name).not.toBeNull();
			return { index, emitted: emitted! };
		};
		for (const [name, declaration] of [
			[
				"pairs",
				"function* pairs(limit) { for (let i = 0; i < limit; i++) yield [i, i * i]; }",
			],
			["later", "async function later(value) { await null; return value * 2; }"],
			[
				"bump",
				"function counter() { let count = 0; return function bump() { count += 1; return count; }; }",
			],
			[
				"caller",
				"function frame(value) { return new Error(String(value)).stack; } function caller(value) { return frame(value) + frame(value + 1); }",
			],
		] as const) {
			const first = relocated(declaration, name);
			const shifted = relocated(
				`function pad() { return 0; } function other() { return 1; } ${declaration}`,
				name,
			);
			expect(shifted.index).not.toBe(first.index);
			expect(shifted.emitted.source).toBe(first.emitted.source);
			expect(resolveNativeLinks(shifted.emitted)).toContain(
				`(__mal_relocation->function_base + ${shifted.index})`,
			);
		}
	});

	it("keeps native-overlay code units byte-identical across an unrelated insertion", () => {
		const firstNameIndex = definition.runtime.stringConstants.length;
		const names = Array.from({ length: 64 }, (_, index) => `overlay_${String(index)}`);
		const stringConstants = [
			...definition.runtime.stringConstants,
			...names.map((name) => [...name].map((character) => character.charCodeAt(0))),
			[..."inserted"].map((character) => character.charCodeAt(0)),
		];
		const functions = names.map((_name, index) => ({
			...fn,
			nameStringIndex: firstNameIndex + index,
			instructions: [...fn.instructions],
		}));
		const image = {
			...definition,
			runtime: {
				...definition.runtime,
				functionCount: functions.length,
				functions,
				stringConstants,
			},
			native: createConservativeNativePlan(functions),
		};
		const insertedFunctions = [
			...functions.slice(0, 10),
			{
				...fn,
				nameStringIndex: stringConstants.length - 1,
				instructions: [...fn.instructions],
			},
			...functions.slice(10),
		];
		const changed = {
			...definition,
			runtime: {
				...definition.runtime,
				functionCount: insertedFunctions.length,
				functions: insertedFunctions,
				stringConstants,
			},
			native: createConservativeNativePlan(insertedFunctions),
		};
		const codeUnits = (value: ProgramImage) =>
			emitRelocatableNativeOverlayTranslationUnits(value, "a".repeat(64), 30_000).filter(
				(unit) => unit.definitions.length > 0,
			);
		const symbols = (units: ReadonlyArray<GeneratedTranslationUnit>) =>
			units.flatMap((unit) => unit.definitions.map(({ symbol }) => symbol));
		const before = codeUnits(image);
		const after = codeUnits(changed);
		const previous = new Set(symbols(before));
		const inserted = symbols(after).filter((symbol) => !previous.has(symbol));
		expect(inserted).toHaveLength(1);
		const sources = new Map(before.map((unit) => [unit.id, unit.sourceChunks.join("")]));
		const untouched = after.filter((unit) =>
			unit.definitions.every(({ symbol }) => symbol !== inserted[0]),
		);
		for (const unit of untouched)
			if (sources.has(unit.id))
				expect(unit.sourceChunks.join("")).toBe(sources.get(unit.id));
		const kept = symbols(untouched.filter((unit) => sources.has(unit.id)));

		expect(kept.length).toBeGreaterThan((names.length * 3) / 4);
	});

	it("emits trusted portable root tables only for verified in-process lowering", () => {
		const source = `
			function* keep(flag) {
				const live = { value: 42 };
				const dead = { value: 1 };
				if (flag) yield live;
				return live.value + dead.value;
			}
			globalThis.keep = keep;
		`;
		const semantic = analyzeSourceAndRunSemanticAnalysis(
			source,
			"portable-root-maps.js",
			parseScript(source, { strict: false }),
		);
		const output = emitProgramImage(compileSemanticProgramToProgramImage(semantic), {
			compiled: false,
		});
		const trusted = malFunctionRows(output).find(
			(row) => row.gc_safepoints_trusted === "true",
		);
		expect(trusted).toBeDefined();
		expect(output).toMatch(/mal_function_\d+_gc_safepoints\[\] = \{ \d+, \d+/);
		expect(trusted?.gc_safepoints).toMatch(/mal_function_\d+_gc_safepoints/);
		expect(Number(trusted?.gc_safepoint_count)).toBeGreaterThan(0);
	});

	it.each([
		{ rootCount: 64, liveCounts: [64, 60, 58] },
		{ rootCount: 70, liveCounts: [70, 66, 64] },
		{ rootCount: 130, liveCounts: [130, 66, 2] },
		{ rootCount: 130, liveCounts: [130, 2, 4, 130] },
	])(
		"publishes exact liveness across a $rootCount-root frame with $liveCounts live roots",
		({ rootCount, liveCounts }) => {
			const call: BytecodeInstruction = {
				opcode: "CALL",
				dst: 1,
				callee: 0,
				thisValue: -1,
				argumentCount: 0,
				arguments: [],
			};
			const wideFunction: BytecodeFunction = {
				...fn,
				capturedCount: 1,
				parameterCount: 2,
				registerCount: rootCount + 3,
				instructions: [...liveCounts.map(() => call), { opcode: "RETURN", value: 0 }],
			};
			const safepoints = liveCounts.map((count, instructionIp) => ({
				kind: "operation" as const,
				instructionIp,
				rootRegisters: Array.from({ length: count }, (_, register) => register),
				incomingRootRegisters: Array.from({ length: count }, (_, register) => register),
				outgoingRootRegisters: Array.from({ length: count }, (_, register) => register),
			}));
			const image = withNativeFunctionPlan(
				testProgramImage({ ...definition.runtime, functions: [wideFunction] }),
				0,
				(plan) => ({
					...plan,
					registerRepresentations: [
						...Array.from({ length: rootCount - 1 }, () => "boxed" as const),
						"string",
						"int32",
						"number",
						"boolean",
					],
					gc: { safepoints },
				}),
			);
			const output = emitCompiledFunction(
				image.native.functions[0]!,
				0,
				"",
				false,
			)?.source;
			expect(output).toBeDefined();
			const slots = new Map(
				[...output!.matchAll(/#define r(\d+) \(__gc_slots\[(\d+)\]\)/g)].map((match) => [
					Number(match[1]),
					Number(match[2]),
				]),
			);
			const masks: Array<bigint> = [];
			let publishedMask = 0n;
			for (const match of output!.matchAll(
				/MAL_ROOT_MASK(?:_ROW)?\((?:0x[\da-f]+|\d+)\);|mal_vm_call_cached\(/g,
			)) {
				if (match[0].startsWith("MAL_ROOT_MASK"))
					publishedMask = rootMaskBits(output!, match[0]);
				else masks.push(publishedMask);
			}
			if (liveCounts[0] === liveCounts.at(-1)) {
				const rows = output!.match(/MAL_ROOT_MASK_ROW\(\d+\);/g)!;
				expect(rows).toHaveLength(liveCounts.length);
				expect(rows.at(-1)).toBe(rows[0]);
			}
			expect(new Set(slots.keys())).toEqual(new Set(safepoints[0]!.rootRegisters));
			expect(new Set(slots.values())).toEqual(new Set(safepoints[0]!.rootRegisters));
			expect(masks).toHaveLength(safepoints.length);
			for (const [index, safepoint] of safepoints.entries()) {
				const live = new Set(safepoint.rootRegisters);
				for (const [register, slot] of slots) {
					const inactive = (masks[index]! & (1n << BigInt(slot))) !== 0n;
					expect(inactive).toBe(!live.has(register));
				}
			}
		},
	);

	it("coalesces straight-line native root masks and republishes them at joins", () => {
		const call = (argument: number): BytecodeInstruction => ({
			opcode: "CALL",
			dst: 3,
			callee: 0,
			thisValue: -1,
			argumentCount: 1,
			arguments: [argument],
		});
		const exactRootFunction: BytecodeFunction = {
			...fn,
			capturedCount: 0,
			registerCount: 4,
			instructions: [
				call(1),
				call(1),
				{ opcode: "JUMP", targetIp: 4 },
				{ opcode: "RETURN", value: 3 },
				call(1),
				call(1),
				{ opcode: "JUMP_IF", cond: 0, targetIp: 4 },
				call(2),
				{ opcode: "RETURN", value: 3 },
			],
		};
		const image = withNativeFunctionPlan(
			testProgramImage({
				...definition.runtime,
				functions: [exactRootFunction],
			}),
			0,
			(plan) => ({
				...plan,
				gc: {
					safepoints: [
						{
							kind: "operation",
							instructionIp: 0,
							rootRegisters: [0, 1, 3],
							incomingRootRegisters: [0, 1, 3],
							outgoingRootRegisters: [0, 1, 3],
						},
						{
							kind: "operation",
							instructionIp: 1,
							rootRegisters: [0, 1, 3],
							incomingRootRegisters: [0, 1, 3],
							outgoingRootRegisters: [0, 1, 3],
						},
						{
							kind: "operation",
							instructionIp: 4,
							rootRegisters: [0, 1, 3],
							incomingRootRegisters: [0, 1, 3],
							outgoingRootRegisters: [0, 1, 3],
						},
						{
							kind: "operation",
							instructionIp: 5,
							rootRegisters: [0, 1, 3],
							incomingRootRegisters: [0, 1, 3],
							outgoingRootRegisters: [0, 1, 3],
						},
						{
							kind: "loop-backedge",
							instructionIp: 6,
							rootRegisters: [0, 2, 3],
							incomingRootRegisters: [0, 2, 3],
							outgoingRootRegisters: [0, 2, 3],
						},
						{
							kind: "operation",
							instructionIp: 7,
							rootRegisters: [0, 2, 3],
							incomingRootRegisters: [0, 2, 3],
							outgoingRootRegisters: [0, 2, 3],
						},
					],
				},
			}),
		);
		const output = emitProgramImage(image, { compiled: true });

		expect(output.match(/MAL_ROOT_MASK\(0x4\);/g)).toHaveLength(2);
		expect(output.match(/MAL_ROOT_MASK\(0x2\);/g)).toHaveLength(2);
		expect(output).toMatch(/L4:;\n {4}MAL_ROOT_MASK\(0x4\);/);
		expect(output).toMatch(
			/if \(mal_vm_gc_poll_requested\(vm\)\) \{ MAL_ROOT_MASK\(0x2\); mal_gc_safepoint\(vm\); if \(mal_gc_poll_termination\(vm\)\) goto __throw_exit; \} goto L4;/,
		);
	});

	it("publishes exact TDZ roots only inside the throwing branch", () => {
		const call: BytecodeInstruction = {
			opcode: "CALL",
			dst: 0,
			callee: 1,
			thisValue: -1,
			argumentCount: 0,
			arguments: [],
		};
		const exactTdzFunction: BytecodeFunction = {
			...fn,
			capturedCount: 0,
			registerCount: 2,
			instructions: [
				call,
				{ opcode: "THROW_IF_TDZ", src: 0, nameStringIndex: 1 },
				call,
				{ opcode: "RETURN", value: 0 },
			],
		};
		const image = withNativeFunctionPlan(
			testProgramImage({
				...definition.runtime,
				functions: [exactTdzFunction],
			}),
			0,
			(plan) => ({
				...plan,
				gc: {
					safepoints: [
						{
							kind: "operation",
							instructionIp: 0,
							rootRegisters: [1],
							incomingRootRegisters: [1],
							outgoingRootRegisters: [1],
						},
						{
							kind: "operation",
							instructionIp: 1,
							rootRegisters: [0],
							incomingRootRegisters: [0],
							outgoingRootRegisters: [0],
						},
						{
							kind: "operation",
							instructionIp: 2,
							rootRegisters: [1],
							incomingRootRegisters: [1],
							outgoingRootRegisters: [1],
						},
					],
				},
			}),
		);
		const output = emitProgramImage(image, { compiled: true });

		expect(output.match(/MAL_ROOT_MASK\(0x1\);/g)).toHaveLength(2);
		expect(output.match(/MAL_ROOT_MASK\(0x2\);/g)).toHaveLength(1);
		expect(output).toMatch(
			/if \(mal_value_is_empty\(r0\)\) \{\n\s+MAL_ROOT_MASK\(0x2\);\n\s+mal_vm_op_throw_if_tdz/,
		);
		expect(output).toMatch(
			/mal_vm_op_throw_if_tdz[\s\S]*?\n\s+\}\n\s+MAL_ROOT_MASK\(0x1\);/,
		);
	});

	it("publishes private known-own-slot roots only inside the generic fallback", () => {
		const call: BytecodeInstruction = {
			opcode: "CALL",
			dst: 0,
			callee: 1,
			thisValue: -1,
			argumentCount: 0,
			arguments: [],
		};
		const exactSlotFunction: BytecodeFunction = {
			...fn,
			capturedCount: 0,
			registerCount: 2,
			propertyIcCount: 1,
			literalShapeCount: 1,
			instructions: [
				call,
				{
					opcode: "LOAD_PROPERTY_STATIC_KNOWN_OWN_SLOT",
					dst: 0,
					object: 0,
					stringIndex: 1,
					icIndex: 0,
					candidates: [{ shapeFunctionIndex: 0, shapeCacheIndex: 0, slot: 0 }],
				},
				call,
				{ opcode: "RETURN", value: 0 },
			],
		};
		const image = withNativeFunctionPlan(
			testProgramImage({
				...definition.runtime,
				functions: [exactSlotFunction],
				precompiledLiteralShapes: [
					{ functionIndex: 0, shapeCacheIndex: 0, keyStringIndices: [1] },
				],
			}),
			0,
			(plan) => ({
				...plan,
				gc: {
					safepoints: [
						{
							kind: "operation",
							instructionIp: 0,
							rootRegisters: [1],
							incomingRootRegisters: [1],
							outgoingRootRegisters: [1],
						},
						{
							kind: "operation",
							instructionIp: 1,
							rootRegisters: [0],
							incomingRootRegisters: [0],
							outgoingRootRegisters: [0],
						},
						{
							kind: "operation",
							instructionIp: 2,
							rootRegisters: [1],
							incomingRootRegisters: [1],
							outgoingRootRegisters: [1],
						},
					],
				},
			}),
		);
		const output = emitProgramImage(image, { compiled: true });

		expect(output.match(/MAL_ROOT_MASK\(0x1\);/g)).toHaveLength(2);
		expect(output.match(/MAL_ROOT_MASK\(0x2\);/g)).toHaveLength(1);
		expect(privateRootRegisters(output)).toEqual(new Set([0]));
		expect(output).toMatch(
			/if \(mal_vm_try_load_known_own_slots[^\n]+\) \{[\s\S]*?\} else \{\n\s+__gc_slots\[0\] = r0;\n\s+MAL_ROOT_MASK\(0x2\);\n\s+r0 = mal_vm_op_load_property_ic/,
		);
		expect(output).toMatch(
			/mal_vm_op_load_property_ic[\s\S]*?\n\s+\}\n\s+MAL_ROOT_MASK\(0x1\);/,
		);
	});

	it("reuses native-planned rooted call outputs through static-property hits and misses", () => {
		const call: BytecodeInstruction = {
			opcode: "CALL",
			dst: 0,
			callee: 1,
			thisValue: -1,
			argumentCount: 0,
			arguments: [],
		};
		const exactLoadFunction: BytecodeFunction = {
			...fn,
			propertyIcCount: 1,
			capturedCount: 0,
			registerCount: 2,
			instructions: [
				call,
				{
					opcode: "LOAD_PROPERTY_STATIC",
					dst: 0,
					object: 0,
					stringIndex: 1,
					icIndex: 0,
				},
				call,
				{ opcode: "RETURN", value: 0 },
			],
		};
		const image = withNativeFunctionPlan(
			testProgramImage({
				...definition.runtime,
				functions: [exactLoadFunction],
			}),
			0,
			(plan) => ({
				...plan,
				instructions: exactLoadFunction.instructions.map((instruction) =>
					instruction.opcode === "CALL" ? { kind: "call" as const } : undefined,
				),
				gc: {
					safepoints: [
						{
							kind: "operation",
							instructionIp: 0,
							rootRegisters: [0, 1],
							incomingRootRegisters: [1],
							outgoingRootRegisters: [0, 1],
						},
						{
							kind: "operation",
							instructionIp: 1,
							rootRegisters: [0, 1],
							incomingRootRegisters: [0, 1],
							outgoingRootRegisters: [1],
						},
						{
							kind: "operation",
							instructionIp: 2,
							rootRegisters: [0, 1],
							incomingRootRegisters: [1],
							outgoingRootRegisters: [0],
						},
					],
				},
			}),
		);
		const output = emitProgramImage(image, { compiled: true });

		expect(output).toContain("#define r0 (__private_r0)");
		const propertyStart = output.indexOf("if (mal_vm_property_try_load_static");
		const propertyEnd = output.indexOf("MalCompletion call_result_2", propertyStart);
		expect(propertyStart).toBeGreaterThan(0);
		expect(propertyEnd).toBeGreaterThan(propertyStart);
		const property = output.slice(propertyStart, propertyEnd);
		expect(property).toContain("r0 = __v_1;");
		expect(property).toContain("r0 = mal_vm_op_load_property_ic_static_miss");
		expect(property).not.toContain("__gc_slots[0] = r0;");

		// Calls bind the reused destination to continuously rooted storage, then
		// restore its private value on either control-flow exit.
		expect(output).toMatch(/#define r0 \(__gc_slots\[0\]\)[\s\S]*?mal_vm_call_cached/);
		expect(output).toMatch(
			/MAL_COMPLETION_THROW\) \{ __private_r0 = __gc_slots\[0\]; goto __throw_exit; \}/,
		);
		expect(output).toMatch(
			/__private_r0 = __gc_slots\[0\];\n#undef r0\n#define r0 \(__private_r0\)/,
		);
	});

	it("keeps chained property hits private and publishes at miss and poll edges", () => {
		const loadFunction: BytecodeFunction = {
			...fn,
			capturedCount: 0,
			parameterCount: 1,
			registerCount: 4,
			instructions: [
				{
					opcode: "LOAD_PROPERTY_STATIC",
					object: 0,
					dst: 1,
					stringIndex: 1,
					icIndex: 0,
				},
				{
					opcode: "LOAD_PROPERTY_STATIC",
					object: 1,
					dst: 2,
					stringIndex: 2,
					icIndex: 1,
				},
				{ opcode: "CREATE_OBJECT", reserveSource: -1, slotReserve: 0, dst: 3 },
				{ opcode: "JUMP_IF", cond: 2, targetIp: 0 },
				{ opcode: "RETURN", value: 2 },
			],
		};
		const image = withNativeFunctionPlan(
			testProgramImage({ ...definition.runtime, functions: [loadFunction] }),
			0,
			(plan) => ({
				...plan,
				gc: {
					safepoints: [
						{
							kind: "operation",
							instructionIp: 0,
							rootRegisters: [0, 1],
							incomingRootRegisters: [0],
							outgoingRootRegisters: [0, 1],
						},
						{
							kind: "operation",
							instructionIp: 1,
							rootRegisters: [0, 1, 2],
							incomingRootRegisters: [0, 1],
							outgoingRootRegisters: [0, 2],
						},
						{
							kind: "operation",
							instructionIp: 2,
							rootRegisters: [0, 2, 3],
							incomingRootRegisters: [0, 2],
							outgoingRootRegisters: [0, 2, 3],
						},
						{
							kind: "loop-backedge",
							instructionIp: 3,
							rootRegisters: [0, 2],
							incomingRootRegisters: [0, 2],
							outgoingRootRegisters: [0, 2],
						},
					],
				},
			}),
		);
		const output = emitCompiledFunction(image.native.functions[0]!, 0, "", false)!.source;
		for (const register of [0, 1, 2]) {
			expect(privateRootRegisters(output)).toContain(register);
		}
		const hits = [
			...output.matchAll(
				/if \(mal_vm_property_try_load_static[^\n]+\) \{([\s\S]*?)\} else \{/g,
			),
		];
		expect(hits).toHaveLength(2);
		for (const hit of hits) expect(hit[1]).not.toContain("__gc_slots");
		expect(output).toMatch(
			/__gc_slots\[1\] = MAL_VALUE_UNDEFINED;[\s\S]*?r1 = mal_vm_op_load_property_ic_static_miss/,
		);
		expect(output).toMatch(
			/__gc_slots\[1\] = r1;[\s\S]*?__gc_slots\[2\] = MAL_VALUE_UNDEFINED;[\s\S]*?r2 = mal_vm_op_load_property_ic_static_miss/,
		);
		const allocationEnd = output.indexOf("r3 = mal_vm_op_create_object");
		const secondMissEnd = output.indexOf(
			"if (MAL_THREW())",
			output.indexOf("r2 = mal_vm_op_load_property_ic_static_miss"),
		);
		expect(secondMissEnd).toBeGreaterThanOrEqual(0);
		expect(allocationEnd).toBeGreaterThan(secondMissEnd);
		expect(output.slice(secondMissEnd, allocationEnd)).not.toContain("__gc_slots");
		expect(output).toMatch(
			/if \(mal_vm_gc_poll_requested\(vm\)\) \{[^\n]*__gc_slots\[2\] = r2;[^\n]*mal_gc_safepoint\(vm\);/,
		);
	});

	it("admits property storage once and retains private hits through its generic continuation", () => {
		const loadFunction: BytecodeFunction = {
			...fn,
			capturedCount: 0,
			parameterCount: 1,
			registerCount: 6,
			instructions: [
				{
					opcode: "LOAD_PROPERTY_STATIC",
					object: 0,
					dst: 1,
					stringIndex: 1,
					icIndex: 0,
				},
				{ opcode: "CREATE_NUMBER", dst: 4, value: 1 },
				{
					opcode: "LOAD_PROPERTY_STATIC",
					object: 0,
					dst: 2,
					stringIndex: 2,
					icIndex: 1,
				},
				{
					opcode: "LOAD_PROPERTY_STATIC",
					object: 0,
					dst: 3,
					stringIndex: 3,
					icIndex: 2,
				},
				{ opcode: "CREATE_OBJECT", reserveSource: -1, slotReserve: 0, dst: 5 },
				{ opcode: "JUMP_IF", cond: 3, targetIp: 0 },
				{ opcode: "RETURN", value: 1 },
			],
		};
		const image = withNativeFunctionPlan(
			testProgramImage({ ...definition.runtime, functions: [loadFunction] }),
			0,
			(plan) => ({
				...plan,
				registerRepresentations: ["boxed", "boxed", "boxed", "boxed", "number", "boxed"],
				gc: {
					safepoints: [
						{
							kind: "operation",
							instructionIp: 0,
							rootRegisters: [0, 1],
							incomingRootRegisters: [0],
							outgoingRootRegisters: [0, 1],
						},
						{
							kind: "operation",
							instructionIp: 2,
							rootRegisters: [0, 1, 2],
							incomingRootRegisters: [0, 1],
							outgoingRootRegisters: [0, 1, 2],
						},
						{
							kind: "operation",
							instructionIp: 3,
							rootRegisters: [0, 1, 3],
							incomingRootRegisters: [0, 1],
							outgoingRootRegisters: [0, 1, 3],
						},
						{
							kind: "operation",
							instructionIp: 4,
							rootRegisters: [0, 1, 3, 5],
							incomingRootRegisters: [0, 1, 3],
							outgoingRootRegisters: [0, 1, 3, 5],
						},
						{
							kind: "loop-backedge",
							instructionIp: 5,
							rootRegisters: [0, 1, 3],
							incomingRootRegisters: [0, 1, 3],
							outgoingRootRegisters: [0, 1],
						},
					],
				},
			}),
		);
		const output = emitCompiledFunction(image.native.functions[0]!, 0, "", false)!.source;
		expect(output.match(/mal_vm_property_read_region_begin\(/g)).toHaveLength(1);
		expect(output.match(/mal_vm_property_read_region_try_load\(/g)).toHaveLength(3);
		expect(output.match(/mal_vm_op_load_property_ic_static_miss\(/g)).toHaveLength(3);
		for (const register of [0, 1, 2, 3]) {
			expect(privateRootRegisters(output)).toContain(register);
		}
		for (const helper of [
			"mal_vm_property_read_region_try_load",
			"mal_vm_property_try_load_static",
		]) {
			const hits = [
				...output.matchAll(
					new RegExp(`if \\(${helper}[^\\n]+\\) \\{([\\s\\S]*?)\\} else \\{`, "g"),
				),
			];
			expect(hits, helper).toHaveLength(3);
			for (const hit of hits) expect(hit[1], helper).not.toContain("__gc_slots");
		}
		const admission = output.indexOf("mal_vm_property_read_region_begin(");
		const loopEntry = output.lastIndexOf("\nL", admission);
		expect(loopEntry).toBeGreaterThanOrEqual(0);
		expect(output.slice(loopEntry, admission)).not.toContain("__gc_slots");
		expect(output).toMatch(
			/__gc_slots\[1\] = r1;[\s\S]*?__gc_slots\[2\] = MAL_VALUE_UNDEFINED;[\s\S]*?r2 = mal_vm_op_load_property_ic_static_miss/,
		);
		expect(output).toMatch(
			/if \(mal_vm_gc_poll_requested\(vm\)\) \{[^\n]*__gc_slots\[1\] = r1;[^\n]*mal_gc_safepoint\(vm\);/,
		);
	});

	it("publishes a surviving private root after numeric projections remove earlier slots", () => {
		const loadFunction: BytecodeFunction = {
			...fn,
			capturedCount: 0,
			parameterCount: 1,
			registerCount: 7,
			instructions: [
				{ opcode: "CREATE_NUMBER", dst: 1, value: 7 },
				{
					opcode: "LOAD_PROPERTY_STATIC",
					object: 1,
					dst: 2,
					stringIndex: 0,
					icIndex: 0,
				},
				{
					opcode: "LOAD_PROPERTY_STATIC",
					object: 1,
					dst: 3,
					stringIndex: 1,
					icIndex: 1,
				},
				{ opcode: "BINARY", dst: 4, left: 2, right: 3, operator: "+" },
				{
					opcode: "LOAD_PROPERTY_STATIC",
					object: 0,
					dst: 6,
					stringIndex: 2,
					icIndex: 2,
				},
				{ opcode: "MOVE", dst: 6, src: 0 },
				{
					opcode: "CALL",
					dst: 5,
					callee: 0,
					thisValue: 1,
					argumentCount: 1,
					arguments: [6],
				},
				{ opcode: "RETURN", value: 5 },
			],
		};
		const native = createConservativeNativePlan([loadFunction]).functions[0]!;
		const output = emitCompiledFunction(
			{
				...native,
				registerRepresentations: [
					"boxed",
					"number",
					"boxed",
					"boxed",
					"boxed",
					"boxed",
					"boxed",
				],
				gc: {
					safepoints: [
						...[1, 2, 3, 4].map((instructionIp) => ({
							kind: "operation" as const,
							instructionIp,
							rootRegisters: [0, 2, 3, 4, 5, 6],
							incomingRootRegisters: [0, 2, 3, 4, 5, 6],
							outgoingRootRegisters: [0, 2, 3, 4, 5, 6],
						})),
						{
							kind: "operation",
							instructionIp: 6,
							rootRegisters: [0, 5, 6],
							incomingRootRegisters: [0, 6],
							outgoingRootRegisters: [0, 5, 6],
						},
					],
				},
			},
			0,
			"",
			false,
		)!.source;
		expect(output).toContain("mal_vm_property_try_load_static_number_pair(");
		expect([...privateRootRegisters(output)]).not.toContain(2);
		expect([...privateRootRegisters(output)]).not.toContain(3);
		expect(privateRootRegisters(output)).toContain(6);
		const replacement = output.indexOf("r6 = r0;");
		const call = output.indexOf("MalCompletion call_result_6 = mal_vm_call_cached");
		expect(replacement).toBeGreaterThan(0);
		expect(call).toBeGreaterThan(replacement);
		expect(output.slice(replacement, call)).toMatch(/\n {4}__gc_slots\[\d+\] = r6;\n/);
	});

	it("publishes live private roots and masks dead private slots beyond the inline root word", () => {
		const allRoots = Array.from({ length: 67 }, (_, register) => register);
		const loadFunction: BytecodeFunction = {
			...fn,
			capturedCount: 0,
			parameterCount: 67,
			registerCount: 67,
			instructions: [
				{
					opcode: "CALL",
					dst: 64,
					callee: 0,
					thisValue: -1,
					argumentCount: 66,
					arguments: allRoots.slice(1),
				},
				{ opcode: "MOVE", dst: 65, src: 66 },
				{
					opcode: "LOAD_PROPERTY_STATIC",
					object: 65,
					dst: 66,
					stringIndex: 1,
					icIndex: 0,
				},
				{ opcode: "JUMP_IF", cond: 66, targetIp: 1 },
				{ opcode: "RETURN", value: 66 },
			],
		};
		const image = withNativeFunctionPlan(
			testProgramImage({ ...definition.runtime, functions: [loadFunction] }),
			0,
			(plan) => ({
				...plan,
				gc: {
					safepoints: [
						{
							kind: "operation",
							instructionIp: 0,
							rootRegisters: allRoots,
							incomingRootRegisters: allRoots,
							outgoingRootRegisters: [66],
						},
						{
							kind: "operation",
							instructionIp: 2,
							rootRegisters: [65, 66],
							incomingRootRegisters: [65],
							outgoingRootRegisters: [66],
						},
						{
							kind: "loop-backedge",
							instructionIp: 3,
							rootRegisters: [66],
							incomingRootRegisters: [66],
							outgoingRootRegisters: [66],
						},
					],
				},
			}),
		);
		const native = image.native.functions[0]!;
		const { rootRegisters, rootSlots } = native.storage!;
		const receiver = 65;
		const result = 66;
		const receiverSlot = rootSlots[rootRegisters.indexOf(receiver)]!;
		const resultSlot = rootSlots[rootRegisters.indexOf(result)]!;
		expect(receiverSlot).toBeGreaterThanOrEqual(64);
		expect(resultSlot).toBeGreaterThanOrEqual(64);
		const output = emitCompiledFunction(native, 0, "", false)!.source;
		for (const [register, slot] of [
			[receiver, receiverSlot],
			[result, resultSlot],
		]) {
			expect(privateRootRegisters(output)).toContain(register);
			expect(output).toContain(`__gc_slots[${slot}] = r${register};`);
		}
		const property = output.match(
			/if \(mal_vm_property_try_load_static[^\n]+\) \{([\s\S]*?)\} else \{([\s\S]*?)\n\s+\}/,
		);
		expect(property).not.toBeNull();
		expect(property![1]).not.toContain("__gc_slots");
		const miss = property![2]!;
		const lookup = `r${result} = mal_vm_op_load_property_ic_static_miss`;
		const callOffset = miss.indexOf(lookup);
		expect(callOffset).toBeGreaterThanOrEqual(0);
		const incoming = miss.slice(0, callOffset);
		expect(incoming).toContain(`__gc_slots[${receiverSlot}] = r${receiver};`);
		expect(incoming).toContain(`__gc_slots[${resultSlot}] = MAL_VALUE_UNDEFINED;`);
		const poll = output
			.slice(output.indexOf(lookup))
			.match(/if \(mal_vm_gc_poll_requested\(vm\)\) \{([^\n]*)mal_gc_safepoint\(vm\);/);
		expect(poll).not.toBeNull();
		expect(poll![1]).toContain(`__gc_slots[${resultSlot}] = r${result};`);
		expect(poll![1]).not.toContain(`__gc_slots[${receiverSlot}]`);
		const row = poll![1]!.match(/MAL_ROOT_MASK_ROW\(\d+\);/)?.[0];
		expect(row).toBeDefined();
		const inactive = rootMaskBits(output, row!);
		expect((inactive >> BigInt(receiverSlot)) & 1n).toBe(1n);
		expect((inactive >> BigInt(resultSlot)) & 1n).toBe(0n);
	});

	it.each(["single", "batch"])(
		"revokes portable root-map trust between %s emissions after bytecode mutation",
		(mode) => {
			const source = `
			function* keep(value) {
				const live = { value };
				yield live;
				return live.value;
			}
			globalThis.keep = keep;
		`;
			const semantic = analyzeSourceAndRunSemanticAnalysis(
				source,
				"portable-root-map-mutation.js",
				parseScript(source, { strict: false }),
			);
			const image = compileSemanticProgramToProgramImage(semantic);
			const functionIndex = image.runtime.functions.findIndex(
				(fn) => (fn.gcSafepoints?.length ?? 0) > 0,
			);
			expect(functionIndex).toBeGreaterThanOrEqual(0);
			const fn = image.runtime.functions[functionIndex]!;
			const emit = () =>
				mode === "single"
					? emitProgramImage(image, { compiled: false })
					: emitBatch([image], { compiled: false });
			expect(vmSafepointRootMapsAreTrusted(fn)).toBe(true);
			const trusted = malFunctionRows(emit())[functionIndex]!;
			expect(trusted.gc_safepoints_trusted).toBe("true");
			expect(trusted.gc_safepoints).not.toBe("nullptr");
			fn.gcSafepoints![0]!.rootRegisters = [];
			delete fn.gcSafepoints![0]!.clearRegisters;
			expect(vmSafepointRootMapsAreTrusted(fn)).toBe(false);

			const untrusted = malFunctionRows(emit())[functionIndex]!;
			expect(untrusted.gc_safepoints_trusted).toBe("false");
			expect(untrusted.gc_safepoints).toBe("nullptr");
		},
	);

	it("uses a null side table when a function has no variable operands", () => {
		const simple = {
			...definition,
			runtime: {
				...definition.runtime,
				functions: [{ ...fn, instructions: [{ opcode: "RETURN", value: 0 } as const] }],
			},
		};
		const [functionRow] = malFunctionRows(emitProgramImage(simple, { compiled: false }));
		expect(functionRow?.instruction_data_count).toBe("0");
		expect(functionRow?.instruction_data).toBe("nullptr");
	});

	it("aliases an asset to existing linked immutable bytes", () => {
		const output = emitProgramImage(definition, {
			compiled: false,
			assets: [
				{
					name: "compilerWire",
					type: "file",
					hash: "hash",
					version: "1",
					files: [
						{
							path: "compiler.malw",
							sourcePath: "/unused/compiler.malw",
							inputPath: "/unused/compiler.malw",
							size: 825_000,
							digest: "digest",
							embeddedSymbol: "mal_compiler_wire_data",
						},
					],
				},
			],
		});
		expect(output).toContain("extern const u8 mal_compiler_wire_data[];");
		expect(output).toContain(
			'.data = mal_compiler_wire_data, .length = 825000, .digest = "digest"',
		);
		expect(output).not.toContain('#embed "/unused/compiler.malw"');
	});

	it("embeds asset bytes only in header-free units that declare their content", () => {
		const file = {
			sourcePath: "/snapshots/catalog.bin",
			inputPath: "/project/data/catalog.json",
			size: 4_000_000,
			digest: "a".repeat(64),
		};
		const units = emitProgramTranslationUnits(definition, {
			compiled: false,
			assets: [
				{
					name: "catalog",
					type: "file",
					hash: "hash",
					version: "1",
					files: [{ ...file, path: "catalog.json" }],
				},
			],
		});
		const embedding = units.filter((unit) =>
			unit.sourceChunks.some((chunk) => chunk.includes("#embed")),
		);
		expect(
			embedding.map(({ headerFiles, embeddedFileDigests }) => ({
				headerFiles,
				embeddedFileDigests,
			})),
		).toEqual([{ headerFiles: [], embeddedFileDigests: [file.digest] }]);
		expect(embedding[0]!.sourceChunks.join("")).toContain(`#embed "${file.sourcePath}"`);
	});
});

describe("native update-expression representation", () => {
	function lower(
		source: string,
		options?: Parameters<typeof compilePreciseProgramImage>[1],
	): ProgramImage {
		const semantic = analyzeSourceAndRunSemanticAnalysis(
			source,
			"update-expression-representation.js",
			parseScript(source, { strict: false }),
		);
		return compilePreciseProgramImage(semantic, options);
	}

	function emit(source: string): string {
		return emitProgramImage(lower(source), { compiled: true });
	}

	function emitLocked(source: string): string {
		return emitProgramImage(lockedDefinition(source), { compiled: true });
	}

	function lockedDefinition(source: string): ProgramImage {
		const semantic = analyzeSourceAndRunSemanticAnalysis(
			source,
			"locked-native-representation.js",
			parseScript(source, { strict: false }),
		);
		return compileSemanticProgramToProgramImage(semantic, {
			facts: compilerProgramFactsFromConfig(resolveBuildConfig({})),
		});
	}

	it("calls the positional body entry of a five-parameter boxed function", () => {
		const image = lower(
			`
				"use strict";
				const take = function take(a, b, c, d, e) { return [a, b, c, d, e]; };
				function invoke(a, b, c, d, e) { return take(a, b, c, d, e); }
				globalThis.invoke = invoke;
			`,
			{ coreOptimizationBenchmarkAblation: { family: "inlining-cross-call" } },
		);
		const output = emitProgramImage(image, { compiled: true });
		const body = `mal_body_${namedFunctionIndex(image, "take")}`;
		expect(output).toMatch(
			new RegExp(
				`MalValue ${body}\\(MalVm \\*vm, MalValue this_value(?:, MalValue p\\d+){5}, MalEnv \\*env, MalValue callee\\) \\{`,
			),
		);
		expect(boxedNativeFunction(output, namedFunctionIndex(image, "invoke"))).toContain(
			`${body}(vm,`,
		);
	});

	it("uses available ordinary compiled entries after a function-family guard", () => {
		const output = emit(`
			function invoke(value) {
				const target = value
					? function first(input) { return input + arguments[1]; }
					: function second(input) { return input - arguments[1]; };
				return target(value);
			}
			globalThis.invoke = invoke;
		`);
		expect(output).toMatch(
			/if \(__guarded_index_\d+ == \d+\) \{[^}]*MalValue \w+ = mal_compiled_\w+\(vm,/,
		);
		expect(output).toContain("mal_vm_call_cached(vm,");
	});

	it("passes the actual argument count to wide guarded body entries", () => {
		const output = emit(`
			function invoke(value) {
				const target = value
					? function first(input, b, c, d, tail) { return [input, tail, arguments.length]; }
					: function second(input, b, c, d, tail) { return [tail, input, arguments.length]; };
				return target(value);
			}
			globalThis.invoke = invoke;
		`);
		expect(output).toMatch(
			/if \(__guarded_index_\d+ == \d+\) \{[^}]*MalValue \w+ = mal_body_\w+\(vm, [^;]+, 1, mal_value_to_function_object\(/,
		);
	});

	it.each([
		"ordinary",
		"exact-typed-array-element",
		"contained-fixed-typed-array-element",
	] as const)("honors int32 index operands in %s native access", (kind) => {
		const indexed: BytecodeFunction = {
			...fn,
			propertyIcCount: 2,
			capturedCount: 0,
			parameterCount: 1,
			registerCount: 4,
			instructions: [
				{ opcode: "CREATE_NUMBER", dst: 1, value: 2 },
				{ opcode: "CREATE_NUMBER", dst: 2, value: 17 },
				{ opcode: "STORE_PROPERTY", object: 0, key: 1, value: 2, icIndex: 0 },
				{ opcode: "LOAD_PROPERTY", dst: 3, object: 0, key: 1, icIndex: 1 },
				{ opcode: "RETURN", value: 3 },
			],
		};
		const image = withNativeFunctionPlan(
			testProgramImage({ ...definition.runtime, functions: [indexed] }),
			0,
			(plan) => ({
				...plan,
				registerRepresentations: ["boxed", "int32", "int32", "boxed"],
				gc: {
					safepoints: [
						{
							kind: "operation",
							instructionIp: 2,
							rootRegisters: [0],
							incomingRootRegisters: [0],
							outgoingRootRegisters: [0],
						},
						{
							kind: "operation",
							instructionIp: 3,
							rootRegisters: [0],
							incomingRootRegisters: [0],
							outgoingRootRegisters: [0],
						},
					],
				},
				instructions: plan.instructions.map((instruction, index) =>
					kind !== "ordinary" && (index === 2 || index === 3)
						? { kind, elementKind: "Uint32Array" }
						: instruction,
				),
			}),
		);
		const output = emitProgramImage(image, { compiled: true });
		if (kind === "ordinary") {
			expect(output).toContain("mal_vm_array_try_get_proven_index(");
			expect(output).toContain("mal_vm_array_try_store_proven_index(");
			expect(output).not.toContain("mal_ops_is_number(");
			expect(output).toContain("mal_vm_indexed_fast_load_index(");
			expect(output).toContain("mal_vm_indexed_fast_store_index(");
		} else {
			expect(output).toContain(
				kind === "exact-typed-array-element"
					? "mal_vm_exact_numeric_typed_array_load("
					: "mal_vm_contained_fixed_numeric_typed_array_load(",
			);
			if (kind === "contained-fixed-typed-array-element") {
				expect(output).toContain("mal_scalar_store_native_u32(");
				expect(output).not.toContain("mal_vm_numeric_typed_array_store_known_receiver(");
			} else {
				expect(output).toContain("mal_vm_numeric_typed_array_store_known_receiver(");
			}
			expect(output).not.toContain("mal_ops_is_number(");
		}
	});

	it.each(["===", "!=="] as const)(
		"keeps boxed %s comparisons at the pure strict-equality boundary",
		(operator) => {
			const output = emit(
				`globalThis.compare = function compare(left, right) { return left ${operator} right; };`,
			);
			expect(output).toContain("mal_ops_strict_equal_boxed(");
			expect(output).not.toMatch(/mal_vm_binary_op\(vm, MAL_BIN_STRICT_(?:EQ|NEQ)/);
		},
	);

	it.each(["int32", "number"] as const)(
		"converts bitwise operands only when their representation is %s",
		(representation) => {
			const bitwise: BytecodeFunction = {
				...fn,
				capturedCount: 0,
				registerCount: 3,
				instructions: [
					{ opcode: "CREATE_NUMBER", dst: 0, value: -1 },
					{ opcode: "CREATE_NUMBER", dst: 1, value: 33 },
					...(["&", "|", "^", "<<", ">>"] as const).map(
						(operator): BytecodeInstruction => ({
							opcode: "BINARY",
							dst: 2,
							left: 0,
							right: 1,
							operator,
						}),
					),
					{ opcode: "RETURN", value: 2 },
				],
			};
			const image = withNativeFunctionPlan(
				testProgramImage({ ...definition.runtime, functions: [bitwise] }),
				0,
				(plan) => ({
					...plan,
					registerRepresentations: [representation, representation, "int32"],
					gc: { safepoints: [] },
				}),
			);
			const output = withoutNativeFastEntries(
				emitProgramImage(image, { compiled: true }),
			);
			if (representation === "int32") {
				expect(output).toMatch(/\br\d+ & r\d+\b/);
				expect(output).not.toContain("mal_ops_number_to_i32(");
			} else {
				expect(output).toContain("mal_ops_number_to_i32(");
			}
			expect(output).toContain("mal_ops_u32_to_i32((u32)");
			expect(output).toContain("& 0x1F");
		},
	);

	it("folds exact fresh-array lengths into returned portable constants", () => {
		const definition = lower(`
            function readLength() {
                const values = [1, 2, 3];
                return values.length;
            }
            globalThis.readLength = readLength;
        `);
		const fn = definition.runtime.functions.find(
			(fn) =>
				String.fromCharCode(
					...(definition.runtime.stringConstants[fn.nameStringIndex] ?? []),
				) === "readLength",
		);
		expect(fn).toBeDefined();
		const returned = fn!.instructions.find(
			(instruction) => instruction.opcode === "RETURN",
		);
		expect(returned?.opcode).toBe("RETURN");
		if (returned?.opcode !== "RETURN") throw new Error("missing return");
		expect(fn!.instructions).toContainEqual({
			opcode: "CREATE_NUMBER",
			dst: returned.value,
			value: 3,
		});
		expect(
			fn!.instructions.some((instruction) =>
				instruction.opcode.startsWith("LOAD_PROPERTY"),
			),
		).toBe(false);
	});

	it("carries exact local TypedArray accesses into native code with boxed-key fallbacks", () => {
		const source = `
			function read(key) {
				const values = new Uint32Array(4);
				values[0] = 17;
				return values[key];
			}
			globalThis.result = read(0);
		`;
		const definition = lockedDefinition(source);
		const specialized = definition.runtime.functions.flatMap((fn, functionIndex) =>
			fn.instructions.flatMap((instruction, instructionIndex) => {
				const plan =
					definition.native.functions[functionIndex]!.instructions[instructionIndex];
				return (instruction.opcode === "LOAD_PROPERTY" ||
					instruction.opcode === "STORE_PROPERTY") &&
					plan?.kind === "exact-typed-array-element"
					? [{ opcode: instruction.opcode, plan }]
					: [];
			}),
		);
		expect(specialized).toEqual([
			{
				opcode: "STORE_PROPERTY",
				plan: { kind: "exact-typed-array-element", elementKind: "Uint32Array" },
			},
			{
				opcode: "LOAD_PROPERTY",
				plan: { kind: "exact-typed-array-element", elementKind: "Uint32Array" },
			},
		]);

		const emitted = emitProgramImage(definition, { compiled: true });
		expect(emitted).toContain("mal_vm_exact_numeric_typed_array_load(");
		expect(emitted).toContain("mal_vm_numeric_typed_array_store_known_receiver(");
		expect(emitted).toContain("if (mal_ops_is_number(");
		expect(emitted).toContain("mal_vm_op_load_property_ic(");

		const mutable = lower(source);
		expect(
			mutable.native.functions.some((fn) =>
				fn.instructions.some((plan) => plan?.kind === "exact-typed-array-element"),
			),
		).toBe(false);
	});

	it("emits direct fixed-storage access for an unexposed literal-length TypedArray", () => {
		const definition = lockedDefinition(`
			function sum() {
				const values = new Uint32Array(4);
				let total = 0;
				for (let index = 0; index < values.length; index++) {
					values[index] = index + 1;
					total += values[index];
				}
				return total;
			}
			globalThis.result = sum();
		`);
		const plans = definition.native.functions.flatMap((fn) => fn.instructions);
		expect(
			plans.filter((plan) => plan?.kind === "contained-fixed-typed-array-element"),
		).toHaveLength(2);
		expect(
			plans.filter((plan) => plan?.kind === "contained-fixed-typed-array-length"),
		).toHaveLength(1);
		expect(
			definition.native.functions
				.flatMap((fn) => fn.specializations)
				.some((region) => region.kind === "indexed-length-loop"),
		).toBe(false);

		const emitted = emitProgramImage(definition, { compiled: true });
		expect(
			plans
				.filter((plan) => plan?.kind === "contained-fixed-typed-array-element")
				.every(
					(plan) => plan?.kind === "contained-fixed-typed-array-element" && plan.inBounds,
				),
		).toBe(true);
		expect(emitted).toContain("mal_scalar_load_native_u32(");
		expect(emitted).not.toContain("mal_vm_typed_array_numeric_index(");
		expect(emitted).toContain("mal_value_to_typed_array_object(");
	});

	it("reuses a bounded induction index across sibling fixed TypedArrays", () => {
		const definition = lockedDefinition(`
			function sum() {
				const left = new Uint32Array(8);
				const right = new Uint32Array(8);
				const kinds = new Uint8Array(8);
				let total = 0;
				for (let index = 0; index < left.length; index++) {
					total += left[index] + right[index] + kinds[index];
				}
				return total;
			}
			globalThis.result = sum();
		`);
		const loads = definition.native.functions.flatMap((fn) =>
			fn.body.instructions.flatMap((instruction, instructionIndex) => {
				const plan = fn.instructions[instructionIndex];
				return instruction.opcode === "LOAD_PROPERTY" &&
					plan?.kind === "contained-fixed-typed-array-element"
					? [plan]
					: [];
			}),
		);
		expect(loads).toHaveLength(3);
		expect(loads.every((plan) => plan.inBounds)).toBe(true);

		const emitted = emitProgramImage(definition, { compiled: true });
		expect(emitted).toContain("mal_scalar_load_native_u32(");
		expect(emitted).toContain("mal_scalar_load_native_u8(");
		expect(emitted).not.toContain("mal_vm_contained_fixed_numeric_typed_array_load(");
	});

	it("consumes scalarized and sunk object plans in emitted C", () => {
		const scalarized = emitLocked(`
			function read(value) {
				const object = { value, increment: 1 };
				return object.value + object.increment;
			}
			globalThis.result = read(41);
		`);
		expect(scalarized).not.toContain("mal_vm_create_object_shaped(");
		expect(scalarized).not.toContain("mal_vm_op_load_property_ic(");
		expect(scalarized).not.toContain("__stack_object_");

		const sunk = emitLocked(`
			function choose(value, escape, sink) {
				const object = { value };
				if (escape) sink(object);
				return object.value;
			}
			globalThis.result = choose(41, true, (object) => object);
		`);
		expect(sunk).toContain("MalEmbeddedObject __stack_object_");
		expect(sunk).toContain("mal_vm_materialize_stack_object(");
		expect(sunk).not.toContain("mal_vm_create_object_shaped(");
	});

	it("keeps scalarized homogeneous fields unboxed until joins require boxing", () => {
		const homogeneousDefinition = lower(`
			function read(flag, count) {
				const object = { value: true };
				for (let i = 0; i < count; i++) {
					if (flag) object.value = true;
					else object.value = false;
				}
				return object.value;
			}
			globalThis.result = read(globalThis.flag, 2);
		`);
		const homogeneous = emitProgramImage(
			deserializeCompilerArtifact(serializeCompilerArtifact(homogeneousDefinition)),
			{ compiled: true },
		);
		expect(homogeneous).not.toContain("__stack_object_");
		expect(homogeneous).toMatch(/bool r\d+;/);
		expect(homogeneous).toMatch(/return [^\n]*mal_value_new_boolean\(r\d+\)/);

		const mixed = emit(`
			function read(flag, count) {
				const object = { value: true };
				for (let i = 0; i < count; i++) {
					if (flag) object.value = false;
					else object.value = 1;
				}
				return object.value;
			}
			globalThis.result = read(globalThis.flag, 2);
		`);
		expect(mixed).not.toMatch(/__stack_object_\d+_slot_0/);
		expect(mixed).toMatch(/r\d+ = mal_value_new_boolean\(r\d+\);/);
		expect(mixed).toMatch(/r\d+ = mal_value_from_i32\(r\d+\);/);

		const materializedDefinition = lower(`
			function read(flag) {
				const object = { value: true };
				if (flag) object.value = false;
				return object;
			}
			globalThis.result = read(globalThis.flag);
		`);
		const materializedFunction =
			materializedDefinition.native.functions[
				namedFunctionIndex(materializedDefinition, "read")
			]!;
		expect(
			materializedFunction.body.instructions.flatMap((instruction) =>
				instruction.opcode === "CREATE_OBJECT_SHAPED"
					? instruction.valueRegisters.map(
							(register) => materializedFunction.registerRepresentations[register],
						)
					: [],
			),
		).toEqual(["boolean"]);
		expect(emitProgramImage(materializedDefinition, { compiled: true })).toMatch(
			/mal_vm_create_object_shaped\([^\n]*mal_value_new_boolean\(r\d+\)/,
		);
	});

	it("proves numeric induction variables during direct Core construction", () => {
		const image = lower(
			`"use strict"; function sum(array) { let total = 0; for (let i = 0; i < array.length; i++) total += array[i]; return total; } globalThis.sum = sum;`,
		);
		const output = emitProgramImage(image, { compiled: true });
		const increments = image.runtime.functions.flatMap((fn, index) =>
			fn.instructions.flatMap((instruction) =>
				instruction.opcode === "UNARY" && instruction.operator === "increment"
					? [image.native.functions[index]!.registerRepresentations[instruction.dst]]
					: [],
			),
		);
		expect(increments).toEqual(["number"]);
		expect(output).toContain("mal_vm_array_try_get_index(");
		expect(output).not.toContain("MAL_UNARY_TO_NUMERIC");
		expect(output).not.toContain("MAL_UNARY_INCREMENT");
		expect(output).toMatch(
			/if \(mal_vm_gc_poll_requested\(vm\)\) \{ (?:__gc_slots\[\d+\] = (?:r\d+|MAL_VALUE_UNDEFINED); )*MAL_ROOT_MASK\(0x[0-9a-f]+\); mal_gc_safepoint\(vm\); if \(mal_gc_poll_termination\(vm\)\) goto __throw_exit; \}/,
		);
	});

	it("rejects a tagged region when its common control-flow envelope is incomplete", () => {
		const definition = lockedDefinition(`
			function summarize() {
				const rows = [];
				for (let index = 0; index < 8; index++) rows.push({ x: index, y: index + 1 });
				let total = 0;
				for (let index = 0; index < 8; index++) {
					const row = rows[index];
					total += row.x + row.y;
				}
				return total;
			}
			globalThis.summarize = summarize;
		`);
		const functionIndex = definition.native.functions.findIndex(
			(fn) => fn.specializations.length > 0,
		);
		expect(functionIndex).toBeGreaterThanOrEqual(0);
		const native = definition.native.functions[functionIndex]!;
		const region = native.specializations[0]!;
		const malformed = withSpecializations(definition, functionIndex, [
			{
				...region,
				controlFlow: {
					...region.controlFlow,
					ordinaryBlockIps: [],
				},
			},
		]);
		expect(() => serializeCompilerArtifact(malformed)).toThrow(/invalid region envelope/);
	});

	it("pre-reserves a pristine integer-indexed fill and retains guarded stores", () => {
		const output = emit(
			`"use strict"; function fill() { const array = []; for (let i = 0; i < 1000; i++) array[i] = i; return array; } globalThis.fill = fill;`,
		);
		expect(output).toContain("mal_vm_try_fresh_dense_indexed_fill_reserve(vm");
		expect(output).toContain(", 1000);");
		expect(output).toContain("mal_vm_array_try_store_proven_index(");
		expect(output).toContain("mal_vm_op_store_property_ic(");
		expect(output).toContain(
			"if (mal_vm_gc_poll_requested(vm)) { mal_gc_safepoint(vm); if (mal_gc_poll_termination(vm)) goto __throw_exit; }",
		);
	});

	it.each([
		[
			"a pre-loop escape",
			`function fill(observe) { const array = []; observe(array); for (let i = 0; i < 8; i++) array[i] = i; return array; }`,
		],
		[
			"an alternate producer path",
			`function fill(skip) { const array = []; for (let i = 0; i < 8; i++) { if (skip && i === 2) continue; array[i] = i; } return array; }`,
		],
		[
			"an offset index",
			`function fill() { const array = []; for (let i = 0; i < 8; i++) array[i + 1] = i; return array; }`,
		],
		[
			"a dynamic bound",
			`function fill(length) { const array = []; for (let i = 0; i < length; i++) array[i] = i; return array; }`,
		],
		[
			"a reentrant RHS call",
			`function fill(value) { const array = []; for (let i = 0; i < 8; i++) array[i] = value(i); return array; }`,
		],
		[
			"an allocating RHS",
			`function fill() { const array = []; for (let i = 0; i < 8; i++) array[i] = { value: i }; return array; }`,
		],
		[
			"a potentially coercive RHS",
			`function fill(value) { const array = []; for (let i = 0; i < 8; i++) array[i] = value + i; return array; }`,
		],
		[
			"an explicit throw path",
			`function fill() { const array = []; for (let i = 0; i < 8; i++) { if (i === 4) throw new Error("stop"); array[i] = i; } return array; }`,
		],
	])("keeps %s on geometric allocation", (_name, source) => {
		const output = emit(`"use strict"; ${source} globalThis.fill = fill;`);
		expect(output).not.toContain("mal_vm_try_fresh_dense_indexed_fill_reserve(vm");
	});

	it("consumes the Core-owned Array iterator cursor and defers its iterator object", () => {
		const source = `"use strict"; function sum(values) { let total = 0; for (const value of values) total += value; return total; } globalThis.sum = sum;`;
		const definition = lower(source);
		const regions = specializations(definition).filter(
			(region) => region.kind === "array-values-iterator-cursor",
		);
		expect(regions).toHaveLength(1);
		expect(regions[0]).toMatchObject({
			representation: "array-values-authoritative-cursor",
			protocol: "array-values",
			stateSynchronization: "materialize-before-observation",
			suspension: "forbidden",
		});
		const virtualResults = specializations(definition).filter(
			(region) => region.kind === "iterator-result-virtualization",
		);
		expect(virtualResults).toHaveLength(1);
		expect(virtualResults[0]).toMatchObject({
			representation: "virtual-iterator-result",
			composition: "overlay",
			correspondence: "done-value-observation",
			fallback: "materialize-result-then-observe",
			license: {
				materialization: "on-demand",
				guard: { obligations: ["fallback", "materialize"] },
			},
		});
		const ownerIndex = definition.native.functions.findIndex((fn) =>
			fn.specializations.includes(regions[0]!),
		);
		const owner = definition.native.functions[ownerIndex]!;
		const [virtualRegion] = virtualResults;
		expect(owner.specializations).toContain(virtualRegion);
		const stepIp = virtualRegion!.stepIps[0]!;
		expect(owner.regionActions.filter((action) => action.ip === stepIp)).toMatchObject([
			{ role: "step" },
			{ role: "step" },
		]);
		const staleActions: ProgramImage = {
			...definition,
			native: {
				...definition.native,
				functions: definition.native.functions.with(ownerIndex, {
					...owner,
					regionActions: owner.regionActions.slice(1),
				}),
			},
		};
		expect(() => emitProgramImage(staleActions, { compiled: true })).toThrow(
			/invalid or stale storage plan/,
		);
		expect(() => serializeCompilerArtifact(staleActions)).toThrow(
			/stale native region actions/,
		);
		expect(deserializeCompilerArtifact(serializeCompilerArtifact(definition))).toEqual(
			definition,
		);
		const output = emitProgramImage(definition, { compiled: true });
		expect(output).toContain("mal_vm_deferred_iterable_values_begin(");
		expect(output).toContain("mal_vm_deferred_values_try_step(");
		expect(output).toContain("mal_vm_iterator_protocol_cursor(");
		expect(output).toContain("mal_vm_iterator_try_dense_array_cursor_step(");
		expect(output).toContain("mal_vm_iterator_step(vm,");
		const ownerOutput = emitCompiledFunction(owner, ownerIndex, "", false)!.source;
		const step = owner.body.instructions[stepIp];
		if (step?.opcode !== "ITERATOR_STEP") throw new Error("missing iterator step");
		for (const register of [step.iterator, step.next])
			expect(ownerOutput).toContain(`#define r${register} (__gc_slots[`);
		expect(
			owner.gc.safepoints.find((point) => point.instructionIp === stepIp)!
				.outgoingRootRegisters,
		).toContain(step.valueDst);
		const cursorCall = ownerOutput.indexOf(
			"mal_vm_iterator_try_dense_array_cursor_step(",
		);
		const stepStart = ownerOutput.lastIndexOf("\nL", cursorCall);
		expect(stepStart).toBeGreaterThan(0);
		expect(ownerOutput.slice(stepStart, cursorCall)).not.toContain("MAL_ROOT_MASK(");
		const collectionFallback = ownerOutput.indexOf(
			"mal_vm_iterator_step_protocol_cursor(vm,",
			cursorCall,
		);
		expect(collectionFallback).toBeGreaterThan(cursorCall);
		const fallback = ownerOutput.indexOf("mal_vm_iterator_step(vm,", collectionFallback);
		expect(fallback).toBeGreaterThan(collectionFallback);
		const beforeFallback = ownerOutput.slice(cursorCall, collectionFallback);
		expect(beforeFallback).toContain("MAL_ROOT_MASK(");
		expect(beforeFallback).toMatch(/__iter_collection_cursor_\d+ != nullptr \? $/);

		const retainedGeneric = withSpecializations(
			definition,
			ownerIndex,
			owner.specializations.filter(
				(region) =>
					region.kind !== "iterator-result-virtualization" &&
					!region.kind.endsWith("iterator-cursor"),
			),
		);
		const genericOutput = emitProgramImage(retainedGeneric, { compiled: true });
		expect(genericOutput).toContain("mal_vm_iterator_step(vm,");
		expect(genericOutput).not.toContain("mal_vm_iterator_step_fast(vm,");
		expect(genericOutput).not.toContain("mal_vm_iterator_try_dense_array_cursor_step(");
	});

	it("publishes private static-store inputs and the root mask only after the cache probe misses", () => {
		const definition = lower(`
			"use strict";
			function write(receiver, value) {
				const retained = receiver.child;
				receiver.updated = value;
				return retained.value;
			}
			globalThis.write = write;
		`);
		const ownerIndex = definition.runtime.functions.findIndex(
			(fn) =>
				fn.instructions.filter(
					(instruction) => instruction.opcode === "LOAD_PROPERTY_STATIC",
				).length === 2 &&
				fn.instructions.some(
					(instruction) => instruction.opcode === "STORE_PROPERTY_STATIC",
				),
		);
		expect(ownerIndex).toBeGreaterThanOrEqual(0);
		const owner = definition.native.functions[ownerIndex]!;
		const fn = owner.body;
		const storeIp = fn.instructions.findIndex(
			(instruction) => instruction.opcode === "STORE_PROPERTY_STATIC",
		);
		const store = fn.instructions[storeIp]!;
		if (store.opcode !== "STORE_PROPERTY_STATIC") throw new Error("missing static store");
		const output = emitCompiledFunction(owner, ownerIndex, "", false)!.source;
		expect(privateRootRegisters(output)).toContain(store.object);
		const probe = output.indexOf("mal_vm_object_try_store_static(");
		expect(probe).toBeGreaterThan(0);
		const previousLoadEnd = output.lastIndexOf("\n    }", probe);
		expect(previousLoadEnd).toBeGreaterThan(0);
		expect(output.slice(previousLoadEnd, probe)).not.toMatch(
			/__gc_slots\[\d+\]\s*=|MAL_ROOT_MASK\(/,
		);
		const call = output.indexOf("mal_vm_op_store_property_ic(", probe);
		expect(call).toBeGreaterThan(probe);
		const fallback = output.slice(probe, call);

		const retained = fn.instructions.find(
			(instruction) => instruction.opcode === "LOAD_PROPERTY_STATIC",
		);
		if (retained?.opcode !== "LOAD_PROPERTY_STATIC")
			throw new Error("missing retained property value");
		expect(retained.dst).not.toBe(store.object);
		expect(privateRootRegisters(output)).toContain(retained.dst);
		const receiverPublication = new RegExp(
			`__gc_slots\\[\\d+\\] = r${store.object};`,
			"g",
		);
		expect(output.match(receiverPublication)).toHaveLength(1);
		expect(output.slice(0, output.indexOf("vm->root_frame_head = &__gc_frame"))).toMatch(
			receiverPublication,
		);
		expect(fallback).not.toMatch(receiverPublication);
		expect(fallback).toMatch(new RegExp(`__gc_slots\\[\\d+\\] = r${retained.dst};`));

		expect(fallback).toContain("MAL_ROOT_MASK(");
	});

	it("publishes private iterator results and the root mask only after the dense probe misses", () => {
		const definition = lower(`
			"use strict";
			function sum(values) {
				let total = 0;
				for (const value of values) total += value.child.meta.value;
				return total;
			}
			globalThis.sum = sum;
		`);
		const ownerIndex = definition.native.functions.findIndex((fn) =>
			fn.specializations.some((region) => region.kind === "array-values-iterator-cursor"),
		);
		const owner = definition.native.functions[ownerIndex]!;
		const fn = owner.body;
		const cursor = owner.specializations.find(
			(region) => region.kind === "array-values-iterator-cursor",
		);
		if (cursor?.kind !== "array-values-iterator-cursor")
			throw new Error("missing array cursor");
		const stepIp = cursor.stepIps[0]!;
		const step = fn.instructions[stepIp]!;
		if (step.opcode !== "ITERATOR_STEP") throw new Error("missing iterator step");
		const output = emitCompiledFunction(owner, ownerIndex, "", false)!.source;
		expect(privateRootRegisters(output)).toContain(step.valueDst);
		const probe = output.indexOf("mal_vm_iterator_try_dense_array_cursor_step(");
		expect(probe).toBeGreaterThan(0);
		const blockStart = output.lastIndexOf("\nL", probe);
		expect(blockStart).toBeGreaterThan(0);
		expect(output.slice(blockStart, probe)).not.toMatch(
			/__gc_slots\[\d+\]\s*=|MAL_ROOT_MASK\(/,
		);
		const result = output.indexOf(`r${step.valueDst} = iter_val_${stepIp};`, probe);
		expect(result).toBeGreaterThan(probe);
		const fallback = output.slice(probe, result);
		expect(fallback).toMatch(/__gc_slots\[\d+\] = MAL_VALUE_UNDEFINED;/);
		const publication = fallback.indexOf("MAL_ROOT_MASK(");
		const call = fallback.indexOf(`mal_vm_iterator_step(vm, &iter_rec_${stepIp},`);
		expect(publication).toBeGreaterThan(0);
		expect(call).toBeGreaterThan(publication);
	});

	it.each([
		["String", `"a😀"`, "string-iterator-cursor"],
		["TypedArray", "new Uint8Array([1, 2])", "typed-array-iterator-cursor"],
		["Map", "new Map([[1, 2]])", "map-iterator-cursor"],
		["Map keys", "new Map([[1, 2]]).keys()", "map-iterator-cursor"],
		["Map values", "new Map([[1, 2]]).values()", "map-iterator-cursor"],
		["Set", "new Set([1, 2])", "set-iterator-cursor"],
	])("selects the %s stateful iterator protocol", (_name, iterable, kind) => {
		const definition = lockedDefinition(
			`"use strict"; function visit() { for (const value of ${iterable}) globalThis.value = value; } globalThis.visit = visit;`,
		);
		expect(specializations(definition).some((region) => region.kind === kind)).toBe(true);
		const output = emitProgramImage(definition, { compiled: true });
		if (kind === "map-iterator-cursor") {
			expect(output).toMatch(/mal_vm_iterator_try_step_in_place\(__iter_cursor_/);
		} else {
			expect(output).toMatch(
				/mal_vm_iterator_step_protocol_cursor\(vm, __iter_cursor_\d+, &iter_rec_\d+, &iter_val_\d+, &iter_done_\d+\)/,
			);
		}
	});

	it.each([
		["keys", "locked"],
		["values", "locked"],
		["keys", "mutable"],
		["values", "mutable"],
	] as const)(
		"defers roots around the noncollecting Map %s probe with %s primordials",
		(method, primordials) => {
			const source = `function visit() { const map = new Map([[{ child: { meta: { value: 1 } } }, { child: { meta: { value: 2 } } }]]); let total = 0; for (const value of map.${method}()) total += value.child.meta.value; return total; } globalThis.visit = visit;`;
			const definition = compilePreciseProgramImage(
				analyzeSourceAndRunSemanticAnalysis(
					source,
					"map-cursor.js",
					parseScript(source, { strict: false }),
				),
				{
					facts: compilerProgramFactsFromConfig(
						resolveBuildConfig({ engine: { primordials } }),
					),
				},
			);
			const owner = definition.native.functions.find((fn) =>
				fn.specializations.some((region) => region.kind === "map-iterator-cursor"),
			)!;
			expect(owner).toBeDefined();
			const output = emitCompiledFunction(owner, owner.functionIndex, "", false)!.source;
			const probe = output.indexOf("mal_vm_iterator_try_step_in_place(");
			expect(probe).toBeGreaterThan(0);
			const start = output.lastIndexOf("\nL", probe);
			expect(output.slice(start, probe)).not.toMatch(
				/__gc_slots\[\d+\]\s*=|MAL_ROOT_MASK\(/,
			);
			const fallback = output.indexOf("mal_vm_iterator_step(vm,", probe);
			expect(fallback).toBeGreaterThan(probe);
			expect(output.slice(probe, fallback)).toMatch(/MAL_ROOT_MASK\(/);
		},
	);

	it("retains Map cursor admission when traversal bodies consume expansion slots", () => {
		const definition = compileEntrypoint(
			"bench/runtime-gap/cases/primordial-map-traversal.mjs",
			{
				buildConfig: resolveBuildConfig({
					engine: { eval: false, realms: false },
				}),
			},
		);
		expect(
			specializations(definition).some((region) => region.kind === "map-iterator-cursor"),
		).toBe(true);
	});

	it("guards constructed iterator entry pairs while retaining materialization fallback", () => {
		const source = `
			function visit() {
				let total = 0;
				for (const [key, value] of new Map([[1, 2], [3, 4]])) total += key + value;
				return total;
			}
			globalThis.visit = visit;
		`;
		const definition = lower(source);
		const regions = specializations(definition).filter(
			(region) => region.kind === "iterator-entry-pair-virtualization",
		);
		expect(regions).toHaveLength(1);
		expect(regions[0]).toMatchObject({
			representation: "virtual-iterator-entry-pair",
			composition: "overlay",
			runtimeGuard: "exact-entry-pair-cursor",
			correspondence: "entry-pair-elements",
			stateSynchronization: "authoritative-language-object",
			fallback: "materialize-entry-pair-then-iterate",
			license: {
				materialization: "on-demand",
				admission: { mode: "capture" },
				guard: { obligations: ["fallback", "materialize"] },
			},
		});
		expect(deserializeCompilerArtifact(serializeCompilerArtifact(definition))).toEqual(
			definition,
		);
		const output = emitProgramImage(definition, { compiled: true });
		expect(output).toContain("mal_vm_iterator_step_entry_pair_protocol_cursor(");
		expect(output).toContain("__iter_entry_pair_");
		expect(output).toContain("mal_vm_iterator_step(vm,");
	});

	it("virtualizes Array entries while retaining the authoritative iterator", () => {
		const definition = lower(`
			function visit() {
				const values = [2, 4, 8];
				let total = 0;
				for (const [index, value] of values.entries()) total += index + value;
				return total;
			}
			globalThis.visit = visit;
		`);
		const regions = specializations(definition).filter(
			(region) => region.kind === "iterator-entry-pair-virtualization",
		);
		expect(regions).toHaveLength(1);
		expect(regions[0]).toMatchObject({
			runtimeGuard: "exact-entry-pair-cursor",
			stateSynchronization: "authoritative-language-object",
			fallback: "materialize-entry-pair-then-iterate",
		});
		const output = emitProgramImage(definition, { compiled: true });
		expect(output).toContain("mal_vm_iterator_step_entry_pair_protocol_cursor(vm,");
		expect(output).toContain("mal_vm_iterator_step(vm,");
	});

	it("virtualizes entry pairs of a parameter iterable behind the runtime cursor guard", () => {
		const definition = lower(`
			function visit(pairs) {
				let total = 0;
				for (const [key, value] of pairs) total += key + value;
				return total;
			}
			globalThis.visit = visit;
		`);
		const regions = specializations(definition).filter(
			(region) => region.kind === "iterator-entry-pair-virtualization",
		);
		expect(regions).toHaveLength(1);
		expect(regions[0]).toMatchObject({
			runtimeGuard: "exact-entry-pair-cursor",
			fallback: "materialize-entry-pair-then-iterate",
		});
		const output = emitProgramImage(definition, { compiled: true });
		expect(output).toContain("mal_vm_iterator_step_entry_pair_protocol_cursor(vm,");
		expect(output).toContain("mal_vm_iterator_step(vm,");
	});

	it.each([
		["Map", 'new Map([["x", [1, 2]]])'],
		["Array entries", "[[1, 2]].entries()"],
		["Object entries", "Object.entries({ x: [1, 2] })"],
	])("retains generic %s pair cleanup across nested destructuring", (_name, iterable) => {
		const definition = lower(`
			for (const [key, [first, second]] of ${iterable}) {
				globalThis.result = key + first + second;
			}
		`);
		expect(
			specializations(definition).filter(
				(region) => region.kind === "iterator-entry-pair-virtualization",
			),
		).toHaveLength(0);
		expect(deserializeCompilerArtifact(serializeCompilerArtifact(definition))).toEqual(
			definition,
		);
		expect(emitProgramImage(definition, { compiled: true })).toContain(
			"mal_vm_iterator_close(vm,",
		);
	});

	it("consumes the Core-owned indexed length loop region", () => {
		const definition = lower(
			`"use strict"; function sum(values) { let total = 0; for (let index = 0; index < values.length; ++index) total += values[index]; return total; } globalThis.sum = sum;`,
		);
		const regions = specializations(definition).filter(
			(region) => region.kind === "indexed-length-loop",
		);
		expect(regions).toHaveLength(1);
		const region = regions[0];
		if (region?.kind !== "indexed-length-loop") {
			throw new Error("expected indexed length loop region");
		}
		expect(region).toMatchObject({
			representation: "live-indexed-length-loops",
			runtimeGuard: "array-or-numeric-typed-array",
		});
		expect(region.sites).toHaveLength(1);
		expect(region.sites[0]!.elements).toHaveLength(1);
		expect(region.sites[0]!.elements[0]!.arrayIndexIsUint32).toBe(true);
		expect(
			specializations(deserializeCompilerArtifact(serializeCompilerArtifact(definition))),
		).toEqual(specializations(definition));
		const output = emitProgramImage(definition, { compiled: true });
		expect(output).not.toContain(".mode == MAL_IC_MODE_ARRAY_LENGTH");
		expect(output).toMatch(
			/mal_vm_array_try_get_proven_index\(__indexed_length_\d+_array, \(u32\) r\d+, &__indexed_element_\d+\)/,
		);
		expect(output).toContain("mal_vm_admit_numeric_typed_array_length(vm,");
		expect(output).toContain("mal_typed_array_object_get(vm,");
	});

	it("virtualizes the default dense Array protocol for fixed pair destructuring", () => {
		const output = emit(
			`"use strict"; function pair(values) { const [left, right] = values; return left + right; } globalThis.pair = pair;`,
		);
		expect(output).toContain("mal_builtin_array_pair_destructure_try(vm,");
		expect(output).toContain("mal_vm_get_iterator(vm,");
		expect(output).toContain("mal_vm_iterator_close_normal(vm,");

		const effectful = emit(
			`"use strict"; function pair(values) { const [left = sideEffect(), right] = values; return left + right; } globalThis.pair = pair;`,
		);
		expect(effectful).not.toContain("mal_builtin_array_pair_destructure_try(vm,");
	});

	it("does not retain raw dense iterator cursors across generator suspension", () => {
		const image = lower(
			`"use strict"; function* values() { for (const value of [1, 2]) yield value; } globalThis.values = values;`,
		);
		expect(
			specializations(image).some((region) => region.kind.endsWith("iterator-cursor")),
		).toBe(false);
		const output = emitProgramImage(image);
		expect(output).not.toContain("mal_vm_iterator_step_dense_array_cursor(vm,");
		expect(output).not.toContain("mal_vm_iterator_step_protocol_cursor(vm,");
		expect(output).toContain("mal_vm_iterator_step_fast(vm,");
	});

	it.each([
		[
			"admits an iterator between awaits",
			`async function visit(values) {
				let sum = await 0;
				for (const value of values) sum += value;
				await 0;
				return sum;
			}`,
			"array-values-iterator-cursor",
			true,
		],
		[
			"keeps an iterator generic when close follows an awaited finalizer",
			`async function visit(values) {
				for (const value of values) try { return value; } finally { await 0; }
			}`,
			"array-values-iterator-cursor",
			false,
		],
		[
			"keeps an iterator generic when its catch awaits before continuing",
			`async function visit(values) {
				let sum = 0;
				for (const value of values) {
					try { if (value < 0) throw value; sum += value; }
					catch (error) { await 0; sum -= error; }
				}
				return sum;
			}`,
			"array-values-iterator-cursor",
			false,
		],
		[
			"admits an array iterator before a yield",
			`function* visit(keys) {
				let text = "";
				for (const key of keys) text += key;
				yield text;
			}`,
			"array-values-iterator-cursor",
			true,
		],
		[
			"keeps an iterator generic around delegated yields",
			`function* visit(values) { for (const value of values) yield* value; }`,
			"array-values-iterator-cursor",
			false,
		],
		[
			"admits entry pairs between yields",
			`function* visit(pairs) {
				let sum = 0;
				yield sum;
				for (const [key, value] of pairs) sum += key + value;
				yield sum;
			}`,
			"iterator-entry-pair-virtualization",
			true,
		],
		[
			"keeps entry pairs generic around for-await steps",
			`async function visit(pairs) {
				for (const [key, values] of pairs) for await (const value of values) observe(key, value);
			}`,
			"iterator-entry-pair-virtualization",
			false,
		],
		[
			"admits an indexed loop before an await",
			`async function visit(values) {
				let sum = 0;
				for (let i = 0; i < values.length; ++i) sum += values[i];
				await 0;
				return sum;
			}`,
			"indexed-length-loop",
			true,
		],
		[
			"keeps an indexed loop generic when its backedge follows an await",
			`async function visit(values) {
				let sum = 0;
				for (let i = 0; i < values.length; ++i) { sum += values[i]; await 0; }
				return sum;
			}`,
			"indexed-length-loop",
			false,
		],
	] as const)("%s", (_name, source, kind, selected) => {
		const image = lower(`${source}\nglobalThis.visit = visit;`);
		const definition = deserializeCompilerArtifact(serializeCompilerArtifact(image));
		const fn = definition.native.functions[namedFunctionIndex(definition, "visit")]!;
		expect(fn.specializations.some((region) => region.kind === kind)).toBe(selected);
	});

	it.each([
		[
			"admits a snapshot consumed before await",
			"const entry = values[0]; await 0; return entry;",
			true,
		],
		[
			"keeps an enumeration read generic after await",
			"await 0; return values[0];",
			false,
		],
	] as const)("%s", (_name, body, selected) => {
		const image = lower(`async function visit(object) {
			const values = Object.values(object);
			${body}
		} globalThis.visit = visit;`);
		const fn = image.native.functions[namedFunctionIndex(image, "visit")]!;
		expect(
			fn.storage!.objectEnumerationSnapshots.some((plan) => plan.kind === "values"),
		).toBe(selected);
	});

	it("materializes a snapshot entry before its fields are read after resume", () => {
		const image = lower(`async function visit(object) {
			const entries = Object.entries(object);
			const entry = entries[0];
			await 0;
			return entry[1];
		} globalThis.visit = visit;`);
		const fn = image.native.functions[namedFunctionIndex(image, "visit")]!;
		const plan = fn.storage!.objectEnumerationSnapshots.find(
			({ kind }) => kind === "entries",
		);
		expect(plan).toBeDefined();
		expect(plan?.entryProjections).toEqual([]);
	});

	it.each([
		["admits a fixed numeric loop between awaits", "", true],
		["keeps a fixed numeric loop generic around an await", "await 0;", false],
	] as const)("%s", (_name, body, selected) => {
		const image = lower(`async function visit(req) {
			let sum = await 0;
			for (let i = 0; i < req.items.length; ++i) { sum += req.items[i]; ${body} }
			await 0;
			return sum;
		} globalThis.visit = visit;`);
		const index = namedFunctionIndex(image, "visit");
		const fn = image.native.functions[index]!;
		expect(
			fn.storage!.numericLoopRegions.some(({ kind }) => kind === "fixed-numeric"),
		).toBe(selected);
		const output = emitCompiledFunction(fn, index, "", false)!.source;
		expect(output.includes("mal_vm_dense_number_storage")).toBe(selected);
	});

	it("keeps the reverse indexed loop's induction in one representation", () => {
		const image = lower(`function* visit(values) {
			yield 0;
			let sum = 0;
			for (let i = values.length; i > 0; i--) sum += values[i - 1];
			return sum;
		} globalThis.visit = visit;`);
		const fn = image.native.functions[namedFunctionIndex(image, "visit")]!;
		expect(
			fn.specializations.some(
				(region) =>
					region.kind === "indexed-length-loop" &&
					region.sites.some((site) => site.reverseInduction !== undefined),
			),
		).toBe(true);
		expect(fn.storage!.numericLoopRegions).toEqual([]);
	});

	it("retains the boxed coercion path for unproven Number or BigInt operands", () => {
		const output = emit(
			`"use strict"; function increment(value) { return value++; } globalThis.increment = increment;`,
		);
		expect(output).toContain("MAL_UNARY_TO_NUMERIC");
		expect(output).toContain("MAL_UNARY_INCREMENT");
	});

	it("keeps one-use numeric arithmetic intermediates unboxed", () => {
		const output = emit(
			`"use strict"; function sum(object) { return object.a + object.b + object.c; } globalThis.sum = sum;`,
		);
		expect(output).toContain("mal_vm_property_try_load_static_number_triple(");
		expect(output).toMatch(/f64 __property_projection_\d+_step_0/);
		expect(output).toMatch(
			/r\d+ = mal_ops_number_value\(__property_projection_\d+_step_1\)/,
		);
	});

	it("commits a two-step materialized field update without boxing the result", () => {
		const output = emit(
			`"use strict"; function advance(record) { record.vy += 0.01 * record.mass; } globalThis.advance = advance;`,
		);
		expect(output).toContain("mal_vm_property_try_load_static_number_pair(");
		expect(output).toMatch(
			/mal_vm_property_numeric_update_commit\(&__property_projection_\d+_update, __property_projection_\d+_step_1, nullptr\)/,
		);
	});

	it("keeps arithmetic results native through comparisons", () => {
		const output = emit(
			`"use strict"; function divisible(value) { return value % 7 === 0; } globalThis.divisible = divisible;`,
		);
		expect(output).toMatch(/r\d+ = mal_number_remainder/);
		expect(output).toMatch(/\(f64\) r\d+ == \(f64\) r\d+/);
		expect(output).toContain("mal_vm_binary_op(vm, MAL_BIN_REM");
		expect(output).not.toContain("mal_ops_number_as_f64(mal_value_from_i32");
	});

	it("preserves int32 tags for guarded boxed numeric addition", () => {
		const output = emit(
			`"use strict"; function read(...values) { return values[0] + values[1] + values[2] + values[3]; } function sum(limit) { let total = 0; for (let index = 0; index < limit; index++) total += read(index & 31, 3, 5, 7); return total; } globalThis.sum = sum;`,
		);
		expect(output).toMatch(/mal_ops_is_number\(r\d+\).*mal_ops_is_number\(r\d+\)/);
		expect(output).toMatch(/mal_ops_add_numbers\(r\d+, r\d+\)/);
		expect(output).toContain("mal_vm_binary_op(vm, MAL_BIN_ADD");
	});

	it("stores fused arithmetic in its unboxed destination representation", () => {
		const image = lower(
			`"use strict"; function sum(count) { let total = 0; for (let index = 0; index < count; index++) total += (index & 31) - 16; return total; } globalThis.sum = sum;`,
		);
		const index = namedFunctionIndex(image, "sum");
		const output = boxedNativeFunction(emitProgramImage(image), index);
		const subtract = image.native.functions[index]!.body.instructions.find(
			(instruction) => instruction.opcode === "BINARY" && instruction.operator === "-",
		);
		if (subtract?.opcode !== "BINARY") throw new Error("missing subtraction");
		expect(output).toContain(`i32 r${subtract.dst};`);
		expect(output).toMatch(new RegExp(`r${subtract.dst} = [^;]+ - [^;]+;`));
		expect(output).not.toContain("mal_vm_binary_op(vm, MAL_BIN_SUB");
		expect(output).not.toMatch(/r\d+ = mal_ops_number_value\([^;]* - [^;]*\);/);
	});

	it("keeps unbounded literal concatenation on the generic operator", () => {
		const output = emit(
			`"use strict"; function key(value) { return "p" + value; } globalThis.key = key;`,
		);
		expect(output).toContain("mal_vm_binary_op(vm, MAL_BIN_ADD");
	});

	it("keeps proven numeric loop updates unboxed", () => {
		const output = emit(
			`"use strict"; function count(limit) { let value = 0; while (value < limit) value++; return value; } globalThis.count = count;`,
		);
		expect(output).not.toContain("MAL_UNARY_TO_NUMERIC");
		expect(output).not.toContain("MAL_UNARY_INCREMENT");
		expect(output).toMatch(/(?:#define r\d+ \([^\n]+ \+ 1\.0\)|r\d+ = [^;]+ \+ 1\.0;)/);
	});

	it("takes a dense own-element fast path for the in operator", () => {
		const output = emit(
			`"use strict"; function has(array, index) { return index in array; } globalThis.has = has;`,
		);
		expect(output).toMatch(
			/\bi32 (\w+) = [^;]*mal_vm_array_try_has\([^;]+;\s*if \(\1 >= 0\) \{[^{}]*\} else \{[^{}]*mal_vm_in_operator\(vm,/,
		);
	});

	it("keeps proven numeric locals unboxed across exception edges", () => {
		const output = emit(
			`"use strict"; function classify(value) { let errors = 0; try { value.x; } catch { errors = errors + 1; } return errors + 1; } globalThis.classify = classify;`,
		);
		expect(output).toMatch(boxedNativeDefinition(1, "static"));
		expect(output).not.toContain("mal_vm_op_throw_if_tdz");
		expect(output).not.toContain("mal_vm_binary_op(vm, MAL_BIN_ADD");
		expect(output).toMatch(
			/(?:#define r\d+ \([^\n]+ \+ [^\n]+\)|r\d+ = [^;]+ \+ [^;]+;)/,
		);
	});

	it("does not synthesize watched epochs for ordinary resumable property loads", () => {
		const image = lower(
			`"use strict"; async function read(object) { for (let i = 0; i < 2; i++) { await 0; object.value; } } globalThis.read = read;`,
		);
		const output = boxedNativeFunction(
			emitProgramImage(image),
			namedFunctionIndex(image, "read"),
		);
		expect(output).toContain(
			"switch (resume_state->activation.frame.instruction_pointer)",
		);
		expect(output).toContain("mal_vm_op_load_property_ic_static_miss(");
		expect(output).not.toContain("MAL_SEMANTIC_DEPENDENCY_WATCHED_METHODS");
	});

	it("checks completion only inside speculative numeric slow paths", () => {
		const image = lower(
			`"use strict"; function calculate(value) { return value + 1; } globalThis.calculate = calculate;`,
		);
		const output = boxedNativeFunction(
			emitProgramImage(image),
			namedFunctionIndex(image, "calculate"),
		);
		const guard = /if \(mal_ops_is_number\([^\n]+\) \{([^{}]*)\} else \{([^{}]*)\}/.exec(
			output,
		);
		expect(guard?.[1]).toContain("mal_ops_number_as_f64(");
		expect(guard?.[2]).toMatch(/mal_vm_binary_op\(vm, MAL_BIN_ADD[\s\S]*MAL_THREW\(\)/);
		expect(output.match(/MAL_THREW\(\)/g)).toHaveLength(1);
	});

	it("returns completions directly and leaves the construct result rule to constructions' callers", () => {
		const output = withoutNativeFastEntries(
			emit(
				`"use strict"; const explicit = (value) => value + 1; function Constructible(value) { this.value = value; if (value > 1) return value + 1; } globalThis.keep = [explicit, Constructible];`,
			),
		);
		for (const index of [1, 2])
			expect(boxedNativeFunction(output, index)).toMatch(/return r\d+;/);
		expect(boxedNativeFunction(output, 2)).toContain("return MAL_VALUE_UNDEFINED;");
	});

	it("guards direct unary and binary Math calls by exact callbacks", () => {
		const source = `"use strict"; function calculate(a, b) { return Math.round(a) + Math.max(a, b); } function constants() { const a = 1.25; const b = -0; return Math.floor(a) + Math.max(a, b); } globalThis.keep = [calculate, constants];`;
		const definition = lower(source);
		const guardedMathCalls = definition.runtime.functions.flatMap(({ instructions }) =>
			instructions.flatMap((instruction) =>
				instruction.opcode === "CALL" && instruction.guardedMathCall !== undefined
					? [instruction.guardedMathCall]
					: [],
			),
		);
		expect(guardedMathCalls).toEqual(
			expect.arrayContaining([
				{ kind: "unary", operation: "Math.round" },
				{ kind: "unary", operation: "Math.floor" },
				{ kind: "binary", operation: "Math.max" },
			]),
		);
		expect(deserializeCompilerArtifact(serializeCompilerArtifact(definition))).toEqual(
			definition,
		);
		const output = emitProgramImage(definition, { compiled: true });
		expect(output).toContain("mal_builtin_math_unary_callee_matches");
		expect(output).toContain("mal_builtin_math_binary_callee_matches");
		expect(output).not.toMatch(/MAL_ROOT_MASK\([^)]+\);\n\s+if \(mal_builtin_math_/);
		expect(output).toMatch(
			/if \(mal_builtin_math_unary_callee_matches[^\n]+\) \{[\s\S]*?\} else \{\n(?:\s+__gc_slots\[\d+\] = (?:r\d+|MAL_VALUE_UNDEFINED);\n)*\s+(MAL_ROOT_MASK\(0x[\da-f]+\));\n\s+[^\n]*mal_vm_call_cached\([\s\S]*?\n\s+\}\n\s+if \(mal_vm_gc_poll_requested\(vm\)\) \{ (?:__gc_slots\[\d+\] = (?:r\d+|MAL_VALUE_UNDEFINED); )*\1; mal_gc_safepoint\(vm\); if \(mal_gc_poll_termination\(vm\)\) (?:\{ (?:__private_r\d+ = __gc_slots\[\d+\]; )+)?goto __throw_exit; (?:\} )?\}/,
		);
		expect(output).toMatch(
			/if \(mal_builtin_math_binary_callee_matches[^\n]+\) \{[\s\S]*?\} else \{\n(?:\s+__gc_slots\[\d+\] = (?:r\d+|MAL_VALUE_UNDEFINED);\n)*\s+(MAL_ROOT_MASK\(0x[\da-f]+\));\n\s+[^\n]*mal_vm_call_cached\([\s\S]*?\n\s+\}\n\s+if \(mal_vm_gc_poll_requested\(vm\)\) \{ (?:__gc_slots\[\d+\] = (?:r\d+|MAL_VALUE_UNDEFINED); )*\1; mal_gc_safepoint\(vm\); if \(mal_gc_poll_termination\(vm\)\) (?:\{ (?:__private_r\d+ = __gc_slots\[\d+\]; )+)?goto __throw_exit; (?:\} )?\}/,
		);
	});

	it("guards locked numeric Math calls and publishes fallback and polling roots", () => {
		const exactMathFunction: BytecodeFunction = {
			...fn,
			capturedCount: 0,
			registerCount: 4,
			instructions: [
				{ opcode: "CREATE_UNDEFINED", dst: 0 },
				{ opcode: "CREATE_UNDEFINED", dst: 1 },
				{ opcode: "CREATE_F64", dst: 2, value: 1.25 },
				{
					opcode: "CALL",
					dst: 0,
					callee: 1,
					thisValue: -1,
					argumentCount: 0,
					arguments: [],
				},
				{
					opcode: "CALL",
					dst: 3,
					callee: 0,
					thisValue: 1,
					argumentCount: 1,
					arguments: [2],
					guardedMathCall: { kind: "unary", operation: "Math.floor" },
				},
				{
					opcode: "CALL",
					dst: 0,
					callee: 1,
					thisValue: -1,
					argumentCount: 0,
					arguments: [],
				},
				{ opcode: "RETURN", value: 3 },
			],
		};
		const image = withNativeFunctionPlan(
			testProgramImage({
				...definition.runtime,
				functions: [exactMathFunction],
			}),
			0,
			(plan) => ({
				...plan,
				registerRepresentations: ["boxed", "boxed", "number", "number"],
				gc: {
					safepoints: [
						{
							kind: "operation",
							instructionIp: 3,
							rootRegisters: [1],
							incomingRootRegisters: [1],
							outgoingRootRegisters: [1],
						},
						{
							kind: "operation",
							instructionIp: 4,
							rootRegisters: [0],
							incomingRootRegisters: [0],
							outgoingRootRegisters: [0],
						},
						{
							kind: "operation",
							instructionIp: 5,
							rootRegisters: [1],
							incomingRootRegisters: [1],
							outgoingRootRegisters: [1],
						},
					],
				},
				instructions: plan.instructions.with(4, {
					kind: "call",
					guardedBuiltinCall: {
						operation: "Math.floor",
						guard: {
							dependencies: [{ kind: "world", fact: "primordials.locked" }],
							obligations: ["fallback"],
						},
					},
				}),
			}),
		);
		expect(image.native.functions[0]!.storage!.mathCalls).toEqual([
			{ instructionIp: 4, operation: "Math.floor", arity: 1 },
		]);
		const output = emitProgramImage(image, { compiled: true });

		expect(output).toContain(
			"mal_builtin_math_unary_callee_matches(MAL_MATH_UNARY_FLOOR, r0)",
		);
		expect(output).toMatch(/r3 = mal_ops_number_as_f64\(call_result_4.value\);/);
		expect(output).toMatch(
			/\} else \{\n\s+MAL_ROOT_MASK\(0x2\);[\s\S]*?mal_vm_call_cached[\s\S]*?if \(mal_vm_gc_poll_requested\(vm\)\) \{ MAL_ROOT_MASK\(0x2\);/,
		);
	});

	it("carries guarded builtin calls into portable bytecode", () => {
		const definition = lower(`
			function update(key, value) {
				const map = new Map();
				const set = new Set();
				const values = [];
				const previous = map.get(key);
				map.set(key, value);
				set.add(key);
				values.push(value);
				values.push(1, 2, 3, 4, value);
				return [previous, map, set, values];
			}
			globalThis.update = update;
		`);
		const guardedBuiltinCalls = definition.runtime.functions.flatMap(({ instructions }) =>
			instructions.flatMap((instruction) =>
				instruction.opcode === "CALL" && instruction.guardedBuiltinCall !== undefined
					? [instruction.guardedBuiltinCall.operation]
					: [],
			),
		);
		expect(guardedBuiltinCalls).toEqual(
			expect.arrayContaining([
				"Map.prototype.get",
				"Map.prototype.set",
				"Set.prototype.add",
				"Array.prototype.push",
			]),
		);
		expect(
			guardedBuiltinCalls.filter((operation) => operation === "Array.prototype.push"),
		).toHaveLength(1);
		expect(deserializeCompilerArtifact(serializeCompilerArtifact(definition))).toEqual(
			definition,
		);
	});

	it.each(["isNaN", "isFinite", "isInteger", "isSafeInteger"])(
		"retains fallback for guarded Number.%s with numeric, arbitrary and omitted arguments",
		(method) => {
			const definition = lower(`
				function predicate(value, effect) { return [Number.${method}(value, effect()), Number.${method}(+value), Number.${method}()]; }
				globalThis.predicate = predicate;
			`);
			const calls = definition.runtime.functions.flatMap(({ instructions }) =>
				instructions.filter(
					(instruction) =>
						instruction.opcode === "CALL" &&
						instruction.guardedBuiltinCall?.operation === `Number.${method}`,
				),
			);
			expect(calls).toHaveLength(3);
			for (const argumentCount of [0, 1, 2]) {
				expect(calls).toContainEqual(expect.objectContaining({ argumentCount }));
			}
			expect(deserializeCompilerArtifact(serializeCompilerArtifact(definition))).toEqual(
				definition,
			);
			const output = emitProgramImage(definition);
			expect(output).toContain("mal_vm_op_load_property_ic");
			expect(output).toContain("mal_builtin_number_value_is_");
			expect(output).toContain("mal_builtin_number_predicate_callee_matches");
			expect(output).toContain("mal_vm_call_cached");
		},
	);

	it.each(["toFixed", "toExponential", "toPrecision"])(
		"preserves lookup and fallback around guarded numeric %s formatting",
		(method) => {
			const definition = lower(`
				function format(value, digits, effect) { return value.${method}(digits, effect()); }
				globalThis.format = format;
			`);
			const calls = definition.runtime.functions.flatMap(({ instructions }) =>
				instructions.filter(
					(instruction) =>
						instruction.opcode === "CALL" &&
						instruction.guardedBuiltinCall?.operation === `Number.prototype.${method}`,
				),
			);
			expect(calls).toHaveLength(1);
			expect(calls[0]).toMatchObject({ argumentCount: 2 });
			expect(deserializeCompilerArtifact(serializeCompilerArtifact(definition))).toEqual(
				definition,
			);
			const output = emitProgramImage(definition);
			expect(output).toContain("mal_vm_op_load_property_ic");
			expect(output).toContain("mal_builtin_number_format_try_direct");
			expect(output).toContain("mal_vm_call_cached");
			const prepared = emit(`
				function format(value) { return value.${method}(2); }
				globalThis.format = format;
			`);
			expect(prepared).toContain("mal_vm_op_load_property_ic");
			expect(prepared).toContain("mal_builtin_number_format_callee_matches");
			expect(prepared).toContain("mal_vm_call_cached");
		},
	);

	it("erases locked Math property Gets only for no-fallback numeric calls", () => {
		const source = `"use strict"; function calculate() { return Math.floor(1.25); } globalThis.keep = calculate;`;
		const mutableOutput = emit(source);
		expect(mutableOutput).toContain("mal_vm_op_load_property_ic");
		expect(mutableOutput).toContain("mal_vm_op_load_global_property");
		expect(mutableOutput).not.toMatch(/r\d+ = vm->intrinsics\[MAL_INTRINSIC_MATH\];/);

		const locked = lockedDefinition(source);
		const lockedOutput = boxedNativeFunction(
			emitProgramImage(locked),
			namedFunctionIndex(locked, "calculate"),
		);
		expect(lockedOutput).not.toContain("mal_vm_op_load_property_ic");
		expect(lockedOutput).not.toMatch(/r\d+ = vm->intrinsics\[MAL_INTRINSIC_MATH\];/);
	});

	it("publishes positions at observable seams and guards residual TDZ helpers", () => {
		const output = emit(
			`"use strict"; globalThis.read = function read() { return value; }; let value = 1;`,
		);
		expect(output).toContain("MAL_FRAME_POS(");
		expect(output).toContain("if (mal_value_is_empty(");
		expect(output).toContain("mal_vm_op_throw_if_tdz");
	});

	it("routes exact class calls through the ordinary-call runtime check", () => {
		const output = emitLocked(`
			"use strict";
			class Example {
				constructor() { return { value: 1 }; }
			}
			globalThis.result = Example();
		`);
		const entry = boxedNativeFunction(output, 0);
		expect(entry).toContain("mal_vm_call_direct(vm,");
		expect(entry).not.toMatch(/MalValue __direct_value_\d+ = mal_compiled_1\(vm,/);
	});

	it("uses the canonical boxed ABI when exact calls enumerate arguments", () => {
		const output = emit(`
			"use strict";
			const values = [3, 5];
			const large = function large(index) {
				let total = 0;
				for (let i = 0; i < 24; i++) total += values[index];
				return total + index + Object.keys(arguments).length;
			};
			globalThis.result = large(1);
		`);
		expect(output).toMatch(/MalValue __direct_value_\d+ = mal_compiled_1\(vm,/);
	});

	it("enters a Function.prototype.call target's direct entry once the loaded call checks out", () => {
		// Reading its own binding keeps the target out of cross-call inlining, so the
		// call still has to enter it.
		const output = emitLocked(`
			const target = function target(value) {
				"use strict";
				if (value === target) return 0;
				return this === null ? value : 0;
			};
			globalThis.result = target.call(null, 1);
		`);
		expect(output).toContain("vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE_CALL]");
		expect(output).toMatch(/mal_direct_1_0\(vm, /);
	});

	it("flattens literal Reflect argument lists for script calls and construction", () => {
		const output = emitLocked(`
			function Example(value) { this.value = value; }
			function readValue() { return this.value; }
			const instance = Reflect.construct(Example, [1]);
			globalThis.result = Reflect.apply(readValue, instance, []);
		`);
		expect(output).not.toContain("mal_known_native_mal_reflect_construct");
		expect(output).not.toContain("mal_known_native_mal_reflect_apply");
		expect(output).not.toContain("mal_vm_op_create_array");
		expect(output).toContain("mal_vm_construct_value(vm,");
	});

	it("retains Reflect.construct when an explicit newTarget differs", () => {
		const output = emitLocked(`
			function Target(value) { this.value = value; }
			function NewTarget() {}
			globalThis.result = Reflect.construct(Target, [1], NewTarget);
		`);
		expect(output).toContain("mal_known_native_mal_reflect_construct");
	});

	it("emits generic target dispatch for an intrinsic method alias call", () => {
		const output = emit(`
			const slice = Array.prototype.slice;
			globalThis.result = slice.call([1, 2], 1);
		`);
		expect(output).toMatch(/mal_vm_call_function_call_direct\(vm, -1,/);
	});

	it("emits guarded direct construction for exact ordinary script constructors", () => {
		const output = emit(`
			const Exact = function Exact(value) { this.value = value; };
			globalThis.result = new Exact(1);
		`);
		expect(output).toContain("mal_vm_construct_direct(vm, 1,");
	});

	it("emits guarded dense Array push dispatch from call metadata", () => {
		const output = emit(`
			const values = [];
			globalThis.length = values.push(1, 2, 3);
		`);
		expect(output).toContain("mal_builtin_array_push_direct(vm, ");
		expect(output).toContain(", 3, nullptr);");
	});

	it("emits guarded Array at dispatch from call metadata", () => {
		const output = emit(`
			function last(values) { return values.at(-1); }
			globalThis.result = last([1, 2, 3]);
		`);
		expect(output).toContain("mal_builtin_array_at_try(");
	});

	it("consumes the Core-owned String charCodeAt operation chain", () => {
		const code = `
			function codeUnit(value, index) {
				return value.charCodeAt(index);
			}
			globalThis.codeUnit = codeUnit;
		`;
		const definition = lower(code);
		const regions = specializations(definition).filter(
			(region) => region.kind === "string-method-chain",
		);
		expect(regions).toHaveLength(1);
		expect(regions[0]).toMatchObject({
			operation: "String.prototype.charCodeAt",
			representation: "captured-string-method",
			runtimeGuard: "primitive-string-receiver",
			evaluationOrder: "capture-property-before-arguments",
			license: { admission: { mode: "capture" } },
		});
		expect(deserializeCompilerArtifact(serializeCompilerArtifact(definition))).toEqual(
			definition,
		);
		const output = emitProgramImage(definition, { compiled: true });
		expect(output).toContain("mal_vm_local_watched_primitive_value_try_load_static");
		expect(output).toContain("mal_vm_property_try_load_static(vm,");
		expect(output).toContain("mal_builtin_string_char_code_at_direct(vm, ");
		expect(output).toContain(", 1);");

		const semantic = analyzeSourceAndRunSemanticAnalysis(
			code,
			"locked-string-char-code-at.js",
			parseScript(code, { strict: false }),
		);
		const lockedOutput = emitProgramImage(
			compileSemanticProgramToProgramImage(semantic, {
				facts: compilerProgramFactsFromConfig(resolveBuildConfig({})),
			}),
			{ compiled: true },
		);
		expect(lockedOutput).not.toContain(
			"mal_vm_local_watched_primitive_value_try_load_static",
		);
		expect(lockedOutput).toContain("mal_builtin_string_char_code_at_known(vm,");
		expect(lockedOutput).toContain("mal_vm_property_try_load_static(vm,");
		expect(lockedOutput).not.toContain("mal_builtin_string_char_code_at_direct(vm, ");
	});

	it("consumes the Core-certified bounded String relation in the backend", () => {
		const output = emit(`
			function checksum(value) {
				let result = 0;
				for (let index = 0; index < value.length; index++) {
					result += value.charCodeAt(index);
				}
				return result;
			}
			globalThis.checksum = checksum;
		`);
		expect(output).toContain("mal_builtin_string_char_code_at_cached_in_bounds(");
		expect(output).not.toContain("mal_builtin_string_char_code_at_direct_in_bounds(");
		expect(output).toContain(
			"mal_value_from_i32((i32) mal_string_length(mal_value_to_string(",
		);
	});

	it("does not transfer a String length bound across receivers", () => {
		const output = emit(`
			function checksum(bound, value) {
				let result = 0;
				for (let index = 0; index < bound.length; index++) {
					result += value.charCodeAt(index);
				}
				return result;
			}
			globalThis.checksum = checksum;
		`);
		expect(output).not.toContain("mal_builtin_string_char_code_at_direct_in_bounds(");
		expect(output).not.toContain("mal_builtin_string_char_code_at_cached_in_bounds(");
		expect(output).toContain("mal_builtin_string_char_code_at_direct(vm,");
	});

	it("projects closed String split results and fuses slice into Number", () => {
		const code = `
			function parse(value) {
				const fields = value.split(";");
				return Number(fields[1].slice(2)) + fields[0].length + fields.length;
			}
			globalThis.parse = parse;
		`;
		const output = emit(code);
		expect(output).toContain("mal_builtin_string_split_projection(vm,");
		expect(output).toContain("mal_builtin_string_range_span_init(");

		const lockedOutput = emitLocked(code);
		expect(lockedOutput).toContain("mal_builtin_string_split_projection_locked(vm,");
		expect(lockedOutput).toContain("mal_builtin_string_range_span_init(");
		expect(lockedOutput).not.toContain("mal_builtin_string_split_projection(vm,");
		// The adjacent property Get is absent from the hot attempt and reconstructed
		// inside the local-guard fallback before the ordinary call.
		expect(lockedOutput).toMatch(
			/mal_builtin_string_split_projection_locked\([^\n]+\);[\s\S]*?else \{\n\s+r\d+ = mal_vm_op_load_property_ic\(/,
		);
	});

	it("carries Core-selected split projection licenses through lowering", () => {
		const semantic = analyzeSourceAndRunSemanticAnalysis(
			`globalThis.project = function project(value) {
				const fields = value.split(";");
				return fields[1] + fields[0] + fields.length;
			};`,
			"split-projection-lowering.js",
			parseScript(
				`globalThis.project = function project(value) {
					const fields = value.split(";");
					return fields[1] + fields[0] + fields.length;
				};`,
				{ strict: false },
			),
		);
		const lowered = compileSemanticProgramToProgramImage(semantic);
		const projections = specializations(lowered).filter(
			(region) => region.kind === "string-split-projection",
		);
		expect(projections).toHaveLength(1);
		expect(projections[0]).toMatchObject({
			kind: "string-split-projection",
			representation: "projected-elements",
			splitIdentity: "runtime-guarded",
			license: {
				genericTwin: "retained",
				materialization: "whole-region",
				guard: {
					dependencies: [{ kind: "epoch", family: "watched-methods" }],
					obligations: ["fallback", "materialize"],
				},
			},
		});
		const lockedDefinition = compileSemanticProgramToProgramImage(semantic, {
			facts: compilerProgramFactsFromConfig(resolveBuildConfig({})),
		});
		const lockedProjections = specializations(lockedDefinition).filter(
			(region) => region.kind === "string-split-projection",
		);
		expect(lockedProjections).toHaveLength(1);
		expect(lockedProjections[0]).toMatchObject({
			splitIdentity: "authority-invariant",
			propertyPlacement: "call-fallback",
		});

		const cached = deserializeCompilerArtifact(
			serializeCompilerArtifact(lowered, { debugInfo: false }),
		);
		expect(
			specializations(cached).filter(
				(region) => region.kind === "string-split-projection",
			),
		).toEqual(projections);
		expect(emitProgramImage(cached, { compiled: true })).toContain(
			"mal_builtin_string_split_projection(vm,",
		);

		const functionIndex = lowered.native.functions.findIndex((fn) =>
			fn.specializations.some((region) => region.kind === "string-split-projection"),
		);
		const owner = lowered.native.functions[functionIndex]!;
		const regionIndex = owner.specializations.findIndex(
			(region) => region.kind === "string-split-projection",
		);
		const region = owner.specializations[regionIndex]!;
		if (region.kind !== "string-split-projection") {
			throw new Error("missing split projection region");
		}
		const malformed = withSpecializations(
			lowered,
			functionIndex,
			owner.specializations.with(regionIndex, {
				...region,
				loads: region.loads.with(0, { ...region.loads[0]!, dst: -1 }),
			}),
		);
		expect(() => serializeCompilerArtifact(malformed)).toThrow(
			/invalid String\.split projection region metadata/,
		);
		const invalidIdentity = withSpecializations(
			lowered,
			functionIndex,
			owner.specializations.with(regionIndex, {
				...region,
				splitIdentity: "authority-invariant",
			}),
		);
		expect(() => serializeCompilerArtifact(invalidIdentity)).toThrow(
			/invalid String\.split projection region metadata/,
		);
		const invalidForEmission = withSpecializations(
			lowered,
			functionIndex,
			owner.specializations.with(regionIndex, { ...region, loads: [] }),
		);
		expect(() => emitProgramImage(invalidForEmission, { compiled: true })).toThrow(
			/Invalid Core string-split projection/,
		);
	});

	it.each(["mutable", "locked"] as const)(
		"retains RegExp.exec calls without observed captures under %s primordials",
		(primordials) => {
			const source = `
				globalThis.discard = function(regexp, value) { regexp.exec(value); };
				globalThis.literal = function(value) { /(a)/.exec(value); };
				globalThis.matched = function(regexp, value) { return regexp.exec(value) !== null; };
				globalThis.escape = function(regexp, value) { return regexp.exec(value); };
			`;
			const semantic = analyzeSourceAndRunSemanticAnalysis(
				source,
				"regexp-discarded-result.js",
				parseScript(source, { strict: false }),
			);
			const lowered = compileSemanticProgramToProgramImage(semantic, {
				facts: compilerProgramFactsFromConfig(
					resolveBuildConfig({ engine: { primordials } }),
				),
			});
			const projections = specializations(lowered).filter(
				(region) => region.kind === "regexp-exec-projection",
			);
			expect(projections).toHaveLength(3);
			for (const projection of projections) {
				expect(projection.loads).toEqual([]);
				expect(projection.anchors).toEqual([projection.callIp]);
			}
			const cached = deserializeCompilerArtifact(serializeCompilerArtifact(lowered));
			expect(
				specializations(cached).filter(
					(region) => region.kind === "regexp-exec-projection",
				),
			).toEqual(projections);
			// Under locked primordials the literal's own exec borrows the template matcher
			// instead of the projection; mutable builds keep the projection for it.
			const literalSites = primordials === "locked" ? 1 : 0;
			const projected = [...cached.native.functions.entries()]
				.filter(([, fn]) =>
					fn.specializations.some((region) => region.kind === "regexp-exec-projection"),
				)
				.map(([index, fn]) => emitCompiledFunction(fn, index, "", false)?.source ?? "");
			expect(
				projected.filter((source) =>
					source.includes("mal_regexp_exec_result_projection(vm,"),
				),
			).toHaveLength(3 - literalSites);
			expect(
				projected.filter((source) => source.includes("mal_regexp_literal_exec(vm,")),
			).toHaveLength(literalSites);
			const emitted = emitProgramImage(cached, { compiled: true });
			expect(emitted).toContain("mal_regexp_exec_result_projection(vm,");
			expect(emitted).not.toMatch(/__regexp_exec_\d+_(?:starts|ends)\[0\]/);
		},
	);

	it("carries Core-selected RegExp.exec projections through lowering and wire", () => {
		const source = `globalThis.parse = function parse(regexp, value) {
			const match = regexp.exec(value);
			if (match === null) return -1;
			return Number(match[1]);
		};`;
		const semantic = analyzeSourceAndRunSemanticAnalysis(
			source,
			"regexp-exec-projection-lowering.js",
			parseScript(source, { strict: false }),
		);
		const lowered = compileSemanticProgramToProgramImage(semantic, {
			facts: compilerProgramFactsFromConfig(resolveBuildConfig({})),
		});
		const projections = specializations(lowered).filter(
			(region) => region.kind === "regexp-exec-projection",
		);
		expect(projections).toHaveLength(1);
		expect(projections[0]).toMatchObject({
			kind: "regexp-exec-projection",
			representation: "regexp-capture-spans",
			lastIndexEffect: "retained-call-twin",
			license: {
				genericTwin: "retained",
				materialization: "whole-region",
				guard: {
					dependencies: [{ kind: "world", fact: "primordials.locked" }],
					obligations: ["fallback", "materialize"],
				},
			},
		});
		expect(projections[0]!.nullChecks).toHaveLength(1);
		expect(projections[0]!.loads[0]?.consumer?.kind).toBe("number");

		const cached = deserializeCompilerArtifact(
			serializeCompilerArtifact(lowered, { debugInfo: false }),
		);
		expect(
			specializations(cached).filter(
				(region) => region.kind === "regexp-exec-projection",
			),
		).toEqual(projections);
		const emitted = emitProgramImage(cached, { compiled: true });
		expect(emitted).toContain("mal_regexp_exec_capture_projection(vm,");
		expect(emitted).toContain("mal_ops_string_range_to_number(");

		const functionIndex = lowered.native.functions.findIndex((fn) =>
			fn.specializations.some((region) => region.kind === "regexp-exec-projection"),
		);
		const owner = lowered.native.functions[functionIndex]!;
		const regionIndex = owner.specializations.findIndex(
			(region) => region.kind === "regexp-exec-projection",
		);
		const region = owner.specializations[regionIndex]!;
		if (region.kind !== "regexp-exec-projection") {
			throw new Error("missing RegExp.exec projection region");
		}
		const malformed = withSpecializations(
			lowered,
			functionIndex,
			owner.specializations.with(regionIndex, {
				...region,
				lastIndexEffect: "broken" as never,
			}),
		);
		expect(() => serializeCompilerArtifact(malformed)).toThrow(
			/invalid RegExp\.exec projection region/,
		);
		const invalidForEmission = withSpecializations(
			lowered,
			functionIndex,
			owner.specializations.with(regionIndex, { ...region, loads: [] }),
		);
		expect(() => emitProgramImage(invalidForEmission, { compiled: true })).toThrow(
			/Invalid Core RegExp\.exec projection/,
		);
	});

	it("preserves Core's projected String method-identity decision through wire", () => {
		const source = `globalThis.parse = function parse(regexp, value) {
			const match = regexp.exec(value);
			if (match === null) return -1;
			return match[1].charCodeAt(0) + match[2].toUpperCase().toLowerCase().length;
		};`;
		const semantic = analyzeSourceAndRunSemanticAnalysis(
			source,
			"regexp-projected-string-method-identity.js",
			parseScript(source, { strict: false }),
		);
		const projectedIdentities = (lowered: ProgramImage) => {
			const region = lowered.native.functions
				.flatMap((fn) => fn.specializations)
				.find((candidate) => candidate.kind === "regexp-exec-projection");
			if (region?.kind !== "regexp-exec-projection") {
				throw new Error("missing RegExp.exec projection region");
			}
			return {
				region,
				identities: region.loads.flatMap(({ consumer }) =>
					consumer?.kind === "charCodeAtZero" || consumer?.kind === "asciiCaseLength"
						? [consumer.methodIdentity]
						: [],
				),
			};
		};

		const mutable = compileSemanticProgramToProgramImage(semantic);
		const mutableProjection = projectedIdentities(mutable);
		expect(mutableProjection.identities).toEqual(["runtime-guarded", "runtime-guarded"]);

		const locked = compileSemanticProgramToProgramImage(semantic, {
			facts: compilerProgramFactsFromConfig(resolveBuildConfig({})),
		});
		const lockedProjection = projectedIdentities(locked);
		expect(lockedProjection.identities).toEqual([
			"authority-invariant",
			"authority-invariant",
		]);
		expect(
			projectedIdentities(
				deserializeCompilerArtifact(
					serializeCompilerArtifact(locked, { debugInfo: false }),
				),
			).identities,
		).toEqual(lockedProjection.identities);

		const firstLoad = lockedProjection.region.loads[0]!;
		if (firstLoad.consumer?.kind !== "charCodeAtZero") {
			throw new Error("missing charCodeAtZero consumer");
		}
		const charConsumer = firstLoad.consumer;
		const malformed: ProgramImage = {
			...locked,
			native: {
				...locked.native,
				functions: locked.native.functions.map((fn) => ({
					...fn,
					specializations: fn.specializations.map((region) =>
						region === lockedProjection.region
							? {
									...region,
									loads: region.loads.with(0, {
										...firstLoad,
										consumer: {
											...charConsumer,
											methodIdentity: "runtime-guarded",
										},
									}),
								}
							: region,
					),
				})),
			},
		};
		expect(() => serializeCompilerArtifact(malformed)).toThrow(
			/invalid RegExp\.exec projection region/,
		);

		const ownerIndex = locked.native.functions.findIndex((fn) =>
			fn.specializations.includes(lockedProjection.region),
		);
		const owner = locked.native.functions[ownerIndex]!.body;
		const charCall = owner.instructions[charConsumer.callIp];
		if (charCall?.opcode !== "CALL") throw new Error("missing projected char call");
		const invalidZero: ProgramImage = {
			...locked,
			native: {
				...locked.native,
				functions: locked.native.functions.with(ownerIndex, {
					...locked.native.functions[ownerIndex]!,
					body: {
						...owner,
						instructions: owner.instructions.with(charConsumer.callIp, {
							...charCall,
							arguments: [encodeVmValueOperand(0, { kind: "number", value: 1 })],
						}),
					},
				}),
			},
		};
		expect(() => serializeCompilerArtifact(invalidZero)).toThrow(
			/invalid RegExp\.exec projection region/,
		);

		const asciiLoad = lockedProjection.region.loads.find(
			({ consumer }) => consumer?.kind === "asciiCaseLength",
		);
		if (asciiLoad?.consumer?.kind !== "asciiCaseLength") {
			throw new Error("missing projected ASCII case consumer");
		}
		const asciiConsumer = asciiLoad.consumer;
		const lowerProperty = owner.instructions[asciiConsumer.lowerPropertyIp];
		const upperProperty = owner.instructions[asciiConsumer.upperPropertyIp];
		if (
			lowerProperty?.opcode !== "LOAD_PROPERTY_STATIC" ||
			upperProperty?.opcode !== "LOAD_PROPERTY_STATIC"
		) {
			throw new Error("missing projected case properties");
		}
		const invalidCaseChain: ProgramImage = {
			...locked,
			runtime: {
				...locked.runtime,
				functions: locked.runtime.functions.with(ownerIndex, {
					...locked.runtime.functions[ownerIndex]!,
					instructions: locked.runtime.functions[ownerIndex]!.instructions.map(
						(instruction) =>
							instruction.opcode === "LOAD_PROPERTY_STATIC" &&
							instruction.icIndex === lowerProperty.icIndex
								? { ...instruction, stringIndex: upperProperty.stringIndex }
								: instruction,
					),
				}),
			},
			native: {
				...locked.native,
				functions: locked.native.functions.with(ownerIndex, {
					...locked.native.functions[ownerIndex]!,
					body: {
						...owner,
						instructions: owner.instructions.with(asciiConsumer.lowerPropertyIp, {
							...lowerProperty,
							stringIndex: upperProperty.stringIndex,
						}),
					},
				}),
			},
		};
		expect(() => serializeCompilerArtifact(invalidCaseChain)).toThrow(
			/invalid RegExp\.exec projection region/,
		);
	});

	it("carries Core-selected String.slice Number regions through lowering and wire", () => {
		const source = `globalThis.parse = function parse(value) {
			try {
				return Number(value.slice(1));
			} catch {
				return -1;
			}
		};`;
		const semantic = analyzeSourceAndRunSemanticAnalysis(
			source,
			"string-span-lowering.js",
			parseScript(source, { strict: false }),
		);
		const mutable = compileSemanticProgramToProgramImage(semantic);
		expect(specializations(mutable).some((region) => region.kind === "string-span")).toBe(
			true,
		);
		const lowered = compileSemanticProgramToProgramImage(semantic, {
			facts: compilerProgramFactsFromConfig(resolveBuildConfig({})),
		});
		const regions = specializations(lowered).filter(
			(region) => region.kind === "string-span",
		);
		expect(regions).toHaveLength(1);
		expect(regions[0]).toMatchObject({
			kind: "string-span",
			representation: "primitive-string-span",
			builtinIdentities: "authority-invariant",
			consumers: [expect.objectContaining({ kind: "number" })],
			license: {
				genericTwin: "retained",
				materialization: "on-demand",
				guard: {
					dependencies: [{ kind: "world", fact: "primordials.locked" }],
					obligations: ["fallback", "materialize"],
				},
			},
		});
		expect(regions[0]!.controlFlow.exceptionalHandlerIps).not.toHaveLength(0);

		const cached = deserializeCompilerArtifact(
			serializeCompilerArtifact(lowered, { debugInfo: false }),
		);
		expect(
			specializations(cached).filter((region) => region.kind === "string-span"),
		).toEqual(regions);
		expect(emitProgramImage(cached, { compiled: true })).toContain(
			"mal_builtin_string_range_span_init(",
		);

		const functionIndex = lowered.native.functions.findIndex((fn) =>
			fn.specializations.some((region) => region.kind === "string-span"),
		);
		const owner = lowered.native.functions[functionIndex]!;
		const regionIndex = owner.specializations.findIndex(
			(region) => region.kind === "string-span",
		);
		const region = owner.specializations[regionIndex]!;
		if (region.kind !== "string-span") {
			throw new Error("missing String.slice Number region");
		}
		const malformed = withSpecializations(
			lowered,
			functionIndex,
			owner.specializations.with(regionIndex, {
				...region,
				consumers: region.consumers.map((consumer) => ({
					...consumer,
					value: region.receiver,
				})),
			}),
		);
		expect(() => serializeCompilerArtifact(malformed)).toThrow(/[Ii]nvalid string-span/);
		const invalidIdentity = withSpecializations(
			lowered,
			functionIndex,
			owner.specializations.with(regionIndex, {
				...region,
				builtinIdentities: "runtime-guarded",
			}),
		);
		expect(() => serializeCompilerArtifact(invalidIdentity)).toThrow(
			/[Ii]nvalid string-span/,
		);
	});

	it("carries Core-selected RegExp iterator projections through lowering and wire", () => {
		const source = `globalThis.total = function total(value, regexp) {
			let sum = 0;
			for (const match of value.matchAll(regexp)) sum += Number(match[1]);
			return sum;
		};`;
		const semantic = analyzeSourceAndRunSemanticAnalysis(
			source,
			"regexp-iterator-projection-lowering.js",
			parseScript(source, { strict: false }),
		);
		const lowered = compileSemanticProgramToProgramImage(semantic, {
			facts: compilerProgramFactsFromConfig(resolveBuildConfig({})),
		});
		const projections = specializations(lowered).filter(
			(region) => region.kind === "regexp-iterator-projection",
		);
		expect(projections).toHaveLength(1);
		expect(projections[0]).toMatchObject({
			kind: "regexp-iterator-projection",
			representation: "regexp-iterator-capture-spans",
			statefulEffect: "iterator-last-index-retained-step",
			runtimeGuard: "exact-brand-next-realm-regexp",
			license: {
				genericTwin: "retained",
				materialization: "on-demand",
				admission: { mode: "stable" },
				guard: {
					dependencies: [{ kind: "world", fact: "primordials.locked" }],
					obligations: ["fallback", "materialize"],
				},
			},
		});
		expect(projections[0]!.controlFlow.exceptionalHandlerIps).not.toHaveLength(0);

		const cached = deserializeCompilerArtifact(
			serializeCompilerArtifact(lowered, { debugInfo: false }),
		);
		expect(
			specializations(cached).filter(
				(region) => region.kind === "regexp-iterator-projection",
			),
		).toEqual(projections);
		const emitted = emitProgramImage(cached, { compiled: true });
		expect(emitted).toContain("mal_regexp_try_exact_iterator_capture_projection(vm,");
		expect(emitted).toContain("mal_ops_string_range_to_number(");
		expect(emitted).toContain("mal_vm_iterator_step_fast(vm,");

		const functionIndex = lowered.native.functions.findIndex((fn) =>
			fn.specializations.some((region) => region.kind === "regexp-iterator-projection"),
		);
		const owner = lowered.native.functions[functionIndex]!;
		const regionIndex = owner.specializations.findIndex(
			(region) => region.kind === "regexp-iterator-projection",
		);
		const region = owner.specializations[regionIndex]!;
		if (region.kind !== "regexp-iterator-projection") {
			throw new Error("missing RegExp iterator projection region");
		}
		const malformed = withSpecializations(
			lowered,
			functionIndex,
			owner.specializations.with(regionIndex, {
				...region,
				runtimeGuard: "broken" as never,
			}),
		);
		expect(() => serializeCompilerArtifact(malformed)).toThrow(
			/invalid RegExp iterator projection region/,
		);
		const invalidForEmission = withSpecializations(
			lowered,
			functionIndex,
			owner.specializations.with(regionIndex, { ...region, loads: [] }),
		);
		expect(() => emitProgramImage(invalidForEmission, { compiled: true })).toThrow(
			/Invalid Core RegExp iterator projection/,
		);
	});

	it("carries Core-selected split cursor licenses through lowering", () => {
		const source = `globalThis.sum = function sum(value, separator) {
			const parts = value.split(separator);
			let total = 0;
			for (let index = 0; index < parts.length; index++) {
				const part = parts[index].trim();
				total += part.length;
			}
			return total;
		};`;
		const semantic = analyzeSourceAndRunSemanticAnalysis(
			source,
			"split-cursor-lowering.js",
			parseScript(source, { strict: false }),
		);
		const lowered = compileSemanticProgramToProgramImage(semantic);
		const cursors = specializations(lowered).filter(
			(region) => region.kind === "string-split-cursor",
		);
		expect(cursors).toHaveLength(1);
		expect(cursors[0]).toMatchObject({
			kind: "string-split-cursor",
			representation: "split-cursor-spans",
			splitIdentity: "runtime-guarded",
			trimIdentity: "runtime-guarded",
			license: {
				genericTwin: "retained",
				materialization: "on-demand",
				admission: { mode: "per-use" },
				guard: {
					dependencies: [{ kind: "epoch", family: "watched-methods" }],
					obligations: ["fallback", "materialize"],
				},
			},
		});
		expect(cursors[0]?.primitiveStringLengthIps).toHaveLength(1);
		const lockedDefinition = compileSemanticProgramToProgramImage(semantic, {
			facts: compilerProgramFactsFromConfig(resolveBuildConfig({})),
		});
		const lockedCursors = specializations(lockedDefinition).filter(
			(region) => region.kind === "string-split-cursor",
		);
		expect(lockedCursors).toHaveLength(1);
		expect(lockedCursors[0]).toMatchObject({
			splitIdentity: "authority-invariant",
			trimIdentity: "authority-invariant",
			propertyPlacement: "call-fallback",
			license: { admission: { mode: "stable" } },
		});

		const cached = deserializeCompilerArtifact(
			serializeCompilerArtifact(lowered, { debugInfo: false }),
		);
		expect(
			specializations(cached).filter((region) => region.kind === "string-split-cursor"),
		).toEqual(cursors);
		const functionIndex = lowered.native.functions.findIndex((fn) =>
			fn.specializations.some((region) => region.kind === "string-split-cursor"),
		);
		const owner = lowered.native.functions[functionIndex]!;
		const bytecode = owner.body;
		const cursor = owner.specializations.find(
			(region) => region.kind === "string-split-cursor",
		)!;
		const cursorIndex = owner.specializations.indexOf(cursor);
		const invalidIdentity = withSpecializations(
			lowered,
			functionIndex,
			owner.specializations.with(cursorIndex, {
				...cursor,
				trimIdentity: "authority-invariant",
			}),
		);
		expect(() => serializeCompilerArtifact(invalidIdentity)).toThrow(
			/invalid String\.split cursor region metadata/,
		);
		const element = bytecode.instructions[cursor.elementIp]!;
		expect(element.opcode).toBe("LOAD_PROPERTY");
		if (element.opcode !== "LOAD_PROPERTY")
			throw new Error("expected cursor element load");
		expect(owner.registerRepresentations[element.key]).toBe("number");
		const emitted = emitProgramImage(cached, { compiled: true });
		expect(emitted).toContain("mal_builtin_string_split_cursor_init(vm,");
		expect(emitted).toMatch(
			new RegExp(`mal_vm_array_try_get_index\\([^,]+, r${element.key},`),
		);
		const duplicate = withSpecializations(lowered, functionIndex, [
			...owner.specializations,
			cursor,
		]);
		expect(() => emitProgramImage(duplicate, { compiled: true })).toThrow(
			/Duplicate Core string-split cursor/,
		);
	});

	it("emits exact locked primitive String split calls without dynamic dispatch", () => {
		const code = `
			function make(separator, limit) {
				return "alpha,beta".split(separator, limit);
			}
			globalThis.make = make;
		`;
		const mutableOutput = emit(code);
		expect(mutableOutput).not.toContain("mal_builtin_string_split_direct(vm,");

		const lockedOutput = emitLocked(code);
		expect(lockedOutput).toContain("mal_builtin_string_split_direct(vm,");
		expect(lockedOutput).not.toContain("mal_vm_call_cached(vm,");
	});

	it("projects canonical String split calls with dynamic primitive contents", () => {
		const output = emitLocked(`
			function first(value) { return String(value).split(",")[0]; }
			globalThis.first = first;
		`);
		expect(output).toContain("mal_builtin_string_split_projection_locked(vm,");
		expect(output).toContain("mal_builtin_string_split_direct(vm,");
		expect(output).not.toContain("mal_vm_call_cached(vm,");
	});

	it("folds a constant String split projection without allocation or dispatch", () => {
		const code = `
			function first() {
				return "alpha,beta".split(",")[0];
			}
			globalThis.first = first;
		`;
		const output = inspectStaticValueFunction(code, "first");
		expect(output.structure.allocations).toBe(0);
		expect(output.structure.genericCalls).toBe(0);
		expect(output.structure.genericLookups).toBe(0);
		expect(output.core.some((operation) => operation.opcode === "callKnown")).toBe(false);
		const strings = output.fn.instructions.flatMap((instruction) =>
			instruction.opcode === "CREATE_STRING"
				? [
						String.fromCharCode(
							...output.image.runtime.stringConstants[instruction.stringIndex]!,
						),
					]
				: [],
		);
		expect(strings).toEqual(["alpha"]);
	});

	it("streams a closed indexed String split loop into scalar trimmed lengths", () => {
		const code = `
			function sum(value, separator) {
				const parts = value.split(separator);
				let total = 0;
				for (let index = 0; index < parts.length; index++) {
					const part = parts[index].trim();
					total += part.length;
				}
				return total;
			}
			globalThis.sum = sum;
		`;
		const output = emit(code);
		expect(output).toContain("mal_builtin_string_split_cursor_init(vm,");
		expect(output).toContain("mal_builtin_string_split_cursor_next(");
		expect(output).toContain("mal_builtin_string_trim_identity(vm,");
		expect(output).toContain("mal_builtin_string_trim_span_length_locked(");
		expect(output).toMatch(
			/mal_vm_semantic_dependencies_validate\(vm, MAL_SEMANTIC_DEPENDENCY_WATCHED_METHODS, __string_split_cursor_\d+_semantic_epoch\) && mal_builtin_string_trim_span_length_locked/,
		);
		expect(output).toContain("mal_builtin_string_span_materialize(vm,");

		const lockedOutput = emitLocked(code);
		expect(lockedOutput).toContain("mal_builtin_string_split_cursor_init_locked(vm,");
		expect(lockedOutput).toContain("mal_builtin_string_trim_span_length_locked(");
		expect(lockedOutput).not.toContain("mal_builtin_string_split_cursor_init(vm,");
		expect(lockedOutput).not.toContain(
			"mal_vm_local_watched_primitive_value_try_load_static",
		);
		expect(lockedOutput).toMatch(
			/mal_builtin_string_split_cursor_init_locked\([^\n]+\);[\s\S]*?else \{\n\s+r\d+ = mal_vm_op_load_property_ic\(/,
		);

		const directLockedOutput = emitLocked(`
			function sum(separator) {
				const parts = " alpha ; beta ".split(separator);
				let total = 0;
				for (let index = 0; index < parts.length; index++) {
					total += parts[index].trim().length;
				}
				return total;
			}
			globalThis.sum = sum;
		`);
		expect(directLockedOutput).toContain(
			"mal_builtin_string_split_cursor_init_locked(vm,",
		);
		expect(directLockedOutput).toContain("mal_builtin_string_split_direct(vm,");
		expect(directLockedOutput).not.toContain("mal_builtin_string_split_cursor_init(vm,");
		expect(directLockedOutput).toMatch(
			/mal_builtin_string_split_cursor_init_locked\([^\n]+\);[\s\S]*?else \{\n\s+r\d+ = mal_builtin_string_split_direct\(/,
		);
	});

	it("keeps an indexed split loop generic when its Array escapes", () => {
		const output = emit(`
			function sum(value, separator) {
				const parts = value.split(separator);
				globalThis.parts = parts;
				let total = 0;
				for (let index = 0; index < parts.length; index++) {
					total += parts[index].trim().length;
				}
				return total;
			}
			globalThis.sum = sum;
		`);
		expect(output).not.toContain("mal_builtin_string_split_cursor_init(vm,");
	});

	it("rejects split cursors with a nonzero initial index on one path", () => {
		const output = emit(`
			function sum(value, separator, skip) {
				const parts = value.split(separator);
				let index;
				if (skip) index = 10;
				else index = 0;
				let total = 0;
				for (; index < parts.length; index++) total += parts[index].trim().length;
				return total;
			}
			globalThis.sum = sum;
		`);
		expect(output).not.toContain("mal_builtin_string_split_cursor_init(vm,");
	});

	it("keeps a split loop generic when it can consume a different Array", () => {
		const output = emit(`
			function sum(value, separator, splitNow) {
				let parts = ["old"];
				if (splitNow) parts = value.split(separator);
				let total = 0;
				for (let index = 0; index < parts.length; index++) {
					total += parts[index].trim().length;
				}
				return total;
			}
			globalThis.sum = sum;
		`);
		expect(output).not.toContain("mal_builtin_string_split_cursor_init(vm,");
	});

	it("rejects one-shot split cursors when the consumer loop can run twice", () => {
		const output = emit(`
			function sum(value, separator) {
				const parts = value.split(separator);
				let total = 0;
				for (let outer = 0; outer < 2; outer++) {
					for (let index = 0; index < parts.length; index++) {
						total += parts[index].trim().length;
					}
				}
				return total;
			}
			globalThis.sum = sum;
		`);
		expect(output).not.toContain("mal_builtin_string_split_cursor_init(vm,");
	});

	it("rejects split cursor regions protected by an exception handler", () => {
		const output = emit(`
			function sum(value, separator) {
				const parts = value.split(separator);
				let total = 0;
				try {
					for (let index = 0; index < parts.length; index++) {
						total += parts[index].trim().length;
					}
				} catch {}
				return total;
			}
			globalThis.sum = sum;
		`);
		expect(output).not.toContain("mal_builtin_string_split_cursor_init(vm,");
	});

	it("projects Number and length from the same string span", () => {
		const image = lower(`
			function parse(value) {
				const tail = value.slice(1);
				return Number(tail) + tail.length;
			}
			globalThis.parse = parse;
		`);
		const output = boxedNativeFunction(
			emitProgramImage(image),
			namedFunctionIndex(image, "parse"),
		);
		const span = /mal_builtin_string_range_span_init\([^\n]+, &(\w+), &(\w+)\);/.exec(
			output,
		);
		expect(span).not.toBeNull();
		const [, start, end] = span!;
		const length = `${end} - ${start}`;
		const number = new RegExp(
			`mal_ops_string_range_to_number\\([^\\n]+, ${start}, ${length}\\)`,
		).exec(output);
		expect(number).not.toBeNull();
		expect(output.slice(number!.index + number![0].length)).toContain(length);
	});

	it("projects selected captures from a closed RegExp exec result", () => {
		const output = emit(`
			function parse(regexp, value) {
				const match = regexp.exec(value);
				if (match === null) return -1;
				return match[1].length + match[2].charCodeAt(0);
			}
			globalThis.parse = parse;
		`);
		expect(output).toContain("mal_regexp_exec_capture_projection(vm,");
		expect(output).toContain("mal_vm_local_watched_primitive_value_try_load_static");
		expect(output).toContain("mal_vm_call_cached(vm,");
	});

	it("removes locked exec identity checks for a fresh unaliased RegExp literal", () => {
		const output = emitLocked(`
			function parse(value) {
				const match = /([a-z]+)=([0-9]+)/.exec(value);
				if (match === null) return -1;
				return match[1].length + Number(match[2]);
			}
			globalThis.parse = parse;
		`);
		expect(output).toContain("mal_regexp_exec_capture_projection_locked(vm,");
		expect(output).not.toContain("mal_regexp_exec_capture_projection(vm,");
	});

	it("erases locked projected charCodeAt identity checks", () => {
		const output = emitLocked(`
			function firstCodeUnit(value) {
				const match = /([a-z]+)/.exec(value);
				if (match === null) return -1;
				return match[1].charCodeAt(0);
			}
			globalThis.firstCodeUnit = firstCodeUnit;
		`);
		expect(output).toContain("mal_regexp_exec_capture_projection_locked(vm,");
		expect(output).not.toContain("mal_vm_local_watched_primitive_value_try_load_static");
		expect(output).not.toContain("u64 __watched_methods_epoch");
		expect(output).toContain("mal_builtin_string_char_code_at_direct(vm,");
	});

	it("summarizes a closed ASCII capture case chain to its terminal length", () => {
		const output = emit(`
			function normalizedLength(regexp, value) {
				const match = regexp.exec(value);
				if (match === null) return -1;
				const normalized = match[1].toUpperCase().toLowerCase();
				return normalized.length;
			}
			globalThis.normalizedLength = normalizedLength;
		`);
		expect(output).toContain("mal_regexp_exec_capture_projection(vm,");
		expect(output).toContain("mal_builtin_string_ascii_case_chain_length_span(vm,");
		expect(output).toContain("mal_regexp_materialize_capture_span(vm,");
		expect(output).toContain("mal_vm_call_cached(vm,");
	});

	it("erases locked projected ASCII case method checks", () => {
		const output = emitLocked(`
			function normalizedLength(value) {
				const match = /([a-z]+)/.exec(value);
				if (match === null) return -1;
				return match[1].toUpperCase().toLowerCase().length;
			}
			globalThis.normalizedLength = normalizedLength;
		`);
		expect(output).toContain("mal_regexp_exec_capture_projection_locked(vm,");
		expect(output).toContain(
			"mal_builtin_string_ascii_case_chain_length_span_locked(vm,",
		);
		expect(output).not.toContain("mal_vm_local_watched_primitive_value_try_load_static");
		expect(output).not.toContain("u64 __watched_methods_epoch");
		expect(output).not.toContain("mal_builtin_string_ascii_case_chain_length_span(vm,");
	});

	it("keeps capture case intermediates materialized when they escape", () => {
		const output = emit(`
			function normalizedLength(regexp, value, consume) {
				const match = regexp.exec(value);
				if (match === null) return -1;
				const upper = match[1].toUpperCase();
				consume(upper);
				return upper.toLowerCase().length;
			}
			globalThis.normalizedLength = normalizedLength;
		`);
		expect(output).not.toContain("mal_builtin_string_ascii_case_chain_length_span(vm,");
	});

	it("rejects a capture case summary when control can skip its producer", () => {
		const output = emit(`
			function normalizedLength(regexp, values) {
				let normalized = "old";
				let total = 0;
				for (let index = 0; index < values.length; index++) {
					const match = regexp.exec(values[index]);
					if (match === null) continue;
					if (index === 0) normalized = match[1].toUpperCase().toLowerCase();
					total += normalized.length;
				}
				return total;
			}
			globalThis.normalizedLength = normalizedLength;
		`);
		expect(output).not.toContain("mal_builtin_string_ascii_case_chain_length_span(vm,");
	});

	it("materializes a composed RegExp capture before string concatenation observes it", () => {
		const output = emit(`
			function parse(regexp, value) {
				const match = regexp.exec(value);
				if (match === null) return -1;
				const capture = match[1];
				return capture.length + capture;
			}
			globalThis.parse = parse;
		`);
		expect(output).toContain("mal_regexp_exec_capture_projection(vm,");
		expect(output).toContain("mal_builtin_string_span_materialize(vm,");
	});

	it("keeps RegExp exec results materialized when identity escapes", () => {
		const output = emit(`
			function parse(regexp, value) {
				const match = regexp.exec(value);
				return match;
			}
			globalThis.parse = parse;
		`);
		expect(output).not.toContain("mal_regexp_exec_capture_projection(vm,");
	});

	it("rejects RegExp exec projection across an ambiguous result alias", () => {
		const output = emit(`
			function parse(regexp, value, replace) {
				const match = regexp.exec(value);
				let alias = match;
				if (replace) alias = { 1: "replacement" };
				return alias[1];
			}
			globalThis.parse = parse;
		`);
		expect(output).not.toContain("mal_regexp_exec_capture_projection(vm,");
	});

	it("rejects RegExp exec projection when a branch enters after the call", () => {
		const output = emit(`
			function parse(regexp, value, replace) {
				let match = { 1: "old" };
				if (replace) match = { 1: "replacement" };
				else match = regexp.exec(value);
				return match[1];
			}
			globalThis.parse = parse;
		`);
		expect(output).not.toContain("mal_regexp_exec_capture_projection(vm,");
	});

	it("keeps matchAll results materialized when capture identity escapes", () => {
		const output = emit(`
			function collect(value, regexp) {
				const results = [];
				for (const match of value.matchAll(regexp)) results.push(match);
				return results;
			}
			globalThis.collect = collect;
		`);
		expect(output).not.toContain("mal_regexp_try_exact_iterator_capture_projection(vm,");
	});

	it("emits guarded direct collection dispatch from call metadata", () => {
		const source = `
			function update(map, set, key, value) {
				const previous = map.get(key);
				map.set(key, value);
				set.add(key);
				return previous;
			}
			globalThis.update = update;
		`;
		const definition = lower(source);
		const regions = specializations(definition).filter(
			(region) => region.kind === "builtin-collection-call-chain",
		);
		expect(regions).toHaveLength(3);
		expect(
			regions.map(
				(region) => region.kind === "builtin-collection-call-chain" && region.operation,
			),
		).toEqual(
			expect.arrayContaining([
				"Map.prototype.get",
				"Map.prototype.set",
				"Set.prototype.add",
			]),
		);
		for (const region of regions)
			expect(region).toMatchObject({
				representation: "captured-collection-method",
				runtimeGuard: "exact-collection-method",
				evaluationOrder: "capture-property-before-arguments",
				license: { admission: { mode: "capture" }, materialization: "none" },
			});
		expect(deserializeCompilerArtifact(serializeCompilerArtifact(definition))).toEqual(
			definition,
		);
		const output = emitProgramImage(definition, { compiled: true });
		expect(output).toContain("mal_value_is_map_object(");
		expect(output).toContain("mal_value_is_set_object(");
		expect(output).toContain("mal_vm_try_capture_exact_collection_method(vm,");
		expect(output).toContain("mal_vm_op_load_property_ic_static_miss(vm,");
		for (const method of ["get", "set", "add"])
			expect(output).toContain(`mal_builtin_collection_call_${method}(vm, `);
	});

	it("does not spend expansion slots on collection helper dispatch", () => {
		const calls = [
			"map.get(key)",
			"map.set(key, value)",
			"map.has(key)",
			"map.delete(key)",
			"set.add(key)",
			"set.has(key)",
			"set.delete(key)",
		];
		const definition = lower(`
			function update(key, value) {
				const map = new Map();
				const set = new Set();
				${calls.join(";\n")};
			}
			globalThis.update = update;
		`);
		const chains = specializations(definition).filter(
			(region) => region.kind === "builtin-collection-call-chain",
		);
		expect(chains).toHaveLength(calls.length);
	});

	it("keeps proven own methods out of collection helper dispatch", () => {
		const definition = lower(`
			const plain = {
				get() {
					return 1;
				},
			};
			globalThis.value = plain.get();
		`);
		expect(
			specializations(definition).filter(
				(region) => region.kind === "builtin-collection-call-chain",
			),
		).toEqual([]);
	});

	const mapRead = `
		function read(key) {
			const map = new Map([[key, "value"]]);
			return map.get(key);
		}
		globalThis.read = read;
	`;
	const safepointPoll = "mal_gc_safepoint(vm)";
	const collectionCallEdges = (image: ProgramImage) => {
		const output = boxedNativeFunction(
			emitProgramImage(image),
			namedFunctionIndex(image, "read"),
		);
		const constructor = output.indexOf(
			"mal_vm_call_known_native(vm, mal_known_native_mal_builtin_map_constructor,",
		);
		const lookup = output.indexOf("mal_builtin_map_get_key(vm,", constructor);
		expect(constructor).toBeGreaterThanOrEqual(0);
		expect(lookup).toBeGreaterThan(constructor);
		return {
			constructorEdge: output.slice(constructor, lookup),
			lookupEdge: output.slice(lookup),
		};
	};

	it("polls only collection operations with exact-root safepoint metadata", () => {
		const { constructorEdge, lookupEdge } = collectionCallEdges(
			lowerNativeStorage(lockedDefinition(mapRead), "precise"),
		);
		expect(constructorEdge).toContain(safepointPoll);
		expect(lookupEdge).not.toContain(safepointPoll);
	});

	it("omits immediate polling for a conservative collection constructor", () => {
		const { constructorEdge } = collectionCallEdges(lockedDefinition(mapRead));
		expect(constructorEdge).not.toContain(safepointPoll);
	});
});

describe("native static typeof facts", () => {
	function lower(source: string): ProgramImage {
		const semantic = analyzeSourceAndRunSemanticAnalysis(
			source,
			"static-typeof-facts.js",
			parseScript(source, { strict: false }),
		);
		return compileSemanticProgramToProgramImage(semantic);
	}

	it("folds typeof over proven native number and boolean representations", () => {
		const image = lower(`
			"use strict";
			function numberResult(value) { return typeof (value - 1) === "number"; }
			function booleanResult(value) { return typeof (value < 1) !== "number"; }
			globalThis.keep = [numberResult, booleanResult];
		`);

		const output = emitProgramImage(image);
		for (const [name, operator] of [
			["numberResult", "SUB"],
			["booleanResult", "LT"],
		] as const) {
			const body = boxedNativeFunction(output, namedFunctionIndex(image, name));
			expect(body).not.toContain("mal_vm_typeof_compare");
			expect(body).toMatch(
				/\b(r\d+) (?:\(true\)|= true;)[\s\S]*?return mal_value_new_boolean\(\1\);|return (?:MAL_VALUE_TRUE|mal_value_new_boolean\(true\));/,
			);
			expect(body).toContain(`mal_vm_binary_op(vm, MAL_BIN_${operator}`);
		}
	});

	it("uses a local typeof bound for multiplication while retaining the boxed ABI", () => {
		const bounded = lower(`
			"use strict";
			function square(value) {
				if (typeof value !== "number") return -1;
				return value * value;
			}
			globalThis.square = square;
		`);

		const full = boxedNativeFunction(
			emitProgramImage(bounded),
			namedFunctionIndex(bounded, "square"),
		);
		expect(full).toContain("mal_ops_is_number(");
		expect(full).toMatch(
			/mal_ops_number_as_f64\(r\d+\) \* mal_ops_number_as_f64\(r\d+\)/,
		);
		expect(full).not.toContain("mal_vm_binary_op(vm, MAL_BIN_MUL");
		const unknown = lower(`
			"use strict";
			function square(value) { return value * value; }
			globalThis.square = square;
		`);
		expect(
			boxedNativeFunction(
				emitProgramImage(unknown),
				namedFunctionIndex(unknown, "square"),
			),
		).toContain("mal_vm_binary_op(vm, MAL_BIN_MUL");
	});
});

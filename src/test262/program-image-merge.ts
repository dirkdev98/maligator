import {
	mapClassAccessorStrings,
	probeReadIsNamed,
} from "../compiler/shared/compiler-instruction.ts";
import type { CompilerClassLayoutSite } from "../compiler/shared/compiler-instruction.ts";
import { scanLiteralTemplateSegment } from "../compiler/shared/literal-template-data.ts";
import type { CoreTargetClassLayout } from "../compiler/target/core-target-ir.ts";
import type { NativeStoragePlan } from "../compiler/target/lower-native-storage.ts";
import type {
	ProgramImage,
	NativeInstructionPlan,
	NativeRecordUses,
	NativeRecordLayout,
	VmRegion,
} from "../compiler/target/program-image.ts";
import {
	enginePolicyBits,
	rebaseVmValueOperand,
} from "../compiler/target/runtime-image.ts";
import type { BytecodeInstruction } from "../compiler/target/runtime-image.ts";

export interface MergedProgramImage {
	image: ProgramImage;
	functionBases: Array<number>;
}

function rebaseNativeStorage(
	storage: NativeStoragePlan | undefined,
	base: RebaseBases,
): NativeStoragePlan | undefined {
	const functionBase = base.function;
	const stringBase = base.string;
	return storage === undefined
		? undefined
		: {
				...storage,
				numericLoopRegions: storage.numericLoopRegions.map((plan) =>
					plan.globals === undefined
						? plan
						: { ...plan, globals: plan.globals.map((slot) => rebaseGlobal(slot, base)) },
				),
				stringComparisons: storage.stringComparisons.map((plan) => ({
					...plan,
					operand: rebaseVmValueOperand(plan.operand, stringBase),
				})),
				captures: {
					...storage.captures,
					owners: storage.captures.owners.map((owner) => ({
						...owner,
						ownerFunctionIndex: shifted(owner.ownerFunctionIndex, functionBase),
					})),
					layout: storage.captures.layout.map((owner) => shifted(owner, functionBase)),
					copiedValues: storage.captures.copiedValues.map((value) => ({
						...value,
						ownerFunctionIndex: value.ownerFunctionIndex + functionBase,
					})),
				},
				literalPropertyDefinitions: storage.literalPropertyDefinitions.map((plan) => ({
					...plan,
					stringIndex: plan.stringIndex + stringBase,
				})),
				propertyReadPairs: storage.propertyReadPairs.map((plan) =>
					plan.prototypeMember === undefined
						? plan
						: { ...plan, prototypeMember: plan.prototypeMember + stringBase },
				),
				numberRecordRegions: storage.numberRecordRegions.map((plan) => ({
					...plan,
					fields: plan.fields.map((field) => ({
						...field,
						stringIndex: field.stringIndex + stringBase,
					})),
				})),
				callbackTransports: storage.callbackTransports.map((plan) => ({
					...plan,
					functionIndex: plan.functionIndex + functionBase,
				})),
				callTransports: storage.callTransports.map((plan) => ({
					...plan,
					targets: plan.targets.map((target) => ({
						...target,
						functionIndex: target.functionIndex + functionBase,
					})),
				})),
			};
}

interface RebaseBases {
	function: number;
	global: number;
	globalRemap?: ReadonlyMap<number, number>;
	string: number;
	bigint: number;
	template: number;
	file: number;
	position: number;
	classLayout: number;
}

function cloneClassLayout(
	layout: CoreTargetClassLayout,
	base: RebaseBases,
): CoreTargetClassLayout {
	return {
		constructor: layout.constructor + base.function,
		keys: layout.keys.map((key) =>
			key >= 0 ? key + base.string : ~rebaseGlobal(~key, base),
		),
		methods: layout.methods.map(
			(value, index) => value + (index % 2 === 0 ? base.string : base.function),
		),
		...(layout.accessors === undefined
			? {}
			: {
					accessors: layout.accessors.map((accessor) =>
						accessor === null
							? null
							: mapClassAccessorStrings(accessor, (index) => index + base.string)!,
					),
				}),
	};
}

function cloneClassLayoutSite(
	site: CompilerClassLayoutSite,
	base: RebaseBases,
): CompilerClassLayoutSite {
	return {
		kind: site.kind,
		candidates: site.candidates.map((candidate) => ({
			layout: candidate.layout + base.classLayout,
			index: candidate.index,
		})),
		...(site.accessors === undefined
			? {}
			: {
					accessors: site.accessors.map((accessor) =>
						accessor === null
							? null
							: mapClassAccessorStrings(accessor, (index) => index + base.string)!,
					),
				}),
		...(site.row === undefined ? {} : { row: site.row }),
	};
}

function assertNever(value: never): never {
	throw new Error(
		`Unsupported VM opcode ${(value as { opcode?: string }).opcode ?? "<missing>"}`,
	);
}

function rebaseGlobal(index: number, base: RebaseBases): number {
	return index < 0 ? index : (base.globalRemap?.get(index) ?? index + base.global);
}

function shifted(index: number, base: number): number {
	return index < 0 ? index : index + base;
}

function cloneNativeInstructionPlan(
	plan: NativeInstructionPlan | undefined,
	base: RebaseBases,
): NativeInstructionPlan | undefined {
	if (plan === undefined) return undefined;
	if (plan.kind === "call") {
		return {
			...plan,
			guardedFunctionIndices:
				plan.guardedFunctionIndices === undefined
					? undefined
					: plan.guardedFunctionIndices.map((target) => target + base.function),
			directFunctionIndex:
				plan.directFunctionIndex === undefined
					? undefined
					: plan.directFunctionIndex + base.function,
			directCallTargetFunctionIndex:
				plan.directCallTargetFunctionIndex === undefined
					? undefined
					: plan.directCallTargetFunctionIndex + base.function,
			directCallbackFunctionIndex:
				plan.directCallbackFunctionIndex === undefined
					? undefined
					: plan.directCallbackFunctionIndex + base.function,
			numericSortCallback:
				plan.numericSortCallback === undefined
					? undefined
					: {
							...plan.numericSortCallback,
							entries: plan.numericSortCallback.entries.map((entry) => ({
								...entry,
								functionIndex: entry.functionIndex + base.function,
							})),
						},
			guardedBuiltinCall:
				plan.guardedBuiltinCall === undefined
					? undefined
					: {
							operation: plan.guardedBuiltinCall.operation,
							guard: {
								dependencies: plan.guardedBuiltinCall.guard.dependencies.map(
									(dependency) => ({ ...dependency }),
								),
								obligations: [...plan.guardedBuiltinCall.guard.obligations],
							},
						},
		};
	}
	if (plan.kind === "construct") {
		return { ...plan, directFunctionIndex: plan.directFunctionIndex + base.function };
	}
	if (plan.kind === "class-layout") {
		return { kind: "class-layout", site: cloneClassLayoutSite(plan.site, base) };
	}
	return { ...plan };
}

function cloneRegionEnvelope<T extends VmRegion>(region: T): T {
	return {
		...region,
		license: {
			...region.license,
			guard: {
				dependencies: region.license.guard.dependencies.map((dependency) => ({
					...dependency,
				})),
				obligations: [...region.license.guard.obligations],
			},
			admission: { ...region.license.admission },
		},
		anchors: [...region.anchors],
		claimedIps: [...region.claimedIps],
		controlFlow: {
			ordinaryBlockIps: [...region.controlFlow.ordinaryBlockIps],
			exceptionalHandlerIps: [...region.controlFlow.exceptionalHandlerIps],
		},
	};
}

function cloneRegion(region: VmRegion, base: RebaseBases): VmRegion {
	switch (region.kind) {
		case "array-values-iterator-cursor":
			return {
				...cloneRegionEnvelope(region),
				kind: region.kind,
				stepIps: [...region.stepIps],
			};
		case "string-iterator-cursor":
			return {
				...cloneRegionEnvelope(region),
				kind: region.kind,
				stepIps: [...region.stepIps],
			};
		case "typed-array-iterator-cursor":
			return {
				...cloneRegionEnvelope(region),
				kind: region.kind,
				stepIps: [...region.stepIps],
			};
		case "map-iterator-cursor":
			return {
				...cloneRegionEnvelope(region),
				kind: region.kind,
				stepIps: [...region.stepIps],
			};
		case "set-iterator-cursor":
			return {
				...cloneRegionEnvelope(region),
				kind: region.kind,
				stepIps: [...region.stepIps],
			};
		case "iterator-result-virtualization":
			return {
				...cloneRegionEnvelope(region),
				kind: region.kind,
				stepIps: [...region.stepIps],
			};
		case "iterator-entry-pair-virtualization":
			return {
				...cloneRegionEnvelope(region),
				kind: region.kind,
				innerStepIps: [...region.innerStepIps],
				innerCloseIps: [...region.innerCloseIps],
			};
		case "string-method-chain":
			return {
				...cloneRegionEnvelope(region),
				kind: region.kind,
			};
		case "builtin-collection-call-chain":
			return {
				...cloneRegionEnvelope(region),
				kind: region.kind,
			};
		case "indexed-length-loop":
			return {
				...cloneRegionEnvelope(region),
				kind: region.kind,
				sites: region.sites.map((site) => ({
					...site,
					elements: site.elements.map((element) => ({ ...element })),
				})),
			};
		case "numeric-fusion":
			return {
				...cloneRegionEnvelope(region),
				kind: region.kind,
				pairs: region.pairs.map((pair) => ({ ...pair })),
			};
		case "string-split-cursor":
			return {
				...cloneRegionEnvelope(region),
				kind: region.kind,
				primitiveStringLengthIps: [...region.primitiveStringLengthIps],
			};
		case "string-split-projection":
			return {
				...cloneRegionEnvelope(region),
				kind: region.kind,
				separatorStringIndex: region.separatorStringIndex + base.string,
				resultRegisters: [...region.resultRegisters],
				loads: region.loads.map((load) => ({ ...load })),
			};
		case "regexp-exec-projection":
			return {
				...cloneRegionEnvelope(region),
				kind: region.kind,
				...(region.lockedLiteral === undefined
					? {}
					: { lockedLiteral: { ...region.lockedLiteral } }),
				resultRegisters: [...region.resultRegisters],
				groupsRegisters: [...region.groupsRegisters],
				nullChecks: region.nullChecks.map((check) => ({ ...check })),
				loads: region.loads.map((load) => ({
					...load,
					selector:
						load.selector.kind === "named-capture"
							? {
									...load.selector,
									nameStringIndex: load.selector.nameStringIndex + base.string,
								}
							: { ...load.selector },
					...(load.consumer === undefined
						? {}
						: {
								consumer: {
									...load.consumer,
									...(load.consumer.kind === "asciiCaseLength"
										? { resultMoveIps: [...load.consumer.resultMoveIps] }
										: {}),
								},
							}),
				})),
			};
		case "regexp-iterator-projection":
			return {
				...cloneRegionEnvelope(region),
				kind: region.kind,
				resultRegisters: [...region.resultRegisters],
				loads: region.loads.map((load) => ({ ...load })),
			};
		case "string-span":
			return {
				...cloneRegionEnvelope(region),
				kind: region.kind,
				resultRegisters: [...region.resultRegisters],
				consumers: region.consumers.map((consumer) => ({ ...consumer })),
			};
		case "stack-object-plan":
			return {
				...cloneRegionEnvelope(region),
				kind: region.kind,
				sites: region.sites.map((site) => ({
					...site,
					...(site.keys === undefined
						? {}
						: { keys: site.keys.map((key) => (key < 0 ? key : key + base.string)) }),
					accesses: site.accesses.map((access) => ({ ...access })),
					materializations: site.materializations.map((materialization) => ({
						...materialization,
						...(materialization.values === undefined
							? {}
							: { values: [...materialization.values] }),
					})),
				})),
			};
	}
}

function cloneInstruction(
	instruction: BytecodeInstruction,
	base: RebaseBases,
): BytecodeInstruction {
	switch (instruction.opcode) {
		case "WITH_ENTER":
		case "WITH_CAPTURE_OBJECT":
			return { ...instruction, functionIndex: instruction.functionIndex + base.function };
		case "CREATE_FUNCTION":
			return { ...instruction, functionIndex: instruction.functionIndex + base.function };
		case "LOAD_CAPTURED":
		case "STORE_CAPTURED":
			return {
				...instruction,
				ownerFunctionIndex: shifted(instruction.ownerFunctionIndex, base.function),
			};
		case "GUARD_FUNCTION_INDEX":
			return { ...instruction, functionIndex: instruction.functionIndex + base.function };
		case "GUARD_CLOSURE_ENVIRONMENT":
			return {
				...instruction,
				functionIndex: instruction.functionIndex + base.function,
				ownerFunctionIndex: shifted(instruction.ownerFunctionIndex, base.function),
			};
		case "READ_SERVICE_EPOCH":
		case "CHECKED_INT32_ADD":
		case "GUARD_SERVICE_EPOCH":
		case "GUARD_SEMANTIC_EPOCH":
		case "GUARD_BOUND_FUNCTION":
		case "LOAD_BOUND_FUNCTION_SLOT":
			return instruction;
		case "PROBE_READ":
			return probeReadIsNamed(instruction)
				? { ...instruction, stringIndex: instruction.stringIndex + base.string }
				: instruction;
		case "GUARD_BASE_CONSTRUCTOR_LAYOUT":
			return {
				...instruction,
				functionIndex: instruction.functionIndex + base.function,
				methodStringIndex: shifted(instruction.methodStringIndex, base.string),
				methodFunctionIndex: shifted(instruction.methodFunctionIndex, base.function),
				keyStringIndices: instruction.keyStringIndices.map(
					(index) => index + base.string,
				),
			};
		case "LOAD_GLOBAL_INDEX":
		case "LOAD_GLOBAL":
		case "STORE_GLOBAL":
			return { ...instruction, index: rebaseGlobal(instruction.index, base) };
		case "CREATE_STRING":
			return { ...instruction, stringIndex: instruction.stringIndex + base.string };
		case "LOAD_PROPERTY_STATIC":
		case "LOAD_PROPERTY_STATIC_ARRAY_LENGTH":
		case "STORE_PROPERTY_STATIC":
		case "LOAD_PROPERTY_STATIC_SHAPE_CASE":
			return { ...instruction, stringIndex: instruction.stringIndex + base.string };
		case "SELECT_SHAPE_CASE":
			return {
				...instruction,
				candidates: instruction.candidates.map((candidate) => ({
					...candidate,
					shapeFunctionIndex: candidate.shapeFunctionIndex + base.function,
				})),
			};
		case "LOAD_PROPERTY_STATIC_KNOWN_OWN_SLOT":
		case "STORE_PROPERTY_STATIC_KNOWN_OWN_SLOT":
			return {
				...instruction,
				stringIndex: instruction.stringIndex + base.string,
				candidates: instruction.candidates.map((candidate) => ({
					...candidate,
					shapeFunctionIndex: candidate.shapeFunctionIndex + base.function,
				})),
			};
		case "CREATE_BIGINT":
			return { ...instruction, bigintIndex: instruction.bigintIndex + base.bigint };
		case "PREPARED_STRING_COMPARE":
			return { ...instruction, stringIndex: instruction.stringIndex + base.string };
		case "INSTANTIATE_LITERAL_TEMPLATE":
			return {
				...instruction,
				templateOffset: instruction.templateOffset + base.template,
				...(instruction.cacheSlot === undefined
					? {}
					: { cacheSlot: rebaseGlobal(instruction.cacheSlot, base) }),
			};
		case "QUERY_STATIC_DATA":
			return {
				...instruction,
				templateOffset: instruction.templateOffset + base.template,
			};
		case "LOAD_UNDECLARED":
		case "GLOBAL_BINDING_QUERY":
		case "LOAD_GLOBAL_PROPERTY":
		case "STORE_GLOBAL_PROPERTY":
		case "THROW_IF_TDZ":
		case "WITH_GET":
		case "WITH_RESOLVE_BASE":
		case "WITH_SET":
			return {
				...instruction,
				nameStringIndex: instruction.nameStringIndex + base.string,
			};
		case "DECLARE_GLOBAL_LEXICAL":
			return {
				...instruction,
				nameStringIndex: instruction.nameStringIndex + base.string,
				index: rebaseGlobal(instruction.index, base),
			};
		case "INIT_GLOBAL_VARS":
			return {
				...instruction,
				nameStringIndices: instruction.nameStringIndices.map(
					(index) => index + base.string,
				),
			};
		case "CREATE_PRIVATE_NAMES":
			return {
				...instruction,
				ownerFunctionIndex: shifted(instruction.ownerFunctionIndex, base.function),
				capturedIndices: [...instruction.capturedIndices],
			};
		case "INIT_PRIVATE_FIELDS":
			return { ...instruction, keyRegisters: [...instruction.keyRegisters] };
		case "CREATE_OBJECT_SHAPED":
			return {
				...instruction,
				keyStringIndices: instruction.keyStringIndices.map(
					(index) => index + base.string,
				),
				valueRegisters: [...instruction.valueRegisters],
			};
		case "CREATE_TEMPLATE_OBJECT":
			return {
				...instruction,
				cacheSlot: rebaseGlobal(instruction.cacheSlot, base),
				cookedIndices: instruction.cookedIndices.map((index) =>
					shifted(index, base.string),
				),
				rawIndices: instruction.rawIndices.map((index) => index + base.string),
			};
		case "CREATE_MODULE_NAMESPACE":
			return {
				...instruction,
				cacheSlot:
					instruction.cacheSlot < 0 ? -1 : rebaseGlobal(instruction.cacheSlot, base),
				nameIndices: instruction.nameIndices.map((index) => index + base.string),
				slots: instruction.slots.map((index) => rebaseGlobal(index, base)),
			};
		case "CALL":
			return {
				...instruction,
				...(instruction.guardedFunctionIndices === undefined
					? {}
					: {
							guardedFunctionIndices: instruction.guardedFunctionIndices.map(
								(target) => target + base.function,
							),
						}),
				...(instruction.exactFunctionIndex === undefined
					? {}
					: { exactFunctionIndex: instruction.exactFunctionIndex + base.function }),
				callee: rebaseVmValueOperand(instruction.callee, base.string),
				thisValue: rebaseVmValueOperand(instruction.thisValue, base.string),
				arguments: instruction.arguments.map((operand) =>
					rebaseVmValueOperand(operand, base.string),
				),
			};
		case "CALL_KNOWN":
			return {
				...instruction,
				thisValue: rebaseVmValueOperand(instruction.thisValue, base.string),
				arguments: instruction.arguments.map((operand) =>
					rebaseVmValueOperand(operand, base.string),
				),
			};
		case "CONSTRUCT":
			return {
				...instruction,
				...(instruction.exactFunctionIndex === undefined
					? {}
					: { exactFunctionIndex: instruction.exactFunctionIndex + base.function }),
				callee: rebaseVmValueOperand(instruction.callee, base.string),
				arguments: instruction.arguments.map((operand) =>
					rebaseVmValueOperand(operand, base.string),
				),
			};
		case "COPY_DATA_PROPERTIES":
			return { ...instruction, excluded: [...instruction.excluded] };

		// Registers, instruction pointers, literal values, intrinsic/operator ids,
		// and synthetic negative environment scope ids are image-local values.
		case "UNREACHABLE_METHOD":
		case "MOVE":
		case "BASE_CONSTRUCT_RESULT":
		case "RETURN":
		case "JUMP_IF":
		case "JUMP":
		case "CREATE_NUMBER":
		case "CREATE_F64":
		case "CREATE_BOOLEAN":
		case "CREATE_OBJECT":
		case "CREATE_BASE_CONSTRUCT_RECEIVER":
		case "CREATE_ARRAY":
		case "CREATE_ARRAY_FROM_ITERABLE":
		case "CREATE_UNDEFINED":
		case "CREATE_EMPTY":
		case "CREATE_NULL":
		case "CREATE_ARGUMENTS_OBJECT":
		case "LOAD_ARGUMENT_COUNT":
		case "LOAD_ARGUMENT":
		case "LOAD_DYNAMIC_ARGUMENT":
		case "LOAD_STATIC_ARGUMENT":
		case "LOAD_THIS":
		case "LOAD_NEW_TARGET":
		case "LOAD_CALLEE":
		case "CALL_SPREAD":
		case "CALL_REST_ARGUMENTS":
		case "CONSTRUCT_REST_ARGUMENTS":
		case "CALL_SPREAD_ITERABLE":
		case "CONSTRUCT_SPREAD":
		case "CONSTRUCT_SPREAD_ITERABLE":
		case "CONSTRUCT_SUPER":
		case "CONSTRUCT_SUPER_FORWARD":
		case "CONSTRUCT_SUPER_SPREAD":
		case "CONSTRUCT_SUPER_EXPLICIT":
		case "SET_THIS":
		case "BUILTIN_ERROR":
		case "THROW":
		case "CATCH":
		case "TRY_BEGIN":
		case "TRY_END":
		case "GENERATOR_START":
		case "ASYNC_START":
		case "YIELD":
		case "TERMINAL_YIELD":
		case "AWAIT":
		case "LOAD_PRIMORDIAL":
		case "LOAD_INTRINSIC":
		case "ENV_PUSH":
		case "ENV_COPY":
		case "ENV_POP":
		case "ENV_SAVE":
		case "ENV_RESTORE":
		case "LOAD_SUPER_PROPERTY":
		case "TO_PROPERTY_KEY":
		case "STORE_SUPER_PROPERTY":
		case "LOAD_PROTOTYPE":
		case "GET_ITERATOR":
		case "GET_ASYNC_ITERATOR":
		case "ITERATOR_NEXT":
		case "ITERATOR_STEP":
		case "ITERATOR_CLOSE":
		case "FOR_IN_KEYS":
		case "FOR_IN_HAS":
		case "MERGE_DATA_PROPERTIES":
		case "DELETE_PROPERTY":
		case "DEFINE_ACCESSOR":
		case "DEFINE_PROPERTY":
		case "SET_FUNCTION_NAME":
		case "CREATE_PRIVATE_NAME":
		case "DEFINE_PRIVATE":
		case "LOAD_PRIVATE":
		case "STORE_PRIVATE":
		case "HAS_PRIVATE":
		case "SET_PROTOTYPE":
		case "WITH_EXIT":
		case "IS_EMPTY":
		case "REQUIRE_COERCIBLE":
		case "CHECK_SUPER_CLASS":
		case "CREATE_REST_ARGUMENTS":
		case "ARRAY_REST":
		case "UNARY":
		case "MATH_UNARY_NUMBER":
		case "MATH_BINARY_NUMBER":
		case "PRECISE_NUMBER_SUM":
		case "STRING_CONCAT_LENGTH":
		case "CONCAT_STRINGS":
		case "TYPEOF_COMPARE":
			return { ...instruction };
		case "LOAD_PROPERTY":
		case "STORE_PROPERTY":
		case "BINARY":
			return { ...instruction };
	}
	return assertNever(instruction);
}

function cloneLiteralTemplates(
	data: Array<number>,
	stringBase: number,
	bigintBase: number,
): Array<number> {
	const cloned = [...data];
	let offset = 0;
	while (offset < cloned.length) {
		const segment = scanLiteralTemplateSegment(cloned, offset, "VM literal template");
		for (const reference of segment.stringReferences)
			cloned[reference.position] = reference.index + stringBase;
		for (const reference of segment.bigintReferences)
			cloned[reference.position] = reference.index + bigintBase;
		offset = segment.endOffset;
	}
	return cloned;
}

function copyRecordStorage(fields: NativeRecordLayout["storage"]) {
	return fields.map((field) => ({
		...field,
		...(field.integerRange === undefined
			? {}
			: { integerRange: { ...field.integerRange } }),
	}));
}

function copyRecordUses(uses: NativeRecordUses): NativeRecordUses {
	return {
		loads: uses.loads.map((load) => ({ ...load })),
		stores: uses.stores.map((store) => ({ ...store })),
		observerIps: [...uses.observerIps],
		...(uses.passes === undefined
			? {}
			: { passes: uses.passes.map((pass) => ({ ...pass })) }),
	};
}

export function mergeProgramImages(images: Array<ProgramImage>): MergedProgramImage {
	const enginePolicy = images[0]?.runtime.enginePolicy;
	const policyBits = enginePolicyBits({ enginePolicy });
	if (images.some(({ runtime }) => enginePolicyBits(runtime) !== policyBits))
		throw new Error("VM image engine policies do not match");
	const mergedNativeFunctions: Array<ProgramImage["native"]["functions"][number]> = [];
	const mergedRuntime: ProgramImage["runtime"] = {
		...(enginePolicy === undefined ? {} : { enginePolicy: { ...enginePolicy } }),
		entrypointPath: images[0]?.runtime.entrypointPath ?? "",
		functionCount: 0,
		functions: [],
		stringConstants: [],
		bigintConstants: [],
		literalTemplateData: [],
		precompiledLiteralShapes: [],
		globalCount: 0,
		files: [],
		sourcePositions: [],
		cjsModuleFunctionIndices: [],
		sourceBuiltinProviders: [],
		hostInstalls: [],
	};
	const semanticImages = images.filter(
		(image) => image.native.semanticProtectors.length > 0,
	);
	let semanticProtectors: ProgramImage["native"]["semanticProtectors"] = [];
	if (semanticImages.length > 0) {
		const firstFacts = semanticImages[0]!.native.semanticProtectors;
		const signature = JSON.stringify(firstFacts);
		if (
			semanticImages.length !== images.length ||
			semanticImages.some(
				(image) => JSON.stringify(image.native.semanticProtectors) !== signature,
			)
		) {
			throw new Error("VM image semantic protector facts do not match");
		}
		semanticProtectors = firstFacts.map((fact) => ({
			family: fact.family,
			guard: {
				dependencies: fact.guard.dependencies.map((dependency) => ({ ...dependency })),
				obligations: [...fact.guard.obligations],
			},
		}));
	}
	const functionBases: Array<number> = [];
	const classLayouts: Array<CoreTargetClassLayout> = [];

	for (const programImage of images) {
		const runtime = programImage.runtime;
		if (runtime.functionCount !== runtime.functions.length) {
			throw new Error("runtime image functionCount does not match functions.length");
		}
		if (programImage.native.functions.length !== runtime.functions.length) {
			throw new Error("native-plan count does not match runtime functions.length");
		}
		const base: RebaseBases = {
			function: mergedRuntime.functions.length,
			global: mergedRuntime.globalCount,
			string: mergedRuntime.stringConstants.length,
			bigint: mergedRuntime.bigintConstants.length,
			template: mergedRuntime.literalTemplateData.length,
			file: mergedRuntime.files.length,
			position: mergedRuntime.sourcePositions.length,
			classLayout: classLayouts.length,
		};
		const shared = new Map<number, number>();
		for (const provider of runtime.sourceBuiltinProviders) {
			const owner = mergedRuntime.sourceBuiltinProviders.find(
				(entry) => entry.id === provider.id,
			);
			if (owner === undefined) continue;
			if (owner.state.length !== provider.state.length)
				throw new Error("source builtin state differs between images");
			for (const entry of provider.state) {
				const target = owner.state.find((cell) => cell.name === entry.name);
				if (target === undefined)
					throw new Error("source builtin state differs between images");
				shared.set(entry.slot, target.slot);
			}
		}
		base.globalRemap = shared;
		functionBases.push(base.function);
		for (const layout of programImage.native.classLayouts ?? [])
			classLayouts.push(cloneClassLayout(layout, base));

		mergedRuntime.stringConstants.push(
			...runtime.stringConstants.map((value) => [...value]),
		);
		mergedRuntime.bigintConstants.push(...runtime.bigintConstants);
		mergedRuntime.literalTemplateData.push(
			...cloneLiteralTemplates(runtime.literalTemplateData, base.string, base.bigint),
		);
		mergedRuntime.precompiledLiteralShapes.push(
			...runtime.precompiledLiteralShapes.map((descriptor) => ({
				functionIndex: descriptor.functionIndex + base.function,
				shapeCacheIndex: descriptor.shapeCacheIndex,
				keyStringIndices: descriptor.keyStringIndices.map((index) => index + base.string),
			})),
		);
		mergedRuntime.globalCount += runtime.globalCount;
		mergedRuntime.files.push(...runtime.files);
		mergedRuntime.sourcePositions.push(
			...runtime.sourcePositions.map((position) => ({
				...position,
				inlinedFunctionIndex:
					position.inlinedFunctionIndex === undefined
						? undefined
						: shifted(position.inlinedFunctionIndex, base.function),
				callerPosId:
					position.callerPosId === undefined
						? undefined
						: shifted(position.callerPosId, base.position),
			})),
		);
		mergedRuntime.cjsModuleFunctionIndices.push(
			...runtime.cjsModuleFunctionIndices.map((index) => index + base.function),
		);
		for (const provider of runtime.sourceBuiltinProviders) {
			if (
				!mergedRuntime.sourceBuiltinProviders.some(
					(existing) => existing.id === provider.id,
				)
			)
				mergedRuntime.sourceBuiltinProviders.push({
					...provider,
					functionIndex: provider.functionIndex + base.function,
					state: provider.state.map((entry) => ({
						...entry,
						slot: rebaseGlobal(entry.slot, base),
					})),
					imports: provider.imports.map((entry) => ({
						...entry,
						slot: rebaseGlobal(entry.slot, base),
					})),
				});
		}
		mergedRuntime.hostInstalls.push(
			...runtime.hostInstalls.map((install) => ({
				installer: install.installer,
				exports: install.exports.map((entry) => ({
					...entry,
					slot: rebaseGlobal(entry.slot, base),
				})),
			})),
		);
		mergedRuntime.functions.push(
			...runtime.functions.map((fn) => ({
				...fn,
				closureCaptureOwners: fn.closureCaptureOwners?.map((owner) =>
					shifted(owner, base.function),
				),
				closureCaptureValues: fn.closureCaptureValues?.map((capture) => ({
					...capture,
					ownerFunctionIndex: capture.ownerFunctionIndex + base.function,
				})),
				nameStringIndex: shifted(fn.nameStringIndex, base.string),
				instructions: fn.instructions.map((instruction) =>
					cloneInstruction(instruction, base),
				),
				handlers: fn.handlers.map((handler) => ({ ...handler })),
				fileIndex: shifted(fn.fileIndex, base.file),
				positions: fn.positions.map((position) => shifted(position, base.position)),
				mappedArgumentSlots: [...fn.mappedArgumentSlots],
			})),
		);
		mergedNativeFunctions.push(
			...programImage.native.functions.map((native, localFunctionIndex) => ({
				...native,
				storage: rebaseNativeStorage(native.storage, base),
				body: {
					...native.body,
					closureCaptureOwners: native.body.closureCaptureOwners?.map((owner) =>
						shifted(owner, base.function),
					),
					closureCaptureValues: native.body.closureCaptureValues?.map((capture) => ({
						...capture,
						ownerFunctionIndex: capture.ownerFunctionIndex + base.function,
					})),
					nameStringIndex: shifted(native.body.nameStringIndex, base.string),
					instructions: native.body.instructions.map((instruction) =>
						cloneInstruction(instruction, base),
					),
					handlers: native.body.handlers.map((handler) => ({ ...handler })),
					fileIndex: shifted(native.body.fileIndex, base.file),
					positions: native.body.positions.map((position) =>
						shifted(position, base.position),
					),
					mappedArgumentSlots: [...native.body.mappedArgumentSlots],
				},
				functionIndex: base.function + localFunctionIndex,
				mode: native.mode,
				registerRepresentations: [...native.registerRepresentations],
				directEntries: native.directEntries.map((entry) => ({
					...entry,
					storage: rebaseNativeStorage(entry.storage, base),
					callOverrides: entry.callOverrides?.map((call) => ({
						...call,
						functionIndex: call.functionIndex + base.function,
					})),
					parameterRepresentations: [...entry.parameterRepresentations],
					resultRepresentation: entry.resultRepresentation,
					fieldParameters:
						entry.fieldParameters === undefined
							? undefined
							: {
									sources: entry.fieldParameters.sources.map(({ parameter, key }) => ({
										parameter,
										key: key + base.string,
									})),
									representations: entry.fieldParameters.representations,
									loads: entry.fieldParameters.loads.map((load) => ({ ...load })),
								},
					resultFields:
						entry.resultFields === undefined
							? undefined
							: {
									keys: entry.resultFields.keys.map((key) => key + base.string),
									storage: copyRecordStorage(entry.resultFields.storage),
									allocationIps: [...entry.resultFields.allocationIps],
									...(entry.resultFields.shapes === undefined
										? {}
										: { shapes: entry.resultFields.shapes.map((shape) => [...shape]) }),
									...(entry.resultFields.escapes === undefined
										? {}
										: { escapes: true as const }),
									...(entry.resultFields.forwards === undefined
										? {}
										: {
												forwards: entry.resultFields.forwards.map((forward) => ({
													callIp: forward.callIp,
													functionIndex: forward.functionIndex + base.function,
												})),
											}),
								},
					...(entry.recordParameters === undefined
						? {}
						: {
								recordParameters: entry.recordParameters.map((parameter) => ({
									index: parameter.index,
									storage: copyRecordStorage(parameter.storage),
									keys: parameter.keys.map((key) => key + base.string),
									...(parameter.shapes === undefined
										? {}
										: { shapes: parameter.shapes.map((shape) => [...shape]) }),
									...copyRecordUses(parameter),
								})),
							}),
					argumentRepresentations: entry.argumentRepresentations?.slice(),
					instructionFacts: entry.instructionFacts?.map((input) => ({
						...input,
						masks: [...input.masks] as typeof input.masks,
					})),
					constantBooleans: entry.constantBooleans?.map((constant) => ({ ...constant })),
					registerRepresentations: [...entry.registerRepresentations],
					gc: {
						safepoints: entry.gc.safepoints.map((safepoint) => ({
							kind: safepoint.kind,
							instructionIp: safepoint.instructionIp,
							rootRegisters: [...safepoint.rootRegisters],
							incomingRootRegisters: [...safepoint.incomingRootRegisters],
							outgoingRootRegisters: [...safepoint.outgoingRootRegisters],
						})),
					},
				})),
				literalSwitches: native.literalSwitches?.map((site) =>
					site.kind === "string"
						? {
								...site,
								cases: site.cases.map((label) => ({
									...label,
									stringIndex: label.stringIndex + base.string,
								})),
							}
						: { ...site, cases: site.cases.map((label) => ({ ...label })) },
				),
				fieldCalls: native.fieldCalls?.map((site) => ({
					...site,
					entries: site.entries.map((entry) => ({
						...entry,
						functionIndex: entry.functionIndex + base.function,
					})),
				})),
				recordCalls: native.recordCalls?.map((site) => ({
					callIp: site.callIp,
					...copyRecordUses(site),
				})),
				recordObjects: native.recordObjects?.map((site) => ({
					allocationIp: site.allocationIp,
					storage: copyRecordStorage(site.storage),
					...copyRecordUses(site),
				})),
				gc: {
					safepoints: native.gc.safepoints.map((safepoint) => ({
						kind: safepoint.kind,
						instructionIp: safepoint.instructionIp,
						rootRegisters: [...safepoint.rootRegisters],
						incomingRootRegisters: [...safepoint.incomingRootRegisters],
						outgoingRootRegisters: [...safepoint.outgoingRootRegisters],
					})),
				},
				instructions: native.instructions.map((plan) =>
					cloneNativeInstructionPlan(plan, base),
				),
				specializations: native.specializations.map((region) =>
					cloneRegion(region, base),
				),
				regionActions: native.regionActions.map((action) => ({ ...action })),
				compilerSiteIds: native.compilerSiteIds ? [...native.compilerSiteIds] : undefined,
			})),
		);
	}

	mergedRuntime.functionCount = mergedRuntime.functions.length;
	const merged: ProgramImage = {
		runtime: mergedRuntime,
		native: {
			semanticProtectors,
			functions: mergedNativeFunctions,
			...(classLayouts.length === 0 ? {} : { classLayouts }),
		},
		diagnostics: {},
	};
	return { image: merged, functionBases };
}

import {
	builtinCallbackInvocation,
	builtinNormalResultCallability,
	builtinNormalResultProjection,
} from "../shared/builtin-registry.ts";
import {
	COMPILER_VALUE_KIND_OBJECT,
	COMPILER_VALUE_KIND_TOP,
} from "../shared/compiler-value-kinds.ts";
import {
	coreBuiltinCallbackInvocation,
	coreDirectPrimordial,
	coreInstructionPrimordial,
	coreKnownBuiltinOnlyObservesOperands,
} from "./core-builtin-effects.ts";
import { coreBuiltinCallInput } from "./core-builtin-result-projections.ts";
import type { CoreCallGraph } from "./core-call-graph.ts";
import {
	CORE_CALLEE_TARGET_CAP,
	CORE_CALLEE_TARGETS_BOTTOM,
	CORE_CALLEE_TARGETS_NON_CALLABLE,
	CORE_CALLEE_TARGETS_ANY_SCRIPT,
	CORE_CALLEE_TARGETS_OPAQUE,
	CORE_CALLEE_TARGETS_OPEN,
	CORE_CALLEE_TARGETS_CALLABLE,
	CORE_CALLEE_TARGETS_NATIVE_CALLABLE,
	coreCalleeTargetsFunction,
	coreCalleeTargetsIsBottom,
	coreCalleeTargetsCallability,
	coreCalleeTargetsAreOpen,
	coreCalleeTargetsEqual,
	joinCoreCalleeTargets,
} from "./core-callee-targets.ts";
import type { CoreCalleeTargets } from "./core-callee-targets.ts";
import { coreClosedCapturedValueSlots } from "./core-compilation.ts";
import type { CoreCompilationContext } from "./core-compilation.ts";
import {
	buildCoreControlFlow,
	coreCanonicalValueRoots,
	coreValueControlFlowUseMask,
} from "./core-ir-control-flow.ts";
import type { CoreControlFlow } from "./core-ir-control-flow.ts";
import type { CoreLocalCallSite } from "./core-ir-interprocedural-flow.ts";
import { analyzeCoreInterproceduralValueFlow } from "./core-ir-interprocedural-flow.ts";
import { coreInstructionEffects } from "./core-ir-opcodes.ts";
import type {
	CoreBlockId,
	CoreFunctionId,
	CoreInstructionId,
	CoreOpcodeId,
	CoreOpcodeDescriptor,
	CoreValueId,
} from "./core-ir.ts";
import { coreFunctionId, coreInstructionId, coreOpcodeId } from "./core-ir.ts";
import { coreNativeInvocation } from "./core-native-invocations.ts";
import * as Op from "./core-opcode-ids.ts";
import {
	CORE_TARGET_FACT_ANY_SCRIPT,
	CORE_TARGET_FACT_NON_CALLABLE,
	CORE_TARGET_FACT_OPAQUE,
	coreProgramFlowHasTargetFact,
	coreProgramFlowTargetFacts,
} from "./core-program-flow-support.ts";
import type {
	CoreTargetFactPort,
	CoreTargetFactProofs,
	CoreTargetLocalFactPort,
} from "./core-program-flow-support.ts";
import { CoreProgramFlowEngine } from "./core-program-flow.ts";
import type {
	CoreProgramFlowCallTargetSemantics,
	CoreProgramFlowCallTargetState,
	CoreProgramFlowCallTargetStatistics,
	CoreProgramFlowLocalTransfers,
} from "./core-program-flow.ts";
import {
	coreRecordFieldReads,
	coreReturnedRecordKinds,
	coreRecordAccessProducerFields,
	coreRecordAccessInitialFields,
	coreRecordFieldReadCalleeTargets,
	joinCoreRecordValueKinds,
	sameCoreRecordValueKind,
} from "./core-record-value-kinds.ts";
import type { CoreRecordValueKind } from "./core-record-value-kinds.ts";
import type { CoreFunctionStore, CoreProgram } from "./core-store.ts";

type CoreCellId = number;
type CoreFunctionPropertyId = number;

class CoreGraphIdentityTable {
	readonly #ids: Map<number, Map<number, Map<number, number>>>;
	#next: number;
	#parameters?: Map<number, { functionId: CoreFunctionId; index: number }>;
	/**
	 * CommonJS modules whose wrapper alone can write `module.exports`, by wrapper and
	 * by module id. The solver binds them with the closed cells, before any local
	 * analysis runs.
	 */
	commonJsExports: ReadonlyMap<CoreFunctionId, CoreCommonJsModuleExports> = new Map();
	commonJsExportModules: ReadonlySet<number> = new Set();

	constructor(previous?: CoreGraphIdentityTable) {
		const previousIds = previous === undefined ? [] : [...previous.#ids];
		this.#ids = new Map(
			previousIds.map(
				([kind, byLeft]) =>
					[
						kind,
						new Map(
							[...byLeft].map(([left, byRight]) => [left, new Map(byRight)] as const),
						),
					] as const,
			),
		);
		this.#next = previous === undefined ? 0 : previous.#next;
	}

	parameter(cell: number): { functionId: CoreFunctionId; index: number } | undefined {
		if (this.#parameters === undefined) {
			this.#parameters = new Map();
			for (const [id, slots] of this.#ids.get(4) ?? [])
				for (const [index, cell] of slots)
					this.#parameters.set(cell, { functionId: id as CoreFunctionId, index });
		}
		return this.#parameters.get(cell);
	}

	intern(kind: number, left: number, right: number): number {
		const byLeft = this.#ids.get(kind) ?? new Map<number, Map<number, number>>();
		const byRight = byLeft.get(left) ?? new Map<number, number>();
		const existing = byRight.get(right);
		if (existing !== undefined) return existing;
		const id = this.#next++;
		byRight.set(right, id);
		byLeft.set(left, byRight);
		this.#ids.set(kind, byLeft);
		if (kind === 4)
			this.#parameters?.set(id, { functionId: left as CoreFunctionId, index: right });
		return id;
	}
}

export interface CoreIndexedCallSite extends CoreLocalCallSite {
	readonly targets: CoreCalleeTargets;
	readonly open: boolean;
}

interface CoreLocalCallTargets {
	readonly function: CoreFunctionId;
	readonly bodyVersion: number;
	readonly cfgVersion: number;
	readonly exceptionFlowVersion: number;
	readonly memoryEffectsVersion: number;
	readonly callsVersion: number;
	readonly values: ReadonlyArray<CoreCalleeTargets>;
	readonly returnTargets: CoreCalleeTargets;
	readonly returnRecord?: CoreRecordValueKind;
	readonly returnInputs: ReadonlyMap<CoreFunctionId, CoreCalleeTargets>;
	readonly sites: ReadonlyArray<CoreIndexedCallSite>;
	readonly invocationDependencies: ReadonlyArray<CoreCalleeTargets>;
	readonly publishedFunctions: ReadonlyArray<CoreFunctionId>;
	readonly cellInputs: ReadonlyMap<CoreCellId, CoreCalleeTargets>;
	readonly cellWrites: ReadonlyMap<CoreCellId, CoreCalleeTargets>;
	readonly propertyInputs: ReadonlyMap<CoreFunctionPropertyId, CoreCalleeTargets>;
	readonly globalWrites: ReadonlyMap<number, CoreCalleeTargets>;
}

export type CoreCallGraphStatistics = CoreProgramFlowCallTargetStatistics;

export interface CoreCallGraphIndex {
	readonly sourceClosed: boolean;
	readonly statistics: CoreCallGraphStatistics;
	readonly changedCallSites: ReadonlyArray<CoreIndexedCallSite>;
	readonly changedCallers: ReadonlySet<CoreFunctionId>;
	readonly changedEdgeCallers: ReadonlySet<CoreFunctionId>;
	readonly graph: CoreCallGraph;
	targets(functionId: CoreFunctionId, value: CoreValueId): CoreCalleeTargets;
	returnTargets(functionId: CoreFunctionId): CoreCalleeTargets;
	publishedFunctions(functionId: CoreFunctionId): ReadonlyArray<CoreFunctionId>;
	builtinInvocationTargets(functionId: CoreFunctionId): ReadonlyArray<CoreCalleeTargets>;
	globalStoreTargets(slot: number): CoreCalleeTargets;
	site(
		functionId: CoreFunctionId,
		instruction: CoreInstructionId,
	): CoreIndexedCallSite | undefined;
	outgoing(functionId: CoreFunctionId): ReadonlyArray<CoreIndexedCallSite>;
}

function localTargetsAreCurrent(
	local: CoreLocalCallTargets | undefined,
	fn: CoreFunctionStore,
): boolean {
	return (
		local !== undefined &&
		local.bodyVersion === fn.version("body") &&
		local.cfgVersion === fn.version("cfg") &&
		local.exceptionFlowVersion === fn.version("exceptionFlow") &&
		(fn.handlerBlockCount === 0 ||
			local.memoryEffectsVersion === fn.version("memoryEffects")) &&
		local.callsVersion === fn.version("calls")
	);
}

const DEFINITELY_NON_CALLABLE_RESULTS = new Set<number>([
	Op.guardBoundFunction,
	Op.guardFunctionIndex,
	Op.guardBaseConstructorLayout,
	Op.createArgumentsObject,
	Op.createArray,
	Op.createArrayFromIterable,
	Op.createBigint,
	Op.createBoolean,
	Op.createF64,
	Op.createModuleNamespace,
	Op.createNull,
	Op.createNumber,
	Op.createObject,
	Op.createObjectShaped,
	Op.createPrivateName,
	Op.createPrivateNames,
	Op.createRestArguments,
	Op.createString,
	Op.createTemplateObject,
	Op.createUndefined,
	Op.instantiateLiteralTemplate,
]);

function globalCellId(identities: CoreGraphIdentityTable, index: number): CoreCellId {
	return identities.intern(0, 0, index);
}

function capturedCellId(
	identities: CoreGraphIdentityTable,
	owner: number,
	index: number,
): CoreCellId {
	return identities.intern(1, owner, index);
}

function globalPropertyCellId(
	identities: CoreGraphIdentityTable,
	stringIndex: number,
): CoreCellId {
	return identities.intern(3, 0, stringIndex);
}

// A parameter's targets join every visible caller's argument while its function stays private.
function parameterCellId(
	identities: CoreGraphIdentityTable,
	functionId: CoreFunctionId,
	index: number,
): CoreCellId {
	return identities.intern(4, functionId, index);
}

function functionPropertyId(
	identities: CoreGraphIdentityTable,
	functionId: CoreFunctionId,
	stringIndex: number,
): CoreFunctionPropertyId {
	return identities.intern(2, functionId, stringIndex);
}

// The value `require` returns for a CommonJS module: its `module.exports`.
function commonJsExportCellId(
	identities: CoreGraphIdentityTable,
	moduleId: number,
): CoreCellId {
	return identities.intern(5, 0, moduleId);
}

/** The module a `require` lowered to `__cjs_require(id)` evaluates. */
export function coreCommonJsRequiredModule(
	fn: CoreFunctionStore,
	call: CoreInstructionId,
): number | undefined {
	if (fn.instructionOpcode(call) !== Op.call) return undefined;
	const callee = movedValueDefinition(fn, instructionOperand(fn, call, 0));
	const id = movedValueDefinition(fn, instructionOperand(fn, call, 2));
	if (
		callee === undefined ||
		id === undefined ||
		fn.instructionOpcode(callee) !== Op.loadIntrinsic ||
		fn.instructionAttributes(callee).intrinsic !== "__cjs_require" ||
		fn.instructionOpcode(id) !== Op.createNumber
	)
		return undefined;
	const value = fn.instructionAttributes(id).value;
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
		? value
		: undefined;
}

function movedValueDefinition(
	fn: CoreFunctionStore,
	value: CoreValueId | undefined,
	seen = new Set<CoreValueId>(),
): CoreInstructionId | undefined {
	if (
		value === undefined ||
		seen.has(value) ||
		fn.kernel.valueDefinitionKind(value) !== 1
	)
		return undefined;
	seen.add(value);
	const definition = coreInstructionId(fn.kernel.valueDefinitionOwner(value));
	return fn.instructionOpcode(definition) === Op.move
		? movedValueDefinition(fn, instructionOperand(fn, definition, 0), seen)
		: definition;
}

interface CoreCommonJsModuleExports {
	readonly module: number;
	/** The wrapper's stores to `module.exports`. */
	readonly writes: ReadonlySet<CoreInstructionId>;
	/**
	 * A `require` can return the initial exports object: the wrapper may finish
	 * without a root write, or run code that can reach a `require` of this module
	 * before its first one.
	 */
	readonly initialObservable: boolean;
}

// A sloppy wrapper's arguments object and argument reads reach `module` without
// using the parameter value.
const ARGUMENT_ALIASING_OPCODES = [
	"callRestArguments",
	"constructRestArguments",
	"createArgumentsObject",
	"createRestArguments",
	"createRestArgumentsState",
	"loadArgument",
	"loadDynamicArgument",
	"loadStaticArgument",
] as const;

const commonJsExportScans = new WeakMap<
	CoreFunctionStore,
	{
		readonly bodyVersion: number;
		readonly cfgVersion: number;
		readonly exceptionFlowVersion: number;
		readonly scan: Omit<CoreCommonJsModuleExports, "module"> | undefined;
	}
>();

function stringConstantIs(program: CoreProgram, index: unknown, text: string): boolean {
	if (typeof index !== "number") return false;
	const units = program.stringConstants[index];
	return (
		units?.length === text.length &&
		units.every((unit, position) => unit === text.charCodeAt(position))
	);
}

// A static or constant-keyed property access named `exports`.
function accessesExports(
	program: CoreProgram,
	fn: CoreFunctionStore,
	instruction: CoreInstructionId,
): boolean {
	const opcode = fn.instructionOpcode(instruction) | 0;
	if (opcode === Op.loadPropertyStatic || opcode === Op.storePropertyStatic)
		return stringConstantIs(
			program,
			fn.instructionAttributes(instruction).stringIndex,
			"exports",
		);
	if (opcode !== Op.loadProperty && opcode !== Op.storeProperty) return false;
	const key = movedValueDefinition(fn, instructionOperand(fn, instruction, 1));
	return (
		key !== undefined &&
		fn.instructionOpcode(key) === Op.createString &&
		stringConstantIs(program, fn.instructionAttributes(key).stringIndex, "exports")
	);
}

function definesCommonJsModuleMetadata(
	program: CoreProgram,
	fn: CoreFunctionStore,
	instruction: CoreInstructionId,
): boolean {
	if (fn.instructionOpcode(instruction) !== Op.defineProperty) return false;
	const key = movedValueDefinition(fn, instructionOperand(fn, instruction, 1));
	if (key === undefined || fn.instructionOpcode(key) !== Op.createString) return false;
	const index = fn.instructionAttributes(key).stringIndex;
	return (
		stringConstantIs(program, index, "filename") || stringConstantIs(program, index, "id")
	);
}

// The value operand of a root write that `accessesExports` admitted.
function exportedValue(
	fn: CoreFunctionStore,
	write: CoreInstructionId,
): CoreValueId | undefined {
	return instructionOperand(
		fn,
		write,
		fn.instructionOpcode(write) === Op.storeProperty ? 2 : 1,
	);
}

/**
 * The runtime hands a CommonJS wrapper a fresh `module` object as its first
 * argument. While it stays local to the wrapper, its writes to `module.exports`
 * are the only values `require` can return besides the initial exports object.
 * Publishing the entry module on `require.main` escapes that object.
 */
function scanCommonJsModuleExports(
	program: CoreProgram,
	wrapper: CoreFunctionStore,
): Omit<CoreCommonJsModuleExports, "module"> | undefined {
	const cached = commonJsExportScans.get(wrapper);
	if (
		cached !== undefined &&
		!wrapper.hasActiveEditor &&
		cached.bodyVersion === wrapper.version("body") &&
		cached.cfgVersion === wrapper.version("cfg") &&
		cached.exceptionFlowVersion === wrapper.version("exceptionFlow")
	)
		return cached.scan;
	const scan = analyzeCommonJsModuleExports(program, wrapper);
	if (!wrapper.hasActiveEditor)
		commonJsExportScans.set(wrapper, {
			bodyVersion: wrapper.version("body"),
			cfgVersion: wrapper.version("cfg"),
			exceptionFlowVersion: wrapper.version("exceptionFlow"),
			scan,
		});
	return scan;
}

function analyzeCommonJsModuleExports(
	program: CoreProgram,
	wrapper: CoreFunctionStore,
): Omit<CoreCommonJsModuleExports, "module"> | undefined {
	if (
		wrapper.parameterCount < 1 ||
		wrapper
			.opcodeSites()
			.hasAny(ARGUMENT_ALIASING_OPCODES.map((name) => wrapper.registry.require(name).id))
	)
		return undefined;
	const kernel = wrapper.kernel;
	const moduleValues = new Set<CoreValueId>();
	const writes = new Set<CoreInstructionId>();
	const pending = [kernel.functionParameter(0)];
	while (pending.length > 0) {
		const value = pending.pop()!;
		if (moduleValues.has(value)) continue;
		moduleValues.add(value);
		if (kernel.valueHandlerUseCount(value) !== 0) return undefined;
		for (let use = kernel.valueFirstUse(value); use >= 0; use = kernel.useNext(use)) {
			if (kernel.useLive(use) === 0) continue;
			const instruction = coreInstructionId(kernel.useInstruction(use));
			if (wrapper.instructionCode(instruction) < 0) return undefined;
			const opcode = wrapper.instructionOpcode(instruction) | 0;
			const attributes = wrapper.instructionAttributes(instruction);
			if (opcode === Op.move) {
				pending.push(kernel.resultAt(kernel.instructionResultStart(instruction)));
			} else if (
				kernel.useOperand(use) === 0 &&
				(accessesExports(program, wrapper, instruction) ||
					definesCommonJsModuleMetadata(program, wrapper, instruction))
			) {
				if (opcode === Op.storePropertyStatic || opcode === Op.storeProperty)
					writes.add(instruction);
			} else if (
				!(
					opcode === Op.typeofCompare ||
					(opcode === Op.unary && attributes.operator === "typeof") ||
					(opcode === Op.binary &&
						(attributes.operator === "===" || attributes.operator === "!=="))
				)
			)
				return undefined;
		}
	}
	if (writes.size === 0) return undefined;
	return Object.freeze({
		writes,
		initialObservable: initialExportsObservable(program, wrapper, writes, moduleValues),
	});
}

/**
 * Whether a path from the wrapper's entry returns without a root write, or runs an
 * operation that can call user code before reaching one. Without either, every
 * `require` of the module, a circular one included, returns a root write's value.
 */
function initialExportsObservable(
	program: CoreProgram,
	wrapper: CoreFunctionStore,
	writes: ReadonlySet<CoreInstructionId>,
	moduleValues: ReadonlySet<CoreValueId>,
): boolean {
	const cfg = buildCoreControlFlow(program, wrapper.id, { exceptions: true });
	const visited = new Set<CoreBlockId>();
	const pending: Array<CoreBlockId> = [wrapper.entry];
	while (pending.length > 0) {
		const block = pending.pop()!;
		if (visited.has(block)) continue;
		visited.add(block);
		let written = false;
		for (
			let row = wrapper.blockFirstInstruction(block);
			row >= 0;
			row = wrapper.kernel.instructionNext(row as CoreInstructionId)
		) {
			const instruction = row as CoreInstructionId;
			if (writes.has(instruction)) {
				written = true;
				break;
			}
			if (wrapper.kernel.instructionOpcode(instruction) < 0) continue;
			const effects = coreInstructionEffects(wrapper, instruction);
			// The loader supplies an ordinary object with its own `exports` data property.
			const ownDataAccess =
				moduleValues.has(instructionOperand(wrapper, instruction, 0)!) &&
				(accessesExports(program, wrapper, instruction) ||
					definesCommonJsModuleMetadata(program, wrapper, instruction));
			if ((effects.callsUserCode || effects.maySuspend) && !ownDataAccess) return true;
		}
		// A handler of the writing block may run after an exception from before the write.
		if (written && wrapper.kernel.blockHandlerBlock(block) !== undefined) return true;
		if (written) continue;
		if (wrapper.instructionKind(wrapper.blockTerminator(block)) === "return") return true;
		for (const edge of cfg.successors[block] ?? []) pending.push(cfg.edges.to(edge));
	}
	return false;
}

function instructionOperand(
	fn: CoreFunctionStore,
	instruction: CoreInstructionId,
	operand: number,
): CoreValueId | undefined {
	return operand < fn.kernel.instructionOperandCount(instruction)
		? fn.kernel.operandAt(fn.kernel.instructionOperandStart(instruction) + operand)
		: undefined;
}

export function coreValueIsLoadedGlobalProperty(
	fn: CoreFunctionStore,
	value: CoreValueId,
	seen = new Set<CoreValueId>(),
): boolean {
	if (seen.has(value) || fn.kernel.valueDefinitionKind(value) !== 1) return false;
	seen.add(value);
	const definition = coreInstructionId(fn.kernel.valueDefinitionOwner(value));
	const opcode = fn.instructionOpcode(definition) | 0;
	if (opcode === Op.loadGlobalProperty) return true;
	if (opcode !== Op.move) return false;
	const input = instructionOperand(fn, definition, 0);
	return input !== undefined && coreValueIsLoadedGlobalProperty(fn, input, seen);
}

export function coreDirectCreatedFunction(
	fn: CoreFunctionStore,
	value: CoreValueId,
	seen = new Set<CoreValueId>(),
): CoreFunctionId | undefined {
	if (seen.has(value)) return undefined;
	seen.add(value);
	if (fn.kernel.valueDefinitionKind(value) !== 1) return undefined;
	const definition = coreInstructionId(fn.kernel.valueDefinitionOwner(value));
	const opcode = fn.instructionOpcode(definition) | 0;
	if (opcode === Op.move) {
		const input = instructionOperand(fn, definition, 0);
		return input === undefined ? undefined : coreDirectCreatedFunction(fn, input, seen);
	}
	if (opcode !== Op.createFunction) return undefined;
	const target = fn.instructionAttributes(definition).functionIndex;
	return typeof target === "number" && Number.isSafeInteger(target) && target >= 0
		? (target as CoreFunctionId)
		: undefined;
}

export function coreBuiltinCallbackOperation(
	fn: CoreFunctionStore,
	instruction: CoreInstructionId,
): string | undefined {
	const opcode = fn.instructionCode(instruction) | 0;
	if (opcode < 0) return undefined;
	const attributes = fn.kernel.instructionAttributes(instruction);
	const known = attributes.knownBuiltinCall as
		| { readonly operation?: unknown }
		| undefined;
	const operation =
		opcode === Op.callKnown
			? attributes.operation
			: opcode === Op.call && known !== undefined
				? known.operation
				: undefined;
	return typeof operation === "string" &&
		builtinCallbackInvocation(operation) !== undefined
		? operation
		: undefined;
}

export function coreDirectBuiltinCallbackTarget(
	fn: CoreFunctionStore,
	instruction: CoreInstructionId,
): CoreFunctionId | undefined {
	const operation = coreBuiltinCallbackOperation(fn, instruction);
	if (operation === undefined) return undefined;
	const descriptor = builtinCallbackInvocation(operation)!;
	const offset = fn.instructionOpcode(instruction) === Op.callKnown ? 1 : 2;
	const callback = instructionOperand(fn, instruction, offset + descriptor.argumentIndex);
	return callback === undefined ? undefined : coreDirectCreatedFunction(fn, callback);
}

function pushedClosureHint(
	program: CoreProgram,
	fn: CoreFunctionStore,
	capture: CoreInstructionId,
): ReadonlyArray<CoreFunctionId> {
	const { functionIndex, index } = fn.instructionAttributes(capture);
	if (typeof functionIndex !== "number" || functionIndex < 0) return [];
	const ownerId = coreFunctionId(functionIndex);
	if (!program.hasFunction(ownerId)) return [];
	const owner = program.function(ownerId);
	if (owner.instructionCapacity > 64) return [];
	const kernel = owner.kernel;
	let hint: CoreFunctionId | undefined;
	for (const store of owner
		.opcodeSites()
		.instructions([coreOpcodeId(Op.storeCaptured)])) {
		const slot = owner.instructionAttributes(store);
		if (slot.functionIndex !== functionIndex || slot.index !== index) continue;
		const array = instructionOperand(owner, store, 0)!;
		if (
			kernel.valueUseCount(array) > 16 ||
			kernel.valueDefinitionKind(array) !== 1 ||
			owner.instructionCode(coreInstructionId(kernel.valueDefinitionOwner(array))) !==
				Op.createArray
		)
			continue;
		for (let use = kernel.valueFirstUse(array); use >= 0; use = kernel.useNext(use)) {
			if (kernel.useOperand(use) !== 1) continue;
			const call = coreInstructionId(kernel.useInstruction(use));
			if (
				owner.instructionCode(call) !== Op.call ||
				kernel.instructionOperandCount(call) !== 3
			)
				continue;
			const known = owner.instructionAttributes(call).knownBuiltinCall as
				| { readonly operation?: unknown }
				| undefined;
			if (known?.operation !== "Array.prototype.push") continue;
			const target = coreDirectCreatedFunction(
				owner,
				instructionOperand(owner, call, 2)!,
			);
			if (target === undefined) continue;
			if (hint !== undefined && hint !== target) return [];
			hint = target;
		}
	}
	return hint === undefined ? [] : [hint];
}

/**
 * Element producers nominate functions for an identity guard at the call site.
 * The loaded callee and its own environment remain authoritative after mutation.
 */
export function coreElementFunctionHints(
	program: CoreProgram,
	fn: CoreFunctionStore,
	callee: CoreValueId,
	inLoop: boolean,
): ReadonlyArray<CoreFunctionId> {
	const definition = (value: CoreValueId): CoreInstructionId | undefined => {
		for (let depth = 0; depth < 8; depth++) {
			if (fn.kernel.valueDefinitionKind(value) !== 1) return undefined;
			const instruction = coreInstructionId(fn.kernel.valueDefinitionOwner(value));
			if (fn.instructionOpcode(instruction) !== Op.move) return instruction;
			value = instructionOperand(fn, instruction, 0)!;
		}
		return undefined;
	};
	const load = definition(callee);
	if (load === undefined || fn.instructionOpcode(load) !== Op.loadProperty) return [];
	const factory = definition(instructionOperand(fn, load, 0)!);
	if (factory === undefined) return [];
	if (fn.instructionOpcode(factory) === Op.loadCaptured)
		return inLoop ? pushedClosureHint(program, fn, factory) : [];
	if (fn.instructionOpcode(factory) !== Op.call) return [];
	const method = definition(instructionOperand(fn, factory, 0)!);
	if (method === undefined || fn.instructionOpcode(method) !== Op.loadPropertyStatic)
		return [];
	const units =
		program.stringConstants[fn.instructionAttributes(method).stringIndex as number];
	if (units === undefined || units.length > 4) return [];
	const name = String.fromCharCode(...units);
	const mapperPosition = name === "from" ? 3 : name === "map" ? 2 : undefined;
	if (mapperPosition === undefined) return [];
	const mapperValue = instructionOperand(fn, factory, mapperPosition);
	const mapper =
		mapperValue === undefined ? undefined : coreDirectCreatedFunction(fn, mapperValue);
	if (mapper === undefined || !program.hasFunction(mapper)) return [];
	const callback = program.function(mapper);
	if (callback.liveStorageCounts().instructions > 256) return [];
	const targets = new Set<CoreFunctionId>();
	for (const block of callback.blockIds()) {
		const instruction = callback.blockTerminator(block);
		if (callback.instructionKind(instruction) !== "return") continue;
		const target = coreDirectCreatedFunction(
			callback,
			instructionOperand(callback, instruction, 0)!,
		);
		if (target !== undefined) targets.add(target);
		if (targets.size > CORE_CALLEE_TARGET_CAP) return [];
	}
	return [...targets].sort((left, right) => left - right);
}

function builtinResultTargets(
	fn: CoreFunctionStore,
	instruction: CoreInstructionId,
	inputTargets: (input: CoreValueId) => CoreCalleeTargets | undefined,
): CoreCalleeTargets | undefined {
	const opcode = fn.instructionOpcode(instruction) | 0;
	const attributes = fn.instructionAttributes(instruction);
	const transfer = fn.registry.byId(fn.instructionOpcode(instruction)).callTransfer;
	let operation: string | undefined;
	if (opcode === Op.callKnown && typeof attributes.operation === "string")
		operation = attributes.operation;
	else if (transfer !== undefined) {
		const callee = instructionOperand(fn, instruction, transfer.calleeOperand);
		if (callee !== undefined) operation = coreDirectPrimordial(fn, callee)?.[0];
	}
	if (operation === undefined) return undefined;
	const construct = attributes.construct || transfer?.invocation === "construct";
	if (construct && operation !== "Function" && operation !== "Proxy") return undefined;
	const callability = builtinNormalResultCallability(operation);
	if (callability !== undefined)
		return callability ? CORE_CALLEE_TARGETS_CALLABLE : CORE_CALLEE_TARGETS_NON_CALLABLE;
	if (opcode !== Op.callKnown && opcode !== Op.call && opcode !== Op.construct)
		return undefined;
	const offset = opcode === Op.call ? 1 : 0;
	if (construct && operation === "Proxy") {
		const input = coreBuiltinCallInput(fn, instruction, 1 + offset);
		if (input?.input === undefined) return undefined;
		const targets = inputTargets(input.input);
		if (targets === undefined || coreCalleeTargetsIsBottom(targets)) return targets;
		const callable = coreCalleeTargetsCallability(targets);
		// Traps and revocation prevent forwarding the target's invocation identity.
		return callable === undefined
			? undefined
			: callable
				? CORE_CALLEE_TARGETS_CALLABLE
				: CORE_CALLEE_TARGETS_NON_CALLABLE;
	}
	if (construct) return undefined;
	const projection = builtinNormalResultProjection(operation);
	if (projection === undefined) return undefined;
	const index = projection.kind === "receiver" ? 0 : projection.index + 1;
	const input = coreBuiltinCallInput(fn, instruction, index + offset);
	if (input === undefined) return undefined;
	if (input.input === undefined) return CORE_CALLEE_TARGETS_NON_CALLABLE;
	const targets = inputTargets(input.input);
	if (
		targets !== undefined &&
		projection.identityKinds !== undefined &&
		(projection.identityKinds & COMPILER_VALUE_KIND_OBJECT) === 0
	)
		return CORE_CALLEE_TARGETS_NON_CALLABLE;
	return targets;
}

function directStringIndex(
	fn: CoreFunctionStore,
	value: CoreValueId,
): number | undefined {
	if (fn.kernel.valueDefinitionKind(value) !== 1) return undefined;
	const definition = coreInstructionId(fn.kernel.valueDefinitionOwner(value));
	if (fn.instructionOpcode(definition) !== Op.createString) return undefined;
	const index = fn.instructionAttributes(definition).stringIndex;
	return typeof index === "number" && Number.isSafeInteger(index) && index >= 0
		? index
		: undefined;
}

/** The initializer of `stringIndex` when `value` is an object literal created in `fn`. */
function literalFieldInitializer(
	fn: CoreFunctionStore,
	value: CoreValueId,
	stringIndex: number,
): CoreValueId | undefined {
	for (;;) {
		if (fn.kernel.valueDefinitionKind(value) !== 1) return undefined;
		const definition = coreInstructionId(fn.kernel.valueDefinitionOwner(value));
		const opcode = fn.instructionOpcode(definition) | 0;
		if (opcode === Op.move) {
			const input = instructionOperand(fn, definition, 0);
			if (input === undefined) return undefined;
			value = input;
			continue;
		}
		if (opcode !== Op.createObjectShaped) return undefined;
		const keys = fn.instructionAttributes(definition).keyStringIndices;
		const slot = Array.isArray(keys) ? keys.indexOf(stringIndex) : -1;
		return slot < 0 ? undefined : instructionOperand(fn, definition, slot);
	}
}

function directNumberIndex(
	fn: CoreFunctionStore,
	value: CoreValueId,
	seen = new Set<CoreValueId>(),
): number | undefined {
	if (seen.has(value) || fn.kernel.valueDefinitionKind(value) !== 1) return undefined;
	seen.add(value);
	const definition = coreInstructionId(fn.kernel.valueDefinitionOwner(value));
	const opcode = fn.instructionOpcode(definition) | 0;
	if (opcode === Op.move) {
		const input = instructionOperand(fn, definition, 0);
		return input === undefined ? undefined : directNumberIndex(fn, input, seen);
	}
	if (opcode !== Op.createNumber && opcode !== Op.createF64) return undefined;
	const constant = fn.instructionAttributes(definition).value;
	return typeof constant === "number" && Number.isSafeInteger(constant)
		? constant
		: undefined;
}

function privateArrayIndexIsInBounds(
	fn: CoreFunctionStore,
	value: CoreValueId,
	length: number,
): boolean {
	const constant = directNumberIndex(fn, value);
	if (constant !== undefined) return constant >= 0 && constant < length;
	if ((length & (length - 1)) !== 0 || fn.kernel.valueDefinitionKind(value) !== 1)
		return false;
	const definition = coreInstructionId(fn.kernel.valueDefinitionOwner(value));
	if (
		fn.instructionOpcode(definition) !== Op.binary ||
		fn.instructionAttributes(definition).operator !== "&"
	)
		return false;
	const left = instructionOperand(fn, definition, 0);
	const right = instructionOperand(fn, definition, 1);
	if (left === undefined || right === undefined) return false;
	// Bitwise AND with a Number constant either returns an int32 or throws before the read.
	return (
		directNumberIndex(fn, left) === length - 1 ||
		directNumberIndex(fn, right) === length - 1
	);
}

function instructionDominatesInstruction(
	fn: CoreFunctionStore,
	cfg: CoreControlFlow,
	dominator: CoreInstructionId,
	instruction: CoreInstructionId,
): boolean {
	const dominatorBlock = fn.instructionBlock(dominator);
	const instructionBlock = fn.instructionBlock(instruction);
	if (dominatorBlock !== instructionBlock) {
		return cfg.dominates(dominatorBlock, instructionBlock);
	}
	for (
		let cursor = fn.kernel.blockFirstInstruction(dominatorBlock);
		cursor >= 0;
		cursor = fn.kernel.instructionNext(coreInstructionId(cursor))
	) {
		if (cursor === dominator) return true;
		if (cursor === instruction) return false;
	}
	return false;
}

function privateArrayLoadInputs(
	program: CoreProgram,
	fn: CoreFunctionStore,
	cfg: CoreControlFlow,
	localTransfers: CoreProgramFlowLocalTransfers,
): ReadonlyMap<CoreInstructionId, ReadonlyArray<CoreValueId>> {
	let roots: ReadonlyMap<CoreValueId, CoreValueId> | undefined;
	const root = (value: CoreValueId): CoreValueId => {
		roots ??= coreCanonicalValueRoots(fn, cfg);
		return roots.get(value) ?? value;
	};
	interface Candidate {
		readonly length: number;
		readonly definitions: Map<number, CoreInstructionId>;
		readonly loads: Array<CoreInstructionId>;
		readonly receiverCalls: Array<CoreInstructionId>;
		invalid: boolean;
	}
	const candidates = new Map<CoreValueId, Candidate>();
	for (let index = 0; index < localTransfers.operationCount; index++) {
		const instruction = localTransfers.operationAt(index);
		if (
			fn.instructionOpcode(instruction) !== Op.createArray ||
			fn.kernel.instructionResultCount(instruction) !== 1
		)
			continue;
		const length = fn.instructionAttributes(instruction).length;
		if (
			typeof length !== "number" ||
			!Number.isSafeInteger(length) ||
			length < 2 ||
			length > CORE_CALLEE_TARGET_CAP
		)
			continue;
		const value = fn.kernel.resultAt(fn.kernel.instructionResultStart(instruction));
		candidates.set(root(value), {
			length,
			definitions: new Map(),
			loads: [],
			receiverCalls: [],
			invalid: false,
		});
	}
	if (candidates.size === 0) return new Map();
	const edgeUses = coreValueControlFlowUseMask(fn);
	for (let valueIndex = 0; valueIndex < fn.valueCapacity; valueIndex++) {
		const value = valueIndex as CoreValueId;
		if (!fn.isValueLive(value) || edgeUses[value] === 0) continue;
		const candidate = candidates.get(root(value));
		if (candidate !== undefined) candidate.invalid = true;
	}

	for (let index = 0; index < localTransfers.operationCount; index++) {
		const instruction = localTransfers.operationAt(index);
		const opcode = fn.instructionOpcode(instruction) | 0;
		const operandStart = fn.kernel.instructionOperandStart(instruction);
		const operandCount = fn.kernel.instructionOperandCount(instruction);
		for (let position = 0; position < operandCount; position++) {
			const candidate = candidates.get(
				root(fn.kernel.operandAt(operandStart + position)),
			);
			if (candidate === undefined || candidate.invalid) continue;
			if (
				position === 0 &&
				(opcode === Op.move || opcode === Op.rootUse || opcode === Op.throwIfTdz)
			)
				continue;
			if (position === 0 && opcode === Op.defineProperty && operandCount === 3) {
				const key = directNumberIndex(fn, fn.kernel.operandAt(operandStart + 1));
				if (
					key === undefined ||
					key < 0 ||
					key >= candidate.length ||
					candidate.definitions.has(key)
				) {
					candidate.invalid = true;
					continue;
				}
				candidate.definitions.set(key, instruction);
				continue;
			}
			if (position === 0 && opcode === Op.loadProperty && operandCount === 2) {
				if (
					!privateArrayIndexIsInBounds(
						fn,
						fn.kernel.operandAt(operandStart + 1),
						candidate.length,
					)
				) {
					candidate.invalid = true;
					continue;
				}
				candidate.loads.push(instruction);
				continue;
			}
			if (position === 1 && opcode === Op.call) {
				candidate.receiverCalls.push(instruction);
				continue;
			}
			candidate.invalid = true;
		}
	}

	const result = new Map<CoreInstructionId, ReadonlyArray<CoreValueId>>();
	for (const candidate of candidates.values()) {
		if (
			candidate.invalid ||
			candidate.definitions.size !== candidate.length ||
			candidate.loads.length === 0
		)
			continue;
		if (
			candidate.loads.some((load) =>
				[...candidate.definitions.values()].some(
					(definition) => !instructionDominatesInstruction(fn, cfg, definition, load),
				),
			)
		)
			continue;
		const loadResults = new Set(
			candidate.loads.map((load) =>
				root(fn.kernel.resultAt(fn.kernel.instructionResultStart(load))),
			),
		);
		if (
			candidate.receiverCalls.some((call) => {
				const callee = instructionOperand(fn, call, 0);
				return callee === undefined || !loadResults.has(root(callee));
			})
		)
			continue;
		const inputs = [...candidate.definitions.values()].map((instruction) =>
			fn.kernel.operandAt(fn.kernel.instructionOperandStart(instruction) + 2),
		);
		// A method call exposes the array as this unless every loaded function ignores its receiver.
		if (
			candidate.receiverCalls.length > 0 &&
			!inputs.every((value) => {
				const target = coreDirectCreatedFunction(fn, value);
				return (
					target !== undefined &&
					program.hasFunction(target) &&
					program.function(target).metadata.lexicalThis
				);
			})
		)
			continue;
		for (const load of candidate.loads) result.set(load, inputs);
	}
	return result;
}

function collectKnownFunctionProperties(
	fn: CoreFunctionStore,
	functionCapacity: number,
	localTransfers: CoreProgramFlowLocalTransfers,
	identities: CoreGraphIdentityTable,
): ReadonlyMap<CoreFunctionPropertyId, CoreCalleeTargets> {
	const globalSlots = new Map<number, CoreCalleeTargets>();
	const globalProperties = new Map<number, CoreCalleeTargets>();
	for (let index = 0; index < localTransfers.operationCount; index++) {
		const instruction = localTransfers.operationAt(index);
		const opcode = fn.instructionOpcode(instruction) | 0;
		if (opcode !== Op.storeGlobal && opcode !== Op.storeGlobalProperty) continue;
		const value = instructionOperand(fn, instruction, 0);
		if (value === undefined) continue;
		const target = coreDirectCreatedFunction(fn, value);
		if (target === undefined || target >= functionCapacity) continue;
		const attributes = fn.instructionAttributes(instruction);
		const key = opcode === Op.storeGlobal ? attributes.index : attributes.nameStringIndex;
		if (typeof key !== "number") continue;
		const destinations = opcode === Op.storeGlobal ? globalSlots : globalProperties;
		destinations.set(
			key,
			joinCoreCalleeTargets(
				destinations.get(key) ?? CORE_CALLEE_TARGETS_BOTTOM,
				coreCalleeTargetsFunction(target),
			),
		);
	}
	const localTargets = (
		value: CoreValueId,
		seen = new Set<CoreValueId>(),
	): CoreCalleeTargets => {
		if (seen.has(value)) return CORE_CALLEE_TARGETS_BOTTOM;
		seen.add(value);
		const direct = coreDirectCreatedFunction(fn, value);
		if (direct !== undefined && direct < functionCapacity) {
			return coreCalleeTargetsFunction(direct);
		}
		if (fn.kernel.valueDefinitionKind(value) !== 1) return CORE_CALLEE_TARGETS_BOTTOM;
		const definition = coreInstructionId(fn.kernel.valueDefinitionOwner(value));
		const opcode = fn.instructionOpcode(definition) | 0;
		if (opcode === Op.move) {
			const input = instructionOperand(fn, definition, 0);
			return input === undefined ? CORE_CALLEE_TARGETS_BOTTOM : localTargets(input, seen);
		}
		const attributes = fn.instructionAttributes(definition);
		if (opcode === Op.loadGlobal && typeof attributes.index === "number") {
			return globalSlots.get(attributes.index) ?? CORE_CALLEE_TARGETS_BOTTOM;
		}
		if (
			opcode === Op.loadGlobalProperty &&
			typeof attributes.nameStringIndex === "number"
		) {
			return (
				globalProperties.get(attributes.nameStringIndex) ?? CORE_CALLEE_TARGETS_BOTTOM
			);
		}
		return CORE_CALLEE_TARGETS_BOTTOM;
	};
	const properties = new Map<CoreFunctionPropertyId, CoreCalleeTargets>();
	for (let index = 0; index < localTransfers.propertyDefinitionCount; index++) {
		const instruction = localTransfers.propertyDefinitionAt(index);
		const opcode = fn.instructionOpcode(instruction) | 0;
		const receiver = instructionOperand(fn, instruction, 0);
		const key =
			opcode === Op.defineProperty ? instructionOperand(fn, instruction, 1) : undefined;
		const value = instructionOperand(
			fn,
			instruction,
			opcode === Op.defineProperty ? 2 : 1,
		);
		const stringIndex =
			opcode === Op.defineProperty
				? key === undefined
					? undefined
					: directStringIndex(fn, key)
				: fn.instructionAttributes(instruction).stringIndex;
		if (
			receiver === undefined ||
			value === undefined ||
			typeof stringIndex !== "number"
		) {
			continue;
		}
		const receiverTargets = localTargets(receiver);
		const valueTargets = localTargets(value);
		if (coreCalleeTargetsIsBottom(valueTargets)) continue;
		for (const receiverFunction of receiverTargets.functions) {
			const property = functionPropertyId(identities, receiverFunction, stringIndex);
			properties.set(
				property,
				joinCoreCalleeTargets(
					properties.get(property) ?? CORE_CALLEE_TARGETS_BOTTOM,
					valueTargets,
				),
			);
		}
	}
	return properties;
}

function rawInstructionCellId(
	fn: CoreFunctionStore,
	instruction: CoreInstructionId,
	identities: CoreGraphIdentityTable,
): CoreCellId | undefined {
	const opcode = fn.instructionOpcode(instruction) | 0;
	const attributes = fn.instructionAttributes(instruction);
	let id: CoreCellId | undefined;
	if (opcode === Op.loadGlobal || opcode === Op.storeGlobal) {
		const index = attributes.index;
		if (typeof index === "number") id = globalCellId(identities, index);
	} else if (opcode === Op.loadGlobalProperty || opcode === Op.storeGlobalProperty) {
		const stringIndex = attributes.nameStringIndex;
		if (typeof stringIndex === "number") {
			id = globalPropertyCellId(identities, stringIndex);
		}
	} else if (opcode === Op.loadCaptured || opcode === Op.storeCaptured) {
		const owner = attributes.functionIndex;
		const index = attributes.index;
		if (typeof owner === "number" && typeof index === "number") {
			id = capturedCellId(identities, owner, index);
		}
	}
	return id;
}

interface CoreFunctionCellAccesses {
	readonly reads: ReadonlySet<CoreCellId>;
	readonly writes: ReadonlySet<CoreCellId>;
	readonly closes: ReadonlySet<CoreCellId>;
}

function collectFunctionCellAccesses(
	program: CoreProgram,
	fn: CoreFunctionStore,
	localTransfers: CoreProgramFlowLocalTransfers,
	identities: CoreGraphIdentityTable,
): CoreFunctionCellAccesses {
	const reads = new Set<CoreCellId>();
	const writes = new Set<CoreCellId>();
	for (let index = 0; index < localTransfers.cellAccessCount; index++) {
		const instruction = localTransfers.cellAccessAt(index);
		const id = rawInstructionCellId(fn, instruction, identities);
		if (id === undefined) continue;
		const opcode = fn.instructionOpcode(instruction) | 0;
		if (
			opcode === Op.loadGlobal ||
			opcode === Op.loadGlobalProperty ||
			opcode === Op.loadCaptured
		) {
			reads.add(id);
		} else {
			writes.add(id);
			// Publication depends on whether all writers still fit the tracked identity set.
			if (opcode === Op.storeGlobal || opcode === Op.storeCaptured) reads.add(id);
		}
	}
	for (let index = 0; index < fn.parameterCount; index++)
		reads.add(parameterCellId(identities, fn.id, index));
	// The runtime invokes entry bodies it creates itself; a created closure's callers are visible.
	const closes = new Set<CoreCellId>();
	for (let index = 0; index < localTransfers.operationCount; index++) {
		const instruction = localTransfers.operationAt(index);
		const required = coreCommonJsRequiredModule(fn, instruction);
		if (required !== undefined) reads.add(commonJsExportCellId(identities, required));
		if (fn.instructionOpcode(instruction) !== Op.createFunction) continue;
		const target = fn.instructionAttributes(instruction).functionIndex;
		if (typeof target !== "number" || !program.hasFunction(target as CoreFunctionId))
			continue;
		const created = program.function(target as CoreFunctionId);
		for (let parameter = 0; parameter < created.parameterCount; parameter++)
			closes.add(parameterCellId(identities, created.id, parameter));
	}
	return Object.freeze({ reads, writes, closes });
}

function instructionCellId(
	fn: CoreFunctionStore,
	instruction: CoreInstructionId,
	trackedCells: ReadonlySet<CoreCellId>,
	identities: CoreGraphIdentityTable,
): CoreCellId | undefined {
	const id = rawInstructionCellId(fn, instruction, identities);
	return id !== undefined && trackedCells.has(id) ? id : undefined;
}

function callTargetReturnedRecord(
	fn: CoreFunctionStore,
	instruction: CoreInstructionId,
	inputTargets: (value: CoreValueId) => CoreCalleeTargets,
	returnSummary: (
		id: CoreFunctionId,
	) => { readonly returnRecord?: CoreRecordValueKind } | undefined,
): CoreRecordValueKind {
	const transfer = fn.registry.byId(fn.instructionOpcode(instruction)).callTransfer;
	if (transfer === undefined) return undefined;
	const callee = instructionOperand(fn, instruction, transfer.calleeOperand);
	if (callee === undefined) return undefined;
	const targets = inputTargets(callee);
	if (coreCalleeTargetsIsBottom(targets)) return null;
	if (targets.opaque || targets.anyScript || targets.functions.length === 0)
		return undefined;
	let result: CoreRecordValueKind = null;
	for (const target of targets.functions) {
		const summary = returnSummary(target);
		result = joinCoreRecordValueKinds(
			result,
			summary === undefined ? null : summary.returnRecord,
		);
		if (result === undefined) break;
	}
	return result;
}

function observesTargetIdentity(
	fn: CoreFunctionStore,
	instruction: CoreInstructionId,
	descriptor: CoreOpcodeDescriptor,
): boolean {
	const opcode = descriptor.id | 0;
	if (
		descriptor.observesOperands ||
		opcode === Op.guardFunctionIndex ||
		opcode === Op.guardBaseConstructorLayout
	)
		return true;
	if (opcode === Op.callKnown)
		return coreKnownBuiltinOnlyObservesOperands(fn, instruction);
	if (opcode !== Op.unary && opcode !== Op.binary) return false;
	const operator = fn.instructionAttributes(instruction).operator;
	return opcode === Op.unary
		? operator === "typeof" || operator === "!"
		: operator === "===" || operator === "!==";
}

function visitTargetPublicationOperands(
	fn: CoreFunctionStore,
	instruction: CoreInstructionId,
	descriptor: CoreOpcodeDescriptor,
	publish: (value: CoreValueId) => void,
): void {
	const native = coreNativeInvocation(fn, instruction);
	const start = fn.kernel.instructionOperandStart(instruction);
	for (
		let operand = 0;
		operand < fn.kernel.instructionOperandCount(instruction);
		operand++
	) {
		if (descriptor.callTransfer?.calleeOperand === operand) continue;
		if (
			native !== undefined &&
			operand >= native.firstInput &&
			native.returns !== operand &&
			native.retains?.includes(operand) !== true
		)
			continue;
		publish(fn.kernel.operandAt(start + operand));
	}
}

function analyzeFunctionTargets(
	program: CoreProgram,
	fn: CoreFunctionStore,
	cfg: CoreControlFlow,
	cells: ReadonlyMap<CoreCellId, CoreCalleeTargets>,
	trackedCells: ReadonlySet<CoreCellId>,
	knownFunctionProperties: ReadonlyMap<CoreFunctionPropertyId, CoreCalleeTargets>,
	localTransfers: CoreProgramFlowLocalTransfers,
	identities: CoreGraphIdentityTable,
	returnSummary: (functionId: CoreFunctionId) =>
		| {
				readonly returnTargets: CoreCalleeTargets;
				readonly returnRecord?: CoreRecordValueKind;
		  }
		| undefined,
): CoreLocalCallTargets {
	const values = Array<CoreCalleeTargets>(fn.valueCapacity).fill(
		CORE_CALLEE_TARGETS_BOTTOM,
	);
	const privateArrayLoads = privateArrayLoadInputs(program, fn, cfg, localTransfers);
	const queue: Array<CoreBlockId> = [];
	const queued = new Uint8Array(fn.blockCapacity);
	let activeBlock: CoreBlockId | undefined;
	const returnInputs = new Map<CoreFunctionId, CoreCalleeTargets>();
	const recordReads = coreRecordFieldReads(fn, () => cfg);
	const loadObservers = new Map<CoreValueId, Set<CoreBlockId>>();
	const observeLoad = (
		instruction: CoreInstructionId,
		inputs: ReadonlyArray<CoreValueId>,
	): void => {
		const block = fn.instructionBlock(instruction);
		for (const value of inputs) {
			let observers = loadObservers.get(value);
			if (observers === undefined) loadObservers.set(value, (observers = new Set()));
			observers.add(block);
		}
	};
	for (const [load, inputs] of privateArrayLoads) observeLoad(load, inputs);
	for (const [instruction, read] of recordReads) {
		const inputs = (read.writes ?? []).map((write) => write.value);
		for (const producer of read.producers) {
			const transfer = fn.registry.byId(fn.instructionOpcode(producer)).callTransfer;
			const input =
				transfer === undefined
					? undefined
					: instructionOperand(fn, producer, transfer.calleeOperand);
			if (input !== undefined) inputs.push(input);
		}
		observeLoad(instruction, inputs);
	}
	const readReturnSummary = (target: CoreFunctionId) => {
		const summary = returnSummary(target);
		returnInputs.set(target, summary?.returnTargets ?? CORE_CALLEE_TARGETS_BOTTOM);
		return summary;
	};
	const recordResult = (instruction: CoreInstructionId) =>
		callTargetReturnedRecord(
			fn,
			instruction,
			(value) => values[value]!,
			readReturnSummary,
		);
	const enqueue = (block: CoreBlockId, needsTransfer = true): void => {
		if (queued[block] === 2) return;
		// Clean revisits retain their queue position for later phi or handler wakeups.
		if (queued[block] === 0) queue.push(block);
		queued[block] = needsTransfer ? 2 : 1;
	};
	const raise = (value: CoreValueId, incoming: CoreCalleeTargets): boolean => {
		const current = values[value] ?? CORE_CALLEE_TARGETS_BOTTOM;
		const joined = joinCoreCalleeTargets(current, incoming);
		if (coreCalleeTargetsEqual(current, joined)) return false;
		values[value] = joined;
		// Memory alternatives can flow backwards across a loop within this block.
		for (const block of loadObservers.get(value) ?? []) enqueue(block);
		for (
			let use = fn.kernel.valueFirstUse(value);
			use >= 0;
			use = fn.kernel.useNext(use)
		) {
			const instruction = fn.kernel.useInstruction(use);
			const block = fn.instructionBlock(instruction);
			if (fn.instructionCode(instruction) >= 0) {
				// Reachable SSA uses follow their definition in the active forward scan.
				enqueue(block, block !== activeBlock);
				continue;
			}
			for (const edge of cfg.successors[block] ?? []) enqueue(cfg.edges.to(edge));
		}
		for (
			let use = fn.kernel.valueFirstHandlerUse(value);
			use >= 0;
			use = fn.kernel.handlerArgumentNextUse(use)
		) {
			const handler = fn.kernel.blockHandlerBlock(fn.kernel.handlerArgumentBlock(use));
			if (handler !== undefined && cfg.reachable.has(handler)) enqueue(handler);
		}
		return true;
	};
	const requiredExports = new Map<CoreCellId, CoreCalleeTargets>();
	const parameterInputs = new Map<CoreCellId, CoreCalleeTargets>();
	for (let index = 0; index < fn.parameterCount; index++) {
		const key = parameterCellId(identities, fn.id, index);
		const incoming = trackedCells.has(key)
			? (cells.get(key) ?? CORE_CALLEE_TARGETS_BOTTOM)
			: CORE_CALLEE_TARGETS_OPAQUE;
		if (trackedCells.has(key)) parameterInputs.set(key, incoming);
		// An opaque contribution means unknown callers; keep their finite hints out of dispatch.
		raise(
			fn.kernel.functionParameter(index),
			incoming.opaque && incoming.functions.length > 0
				? { ...incoming, functions: [] }
				: incoming,
		);
	}
	const inputTargets = (input: CoreValueId) => values[input];
	const kernel = fn.kernel;
	for (const block of cfg.reversePostorder) enqueue(block);
	for (let cursor = 0; cursor < queue.length; cursor++) {
		const block = queue[cursor]!;
		const needsTransfer = queued[block] === 2;
		queued[block] = 0;
		if (!needsTransfer) continue;
		activeBlock = cfg.reachable.has(block) ? block : undefined;
		const parameterStart = fn.kernel.blockParameterStart(block);
		const parameterCount = fn.kernel.blockParameterCount(block);
		for (let index = 0; index < parameterCount; index++) {
			const row = parameterStart + index;
			if (fn.kernel.blockParameterRole(row) === 1)
				raise(fn.kernel.blockParameterValue(row), CORE_CALLEE_TARGETS_OPEN);
		}
		for (const edge of cfg.predecessors[block] ?? []) {
			for (let index = 0; index < parameterCount; index++) {
				const argument = cfg.edges.argument(
					edge,
					cfg.edges.kind(edge) === "exceptional" ? index - 1 : index,
				);
				if (argument !== undefined) {
					raise(fn.kernel.blockParameterValue(parameterStart + index), values[argument]!);
				}
			}
		}
		for (
			let instructionRow = fn.blockFirstInstruction(block);
			instructionRow >= 0;
			instructionRow = kernel.instructionNext(instructionRow as CoreInstructionId)
		) {
			const instruction = instructionRow as CoreInstructionId;
			const opcode = kernel.instructionOpcode(instruction) | 0;
			if (opcode < 0) continue;
			const resultStart = fn.kernel.instructionResultStart(instruction);
			const resultCount = fn.kernel.instructionResultCount(instruction);
			if (resultCount === 0) continue;
			let resultTargets = CORE_CALLEE_TARGETS_OPEN;
			if (opcode === Op.createFunction) {
				const target = fn.instructionAttributes(instruction).functionIndex;
				resultTargets =
					typeof target === "number" &&
					Number.isSafeInteger(target) &&
					target >= 0 &&
					target < program.functionCapacity
						? coreCalleeTargetsFunction(target)
						: CORE_CALLEE_TARGETS_OPEN;
			} else if (opcode === Op.loadCallee) {
				resultTargets = coreCalleeTargetsFunction(fn.id);
			} else if (opcode === Op.loadIntrinsic || opcode === Op.loadPrimordial) {
				if (fn.instructionAttributes(instruction).intrinsic === "__evaluateModuleSync") {
					// The evaluator is native; its slot arguments are never arguments to arbitrary JS functions.
					resultTargets = CORE_CALLEE_TARGETS_NATIVE_CALLABLE;
				} else {
					const primordial = coreInstructionPrimordial(fn, instruction);
					if (primordial !== undefined)
						resultTargets =
							(primordial[2] & 2) !== 0
								? CORE_CALLEE_TARGETS_CALLABLE
								: CORE_CALLEE_TARGETS_NON_CALLABLE;
				}
			} else if (opcode === Op.move) {
				const operand = instructionOperand(fn, instruction, 0);
				resultTargets =
					operand === undefined ? CORE_CALLEE_TARGETS_OPEN : values[operand]!;
			} else if (
				opcode === Op.loadGlobal ||
				opcode === Op.loadGlobalProperty ||
				opcode === Op.loadCaptured
			) {
				const key = instructionCellId(fn, instruction, trackedCells, identities);
				resultTargets =
					key === undefined
						? CORE_CALLEE_TARGETS_OPEN
						: (cells.get(key) ?? CORE_CALLEE_TARGETS_BOTTOM);
			} else if (opcode === Op.loadProperty && privateArrayLoads.has(instruction)) {
				resultTargets = CORE_CALLEE_TARGETS_BOTTOM;
				for (const element of privateArrayLoads.get(instruction)!) {
					resultTargets = joinCoreCalleeTargets(resultTargets, values[element]!);
				}
			} else if (opcode === Op.loadPropertyStatic || opcode === Op.loadProperty) {
				const receiver = instructionOperand(fn, instruction, 0);
				const stringIndex = fn.instructionAttributes(instruction).stringIndex;
				let knownTargets = CORE_CALLEE_TARGETS_BOTTOM;
				resultTargets = CORE_CALLEE_TARGETS_OPEN;
				if (receiver !== undefined && typeof stringIndex === "number") {
					const receiverTargets = values[receiver] ?? CORE_CALLEE_TARGETS_OPEN;
					for (const receiverFunction of receiverTargets.functions) {
						knownTargets = joinCoreCalleeTargets(
							knownTargets,
							knownFunctionProperties.get(
								functionPropertyId(identities, receiverFunction, stringIndex),
							) ?? CORE_CALLEE_TARGETS_BOTTOM,
						);
					}
					if (!coreCalleeTargetsIsBottom(knownTargets)) {
						resultTargets = joinCoreCalleeTargets(
							knownTargets,
							CORE_CALLEE_TARGETS_OPAQUE,
						);
						if (receiverTargets.anyScript)
							resultTargets = joinCoreCalleeTargets(
								resultTargets,
								CORE_CALLEE_TARGETS_ANY_SCRIPT,
							);
					}
					// Any other value of the field was published by the store or escape that
					// put it there, so the initializer's functions plus opaque cover the read;
					// dispatch keeps a function-index guard with a generic fallback.
					const initializer = literalFieldInitializer(fn, receiver, stringIndex);
					if (initializer !== undefined) {
						observeLoad(instruction, [initializer]);
						const initial = values[initializer]!;
						if (initial.functions.length > 0 && !initial.anyScript)
							resultTargets = joinCoreCalleeTargets(initial, CORE_CALLEE_TARGETS_OPAQUE);
					}
				}
				const read = recordReads.get(instruction);
				if (read !== undefined) {
					const record = coreRecordAccessProducerFields(read, recordResult);
					const initial = coreRecordAccessInitialFields(read, record, recordResult);
					resultTargets =
						coreRecordFieldReadCalleeTargets(
							read,
							record,
							initial,
							(value) => values[value],
						) ?? resultTargets;
				}
			} else if (opcode === Op.loadBoundFunctionSlot) {
				// A bound target is whatever its `bind` received, which that call published;
				// the function the binding's `bind` saw is a hint that dispatch guards by
				// function index, with the generic call as fallback.
				const attributes = fn.instructionAttributes(instruction);
				const target = attributes.functionIndex;
				if (
					attributes.slot === 0 &&
					typeof target === "number" &&
					Number.isSafeInteger(target) &&
					program.hasFunction(target as CoreFunctionId)
				)
					resultTargets = joinCoreCalleeTargets(
						coreCalleeTargetsFunction(target),
						CORE_CALLEE_TARGETS_OPAQUE,
					);
			} else {
				const transfer = fn.registry.byId(opcode as CoreOpcodeId).callTransfer;
				if (transfer?.result === "call-completion") {
					const callee = instructionOperand(fn, instruction, transfer.calleeOperand);
					const callees =
						callee === undefined ? CORE_CALLEE_TARGETS_OPEN : values[callee]!;
					// Bottom and definitely noncallable callees have no normal completion.
					if (!callees.opaque && !callees.anyScript && callees.functions.length === 0)
						resultTargets = CORE_CALLEE_TARGETS_BOTTOM;
					if (callees.functions.length > 0) {
						let returned = CORE_CALLEE_TARGETS_BOTTOM;
						for (const target of callees.functions) {
							const targetFunction = program.function(target);
							// Promise and iterator invocations wrap the body's completion value.
							const targetReturns =
								targetFunction.isAsync || targetFunction.isGenerator
									? CORE_CALLEE_TARGETS_NON_CALLABLE
									: (readReturnSummary(target)?.returnTargets ??
										CORE_CALLEE_TARGETS_BOTTOM);
							returned = joinCoreCalleeTargets(returned, targetReturns);
						}
						resultTargets =
							callees.opaque || callees.anyScript
								? Object.freeze({
										functions: returned.functions,
										anyScript: true,
										opaque: true,
										nonCallable: true,
									})
								: returned;
					}
					resultTargets =
						builtinResultTargets(fn, instruction, inputTargets) ?? resultTargets;
					const required = coreCommonJsRequiredModule(fn, instruction);
					if (required !== undefined && identities.commonJsExportModules.has(required)) {
						const key = commonJsExportCellId(identities, required);
						resultTargets = cells.get(key) ?? CORE_CALLEE_TARGETS_BOTTOM;
						requiredExports.set(key, resultTargets);
					}
				} else if (transfer !== undefined || opcode === Op.callKnown) {
					resultTargets =
						builtinResultTargets(fn, instruction, inputTargets) ?? resultTargets;
				} else if (opcode === Op.createEmpty) {
					// TDZ sentinels are rejected by throwIfTdz before an observable use.
					resultTargets = CORE_CALLEE_TARGETS_BOTTOM;
				} else if (DEFINITELY_NON_CALLABLE_RESULTS.has(opcode)) {
					resultTargets = CORE_CALLEE_TARGETS_NON_CALLABLE;
				}
			}
			for (let offset = 0; offset < resultCount; offset++) {
				raise(fn.kernel.resultAt(resultStart + offset), resultTargets);
			}
		}
	}

	let returnTargets = CORE_CALLEE_TARGETS_BOTTOM;
	for (const block of cfg.reachable) {
		const terminator = fn.blockTerminator(block);
		if (fn.instructionKind(terminator) === "return") {
			returnTargets = joinCoreCalleeTargets(
				returnTargets,
				values[fn.kernel.operandAt(fn.kernel.instructionOperandStart(terminator))]!,
			);
		}
	}
	const returnRecord = coreReturnedRecordKinds(
		fn,
		cfg,
		{
			mask: (value) =>
				coreCalleeTargetsIsBottom(values[value]!) ? 0 : COMPILER_VALUE_KIND_TOP,
			calleeTargets: (value) => values[value],
		},
		recordResult,
	);
	const flow = analyzeCoreInterproceduralValueFlow(fn, localTransfers);
	const sites = flow.calls.map((call) => {
		const targets = coreCalleeTargetsIsBottom(values[call.callee]!)
			? CORE_CALLEE_TARGETS_OPEN
			: values[call.callee]!;
		return Object.freeze({
			...call,
			targets,
			open: coreCalleeTargetsAreOpen(targets),
		});
	});
	const cellInputs = new Map<CoreCellId, CoreCalleeTargets>([
		...parameterInputs,
		...requiredExports,
	]);
	const cellWrites = new Map<CoreCellId, CoreCalleeTargets>();
	const moduleExports = identities.commonJsExports.get(fn.id);
	if (moduleExports !== undefined) {
		let exported = CORE_CALLEE_TARGETS_BOTTOM;
		for (const write of moduleExports.writes) {
			if (!cfg.reachable.has(fn.instructionBlock(write))) continue;
			const value = exportedValue(fn, write);
			exported = joinCoreCalleeTargets(
				exported,
				value === undefined ? CORE_CALLEE_TARGETS_OPEN : values[value]!,
			);
		}
		if (!coreCalleeTargetsIsBottom(exported))
			cellWrites.set(commonJsExportCellId(identities, moduleExports.module), exported);
	}
	const writeParameters = (
		target: CoreFunctionId,
		argument: (index: number) => CoreCalleeTargets,
	): void => {
		const count = program.function(target).parameterCount;
		for (let index = 0; index < count; index++) {
			const key = parameterCellId(identities, target, index);
			if (!trackedCells.has(key)) continue;
			cellWrites.set(
				key,
				joinCoreCalleeTargets(
					cellWrites.get(key) ?? CORE_CALLEE_TARGETS_BOTTOM,
					argument(index),
				),
			);
		}
	};
	const concealParameters = (value: CoreValueId): void => {
		for (const target of values[value]?.functions ?? [])
			writeParameters(target, () => CORE_CALLEE_TARGETS_OPAQUE);
	};
	for (const site of sites) {
		const positional =
			site.aggregateArguments === undefined && site.argumentPrefix === undefined
				? site.arguments
				: undefined;
		for (const target of site.targets.functions)
			writeParameters(target, (index) => {
				if (positional === undefined) return CORE_CALLEE_TARGETS_OPAQUE;
				const argument = positional[index];
				return argument === undefined
					? CORE_CALLEE_TARGETS_NON_CALLABLE
					: (values[argument] ?? CORE_CALLEE_TARGETS_OPEN);
			});
	}
	const propertyInputs = new Map<CoreFunctionPropertyId, CoreCalleeTargets>();
	const invocationDependencies: Array<CoreCalleeTargets> = [];
	const globalWrites = new Map<number, CoreCalleeTargets>();
	const publishedFunctions = new Set<CoreFunctionId>();
	const publishedValues = new Uint8Array(fn.valueCapacity);
	const pendingPublications: Array<CoreValueId> = [];
	const publish = (value: CoreValueId): void => {
		if (publishedValues[value] !== 0) return;
		publishedValues[value] = 1;
		const targets = values[value];
		for (const target of targets?.functions ?? []) publishedFunctions.add(target);
		concealParameters(value);
		if (targets?.anyScript === true) pendingPublications.push(value);
	};
	for (let index = 0; index < localTransfers.operationCount; index++) {
		const instruction = localTransfers.operationAt(index);
		if (!cfg.reachable.has(fn.instructionBlock(instruction))) continue;
		const descriptor = fn.registry.byId(fn.instructionOpcode(instruction));
		const opcode = descriptor.id | 0;
		if (opcode === Op.callKnown) {
			const invocation = coreBuiltinCallbackInvocation(fn, instruction);
			if (invocation !== undefined)
				invocationDependencies.push(
					invocation.callback === undefined
						? CORE_CALLEE_TARGETS_NON_CALLABLE
						: values[invocation.callback]!,
				);
		}

		// An inlined constructor's result may be one of its operands, but is not tracked as such.
		if (opcode === Op.baseConstructResult) {
			const start = fn.kernel.instructionOperandStart(instruction);
			for (
				let operand = 0;
				operand < fn.kernel.instructionOperandCount(instruction);
				operand++
			)
				concealParameters(fn.kernel.operandAt(start + operand));
		}
		const key = instructionCellId(fn, instruction, trackedCells, identities);
		// Reruns only add writes, so an empty cell must not publish its first value: the
		// store reads its cell and reruns if the cell later loses its finite targets.
		const privateStore =
			(opcode === Op.storeGlobal || opcode === Op.storeCaptured) &&
			key !== undefined &&
			cells.get(key)?.anyScript !== true;
		if (!privateStore && !observesTargetIdentity(fn, instruction, descriptor))
			visitTargetPublicationOperands(fn, instruction, descriptor, publish);
		if (opcode === Op.loadPropertyStatic) {
			const receiver = instructionOperand(fn, instruction, 0);
			const stringIndex = fn.instructionAttributes(instruction).stringIndex;
			if (receiver !== undefined && typeof stringIndex === "number") {
				for (const receiverFunction of values[receiver]?.functions ?? []) {
					const property = functionPropertyId(identities, receiverFunction, stringIndex);
					propertyInputs.set(
						property,
						knownFunctionProperties.get(property) ?? CORE_CALLEE_TARGETS_BOTTOM,
					);
				}
			}
		}
		if (key === undefined) continue;
		if (
			opcode === Op.loadGlobal ||
			opcode === Op.loadGlobalProperty ||
			opcode === Op.loadCaptured
		) {
			cellInputs.set(key, cells.get(key) ?? CORE_CALLEE_TARGETS_BOTTOM);
			continue;
		}
		const value = instructionOperand(fn, instruction, 0);
		if (value === undefined) continue;
		const written = values[value] ?? CORE_CALLEE_TARGETS_OPEN;
		cellWrites.set(
			key,
			joinCoreCalleeTargets(cellWrites.get(key) ?? CORE_CALLEE_TARGETS_BOTTOM, written),
		);
		if (opcode === Op.storeGlobal) {
			const slot = fn.instructionAttributes(instruction).index;
			if (typeof slot === "number") {
				globalWrites.set(
					slot,
					joinCoreCalleeTargets(
						globalWrites.get(slot) ?? CORE_CALLEE_TARGETS_BOTTOM,
						written,
					),
				);
			}
		}
	}
	for (const block of cfg.reachable) {
		const terminator = fn.blockTerminator(block);
		const kind = fn.instructionKind(terminator);
		if (kind === "return" || kind === "throw") {
			publish(fn.kernel.operandAt(fn.kernel.instructionOperandStart(terminator)));
		}
	}
	// A capped callee still invokes the identities it dropped, with arguments no parameter
	// cell or value kind records, so they become as unknown as published functions.
	for (const site of sites)
		if (
			site.targets.anyScript &&
			coreNativeInvocation(fn, site.instruction) === undefined &&
			cfg.reachable.has(fn.instructionBlock(site.instruction))
		)
			publish(site.callee);
	// Recover identities discarded by the finite-target cap only at an escaping use.
	for (let cursor = 0; cursor < pendingPublications.length; cursor++) {
		const value = pendingPublications[cursor]!;
		const kind = fn.kernel.valueDefinitionKind(value);
		const owner = fn.kernel.valueDefinitionOwner(value);
		if (kind === 0) {
			const index = fn.kernel.valueDefinitionIndex(value);
			for (const edge of cfg.predecessors[owner] ?? []) {
				const argument = cfg.edges.argument(
					edge,
					cfg.edges.kind(edge) === "exceptional" ? index - 1 : index,
				);
				if (argument !== undefined) publish(argument);
			}
		} else if (kind === 1) {
			const definition = coreInstructionId(owner);
			if (fn.instructionOpcode(definition) === Op.move) {
				const input = instructionOperand(fn, definition, 0);
				if (input !== undefined) publish(input);
			}
		}
	}
	return Object.freeze({
		function: fn.id,
		bodyVersion: fn.version("body"),
		cfgVersion: fn.version("cfg"),
		exceptionFlowVersion: fn.version("exceptionFlow"),
		memoryEffectsVersion: fn.version("memoryEffects"),
		callsVersion: fn.version("calls"),
		values: Object.freeze(values),
		returnTargets,
		returnRecord,
		returnInputs,
		sites: Object.freeze(sites),
		invocationDependencies: Object.freeze(invocationDependencies),
		publishedFunctions: Object.freeze([...publishedFunctions]),
		cellInputs,
		cellWrites,
		propertyInputs,
		globalWrites,
	});
}

export type CoreCallGraphIndexState = CoreProgramFlowCallTargetState<
	CoreLocalCallTargets,
	CoreCalleeTargets,
	CoreIndexedCallSite,
	CoreGraphIdentityTable
>;

function callSiteEqual(left: CoreIndexedCallSite, right: CoreIndexedCallSite): boolean {
	return (
		left.callee === right.callee &&
		left.receiver === right.receiver &&
		left.aggregateArguments === right.aggregateArguments &&
		(left.argumentPrefix?.length ?? 0) === (right.argumentPrefix?.length ?? 0) &&
		(left.argumentPrefix ?? []).every(
			(argument, index) => argument === right.argumentPrefix?.[index],
		) &&
		left.transfer === right.transfer &&
		(left.arguments?.length ?? 0) === (right.arguments?.length ?? 0) &&
		(left.arguments ?? []).every(
			(argument, index) => argument === right.arguments?.[index],
		) &&
		coreCalleeTargetsEqual(left.targets, right.targets)
	);
}

function callTargetProofInputs(
	program: CoreProgram,
	fn: CoreFunctionStore,
	cfg: CoreControlFlow,
	local: CoreLocalCallTargets,
	transfers: CoreProgramFlowLocalTransfers,
	trackedCells: ReadonlySet<number>,
	identities: CoreGraphIdentityTable,
	cellTargets: (key: number) => CoreCalleeTargets,
	returnSummary: (id: CoreFunctionId) => CoreLocalCallTargets | undefined,
): (port: CoreTargetLocalFactPort) => CoreTargetFactProofs {
	const kernel = fn.kernel;
	const parameters = new Map<CoreValueId, number>();
	for (let index = 0; index < fn.parameterCount; index++)
		parameters.set(
			kernel.functionParameter(index),
			parameterCellId(identities, fn.id, index),
		);
	const recordReads = coreRecordFieldReads(fn, () => cfg);
	let privateArrays: ReturnType<typeof privateArrayLoadInputs> | undefined;
	const returned: Array<CoreValueId> = [];
	for (const block of cfg.reachable) {
		const instruction = fn.blockTerminator(block);
		if (fn.instructionKind(instruction) === "return")
			returned.push(kernel.operandAt(kernel.instructionOperandStart(instruction)));
	}
	const cellOperands = new Map<number, Array<CoreValueId>>();
	const constructOperands: Array<CoreValueId> = [];
	for (let offset = 0; offset < transfers.operationCount; offset++) {
		const instruction = transfers.operationAt(offset);
		if (!cfg.reachable.has(fn.instructionBlock(instruction))) continue;
		const opcode = fn.instructionOpcode(instruction) | 0;
		const cell = instructionCellId(fn, instruction, trackedCells, identities);
		if (
			cell !== undefined &&
			opcode !== Op.loadGlobal &&
			opcode !== Op.loadGlobalProperty &&
			opcode !== Op.loadCaptured
		) {
			const operand = instructionOperand(fn, instruction, 0);
			if (operand !== undefined) {
				cellOperands.set(cell, [...(cellOperands.get(cell) ?? []), operand]);
			}
		}
		if (opcode === Op.baseConstructResult) {
			const start = kernel.instructionOperandStart(instruction);
			for (let index = 0; index < kernel.instructionOperandCount(instruction); index++)
				constructOperands.push(kernel.operandAt(start + index));
		}
	}
	const moduleExports = identities.commonJsExports.get(fn.id);
	let opaqueExportCell: number | undefined;
	if (moduleExports !== undefined) {
		const cell = commonJsExportCellId(identities, moduleExports.module);
		const values: Array<CoreValueId> = [];
		for (const instruction of moduleExports.writes) {
			if (!cfg.reachable.has(fn.instructionBlock(instruction))) continue;
			const value = exportedValue(fn, instruction);
			if (value === undefined) opaqueExportCell = cell;
			else values.push(value);
		}
		cellOperands.set(cell, values);
	}
	const valuePort = (value: CoreValueId, fact: number): CoreTargetFactPort => ({
		kind: "value",
		functionId: fn.id,
		value,
		fact,
	});
	const has = (value: CoreValueId, fact: number) =>
		coreProgramFlowHasTargetFact(local.values[value] ?? CORE_CALLEE_TARGETS_BOTTOM, fact);
	const observe = (
		proof: Array<CoreTargetFactPort>,
		value: CoreValueId,
	): CoreCalleeTargets => {
		const targets = local.values[value] ?? CORE_CALLEE_TARGETS_BOTTOM;
		for (const fact of coreProgramFlowTargetFacts(targets))
			proof.push(valuePort(value, fact));
		return targets;
	};
	const joinProofs = (
		values: ReadonlyArray<CoreValueId>,
		fact: number,
	): CoreTargetFactProofs => {
		const proofs: Array<Array<CoreTargetFactPort>> = [];
		const capped = new Map<CoreFunctionId, CoreTargetFactPort>();
		for (const value of values) {
			if (has(value, fact)) proofs.push([valuePort(value, fact)]);
			if (fact === CORE_TARGET_FACT_ANY_SCRIPT)
				for (const target of local.values[value]?.functions ?? [])
					if (!capped.has(target)) capped.set(target, valuePort(value, target));
		}
		if (capped.size > CORE_CALLEE_TARGET_CAP)
			proofs.push([...capped.values()].slice(0, CORE_CALLEE_TARGET_CAP + 1));
		return proofs;
	};
	const recordResult = (
		instruction: CoreInstructionId,
		proof: Array<CoreTargetFactPort>,
	) =>
		callTargetReturnedRecord(
			fn,
			instruction,
			(value) => observe(proof, value),
			(functionId) => {
				proof.push({ kind: "record", functionId });
				return returnSummary(functionId);
			},
		);
	let publicationProofs:
		| Map<CoreFunctionId, Array<Array<CoreTargetFactPort>>>
		| undefined;
	const provePublications = (): Map<CoreFunctionId, Array<Array<CoreTargetFactPort>>> => {
		const result = new Map<CoreFunctionId, Array<Array<CoreTargetFactPort>>>();
		const publish = (
			root: CoreValueId,
			condition: Array<CoreTargetFactPort> = [],
		): void => {
			const pending = new Map<CoreValueId, Array<CoreTargetFactPort>>([
				[root, condition],
			]);
			for (const [value, inputs] of pending) {
				const targets = local.values[value];
				if (targets === undefined) continue;
				for (const id of targets.functions) {
					let proofs = result.get(id);
					if (proofs === undefined) result.set(id, (proofs = []));
					proofs.push([...inputs, valuePort(value, id)]);
				}
				if (!targets.anyScript) continue;
				const wildcard = [...inputs, valuePort(value, CORE_TARGET_FACT_ANY_SCRIPT)];
				const enqueue = (value: CoreValueId | undefined): void => {
					if (value !== undefined && !pending.has(value)) pending.set(value, wildcard);
				};
				const kind = kernel.valueDefinitionKind(value);
				const owner = kernel.valueDefinitionOwner(value);
				if (kind === 0) {
					const index = kernel.valueDefinitionIndex(value);
					for (const edge of cfg.predecessors[owner] ?? [])
						enqueue(
							cfg.edges.argument(
								edge,
								cfg.edges.kind(edge) === "exceptional" ? index - 1 : index,
							),
						);
				} else if (kind === 1) {
					const instruction = coreInstructionId(owner);
					if (fn.instructionOpcode(instruction) === Op.move)
						enqueue(instructionOperand(fn, instruction, 0));
				}
			}
		};
		for (let offset = 0; offset < transfers.operationCount; offset++) {
			const instruction = transfers.operationAt(offset);
			if (!cfg.reachable.has(fn.instructionBlock(instruction))) continue;
			const descriptor = fn.registry.byId(fn.instructionOpcode(instruction));
			if (observesTargetIdentity(fn, instruction, descriptor)) continue;
			const opcode = descriptor.id | 0;
			const cell =
				opcode === Op.storeGlobal || opcode === Op.storeCaptured
					? instructionCellId(fn, instruction, trackedCells, identities)
					: undefined;
			if (cell === undefined)
				visitTargetPublicationOperands(fn, instruction, descriptor, (value) =>
					publish(value),
				);
			else if (cellTargets(cell).anyScript) {
				const condition: Array<CoreTargetFactPort> = [
					{ kind: "cell", cell, fact: CORE_TARGET_FACT_ANY_SCRIPT },
				];
				visitTargetPublicationOperands(fn, instruction, descriptor, (value) =>
					publish(value, condition),
				);
			}
		}
		for (const block of cfg.reachable) {
			const instruction = fn.blockTerminator(block);
			const kind = fn.instructionKind(instruction);
			if (kind === "return" || kind === "throw")
				publish(kernel.operandAt(kernel.instructionOperandStart(instruction)));
		}
		for (const site of local.sites)
			if (
				site.targets.anyScript &&
				coreNativeInvocation(fn, site.instruction) === undefined &&
				cfg.reachable.has(fn.instructionBlock(site.instruction))
			)
				publish(site.callee, [valuePort(site.callee, CORE_TARGET_FACT_ANY_SCRIPT)]);
		return result;
	};
	const proveWrite = (key: number, fact: number): CoreTargetFactProofs => {
		const parameter = identities.parameter(key);
		if (parameter === undefined) {
			if (key === opaqueExportCell && fact < 0) return [[]];
			return joinProofs(cellOperands.get(key) ?? [], fact);
		}
		const { functionId, index } = parameter;
		const proofs: Array<Array<CoreTargetFactPort>> = [];
		const capped = new Map<CoreFunctionId, Array<CoreTargetFactPort>>();
		for (const site of local.sites) {
			if (!site.targets.functions.includes(functionId)) continue;
			const calleeProof = valuePort(site.callee, functionId);
			if (site.aggregateArguments !== undefined || site.argumentPrefix !== undefined) {
				if (fact === CORE_TARGET_FACT_OPAQUE || fact === CORE_TARGET_FACT_NON_CALLABLE)
					proofs.push([calleeProof]);
				continue;
			}
			const value = site.arguments?.[index];
			if (value === undefined) {
				if (fact === CORE_TARGET_FACT_NON_CALLABLE) proofs.push([calleeProof]);
			} else {
				if (has(value, fact)) proofs.push([calleeProof, valuePort(value, fact)]);
				if (fact === CORE_TARGET_FACT_ANY_SCRIPT)
					for (const target of local.values[value]?.functions ?? [])
						if (!capped.has(target))
							capped.set(target, [calleeProof, valuePort(value, target)]);
			}
		}
		if (capped.size > CORE_CALLEE_TARGET_CAP)
			proofs.push([...capped.values()].slice(0, CORE_CALLEE_TARGET_CAP + 1).flat());
		if (fact === CORE_TARGET_FACT_OPAQUE || fact === CORE_TARGET_FACT_NON_CALLABLE) {
			for (const value of constructOperands)
				if (has(value, functionId)) proofs.push([valuePort(value, functionId)]);
			if (local.publishedFunctions.includes(functionId)) {
				publicationProofs ??= provePublications();
				proofs.push(...(publicationProofs.get(functionId) ?? []));
			}
		}
		return proofs;
	};
	return (port) => {
		if (port.kind === "write") return proveWrite(port.cell, port.fact);
		if (port.kind === "return") return joinProofs(returned, port.fact);
		const observed: Array<CoreTargetFactPort> = [];
		if (port.kind === "record") {
			const record = coreReturnedRecordKinds(
				fn,
				cfg,
				{
					mask: (value) =>
						coreCalleeTargetsIsBottom(observe(observed, value))
							? 0
							: COMPILER_VALUE_KIND_TOP,
					calleeTargets: (value) => observe(observed, value),
				},
				(instruction) => recordResult(instruction, observed),
			);
			return sameCoreRecordValueKind(record, local.returnRecord) ? [observed] : [];
		}
		const { value, fact } = port;
		if (!has(value, fact)) return [];
		const parameter = parameters.get(value);
		if (parameter !== undefined) return [[{ kind: "cell", cell: parameter, fact }]];
		const kind = kernel.valueDefinitionKind(value);
		const owner = kernel.valueDefinitionOwner(value);
		if (kind === 0) {
			const index = kernel.valueDefinitionIndex(value);
			const operands: Array<CoreValueId> = [];
			for (const edge of cfg.predecessors[owner] ?? []) {
				const input = cfg.edges.argument(
					edge,
					cfg.edges.kind(edge) === "exceptional" ? index - 1 : index,
				);
				if (input !== undefined) operands.push(input);
			}
			const block = owner as CoreBlockId;
			if (
				kernel.blockParameterRole(kernel.blockParameterStart(block) + index) === 1 &&
				fact < 0
			)
				return [[]];
			return joinProofs(operands, fact);
		}
		if (kind !== 1) return [];
		const instruction = coreInstructionId(owner);
		const opcode = fn.instructionOpcode(instruction) | 0;
		if (DEFINITELY_NON_CALLABLE_RESULTS.has(opcode)) return [[]];
		if (
			opcode === Op.loadGlobal ||
			opcode === Op.loadGlobalProperty ||
			opcode === Op.loadCaptured
		) {
			const cell = instructionCellId(fn, instruction, trackedCells, identities);
			return cell === undefined ? [[]] : [[{ kind: "cell", cell, fact }]];
		}
		if (opcode === Op.move) {
			const input = instructionOperand(fn, instruction, 0);
			return input === undefined ? [[]] : [[valuePort(input, fact)]];
		}
		const transfer = fn.registry.byId(fn.instructionOpcode(instruction)).callTransfer;
		if (transfer !== undefined || opcode === Op.callKnown) {
			const required = coreCommonJsRequiredModule(fn, instruction);
			if (required !== undefined && identities.commonJsExportModules.has(required))
				return [
					[{ kind: "cell", cell: commonJsExportCellId(identities, required), fact }],
				];
			const builtin = builtinResultTargets(fn, instruction, (operand) =>
				observe(observed, operand),
			);
			if (builtin !== undefined && coreProgramFlowHasTargetFact(builtin, fact))
				return [observed];
			if (transfer?.result === "call-completion") {
				const callee = instructionOperand(fn, instruction, transfer.calleeOperand);
				if (callee === undefined) return [[]];
				const targets = local.values[callee] ?? CORE_CALLEE_TARGETS_BOTTOM;
				const proofs: Array<Array<CoreTargetFactPort>> = [];
				if (fact < 0) {
					if (targets.opaque) proofs.push([valuePort(callee, CORE_TARGET_FACT_OPAQUE)]);
					if (targets.anyScript)
						proofs.push([valuePort(callee, CORE_TARGET_FACT_ANY_SCRIPT)]);
				}
				const capped = new Map<CoreFunctionId, Array<CoreTargetFactPort>>();
				for (const id of targets.functions) {
					const target = program.function(id);
					const calleeProof = valuePort(callee, id);
					if (target.isAsync || target.isGenerator) {
						if (fact === CORE_TARGET_FACT_NON_CALLABLE) proofs.push([calleeProof]);
						continue;
					}
					const summary = returnSummary(id);
					if (summary === undefined) continue;
					if (coreProgramFlowHasTargetFact(summary.returnTargets, fact))
						proofs.push([calleeProof, { kind: "return", functionId: id, fact }]);
					if (fact === CORE_TARGET_FACT_ANY_SCRIPT)
						for (const fact of summary.returnTargets.functions)
							if (!capped.has(fact))
								capped.set(fact, [calleeProof, { kind: "return", functionId: id, fact }]);
				}
				if (capped.size > CORE_CALLEE_TARGET_CAP)
					proofs.push([...capped.values()].slice(0, CORE_CALLEE_TARGET_CAP + 1).flat());
				return proofs;
			}
		}
		if (opcode === Op.loadProperty || opcode === Op.loadPropertyStatic) {
			if (opcode === Op.loadProperty) {
				privateArrays ??= privateArrayLoadInputs(program, fn, cfg, transfers);
				const elements = privateArrays.get(instruction);
				if (elements !== undefined) return joinProofs(elements, fact);
			}
			const read = recordReads.get(instruction);
			if (read !== undefined) {
				const result = (producer: CoreInstructionId) => recordResult(producer, observed);
				const record = coreRecordAccessProducerFields(read, result);
				const initial = coreRecordAccessInitialFields(read, record, result);
				const resolved = coreRecordFieldReadCalleeTargets(
					read,
					record,
					initial,
					(value) => observe(observed, value),
				);
				if (resolved !== undefined && coreProgramFlowHasTargetFact(resolved, fact))
					return [observed];
			}
			const receiver = instructionOperand(fn, instruction, 0);
			const key = fn.instructionAttributes(instruction).stringIndex;
			if (receiver !== undefined && typeof key === "number") {
				const literal = literalFieldInitializer(fn, receiver, key);
				if (literal !== undefined) observe(observed, literal);
			}
		}
		const start = kernel.instructionOperandStart(instruction);
		for (let index = 0; index < kernel.instructionOperandCount(instruction); index++)
			observe(observed, kernel.operandAt(start + index));
		return [observed];
	};
}

export const CORE_PROGRAM_FLOW_CALL_TARGET_SEMANTICS: CoreProgramFlowCallTargetSemantics<
	CoreLocalCallTargets,
	CoreCalleeTargets,
	CoreIndexedCallSite,
	CoreGraphIdentityTable
> = Object.freeze({
	createIdentities(previous?: CoreGraphIdentityTable) {
		return new CoreGraphIdentityTable(previous);
	},
	localIsCurrent: localTargetsAreCurrent,
	collectCellAccesses: collectFunctionCellAccesses,
	collectPropertyWrites: collectKnownFunctionProperties,
	closedCells(
		program: CoreProgram,
		context: CoreCompilationContext | undefined,
		identities: CoreGraphIdentityTable,
	) {
		const cells = new Set<CoreCellId>();
		const shared = new Set(
			(context?.data.sourceBuiltinProviders ?? []).flatMap((provider) =>
				provider.state.map((entry) => entry.slot),
			),
		);
		for (const index of context?.data.singleAssignmentGlobalSlots ?? []) {
			if (!shared.has(index)) cells.add(globalCellId(identities, index));
		}
		if (context?.facts.closure.sourceClosure.kind === "known") {
			// Private module slots have no host aliases; later rebindings remain visible Core stores.
			for (const index of context.data.initializedModuleGlobalSlots ?? []) {
				if (!shared.has(index)) cells.add(globalCellId(identities, index));
			}
			// A private module lexical cell holds the empty TDZ marker until a Core store
			// initializes it, and nothing outside Core writes it after that.
			for (const { slot } of context.data.moduleLexicalSlots ?? [])
				if (!shared.has(slot)) cells.add(globalCellId(identities, slot));
		}
		for (const { owner, index } of coreClosedCapturedValueSlots(program, context)) {
			cells.add(capturedCellId(identities, owner, index));
		}
		for (const index of moduleVarGlobalSlots(context))
			if (!shared.has(index)) cells.add(globalCellId(identities, index));
		const commonJsExports = new Map<CoreFunctionId, CoreCommonJsModuleExports>();
		for (const [module, wrapper] of (
			context?.data.cjsModuleFunctionIndices ?? []
		).entries()) {
			if (!program.hasFunction(wrapper as CoreFunctionId)) continue;
			const scan = scanCommonJsModuleExports(
				program,
				program.function(wrapper as CoreFunctionId),
			);
			if (scan === undefined) continue;
			commonJsExports.set(wrapper as CoreFunctionId, { ...scan, module });
			cells.add(commonJsExportCellId(identities, module));
		}
		identities.commonJsExports = commonJsExports;
		identities.commonJsExportModules = new Set(
			[...commonJsExports.values()].map((exports) => exports.module),
		);
		return cells;
	},
	initialCells(
		_program: CoreProgram,
		context: CoreCompilationContext | undefined,
		identities: CoreGraphIdentityTable,
	) {
		const cells = new Map(
			moduleVarGlobalSlots(context).map(
				(index) =>
					[globalCellId(identities, index), CORE_CALLEE_TARGETS_NON_CALLABLE] as const,
			),
		);
		// The initial exports object is an ordinary object.
		for (const { module, initialObservable } of identities.commonJsExports.values())
			if (initialObservable)
				cells.set(
					commonJsExportCellId(identities, module),
					CORE_CALLEE_TARGETS_NON_CALLABLE,
				);
		return cells;
	},
	analyzeLocal: analyzeFunctionTargets,
	maximumExplicitTargets: CORE_CALLEE_TARGET_CAP,
	proofInputs: callTargetProofInputs,
	callSiteEqual,
	join: joinCoreCalleeTargets,
	equal: coreCalleeTargetsEqual,
	isBottom: coreCalleeTargetsIsBottom,
	bottom: CORE_CALLEE_TARGETS_BOTTOM,
	opaque: CORE_CALLEE_TARGETS_OPAQUE,
	open: CORE_CALLEE_TARGETS_OPEN,
});

function moduleVarGlobalSlots(
	context: CoreCompilationContext | undefined,
): ReadonlyArray<number> {
	return context?.facts.closure.sourceClosure.kind === "known"
		? (context.data.moduleVarGlobalSlots ?? [])
		: [];
}

export function analyzeCoreCallGraph(
	program: CoreProgram,
	sourceClosed: boolean,
	previous?: CoreCallGraphIndexState,
	controlFlow: (functionId: CoreFunctionId) => CoreControlFlow = (functionId) =>
		buildCoreControlFlow(program, functionId),
	context?: CoreCompilationContext,
	dirtyFunctions?: ReadonlyArray<CoreFunctionId>,
): CoreCallGraphIndexState {
	return new CoreProgramFlowEngine(program).solveCallTargets(
		sourceClosed,
		controlFlow,
		CORE_PROGRAM_FLOW_CALL_TARGET_SEMANTICS,
		previous,
		context,
		dirtyFunctions,
	);
}

export function analyzeCoreCalleeTargets(program: CoreProgram): CoreCallGraphIndex {
	return analyzeCoreCallGraph(program, false);
}

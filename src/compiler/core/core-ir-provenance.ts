import {
	COMPILER_VALUE_KIND_NUMBER,
	COMPILER_VALUE_KIND_STRING,
	compilerNumberFastPathInputKind,
} from "../shared/compiler-value-kinds.ts";
import { primordialNodeAt } from "../shared/primordial-catalog.ts";
import { stringConstantEquals } from "../shared/string-constant.ts";
import type { CoreAnalysisDefinition } from "./core-analysis-manager.ts";
import { corePrivateResultReads } from "./core-array-result-use.ts";
import {
	coreBigIntWrapCarry,
	coreBigIntWrapFinish,
	coreBigIntWrapLeaves,
	coreBigIntWrapNode,
} from "./core-bigint-wrap.ts";
import type { CoreBigIntWrapCarry, CoreBigIntWrapLeaf } from "./core-bigint-wrap.ts";
import type { CoreCompilationContext } from "./core-compilation.ts";
import {
	coreForeignBorrows,
	coreForeignCalls,
	coreForeignRecordResults,
	coreForeignSlots,
} from "./core-foreign-calls.ts";
import { coreNumericTypedArrayKind } from "./core-heap-brands.ts";
import { coreExactCollectionBrand } from "./core-heap-brands.ts";
import type { CoreExactCollectionBrand } from "./core-heap-brands.ts";
import {
	CORE_CANONICAL_VALUE_ROOTS_ANALYSIS,
	CORE_CONTROL_FLOW_BUNDLE_ANALYSIS,
	buildCoreControlFlow,
	coreCanonicalValueRoots,
} from "./core-ir-control-flow.ts";
import type { CoreControlFlow } from "./core-ir-control-flow.ts";
import {
	analyzeCoreLoopInductions,
	CORE_LOOP_INDUCTION_ANALYSIS,
} from "./core-ir-loops.ts";
import type { CoreLoopInductionAnalysis } from "./core-ir-loops.ts";
import { coreInstructionEffects } from "./core-ir-opcodes.ts";
import { coreTargetSupportsNumericFusionOperator } from "./core-ir-region-strategies.ts";
import {
	CORE_STRING_SPLIT_LENGTH_READ_LIMIT,
	CORE_STRING_SPAN_METHODS,
	CORE_STRING_SPAN_RANGE_METHODS,
	coreStringSpanRangeAcceptsArgumentCount,
	coreStringSpanMethodArgumentLimit,
	CORE_STRING_METHOD_CHAIN_ARRAY_SEARCHES,
	isCoreStringMethodChainOperation,
} from "./core-ir-regions.ts";
import type {
	CoreStringSpanConsumer,
	CoreStringSpanRangeOperation,
	CoreRegExpProjectionSelector,
	CoreStackObjectMaterialization,
} from "./core-ir-regions.ts";
import type {
	CoreCollectionBuiltinOperation,
	CorePlanIteratorCursorKind,
	CorePlanIteratorCursorProtocol,
	CoreStringMethodChainOperation,
} from "./core-ir-regions.ts";
import { analyzeCoreValueClasses } from "./core-ir-value-classes.ts";
import type { CoreValueClassAnalysis } from "./core-ir-value-classes.ts";
import {
	CORE_LOCAL_VALUE_KIND_ANALYSIS,
	analyzeCoreCapturedCellKinds,
	analyzeCoreLocalValueKinds,
	analyzeCoreValueKinds,
} from "./core-ir-value-kinds.ts";
import type { CoreValueKindAnalysis } from "./core-ir-value-kinds.ts";
import { coreFunctionId, coreOpcodeId } from "./core-ir.ts";
import type {
	CoreAccessMode,
	CoreBlockId,
	CoreFunctionId,
	CoreInstructionId,
	CoreOpcodeAccess,
	CoreValueId,
} from "./core-ir.ts";
import { coreNativeInvocationPreservesOperand } from "./core-native-invocations.ts";
import * as Op from "./core-opcode-ids.ts";
import type { CoreOptimizationOwnerRunner } from "./core-optimization-owners.ts";
import { CORE_OPTIMIZATION_OWNER } from "./core-optimization-owners.ts";
import { CORE_TERMINATOR_CODES } from "./core-store.ts";
import type { CoreFunctionStore, CoreProgram } from "./core-store.ts";

function instructionOperandCount(
	fn: CoreFunctionStore,
	instruction: CoreInstructionId,
): number {
	return fn.kernel.instructionOperandCount(instruction);
}

function instructionOperand(
	fn: CoreFunctionStore,
	instruction: CoreInstructionId,
	index: number,
): CoreValueId | undefined {
	if (index < 0 || index >= fn.kernel.instructionOperandCount(instruction)) {
		return undefined;
	}
	return fn.kernel.operandAt(fn.kernel.instructionOperandStart(instruction) + index);
}

function instructionResultCount(
	fn: CoreFunctionStore,
	instruction: CoreInstructionId,
): number {
	return fn.kernel.instructionResultCount(instruction);
}

function instructionResult(
	fn: CoreFunctionStore,
	instruction: CoreInstructionId,
	index: number,
): CoreValueId | undefined {
	if (index < 0 || index >= fn.kernel.instructionResultCount(instruction)) {
		return undefined;
	}
	return fn.kernel.resultAt(fn.kernel.instructionResultStart(instruction) + index);
}

function definingInstruction(
	fn: CoreFunctionStore,
	value: CoreValueId,
): CoreInstructionId | undefined {
	return fn.kernel.valueDefinitionKind(value) === 1
		? (fn.kernel.valueDefinitionOwner(value) as CoreInstructionId)
		: undefined;
}

function handlerBlock(
	fn: CoreFunctionStore,
	block: CoreBlockId,
): CoreBlockId | undefined {
	return fn.kernel.blockHandlerBlock(block);
}

export const CORE_OWN_DATA_CELL_FACT = "own-data-cell";
export const CORE_CONTAINED_AGGREGATE_OWN_SLOT_FACT = "contained-aggregate-own-slot";

export type CoreAccessKey =
	| { readonly kind: "string-constant"; readonly index: number }
	| { readonly kind: "operand"; readonly value: CoreValueId };

export type CoreOwnCell =
	| { readonly kind: "object-slot"; readonly key: number }
	| { readonly kind: "element"; readonly index: number };

interface CoreAllocationLayoutBase {
	readonly instruction: CoreInstructionId;
	readonly result: CoreValueId;
	readonly kind: "named-slots" | "indexed";
}

export interface CoreNamedAllocationLayout extends CoreAllocationLayoutBase {
	readonly kind: "named-slots";
	readonly keys: ReadonlyArray<number>;
	readonly initialValues: ReadonlyArray<CoreValueId>;
}

export interface CoreArrayElementLayout {
	readonly index: number;
	readonly value: CoreValueId;
	readonly definition: CoreInstructionId;
}

export interface CoreIndexedAllocationLayout extends CoreAllocationLayoutBase {
	readonly kind: "indexed";
	readonly length: number;
	readonly elements: ReadonlyMap<number, CoreArrayElementLayout>;
}

export type CoreAllocationLayout =
	| CoreNamedAllocationLayout
	| CoreIndexedAllocationLayout;

export type CoreAllocationEscape = "contained" | "escaped";

export interface CoreProvenance {
	readonly function: CoreFunctionId;
	readonly layouts: ReadonlyArray<CoreAllocationLayout>;
	readonly statistics: {
		readonly allocations: number;
		readonly contained: number;
		readonly escaped: number;
		readonly valueQueries: number;
		readonly layoutsMaterialized: number;
		readonly escapeChecks: number;
	};
	layout(allocation: CoreInstructionId): CoreAllocationLayout | undefined;
	allocationOf(value: CoreValueId): CoreAllocationLayout | undefined;
	escape(allocation: CoreInstructionId): CoreAllocationEscape;
	ownCell(
		base: CoreValueId,
		key: CoreAccessKey,
		mode: CoreAccessMode,
	): { readonly layout: CoreAllocationLayout; readonly cell: CoreOwnCell } | undefined;
	cannotBeHeldWeakly(value: CoreValueId): boolean;
}

export interface CoreProvenanceOptions {
	readonly canonicalRoots?: ReadonlyMap<CoreValueId, CoreValueId>;
	readonly index?: CoreLocalFactIndex | (() => CoreLocalFactIndex);
	readonly runOwner?: CoreOptimizationOwnerRunner;
	readonly onWork?: (kind: "layout" | "escape") => void;
	/** Assumptions for an isolated caller analysis; all conditional accesses must subsequently resolve. */
	readonly nonRetainingCallOperands?: ReadonlyMap<CoreInstructionId, ReadonlySet<number>>;
}

function numberArray(value: unknown): ReadonlyArray<number> | undefined {
	return Array.isArray(value) &&
		value.every((entry) => typeof entry === "number" && Number.isSafeInteger(entry))
		? value
		: undefined;
}

function canonicalArrayIndex(
	units: ReadonlyArray<number> | undefined,
): number | undefined {
	if (units === undefined || units.length === 0) return undefined;
	if (units.length > 1 && units[0] === 0x30) return undefined;
	let value = 0;
	for (const unit of units) {
		if (unit < 0x30 || unit > 0x39) return undefined;
		value = value * 10 + unit - 0x30;
		if (value > 0xffff_ffff) return undefined;
	}
	return value === 0xffff_ffff ? undefined : value;
}

function literalArrayIndex(
	fn: CoreFunctionStore,
	value: CoreValueId,
): number | undefined {
	const definition = definingInstruction(fn, value);
	if (definition === undefined || fn.instructionCode(definition) < 0) return undefined;
	const opcode = fn.instructionOpcode(definition) | 0;
	const immediate = fn.instructionAttributes(definition).value;
	return (opcode === Op.createNumber || opcode === Op.createF64) &&
		typeof immediate === "number" &&
		Number.isInteger(immediate) &&
		immediate >= 0 &&
		immediate <= 0xffff_fffe
		? Object.is(immediate, -0)
			? 0
			: immediate
		: undefined;
}

export function coreOwnCellForString(
	program: CoreProgram,
	index: number,
): CoreOwnCell | undefined {
	if (!Number.isSafeInteger(index) || index < 0) return undefined;
	const units = program.stringConstants[index];
	const element = canonicalArrayIndex(units);
	if (element !== undefined) return { kind: "element", index: element };
	const key =
		units === undefined
			? index
			: (program.stringConstantSlot(program.stringConstantText(index), "first") ?? index);
	return { kind: "object-slot", key };
}

function accessKey(
	fn: CoreFunctionStore,
	instruction: CoreInstructionId,
	access: CoreOpcodeAccess,
): CoreAccessKey | undefined {
	const attributes = fn.instructionAttributes(instruction);
	if (access.keyAttribute !== undefined) {
		const index = attributes[access.keyAttribute];
		return typeof index === "number" && Number.isSafeInteger(index)
			? { kind: "string-constant", index }
			: undefined;
	}
	if (access.keyOperand !== undefined) {
		const value = instructionOperand(fn, instruction, access.keyOperand);
		return value === undefined ? undefined : { kind: "operand", value };
	}
	return undefined;
}

function allocationLayout(
	fn: CoreFunctionStore,
	instruction: CoreInstructionId,
): CoreAllocationLayout | undefined {
	const descriptor = fn.registry.byId(fn.instructionOpcode(instruction));
	const allocation = descriptor.allocation;
	const result = instructionResult(fn, instruction, 0);
	if (allocation === undefined || result === undefined) return undefined;
	if (allocation.kind === "empty-object") {
		return Object.freeze({
			kind: "named-slots",
			instruction,
			result,
			keys: Object.freeze([]),
			initialValues: Object.freeze([]),
		});
	}
	const attributes = fn.instructionAttributes(instruction);
	if (allocation.kind === "indexed") {
		const length = attributes[allocation.lengthAttribute];
		if (
			typeof length !== "number" ||
			!Number.isSafeInteger(length) ||
			length < 0 ||
			length > 0xffff_ffff
		) {
			return undefined;
		}
		const elements = new Map<number, CoreArrayElementLayout>();
		const block = fn.instructionBlock(instruction);
		for (
			let candidate = fn.instructionNext(instruction);
			candidate !== undefined && fn.instructionBlock(candidate) === block;
			candidate = fn.instructionNext(candidate)
		) {
			if (fn.instructionCode(candidate) < 0) break;
			const operandCount = instructionOperandCount(fn, candidate);
			const baseUses: Array<number> = [];
			for (let operandIndex = 0; operandIndex < operandCount; operandIndex++) {
				if (instructionOperand(fn, candidate, operandIndex) === result) {
					baseUses.push(operandIndex);
				}
			}
			if (baseUses.length === 0) continue;
			const opcode = fn.instructionOpcode(candidate) | 0;
			if (opcode === Op.throwIfTdz && baseUses.length === 1 && baseUses[0] === 0)
				continue;
			if (opcode !== Op.defineProperty || baseUses.length !== 1 || baseUses[0] !== 0)
				break;
			const indexOperand = instructionOperand(fn, candidate, 1);
			const index =
				indexOperand === undefined ? undefined : literalArrayIndex(fn, indexOperand);
			const value = instructionOperand(fn, candidate, 2);
			if (index === undefined || index >= length || value === undefined) break;
			if (!elements.has(index)) {
				elements.set(index, { index, value, definition: candidate });
			}
		}
		return Object.freeze({
			kind: "indexed",
			instruction,
			result,
			length,
			elements,
		});
	}
	const keys = numberArray(attributes[allocation.keysAttribute]);
	if (keys === undefined || new Set(keys).size !== keys.length) return undefined;
	const valueCount =
		instructionOperandCount(fn, instruction) - allocation.firstValueOperand;
	if (valueCount !== keys.length) return undefined;
	const values = new Array<CoreValueId>(valueCount);
	for (let index = 0; index < valueCount; index++) {
		values[index] = instructionOperand(
			fn,
			instruction,
			allocation.firstValueOperand + index,
		)!;
	}
	return Object.freeze({
		kind: "named-slots",
		instruction,
		result,
		keys: Object.freeze([...keys]),
		initialValues: Object.freeze(values),
	});
}

function observesWithoutRetention(
	fn: CoreFunctionStore,
	instruction: CoreInstructionId,
): boolean {
	const descriptor = fn.registry.byId(fn.instructionOpcode(instruction));
	if (descriptor.observesOperands === true) return true;
	const operator = fn.instructionAttributes(instruction).operator;
	return (
		(descriptor.id === Op.binary && (operator === "===" || operator === "!==")) ||
		(descriptor.id === Op.unary && operator === "typeof")
	);
}

function isLengthCell(
	cell: CoreOwnCell,
	stringConstants: ReadonlyArray<ReadonlyArray<number>>,
): boolean {
	if (cell.kind !== "object-slot") return false;
	const units = stringConstants[cell.key];
	const length = [0x6c, 0x65, 0x6e, 0x67, 0x74, 0x68];
	return (
		units?.length === length.length &&
		units.every((unit, index) => unit === length[index])
	);
}

function baseAccessForOperand(
	fn: CoreFunctionStore,
	instruction: CoreInstructionId,
	operand: number,
): CoreOpcodeAccess | undefined {
	const opcode = fn.instructionOpcodeName(instruction);
	if (
		![
			"defineProperty",
			"loadProperty",
			"loadPropertyStatic",
			"loadPropertyStaticShapeCase",
			"storeProperty",
			"storePropertyStatic",
		].includes(opcode)
	)
		return undefined;
	let matched: CoreOpcodeAccess | undefined;
	for (const access of fn.registry.byId(fn.instructionOpcode(instruction)).accesses ??
		[]) {
		if (access.baseOperand !== operand || access.family !== "object-slot") continue;
		if (
			matched !== undefined &&
			(matched.family !== access.family ||
				matched.mode !== access.mode ||
				matched.keyAttribute !== access.keyAttribute ||
				matched.keyOperand !== access.keyOperand)
		) {
			return undefined;
		}
		matched = access;
	}
	return matched;
}

export function buildCoreProvenance(
	program: CoreProgram,
	fn: CoreFunctionStore,
	cfg: CoreControlFlow,
	options: CoreProvenanceOptions = {},
): CoreProvenance {
	const roots = options.canonicalRoots ?? coreCanonicalValueRoots(fn, cfg);
	let localIndex: CoreLocalFactIndex | undefined;
	const index = (): CoreLocalFactIndex =>
		(localIndex ??=
			typeof options.index === "function"
				? options.index()
				: (options.index ?? buildCoreLocalFactIndex(fn, roots)));
	const generation = program.generation,
		versions = fn.versions,
		dataVersion = program.programVersion("data");
	const dependencies = ["body", "cfg", "exceptionFlow", "memoryEffects"] as const;
	const assertCurrent = (representations = false): void => {
		if (
			program.generation !== generation ||
			program.function(fn.id) !== fn ||
			program.programVersion("data") !== dataVersion ||
			(representations && versions.representations !== fn.version("representations")) ||
			dependencies.some((domain) => versions[domain] !== fn.version(domain))
		)
			throw new Error("Stale allocation provenance analysis");
	};
	const run = <T>(kind: "layout" | "escape", compute: () => T): T => {
		options.onWork?.(kind);
		return options.runOwner === undefined
			? compute()
			: options.runOwner(
					CORE_OPTIMIZATION_OWNER.localFactAndProvenanceConstruction,
					compute,
				);
	};
	const root = (value: CoreValueId): CoreValueId => roots.get(value) ?? value;
	const layoutsByInstruction = new Map<CoreInstructionId, CoreAllocationLayout | null>();
	let layoutsMaterialized = 0,
		escapeChecks = 0;
	const layout = (instruction: CoreInstructionId): CoreAllocationLayout | undefined => {
		assertCurrent();
		const known = layoutsByInstruction.get(instruction);
		if (known !== undefined) return known ?? undefined;
		if (!fn.isInstructionLive(instruction) || fn.instructionCode(instruction) < 0)
			return undefined;
		const result = run("layout", () => allocationLayout(fn, instruction));
		layoutsMaterialized++;
		layoutsByInstruction.set(instruction, result ?? null);
		return result;
	};
	let allocationInstructions: Array<CoreInstructionId> | undefined;
	let allocationsByRoot: Map<CoreValueId, Array<CoreInstructionId>> | undefined;
	const allocationIndex = (): Map<CoreValueId, Array<CoreInstructionId>> => {
		if (allocationsByRoot !== undefined) return allocationsByRoot;
		allocationInstructions = [];
		allocationsByRoot = new Map();
		const kernel = fn.kernel;
		for (const block of fn.blockIds())
			for (
				let instructionRow = fn.blockFirstInstruction(block);
				instructionRow >= 0;
				instructionRow = kernel.instructionNext(instructionRow as CoreInstructionId)
			) {
				const instruction = instructionRow as CoreInstructionId;
				if (kernel.instructionOpcode(instruction) < 0) continue;
				if (fn.registry.byId(fn.instructionOpcode(instruction)).allocation === undefined)
					continue;
				const result = instructionResult(fn, instruction, 0);
				if (result === undefined) continue;
				allocationInstructions.push(instruction);
				const resolved = root(result),
					bucket = allocationsByRoot.get(resolved) ?? [];
				bucket.push(instruction);
				allocationsByRoot.set(resolved, bucket);
			}
		return allocationsByRoot;
	};
	const layoutByRoot = new Map<CoreValueId, CoreAllocationLayout | null>();
	const resolveLayout = (valueRoot: CoreValueId): CoreAllocationLayout | undefined => {
		const cached = layoutByRoot.get(valueRoot);
		if (cached !== undefined) return cached ?? undefined;
		let found: CoreAllocationLayout | undefined;
		for (const instruction of allocationIndex().get(valueRoot) ?? []) {
			const candidate = layout(instruction);
			if (candidate === undefined) continue;
			if (found !== undefined) {
				layoutByRoot.set(valueRoot, null);
				return undefined;
			}
			found = candidate;
		}
		layoutByRoot.set(valueRoot, found ?? null);
		return found;
	};
	let allLayouts: ReadonlyArray<CoreAllocationLayout> | undefined;
	const layouts = (): ReadonlyArray<CoreAllocationLayout> => {
		assertCurrent();
		allocationIndex();
		return (allLayouts ??= Object.freeze(
			allocationInstructions!
				.map(layout)
				.filter((value): value is CoreAllocationLayout => value !== undefined),
		));
	};
	let valueQueries = 0;
	const allocationOf = (value: CoreValueId): CoreAllocationLayout | undefined => {
		assertCurrent();
		valueQueries++;
		return resolveLayout(root(value));
	};
	const cellForString = (index: number): CoreOwnCell | undefined =>
		coreOwnCellForString(program, index);
	const keyCells = new Map<CoreValueId, CoreOwnCell | null>();
	const cellForValue = (value: CoreValueId): CoreOwnCell | undefined => {
		const valueRoot = root(value);
		const cached = keyCells.get(valueRoot);
		if (cached !== undefined || keyCells.has(valueRoot)) return cached ?? undefined;
		const definition = definingInstruction(fn, valueRoot);
		if (definition === undefined || fn.instructionCode(definition) < 0) {
			keyCells.set(valueRoot, null);
			return undefined;
		}
		const opcode = fn.instructionOpcode(definition) | 0;
		const immediate = fn.instructionAttributes(definition);
		let cell: CoreOwnCell | undefined;
		if (opcode === Op.createString && typeof immediate.stringIndex === "number") {
			cell = cellForString(immediate.stringIndex);
		} else if (
			(opcode === Op.createNumber || opcode === Op.createF64) &&
			typeof immediate.value === "number" &&
			Number.isInteger(immediate.value) &&
			immediate.value >= 0 &&
			immediate.value <= 0xffff_fffe
		) {
			cell = {
				kind: "element",
				index: Object.is(immediate.value, -0) ? 0 : immediate.value,
			};
		}
		keyCells.set(valueRoot, cell ?? null);
		return cell;
	};
	const cellForKey = (key: CoreAccessKey): CoreOwnCell | undefined =>
		key.kind === "string-constant" ? cellForString(key.index) : cellForValue(key.value);
	const cellBelongs = (
		layout: CoreAllocationLayout,
		cell: CoreOwnCell,
		mode: CoreAccessMode,
	): boolean =>
		layout.kind === "named-slots"
			? cell.kind === "object-slot" && layout.keys.includes(cell.key)
			: (isLengthCell(cell, program.stringConstants) && mode === "read") ||
				(cell.kind === "element" && layout.elements.has(cell.index));

	const escapes = new Map<CoreInstructionId, CoreAllocationEscape>();
	const escape = (allocation: CoreInstructionId): CoreAllocationEscape => {
		assertCurrent();
		const known = escapes.get(allocation);
		if (known !== undefined) return known;
		const candidate = layout(allocation);
		if (candidate === undefined || resolveLayout(root(candidate.result)) !== candidate)
			return "contained";
		const result = run("escape", (): CoreAllocationEscape => {
			escapeChecks++;
			const layout = candidate;
			const valueRoot = root(layout.result);
			if (index().controlUses.has(valueRoot)) return "escaped";
			for (const { instruction, position: operand } of index().uses.get(valueRoot) ??
				[]) {
				if (fn.instructionCode(instruction) < 0) {
					return "escaped";
				}
				const opcode = fn.instructionOpcode(instruction) | 0;
				if (
					opcode === Op.move ||
					opcode === Op.throwIfTdz ||
					opcode === Op.rootUse ||
					observesWithoutRetention(fn, instruction) ||
					coreNativeInvocationPreservesOperand(fn, instruction, operand) ||
					options.nonRetainingCallOperands?.get(instruction)?.has(operand) === true
				) {
					continue;
				}
				const access = baseAccessForOperand(fn, instruction, operand);
				const key = access === undefined ? undefined : accessKey(fn, instruction, access);
				const cell = key === undefined ? undefined : cellForKey(key);
				if (
					access === undefined ||
					cell === undefined ||
					!cellBelongs(layout, cell, access.mode)
				) {
					return "escaped";
				}
			}
			return "contained";
		});
		escapes.set(allocation, result);
		return result;
	};
	const ownCell = (
		base: CoreValueId,
		key: CoreAccessKey,
		mode: CoreAccessMode,
	):
		| { readonly layout: CoreAllocationLayout; readonly cell: CoreOwnCell }
		| undefined => {
		const layout = allocationOf(base);
		if (layout === undefined) return undefined;
		const cell = cellForKey(key);
		return cell !== undefined &&
			cellBelongs(layout, cell, mode) &&
			escape(layout.instruction) === "contained"
			? { layout, cell }
			: undefined;
	};
	const cannotBeHeldWeakly = (value: CoreValueId): boolean => {
		assertCurrent(true);
		if (fn.valueRepresentation(value) !== "boxed") return true;
		const definition = definingInstruction(fn, root(value));
		return (
			definition !== undefined &&
			fn.instructionCode(definition) >= 0 &&
			fn.registry.byId(fn.instructionOpcode(definition)).resultCannotBeHeldWeakly === true
		);
	};
	const result: CoreProvenance = {
		function: fn.id,
		get layouts() {
			return layouts();
		},
		statistics: {
			get allocations() {
				return layouts().length;
			},
			get contained() {
				return layouts().filter((layout) => escape(layout.instruction) === "contained")
					.length;
			},
			get escaped() {
				return layouts().filter((layout) => escape(layout.instruction) === "escaped")
					.length;
			},
			get valueQueries() {
				return valueQueries;
			},
			get layoutsMaterialized() {
				return layoutsMaterialized;
			},
			get escapeChecks() {
				return escapeChecks;
			},
		},
		layout,
		allocationOf,
		escape,
		ownCell,
		cannotBeHeldWeakly,
	};
	return Object.freeze(result);
}

export function analyzeCoreProvenance(
	program: CoreProgram,
	functionId: CoreFunctionId,
	options: CoreProvenanceOptions = {},
): CoreProvenance {
	const fn = program.function(functionId);
	return buildCoreProvenance(
		program,
		fn,
		buildCoreControlFlow(program, functionId),
		options,
	);
}

export interface CoreLocalFactBundle {
	readonly function: CoreFunctionId;
	readonly control: CoreControlFlow;
	readonly roots: ReadonlyMap<CoreValueId, CoreValueId>;
	readonly index: CoreLocalFactIndex;
	readonly valueKinds: CoreValueKindAnalysis;
	readonly provenance: CoreProvenance;
	readonly valueClasses: CoreValueClassAnalysis;
}

export const CORE_LOCAL_FACT_INDEX_ANALYSIS: CoreAnalysisDefinition<CoreLocalFactIndex> =
	{
		key: "local-fact-index",
		scope: "function",
		owner: CORE_OPTIMIZATION_OWNER.localFactAndProvenanceConstruction,
		functionDependencies: ["body", "cfg", "exceptionFlow", "memoryEffects"],
		compute({ program, request, get }) {
			if (request.scope !== "function")
				throw new Error("Expected function analysis request");
			return buildCoreLocalFactIndex(
				program.function(request.function),
				get(CORE_CANONICAL_VALUE_ROOTS_ANALYSIS, request),
			);
		},
	};

export const CORE_LOCAL_ALLOCATION_PROVENANCE_ANALYSIS: CoreAnalysisDefinition<CoreProvenance> =
	{
		key: "local-allocation-provenance",
		scope: "function",
		owner: CORE_OPTIMIZATION_OWNER.localFactAndProvenanceConstruction,
		functionDependencies: [
			"body",
			"cfg",
			"exceptionFlow",
			"memoryEffects",
			"representations",
		],
		programDependencies: ["data"],
		compute({ program, request, get, runOwner, recordResult }) {
			if (request.scope !== "function")
				throw new Error("Expected function analysis request");
			return buildCoreProvenance(
				program,
				program.function(request.function),
				get(CORE_CONTROL_FLOW_BUNDLE_ANALYSIS, request).exceptional(),
				{
					canonicalRoots: get(CORE_CANONICAL_VALUE_ROOTS_ANALYSIS, request),
					index: () => get(CORE_LOCAL_FACT_INDEX_ANALYSIS, request),
					runOwner,
					onWork:
						recordResult === undefined
							? undefined
							: (kind) => recordResult({ provenanceWork: kind }),
				},
			);
		},
	};

export const CORE_LOCAL_FACT_BUNDLE_ANALYSIS: CoreAnalysisDefinition<CoreLocalFactBundle> =
	{
		key: "local-fact-bundle",
		scope: "function",
		functionDependencies: [
			"body",
			"cfg",
			"exceptionFlow",
			"facts",
			"memoryEffects",
			"representations",
			"specializationInputs",
		],
		programDependencies: ["data"],
		contextIdentity: (context) => context.facts.world.primordialPolicy,
		compute({ program, context, request, get, runOwner, recordResult }) {
			if (request.scope !== "function")
				throw new Error("Expected function analysis request");
			const functionId = request.function;
			const control = get(CORE_CONTROL_FLOW_BUNDLE_ANALYSIS, request).exceptional();
			const roots = get(CORE_CANONICAL_VALUE_ROOTS_ANALYSIS, request);
			let localIndex: CoreLocalFactIndex | undefined;
			let valueKindAnalysis: CoreValueKindAnalysis | undefined;
			let provenanceAnalysis: CoreProvenance | undefined;
			let valueClassAnalysis: CoreValueClassAnalysis | undefined;
			const index = (): CoreLocalFactIndex =>
				(localIndex ??= get(CORE_LOCAL_FACT_INDEX_ANALYSIS, request));
			return Object.freeze({
				function: functionId,
				control,
				roots,
				get index() {
					return index();
				},
				get valueKinds() {
					return (valueKindAnalysis ??= get(CORE_LOCAL_VALUE_KIND_ANALYSIS, request));
				},
				get provenance() {
					return (provenanceAnalysis ??= get(
						CORE_LOCAL_ALLOCATION_PROVENANCE_ANALYSIS,
						request,
					));
				},
				get valueClasses() {
					return (valueClassAnalysis ??= runOwner(
						CORE_OPTIMIZATION_OWNER.localFactAndProvenanceConstruction,
						() =>
							analyzeCoreValueClasses(
								program,
								functionId,
								context,
								roots,
								index,
								() => get(CORE_LOOP_INDUCTION_ANALYSIS, request),
								{
									runOwner,
									onContainment:
										recordResult === undefined
											? undefined
											: () => recordResult({ valueClassContainment: true }),
								},
							),
					));
				},
			});
		},
	};

export type CoreLocalSpecializationCandidateKind =
	| "stack-object"
	| "dense-array"
	| "numeric-fusion"
	| "string-split-projection"
	| "string-span"
	| "regexp-exec-projection"
	| "regexp-iterator-projection"
	| "string-method-chain"
	| "builtin-collection-call-chain"
	| CorePlanIteratorCursorKind
	| "iterator-result-virtualization"
	| "iterator-entry-pair-virtualization"
	| "fresh-array-length"
	| "indexed-length-loop"
	| "function-call-chain"
	| "string-split-cursor";

interface CoreLocalSpecializationCandidateBase<
	Kind extends CoreLocalSpecializationCandidateKind,
> {
	readonly key: string;
	readonly kind: Kind;
	readonly function: CoreFunctionId;
	readonly root: CoreInstructionId;
	readonly allocation?: CoreInstructionId;
	readonly instructions: ReadonlyArray<CoreInstructionId>;
	readonly fanOut: number;
}

export interface CoreStackObjectCandidate extends CoreLocalSpecializationCandidateBase<"stack-object"> {
	readonly allocation: CoreInstructionId;
	readonly mode: "elided" | "activation-local";
	readonly slotCount: number;
	readonly accesses: ReadonlyArray<{
		readonly instruction: CoreInstructionId;
		readonly slot: number;
	}>;
	readonly materializations: ReadonlyArray<CoreStackObjectMaterialization>;
	/** For a call allocation, the string constant of each field's key. */
	readonly keys?: ReadonlyArray<number>;
}

export interface CoreContainedDenseArrayCandidate extends CoreLocalSpecializationCandidateBase<"dense-array"> {
	readonly mode: "contained";
	readonly allocation: CoreInstructionId;
}

export interface CoreFreshDenseArrayCandidate extends CoreLocalSpecializationCandidateBase<"dense-array"> {
	readonly mode: "fresh-indexed-fill";
	readonly allocation: CoreInstructionId;
	readonly store: CoreInstructionId;
	readonly loopHeader: CoreBlockId;
	readonly length: number;
}

export type CoreDenseArrayCandidate =
	| CoreContainedDenseArrayCandidate
	| CoreFreshDenseArrayCandidate;

export interface CoreStringSplitProjectionCandidate extends CoreLocalSpecializationCandidateBase<"string-split-projection"> {
	readonly property?: CoreInstructionId;
	readonly call: CoreInstructionId;
	readonly separator: CoreInstructionId;
	readonly separatorStringIndex: number;
	readonly resultValues: ReadonlyArray<CoreValueId>;
	readonly loads: ReadonlyArray<
		| {
				readonly instruction: CoreInstructionId;
				readonly kind: "element";
				readonly index: number;
				readonly key: CoreInstructionId;
		  }
		| {
				readonly instruction: CoreInstructionId;
				readonly kind: "length";
		  }
	>;
}

export interface CoreStringSpanCandidate extends CoreLocalSpecializationCandidateBase<"string-span"> {
	readonly property?: CoreInstructionId;
	readonly call: CoreInstructionId;
	readonly rangeOperation: CoreStringSpanRangeOperation;
	readonly resultValues: ReadonlyArray<CoreValueId>;
	readonly consumers: ReadonlyArray<CoreStringSpanConsumer>;
	readonly exceptionalBlocks: ReadonlyArray<CoreBlockId>;
}

export interface CoreRegExpExecProjectionCandidate extends CoreLocalSpecializationCandidateBase<"regexp-exec-projection"> {
	readonly operation: "RegExp.prototype.exec" | "String.prototype.match";
	readonly property?: CoreInstructionId;
	readonly call: CoreInstructionId;
	readonly resultValues: ReadonlyArray<CoreValueId>;
	readonly groupsValues: ReadonlyArray<CoreValueId>;
	readonly nullChecks: ReadonlyArray<{
		readonly comparison: CoreInstructionId;
		readonly nullValue: CoreInstructionId;
	}>;
	readonly lockedLiteral?: {
		readonly constructorIntrinsic: CoreInstructionId;
		readonly construct: CoreInstructionId;
	};
	readonly loads: ReadonlyArray<{
		readonly instruction: CoreInstructionId;
		readonly key?: CoreInstructionId;
		readonly selector: CoreRegExpProjectionSelector;
		readonly consumer?:
			| { readonly kind: "length"; readonly property: CoreInstructionId }
			| {
					readonly kind: "charCodeAtZero";
					readonly property: CoreInstructionId;
					readonly call: CoreInstructionId;
					readonly zero?: CoreInstructionId;
			  }
			| {
					readonly kind: "number";
					readonly intrinsic?: CoreInstructionId;
					readonly call: CoreInstructionId;
			  }
			| {
					readonly kind: "asciiCaseLength";
					readonly upperProperty: CoreInstructionId;
					readonly upperCall: CoreInstructionId;
					readonly lowerProperty: CoreInstructionId;
					readonly lowerCall: CoreInstructionId;
					readonly resultMoves: ReadonlyArray<CoreInstructionId>;
					readonly lengthProperty: CoreInstructionId;
			  };
	}>;
}

export interface CoreRegExpIteratorProjectionCandidate extends CoreLocalSpecializationCandidateBase<"regexp-iterator-projection"> {
	readonly step: CoreInstructionId;
	readonly doneBranch: CoreInstructionId;
	readonly exitBlock: CoreBlockId;
	readonly resultValues: ReadonlyArray<CoreValueId>;
	readonly exceptionalBlocks: ReadonlyArray<CoreBlockId>;
	readonly loads: ReadonlyArray<{
		readonly instruction: CoreInstructionId;
		readonly key: CoreInstructionId;
		readonly captureIndex: number;
		readonly numberIntrinsic?: CoreInstructionId;
		readonly numberCall: CoreInstructionId;
	}>;
}

export interface CoreStringMethodChainCandidate extends CoreLocalSpecializationCandidateBase<"string-method-chain"> {
	readonly property: CoreInstructionId;
	readonly call: CoreInstructionId;
	readonly operation: CoreStringMethodChainOperation;
	readonly bounded?: {
		readonly length: CoreInstructionId;
		readonly comparison: CoreInstructionId;
		readonly update: CoreInstructionId;
	};
	readonly exceptionalBlocks: ReadonlyArray<CoreBlockId>;
}

export interface CoreBuiltinCollectionCallCandidate extends CoreLocalSpecializationCandidateBase<"builtin-collection-call-chain"> {
	readonly property: CoreInstructionId;
	readonly call: CoreInstructionId;
	readonly operation: CoreCollectionBuiltinOperation;
	readonly receiverBrand?: CoreExactCollectionBrand;
	readonly calleeGuardCanBeElided: boolean;
	readonly exceptionalBlocks: ReadonlyArray<CoreBlockId>;
}

export interface CoreIteratorCursorCandidate extends CoreLocalSpecializationCandidateBase<CorePlanIteratorCursorKind> {
	readonly initialize: CoreInstructionId;
	readonly steps: ReadonlyArray<CoreInstructionId>;
	readonly protocol: CorePlanIteratorCursorProtocol;
	readonly exceptionalBlocks: ReadonlyArray<CoreBlockId>;
	/** Present when the iterator and its next method reach only these closes and the steps. */
	readonly closes?: ReadonlyArray<CoreInstructionId>;
}

export interface CoreIteratorResultVirtualizationCandidate extends CoreLocalSpecializationCandidateBase<"iterator-result-virtualization"> {
	readonly steps: ReadonlyArray<CoreInstructionId>;
	readonly exceptionalBlocks: ReadonlyArray<CoreBlockId>;
}

export interface CoreIteratorEntryPairVirtualizationCandidate extends CoreLocalSpecializationCandidateBase<"iterator-entry-pair-virtualization"> {
	readonly cursorInitialize: CoreInstructionId;
	readonly outerStep: CoreInstructionId;
	readonly innerInitialize: CoreInstructionId;
	readonly innerSteps: readonly [CoreInstructionId, CoreInstructionId];
	readonly innerCloses: ReadonlyArray<CoreInstructionId>;
	readonly exceptionalBlocks: ReadonlyArray<CoreBlockId>;
}

export interface CoreFreshArrayLengthCandidate extends CoreLocalSpecializationCandidateBase<"fresh-array-length"> {
	readonly allocation: CoreInstructionId;
	readonly load: CoreInstructionId;
	readonly length: number;
	readonly exceptionalBlocks: ReadonlyArray<CoreBlockId>;
}

export interface CoreIndexedLengthLoopCandidate extends CoreLocalSpecializationCandidateBase<"indexed-length-loop"> {
	readonly load: CoreInstructionId;
	readonly comparison: CoreInstructionId;
	readonly lengthPosition: 1 | 2;
	readonly reverseInduction?: {
		readonly coercion: CoreInstructionId;
		readonly update: CoreInstructionId;
	};
	readonly elements: ReadonlyArray<{
		readonly instruction: CoreInstructionId;
		readonly kind: "load" | "store";
		readonly arrayIndexIsUint32: boolean;
		readonly index?: CoreInstructionId;
	}>;
	readonly exceptionalBlocks: ReadonlyArray<CoreBlockId>;
}

export interface CoreFunctionCallChainCandidate extends CoreLocalSpecializationCandidateBase<"function-call-chain"> {
	readonly property: CoreInstructionId;
	readonly call: CoreInstructionId;
	readonly targetFunction?: CoreFunctionId;
	readonly exceptionalBlocks: ReadonlyArray<CoreBlockId>;
}

export interface CoreStringSplitCursorCandidate extends CoreLocalSpecializationCandidateBase<"string-split-cursor"> {
	readonly property?: CoreInstructionId;
	readonly call: CoreInstructionId;
	readonly length: CoreInstructionId;
	readonly compare: CoreInstructionId;
	readonly branch: CoreInstructionId;
	readonly element: CoreInstructionId;
	readonly trimProperty: CoreInstructionId;
	readonly trimCall: CoreInstructionId;
	readonly advance?: CoreInstructionId;
	readonly increment: CoreInstructionId;
	readonly backedge: CoreInstructionId;
	readonly resultValues: ReadonlyArray<CoreValueId>;
	readonly primitiveStringLengths: ReadonlyArray<CoreInstructionId>;
	readonly exitBlock: CoreBlockId;
	readonly exceptionalBlocks: ReadonlyArray<CoreBlockId>;
}

export type CoreLocalSpecializationCandidate =
	| (CoreLocalSpecializationCandidateBase<"numeric-fusion"> & {
			readonly representation:
				| "binary-pairs-f64"
				| "binary-pairs-truncating-i32"
				| "bigint-wrap-u64";
			readonly bigIntWrapLeaves?: ReadonlyArray<CoreBigIntWrapLeaf>;
			readonly carried?: CoreBigIntWrapCarry;
	  })
	| CoreStackObjectCandidate
	| CoreDenseArrayCandidate
	| CoreStringSplitProjectionCandidate
	| CoreStringSpanCandidate
	| CoreRegExpExecProjectionCandidate
	| CoreRegExpIteratorProjectionCandidate
	| CoreStringMethodChainCandidate
	| CoreBuiltinCollectionCallCandidate
	| CoreIteratorCursorCandidate
	| CoreIteratorResultVirtualizationCandidate
	| CoreIteratorEntryPairVirtualizationCandidate
	| CoreFreshArrayLengthCandidate
	| CoreIndexedLengthLoopCandidate
	| CoreFunctionCallChainCandidate
	| CoreStringSplitCursorCandidate;

export interface CoreLocalSpecializationCandidates {
	readonly candidates: ReadonlyArray<CoreLocalSpecializationCandidate>;
	readonly largestFanOut: number;
}

const MAX_FRESH_DENSE_INDEXED_RESERVE = 65_536;
const NUMERIC_FUSION_CHAIN_LIMIT = 16;
const FRESH_DENSE_NUMERIC_OPERATORS: ReadonlySet<string> = new Set([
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
	">>>",
]);

interface CoreStackObjectControlUses {
	readonly escapingRoots: ReadonlySet<CoreValueId>;
	readonly returns: ReadonlyMap<CoreValueId, ReadonlyArray<CoreInstructionId>>;
	readonly reachesExceptionTransport: ReadonlySet<CoreBlockId>;
}

function stackObjectControlUses(
	fn: CoreFunctionStore,
	control: CoreControlFlow,
	roots: ReadonlyMap<CoreValueId, CoreValueId>,
): CoreStackObjectControlUses {
	const root = (value: CoreValueId): CoreValueId => roots.get(value) ?? value;
	const escapingRoots = new Set<CoreValueId>();
	const returns = new Map<CoreValueId, Array<CoreInstructionId>>();
	const reachesExceptionTransport = new Set<CoreBlockId>();
	for (const block of control.reachable) {
		const handler = handlerBlock(fn, block);
		if (handler !== undefined) {
			reachesExceptionTransport.add(block);
			reachesExceptionTransport.add(handler);
		}
		const handlerArgumentStart = fn.kernel.blockHandlerArgumentStart(block);
		const handlerArgumentCount = fn.kernel.blockHandlerArgumentCount(block);
		for (let index = 0; index < handlerArgumentCount; index++) {
			escapingRoots.add(root(fn.kernel.handlerArgumentAt(handlerArgumentStart + index)));
		}
		const incoming = control.predecessors[block] ?? [];
		const parameterStart = fn.kernel.blockParameterStart(block);
		const parameterCount = fn.kernel.blockParameterCount(block);
		for (let index = 0; index < parameterCount; index++) {
			const parameter = root(fn.kernel.blockParameterValue(parameterStart + index));
			for (const edge of incoming) {
				if (!control.reachable.has(control.edges.from(edge))) continue;
				const argument = control.edges.argument(
					edge,
					control.edges.kind(edge) === "exceptional" ? index - 1 : index,
				);
				if (argument === undefined) continue;
				const argumentRoot = root(argument);
				if (argumentRoot !== parameter) escapingRoots.add(argumentRoot);
			}
		}
		const terminator = fn.blockTerminator(block);
		const value = instructionOperand(fn, terminator, 0);
		if (value === undefined) continue;
		const valueRoot = root(value);
		const kind = fn.instructionCode(terminator) | 0;
		if (kind === CORE_TERMINATOR_CODES.return) {
			const instructions = returns.get(valueRoot);
			if (instructions === undefined) returns.set(valueRoot, [terminator]);
			else instructions.push(terminator);
		} else if (
			kind === CORE_TERMINATOR_CODES.throw ||
			kind === CORE_TERMINATOR_CODES.branch ||
			kind === CORE_TERMINATOR_CODES.guard ||
			kind === CORE_TERMINATOR_CODES.switch
		) {
			escapingRoots.add(valueRoot);
		}
	}
	const pending = [...reachesExceptionTransport];
	while (pending.length > 0) {
		const block = pending.pop()!;
		for (const edge of control.predecessors[block] ?? []) {
			if (
				control.edges.kind(edge) !== "ordinary" ||
				reachesExceptionTransport.has(control.edges.from(edge))
			)
				continue;
			reachesExceptionTransport.add(control.edges.from(edge));
			pending.push(control.edges.from(edge));
		}
	}
	return { escapingRoots, returns, reachesExceptionTransport };
}

/**
 * Whether a call in `fn` borrows a literal with `keys` as argument `argument`: a C
 * library binding that only reads the struct before its C call.
 */
type CoreStackObjectLender = (
	call: CoreInstructionId,
	argument: number,
	allocation: CoreNamedAllocationLayout,
) => boolean;

/**
 * What C library calls in `fn` offer stack objects: struct arguments they borrow, and
 * struct results they write into a stack object, as allocations of the struct's keys.
 */
function foreignStackObjects(
	program: CoreProgram,
	fn: CoreFunctionStore,
	context: CoreCompilationContext | undefined,
): {
	readonly lender?: CoreStackObjectLender;
	readonly layouts: ReadonlyArray<CoreNamedAllocationLayout>;
} {
	if (context === undefined) return { layouts: [] };
	const calls = coreForeignCalls(
		fn,
		coreForeignSlots(context.data.hostInstallCandidates),
	);
	if (calls.size === 0) return { layouts: [] };
	return {
		lender: (call, argument, allocation) => {
			const entry = calls.get(call);
			if (entry === undefined) return false;
			// A struct result lends by the binding's own field names, which the program
			// need not spell, as in `DrawRectangleRec(rect, Fade(SKYBLUE, 0.5))`.
			const names =
				calls.get(allocation.instruction)?.into?.fields ??
				allocation.keys.map((key) =>
					key < 0 ? undefined : program.stringConstantText(key),
				);
			return coreForeignBorrows(entry, argument, names);
		},
		layouts: coreForeignRecordResults(program, fn, calls).map(
			({ instruction, result, keys }) => ({
				kind: "named-slots" as const,
				instruction,
				result,
				keys,
				initialValues: [],
			}),
		),
	};
}

/** A loop consumes its carried object before replacing the site's storage. */
function unconditionalStackObjectRecurrence(
	fn: CoreFunctionStore,
	allocation: CoreInstructionId,
	allocationRoot: CoreValueId,
	aliases: ReadonlySet<CoreValueId>,
	roots: ReadonlyMap<CoreValueId, CoreValueId>,
	control: CoreControlFlow,
	index: CoreLocalFactIndex,
	returns: ReadonlyMap<CoreValueId, ReadonlyArray<CoreInstructionId>>,
): boolean {
	if (aliases.size !== 2) return false;
	const carried = [...aliases].find((root) => root !== allocationRoot)!;
	const root = (value: CoreValueId): CoreValueId => roots.get(value) ?? value;
	const allocationBlock = fn.instructionBlock(allocation);
	for (const loop of control.loops) {
		if (!loop.blocks.has(allocationBlock)) continue;
		const start = fn.kernel.blockParameterStart(loop.header);
		let parameter = -1;
		for (let offset = 0; offset < fn.kernel.blockParameterCount(loop.header); offset++)
			if (root(fn.kernel.blockParameterValue(start + offset)) === carried) {
				if (parameter >= 0) return false;
				parameter = offset;
			}
		if (parameter < 0) continue;
		const incoming = control.predecessors[loop.header] ?? [];
		if (!incoming.some((edge) => !loop.blocks.has(control.edges.from(edge))))
			return false;
		if (
			incoming.some((edge) => {
				const argument = control.edges.argument(edge, parameter);
				return (
					control.edges.kind(edge) !== "ordinary" ||
					argument === undefined ||
					(loop.blocks.has(control.edges.from(edge))
						? root(argument) !== allocationRoot ||
							!control.dominates(allocationBlock, control.edges.from(edge))
						: aliases.has(root(argument)))
				);
			})
		)
			return false;

		// Rebinding the header parameter ends the previous value's lifetime. Until
		// then, neither a saved alias nor a second execution of the producer is safe.
		const after = new Set<CoreBlockId>();
		const pending = (control.successors[allocationBlock] ?? [])
			.filter((edge) => control.edges.kind(edge) === "ordinary")
			.map((edge) => control.edges.to(edge));
		while (pending.length > 0) {
			const block = pending.pop()!;
			if (block === loop.header || after.has(block)) continue;
			if (block === allocationBlock) return false;
			after.add(block);
			for (const edge of control.successors[block] ?? [])
				if (control.edges.kind(edge) === "ordinary") pending.push(control.edges.to(edge));
		}
		const staleUse = (instruction: CoreInstructionId): boolean => {
			const block = fn.instructionBlock(instruction);
			return (
				after.has(block) ||
				(block === allocationBlock &&
					index.locationIndices[instruction]! > index.locationIndices[allocation]!)
			);
		};
		if (
			(index.uses.get(carried) ?? []).some(
				({ instruction }) =>
					control.reachable.has(fn.instructionBlock(instruction)) &&
					staleUse(instruction),
			)
		)
			return false;
		if ((returns.get(carried) ?? []).some(staleUse)) return false;
		for (const block of [allocationBlock, ...after])
			if (
				(control.successors[block] ?? []).some((edge) =>
					control.edges.arguments(edge).some((value) => root(value) === carried),
				)
			)
				return false;
		return true;
	}
	return false;
}

function consumedStackObjectRecurrence(
	fn: CoreFunctionStore,
	allocation: CoreInstructionId,
	allocationRoot: CoreValueId,
	aliases: ReadonlySet<CoreValueId>,
	roots: ReadonlyMap<CoreValueId, CoreValueId>,
	control: CoreControlFlow,
	index: CoreLocalFactIndex,
	returns: ReadonlyMap<CoreValueId, ReadonlyArray<CoreInstructionId>>,
): boolean {
	if (
		unconditionalStackObjectRecurrence(
			fn,
			allocation,
			allocationRoot,
			aliases,
			roots,
			control,
			index,
			returns,
		)
	)
		return true;
	if (!control.loops.some((loop) => loop.blocks.has(fn.instructionBlock(allocation))))
		return false;
	const related = (value: CoreValueId): boolean => aliases.has(roots.get(value) ?? value);
	const values = [...fn.valueIds()].filter(related);
	const outside = 1,
		current = 2,
		expired = 4;
	type State = Map<CoreValueId, number>;
	const initial = new Map(values.map((value) => [value, outside]));
	const incoming = new Map<CoreBlockId, State>([[fn.entry, initial]]);
	const pending = [fn.entry];
	const queued = new Set(pending);
	let produced = false;
	const stateOf = (state: State, value: CoreValueId): number =>
		state.get(value) ?? outside;
	const merge = (block: CoreBlockId, state: State): void => {
		const prior = incoming.get(block);
		let changed = prior === undefined;
		if (prior === undefined) incoming.set(block, state);
		else
			for (const value of values) {
				const joined = stateOf(prior, value) | stateOf(state, value);
				if (joined !== stateOf(prior, value)) {
					prior.set(value, joined);
					changed = true;
				}
			}
		if (changed && !queued.has(block)) {
			pending.push(block);
			queued.add(block);
		}
	};
	while (pending.length > 0) {
		const block = pending.pop()!;
		queued.delete(block);
		const state = new Map(incoming.get(block));
		for (const instruction of fn.instructionIds(block)) {
			for (let offset = 0; offset < instructionOperandCount(fn, instruction); offset++)
				if (stateOf(state, instructionOperand(fn, instruction, offset)!) & expired)
					return false;
			const move =
				fn.kernel.instructionOpcode(instruction) >= 0 &&
				fn.instructionOpcode(instruction) === Op.move;
			const moved = move
				? stateOf(state, instructionOperand(fn, instruction, 0)!)
				: outside;
			if (instruction === allocation) {
				// Claims still belong to this site's current generation. Observing an
				// argument does not make its later field or lend claims generation-free.
				for (const [value, lifetime] of state)
					if (lifetime & current) state.set(value, (lifetime & ~current) | expired);
				produced = true;
			}
			for (let offset = 0; offset < instructionResultCount(fn, instruction); offset++) {
				const value = instructionResult(fn, instruction, offset)!;
				if (related(value))
					state.set(value, instruction === allocation ? current : moved);
			}
		}
		for (const edge of control.successors[block] ?? []) {
			if (!control.reachable.has(control.edges.to(edge))) continue;
			if (control.edges.kind(edge) !== "ordinary") {
				if ([...state.values()].some((lifetime) => lifetime & (current | expired)))
					return false;
				merge(control.edges.to(edge), new Map(initial));
				continue;
			}
			// Phi arguments refer to the predecessor state, even when parameters swap
			// aliases. Sequential rebinding could make an expired generation fresh again.
			const arguments_ = control.edges
				.arguments(edge)
				.map((value) => stateOf(state, value));
			if (arguments_.some((lifetime) => lifetime & expired)) return false;
			const next = new Map(state);
			const start = fn.kernel.blockParameterStart(control.edges.to(edge));
			for (
				let offset = 0;
				offset < fn.kernel.blockParameterCount(control.edges.to(edge));
				offset++
			) {
				const parameter = fn.kernel.blockParameterValue(start + offset);
				if (related(parameter)) next.set(parameter, arguments_[offset] ?? outside);
			}
			merge(control.edges.to(edge), next);
		}
	}
	return produced;
}

function stackObjectCandidate(
	fn: CoreFunctionStore,
	layout: CoreNamedAllocationLayout,
	control: CoreControlFlow,
	roots: ReadonlyMap<CoreValueId, CoreValueId>,
	index: CoreLocalFactIndex,
	controlUses: () => CoreStackObjectControlUses,
	lender?: CoreStackObjectLender,
): CoreStackObjectCandidate | undefined {
	const allocationBlock = fn.instructionBlock(layout.instruction);
	// A call allocates when a C library binding writes its struct result into the object.
	const call = fn.instructionOpcode(layout.instruction) === Op.call;
	// Changing storage cannot retire an allocation's observable exceptional continuation.
	if (
		fn.isAsync ||
		fn.isGenerator ||
		(fn.instructionOpcode(layout.instruction) !== Op.createObjectShaped && !call) ||
		!control.reachable.has(allocationBlock) ||
		(fn.kernel.blockHandlerBlock(allocationBlock) !== undefined &&
			coreInstructionEffects(fn, layout.instruction).mayThrow)
	)
		return undefined;
	const allocationRoot = roots.get(layout.result) ?? layout.result;
	const flow = controlUses();
	const reachesExceptionTransport = flow.reachesExceptionTransport.has(
		fn.instructionBlock(layout.instruction),
	);
	const aliases = new Set([allocationRoot]);
	let carriedAcrossAllocation = false;
	if (flow.escapingRoots.has(allocationRoot)) {
		// A guarded helper can join its virtual result with an ordinary fallback result.
		if (
			reachesExceptionTransport ||
			control.irreducibleCycles.some((loop) =>
				loop.blocks.has(fn.instructionBlock(layout.instruction)),
			)
		)
			return undefined;
		let changed = true;
		while (changed) {
			changed = false;
			for (const block of control.reachable) {
				const start = fn.kernel.blockParameterStart(block);
				for (
					let parameterIndex = 0;
					parameterIndex < fn.kernel.blockParameterCount(block);
					parameterIndex++
				) {
					const value = fn.kernel.blockParameterValue(start + parameterIndex);
					const root = roots.get(value) ?? value;
					if (aliases.has(root)) continue;
					if (
						(control.predecessors[block] ?? []).some((edge) => {
							if (control.edges.kind(edge) !== "ordinary") return false;
							const argument = control.edges.argument(edge, parameterIndex);
							return (
								argument !== undefined && aliases.has(roots.get(argument) ?? argument)
							);
						})
					) {
						aliases.add(root);
						changed = true;
					}
				}
			}
			if (aliases.size > 16) return undefined;
		}
		for (const block of control.reachable) {
			if (
				(control.successors[block] ?? []).some(
					(edge) =>
						control.dominates(control.edges.to(edge), block) &&
						control.dominates(
							control.edges.to(edge),
							fn.instructionBlock(layout.instruction),
						) &&
						control.edges
							.arguments(edge)
							.some((value) => aliases.has(roots.get(value) ?? value)),
				)
			)
				carriedAcrossAllocation = true;
		}
		for (const block of control.reachable) {
			const handlerArgumentStart = fn.kernel.blockHandlerArgumentStart(block);
			for (
				let offset = 0;
				offset < fn.kernel.blockHandlerArgumentCount(block);
				offset++
			) {
				const value = fn.kernel.handlerArgumentAt(handlerArgumentStart + offset);
				if (aliases.has(roots.get(value) ?? value)) return undefined;
			}
			const terminator = fn.blockTerminator(block);
			const kind = fn.instructionCode(terminator) | 0;
			const value = instructionOperand(fn, terminator, 0);
			if (
				value !== undefined &&
				aliases.has(roots.get(value) ?? value) &&
				(kind === CORE_TERMINATOR_CODES.throw ||
					kind === CORE_TERMINATOR_CODES.branch ||
					kind === CORE_TERMINATOR_CODES.guard ||
					kind === CORE_TERMINATOR_CODES.switch)
			)
				return undefined;
		}
	}

	const slotByStringIndex = new Map(
		layout.keys.map((stringIndex, slot) => [stringIndex, slot] as const),
	);
	const accesses = new Map<
		CoreInstructionId,
		{ readonly instruction: CoreInstructionId; readonly slot: number }
	>();
	let requiresObjectIdentity = false;
	const observations = new Map<CoreInstructionId, Set<CoreValueId>>();
	const identities = new Map<CoreInstructionId, Set<CoreValueId>>();
	// Calls that borrow the object as is; it stays in its stack storage across them.
	const lends = new Map<CoreInstructionId, Set<CoreValueId>>();
	const observe = (
		map: Map<CoreInstructionId, Set<CoreValueId>>,
		instruction: CoreInstructionId,
		value: CoreValueId,
	): void => {
		const values = map.get(instruction) ?? new Set();
		values.add(value);
		map.set(instruction, values);
	};
	for (const { instruction, position } of [...aliases].flatMap(
		(root) => index.uses.get(root) ?? [],
	)) {
		if (!control.reachable.has(fn.instructionBlock(instruction))) continue;
		const opcode = fn.instructionOpcode(instruction) | 0;
		const operator = fn.instructionAttributes(instruction).operator;
		if (
			(opcode === Op.move && position === 0) ||
			(opcode === Op.throwIfTdz && position === 0) ||
			opcode === Op.rootUse
		) {
			continue;
		}
		if (
			(opcode === Op.binary && (operator === "===" || operator === "!==")) ||
			((opcode === Op.loadPrototype || opcode === Op.typeofCompare) && position === 0) ||
			(opcode === Op.unary && operator === "typeof" && position === 0)
		) {
			requiresObjectIdentity = true;
			observe(identities, instruction, instructionOperand(fn, instruction, position)!);
			continue;
		}
		if (
			(opcode === Op.loadPropertyStatic || opcode === Op.storePropertyStatic) &&
			position === 0
		) {
			const stringIndex = fn.instructionAttributes(instruction).stringIndex;
			const slot =
				typeof stringIndex === "number" ? slotByStringIndex.get(stringIndex) : undefined;
			if (slot === undefined) return undefined;
			accesses.set(instruction, { instruction, slot });
			continue;
		}
		if (
			((opcode === Op.call && position >= 2) ||
				opcode === Op.callForeign ||
				(opcode === Op.callKnown && position >= 1)) &&
			!fn.instructionAttributes(instruction).construct &&
			fn.instructionAttributes(instruction).argumentMode === undefined &&
			handlerBlock(fn, fn.instructionBlock(instruction)) === undefined
		) {
			// A call in a loop the allocation is outside of observes instead: one heap
			// copy then serves every iteration, which costs less than lending each time.
			const callBlock = fn.instructionBlock(instruction);
			const lent =
				(opcode === Op.call || opcode === Op.callForeign) &&
				!control.loops.some(
					(loop) => loop.blocks.has(callBlock) && !loop.blocks.has(allocationBlock),
				) &&
				lender?.(instruction, position - (opcode === Op.callForeign ? 0 : 2), layout) ===
					true;
			observe(
				lent ? lends : observations,
				instruction,
				instructionOperand(fn, instruction, position)!,
			);
			continue;
		}
		return undefined;
	}
	const consumedRecurrence =
		carriedAcrossAllocation &&
		call &&
		!requiresObjectIdentity &&
		!observations.has(layout.instruction) &&
		!reachesExceptionTransport &&
		lends.has(layout.instruction) &&
		consumedStackObjectRecurrence(
			fn,
			layout.instruction,
			allocationRoot,
			aliases,
			roots,
			control,
			index,
			flow.returns,
		);
	if (carriedAcrossAllocation && !consumedRecurrence) return undefined;
	if (
		(aliases.size > 1 && observations.size === 0 && !consumedRecurrence) ||
		observations.size > 8 ||
		(observations.size > 0 && reachesExceptionTransport)
	)
		return undefined;
	// An unconditional observer without field consumers would only add a stack-to-heap copy.
	if (
		accesses.size === 0 &&
		!requiresObjectIdentity &&
		[...observations.keys()].some(
			(instruction) =>
				fn.instructionBlock(instruction) === fn.instructionBlock(layout.instruction),
		)
	)
		return undefined;
	if (observations.size > 0)
		for (const [instruction, values] of identities) observations.set(instruction, values);
	// A call that also observes the object passes the heap copy to every argument.
	for (const instruction of observations.keys()) lends.delete(instruction);
	const materializations: Array<CoreStackObjectMaterialization> = [
		...new Set([...aliases].flatMap((root) => flow.returns.get(root) ?? [])),
	].map((instruction) => ({
		instruction,
		kind: "return" as const,
	}));
	for (const [instruction, values] of observations)
		materializations.push({
			instruction,
			kind: "observe",
			values: Object.freeze([...values]),
		});
	for (const [instruction, values] of lends)
		materializations.push({
			instruction,
			kind: "lend",
			values: Object.freeze([...values]),
		});
	const stableAccesses = Object.freeze(
		[...accesses.values()].sort((left, right) => left.instruction - right.instruction),
	);
	const stableMaterializations = Object.freeze(
		materializations.sort((left, right) => left.instruction - right.instruction),
	);
	// A lend changes only which value one argument passes, so other literals the same call
	// borrows can lend there too: the plan does not claim the call.
	const instructions = Object.freeze([
		layout.instruction,
		...stableAccesses.map(({ instruction }) => instruction),
		...stableMaterializations.flatMap(({ instruction, kind }) =>
			kind === "lend" ? [] : [instruction],
		),
	]);
	const lent = stableMaterializations.flatMap(({ instruction, kind }) =>
		kind === "lend" ? [instruction] : [],
	);
	return Object.freeze({
		key: `stack-object:${fn.id}:${layout.instruction}:${instructions.join(",")}${lent.length === 0 ? "" : `:lends:${lent.join(",")}`}`,
		kind: "stack-object",
		function: fn.id,
		root: layout.instruction,
		allocation: layout.instruction,
		mode:
			!requiresObjectIdentity &&
			stableAccesses.length === 0 &&
			stableMaterializations.length === 0
				? "elided"
				: "activation-local",
		instructions,
		fanOut: Math.max(0, instructions.length - 1),
		slotCount: layout.keys.length,
		accesses: stableAccesses,
		materializations: stableMaterializations,
		...(call ? { keys: layout.keys } : {}),
	});
}

export interface CoreStackObjectProof {
	readonly allocation: CoreInstructionId;
	readonly mode: "elided" | "activation-local";
	readonly slotCount: number;
	readonly accesses: ReadonlyArray<{
		readonly instruction: CoreInstructionId;
		readonly slot: number;
	}>;
	readonly materializations: ReadonlyArray<CoreStackObjectMaterialization>;
}

export interface CoreStackObjectProofs {
	readonly proofs: ReadonlyArray<CoreStackObjectProof>;
}

export const CORE_LOCAL_STACK_OBJECT_PROOFS_ANALYSIS: CoreAnalysisDefinition<CoreStackObjectProofs> =
	{
		key: "local-stack-object-proofs",
		scope: "function",
		functionDependencies: [
			"body",
			"cfg",
			"exceptionFlow",
			"memoryEffects",
			"representations",
		],
		programDependencies: ["data"],
		compute({ program, context, request, get }) {
			if (request.scope !== "function") {
				throw new Error("Expected function analysis request");
			}
			const fn = program.function(request.function);
			const bundle = get(CORE_LOCAL_FACT_BUNDLE_ANALYSIS, request);
			const provenanceAnalysis = bundle.provenance;
			const control = bundle.control;
			const roots = bundle.roots;
			const index = bundle.index;
			let controlUses: CoreStackObjectControlUses | undefined;
			const getControlUses = () =>
				(controlUses ??= stackObjectControlUses(fn, control, roots));
			const { lender } = foreignStackObjects(program, fn, context);
			const proofs = provenanceAnalysis.layouts.flatMap((layout) => {
				if (layout.kind !== "named-slots") return [];
				const candidate = stackObjectCandidate(
					fn,
					layout,
					control,
					roots,
					index,
					getControlUses,
					lender,
				);
				return candidate === undefined
					? []
					: [
							Object.freeze({
								allocation: candidate.allocation,
								mode: candidate.mode,
								slotCount: candidate.slotCount,
								accesses: candidate.accesses,
								materializations: candidate.materializations,
							}),
						];
			});
			return Object.freeze({ proofs: Object.freeze(proofs) });
		},
	};

function provenNumericValue(
	fn: CoreFunctionStore,
	value: CoreValueId,
	roots: ReadonlyMap<CoreValueId, CoreValueId>,
	numericRoots: ReadonlySet<CoreValueId>,
	memo = new Map<CoreValueId, boolean>(),
): boolean {
	if (
		fn.valueRepresentation(value) === "i32" ||
		fn.valueRepresentation(value) === "f64"
	) {
		return true;
	}
	const root = roots.get(value) ?? value;
	if (numericRoots.has(root)) return true;
	const cached = memo.get(root);
	if (cached !== undefined) return cached;
	memo.set(root, false);
	const definition = definingInstruction(fn, root);
	if (definition === undefined || fn.instructionCode(definition) < 0) return false;
	const opcode = fn.instructionOpcode(definition) | 0;
	const operandCount = instructionOperandCount(fn, definition);
	const operator = fn.instructionAttributes(definition).operator;
	const proven =
		opcode === Op.createNumber ||
		opcode === Op.createF64 ||
		(opcode === Op.move &&
			operandCount === 1 &&
			provenNumericValue(
				fn,
				instructionOperand(fn, definition, 0)!,
				roots,
				numericRoots,
				memo,
			)) ||
		(opcode === Op.unary &&
			typeof operator === "string" &&
			["+", "-", "~", "tonumeric"].includes(operator) &&
			operandCount === 1 &&
			provenNumericValue(
				fn,
				instructionOperand(fn, definition, 0)!,
				roots,
				numericRoots,
				memo,
			)) ||
		(opcode === Op.binary &&
			typeof operator === "string" &&
			FRESH_DENSE_NUMERIC_OPERATORS.has(operator) &&
			operandCount === 2 &&
			provenNumericValue(
				fn,
				instructionOperand(fn, definition, 0)!,
				roots,
				numericRoots,
				memo,
			) &&
			provenNumericValue(
				fn,
				instructionOperand(fn, definition, 1)!,
				roots,
				numericRoots,
				memo,
			));
	memo.set(root, proven);
	return proven;
}

function exactIntegerValue(
	fn: CoreFunctionStore,
	value: CoreValueId,
	roots: ReadonlyMap<CoreValueId, CoreValueId>,
): number | undefined {
	const definition = definingInstruction(fn, roots.get(value) ?? value);
	if (
		definition === undefined ||
		fn.instructionCode(definition) < 0 ||
		(fn.instructionOpcode(definition) !== Op.createNumber &&
			fn.instructionOpcode(definition) !== Op.createF64)
	)
		return undefined;
	const immediate = fn.instructionAttributes(definition).value;
	return typeof immediate === "number" && Number.isSafeInteger(immediate)
		? immediate
		: undefined;
}

function denseArrayCandidates(
	fn: CoreFunctionStore,
	layout: CoreIndexedAllocationLayout,
	control: CoreControlFlow,
	roots: ReadonlyMap<CoreValueId, CoreValueId>,
): ReadonlyArray<CoreDenseArrayCandidate> {
	if (
		fn.isGenerator ||
		fn.isAsync ||
		layout.length !== 0 ||
		fn.instructionOpcode(layout.instruction) !== Op.createArray ||
		!control.reachable.has(fn.instructionBlock(layout.instruction))
	)
		return [];
	const allocationBlock = fn.instructionBlock(layout.instruction);
	const allocationRoot = roots.get(layout.result) ?? layout.result;
	const aliasesAllocation = (value: CoreValueId): boolean =>
		(roots.get(value) ?? value) === allocationRoot;
	const allocationInstructions = [...fn.bodyInstructionIds(allocationBlock)];
	const allocationIndex = allocationInstructions.indexOf(layout.instruction);
	if (
		allocationIndex < 0 ||
		allocationInstructions.slice(allocationIndex + 1).some((instruction) => {
			const opcode = fn.instructionOpcode(instruction) | 0;
			return opcode !== Op.createNumber && opcode !== Op.createF64 && opcode !== Op.move;
		})
	)
		return [];

	const candidates: Array<CoreDenseArrayCandidate> = [];
	for (const loop of control.loops) {
		if (
			!loop.canonical ||
			loop.preheader === undefined ||
			(loop.blocks.size !== 2 && loop.blocks.size !== 3) ||
			loop.latches.size !== 1 ||
			loop.blocks.has(allocationBlock) ||
			!control.dominates(allocationBlock, loop.header)
		)
			continue;
		const headerTerminator = fn.blockTerminator(loop.header);
		if (fn.instructionCode(headerTerminator) !== CORE_TERMINATOR_CODES.branch) continue;
		const headerEdgeStart = fn.kernel.terminatorEdgeStart(headerTerminator);
		const bodyBlock = fn.kernel.terminatorEdgeBlock(headerEdgeStart);
		const exitBlock = fn.kernel.terminatorEdgeBlock(headerEdgeStart + 1);
		if (
			loop.exits.length !== 1 ||
			loop.exits[0]!.from !== loop.header ||
			loop.exits[0]!.to !== exitBlock
		)
			continue;
		const conditionValue = instructionOperand(fn, headerTerminator, 0)!;
		const condition = definingInstruction(
			fn,
			roots.get(conditionValue) ?? conditionValue,
		);
		if (
			condition === undefined ||
			fn.instructionCode(condition) !== Op.binary ||
			fn.instructionAttributes(condition).operator !== "<"
		)
			continue;
		const counter = instructionOperand(fn, condition, 0);
		const lengthOperand = instructionOperand(fn, condition, 1);
		const length =
			lengthOperand === undefined
				? undefined
				: exactIntegerValue(fn, lengthOperand, roots);
		const parameterStart = fn.kernel.blockParameterStart(loop.header);
		const parameterCount = fn.kernel.blockParameterCount(loop.header);
		let counterParameter = -1;
		for (let index = 0; index < parameterCount; index++) {
			if (fn.kernel.blockParameterValue(parameterStart + index) === counter) {
				counterParameter = index;
				break;
			}
		}
		const latch = [...loop.latches][0]!;
		const incoming = (control.predecessors[loop.header] ?? []).filter(
			(edge) => control.edges.kind(edge) === "ordinary",
		);
		const initialEdge = incoming.find(
			(edge) => control.edges.from(edge) === loop.preheader,
		);
		const updateEdge = incoming.find((edge) => control.edges.from(edge) === latch);
		if (
			counter === undefined ||
			counterParameter < 0 ||
			length === undefined ||
			length <= 0 ||
			length > MAX_FRESH_DENSE_INDEXED_RESERVE ||
			initialEdge === undefined ||
			updateEdge === undefined ||
			exactIntegerValue(
				fn,
				control.edges.argument(initialEdge, counterParameter)!,
				roots,
			) !== 0 ||
			!loop.blocks.has(bodyBlock) ||
			loop.blocks.has(exitBlock)
		)
			continue;
		const updateValue = control.edges.argument(updateEdge, counterParameter);
		if (updateValue === undefined) continue;
		const update = definingInstruction(fn, roots.get(updateValue) ?? updateValue);
		if (
			update === undefined ||
			fn.instructionCode(update) !== Op.unary ||
			fn.instructionAttributes(update).operator !== "increment"
		)
			continue;
		let incrementInput = instructionOperand(fn, update, 0);
		if (incrementInput === undefined) continue;
		const numeric = definingInstruction(fn, roots.get(incrementInput) ?? incrementInput);
		if (
			numeric !== undefined &&
			fn.instructionCode(numeric) === Op.unary &&
			fn.instructionAttributes(numeric).operator === "tonumeric"
		) {
			incrementInput = instructionOperand(fn, numeric, 0)!;
		}
		const counterRoot = roots.get(counter) ?? counter;
		if ((roots.get(incrementInput) ?? incrementInput) !== counterRoot) continue;
		const stores = [...loop.blocks].flatMap((block) =>
			[...fn.bodyInstructionIds(block)].filter((instruction) => {
				if (fn.instructionOpcode(instruction) !== Op.storeProperty) return false;
				return (
					instructionOperandCount(fn, instruction) === 3 &&
					aliasesAllocation(instructionOperand(fn, instruction, 0)!) &&
					(roots.get(instructionOperand(fn, instruction, 1)!) ??
						instructionOperand(fn, instruction, 1)!) === counterRoot
				);
			}),
		);
		if (stores.length !== 1) continue;
		const store = stores[0]!;
		const storeValue = instructionOperand(fn, store, 2)!;
		if (!provenNumericValue(fn, storeValue, roots, new Set([counterRoot]))) continue;

		let safe = true;
		for (const block of control.reachable) {
			for (const instruction of fn.bodyInstructionIds(block)) {
				const opcode = fn.instructionOpcode(instruction) | 0;
				const operandCount = instructionOperandCount(fn, instruction);
				for (let position = 0; position < operandCount; position++) {
					const operand = instructionOperand(fn, instruction, position)!;
					if (!aliasesAllocation(operand)) continue;
					if (
						(opcode === Op.move && position === 0) ||
						(opcode === Op.throwIfTdz && position === 0) ||
						opcode === Op.rootUse ||
						(instruction === store && position === 0) ||
						control.dominates(exitBlock, block)
					) {
						continue;
					}
					safe = false;
				}
			}
			const terminator = fn.blockTerminator(block);
			const terminatorKind = fn.instructionCode(terminator) | 0;
			const terminatorValue = instructionOperand(fn, terminator, 0);
			if (
				!control.dominates(exitBlock, block) &&
				terminatorValue !== undefined &&
				((terminatorKind === CORE_TERMINATOR_CODES.return &&
					aliasesAllocation(terminatorValue)) ||
					(terminatorKind === CORE_TERMINATOR_CODES.throw &&
						aliasesAllocation(terminatorValue)) ||
					((terminatorKind === CORE_TERMINATOR_CODES.branch ||
						terminatorKind === CORE_TERMINATOR_CODES.guard) &&
						aliasesAllocation(terminatorValue)) ||
					(terminatorKind === CORE_TERMINATOR_CODES.switch &&
						aliasesAllocation(terminatorValue)))
			) {
				safe = false;
			}
		}
		if (!safe) continue;
		const instructions = Object.freeze(
			[layout.instruction, store].sort((left, right) => left - right),
		);
		candidates.push(
			Object.freeze({
				key: `dense-array:${fn.id}:${layout.instruction}:${store}:${length}`,
				kind: "dense-array",
				mode: "fresh-indexed-fill",
				function: fn.id,
				root: layout.instruction,
				allocation: layout.instruction,
				store,
				loopHeader: loop.header,
				length,
				instructions,
				fanOut: 1,
			}),
		);
	}
	return candidates;
}

export interface CoreLocalFactIndex {
	readonly statistics: {
		readonly instructionVisits: number;
		readonly operations: number;
	};
	/** A negative block marks an instruction absent from this immutable snapshot. */
	readonly locationBlocks: ArrayLike<number>;
	readonly locationIndices: ArrayLike<number>;
	readonly uses: ReadonlyMap<
		CoreValueId,
		ReadonlyArray<{
			readonly instruction: CoreInstructionId;
			readonly position: number;
		}>
	>;
	readonly controlUses: ReadonlySet<CoreValueId>;
	readonly transportedControlUses: ReadonlySet<CoreValueId>;
	readonly handlerTargets: ReadonlySet<CoreBlockId>;
	readonly valuesByRoot: ReadonlyMap<CoreValueId, ReadonlyArray<CoreValueId>>;
	readonly opcodes: ReadonlyArray<ReadonlyArray<CoreInstructionId>>;
	readonly operations: ReadonlyArray<CoreInstructionId>;
}

function indexedOpcodeInstructions(
	fn: CoreFunctionStore,
	index: CoreLocalFactIndex,
	opcode: string,
): ReadonlyArray<CoreInstructionId> {
	return index.opcodes[fn.registry.require(opcode).id] ?? [];
}

export function buildCoreLocalFactIndex(
	fn: CoreFunctionStore,
	roots: ReadonlyMap<CoreValueId, CoreValueId>,
): CoreLocalFactIndex {
	const root = (value: CoreValueId): CoreValueId => roots.get(value) ?? value;
	const locationBlocks = new Int32Array(fn.instructionCapacity);
	locationBlocks.fill(-1);
	const locationIndices = new Int32Array(fn.instructionCapacity);
	let instructionVisits = 0;
	const uses = new Map<
		CoreValueId,
		Array<{
			readonly instruction: CoreInstructionId;
			readonly position: number;
		}>
	>();
	const controlUses = new Set<CoreValueId>();
	const transportedControlUses = new Set<CoreValueId>();
	const handlerTargets = new Set<CoreBlockId>();
	const valuesByRoot = new Map<CoreValueId, Array<CoreValueId>>();
	const mutableOpcodes: Array<Array<CoreInstructionId> | undefined> = [];
	const operations: Array<CoreInstructionId> = [];
	for (let valueIndex = 0; valueIndex < fn.valueCapacity; valueIndex++) {
		const value = valueIndex as CoreValueId;
		if (fn.kernel.valueLive(value) === 0) continue;
		const resolved = root(value);
		const values = valuesByRoot.get(resolved);
		if (values === undefined) valuesByRoot.set(resolved, [value]);
		else values.push(value);
	}
	for (let blockIndex = 0; blockIndex < fn.blockCapacity; blockIndex++) {
		const block = blockIndex as CoreBlockId;
		if (fn.kernel.blockLive(block) === 0) continue;
		let bodyIndex = 0;
		for (
			let instructionIndex = fn.kernel.blockFirstInstruction(block);
			instructionIndex >= 0;
			instructionIndex = fn.kernel.instructionNext(instructionIndex as CoreInstructionId)
		) {
			const instruction = instructionIndex as CoreInstructionId;
			if (fn.kernel.instructionOpcode(instruction) < 0) continue;
			const index = bodyIndex++;
			locationBlocks[instruction] = block;
			locationIndices[instruction] = index;
			instructionVisits++;
			const opcode = fn.instructionOpcode(instruction);
			const instructions = mutableOpcodes[opcode] ?? [];
			instructions.push(instruction);
			mutableOpcodes[opcode] = instructions;
			operations.push(instruction);
			const operandCount = instructionOperandCount(fn, instruction);
			for (let position = 0; position < operandCount; position++) {
				const operand = instructionOperand(fn, instruction, position)!;
				const value = root(operand);
				const entries = uses.get(value) ?? [];
				entries.push({ instruction, position });
				uses.set(value, entries);
			}
		}
		const terminator = fn.blockTerminator(block);
		locationBlocks[terminator] = block;
		locationIndices[terminator] = bodyIndex;
		instructionVisits++;
		const terminatorOperandStart = fn.kernel.instructionOperandStart(terminator);
		const terminatorOperandCount = fn.kernel.instructionOperandCount(terminator);
		for (let index = 0; index < terminatorOperandCount; index++) {
			const value = root(fn.kernel.operandAt(terminatorOperandStart + index));
			controlUses.add(value);
			if (fn.instructionCode(terminator) !== CORE_TERMINATOR_CODES.branch || index !== 0)
				transportedControlUses.add(value);
		}
		const handler = handlerBlock(fn, block);
		if (handler !== undefined) {
			handlerTargets.add(handler);
			const argumentStart = fn.kernel.blockHandlerArgumentStart(block);
			const argumentCount = fn.kernel.blockHandlerArgumentCount(block);
			for (let index = 0; index < argumentCount; index++) {
				controlUses.add(root(fn.kernel.handlerArgumentAt(argumentStart + index)));
				transportedControlUses.add(
					root(fn.kernel.handlerArgumentAt(argumentStart + index)),
				);
			}
		}
	}
	for (const aliases of valuesByRoot.values()) Object.freeze(aliases);
	const opcodes = mutableOpcodes.map((instructions) => Object.freeze(instructions ?? []));
	return Object.freeze({
		statistics: Object.freeze({
			instructionVisits,
			operations: operations.length,
		}),
		locationBlocks,
		locationIndices,
		uses,
		controlUses,
		transportedControlUses,
		handlerTargets,
		valuesByRoot,
		opcodes,
		operations: Object.freeze(operations),
	});
}

function specializationInstructionDominates(
	control: CoreControlFlow,
	index: CoreLocalFactIndex,
	producer: CoreInstructionId,
	consumer: CoreInstructionId,
): boolean {
	const leftBlock = index.locationBlocks[producer]!;
	const rightBlock = index.locationBlocks[consumer]!;
	if (leftBlock < 0 || rightBlock < 0) return false;
	return leftBlock === rightBlock
		? index.locationIndices[producer]! < index.locationIndices[consumer]!
		: control.dominates(leftBlock as CoreBlockId, rightBlock as CoreBlockId);
}

function specializationDefinition(
	fn: CoreFunctionStore,
	roots: ReadonlyMap<CoreValueId, CoreValueId>,
	value: CoreValueId,
): CoreInstructionId | undefined {
	const definition = definingInstruction(fn, roots.get(value) ?? value);
	return definition !== undefined && fn.instructionCode(definition) >= 0
		? definition
		: undefined;
}

function specializationResultValues(
	index: CoreLocalFactIndex,
	roots: ReadonlyMap<CoreValueId, CoreValueId>,
	value: CoreValueId,
): ReadonlyArray<CoreValueId> {
	const expected = roots.get(value) ?? value;
	return index.valuesByRoot.get(expected) ?? Object.freeze([]);
}

function staticPropertyNamed(
	program: CoreProgram,
	fn: CoreFunctionStore,
	instruction: CoreInstructionId | undefined,
	name: string,
): instruction is CoreInstructionId {
	if (
		instruction === undefined ||
		fn.instructionOpcode(instruction) !== Op.loadPropertyStatic
	)
		return false;
	const stringIndex = fn.instructionAttributes(instruction).stringIndex;
	return (
		typeof stringIndex === "number" &&
		stringConstantEquals(program.stringConstants[stringIndex], name)
	);
}

function knownBuiltinOperation(
	fn: CoreFunctionStore,
	instruction: CoreInstructionId,
): string | undefined {
	const value = fn.instructionAttributes(instruction).knownBuiltinCall;
	if (value === null || typeof value !== "object" || Array.isArray(value)) {
		return undefined;
	}
	const operation = (value as Readonly<Record<string, unknown>>).operation;
	return typeof operation === "string" ? operation : undefined;
}

function exactPropertyCallCandidate(
	program: CoreProgram,
	fn: CoreFunctionStore,
	control: CoreControlFlow,
	roots: ReadonlyMap<CoreValueId, CoreValueId>,
	index: CoreLocalFactIndex,
	call: CoreInstructionId,
	propertyName: string,
):
	| {
			readonly property: CoreInstructionId;
			readonly exceptionalBlocks: ReadonlyArray<CoreBlockId>;
	  }
	| undefined {
	if (
		fn.instructionCode(call) !== Op.call ||
		instructionResultCount(fn, call) !== 1 ||
		instructionOperandCount(fn, call) < 2 ||
		!control.reachable.has(fn.instructionBlock(call))
	) {
		return undefined;
	}
	const root = (value: CoreValueId): CoreValueId => roots.get(value) ?? value;
	const property = specializationDefinition(fn, roots, instructionOperand(fn, call, 0)!);
	if (
		!staticPropertyNamed(program, fn, property, propertyName) ||
		instructionOperandCount(fn, property) !== 1 ||
		root(instructionOperand(fn, property, 0)!) !==
			root(instructionOperand(fn, call, 1)!) ||
		fn.instructionBlock(property) !== fn.instructionBlock(call) ||
		!specializationInstructionDominates(control, index, property, call)
	) {
		return undefined;
	}
	const propertyAttributes = fn.instructionAttributes(property);
	if (
		propertyAttributes.knownOwnSlot !== undefined ||
		propertyAttributes.exactOwnSlot !== undefined
	) {
		return undefined;
	}
	const propertyResult = instructionResult(fn, property, 0);
	if (propertyResult === undefined) return undefined;
	const propertyUses = index.uses.get(root(propertyResult)) ?? [];
	if (
		propertyUses.length !== 1 ||
		propertyUses[0]?.instruction !== call ||
		propertyUses[0].position !== 0
	) {
		return undefined;
	}
	const handler = handlerBlock(fn, fn.instructionBlock(call));
	return {
		property,
		exceptionalBlocks: Object.freeze(handler === undefined ? [] : [handler]),
	};
}

function exactStringSplitCallCandidate(
	program: CoreProgram,
	fn: CoreFunctionStore,
	control: CoreControlFlow,
	roots: ReadonlyMap<CoreValueId, CoreValueId>,
	index: CoreLocalFactIndex,
	call: CoreInstructionId,
):
	| {
			readonly property?: CoreInstructionId;
			readonly exceptionalBlocks: ReadonlyArray<CoreBlockId>;
	  }
	| undefined {
	if (
		fn.instructionCode(call) === Op.callKnown &&
		!fn.instructionAttributes(call).construct &&
		fn.instructionAttributes(call).argumentMode === undefined &&
		fn.instructionAttributes(call).operation === "String.prototype.split" &&
		instructionResultCount(fn, call) === 1 &&
		control.reachable.has(fn.instructionBlock(call))
	) {
		const handler = handlerBlock(fn, fn.instructionBlock(call));
		return {
			exceptionalBlocks: Object.freeze(handler === undefined ? [] : [handler]),
		};
	}
	return exactPropertyCallCandidate(program, fn, control, roots, index, call, "split");
}

const SPECIALIZATION_FUNCTION_DEPENDENCIES = [
	"body",
	"cfg",
	"exceptionFlow",
	"memoryEffects",
	"representations",
	"specializationInputs",
] as const;

function lazySpecializationDetail<T>(
	program: CoreProgram,
	fn: CoreFunctionStore,
	compute: () => T,
): () => T {
	const generation = program.generation,
		versions = fn.versions,
		dataVersion = program.programVersion("data");
	let resolved = false;
	let value: T;
	return () => {
		if (
			program.generation !== generation ||
			program.function(fn.id) !== fn ||
			program.programVersion("data") !== dataVersion ||
			SPECIALIZATION_FUNCTION_DEPENDENCIES.some(
				(domain) => fn.version(domain) !== versions[domain],
			)
		)
			throw new Error("Stale specialization detail analysis");
		if (!resolved) {
			value = compute();
			resolved = true;
		}
		return value;
	};
}

/**
 * The String method a guessed call site runs on a primitive string receiver. A site
 * whose receiver may be an array or a string keeps the Array guess, and its call also
 * tests for the String builtin.
 */
function stringMethodChainOperation(
	fn: CoreFunctionStore,
	call: CoreInstructionId,
	valueKinds: () => CoreValueKindAnalysis,
): CoreStringMethodChainOperation | undefined {
	const guessed = knownBuiltinOperation(fn, call);
	if (isCoreStringMethodChainOperation(guessed)) return guessed;
	const shared = Object.entries(CORE_STRING_METHOD_CHAIN_ARRAY_SEARCHES).find(
		([, search]) => search === guessed,
	)?.[0] as CoreStringMethodChainOperation | undefined;
	const receiver = instructionOperand(fn, call, 1);
	return shared !== undefined &&
		receiver !== undefined &&
		(valueKinds().kindMask(receiver) & COMPILER_VALUE_KIND_STRING) !== 0
		? shared
		: undefined;
}

/**
 * Values a span reads, directly or through a chain of String range calls. The native
 * backend can keep each as a span over its own parent rather than a created string.
 */
function spanParentValues(
	program: CoreProgram,
	fn: CoreFunctionStore,
	roots: ReadonlyMap<CoreValueId, CoreValueId>,
	index: CoreLocalFactIndex,
	spans: ReadonlyArray<CoreStringSpanCandidate>,
): ReadonlySet<CoreValueId> {
	const root = (value: CoreValueId): CoreValueId => roots.get(value) ?? value;
	const rangeReceiver = (call: CoreInstructionId): CoreValueId | undefined => {
		if (fn.instructionOpcode(call) === Op.callKnown) {
			const operation = fn.instructionAttributes(call).operation;
			return CORE_STRING_SPAN_RANGE_METHODS.some(
				(method) => operation === `String.prototype.${method}`,
			)
				? instructionOperand(fn, call, 0)
				: undefined;
		}
		const callee = instructionOperand(fn, call, 0);
		const receiver = instructionOperand(fn, call, 1);
		const property =
			callee === undefined ? undefined : specializationDefinition(fn, roots, callee);
		return receiver !== undefined &&
			property !== undefined &&
			CORE_STRING_SPAN_RANGE_METHODS.some((method) =>
				staticPropertyNamed(program, fn, property, method),
			) &&
			root(instructionOperand(fn, property, 0)!) === root(receiver)
			? receiver
			: undefined;
	};
	const parents = new Set<CoreValueId>();
	for (const span of spans) {
		const receiver = rangeReceiver(span.call);
		if (receiver !== undefined) parents.add(root(receiver));
	}
	const calls = [
		...indexedOpcodeInstructions(fn, index, "call"),
		...indexedOpcodeInstructions(fn, index, "callKnown"),
	];
	for (let grew = true; grew;) {
		grew = false;
		for (const call of calls) {
			const result = instructionResult(fn, call, 0);
			if (result === undefined || !parents.has(root(result))) continue;
			const receiver = rangeReceiver(call);
			if (receiver !== undefined && !parents.has(root(receiver))) {
				parents.add(root(receiver));
				grew = true;
			}
		}
	}
	return parents;
}

function stringMethodChainCandidates(
	program: CoreProgram,
	fn: CoreFunctionStore,
	control: CoreControlFlow,
	loops: () => CoreLoopInductionAnalysis,
	roots: ReadonlyMap<CoreValueId, CoreValueId>,
	index: CoreLocalFactIndex,
	valueKinds: () => CoreValueKindAnalysis,
): ReadonlyArray<CoreStringMethodChainCandidate> {
	const candidates: Array<CoreStringMethodChainCandidate> = [];
	const root = (value: CoreValueId): CoreValueId => roots.get(value) ?? value;
	for (const call of indexedOpcodeInstructions(fn, index, "call")) {
		if (fn.instructionCode(call) < 0) continue;
		const operandCount = instructionOperandCount(fn, call);
		const guessed = stringMethodChainOperation(fn, call, valueKinds);
		// `charCodeAt` is matched by name, so a site without a guess still gets the chain.
		const operation =
			guessed === "String.prototype.charCodeAt" || guessed === undefined
				? operandCount === 2 || operandCount === 3
					? "String.prototype.charCodeAt"
					: undefined
				: guessed;
		if (operation === undefined) continue;
		const matched = exactPropertyCallCandidate(
			program,
			fn,
			control,
			roots,
			index,
			call,
			operation.slice("String.prototype.".length),
		);
		if (matched === undefined) continue;
		const getBounded = lazySpecializationDetail(program, fn, () => {
			if (operation !== "String.prototype.charCodeAt") return undefined;
			const receiver = instructionOperand(fn, call, 1);
			const position = instructionOperand(fn, call, 2);
			let bounded: CoreStringMethodChainCandidate["bounded"];
			if (receiver !== undefined && position !== undefined) {
				for (const induction of loops().inductions) {
					const comparison = induction.comparison;
					if (
						comparison?.operator !== "<" ||
						induction.step !== 1 ||
						literalArrayIndex(fn, root(induction.initial)) !== 0 ||
						root(position) !== root(induction.value) ||
						!induction.loop.blocks.has(fn.instructionBlock(call)) ||
						!control.dominates(comparison.body, fn.instructionBlock(call)) ||
						handlerBlock(fn, induction.loop.header) !== undefined ||
						handlerBlock(fn, fn.instructionBlock(call)) !== undefined
					)
						continue;
					const incoming = (control.predecessors[comparison.body] ?? []).filter(
						(edge) => control.edges.kind(edge) === "ordinary",
					);
					if (
						incoming.length !== 1 ||
						control.edges.from(incoming[0]!) !== induction.loop.header
					)
						continue;
					const length = specializationDefinition(fn, roots, comparison.bound);
					if (
						length === undefined ||
						!staticPropertyNamed(program, fn, length, "length") ||
						instructionOperandCount(fn, length) !== 1 ||
						root(instructionOperand(fn, length, 0)!) !== root(receiver) ||
						!specializationInstructionDominates(
							control,
							index,
							length,
							comparison.instruction,
						)
					)
						continue;
					const updateBlock = index.locationBlocks[induction.updateInstruction]!;
					const callBlock = index.locationBlocks[call]!;
					if (
						updateBlock < 0 ||
						callBlock < 0 ||
						(updateBlock === callBlock &&
							index.locationIndices[call]! >=
								index.locationIndices[induction.updateInstruction]!)
					)
						continue;
					bounded = Object.freeze({
						length,
						comparison: comparison.instruction,
						update: induction.updateInstruction,
					});
					break;
				}
			}
			return bounded;
		});
		const instructions = Object.freeze([matched.property, call]);
		const key = `string-method-chain:${fn.id}:${call}`;
		candidates.push(
			Object.freeze({
				key,
				kind: "string-method-chain",
				function: fn.id,
				root: call,
				property: matched.property,
				call,
				operation,
				get bounded() {
					return getBounded();
				},
				exceptionalBlocks: matched.exceptionalBlocks,
				instructions,
				fanOut: 1,
			}),
		);
	}
	return candidates;
}

function exactScriptFunctionTarget(
	program: CoreProgram,
	fn: CoreFunctionStore,
	roots: ReadonlyMap<CoreValueId, CoreValueId>,
	value: CoreValueId,
): CoreFunctionId | undefined {
	const definition = specializationDefinition(fn, roots, value);
	if (definition === undefined || fn.instructionOpcode(definition) !== Op.createFunction)
		return undefined;
	const index = fn.instructionAttributes(definition).functionIndex;
	if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0)
		return undefined;
	const target = coreFunctionId(index);
	return program.hasFunction(target) ? target : undefined;
}

function functionCallChainCandidates(
	program: CoreProgram,
	fn: CoreFunctionStore,
	control: CoreControlFlow,
	roots: ReadonlyMap<CoreValueId, CoreValueId>,
	index: CoreLocalFactIndex,
): ReadonlyArray<CoreFunctionCallChainCandidate> {
	const candidates: Array<CoreFunctionCallChainCandidate> = [];
	for (const call of indexedOpcodeInstructions(fn, index, "call")) {
		if (fn.instructionCode(call) !== Op.call || instructionOperandCount(fn, call) < 2)
			continue;
		const matched = exactPropertyCallCandidate(
			program,
			fn,
			control,
			roots,
			index,
			call,
			"call",
		);
		if (matched === undefined) continue;
		const receiver = instructionOperand(fn, call, 1)!;
		const targetFunction = exactScriptFunctionTarget(program, fn, roots, receiver);
		const instructions = Object.freeze([matched.property, call]);
		candidates.push(
			Object.freeze({
				key: `function-call-chain:${fn.id}:${call}`,
				kind: "function-call-chain",
				function: fn.id,
				root: call,
				property: matched.property,
				call,
				...(targetFunction === undefined ? {} : { targetFunction }),
				exceptionalBlocks: matched.exceptionalBlocks,
				instructions,
				fanOut: targetFunction === undefined ? 1 : 2,
			}),
		);
	}
	return candidates;
}

function stringSplitCursorCandidates(
	program: CoreProgram,
	fn: CoreFunctionStore,
	control: CoreControlFlow,
	loops: () => CoreLoopInductionAnalysis,
	roots: ReadonlyMap<CoreValueId, CoreValueId>,
	index: CoreLocalFactIndex,
): ReadonlyArray<CoreStringSplitCursorCandidate> {
	if (fn.isGenerator || fn.isAsync) return [];
	if (
		indexedOpcodeInstructions(fn, index, "call").length === 0 ||
		!indexedOpcodeInstructions(fn, index, "loadPropertyStatic").some((instruction) =>
			staticPropertyNamed(program, fn, instruction, "trim"),
		)
	)
		return [];
	const root = (value: CoreValueId): CoreValueId => roots.get(value) ?? value;
	const exactUses = (
		value: CoreValueId,
		expected: ReadonlyArray<{
			readonly instruction: CoreInstructionId;
			readonly position: number;
		}>,
	): boolean => {
		const actual = index.uses.get(root(value)) ?? [];
		return (
			actual.length === expected.length &&
			expected.every(({ instruction, position }) =>
				actual.some(
					(use) => use.instruction === instruction && use.position === position,
				),
			)
		);
	};
	const canReachWithout = (
		from: CoreBlockId,
		to: CoreBlockId,
		blocked: CoreBlockId,
	): boolean => {
		if (from === blocked) return false;
		const seen = new Set<CoreBlockId>([blocked]);
		const pending = [from];
		while (pending.length > 0) {
			const block = pending.pop()!;
			if (block === to) return true;
			if (seen.has(block)) continue;
			seen.add(block);
			for (const edge of control.successors[block] ?? []) {
				if (control.edges.kind(edge) === "ordinary" && !seen.has(control.edges.to(edge)))
					pending.push(control.edges.to(edge));
			}
		}
		return false;
	};
	const candidates: Array<CoreStringSplitCursorCandidate> = [];
	for (const induction of loops().inductions) {
		const { loop, comparison } = induction;
		if (
			comparison?.operator !== "<" ||
			induction.step !== 1 ||
			literalArrayIndex(fn, root(induction.initial)) !== 0 ||
			!loop.canonical ||
			loop.latches.size !== 1
		)
			continue;
		const latch = [...loop.latches][0]!;
		const header = loop.header;
		const body = comparison.body;
		const headerTerminator = fn.blockTerminator(header);
		const latchTerminator = fn.blockTerminator(latch);
		const bodyTerminator = fn.blockTerminator(body);
		const compactBody = body === latch && loop.blocks.size === 2;
		const explicitLatch =
			body !== header &&
			body !== latch &&
			loop.blocks.size === 3 &&
			fn.instructionCode(bodyTerminator) === CORE_TERMINATOR_CODES.jump &&
			fn.kernel.terminatorEdgeBlock(fn.kernel.terminatorEdgeStart(bodyTerminator)) ===
				latch;
		if (
			fn.instructionCode(headerTerminator) !== CORE_TERMINATOR_CODES.branch ||
			fn.kernel.terminatorEdgeBlock(fn.kernel.terminatorEdgeStart(headerTerminator)) !==
				body ||
			fn.kernel.terminatorEdgeBlock(
				fn.kernel.terminatorEdgeStart(headerTerminator) + 1,
			) !== comparison.exit ||
			fn.instructionCode(latchTerminator) !== CORE_TERMINATOR_CODES.jump ||
			fn.kernel.terminatorEdgeBlock(fn.kernel.terminatorEdgeStart(latchTerminator)) !==
				header ||
			(!compactBody && !explicitLatch) ||
			comparison.instruction !== [...fn.bodyInstructionIds(header)].at(-1)
		)
			continue;
		const length = specializationDefinition(fn, roots, comparison.bound);
		if (
			length === undefined ||
			!staticPropertyNamed(program, fn, length, "length") ||
			instructionOperandCount(fn, length) !== 1 ||
			length !== [...fn.bodyInstructionIds(header)].at(-2)
		)
			continue;
		const splitResult = root(instructionOperand(fn, length, 0)!);
		if (index.controlUses.has(splitResult)) continue;
		const call = specializationDefinition(fn, roots, splitResult);
		if (
			call === undefined ||
			(fn.instructionOpcode(call) !== Op.call &&
				fn.instructionOpcode(call) !== Op.callKnown)
		)
			continue;
		const split = exactStringSplitCallCandidate(program, fn, control, roots, index, call);
		if (
			split === undefined ||
			split.exceptionalBlocks.length !== 0 ||
			!control.dominates(fn.instructionBlock(call), header)
		)
			continue;
		const bodyInstructions = [...fn.bodyInstructionIds(body)];
		const element = bodyInstructions[0];
		const trimProperty = bodyInstructions[1];
		const trimCall = bodyInstructions[2];
		if (
			element === undefined ||
			trimProperty === undefined ||
			trimCall === undefined ||
			fn.instructionOpcode(element) !== Op.loadProperty ||
			instructionOperandCount(fn, element) !== 2 ||
			root(instructionOperand(fn, element, 0)!) !== splitResult ||
			root(instructionOperand(fn, element, 1)!) !== root(induction.value)
		)
			continue;
		const trim = exactPropertyCallCandidate(
			program,
			fn,
			control,
			roots,
			index,
			trimCall,
			"trim",
		);
		const elementResult = instructionResult(fn, element, 0);
		if (
			trim === undefined ||
			trim.exceptionalBlocks.length !== 0 ||
			trim.property !== trimProperty ||
			elementResult === undefined ||
			index.controlUses.has(root(elementResult)) ||
			index.controlUses.has(root(instructionResult(fn, trimProperty, 0)!)) ||
			root(instructionOperand(fn, trimCall, 1)!) !== root(elementResult)
		)
			continue;
		const increment = induction.updateInstruction;
		if (
			fn.instructionBlock(increment) !== latch ||
			fn.instructionOpcode(increment) !== Op.unary ||
			fn.instructionAttributes(increment).operator !== "increment" ||
			increment !== [...fn.bodyInstructionIds(latch)].at(-1)
		)
			continue;
		const incrementInput = instructionOperand(fn, increment, 0);
		if (incrementInput === undefined) continue;
		const inputDefinition = specializationDefinition(fn, roots, incrementInput);
		const advance =
			inputDefinition !== undefined &&
			fn.instructionOpcode(inputDefinition) === Op.unary &&
			fn.instructionAttributes(inputDefinition).operator === "tonumeric"
				? inputDefinition
				: increment;
		const advanceInput = instructionOperand(fn, advance, 0);
		if (advanceInput === undefined || root(advanceInput) !== root(induction.value))
			continue;
		const trimResult = instructionResult(fn, trimCall, 0);
		if (trimResult === undefined || index.controlUses.has(root(trimResult))) continue;
		const primitiveStringLengths: Array<CoreInstructionId> = [];
		let trimResultSafe = true;
		for (const use of index.uses.get(root(trimResult)) ?? []) {
			if (
				use.position === 0 &&
				staticPropertyNamed(program, fn, use.instruction, "length") &&
				specializationInstructionDominates(control, index, trimCall, use.instruction)
			) {
				primitiveStringLengths.push(use.instruction);
			} else trimResultSafe = false;
		}
		const comparisonResult = instructionResult(fn, comparison.instruction, 0);
		if (
			!trimResultSafe ||
			primitiveStringLengths.length > 64 ||
			comparisonResult === undefined ||
			root(instructionOperand(fn, headerTerminator, 0)!) !== root(comparisonResult) ||
			!exactUses(splitResult, [
				{ instruction: length, position: 0 },
				{ instruction: element, position: 0 },
			]) ||
			!exactUses(induction.value, [
				{ instruction: comparison.instruction, position: 0 },
				{ instruction: element, position: 1 },
				{ instruction: advance, position: 0 },
			]) ||
			!exactUses(elementResult, [
				{ instruction: trimProperty, position: 0 },
				{ instruction: trimCall, position: 1 },
			]) ||
			!exactUses(instructionResult(fn, trimProperty, 0)!, [
				{ instruction: trimCall, position: 0 },
			])
		)
			continue;
		const callBlock = fn.instructionBlock(call);
		if (canReachWithout(comparison.exit, header, callBlock)) continue;
		const instructions = Object.freeze([
			...(split.property === undefined ? [] : [split.property]),
			call,
			length,
			comparison.instruction,
			headerTerminator,
			element,
			trimProperty,
			trimCall,
			...primitiveStringLengths,
			...(advance === increment ? [] : [advance]),
			increment,
			latchTerminator,
		]);
		if (new Set(instructions).size !== instructions.length) continue;
		const ordinaryBlocks = new Set(
			instructions.map((instruction) => fn.instructionBlock(instruction)),
		);
		if (
			[...ordinaryBlocks].some(
				(block) =>
					handlerBlock(fn, block) !== undefined || index.handlerTargets.has(block),
			)
		)
			continue;
		const resultValues = index.valuesByRoot.get(splitResult) ?? Object.freeze([]);
		candidates.push(
			Object.freeze({
				key: `string-split-cursor:${fn.id}:${call}:${header}`,
				kind: "string-split-cursor",
				function: fn.id,
				root: call,
				...(split.property === undefined ? {} : { property: split.property }),
				call,
				length,
				compare: comparison.instruction,
				branch: headerTerminator,
				element,
				trimProperty,
				trimCall,
				...(advance === increment ? {} : { advance }),
				increment,
				backedge: latchTerminator,
				resultValues,
				primitiveStringLengths: Object.freeze(primitiveStringLengths),
				exitBlock: comparison.exit,
				exceptionalBlocks: Object.freeze([]),
				instructions,
				fanOut: 5 + primitiveStringLengths.length,
			}),
		);
		if (candidates.length >= 8) break;
	}
	return candidates;
}

const COLLECTION_CALL_CHAIN_OPERATIONS: ReadonlySet<string> = new Set([
	"Map.prototype.get",
	"Map.prototype.set",
	"Map.prototype.has",
	"Map.prototype.delete",
	"Set.prototype.add",
	"Set.prototype.has",
	"Set.prototype.delete",
	"WeakMap.prototype.get",
	"WeakMap.prototype.set",
	"WeakMap.prototype.has",
	"WeakMap.prototype.delete",
	"WeakSet.prototype.has",
	"WeakSet.prototype.add",
	"WeakSet.prototype.delete",
]);

function exactFreshCollectionReceiver(
	fn: CoreFunctionStore,
	roots: ReadonlyMap<CoreValueId, CoreValueId>,
	index: CoreLocalFactIndex,
	property: CoreInstructionId,
	call: CoreInstructionId,
	operation: string,
): CoreExactCollectionBrand | undefined {
	const expected = operation.startsWith("Map.prototype.")
		? "Map"
		: operation.startsWith("Set.prototype.")
			? "Set"
			: operation.startsWith("WeakMap.prototype.")
				? "WeakMap"
				: operation.startsWith("WeakSet.prototype.")
					? "WeakSet"
					: undefined;
	const receiver = instructionOperand(fn, call, 1);
	if (expected === undefined || receiver === undefined) return undefined;
	const root = (value: CoreValueId): CoreValueId => roots.get(value) ?? value;
	const definition = definingInstruction(fn, root(receiver));
	if (definition === undefined || fn.instructionOpcode(definition) !== Op.construct)
		return undefined;
	const constructor = instructionOperand(fn, definition, 0);
	if (constructor === undefined) return undefined;
	const constructorDefinition = definingInstruction(fn, root(constructor));
	if (
		constructorDefinition === undefined ||
		fn.instructionOpcode(constructorDefinition) !== Op.loadIntrinsic ||
		fn.instructionAttributes(constructorDefinition).intrinsic !== expected
	)
		return undefined;
	if (index.controlUses.has(root(receiver))) return undefined;
	const uses = index.uses.get(root(receiver)) ?? [];
	if (
		uses.some(({ instruction, position }) => {
			if (instruction === property && position === 0) return false;
			if (instruction === call && position === 1) return false;
			const opcode = fn.instructionOpcode(instruction) | 0;
			return opcode !== Op.move && opcode !== Op.rootUse && opcode !== Op.throwIfTdz;
		})
	)
		return undefined;
	return expected;
}

function builtinCollectionCallCandidates(
	program: CoreProgram,
	fn: CoreFunctionStore,
	control: CoreControlFlow,
	roots: ReadonlyMap<CoreValueId, CoreValueId>,
	index: CoreLocalFactIndex,
	valueClasses: () => CoreValueClassAnalysis,
): ReadonlyArray<CoreBuiltinCollectionCallCandidate> {
	const candidates: Array<CoreBuiltinCollectionCallCandidate> = [];
	for (const call of indexedOpcodeInstructions(fn, index, "call")) {
		if (fn.instructionCode(call) < 0) continue;
		const operation = knownBuiltinOperation(fn, call);
		if (operation === undefined || !COLLECTION_CALL_CHAIN_OPERATIONS.has(operation)) {
			continue;
		}
		const matched = exactPropertyCallCandidate(
			program,
			fn,
			control,
			roots,
			index,
			call,
			operation.split(".").at(-1)!,
		);
		if (matched === undefined) continue;
		const getFreshReceiver = lazySpecializationDetail(program, fn, () =>
			exactFreshCollectionReceiver(fn, roots, index, matched.property, call, operation),
		);
		const getReceiverBrand = lazySpecializationDetail(program, fn, () => {
			const fresh = getFreshReceiver();
			if (fresh !== undefined) return fresh;
			const receiver = instructionOperand(fn, call, 1);
			return receiver === undefined
				? undefined
				: coreExactCollectionBrand(valueClasses().exactHeapBrand(receiver, call));
		});
		const instructions = Object.freeze([matched.property, call]);
		const key = `builtin-collection-call-chain:${fn.id}:${call}:${operation}`;
		candidates.push(
			Object.freeze({
				key,
				kind: "builtin-collection-call-chain",
				function: fn.id,
				root: call,
				property: matched.property,
				call,
				operation: operation as CoreCollectionBuiltinOperation,
				get receiverBrand() {
					return getReceiverBrand();
				},
				get calleeGuardCanBeElided() {
					return getFreshReceiver() !== undefined;
				},
				exceptionalBlocks: matched.exceptionalBlocks,
				instructions,
				fanOut: 1,
			}),
		);
	}
	return candidates;
}

function freshArrayLengthCandidates(
	program: CoreProgram,
	fn: CoreFunctionStore,
	provenanceAnalysis: CoreProvenance,
	control: CoreControlFlow,
	roots: ReadonlyMap<CoreValueId, CoreValueId>,
	index: CoreLocalFactIndex,
): ReadonlyArray<CoreFreshArrayLengthCandidate> {
	const candidates: Array<CoreFreshArrayLengthCandidate> = [];
	const root = (value: CoreValueId): CoreValueId => roots.get(value) ?? value;
	for (const load of indexedOpcodeInstructions(fn, index, "loadPropertyStatic")) {
		if (
			fn.instructionCode(load) < 0 ||
			!staticPropertyNamed(program, fn, load, "length") ||
			instructionOperandCount(fn, load) !== 1 ||
			instructionResultCount(fn, load) !== 1 ||
			!control.reachable.has(fn.instructionBlock(load))
		)
			continue;
		const base = instructionOperand(fn, load, 0)!;
		const layout = provenanceAnalysis.allocationOf(base);
		if (
			layout?.kind !== "indexed" ||
			provenanceAnalysis.escape(layout.instruction) !== "contained" ||
			!specializationInstructionDominates(control, index, layout.instruction, load)
		)
			continue;
		const initialization = new Set(
			[...layout.elements.values()].map(({ definition }) => definition),
		);
		const uses = index.uses.get(root(layout.result)) ?? [];
		if (
			uses.some(({ instruction, position }) => {
				if (instruction === load && position === 0) return false;
				if (initialization.has(instruction) && position === 0) return false;
				const opcode = fn.instructionOpcode(instruction) | 0;
				return opcode !== Op.move && opcode !== Op.rootUse && opcode !== Op.throwIfTdz;
			}) ||
			index.controlUses.has(root(layout.result))
		)
			continue;
		const instructions = Object.freeze([layout.instruction, load]);
		const exceptionalBlocks = Object.freeze([
			...new Set(
				instructions.flatMap((instruction) => {
					const handler = handlerBlock(fn, fn.instructionBlock(instruction));
					return handler === undefined ? [] : [handler];
				}),
			),
		]);
		candidates.push(
			Object.freeze({
				key: `fresh-array-length:${fn.id}:${layout.instruction}:${load}`,
				kind: "fresh-array-length",
				function: fn.id,
				root: load,
				allocation: layout.instruction,
				load,
				length: layout.length,
				exceptionalBlocks,
				instructions,
				fanOut: 1,
			}),
		);
	}
	return candidates;
}

const INDEXED_LENGTH_LOOP_OPERATORS: ReadonlySet<string> = new Set([
	"<",
	"<=",
	">",
	">=",
	"!=",
	"!==",
]);

function resumableStateCheck(
	fn: CoreFunctionStore,
	control: CoreControlFlow,
	index: CoreLocalFactIndex,
) {
	if (!fn.isGenerator && !fn.isAsync) return undefined;
	const suspensions = ["generatorStart", "await", "yield"]
		.flatMap((opcode) => indexedOpcodeInstructions(fn, index, opcode))
		.filter((ip) => control.reachable.has(fn.instructionBlock(ip)));
	if (suspensions.length === 0) return undefined;
	const next = (
		instruction: CoreInstructionId,
		block: CoreBlockId,
	): CoreInstructionId => {
		const successor = fn.kernel.instructionNext(instruction);
		return successor < 0 ? fn.blockTerminator(block) : (successor as CoreInstructionId);
	};
	const entry = (block: CoreBlockId): CoreInstructionId => {
		const first = fn.kernel.blockFirstInstruction(block);
		return first < 0 ? fn.blockTerminator(block) : (first as CoreInstructionId);
	};
	return (
		initialize: CoreInstructionId,
		uses: ReadonlyArray<CoreInstructionId>,
		loopBlocks?: ReadonlySet<CoreBlockId>,
	): boolean => {
		if (
			loopBlocks !== undefined &&
			suspensions.some((ip) => loopBlocks.has(fn.instructionBlock(ip)))
		)
			return true;
		// Resuming starts a new C invocation. Any use reachable before the next
		// successful initialization would read state from the old invocation.
		const pending = suspensions.map((ip) => next(ip, fn.instructionBlock(ip)));
		const visited = new Set<CoreInstructionId>();
		const consumers = new Set(uses);
		while (pending.length > 0) {
			const ip = pending.pop()!;
			if (visited.has(ip)) continue;
			visited.add(ip);
			const block = fn.instructionBlock(ip);
			if (ip === fn.blockTerminator(block)) {
				for (const edge of control.successors[block] ?? []) {
					if (
						control.edges.kind(edge) === "ordinary" ||
						fn.instructionCode(ip) === CORE_TERMINATOR_CODES.throw
					)
						pending.push(entry(control.edges.to(edge)));
				}
				continue;
			}
			if (ip !== initialize && consumers.has(ip)) return true;
			const handler = handlerBlock(fn, block);
			if (
				handler !== undefined &&
				fn.instructionOpcode(ip) >= 0 &&
				coreInstructionEffects(fn, ip).mayThrow
			)
				pending.push(entry(handler));
			if (ip !== initialize) pending.push(next(ip, block));
		}
		return false;
	};
}

function indexedLengthLoopCandidates(
	program: CoreProgram,
	fn: CoreFunctionStore,
	control: CoreControlFlow,
	loops: () => CoreLoopInductionAnalysis,
	roots: ReadonlyMap<CoreValueId, CoreValueId>,
	index: CoreLocalFactIndex,
	spansSuspension: ReturnType<typeof resumableStateCheck>,
): ReadonlyArray<CoreIndexedLengthLoopCandidate> {
	const candidates: Array<CoreIndexedLengthLoopCandidate> = [];
	const root = (value: CoreValueId): CoreValueId => roots.get(value) ?? value;
	for (const load of indexedOpcodeInstructions(fn, index, "loadPropertyStatic")) {
		const loadAttributes = fn.instructionAttributes(load);
		if (
			fn.instructionCode(load) < 0 ||
			!staticPropertyNamed(program, fn, load, "length") ||
			loadAttributes.knownOwnSlot !== undefined ||
			loadAttributes.exactOwnSlot !== undefined ||
			loadAttributes.containedFixedTypedArrayLength === true ||
			instructionOperandCount(fn, load) !== 1 ||
			instructionResultCount(fn, load) !== 1 ||
			!control.reachable.has(fn.instructionBlock(load))
		)
			continue;
		const output = instructionResult(fn, load, 0)!;
		if (index.controlUses.has(roots.get(output) ?? output)) continue;
		const uses = index.uses.get(roots.get(output) ?? output) ?? [];
		const comparisons = uses.filter(({ instruction }) => {
			if (fn.instructionCode(instruction) !== Op.binary) return false;
			const operator = fn.instructionAttributes(instruction).operator;
			return typeof operator === "string" && INDEXED_LENGTH_LOOP_OPERATORS.has(operator);
		});
		const comparison = comparisons.length === 1 ? comparisons[0]!.instruction : undefined;
		if (comparison === undefined) continue;
		const operator = fn.instructionAttributes(comparison).operator;
		if (
			fn.instructionCode(comparison) !== Op.binary ||
			typeof operator !== "string" ||
			!INDEXED_LENGTH_LOOP_OPERATORS.has(operator)
		)
			continue;
		const loadCoreBlock = fn.instructionBlock(load);
		const comparisonCoreBlock = fn.instructionBlock(comparison);
		const loop = control.loops
			.filter(({ blocks }) => blocks.has(comparisonCoreBlock))
			.sort((left, right) => left.blocks.size - right.blocks.size)[0];
		if (loop === undefined) continue;
		const lengthPosition =
			root(instructionOperand(fn, comparison, 0)!) === root(output)
				? 1
				: root(instructionOperand(fn, comparison, 1)!) === root(output)
					? 2
					: undefined;
		if (lengthPosition === undefined) continue;
		const induction = instructionOperand(fn, comparison, lengthPosition === 1 ? 1 : 0);
		if (
			induction === undefined ||
			(fn.valueRepresentation(induction) !== "i32" &&
				fn.valueRepresentation(induction) !== "f64")
		)
			continue;
		const loadBlock = index.locationBlocks[load]!;
		const comparisonBlock = index.locationBlocks[comparison]!;
		if (
			loadBlock < 0 ||
			comparisonBlock < 0 ||
			(loop.blocks.has(loadCoreBlock)
				? loadCoreBlock !== comparisonCoreBlock ||
					index.locationIndices[load]! + 1 !== index.locationIndices[comparison]!
				: !control.dominates(loadCoreBlock, comparisonCoreBlock))
		)
			continue;
		const receiver = instructionOperand(fn, load, 0)!;
		const elements: Array<{
			readonly instruction: CoreInstructionId;
			readonly kind: "load" | "store";
		}> = [];
		const indexedAccesses = [
			...indexedOpcodeInstructions(fn, index, "loadProperty"),
			...indexedOpcodeInstructions(fn, index, "storeProperty"),
		].sort((left, right) => {
			return (
				index.locationBlocks[left]! - index.locationBlocks[right]! ||
				index.locationIndices[left]! - index.locationIndices[right]!
			);
		});
		for (const instruction of indexedAccesses) {
			const instructionBlock = index.locationBlocks[instruction]! as CoreBlockId;
			const instructionIndex = index.locationIndices[instruction]!;
			if (
				!loop.blocks.has(instructionBlock) ||
				!control.dominates(comparisonCoreBlock, instructionBlock) ||
				(instructionBlock === comparisonCoreBlock &&
					instructionIndex <= index.locationIndices[comparison]!) ||
				root(instructionOperand(fn, instruction, 0)!) !== root(receiver) ||
				root(instructionOperand(fn, instruction, 1)!) !== root(induction)
			)
				continue;
			elements.push({
				instruction,
				kind: fn.instructionOpcode(instruction) === Op.loadProperty ? "load" : "store",
			});
			if (elements.length >= 8) break;
		}
		const instructions = Object.freeze([
			load,
			comparison,
			...elements.map(({ instruction }) => instruction),
		]);
		if (elements.length === 0) continue;
		if (spansSuspension?.(load, instructions, loop.blocks)) continue;
		const exceptionalBlocks = Object.freeze([
			...new Set(
				instructions.flatMap((instruction) => {
					const handler = handlerBlock(fn, fn.instructionBlock(instruction));
					return handler === undefined ? [] : [handler];
				}),
			),
		]);
		// The target region has no exceptional exits; cleanup handlers require ordinary operations.
		if (exceptionalBlocks.length !== 0) continue;
		const getElements = lazySpecializationDetail(program, fn, () => {
			const loopInduction = loops().inductions.find(
				(candidate) =>
					candidate.loop.header === loop.header &&
					candidate.comparison?.instruction === comparison &&
					root(candidate.value) === root(induction),
			);
			const arrayIndexInduction =
				((lengthPosition === 1 && operator === ">") ||
					(lengthPosition === 2 && operator === "<")) &&
				loopInduction?.comparison?.operator === "<" &&
				loopInduction.representation === "f64" &&
				loopInduction.step === 1 &&
				literalArrayIndex(fn, root(loopInduction.initial)) === 0
					? loopInduction
					: undefined;
			return Object.freeze(
				elements.map((element) => ({
					...element,
					arrayIndexIsUint32:
						arrayIndexInduction !== undefined &&
						control.dominates(
							arrayIndexInduction.comparison!.body,
							fn.instructionBlock(element.instruction),
						),
				})),
			);
		});

		candidates.push(
			Object.freeze({
				key: `indexed-length-loop:${fn.id}:${load}:${comparison}`,
				kind: "indexed-length-loop",
				function: fn.id,
				root: load,
				load,
				comparison,
				lengthPosition,
				get elements() {
					return getElements();
				},
				exceptionalBlocks,
				instructions,
				fanOut: 1 + elements.length,
			}),
		);
		if (candidates.length >= 32) break;
	}
	return candidates;
}

function reverseIndexedLengthLoopCandidates(
	program: CoreProgram,
	fn: CoreFunctionStore,
	control: CoreControlFlow,
	roots: ReadonlyMap<CoreValueId, CoreValueId>,
	index: CoreLocalFactIndex,
	spansSuspension: ReturnType<typeof resumableStateCheck>,
): ReadonlyArray<CoreIndexedLengthLoopCandidate> {
	const candidates: Array<CoreIndexedLengthLoopCandidate> = [];
	const root = (value: CoreValueId): CoreValueId => roots.get(value) ?? value;
	const loads = indexedOpcodeInstructions(fn, index, "loadPropertyStatic").filter(
		(load) =>
			fn.instructionCode(load) >= 0 &&
			staticPropertyNamed(program, fn, load, "length") &&
			instructionOperandCount(fn, load) === 1 &&
			instructionResultCount(fn, load) === 1 &&
			control.reachable.has(fn.instructionBlock(load)),
	);
	if (loads.length === 0 || control.loops.length === 0) return candidates;
	const lengthRoots = new Set(loads.map((load) => root(instructionResult(fn, load, 0)!)));
	const reverseLoops = analyzeCoreLoopInductions(program, fn, control, roots, (value) =>
		lengthRoots.has(root(value)) ? "number" : undefined,
	);
	const inductionsByInitialRoot = new Map<
		CoreValueId,
		Array<(typeof reverseLoops.inductions)[number]>
	>();
	for (const induction of reverseLoops.inductions) {
		const initialRoot = root(induction.initial);
		const matches = inductionsByInitialRoot.get(initialRoot);
		if (matches === undefined) inductionsByInitialRoot.set(initialRoot, [induction]);
		else matches.push(induction);
	}
	const indexedAccesses = [
		...indexedOpcodeInstructions(fn, index, "loadProperty"),
		...indexedOpcodeInstructions(fn, index, "storeProperty"),
	];
	for (const load of loads) {
		const output = instructionResult(fn, load, 0)!;
		for (const induction of inductionsByInitialRoot.get(root(output)) ?? []) {
			const comparison = induction.comparison;
			if (
				induction.step !== -1 ||
				induction.representation !== "f64" ||
				comparison?.operator !== ">" ||
				fn.valueRepresentation(induction.value) !== "boxed"
			)
				continue;
			const update = induction.updateInstruction;
			if (
				fn.instructionOpcode(update) !== Op.unary ||
				fn.instructionAttributes(update).operator !== "decrement"
			)
				continue;
			const updateInput = instructionOperand(fn, update, 0);
			const coercion =
				updateInput === undefined ? undefined : definingInstruction(fn, updateInput);
			if (
				coercion === undefined ||
				fn.instructionOpcode(coercion) !== Op.unary ||
				fn.instructionAttributes(coercion).operator !== "tonumeric" ||
				root(instructionOperand(fn, coercion, 0)!) !== root(induction.value)
			)
				continue;
			const comparisonInstruction = comparison.instruction;
			const lengthPosition =
				root(instructionOperand(fn, comparisonInstruction, 0)!) === root(induction.value)
					? 1
					: root(instructionOperand(fn, comparisonInstruction, 1)!) ===
						  root(induction.value)
						? 2
						: undefined;
			if (lengthPosition === undefined) continue;
			const receiver = instructionOperand(fn, load, 0)!;
			const elements: Array<{
				readonly instruction: CoreInstructionId;
				readonly kind: "load" | "store";
				readonly arrayIndexIsUint32: boolean;
				readonly index?: CoreInstructionId;
			}> = [];
			for (const instruction of indexedAccesses) {
				const block = fn.instructionBlock(instruction);
				if (
					!induction.loop.blocks.has(block) ||
					!control.dominates(comparison.body, block) ||
					instructionOperand(fn, instruction, 0) !== receiver
				)
					continue;
				const key = instructionOperand(fn, instruction, 1)!;
				let indexInstruction: CoreInstructionId | undefined;
				if (root(key) !== root(induction.value)) {
					const definition = definingInstruction(fn, root(key));
					if (
						definition === undefined ||
						fn.instructionOpcode(definition) !== Op.binary ||
						fn.instructionAttributes(definition).operator !== "-" ||
						root(instructionOperand(fn, definition, 0)!) !== root(induction.value) ||
						literalArrayIndex(fn, root(instructionOperand(fn, definition, 1)!)) !== 1
					)
						continue;
					indexInstruction = definition;
				}
				elements.push({
					instruction,
					kind: fn.instructionOpcode(instruction) === Op.loadProperty ? "load" : "store",
					arrayIndexIsUint32: false,
					...(indexInstruction === undefined ? {} : { index: indexInstruction }),
				});
				if (elements.length >= 8) break;
			}
			if (elements.length === 0) continue;
			const instructions = Object.freeze([
				...new Set([
					load,
					comparisonInstruction,
					coercion,
					update,
					...elements.flatMap(({ instruction, index }) =>
						index === undefined ? [instruction] : [index, instruction],
					),
				]),
			]);
			const exceptionalBlocks = Object.freeze([
				...new Set(
					instructions.flatMap((instruction) => {
						const handler = handlerBlock(fn, fn.instructionBlock(instruction));
						return handler === undefined ? [] : [handler];
					}),
				),
			]);
			if (exceptionalBlocks.length !== 0) continue;
			if (spansSuspension?.(load, instructions, induction.loop.blocks)) continue;
			candidates.push(
				Object.freeze({
					key: `indexed-length-loop:${fn.id}:${load}:${comparisonInstruction}:reverse`,
					kind: "indexed-length-loop",
					function: fn.id,
					root: load,
					load,
					comparison: comparisonInstruction,
					lengthPosition,
					reverseInduction: Object.freeze({ coercion, update }),
					elements: Object.freeze(elements),
					exceptionalBlocks,
					instructions,
					fanOut: 3 + elements.length,
				}),
			);
			if (candidates.length >= 32) return candidates;
		}
	}
	return candidates;
}

function constructedIntrinsicName(
	fn: CoreFunctionStore,
	roots: ReadonlyMap<CoreValueId, CoreValueId>,
	definition: CoreInstructionId | undefined,
): string | undefined {
	if (definition === undefined) return undefined;
	const opcode = fn.instructionOpcode(definition) | 0,
		attrs = fn.instructionAttributes(definition);
	if (opcode !== Op.construct && !(opcode === Op.callKnown && attrs.construct === true))
		return undefined;
	const target = instructionOperand(fn, definition, 0);
	const targetDefinition =
		target === undefined
			? undefined
			: definingInstruction(fn, roots.get(target) ?? target);
	if (targetDefinition === undefined) return undefined;
	const targetAttrs = fn.instructionAttributes(targetDefinition);
	const intrinsic =
		fn.instructionOpcode(targetDefinition) === Op.loadIntrinsic
			? targetAttrs.intrinsic
			: fn.instructionOpcode(targetDefinition) === Op.loadPrimordial
				? primordialNodeAt(targetAttrs.nodeIndex as number)?.[0]
				: undefined;
	return typeof intrinsic === "string" &&
		(opcode === Op.construct || attrs.operation === intrinsic)
		? intrinsic
		: undefined;
}

function iteratorCursorKind(
	program: CoreProgram,
	fn: CoreFunctionStore,
	roots: ReadonlyMap<CoreValueId, CoreValueId>,
	source: CoreValueId,
): {
	readonly kind: CorePlanIteratorCursorKind;
	readonly protocol: CorePlanIteratorCursorProtocol;
} {
	const root = roots.get(source) ?? source;
	const sourceInstruction = definingInstruction(fn, root);
	if (
		fn.valueRepresentation(root) === "string" ||
		(sourceInstruction !== undefined &&
			fn.instructionOpcode(sourceInstruction) === Op.createString)
	) {
		return { kind: "string-iterator-cursor", protocol: "string" };
	}
	const attributes =
		sourceInstruction === undefined ? {} : fn.instructionAttributes(sourceInstruction);
	const exactTypedArray = attributes.exactTypedArrayKind;
	const exactCollection = attributes.exactCollectionReceiver;
	const intrinsic = constructedIntrinsicName(fn, roots, sourceInstruction);
	if (
		sourceInstruction !== undefined &&
		fn.instructionOpcode(sourceInstruction) === Op.callKnown &&
		(attributes.operation === "Map.prototype.keys" ||
			attributes.operation === "Map.prototype.values")
	) {
		return { kind: "map-iterator-cursor", protocol: "map" };
	}
	if (
		sourceInstruction !== undefined &&
		fn.instructionOpcode(sourceInstruction) === Op.call &&
		attributes.construct !== true &&
		attributes.argumentMode === undefined
	) {
		const callee = instructionOperand(fn, sourceInstruction, 0);
		const calleeDefinition =
			callee === undefined
				? undefined
				: definingInstruction(fn, roots.get(callee) ?? callee);
		if (calleeDefinition !== undefined) {
			const calleeOpcode = fn.instructionOpcode(calleeDefinition) | 0;
			const calleeAttributes = fn.instructionAttributes(calleeDefinition);
			if (calleeOpcode === Op.loadPrimordial) {
				const name = primordialNodeAt(calleeAttributes.nodeIndex as number)?.[0];
				if (name === "Map.prototype.keys" || name === "Map.prototype.values")
					return { kind: "map-iterator-cursor", protocol: "map" };
			} else if (
				calleeOpcode === Op.loadPropertyStatic &&
				typeof calleeAttributes.stringIndex === "number"
			) {
				const name = program.stringConstantText(calleeAttributes.stringIndex);
				if (name === "keys" || name === "values") {
					const receiver = instructionOperand(fn, calleeDefinition, 0);
					const definition =
						receiver === undefined
							? undefined
							: definingInstruction(fn, roots.get(receiver) ?? receiver);
					const constructor =
						definition !== undefined && fn.instructionOpcode(definition) === Op.construct
							? instructionOperand(fn, definition, 0)
							: undefined;
					const constructorDefinition =
						constructor === undefined
							? undefined
							: definingInstruction(fn, roots.get(constructor) ?? constructor);
					const constructorName =
						constructorDefinition !== undefined &&
						fn.instructionOpcode(constructorDefinition) === Op.loadGlobalProperty
							? fn.instructionAttributes(constructorDefinition).nameStringIndex
							: undefined;
					// Mutable globals only predict the cursor; its brand and captured next guard admission.
					if (
						definition !== undefined &&
						(fn.instructionAttributes(definition).exactCollectionReceiver === "Map" ||
							constructedIntrinsicName(fn, roots, definition) === "Map" ||
							(typeof constructorName === "number" &&
								program.stringConstantText(constructorName) === "Map"))
					)
						return { kind: "map-iterator-cursor", protocol: "map" };
				}
			}
		}
	}
	if (
		coreNumericTypedArrayKind(exactTypedArray) ||
		coreNumericTypedArrayKind(intrinsic)
	) {
		return {
			kind: "typed-array-iterator-cursor",
			protocol: "typed-array-values",
		};
	}
	if (exactCollection === "Map" || intrinsic === "Map") {
		return { kind: "map-iterator-cursor", protocol: "map" };
	}
	if (exactCollection === "Set" || intrinsic === "Set") {
		return { kind: "set-iterator-cursor", protocol: "set" };
	}
	return { kind: "array-values-iterator-cursor", protocol: "array-values" };
}

function iteratorCursorCandidates(
	program: CoreProgram,
	fn: CoreFunctionStore,
	control: CoreControlFlow,
	roots: ReadonlyMap<CoreValueId, CoreValueId>,
	index: CoreLocalFactIndex,
	spansSuspension: ReturnType<typeof resumableStateCheck>,
): ReadonlyArray<CoreIteratorCursorCandidate> {
	const root = (value: CoreValueId): CoreValueId => roots.get(value) ?? value;
	const stepsByIterator = new Map<CoreValueId, Array<CoreInstructionId>>();
	for (const instruction of indexedOpcodeInstructions(fn, index, "iteratorStep")) {
		if (!control.reachable.has(fn.instructionBlock(instruction))) continue;
		const iterator = instructionOperand(fn, instruction, 0);
		if (iterator === undefined) continue;
		const steps = stepsByIterator.get(root(iterator)) ?? [];
		steps.push(instruction);
		stepsByIterator.set(root(iterator), steps);
	}
	const candidates: Array<CoreIteratorCursorCandidate> = [];
	for (const initialize of indexedOpcodeInstructions(fn, index, "getIterator")) {
		if (
			instructionOperandCount(fn, initialize) !== 1 ||
			instructionResultCount(fn, initialize) !== 2 ||
			!control.reachable.has(fn.instructionBlock(initialize))
		)
			continue;
		const iterator = instructionResult(fn, initialize, 0);
		const next = instructionResult(fn, initialize, 1);
		const source = instructionOperand(fn, initialize, 0);
		if (iterator === undefined || next === undefined || source === undefined) continue;
		const steps = Object.freeze(
			(stepsByIterator.get(root(iterator)) ?? [])
				.filter((step) => root(instructionOperand(fn, step, 1)!) === root(next))
				.sort((left, right) => left - right),
		);
		if (steps.length === 0 || steps.length > 32) continue;
		if (
			spansSuspension?.(initialize, [
				...steps,
				...iteratorCloseUses(fn, index, root(iterator)),
			])
		)
			continue;
		const strategy = iteratorCursorKind(program, fn, roots, source);
		const closes =
			strategy.kind === "array-values-iterator-cursor" ||
			strategy.kind === "map-iterator-cursor" ||
			strategy.kind === "set-iterator-cursor"
				? exclusiveIteratorCloses(fn, control, roots, index, iterator, next, steps)
				: undefined;
		const instructions = Object.freeze([initialize, ...steps, ...(closes ?? [])]);
		const exceptionalBlocks = Object.freeze([
			...new Set(
				instructions.flatMap((instruction) => {
					const handler = handlerBlock(fn, fn.instructionBlock(instruction));
					return handler === undefined || !control.reachable.has(handler)
						? []
						: [handler];
				}),
			),
		]);
		candidates.push(
			Object.freeze({
				key: `${strategy.kind}:${fn.id}:${initialize}:${steps.join(",")}`,
				kind: strategy.kind,
				function: fn.id,
				root: initialize,
				initialize,
				steps,
				protocol: strategy.protocol,
				exceptionalBlocks,
				instructions,
				fanOut: steps.length,
				...(closes === undefined ? {} : { closes }),
			}),
		);
	}
	return candidates;
}

function iteratorCloseUses(
	fn: CoreFunctionStore,
	index: CoreLocalFactIndex,
	iteratorRoot: CoreValueId,
): Array<CoreInstructionId> {
	return (index.uses.get(iteratorRoot) ?? []).flatMap(({ instruction, position }) =>
		position === 0 && fn.instructionOpcode(instruction) === Op.iteratorClose
			? [instruction]
			: [],
	);
}

function exclusiveIteratorCloses(
	fn: CoreFunctionStore,
	control: CoreControlFlow,
	roots: ReadonlyMap<CoreValueId, CoreValueId>,
	index: CoreLocalFactIndex,
	iterator: CoreValueId,
	next: CoreValueId,
	steps: ReadonlyArray<CoreInstructionId>,
): ReadonlyArray<CoreInstructionId> | undefined {
	const root = (value: CoreValueId): CoreValueId => roots.get(value) ?? value;
	const protocol = new Set([root(iterator), root(next)]);
	const closes: Array<CoreInstructionId> = [];
	for (const { instruction, position } of index.uses.get(root(iterator)) ?? []) {
		if (!control.reachable.has(fn.instructionBlock(instruction))) continue;
		if (position !== 0) return undefined;
		const opcode = fn.instructionOpcode(instruction) | 0;
		if (opcode === Op.iteratorClose) closes.push(instruction);
		else if (opcode !== Op.iteratorStep || !steps.includes(instruction)) return undefined;
	}
	const nextUses = (index.uses.get(root(next)) ?? []).filter(({ instruction }) =>
		control.reachable.has(fn.instructionBlock(instruction)),
	);
	if (
		closes.length > 32 ||
		nextUses.length !== steps.length ||
		nextUses.some(
			({ instruction, position }) => position !== 1 || !steps.includes(instruction),
		)
	)
		return undefined;
	if (index.controlUses.has(root(iterator)) || index.controlUses.has(root(next))) {
		// Edges may only rename the protocol values; merges and terminators could expose them.
		for (const block of control.reachable) {
			const parameterStart = fn.kernel.blockParameterStart(block);
			const parameterCount = fn.kernel.blockParameterCount(block);
			for (let parameterIndex = 0; parameterIndex < parameterCount; parameterIndex++) {
				const parameter = root(
					fn.kernel.blockParameterValue(parameterStart + parameterIndex),
				);
				for (const edge of control.predecessors[block] ?? []) {
					const argument =
						control.edges.arguments(edge)[
							control.edges.kind(edge) === "exceptional"
								? parameterIndex - 1
								: parameterIndex
						];
					if (
						argument !== undefined &&
						protocol.has(root(argument)) &&
						root(argument) !== parameter
					)
						return undefined;
				}
			}
			const terminator = fn.blockTerminator(block);
			const value = instructionOperand(fn, terminator, 0);
			if (
				value !== undefined &&
				protocol.has(root(value)) &&
				fn.instructionCode(terminator) !== CORE_TERMINATOR_CODES.jump
			)
				return undefined;
		}
	}
	return Object.freeze(closes.sort((left, right) => left - right));
}

function iteratorResultVirtualizationCandidates(
	fn: CoreFunctionStore,
	control: CoreControlFlow,
	index: CoreLocalFactIndex,
): ReadonlyArray<CoreIteratorResultVirtualizationCandidate> {
	const protocols = new Map<string, Array<CoreInstructionId>>();
	for (const instruction of indexedOpcodeInstructions(fn, index, "iteratorStep")) {
		if (!control.reachable.has(fn.instructionBlock(instruction))) continue;
		const iterator = instructionOperand(fn, instruction, 0);
		const next = instructionOperand(fn, instruction, 1);
		if (iterator === undefined || next === undefined) continue;
		const key = `${iterator}:${next}`;
		const steps = protocols.get(key) ?? [];
		steps.push(instruction);
		protocols.set(key, steps);
	}
	const candidates: Array<CoreIteratorResultVirtualizationCandidate> = [];
	// Unrelated cursors must not pool benefit under their hottest loop's frequency.
	for (const steps of protocols.values()) {
		for (let offset = 0; offset < steps.length; offset += 64) {
			const shard = Object.freeze(steps.slice(offset, offset + 64));
			if (shard.length === 0) continue;
			const exceptionalBlocks = Object.freeze([
				...new Set(
					shard.flatMap((instruction) => {
						const handler = handlerBlock(fn, fn.instructionBlock(instruction));
						return handler === undefined ? [] : [handler];
					}),
				),
			]);
			candidates.push(
				Object.freeze({
					key: `iterator-result-virtualization:${fn.id}:${shard[0]}`,
					kind: "iterator-result-virtualization",
					function: fn.id,
					root: shard[0]!,
					steps: shard,
					exceptionalBlocks,
					instructions: shard,
					fanOut: shard.length,
				}),
			);
		}
	}
	return candidates;
}

function iteratorEntryPairVirtualizationCandidates(
	fn: CoreFunctionStore,
	control: CoreControlFlow,
	roots: ReadonlyMap<CoreValueId, CoreValueId>,
	index: CoreLocalFactIndex,
	spansSuspension: ReturnType<typeof resumableStateCheck>,
): ReadonlyArray<CoreIteratorEntryPairVirtualizationCandidate> {
	const root = (value: CoreValueId): CoreValueId => roots.get(value) ?? value;
	const candidates: Array<CoreIteratorEntryPairVirtualizationCandidate> = [];
	// Region links require one register; canonical handler aliases can lower separately.
	for (const outerStep of indexedOpcodeInstructions(fn, index, "iteratorStep")) {
		if (
			fn.instructionCode(outerStep) !== Op.iteratorStep ||
			instructionResultCount(fn, outerStep) !== 2 ||
			!control.reachable.has(fn.instructionBlock(outerStep))
		)
			continue;
		const cursorInitialize = specializationDefinition(
			fn,
			roots,
			instructionOperand(fn, outerStep, 0)!,
		);
		if (
			cursorInitialize === undefined ||
			fn.instructionOpcode(cursorInitialize) !== Op.getIterator ||
			instructionResult(fn, cursorInitialize, 0) !==
				instructionOperand(fn, outerStep, 0) ||
			instructionResult(fn, cursorInitialize, 1) !==
				instructionOperand(fn, outerStep, 1) ||
			// A destructuring pattern steps its iterator once per element and keeps its
			// deferred Array cursor; only a loop's single step owns the cursor.
			(index.uses.get(root(instructionOperand(fn, outerStep, 0)!)) ?? []).some(
				({ instruction }) =>
					instruction !== outerStep &&
					fn.instructionOpcode(instruction) === Op.iteratorStep,
			)
		)
			continue;
		const pair = instructionResult(fn, outerStep, 0)!;
		const pairUses = index.uses.get(root(pair)) ?? [];
		const innerInitialize =
			pairUses.length === 1 &&
			pairUses[0]?.position === 0 &&
			fn.instructionOpcode(pairUses[0].instruction) === Op.getIterator
				? pairUses[0].instruction
				: undefined;
		if (
			innerInitialize === undefined ||
			instructionResultCount(fn, innerInitialize) !== 2 ||
			instructionOperand(fn, innerInitialize, 0) !== pair ||
			!specializationInstructionDominates(control, index, outerStep, innerInitialize)
		)
			continue;
		const innerIteratorValue = instructionResult(fn, innerInitialize, 0)!;
		const innerNextValue = instructionResult(fn, innerInitialize, 1)!;
		const innerIterator = root(innerIteratorValue);
		const innerNext = root(innerNextValue);
		const iteratorUses = index.uses.get(innerIterator) ?? [];
		const nextUses = index.uses.get(innerNext) ?? [];
		const innerSteps = iteratorUses
			.filter(
				({ instruction, position }) =>
					position === 0 &&
					fn.instructionOpcode(instruction) === Op.iteratorStep &&
					root(instructionOperand(fn, instruction, 1)!) === innerNext,
			)
			.map(({ instruction }) => instruction);
		const innerCloses = iteratorUses
			.filter(
				({ instruction, position }) =>
					position === 0 && fn.instructionOpcode(instruction) === Op.iteratorClose,
			)
			.map(({ instruction }) => instruction)
			.sort((left, right) => left - right);
		if (
			innerSteps.length !== 2 ||
			innerCloses.length > 8 ||
			iteratorUses.length !== innerSteps.length + innerCloses.length ||
			nextUses.length !== innerSteps.length ||
			iteratorUses.some(
				({ instruction }) =>
					instructionOperand(fn, instruction, 0) !== innerIteratorValue,
			) ||
			nextUses.some(
				({ instruction, position }) =>
					position !== 1 ||
					!innerSteps.includes(instruction) ||
					instructionOperand(fn, instruction, 1) !== innerNextValue,
			)
		)
			continue;
		const orderedSteps = specializationInstructionDominates(
			control,
			index,
			innerSteps[0]!,
			innerSteps[1]!,
		)
			? ([innerSteps[0]!, innerSteps[1]!] as const)
			: specializationInstructionDominates(control, index, innerSteps[1]!, innerSteps[0]!)
				? ([innerSteps[1]!, innerSteps[0]!] as const)
				: undefined;
		if (orderedSteps === undefined) continue;
		const innerBlock = fn.instructionBlock(innerInitialize);
		const firstBlock = fn.instructionBlock(orderedSteps[0]);
		const secondBlock = fn.instructionBlock(orderedSteps[1]);
		const innerTerminator = fn.blockTerminator(innerBlock);
		const firstTerminator = fn.blockTerminator(firstBlock);
		const corridor = new Set([innerInitialize, ...orderedSteps]);
		const corridorBlocks = new Set([innerBlock, firstBlock, secondBlock]);
		if (
			[...corridorBlocks].some((block) =>
				[...fn.bodyInstructionIds(block)].some(
					(instruction) => !corridor.has(instruction),
				),
			) ||
			(innerBlock !== firstBlock &&
				(fn.instructionCode(innerTerminator) !== CORE_TERMINATOR_CODES.jump ||
					fn.kernel.terminatorEdgeBlock(
						fn.kernel.terminatorEdgeStart(innerTerminator),
					) !== firstBlock)) ||
			(firstBlock !== secondBlock &&
				(fn.instructionCode(firstTerminator) !== CORE_TERMINATOR_CODES.jump ||
					fn.kernel.terminatorEdgeBlock(
						fn.kernel.terminatorEdgeStart(firstTerminator),
					) !== secondBlock)) ||
			innerCloses.some(
				(instruction) =>
					[...fn.bodyInstructionIds(fn.instructionBlock(instruction))].length !== 1,
			)
		)
			continue;
		const instructions = Object.freeze([
			cursorInitialize,
			outerStep,
			innerInitialize,
			...orderedSteps,
			...innerCloses,
		]);
		if (
			spansSuspension?.(cursorInitialize, [
				...instructions,
				...iteratorCloseUses(fn, index, root(instructionOperand(fn, outerStep, 0)!)),
			])
		)
			continue;
		const exceptionalBlocks = Object.freeze([
			...new Set(
				instructions.flatMap((instruction) => {
					const handler = handlerBlock(fn, fn.instructionBlock(instruction));
					return handler === undefined ? [] : [handler];
				}),
			),
		]);
		candidates.push(
			Object.freeze({
				key: `iterator-entry-pair-virtualization:${fn.id}:${outerStep}:${innerInitialize}`,
				kind: "iterator-entry-pair-virtualization",
				function: fn.id,
				root: outerStep,
				cursorInitialize,
				outerStep,
				innerInitialize,
				innerSteps: orderedSteps,
				innerCloses: Object.freeze(innerCloses),
				exceptionalBlocks,
				instructions,
				fanOut: instructions.length - 1,
			}),
		);
		if (candidates.length >= 8) break;
	}
	return candidates;
}

/**
 * False when `fn` cannot hold a string-split projection, split cursor or RegExp exec
 * projection. Each of them starts at a known `split` or `exec` call, or at a `split`,
 * `exec` or `trim` read that a generic call consumes, so callers can skip discovering
 * every local candidate of a function that has none of those sites.
 */
export function coreMayHaveStringResultProjections(
	program: CoreProgram,
	fn: CoreFunctionStore,
): boolean {
	if (fn.isGenerator || fn.isAsync) return false;
	const sites = fn.opcodeSites();
	for (const call of sites.instructions([coreOpcodeId(Op.callKnown)])) {
		const operation = fn.instructionAttributes(call).operation;
		if (operation === "String.prototype.split" || operation === "RegExp.prototype.exec")
			return true;
	}
	if (!sites.hasAny([Op.call])) return false;
	for (const read of sites.instructions([coreOpcodeId(Op.loadPropertyStatic)]))
		if (
			staticPropertyNamed(program, fn, read, "split") ||
			staticPropertyNamed(program, fn, read, "exec") ||
			staticPropertyNamed(program, fn, read, "trim")
		)
			return true;
	return false;
}

/** Find split results whose private element reads can stay projected. */
export function coreStringSplitProjectionCandidates(
	program: CoreProgram,
	fn: CoreFunctionStore,
	control: CoreControlFlow,
	roots: ReadonlyMap<CoreValueId, CoreValueId>,
	index: CoreLocalFactIndex,
): ReadonlyArray<CoreStringSplitProjectionCandidate> {
	// Resumable native bodies render projections generically and keep no projection sites.
	if (fn.isGenerator || fn.isAsync) return [];
	const candidates: Array<CoreStringSplitProjectionCandidate> = [];
	const root = (value: CoreValueId): CoreValueId => roots.get(value) ?? value;
	for (const call of [
		...indexedOpcodeInstructions(fn, index, "call"),
		...indexedOpcodeInstructions(fn, index, "callKnown"),
	]) {
		const opcode = fn.instructionCode(call) | 0;
		if (opcode < 0) continue;
		const direct = opcode === Op.callKnown;
		if (
			direct &&
			(fn.instructionAttributes(call).construct ||
				fn.instructionAttributes(call).argumentMode !== undefined)
		)
			continue;
		if (
			(opcode !== Op.call && opcode !== Op.callKnown) ||
			(direct
				? fn.instructionAttributes(call).operation !== "String.prototype.split" ||
					instructionOperandCount(fn, call) !== 2
				: instructionOperandCount(fn, call) !== 3) ||
			instructionResultCount(fn, call) !== 1 ||
			!control.reachable.has(fn.instructionBlock(call))
		)
			continue;
		const property = direct
			? undefined
			: specializationDefinition(fn, roots, instructionOperand(fn, call, 0)!);
		const receiver = instructionOperand(fn, call, direct ? 0 : 1)!;
		const separator = specializationDefinition(
			fn,
			roots,
			instructionOperand(fn, call, direct ? 1 : 2)!,
		);
		if (
			(property !== undefined &&
				(!staticPropertyNamed(program, fn, property, "split") ||
					instructionOperandCount(fn, property) !== 1 ||
					root(instructionOperand(fn, property, 0)!) !== root(receiver) ||
					!specializationInstructionDominates(control, index, property, call))) ||
			separator === undefined ||
			fn.instructionOpcode(separator) !== Op.createString ||
			!specializationInstructionDominates(control, index, separator, call)
		)
			continue;
		const separatorStringIndex = fn.instructionAttributes(separator).stringIndex;
		if (
			typeof separatorStringIndex !== "number" ||
			(program.stringConstants[separatorStringIndex]?.length ?? 0) === 0
		)
			continue;
		if (property !== undefined) {
			const attributes = fn.instructionAttributes(property);
			if (attributes.knownOwnSlot !== undefined || attributes.exactOwnSlot !== undefined)
				continue;
			const propertyResult = instructionResult(fn, property, 0)!;
			const propertyUses = index.uses.get(root(propertyResult)) ?? [];
			if (
				propertyUses.length !== 1 ||
				propertyUses[0]?.instruction !== call ||
				propertyUses[0].position !== 0
			)
				continue;
		}
		const result = instructionResult(fn, call, 0)!;
		const reads = corePrivateResultReads(fn, result);
		if (reads === undefined) continue;
		const loads: Array<CoreStringSplitProjectionCandidate["loads"][number]> = [];
		const projectedIndices = new Set<number>();
		let lengthCount = 0;
		let safe = true;
		for (const read of reads) {
			const consumer = read.instruction;
			if (!specializationInstructionDominates(control, index, call, consumer)) {
				safe = false;
				break;
			}
			if (
				read.kind === "property" &&
				lengthCount < CORE_STRING_SPLIT_LENGTH_READ_LIMIT &&
				stringConstantEquals(program.stringConstants[read.stringIndex], "length")
			) {
				const attributes = fn.instructionAttributes(consumer);
				if (
					attributes.knownOwnSlot !== undefined ||
					attributes.exactOwnSlot !== undefined
				) {
					safe = false;
					break;
				}
				loads.push({ instruction: consumer, kind: "length" });
				lengthCount++;
				continue;
			}
			if (read.kind === "index") {
				const key = specializationDefinition(fn, roots, read.key);
				const projected =
					key === undefined ? undefined : fn.instructionAttributes(key).value;
				if (
					key !== undefined &&
					fn.instructionOpcode(key) === Op.createNumber &&
					typeof projected === "number" &&
					Number.isInteger(projected) &&
					projected >= 0 &&
					projected <= 0xffff &&
					!projectedIndices.has(projected) &&
					specializationInstructionDominates(control, index, key, consumer)
				) {
					loads.push({
						instruction: consumer,
						kind: "element",
						index: projected,
						key,
					});
					projectedIndices.add(projected);
					continue;
				}
			}
			safe = false;
			break;
		}
		if (!safe || loads.length === 0 || projectedIndices.size > 8) continue;
		loads.sort(
			(left, right) =>
				index.locationBlocks[left.instruction]! -
					index.locationBlocks[right.instruction]! ||
				index.locationIndices[left.instruction]! -
					index.locationIndices[right.instruction]!,
		);
		const instructions = Object.freeze([
			...(property === undefined ? [] : [property]),
			separator,
			call,
			...loads.flatMap((load) =>
				load.kind === "element" ? [load.key, load.instruction] : [load.instruction],
			),
		]);
		if (
			new Set(instructions).size !== instructions.length ||
			instructions.some((instruction) => {
				const block = fn.instructionBlock(instruction);
				return handlerBlock(fn, block) !== undefined || index.handlerTargets.has(block);
			})
		)
			continue;
		const key = `string-split-projection:${fn.id}:${call}:${instructions.join(",")}`;
		candidates.push(
			Object.freeze({
				key,
				kind: "string-split-projection",
				function: fn.id,
				root: call,
				...(property === undefined ? {} : { property }),
				call,
				separator,
				separatorStringIndex,
				resultValues: specializationResultValues(index, roots, result),
				loads: Object.freeze(loads),
				instructions,
				fanOut: loads.length,
			}),
		);
	}
	return candidates;
}

/** Find ranges whose local consumers permit delayed String materialization. */
export function coreStringSpanCandidates(
	program: CoreProgram,
	fn: CoreFunctionStore,
	control: CoreControlFlow,
	roots: ReadonlyMap<CoreValueId, CoreValueId>,
	index: CoreLocalFactIndex,
): ReadonlyArray<CoreStringSpanCandidate> {
	if (fn.isGenerator || fn.isAsync) return [];
	const candidates: Array<CoreStringSpanCandidate> = [];
	const root = (value: CoreValueId) => roots.get(value) ?? value;
	let controlUses: CoreStackObjectControlUses | undefined;
	for (const call of [
		...indexedOpcodeInstructions(fn, index, "call"),
		...indexedOpcodeInstructions(fn, index, "callKnown"),
	]) {
		const known = fn.instructionOpcode(call) === Op.callKnown;
		const attrs = fn.instructionAttributes(call);
		const offset = known ? 1 : 2;
		if (
			attrs.construct ||
			attrs.argumentMode !== undefined ||
			(known &&
				!CORE_STRING_SPAN_RANGE_METHODS.some(
					(method) => attrs.operation === `String.prototype.${method}`,
				)) ||
			instructionOperandCount(fn, call) < offset ||
			instructionResultCount(fn, call) !== 1 ||
			!control.reachable.has(fn.instructionBlock(call))
		)
			continue;
		const property = known
			? undefined
			: specializationDefinition(fn, roots, instructionOperand(fn, call, 0)!);
		const rangeOperation = CORE_STRING_SPAN_RANGE_METHODS.find((method) =>
			known
				? attrs.operation === `String.prototype.${method}`
				: staticPropertyNamed(program, fn, property, method),
		);
		if (
			rangeOperation === undefined ||
			!coreStringSpanRangeAcceptsArgumentCount(
				rangeOperation,
				instructionOperandCount(fn, call) - offset,
			)
		)
			continue;
		if (
			!known &&
			(!staticPropertyNamed(program, fn, property, rangeOperation) ||
				root(instructionOperand(fn, property, 0)!) !==
					root(instructionOperand(fn, call, 1)!) ||
				!specializationInstructionDominates(control, index, property, call))
		)
			continue;
		if (property !== undefined) {
			const uses = index.uses.get(root(instructionResult(fn, property, 0)!)) ?? [];
			if (uses.length !== 1 || uses[0]!.instruction !== call || uses[0]!.position !== 0)
				continue;
		}
		const result = instructionResult(fn, call, 0)!;
		const resultRoot = root(result);
		const uses = (index.uses.get(resultRoot) ?? []).filter((use) =>
			control.reachable.has(fn.instructionBlock(use.instruction)),
		);
		if (uses.length > 16) continue;
		const flow = (controlUses ??= stackObjectControlUses(fn, control, roots));
		if (flow.escapingRoots.has(resultRoot)) continue;
		const consumers = new Map<CoreInstructionId, CoreStringSpanConsumer>();
		let safe = true,
			projected = 0;
		for (const use of uses) {
			const instruction = use.instruction;
			const opcode = fn.instructionOpcode(instruction) | 0;
			if (
				(opcode === Op.move || opcode === Op.throwIfTdz || opcode === Op.rootUse) &&
				use.position === 0
			)
				continue;
			if (!specializationInstructionDominates(control, index, call, instruction)) {
				safe = false;
				break;
			}
			const value = instructionOperand(fn, instruction, use.position)!;
			let kind: CoreStringSpanConsumer["kind"] = "materialize";
			const methodProperty = CORE_STRING_SPAN_METHODS.find((method) =>
				staticPropertyNamed(program, fn, instruction, method),
			);
			if (
				opcode === Op.loadPropertyStatic &&
				use.position === 0 &&
				staticPropertyNamed(program, fn, instruction, "length")
			)
				kind = "length";
			else if (
				opcode === Op.loadPropertyStatic &&
				use.position === 0 &&
				methodProperty !== undefined
			)
				kind = `${methodProperty}Property`;
			else if (
				(opcode === Op.call && use.position === 1) ||
				(opcode === Op.callKnown && use.position === 0)
			) {
				const callAttrs = fn.instructionAttributes(instruction);
				const method =
					opcode === Op.call
						? specializationDefinition(fn, roots, instructionOperand(fn, instruction, 0)!)
						: undefined;
				const argumentOffset = opcode === Op.call ? 2 : 1;
				const argumentCount = instructionOperandCount(fn, instruction) - argumentOffset;
				const methodName = CORE_STRING_SPAN_METHODS.find((name) =>
					opcode === Op.callKnown
						? callAttrs.operation === `String.prototype.${name}`
						: staticPropertyNamed(program, fn, method, name),
				);
				if (
					!callAttrs.construct &&
					callAttrs.argumentMode === undefined &&
					methodName !== undefined &&
					argumentCount <= coreStringSpanMethodArgumentLimit(methodName) &&
					Array.from({ length: argumentCount }, (_, index) =>
						instructionOperand(fn, instruction, argumentOffset + index)!,
					).every((argument) => root(argument) !== resultRoot)
				)
					kind = `${methodName}Call`;
			} else if (
				opcode === Op.preparedStringCompare &&
				use.position === 0 &&
				root(instructionOperand(fn, instruction, 1)!) !== resultRoot
			)
				kind = "localeComparePrepared";
			else if (
				opcode === Op.binary &&
				(fn.instructionAttributes(instruction).operator === "===" ||
					fn.instructionAttributes(instruction).operator === "!==")
			) {
				const other = instructionOperand(fn, instruction, 1 - use.position)!;
				if (root(other) !== resultRoot) kind = "equal";
			} else if (
				opcode === Op.unary &&
				use.position === 0 &&
				fn.instructionAttributes(instruction).operator === "+"
			) {
				// ToNumber of a String is what `Number(string)` returns, and inlining folds
				// a known `Number` call into unary plus, so both are the same consumer.
				kind = "number";
			} else if (
				(opcode === Op.call && use.position === 2) ||
				(opcode === Op.callKnown && use.position === 1)
			) {
				const callAttrs = fn.instructionAttributes(instruction);
				const offset = opcode === Op.call ? 2 : 1;
				const argumentCount = instructionOperandCount(fn, instruction) - offset;
				const callee =
					opcode === Op.call
						? specializationDefinition(fn, roots, instructionOperand(fn, instruction, 0)!)
						: undefined;
				const calleeAttrs =
					callee === undefined ? undefined : fn.instructionAttributes(callee);
				const globalName = calleeAttrs?.nameStringIndex;
				const operation = (
					["Number", "parseInt", "parseFloat", "isFinite", "isNaN"] as const
				).find((name) =>
					opcode === Op.callKnown
						? callAttrs.operation === name
						: callee !== undefined &&
							((fn.instructionOpcode(callee) === Op.loadIntrinsic &&
								calleeAttrs?.intrinsic === name) ||
								(fn.instructionOpcode(callee) === Op.loadGlobalProperty &&
									typeof globalName === "number" &&
									stringConstantEquals(program.stringConstants[globalName], name)) ||
								(name !== "Number" && staticPropertyNamed(program, fn, callee, name))),
				);
				if (
					!callAttrs.construct &&
					callAttrs.argumentMode === undefined &&
					operation !== undefined &&
					argumentCount >= 1 &&
					argumentCount <= (operation === "parseInt" ? 2 : 1) &&
					Array.from({ length: argumentCount - 1 }, (_, index) =>
						instructionOperand(fn, instruction, offset + index + 1)!,
					).every((argument) => root(argument) !== resultRoot)
				)
					kind = operation === "Number" ? "number" : operation;
			}
			if (
				kind === "materialize" &&
				!(opcode === Op.call && use.position >= 2) &&
				!(
					opcode === Op.unary &&
					use.position === 0 &&
					fn.instructionAttributes(instruction).operator === "tostring"
				)
			) {
				safe = false;
				break;
			}
			const prior = consumers.get(instruction);
			if (prior !== undefined && prior.value !== value) {
				safe = false;
				break;
			}
			consumers.set(instruction, { instruction, value, kind });
			if (kind !== "materialize") projected++;
		}
		if (!safe || projected === 0) continue;
		for (const instruction of flow.returns.get(resultRoot) ?? []) {
			if (!specializationInstructionDominates(control, index, call, instruction)) {
				safe = false;
				break;
			}
			consumers.set(instruction, {
				instruction,
				value: instructionOperand(fn, instruction, 0)!,
				kind: "materialize",
			});
		}
		if (!safe || consumers.size > 16) continue;
		if (rangeOperation === "charAt") {
			const read = [...consumers.values()].find((site) => site.kind === "charCodeAtCall");
			if (read === undefined) continue;
			const knownRead = fn.instructionOpcode(read.instruction) === Op.callKnown;
			const position = instructionOperand(fn, read.instruction, knownRead ? 1 : 2);
			if (
				consumers.size !== (knownRead ? 1 : 2) ||
				(!knownRead &&
					![...consumers.values()].some((site) => site.kind === "charCodeAtProperty")) ||
				position === undefined ||
				literalArrayIndex(fn, root(position)) !== 0
			)
				continue;
		}
		const sites = [...consumers.values()].sort((a, b) => a.instruction - b.instruction);
		const instructions = Object.freeze([
			...(property === undefined ? [] : [property]),
			call,
			...sites.map((site) => site.instruction),
		]);
		const ordinaryBlocks = new Set(
			instructions.map((instruction) => fn.instructionBlock(instruction)),
		);
		const exceptionalBlocks = Object.freeze([
			...new Set(
				instructions.flatMap((instruction) => {
					const handler = handlerBlock(fn, fn.instructionBlock(instruction));
					return handler === undefined ? [] : [handler];
				}),
			),
		]);
		if (exceptionalBlocks.some((block) => ordinaryBlocks.has(block))) continue;
		candidates.push(
			Object.freeze({
				key: `string-span:${fn.id}:${call}`,
				kind: "string-span",
				function: fn.id,
				root: call,
				property,
				call,
				rangeOperation,
				resultValues: specializationResultValues(index, roots, result),
				consumers: Object.freeze(sites),
				exceptionalBlocks,
				instructions,
				fanOut: sites.length,
			}),
		);
	}
	return candidates;
}

/** Find RegExp results whose closed local observations can stay projected. */
export function coreRegExpExecProjectionCandidates(
	program: CoreProgram,
	fn: CoreFunctionStore,
	control: CoreControlFlow,
	roots: ReadonlyMap<CoreValueId, CoreValueId>,
	index: CoreLocalFactIndex,
): ReadonlyArray<CoreRegExpExecProjectionCandidate> {
	if (fn.isGenerator || fn.isAsync) return [];
	const candidates: Array<CoreRegExpExecProjectionCandidate> = [];
	const root = (value: CoreValueId): CoreValueId => roots.get(value) ?? value;
	const semanticUses = (
		value: CoreValueId,
	): ReadonlyArray<{
		readonly instruction: CoreInstructionId;
		readonly position: number;
	}> =>
		(index.uses.get(root(value)) ?? []).filter(({ instruction, position }) => {
			const opcode = fn.instructionOpcode(instruction) | 0;
			return !(
				position === 0 &&
				(opcode === Op.throwIfTdz ||
					opcode === Op.rootUse ||
					(opcode === Op.move &&
						instructionResult(fn, instruction, 0) !== undefined &&
						root(instructionResult(fn, instruction, 0)!) === root(value)))
			);
		});
	for (const call of [
		...indexedOpcodeInstructions(fn, index, "call"),
		...indexedOpcodeInstructions(fn, index, "callKnown"),
	]) {
		const knownCall = fn.instructionOpcode(call) === Op.callKnown;
		const attributes = fn.instructionAttributes(call);
		if (
			knownCall &&
			(attributes.operation !== "RegExp.prototype.exec" ||
				attributes.construct ||
				attributes.argumentMode !== undefined)
		)
			continue;
		if (
			fn.instructionCode(call) < 0 ||
			instructionOperandCount(fn, call) !== (knownCall ? 2 : 3) ||
			instructionResultCount(fn, call) !== 1 ||
			!control.reachable.has(fn.instructionBlock(call))
		)
			continue;
		const property = knownCall
			? undefined
			: specializationDefinition(fn, roots, instructionOperand(fn, call, 0)!);
		const match = staticPropertyNamed(program, fn, property, "match");
		if (
			!knownCall &&
			((!match && !staticPropertyNamed(program, fn, property, "exec")) ||
				instructionOperandCount(fn, property) !== 1 ||
				instructionResultCount(fn, property) !== 1 ||
				root(instructionOperand(fn, property, 0)!) !==
					root(instructionOperand(fn, call, 1)!) ||
				!specializationInstructionDominates(control, index, property, call))
		)
			continue;
		const propertyUses =
			property === undefined
				? []
				: (index.uses.get(root(instructionResult(fn, property, 0)!)) ?? []);
		if (
			!knownCall &&
			(propertyUses.length !== 1 ||
				propertyUses[0]?.instruction !== call ||
				propertyUses[0].position !== 0)
		)
			continue;
		const result = instructionResult(fn, call, 0)!;
		const resultRoot = root(result);
		if (index.transportedControlUses.has(resultRoot)) continue;
		const nullChecks: Array<CoreRegExpExecProjectionCandidate["nullChecks"][number]> = [];
		type MutableLoad = Omit<
			CoreRegExpExecProjectionCandidate["loads"][number],
			"consumer"
		> & {
			consumer?: CoreRegExpExecProjectionCandidate["loads"][number]["consumer"];
		};
		const loads: Array<MutableLoad> = [];
		const groupsValues = new Set<CoreValueId>();
		let safe = true;
		for (const use of index.uses.get(resultRoot) ?? []) {
			const consumer = use.instruction;
			const opcode = fn.instructionOpcode(consumer) | 0;
			if (
				(opcode === Op.move || opcode === Op.throwIfTdz || opcode === Op.rootUse) &&
				use.position === 0
			) {
				continue;
			}
			if (
				opcode === Op.binary &&
				(fn.instructionAttributes(consumer).operator === "===" ||
					fn.instructionAttributes(consumer).operator === "!==")
			) {
				const other = instructionOperand(fn, consumer, use.position === 0 ? 1 : 0);
				const nullValue =
					other === undefined ? undefined : specializationDefinition(fn, roots, other);
				if (
					nullValue !== undefined &&
					fn.instructionOpcode(nullValue) === Op.createNull &&
					specializationInstructionDominates(control, index, nullValue, consumer)
				) {
					nullChecks.push({ comparison: consumer, nullValue });
					continue;
				}
			}
			if (
				opcode === Op.loadPropertyStatic &&
				use.position === 0 &&
				instructionOperandCount(fn, consumer) === 1 &&
				instructionResultCount(fn, consumer) === 1 &&
				specializationInstructionDominates(control, index, call, consumer)
			) {
				if (staticPropertyNamed(program, fn, consumer, "index")) {
					loads.push({ instruction: consumer, selector: { kind: "match-index" } });
					continue;
				}
				if (staticPropertyNamed(program, fn, consumer, "groups")) {
					const group = instructionResult(fn, consumer, 0)!;
					if (index.transportedControlUses.has(root(group))) {
						safe = false;
						break;
					}
					loads.push({ instruction: consumer, selector: { kind: "groups" } });
					for (const value of specializationResultValues(index, roots, group)) {
						groupsValues.add(value);
						if (groupsValues.size > 96) {
							safe = false;
							break;
						}
					}
					if (!safe) break;
					for (const groupUse of semanticUses(group)) {
						if (loads.length >= 8) {
							safe = false;
							break;
						}
						const named = groupUse.instruction;
						const nameStringIndex = fn.instructionAttributes(named).stringIndex;
						if (
							groupUse.position !== 0 ||
							fn.instructionOpcode(named) !== Op.loadPropertyStatic ||
							instructionOperandCount(fn, named) !== 1 ||
							instructionResultCount(fn, named) !== 1 ||
							typeof nameStringIndex !== "number" ||
							!specializationInstructionDominates(control, index, consumer, named)
						) {
							safe = false;
							break;
						}
						if (!loads.some((load) => load.instruction === named))
							loads.push({
								instruction: named,
								selector: { kind: "named-capture", nameStringIndex },
							});
					}
					if (!safe) break;
					continue;
				}
			}
			if (
				opcode === Op.loadProperty &&
				use.position === 0 &&
				instructionOperandCount(fn, consumer) === 2 &&
				instructionResultCount(fn, consumer) === 1 &&
				specializationInstructionDominates(control, index, call, consumer)
			) {
				const key = specializationDefinition(
					fn,
					roots,
					instructionOperand(fn, consumer, 1)!,
				);
				const captureIndex =
					key === undefined ? undefined : fn.instructionAttributes(key).value;
				if (
					key !== undefined &&
					fn.instructionOpcode(key) === Op.createNumber &&
					typeof captureIndex === "number" &&
					Number.isInteger(captureIndex) &&
					captureIndex >= 0 &&
					captureIndex <= 0xffff &&
					specializationInstructionDominates(control, index, key, consumer)
				) {
					loads.push({
						instruction: consumer,
						key,
						selector: { kind: "capture", index: captureIndex },
					});
					continue;
				}
			}
			safe = false;
			break;
		}
		if (
			!safe ||
			loads.length > 8 ||
			(match && (loads.length !== 0 || nullChecks.length === 0))
		)
			continue;

		for (const load of loads) {
			if (load.selector.kind !== "capture" && load.selector.kind !== "named-capture")
				continue;
			const capture = root(instructionResult(fn, load.instruction, 0)!);
			// Control-flow arguments can retain a capture beyond the next exec result.
			if (index.controlUses.has(capture)) continue;
			const captureUses = semanticUses(capture);
			if (captureUses.length === 1) {
				const consumer = captureUses[0]!.instruction;
				if (
					captureUses[0]!.position === 0 &&
					staticPropertyNamed(program, fn, consumer, "length") &&
					instructionOperandCount(fn, consumer) === 1
				) {
					load.consumer = { kind: "length", property: consumer };
					continue;
				}
				const attrs =
					fn.instructionCode(consumer) >= 0 ? fn.instructionAttributes(consumer) : {};
				if (
					fn.instructionOpcode(consumer) === Op.callKnown &&
					attrs.operation === "Number" &&
					!attrs.construct &&
					attrs.argumentMode === undefined &&
					captureUses[0]!.position === 1 &&
					instructionOperandCount(fn, consumer) === 2
				) {
					load.consumer = { kind: "number", call: consumer };
					continue;
				}
				if (
					fn.instructionOpcode(consumer) === Op.call &&
					captureUses[0]!.position === 2 &&
					instructionOperandCount(fn, consumer) === 3
				) {
					const intrinsic = specializationDefinition(
						fn,
						roots,
						instructionOperand(fn, consumer, 0)!,
					);
					if (
						intrinsic !== undefined &&
						fn.instructionOpcode(intrinsic) === Op.loadIntrinsic &&
						fn.instructionAttributes(intrinsic).intrinsic === "Number" &&
						specializationInstructionDominates(control, index, intrinsic, consumer)
					) {
						load.consumer = { kind: "number", intrinsic, call: consumer };
						continue;
					}
				}
			}
			if (captureUses.length !== 2) continue;
			const upperPropertyUse = captureUses.find(
				({ instruction, position }) =>
					position === 0 && staticPropertyNamed(program, fn, instruction, "toUpperCase"),
			);
			const upperCallUse = captureUses.find(
				({ instruction, position }) =>
					fn.instructionOpcode(instruction) === Op.call && position === 1,
			);
			const upperProperty = upperPropertyUse?.instruction;
			const upperCall = upperCallUse?.instruction;
			if (
				upperProperty !== undefined &&
				upperCall !== undefined &&
				fn.instructionOpcode(upperCall) === Op.call &&
				instructionOperandCount(fn, upperCall) === 2 &&
				root(instructionOperand(fn, upperCall, 0)!) ===
					root(instructionResult(fn, upperProperty, 0)!) &&
				(index.uses.get(root(instructionResult(fn, upperProperty, 0)!))?.length ?? 0) ===
					1
			) {
				const upperResult = root(instructionResult(fn, upperCall, 0)!);
				if (index.controlUses.has(upperResult)) continue;
				const upperUses = semanticUses(upperResult);
				const lowerPropertyUse = upperUses.find(
					({ instruction, position }) =>
						position === 0 &&
						staticPropertyNamed(program, fn, instruction, "toLowerCase"),
				);
				const lowerCallUse = upperUses.find(
					({ instruction, position }) =>
						fn.instructionOpcode(instruction) === Op.call && position === 1,
				);
				const lowerProperty = lowerPropertyUse?.instruction;
				const lowerCall = lowerCallUse?.instruction;
				if (
					upperUses.length === 2 &&
					lowerProperty !== undefined &&
					lowerCall !== undefined &&
					fn.instructionOpcode(lowerCall) === Op.call &&
					instructionOperandCount(fn, lowerCall) === 2 &&
					root(instructionOperand(fn, lowerCall, 0)!) ===
						root(instructionResult(fn, lowerProperty, 0)!) &&
					(index.uses.get(root(instructionResult(fn, lowerProperty, 0)!))?.length ??
						0) === 1
				) {
					const lowerResult = root(instructionResult(fn, lowerCall, 0)!);
					if (index.controlUses.has(lowerResult)) continue;
					const lowerUses = semanticUses(lowerResult);
					const lengthProperty = lowerUses[0]?.instruction;
					if (
						lowerUses.length === 1 &&
						lowerUses[0]?.position === 0 &&
						staticPropertyNamed(program, fn, lengthProperty, "length")
					) {
						load.consumer = {
							kind: "asciiCaseLength",
							upperProperty,
							upperCall,
							lowerProperty,
							lowerCall,
							resultMoves: Object.freeze([]),
							lengthProperty,
						};
						continue;
					}
				}
			}
			const propertyUse = captureUses.find(
				({ instruction, position }) =>
					position === 0 && staticPropertyNamed(program, fn, instruction, "charCodeAt"),
			);
			const callUse = captureUses.find(
				({ instruction, position }) =>
					fn.instructionOpcode(instruction) === Op.call && position === 1,
			);
			const charProperty = propertyUse?.instruction;
			const charCall = callUse?.instruction;
			if (
				charProperty === undefined ||
				charCall === undefined ||
				fn.instructionOpcode(charCall) !== Op.call ||
				instructionOperandCount(fn, charCall) !== 3 ||
				root(instructionOperand(fn, charCall, 0)!) !==
					root(instructionResult(fn, charProperty, 0)!) ||
				(index.uses.get(root(instructionResult(fn, charProperty, 0)!))?.length ?? 0) !== 1
			)
				continue;
			const zero = specializationDefinition(
				fn,
				roots,
				instructionOperand(fn, charCall, 2)!,
			);
			if (
				zero !== undefined &&
				fn.instructionOpcode(zero) === Op.createNumber &&
				Object.is(fn.instructionAttributes(zero).value, 0)
			) {
				load.consumer = {
					kind: "charCodeAtZero",
					property: charProperty,
					call: charCall,
					zero,
				};
			}
		}

		let lockedLiteral: CoreRegExpExecProjectionCandidate["lockedLiteral"];
		const construct = specializationDefinition(
			fn,
			roots,
			instructionOperand(fn, call, match ? 2 : knownCall ? 0 : 1)!,
		);
		if (
			construct !== undefined &&
			(fn.instructionOpcode(construct) === Op.construct ||
				(fn.instructionOpcode(construct) === Op.callKnown &&
					fn.instructionAttributes(construct).construct === true &&
					fn.instructionAttributes(construct).operation === "RegExp" &&
					fn.instructionAttributes(construct).argumentMode === undefined)) &&
			instructionResultCount(fn, construct) === 1
		) {
			const receiverUses =
				index.uses.get(root(instructionResult(fn, construct, 0)!)) ?? [];
			const constructorIntrinsic = specializationDefinition(
				fn,
				roots,
				instructionOperand(fn, construct, 0)!,
			);
			if (
				receiverUses.length === (knownCall || match ? 1 : 2) &&
				receiverUses.every(
					({ instruction }) => instruction === property || instruction === call,
				) &&
				constructorIntrinsic !== undefined &&
				((fn.instructionOpcode(constructorIntrinsic) === Op.loadIntrinsic &&
					fn.instructionAttributes(constructorIntrinsic).intrinsic === "RegExp") ||
					(fn.instructionOpcode(constructorIntrinsic) === Op.loadPrimordial &&
						primordialNodeAt(
							fn.instructionAttributes(constructorIntrinsic).nodeIndex as number,
						)?.[0] === "RegExp")) &&
				specializationInstructionDominates(
					control,
					index,
					constructorIntrinsic,
					construct,
				) &&
				specializationInstructionDominates(control, index, construct, call)
			) {
				if (match) {
					const literal = (position: number): ReadonlyArray<number> | undefined => {
						const value = instructionOperand(fn, construct, position);
						const definition =
							value === undefined
								? undefined
								: specializationDefinition(fn, roots, value);
						if (
							definition === undefined ||
							fn.instructionOpcode(definition) !== Op.createString
						)
							return undefined;
						const stringIndex = fn.instructionAttributes(definition).stringIndex;
						return typeof stringIndex === "number"
							? program.stringConstants[stringIndex]
							: undefined;
					};
					const flags = literal(2);
					if (
						literal(1) === undefined ||
						flags === undefined ||
						flags.includes("g".charCodeAt(0)) ||
						flags.includes("y".charCodeAt(0))
					)
						continue;
				}
				lockedLiteral = { constructorIntrinsic, construct };
			}
		}

		if (match && lockedLiteral === undefined) continue;
		if (match) lockedLiteral = undefined;

		const claimed = new Set<CoreInstructionId>(
			property === undefined ? [call] : [property, call],
		);
		for (const { comparison, nullValue } of nullChecks) {
			claimed.add(comparison);
			claimed.add(nullValue);
		}
		for (const load of loads) {
			if (load.key !== undefined) claimed.add(load.key);
			claimed.add(load.instruction);
			const consumer = load.consumer;
			if (consumer?.kind === "length") claimed.add(consumer.property);
			else if (consumer?.kind === "number") {
				if (consumer.intrinsic !== undefined) claimed.add(consumer.intrinsic);
				claimed.add(consumer.call);
			} else if (consumer?.kind === "charCodeAtZero") {
				claimed.add(consumer.property);
				claimed.add(consumer.call);
				if (consumer.zero !== undefined) claimed.add(consumer.zero);
			} else if (consumer?.kind === "asciiCaseLength") {
				claimed.add(consumer.upperProperty);
				claimed.add(consumer.upperCall);
				claimed.add(consumer.lowerProperty);
				claimed.add(consumer.lowerCall);
				for (const move of consumer.resultMoves) claimed.add(move);
				claimed.add(consumer.lengthProperty);
			}
		}
		const instructions = Object.freeze([...claimed]);
		if (
			instructions.length > 96 ||
			instructions.some((instruction) => {
				const block = fn.instructionBlock(instruction);
				return handlerBlock(fn, block) !== undefined || index.handlerTargets.has(block);
			})
		)
			continue;
		loads.sort(
			(left, right) =>
				index.locationBlocks[left.instruction]! -
					index.locationBlocks[right.instruction]! ||
				index.locationIndices[left.instruction]! -
					index.locationIndices[right.instruction]!,
		);
		const key = `regexp-exec-projection:${fn.id}:${call}:${instructions.join(",")}`;
		candidates.push(
			Object.freeze({
				key,
				kind: "regexp-exec-projection",
				operation: match ? "String.prototype.match" : "RegExp.prototype.exec",
				function: fn.id,
				root: call,
				property,
				call,
				resultValues: specializationResultValues(index, roots, result),
				groupsValues: Object.freeze([...groupsValues]),
				nullChecks: Object.freeze(nullChecks),
				...(lockedLiteral === undefined ? {} : { lockedLiteral }),
				loads: Object.freeze(loads),
				instructions,
				fanOut: loads.length + nullChecks.length,
			}),
		);
	}
	return candidates;
}

function regexpIteratorProjectionCandidates(
	fn: CoreFunctionStore,
	control: CoreControlFlow,
	roots: ReadonlyMap<CoreValueId, CoreValueId>,
	index: CoreLocalFactIndex,
): ReadonlyArray<CoreRegExpIteratorProjectionCandidate> {
	if (fn.isGenerator || fn.isAsync) return [];
	const candidates: Array<CoreRegExpIteratorProjectionCandidate> = [];
	const root = (value: CoreValueId): CoreValueId => roots.get(value) ?? value;
	for (const step of indexedOpcodeInstructions(fn, index, "iteratorStep")) {
		const block = fn.instructionBlock(step);
		if (!control.reachable.has(block)) continue;
		const doneBranch = fn.blockTerminator(block);
		if (
			index.locationIndices[step]! + 1 !== index.locationIndices[doneBranch]! ||
			instructionOperandCount(fn, step) !== 2 ||
			instructionResultCount(fn, step) !== 2 ||
			fn.instructionCode(doneBranch) !== CORE_TERMINATOR_CODES.branch ||
			root(instructionOperand(fn, doneBranch, 0)!) !==
				root(instructionResult(fn, step, 1)!) ||
			fn.kernel.terminatorEdgeBlock(fn.kernel.terminatorEdgeStart(doneBranch)) === block
		)
			continue;
		const result = instructionResult(fn, step, 0)!;
		const resultRoot = root(result);
		if (index.controlUses.has(resultRoot)) continue;
		const loads: Array<CoreRegExpIteratorProjectionCandidate["loads"][number]> = [];
		const captureIndices = new Set<number>();
		let safe = true;
		for (const use of index.uses.get(resultRoot) ?? []) {
			const capture = use.instruction;
			const opcode = fn.instructionOpcode(capture) | 0;
			if (
				(opcode === Op.move || opcode === Op.throwIfTdz || opcode === Op.rootUse) &&
				use.position === 0
			) {
				continue;
			}
			if (
				opcode !== Op.loadProperty ||
				use.position !== 0 ||
				instructionOperandCount(fn, capture) !== 2 ||
				instructionResultCount(fn, capture) !== 1 ||
				!specializationInstructionDominates(control, index, step, capture)
			) {
				safe = false;
				break;
			}
			const key = specializationDefinition(
				fn,
				roots,
				instructionOperand(fn, capture, 1)!,
			);
			const captureIndex =
				key === undefined ? undefined : fn.instructionAttributes(key).value;
			const captureUses = index.uses.get(root(instructionResult(fn, capture, 0)!)) ?? [];
			const numberUse = captureUses[0];
			const numberCall = numberUse?.instruction;
			const knownNumber =
				numberCall !== undefined &&
				fn.instructionOpcode(numberCall) === Op.callKnown &&
				fn.instructionAttributes(numberCall).operation === "Number" &&
				!fn.instructionAttributes(numberCall).construct &&
				fn.instructionAttributes(numberCall).argumentMode === undefined;
			const numberIntrinsic =
				numberCall === undefined || knownNumber
					? undefined
					: specializationDefinition(fn, roots, instructionOperand(fn, numberCall, 0)!);
			if (
				key === undefined ||
				fn.instructionOpcode(key) !== Op.createNumber ||
				typeof captureIndex !== "number" ||
				!Number.isInteger(captureIndex) ||
				captureIndex <= 0 ||
				captureIndex > 0xffff ||
				captureIndices.has(captureIndex) ||
				captureUses.length !== 1 ||
				numberUse?.position !== (knownNumber ? 1 : 2) ||
				numberCall === undefined ||
				(!knownNumber && fn.instructionOpcode(numberCall) !== Op.call) ||
				instructionOperandCount(fn, numberCall) !== (knownNumber ? 2 : 3) ||
				root(instructionOperand(fn, numberCall, knownNumber ? 1 : 2)!) !==
					root(instructionResult(fn, capture, 0)!) ||
				(!knownNumber &&
					(numberIntrinsic === undefined ||
						fn.instructionOpcode(numberIntrinsic) !== Op.loadIntrinsic ||
						fn.instructionAttributes(numberIntrinsic).intrinsic !== "Number")) ||
				!specializationInstructionDominates(control, index, key, capture) ||
				(numberIntrinsic !== undefined &&
					!specializationInstructionDominates(
						control,
						index,
						numberIntrinsic,
						numberCall,
					))
			) {
				safe = false;
				break;
			}
			captureIndices.add(captureIndex);
			loads.push({
				instruction: capture,
				key,
				captureIndex,
				numberIntrinsic,
				numberCall,
			});
		}
		if (!safe || loads.length === 0 || loads.length > 8) continue;
		loads.sort(
			(left, right) =>
				index.locationBlocks[left.instruction]! -
					index.locationBlocks[right.instruction]! ||
				index.locationIndices[left.instruction]! -
					index.locationIndices[right.instruction]!,
		);
		const claimed = new Set<CoreInstructionId>([step, doneBranch]);
		for (const load of loads) {
			claimed.add(load.key);
			claimed.add(load.instruction);
			if (load.numberIntrinsic !== undefined) claimed.add(load.numberIntrinsic);
			claimed.add(load.numberCall);
		}
		const claimedInstructions = Object.freeze([...claimed]);
		const ordinaryBlocks = new Set(
			claimedInstructions.map((instruction) => fn.instructionBlock(instruction)),
		);
		const exceptionalBlocks = Object.freeze([
			...new Set(
				claimedInstructions.flatMap((instruction) => {
					const handler = handlerBlock(fn, fn.instructionBlock(instruction));
					return handler === undefined ? [] : [handler];
				}),
			),
		]);
		if (exceptionalBlocks.some((handler) => ordinaryBlocks.has(handler))) continue;
		const key = `regexp-iterator-projection:${fn.id}:${step}:${doneBranch}`;
		candidates.push(
			Object.freeze({
				key,
				kind: "regexp-iterator-projection",
				function: fn.id,
				root: step,
				step,
				doneBranch,
				exitBlock: fn.kernel.terminatorEdgeBlock(
					fn.kernel.terminatorEdgeStart(doneBranch),
				),
				resultValues: specializationResultValues(index, roots, result),
				exceptionalBlocks,
				loads: Object.freeze(loads),
				instructions: claimedInstructions,
				fanOut: loads.length,
			}),
		);
	}
	return candidates;
}

function discoverCandidates(
	program: CoreProgram,
	functionId: CoreFunctionId,
	provenance: () => CoreProvenance,
	control: CoreControlFlow,
	loops: () => CoreLoopInductionAnalysis,
	roots: ReadonlyMap<CoreValueId, CoreValueId>,
	index: CoreLocalFactIndex,
	valueKinds: () => CoreValueKindAnalysis,
	valueClasses: () => CoreValueClassAnalysis,
	kinds?: ReadonlySet<CoreLocalSpecializationCandidate["kind"]>,
	context?: CoreCompilationContext,
): CoreLocalSpecializationCandidates {
	const fn = program.function(functionId);
	const requested = (kind: CoreLocalSpecializationCandidate["kind"]): boolean =>
		kinds === undefined || kinds.has(kind);
	const candidates: Array<CoreLocalSpecializationCandidate> = [];
	const candidateBuckets = new Map<number, Array<CoreLocalSpecializationCandidate>>();
	const addCandidate = (candidate: CoreLocalSpecializationCandidate): void => {
		if (!requested(candidate.kind)) return;
		let hash = 2_166_136_261;
		for (let index = 0; index < candidate.key.length; index++) {
			hash ^= candidate.key.charCodeAt(index);
			hash = Math.imul(hash, 16_777_619);
		}
		const numericHash = hash >>> 0;
		const bucket = candidateBuckets.get(numericHash) ?? [];
		if (bucket.some((known) => known.key === candidate.key)) return;
		bucket.push(candidate);
		candidateBuckets.set(numericHash, bucket);
		candidates.push(candidate);
	};
	const addNumeric = (
		root: CoreInstructionId,
		instructions: ReadonlyArray<CoreInstructionId>,
		representation:
			| "binary-pairs-f64"
			| "binary-pairs-truncating-i32"
			| "bigint-wrap-u64",
		bigIntWrapLeaves?: ReadonlyArray<CoreBigIntWrapLeaf>,
		carried?: CoreBigIntWrapCarry,
	): void => {
		const stableInstructions = Object.freeze([
			...new Set(instructions),
			...(bigIntWrapLeaves ?? []).flatMap((leaf) =>
				leaf.kind === "number-source" ? [leaf.definition] : [],
			),
		]);
		const key = `numeric-fusion:${functionId}:${root}:${stableInstructions.join(",")}`;
		addCandidate(
			Object.freeze({
				key,
				kind: "numeric-fusion",
				representation,
				...(bigIntWrapLeaves === undefined ? {} : { bigIntWrapLeaves }),
				...(carried === undefined ? {} : { carried }),
				function: functionId,
				root,
				instructions: stableInstructions,
				fanOut: Math.max(0, stableInstructions.length - 1),
			}),
		);
	};
	let stackControlUses: CoreStackObjectControlUses | undefined;
	const getStackControlUses = () =>
		(stackControlUses ??= stackObjectControlUses(fn, control, roots));
	const layouts =
		requested("stack-object") || requested("dense-array") ? provenance().layouts : [];
	const foreign = requested("stack-object")
		? foreignStackObjects(program, fn, context)
		: { layouts: [] };
	const lender = foreign.lender;
	for (const layout of [...layouts, ...foreign.layouts]) {
		if (layout.kind === "named-slots") {
			if (!requested("stack-object")) continue;
			const candidate = stackObjectCandidate(
				fn,
				layout,
				control,
				roots,
				index,
				getStackControlUses,
				lender,
			);
			if (candidate !== undefined) addCandidate(candidate);
		} else {
			if (!requested("dense-array")) continue;
			const dense = denseArrayCandidates(fn, layout, control, roots);
			for (const candidate of dense) {
				addCandidate(candidate);
			}
			if (dense.length === 0 && provenance().escape(layout.instruction) === "contained") {
				const useInstructions = (
					index.uses.get(roots.get(layout.result) ?? layout.result) ?? []
				).map(({ instruction }) => instruction);
				const instructions = Object.freeze(
					[layout.instruction, ...useInstructions].filter(
						(instruction, index, all) => all.indexOf(instruction) === index,
					),
				);
				const candidate = Object.freeze({
					key: `dense-array:${fn.id}:${layout.instruction}:contained`,
					kind: "dense-array" as const,
					mode: "contained" as const,
					function: fn.id,
					root: layout.instruction,
					allocation: layout.instruction,
					instructions,
					fanOut: Math.max(0, instructions.length - 1),
				});
				addCandidate(candidate);
			}
		}
	}
	const stringSplitCursors = requested("string-split-cursor")
		? stringSplitCursorCandidates(program, fn, control, loops, roots, index)
		: [];
	const stringSplitProjections = requested("string-split-projection")
		? coreStringSplitProjectionCandidates(program, fn, control, roots, index)
		: [];
	const stringSpans = requested("string-span")
		? coreStringSpanCandidates(program, fn, control, roots, index)
		: [];
	const regexpExecProjections = requested("regexp-exec-projection")
		? coreRegExpExecProjectionCandidates(program, fn, control, roots, index)
		: [];
	const regexpIteratorProjections = requested("regexp-iterator-projection")
		? regexpIteratorProjectionCandidates(fn, control, roots, index)
		: [];
	// A String method chain claims the same property load and call as a projection over
	// the method's result and would win some of them; the projection saves more. Range
	// calls whose results lead into a span also stay free, so the native backend can keep
	// each result as a span over its parent instead of creating the string.
	const projectedInstructions = new Set<CoreInstructionId>(
		[
			...stringSplitCursors,
			...stringSplitProjections,
			...stringSpans,
			...regexpExecProjections,
			...regexpIteratorProjections,
		].flatMap((candidate) => candidate.instructions),
	);
	const spanParents =
		stringSpans.length === 0
			? new Set<CoreValueId>()
			: spanParentValues(program, fn, roots, index, stringSpans);
	const spanParent = (candidate: CoreStringMethodChainCandidate): boolean => {
		const result = instructionResult(fn, candidate.call, 0);
		return (
			CORE_STRING_SPAN_RANGE_METHODS.some(
				(method) => candidate.operation === `String.prototype.${method}`,
			) &&
			result !== undefined &&
			spanParents.has(roots.get(result) ?? result)
		);
	};
	const spansSuspension = resumableStateCheck(fn, control, index);
	for (const candidate of [
		...(requested("fresh-array-length")
			? freshArrayLengthCandidates(program, fn, provenance(), control, roots, index)
			: []),
		...(requested("indexed-length-loop")
			? indexedLengthLoopCandidates(
					program,
					fn,
					control,
					loops,
					roots,
					index,
					spansSuspension,
				)
			: []),
		...(requested("indexed-length-loop")
			? reverseIndexedLengthLoopCandidates(
					program,
					fn,
					control,
					roots,
					index,
					spansSuspension,
				)
			: []),
		...([
			"array-values-iterator-cursor",
			"string-iterator-cursor",
			"typed-array-iterator-cursor",
			"map-iterator-cursor",
			"set-iterator-cursor",
		].some((kind) => requested(kind as CoreLocalSpecializationCandidate["kind"]))
			? iteratorCursorCandidates(program, fn, control, roots, index, spansSuspension)
			: []),
		...(requested("iterator-result-virtualization")
			? iteratorResultVirtualizationCandidates(fn, control, index)
			: []),
		...(requested("iterator-entry-pair-virtualization")
			? iteratorEntryPairVirtualizationCandidates(
					fn,
					control,
					roots,
					index,
					spansSuspension,
				)
			: []),
		...(requested("string-method-chain")
			? stringMethodChainCandidates(
					program,
					fn,
					control,
					loops,
					roots,
					index,
					valueKinds,
				).filter(
					(candidate) =>
						candidate.operation === "String.prototype.charCodeAt" ||
						(candidate.instructions.every(
							(instruction) => !projectedInstructions.has(instruction),
						) &&
							!spanParent(candidate)),
				)
			: []),
		...(requested("function-call-chain")
			? functionCallChainCandidates(program, fn, control, roots, index)
			: []),
		...stringSplitCursors,
		...(requested("builtin-collection-call-chain")
			? builtinCollectionCallCandidates(program, fn, control, roots, index, valueClasses)
			: []),
		...stringSplitProjections,
		...stringSpans,
		...regexpExecProjections,
		...regexpIteratorProjections,
	]) {
		addCandidate(candidate);
	}
	const numericInstructions = requested("numeric-fusion")
		? indexedOpcodeInstructions(fn, index, "binary")
		: [];
	const fractionalConstant = (value: CoreValueId): boolean => {
		const definition = definingInstruction(fn, roots.get(value) ?? value);
		if (definition === undefined || fn.instructionCode(definition) < 0) return false;
		const opcode = fn.instructionOpcode(definition) | 0;
		const immediate = fn.instructionAttributes(definition).value;
		return (
			(opcode === Op.createNumber || opcode === Op.createF64) &&
			typeof immediate === "number" &&
			(immediate | 0) !== immediate
		);
	};
	// A truncating pair guards each operand that may be a Number for int32 at runtime
	// and leaves the pair through its generic instructions otherwise. Taking the integer
	// path whenever the values allow it keeps `(sum + element) | 0` off the
	// int-to-double-to-int conversions, whose latency bounds such a loop. A constant
	// that can never pass the guard keeps the pair on the Number representation.
	const int32Operand = (value: CoreValueId): boolean =>
		valueKinds().exactScalar(value) === "int32" ||
		((valueKinds().kindMask(value) & COMPILER_VALUE_KIND_NUMBER) !== 0 &&
			!fractionalConstant(value));
	const numericPairs = new Map<
		CoreInstructionId,
		{ readonly user: CoreInstructionId; readonly truncating: boolean }
	>();
	const numericFinishes = new Set<CoreInstructionId>();
	// Sums of int32 operands whose single use is another such sum, keyed by that use.
	const truncatingSums = new Map<CoreInstructionId, CoreInstructionId>();
	const numberInputsPossible = (instruction: CoreInstructionId): boolean => {
		const operator = fn.instructionAttributes(instruction).operator as string;
		return [0, 1].every(
			(position) =>
				compilerNumberFastPathInputKind(
					operator,
					valueKinds().kindMask(instructionOperand(fn, instruction, position)!),
				) !== 0,
		);
	};
	for (const instruction of numericInstructions) {
		if (
			!control.reachable.has(fn.instructionBlock(instruction)) ||
			!coreTargetSupportsNumericFusionOperator(
				fn.instructionAttributes(instruction).operator,
				"start",
			)
		)
			continue;
		const output = instructionResult(fn, instruction, 0);
		if (output === undefined || index.controlUses.has(roots.get(output) ?? output))
			continue;
		const uses = index.uses.get(roots.get(output) ?? output) ?? [];
		const user = uses.length === 1 ? uses[0]!.instruction : undefined;
		if (user === undefined) continue;
		const startBlock = index.locationBlocks[instruction]!;
		const finishBlock = index.locationBlocks[user]!;
		let matchingOperands = 0;
		const userOperandCount = instructionOperandCount(fn, user);
		for (let position = 0; position < userOperandCount; position++) {
			if (instructionOperand(fn, user, position) === output) matchingOperands++;
		}
		if (
			fn.instructionCode(user) !== Op.binary ||
			!control.reachable.has(fn.instructionBlock(user)) ||
			matchingOperands !== 1 ||
			startBlock < 0 ||
			finishBlock < 0 ||
			startBlock !== finishBlock ||
			index.locationIndices[instruction]! >= index.locationIndices[user]! ||
			!coreTargetSupportsNumericFusionOperator(
				fn.instructionAttributes(user).operator,
				"finish",
			)
		)
			continue;
		const sum = ["+", "-"].includes(
			fn.instructionAttributes(instruction).operator as string,
		);
		const userOperator = fn.instructionAttributes(user).operator as string;
		const int32Operands =
			sum &&
			[0, 1].every((index) =>
				int32Operand(instructionOperand(fn, instruction, index)!),
			) &&
			int32Operand(
				instructionOperand(fn, user, instructionOperand(fn, user, 0) === output ? 1 : 0)!,
			);
		const truncating =
			int32Operands && ["&", "|", "^", "<<", ">>"].includes(userOperator);
		if (!numberInputsPossible(instruction) || !numberInputsPossible(user)) continue;
		if (int32Operands && ["+", "-"].includes(userOperator))
			truncatingSums.set(user, instruction);
		if (!truncating && fn.valueRepresentation(output) !== "boxed") continue;
		numericPairs.set(instruction, { user, truncating });
		if (!truncating) numericFinishes.add(user);
	}
	// A truncating pair extends backwards over the sums of int32 operands that feed it,
	// so `(a + b + c) | 0` adds in integers until its bitwise operator truncates.
	const truncatingLinks = new Set<CoreInstructionId>();
	for (const [instruction, { user, truncating }] of numericPairs) {
		if (!truncating) continue;
		const chain = [instruction, user];
		for (
			let sum = truncatingSums.get(instruction);
			sum !== undefined && chain.length < NUMERIC_FUSION_CHAIN_LIMIT;
			sum = truncatingSums.get(sum)
		) {
			truncatingLinks.add(sum);
			chain.unshift(sum);
		}
		addNumeric(chain[0]!, chain, "binary-pairs-truncating-i32");
	}
	for (const [instruction, { user, truncating }] of numericPairs) {
		// A chain starts where no fused pair ends, so its interior never starts a shorter one.
		if (
			truncating ||
			truncatingLinks.has(instruction) ||
			numericFinishes.has(instruction)
		)
			continue;
		const chain = [instruction, user];
		for (
			let next = numericPairs.get(user);
			next !== undefined &&
			!next.truncating &&
			!truncatingLinks.has(chain.at(-1)!) &&
			chain.length < NUMERIC_FUSION_CHAIN_LIMIT;
			next = numericPairs.get(next.user)
		)
			chain.push(next.user);
		addNumeric(instruction, chain, "binary-pairs-f64");
	}
	// A wrapping BigInt chain links single-use nodes in one block and ends at the
	// consumer that reads its value modulo 2^64; a chain without one keeps its boxes.
	const wrapUsers = new Map<CoreInstructionId, CoreInstructionId>();
	const wrapFinishes = new Set<CoreInstructionId>();
	const wrapInteriors = new Set<CoreInstructionId>();
	for (const instruction of numericInstructions) {
		if (
			!control.reachable.has(fn.instructionBlock(instruction)) ||
			!coreBigIntWrapNode(fn, valueKinds(), instruction)
		)
			continue;
		const output = instructionResult(fn, instruction, 0);
		if (output === undefined || index.controlUses.has(roots.get(output) ?? output))
			continue;
		const uses = index.uses.get(roots.get(output) ?? output) ?? [];
		const user = uses.length === 1 ? uses[0]!.instruction : undefined;
		if (user === undefined) continue;
		let matchingOperands = 0;
		const userOperandCount = instructionOperandCount(fn, user);
		for (let position = 0; position < userOperandCount; position++) {
			if (instructionOperand(fn, user, position) === output) matchingOperands++;
		}
		const startBlock = index.locationBlocks[instruction]!;
		if (
			matchingOperands !== 1 ||
			!control.reachable.has(fn.instructionBlock(user)) ||
			startBlock < 0 ||
			startBlock !== index.locationBlocks[user]! ||
			index.locationIndices[instruction]! >= index.locationIndices[user]!
		)
			continue;
		// A join keeps one incoming chain, so chains never share a claimed instruction;
		// another operand node there keeps its exact boxed value.
		if (wrapInteriors.has(user) || wrapFinishes.has(user)) continue;
		if (coreBigIntWrapNode(fn, valueKinds(), user)) {
			wrapInteriors.add(user);
		} else if (
			coreBigIntWrapFinish(program, fn, instruction, user, output) !== undefined
		) {
			wrapFinishes.add(user);
		} else continue;
		wrapUsers.set(instruction, user);
	}
	let wrapControlUses: Map<CoreValueId, Array<CoreBlockId>> | undefined;
	const wrapRoot = (value: CoreValueId): CoreValueId => roots.get(value) ?? value;
	const wrapControlUseBlocks = (value: CoreValueId): ReadonlyArray<CoreBlockId> => {
		const root = wrapRoot(value);
		if (!index.controlUses.has(root)) return [];
		if (wrapControlUses === undefined) {
			const byValue = new Map<CoreValueId, Array<CoreBlockId>>();
			const add = (value: CoreValueId, block: CoreBlockId): void => {
				const key = wrapRoot(value);
				const blocks = byValue.get(key);
				if (blocks === undefined) byValue.set(key, [block]);
				else blocks.push(block);
			};
			const kernel = fn.kernel;
			for (const block of fn.blockIds()) {
				const terminator = fn.blockTerminator(block);
				const start = kernel.instructionOperandStart(terminator);
				const count = kernel.instructionOperandCount(terminator);
				for (let index = 0; index < count; index++)
					add(kernel.operandAt(start + index), block);
				const handlerStart = kernel.blockHandlerArgumentStart(block);
				const handlerCount = kernel.blockHandlerArgumentCount(block);
				for (let index = 0; index < handlerCount; index++)
					add(kernel.handlerArgumentAt(handlerStart + index), block);
			}
			wrapControlUses = byValue;
		}
		return wrapControlUses.get(root) ?? [];
	};
	for (const instruction of wrapUsers.keys()) {
		if (wrapInteriors.has(instruction)) continue;
		const chain = [instruction];
		for (
			let next = wrapUsers.get(instruction);
			next !== undefined && chain.length < NUMERIC_FUSION_CHAIN_LIMIT;
			next = wrapUsers.get(next)
		) {
			chain.push(next);
			if (wrapFinishes.has(next)) break;
		}
		if (!wrapFinishes.has(chain.at(-1)!)) continue;
		const leaves = coreBigIntWrapLeaves(program, fn, chain, (value, source, node) => {
			const root = roots.get(value) ?? value;
			const uses = index.uses.get(root);
			return (
				!index.controlUses.has(root) &&
				uses?.length === 1 &&
				uses[0]!.instruction === node &&
				index.locationBlocks[source] === index.locationBlocks[node] &&
				index.locationIndices[source]! < index.locationIndices[node]!
			);
		});
		const carried = coreBigIntWrapCarry(
			program,
			fn,
			chain,
			control,
			(value) => index.uses.get(wrapRoot(value)) ?? [],
			wrapControlUseBlocks,
		);
		addNumeric(instruction, chain, "bigint-wrap-u64", leaves, carried);
	}
	const values = Object.freeze(candidates);
	return Object.freeze({
		candidates: values,
		largestFanOut: values.reduce(
			(largest, candidate) => Math.max(largest, candidate.fanOut),
			0,
		),
	});
}

export function discoverCoreLocalSpecializationCandidates(
	program: CoreProgram,
	functionId: CoreFunctionId,
	kinds?: ReadonlySet<CoreLocalSpecializationCandidate["kind"]>,
	context?: CoreCompilationContext,
): CoreLocalSpecializationCandidates {
	const fn = program.function(functionId);
	const control = buildCoreControlFlow(program, functionId, { exceptions: true });
	const roots = coreCanonicalValueRoots(fn, control);
	const index = buildCoreLocalFactIndex(fn, roots);
	let provenance: CoreProvenance | undefined;
	let loops: CoreLoopInductionAnalysis | undefined;
	let valueKinds: CoreValueKindAnalysis | undefined;
	let valueClasses: CoreValueClassAnalysis | undefined;
	const getValueKinds = () =>
		(valueKinds ??=
			context === undefined
				? analyzeCoreValueKinds(program, fn, control)
				: analyzeCoreLocalValueKinds(program, fn, control, context, () =>
						analyzeCoreCapturedCellKinds(program, context),
					));
	return discoverCandidates(
		program,
		functionId,
		() =>
			(provenance ??= buildCoreProvenance(program, fn, control, {
				canonicalRoots: roots,
				index,
			})),
		control,
		() => {
			if (loops !== undefined) return loops;
			return (loops = analyzeCoreLoopInductions(
				program,
				fn,
				control,
				roots,
				(value) => getValueKinds().exactScalar(value),
				(value) => getValueKinds().kindMask(value),
			));
		},
		roots,
		index,
		getValueKinds,
		() =>
			(valueClasses ??= analyzeCoreValueClasses(
				program,
				functionId,
				context,
				roots,
				() => index,
			)),
		kinds,
		context,
	);
}

export const CORE_LOCAL_SPECIALIZATION_CANDIDATES_ANALYSIS: CoreAnalysisDefinition<CoreLocalSpecializationCandidates> =
	{
		key: "local-specialization-candidates",
		scope: "function",
		functionDependencies: SPECIALIZATION_FUNCTION_DEPENDENCIES,
		programDependencies: ["data"],
		contextIdentity: (context) => context.facts.world.primordialPolicy,
		compute({ program, context, request, get }) {
			if (request.scope !== "function")
				throw new Error("Expected function analysis request");
			const bundle = get(CORE_LOCAL_FACT_BUNDLE_ANALYSIS, request);
			return discoverCandidates(
				program,
				request.function,
				() => bundle.provenance,
				bundle.control,
				() => get(CORE_LOOP_INDUCTION_ANALYSIS, request),
				bundle.roots,
				bundle.index,
				() => get(CORE_LOCAL_VALUE_KIND_ANALYSIS, request),
				() => bundle.valueClasses,
				undefined,
				context,
			);
		},
	};

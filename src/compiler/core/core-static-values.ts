import { verifyBuiltinWorldAssumptions } from "../shared/builtin-assumptions.ts";
import { builtinNormalResultKinds } from "../shared/builtin-registry.ts";
import {
	COMPILER_VALUE_KIND_BIGINT,
	COMPILER_VALUE_KIND_BOOLEAN,
	COMPILER_VALUE_KIND_NUMBER,
	COMPILER_VALUE_KIND_STRING,
	COMPILER_VALUE_KIND_SYMBOL,
	COMPILER_VALUE_KIND_REGISTERED_SYMBOL,
	COMPILER_VALUE_KIND_UNREGISTERED_SYMBOL,
} from "../shared/compiler-value-kinds.ts";
import { evaluateConstantBuiltin } from "../shared/constant-builtins.ts";
import { evaluateConstantOperation } from "../shared/constant-evaluator.ts";
import type { ConstantValue } from "../shared/constant-evaluator.ts";
import type { PrimordialKey } from "../shared/primordial-catalog.ts";
import {
	primordialNode,
	primordialNodeAvailable,
	provePrimordialAccess,
	primordialNodeAt,
} from "../shared/primordial-catalog.ts";
import { staticNumberDescription } from "../shared/static-values.ts";
import type {
	StaticDescription,
	StaticDescriptionId,
	StaticMember,
	StaticPropertyDescription,
	StaticPrototype,
	StaticUnknownOwnKeys,
} from "../shared/static-values.ts";
import type {
	CoreAnalysisComputation,
	CoreAnalysisDefinition,
} from "./core-analysis-manager.ts";
import type { CoreCompilationContext } from "./core-compilation.ts";
import { CORE_CONTROL_FLOW_BUNDLE_ANALYSIS } from "./core-ir-control-flow.ts";
import type { CoreControlFlow } from "./core-ir-control-flow.ts";
import {
	CORE_LOCAL_MEMORY_VERSIONS_ANALYSIS,
	CoreMemoryValueSources,
	analyzeCoreMemoryVersions,
} from "./core-ir-memory.ts";
import type { CoreMemoryVersions, CoreExactMemoryLocation } from "./core-ir-memory.ts";
import { coreBlockId, coreInstructionId } from "./core-ir.ts";
import type {
	CoreBlockId,
	CoreFunctionId,
	CoreInstructionId,
	CoreValueId,
} from "./core-ir.ts";
import * as Op from "./core-opcode-ids.ts";
import { coreStaticArrayCopyResult } from "./core-static-array-copies.ts";
import { coreStaticFreshArrayResult } from "./core-static-fresh-arrays.ts";
import { coreStaticStringResult } from "./core-static-string-results.ts";
import { CORE_STATIC_CELL_INDEX } from "./core-static-value-cells.ts";
import type { CoreStaticCellIndex } from "./core-static-value-cells.ts";
import type {
	CoreChangeDomain,
	CoreFunctionStore,
	CoreFunctionVersions,
	CoreProgram,
	CoreProgramChangeDomain,
} from "./core-store.ts";

export const CORE_STATIC_VALUE_FUNCTION_DEPENDENCIES = [
	"body",
	"cfg",
	"exceptionFlow",
	"memoryEffects",
] as const satisfies ReadonlyArray<CoreChangeDomain>;

export const CORE_STATIC_VALUE_PROGRAM_DEPENDENCIES = [
	"data",
] as const satisfies ReadonlyArray<CoreProgramChangeDomain>;

const primitiveResultBrands = new Map<
	number,
	"number" | "string" | "boolean" | "bigint" | "symbol"
>([
	[COMPILER_VALUE_KIND_NUMBER, "number"],
	[COMPILER_VALUE_KIND_STRING, "string"],
	[COMPILER_VALUE_KIND_BOOLEAN, "boolean"],
	[COMPILER_VALUE_KIND_BIGINT, "bigint"],
	[COMPILER_VALUE_KIND_SYMBOL, "symbol"],
	[COMPILER_VALUE_KIND_REGISTERED_SYMBOL, "symbol"],
	[COMPILER_VALUE_KIND_UNREGISTERED_SYMBOL, "symbol"],
]);

function coreStringConstantIs(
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

export function coreExactArrayFromCallResult(
	program: CoreProgram,
	fn: CoreFunctionStore,
	roots: ReadonlyMap<CoreValueId, CoreValueId>,
	context: CoreCompilationContext,
	instruction: CoreInstructionId,
): CoreValueId | undefined {
	if (
		context.facts.world.primordialPolicy !== "locked" ||
		fn.instructionCode(instruction) < 0 ||
		fn.kernel.instructionResultCount(instruction) !== 1
	)
		return undefined;
	const opcode = fn.instructionOpcode(instruction) | 0;
	if (opcode !== Op.call && opcode !== Op.callKnown) return undefined;
	const root = (value: CoreValueId): CoreValueId => roots.get(value) ?? value;
	const definition = (value: CoreValueId): CoreInstructionId | undefined => {
		const canonical = root(value);
		return fn.kernel.valueDefinitionKind(canonical) === 1
			? coreInstructionId(fn.kernel.valueDefinitionOwner(canonical))
			: undefined;
	};
	const callOperandStart = fn.kernel.instructionOperandStart(instruction);
	const exactIntrinsicArray = (value: CoreValueId): boolean => {
		const receiver = definition(value);
		return (
			receiver !== undefined &&
			fn.instructionCode(receiver) === Op.loadIntrinsic &&
			fn.instructionAttributes(receiver).intrinsic === "Array"
		);
	};
	const exactArrayFrom =
		provePrimordialAccess(
			context.facts.world,
			{ kind: "intrinsic", id: "Array", realm: "current" },
			"from",
		)?.resolution?.value?.[0] === "Array.from";
	if (!exactArrayFrom) return undefined;
	if (opcode === Op.callKnown) {
		const attributes = fn.instructionAttributes(instruction);
		if (
			attributes.operation !== "Array.from" ||
			attributes.construct ||
			attributes.argumentMode !== undefined ||
			fn.kernel.instructionOperandCount(instruction) < 1
		)
			return undefined;
		try {
			verifyBuiltinWorldAssumptions(
				attributes.worldAssumptions,
				"Array.from",
				context.facts.world,
			);
		} catch {
			return undefined;
		}
		if (!exactIntrinsicArray(fn.kernel.operandAt(callOperandStart))) return undefined;
		return fn.kernel.resultAt(fn.kernel.instructionResultStart(instruction));
	}
	if (fn.kernel.instructionOperandCount(instruction) < 2) return undefined;
	const callee = definition(fn.kernel.operandAt(callOperandStart));
	if (callee === undefined || fn.instructionCode(callee) < 0) return undefined;
	const propertyOpcode = fn.instructionOpcode(callee) | 0;
	const propertyOperandStart = fn.kernel.instructionOperandStart(callee);
	const propertyOperandCount = fn.kernel.instructionOperandCount(callee);
	const propertyName =
		propertyOpcode === Op.loadPropertyStatic
			? fn.instructionAttributes(callee).stringIndex
			: propertyOpcode === Op.loadProperty && propertyOperandCount === 2
				? (() => {
						const key = definition(fn.kernel.operandAt(propertyOperandStart + 1));
						return key !== undefined && fn.instructionCode(key) === Op.createString
							? fn.instructionAttributes(key).stringIndex
							: undefined;
					})()
				: undefined;
	if (
		typeof propertyName !== "number" ||
		!coreStringConstantIs(program, propertyName, "from")
	)
		return undefined;
	const propertyReceiver = root(fn.kernel.operandAt(propertyOperandStart));
	if (root(fn.kernel.operandAt(callOperandStart + 1)) !== propertyReceiver)
		return undefined;
	if (!exactIntrinsicArray(propertyReceiver)) return undefined;
	return fn.kernel.resultAt(fn.kernel.instructionResultStart(instruction));
}

const iteratorFactoryPrototypes = new Map<string, string>([
	["Array.prototype.entries", "%MAL_INTRINSIC_ARRAY_ITERATOR_PROTOTYPE%"],
	["Array.prototype.keys", "%MAL_INTRINSIC_ARRAY_ITERATOR_PROTOTYPE%"],
	["Array.prototype.values", "%MAL_INTRINSIC_ARRAY_ITERATOR_PROTOTYPE%"],
	[
		"Int8Array.prototype.[[Prototype]].entries",
		"%MAL_INTRINSIC_ARRAY_ITERATOR_PROTOTYPE%",
	],
	["Int8Array.prototype.[[Prototype]].keys", "%MAL_INTRINSIC_ARRAY_ITERATOR_PROTOTYPE%"],
	[
		"Int8Array.prototype.[[Prototype]].values",
		"%MAL_INTRINSIC_ARRAY_ITERATOR_PROTOTYPE%",
	],
	["Map.prototype.entries", "%MAL_INTRINSIC_MAP_ITERATOR_PROTOTYPE%"],
	["Map.prototype.keys", "%MAL_INTRINSIC_MAP_ITERATOR_PROTOTYPE%"],
	["Map.prototype.values", "%MAL_INTRINSIC_MAP_ITERATOR_PROTOTYPE%"],
	["Set.prototype.entries", "%MAL_INTRINSIC_SET_ITERATOR_PROTOTYPE%"],
	["Set.prototype.keys", "%MAL_INTRINSIC_SET_ITERATOR_PROTOTYPE%"],
	["String.prototype[%Symbol.iterator%]", "%MAL_INTRINSIC_STRING_ITERATOR_PROTOTYPE%"],
	[
		"RegExp.prototype[%Symbol.matchAll%]",
		"%MAL_INTRINSIC_REGEXP_STRING_ITERATOR_PROTOTYPE%",
	],
]);

const STATIC_CONSTRUCTORS = new Set([
	"Array",
	"Object",
	"Boolean",
	"Number",
	"String",
	"Map",
	"Set",
	"WeakMap",
	"WeakSet",
	"WeakRef",
	"FinalizationRegistry",
	"Promise",
	"DisposableStack",
	"AsyncDisposableStack",
	"Error",
	"EvalError",
	"RangeError",
	"ReferenceError",
	"SyntaxError",
	"TypeError",
	"URIError",
	"AggregateError",
	"SuppressedError",
	"Date",
	"RegExp",
	"ArrayBuffer",
	"SharedArrayBuffer",
	"DataView",
	"Int8Array",
	"Uint8Array",
	"Uint8ClampedArray",
	"Int16Array",
	"Uint16Array",
	"Int32Array",
	"Uint32Array",
	"Float16Array",
	"Float32Array",
	"Float64Array",
	"BigInt64Array",
	"BigUint64Array",
	"Temporal.Instant",
	"Temporal.Duration",
	"Temporal.PlainDate",
	"Temporal.PlainTime",
	"Temporal.PlainDateTime",
	"Temporal.PlainYearMonth",
	"Temporal.PlainMonthDay",
	"Temporal.ZonedDateTime",
	"Intl.Collator",
	"Intl.DateTimeFormat",
	"Intl.NumberFormat",
	"Intl.PluralRules",
	"Intl.RelativeTimeFormat",
	"Intl.ListFormat",
	"Intl.DisplayNames",
	"Intl.Segmenter",
	"Intl.Locale",
	"Intl.DurationFormat",
]);

// BigInt and Symbol prototypes do not carry primitive internal slots.
const primitivePrototypeBrands = new Map([
	["Boolean.prototype", "Boolean"],
	["Number.prototype", "Number"],
	["String.prototype", "String"],
	["BigInt.prototype", "Object"],
	["Symbol.prototype", "Object"],
]);

export type StaticAllocationIdentity =
	| {
			readonly kind: "fresh-per-evaluation";
			readonly function: CoreFunctionId;
			readonly value: CoreValueId;
	  }
	| {
			readonly kind: "template-child";
			readonly function: CoreFunctionId;
			readonly value: CoreValueId;
			readonly offset: number;
	  }
	| { readonly kind: "realm-pool"; readonly slot: number }
	| { readonly kind: "intrinsic" | "symbol-registry"; readonly key: string }
	| {
			readonly kind: "private-cell";
			readonly function: CoreFunctionId;
			readonly key: string;
	  };

function sameStaticIdentity(
	left: StaticAllocationIdentity | undefined,
	right: StaticAllocationIdentity | undefined,
): boolean {
	if (left === right) return true;
	if (left === undefined || right === undefined) return false;
	switch (left.kind) {
		case "fresh-per-evaluation":
			return (
				right.kind === left.kind &&
				left.function === right.function &&
				left.value === right.value
			);
		case "template-child":
			return (
				right.kind === left.kind &&
				left.function === right.function &&
				left.value === right.value &&
				left.offset === right.offset
			);
		case "realm-pool":
			return right.kind === left.kind && left.slot === right.slot;
		case "intrinsic":
		case "symbol-registry":
			return right.kind === left.kind && left.key === right.key;
		case "private-cell":
			return (
				right.kind === left.kind &&
				left.function === right.function &&
				left.key === right.key
			);
	}
}

function sameStableSymbolIdentity(
	left: StaticAllocationIdentity | undefined,
	right: StaticAllocationIdentity | undefined,
): boolean {
	// A fresh allocation site can repeat on a backedge; only its SSA aliases prove the same value.
	return (
		left !== undefined &&
		(left.kind === "intrinsic" ||
			left.kind === "symbol-registry" ||
			left.kind === "private-cell") &&
		sameStaticIdentity(left, right)
	);
}

function staticPropertyKey(key: StaticPropertyDescription["key"]): string {
	return typeof key === "string"
		? `string:${key}`
		: "symbolOperand" in key
			? `operand:${key.symbolOperand}`
			: `identity:${key.symbolIdentitySlot}`;
}

function mayHaveUnlistedOwnKey(
	description: Extract<StaticDescription, { kind: "array" | "object" }>,
	key: PrimordialKey | CoreValueId,
): boolean {
	const unknown = description.unknownOwnKeys;
	return (
		description.ownKeysComplete === false &&
		(unknown === undefined ||
			(typeof key === "string"
				? unknown.named.includes(key) ||
					(unknown.numeric && (key === "-0" || String(Number(key)) === key))
				: unknown.symbols))
	);
}

function sameStaticList<T>(
	left: ReadonlyArray<T> | undefined,
	right: ReadonlyArray<T> | undefined,
	equal: (a: T, b: T) => boolean,
): boolean {
	return (
		left === right ||
		(left !== undefined &&
			right !== undefined &&
			left.length === right.length &&
			left.every((value, index) => equal(value, right[index]!)))
	);
}

export interface CoreStaticValue {
	readonly kind: "known";
	readonly description: StaticDescriptionId;
	readonly value: CoreValueId;
	readonly brand:
		| "undefined"
		| "null"
		| "boolean"
		| "number"
		| "string"
		| "bigint"
		| "symbol"
		| "function"
		| "array"
		| "object";
	readonly prototype: StaticPrototype;
	readonly identity?: StaticAllocationIdentity;
	readonly canonical?: string;
	readonly discriminator?: CoreValueId;
	readonly exactBrand?: string;
	readonly privateUntilObservation?: boolean;
	readonly construction?: {
		readonly kind: "call" | "construct";
		readonly callee: string;
		readonly instruction: CoreInstructionId;
		readonly arguments: ReadonlyArray<CoreValueId>;
	};
	readonly state:
		| "immutable-value"
		| "initial-allocation"
		| "joined-allocation"
		| "pooled-instance"
		| "stored-instance";
	readonly operands: ReadonlyArray<CoreValueId>;
	readonly allocationIdentities?: ReadonlyArray<StaticAllocationIdentity>;
	readonly environmentDependencies: ReadonlyArray<string>;
}

export type CoreStaticValueResult =
	| CoreStaticValue
	| {
			readonly kind: "unknown";
			readonly reason:
				| "unsupported-producer"
				| "conflicting-join"
				| "cycle-widening"
				| "work-limit";
	  };

const UNSUPPORTED_PRODUCER = Object.freeze({
	kind: "unknown",
	reason: "unsupported-producer",
} as const);
const EXCLUDED_PRODUCER = Object.freeze({ ...UNSUPPORTED_PRODUCER });

const UNSUPPORTED_DEFINITION = -1;
const UNWRITTEN_SLOT = -2;
type StaticValueExclusion =
	| CoreValueId
	| typeof UNSUPPORTED_DEFINITION
	| typeof UNWRITTEN_SLOT;

/**
 * An exclusion witness as data: its revision, each recorded exclusion with the value or
 * marker it depends on, and the slot loads among them in insertion order.
 */
export interface CoreStaticValueExclusionsSnapshot {
	readonly revision: number;
	readonly length: number;
	readonly dependencies: ReadonlyArray<readonly [value: number, dependency: number]>;
	readonly slotLoads: ReadonlyArray<number>;
}

export class CoreStaticValueExclusions {
	readonly context: CoreCompilationContext;
	readonly #dependencies: Array<StaticValueExclusion | undefined> = [];
	readonly #slotLoads = new Set<CoreValueId>();
	#revision = 0;

	constructor(context: CoreCompilationContext) {
		this.context = context;
	}

	get revision(): number {
		return this.#revision;
	}

	fork(): CoreStaticValueExclusions {
		const copy = new CoreStaticValueExclusions(this.context);
		copy.#revision = this.#revision;
		copy.#dependencies.length = this.#dependencies.length;
		for (const value of this.#dependencies.keys())
			copy.#dependencies[value] = this.#dependencies[value];
		for (const value of this.#slotLoads) copy.#slotLoads.add(value);
		return copy;
	}

	has(value: CoreValueId): boolean {
		return this.#dependencies[value] !== undefined;
	}

	snapshot(): CoreStaticValueExclusionsSnapshot {
		const dependencies: Array<readonly [number, number]> = [];
		for (const [value, dependency] of this.#dependencies.entries())
			if (dependency !== undefined) dependencies.push([value, dependency]);
		return {
			revision: this.#revision,
			length: this.#dependencies.length,
			dependencies,
			slotLoads: [...this.#slotLoads],
		};
	}

	/** Rebuilds a witness from `snapshot`, checking that every entry is a value or marker. */
	static restore(
		context: CoreCompilationContext,
		snapshot: CoreStaticValueExclusionsSnapshot,
	): CoreStaticValueExclusions {
		const ordinal = (value: unknown) =>
			typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
		const witness = new CoreStaticValueExclusions(context);
		if (!ordinal(snapshot.revision) || !ordinal(snapshot.length))
			throw new Error("Invalid Core exclusion witness");
		witness.#revision = snapshot.revision;
		witness.#dependencies.length = snapshot.length;
		for (const [value, dependency] of snapshot.dependencies) {
			if (
				!ordinal(value) ||
				value >= snapshot.length ||
				!(
					ordinal(dependency) ||
					dependency === UNSUPPORTED_DEFINITION ||
					dependency === UNWRITTEN_SLOT
				)
			)
				throw new Error("Invalid Core exclusion witness entry");
			witness.#dependencies[value] = dependency as StaticValueExclusion;
		}
		for (const value of snapshot.slotLoads) {
			if (witness.#dependencies[value] !== UNWRITTEN_SLOT)
				throw new Error("Invalid Core exclusion witness slot load");
			witness.#slotLoads.add(value as CoreValueId);
		}
		return witness;
	}

	record(value: CoreValueId, dependency: StaticValueExclusion): boolean {
		// A metadata edit can retract a witness while the cached analysis stays current.
		if (
			dependency !== UNSUPPORTED_DEFINITION &&
			dependency !== UNWRITTEN_SLOT &&
			!this.has(dependency)
		)
			return false;
		if (this.#dependencies[value] !== dependency) this.#revision++;
		this.#dependencies[value] = dependency;
		if (dependency === UNWRITTEN_SLOT) this.#slotLoads.add(value);
		return true;
	}

	invalidateProducer(fn: CoreFunctionStore, instruction: CoreInstructionId): void {
		const start = fn.kernel.instructionResultStart(instruction);
		const count = fn.kernel.instructionResultCount(instruction);
		for (let index = 0; index < count; index++)
			this.invalidateValue(fn, fn.kernel.resultAt(start + index));
	}

	invalidateSlotWrites(fn: CoreFunctionStore): void {
		for (const value of this.#slotLoads) this.invalidateValue(fn, value);
	}

	invalidateValue(fn: CoreFunctionStore, value: CoreValueId): void {
		if (this.#dependencies[value] === undefined) return;
		this.#revision++;
		this.#dependencies[value] = undefined;
		// A rejection follows at most one operand. The store's existing use chains
		// supply its reverse edges when an edit reopens that operand.
		const work = [value];
		const kernel = fn.kernel;
		while (work.length !== 0) {
			const input = work.pop()!;
			this.#slotLoads.delete(input);
			for (let use = kernel.valueFirstUse(input); use >= 0; use = kernel.useNext(use)) {
				const instruction = kernel.useInstruction(use);
				const start = kernel.instructionResultStart(instruction);
				const count = kernel.instructionResultCount(instruction);
				for (let index = 0; index < count; index++) {
					const output = kernel.resultAt(start + index);
					if (this.#dependencies[output] !== input) continue;
					this.#dependencies[output] = undefined;
					work.push(output);
				}
			}
		}
	}
}

export interface CoreStaticValueStatistics {
	queries: number;
	visits: number;
	cacheHits: number;
	cycleWidenings: number;
	budgetBailouts: number;
}

export interface CoreStaticProperty {
	readonly member: Extract<StaticMember, { kind: "constant" | "operand" }>;
	readonly operands: ReadonlyArray<CoreValueId>;
}

function immutableStaticValue(
	value: CoreValueId,
	description: StaticDescriptionId,
	brand: CoreStaticValue["brand"],
): CoreStaticValue {
	return {
		kind: "known",
		value,
		description,
		brand,
		prototype: { kind: "unknown" },
		state: "immutable-value",
		operands: [],
		environmentDependencies: [],
	};
}

function aliasedStaticValue(value: CoreValueId, input: CoreStaticValue): CoreStaticValue {
	return {
		...input,
		value,
		...(input.brand === "symbol"
			? { discriminator: input.discriminator ?? input.value }
			: {}),
	};
}

export interface CoreStaticCellQueries {
	readonly contains: (fn: CoreFunctionStore, load: CoreInstructionId) => boolean;
	// An opaque revision also distinguishes replacement indexes after a program reset.
	readonly revision: () => object;
	readonly query: (
		fn: CoreFunctionStore,
		load: CoreInstructionId,
		value: CoreValueId,
		consumer: CoreInstructionId,
		requestedKey?: string,
	) => CoreStaticValue | undefined;
}

export class CoreStaticValueAnalysis {
	readonly #program: CoreProgram;
	readonly #fn: CoreFunctionStore;
	readonly #versions: CoreFunctionVersions;
	readonly #dataVersion: number;
	readonly #cfg: () => CoreControlFlow;
	readonly #limit: number;
	readonly #context: CoreCompilationContext | undefined;
	readonly #memory: () => CoreMemoryVersions;
	readonly #observationWidth: number;
	#memorySources: CoreMemoryValueSources | undefined;
	readonly #describable = new Map<CoreValueId, boolean>();
	readonly #cells: CoreStaticCellQueries | undefined;
	readonly #exclusions: CoreStaticValueExclusions | undefined;
	#cellRevision: object | undefined;
	readonly #cache = new Map<CoreValueId, CoreStaticValueResult>();
	readonly #visiting = new Set<CoreValueId>();
	readonly #observations = new Map<number | string, CoreStaticValueResult>();
	// Descriptor metadata stays complete; demanded payloads never enter the full-value caches.
	readonly #propertyCache = new Map<string, Map<CoreValueId, CoreStaticValueResult>>();
	readonly #propertyObservations = new Map<
		string,
		Map<number | string, CoreStaticValueResult>
	>();
	#propertyProofs = new WeakMap<CoreStaticProperty, CoreInstructionId>();
	#proofs = new WeakSet<CoreStaticValue>();
	readonly statistics: CoreStaticValueStatistics = {
		queries: 0,
		visits: 0,
		cacheHits: 0,
		cycleWidenings: 0,
		budgetBailouts: 0,
	};

	constructor(
		program: CoreProgram,
		fn: CoreFunctionStore,
		cfg: () => CoreControlFlow,
		limit = 65536,
		context?: CoreCompilationContext,
		memory?: () => CoreMemoryVersions,
		cells?: CoreStaticCellQueries,
		exclusions?: CoreStaticValueExclusions,
	) {
		this.#program = program;
		this.#fn = fn;
		this.#versions = fn.versions;
		this.#dataVersion = program.programVersion("data");
		this.#observationWidth = fn.instructionCapacity;
		this.#cfg = cfg;
		this.#limit = limit;
		this.#context = context;
		this.#cells = cells;
		this.#exclusions = exclusions;
		let cachedMemory: CoreMemoryVersions | undefined;
		this.#memory =
			memory ?? (() => (cachedMemory ??= analyzeCoreMemoryVersions(program, fn.id)));
	}

	assertCurrent(): void {
		let current =
			this.#program.function(this.#fn.id) === this.#fn &&
			this.#program.programVersion("data") === this.#dataVersion;
		for (const domain of CORE_STATIC_VALUE_FUNCTION_DEPENDENCIES)
			current &&= this.#versions[domain] === this.#fn.version(domain);
		if (!current) throw new Error("Stale static-value facts");
	}

	#refreshCells(): void {
		if (this.#cellRevision === undefined) return;
		const revision = this.#cells!.revision();
		if (this.#cellRevision === revision) return;
		this.#observations.clear();
		this.#cache.clear();
		this.#propertyCache.clear();
		this.#propertyObservations.clear();
		this.#proofs = new WeakSet();
		this.#propertyProofs = new WeakMap();
		this.#cellRevision = revision;
	}

	#propertyCacheFor(key: string): Map<CoreValueId, CoreStaticValueResult> {
		let cache = this.#propertyCache.get(key);
		if (cache === undefined) {
			cache = new Map();
			this.#propertyCache.set(key, cache);
		}
		return cache;
	}

	#propertyObservationsFor(key: string): Map<number | string, CoreStaticValueResult> {
		let cache = this.#propertyObservations.get(key);
		if (cache === undefined) {
			cache = new Map();
			this.#propertyObservations.set(key, cache);
		}
		return cache;
	}

	#observationKey(value: CoreValueId, consumer: CoreInstructionId): number | string {
		const key = value * this.#observationWidth + consumer;
		// The captured stride stays fixed, including during an uncommitted editor transaction.
		return value >= 0 &&
			consumer >= 0 &&
			consumer < this.#observationWidth &&
			Number.isSafeInteger(key)
			? key
			: `${value}:${consumer}`;
	}

	query(value: CoreValueId): CoreStaticValueResult {
		return this.#query(value);
	}

	// This function's own limit, which the primary trace counts apart from the shared budgets.
	#workLimit(): CoreStaticValueResult {
		this.#program.primaryTrace?.localLimitHit();
		return { kind: "unknown", reason: "work-limit" };
	}

	#query(value: CoreValueId, requestedKey?: string): CoreStaticValueResult {
		this.assertCurrent();
		this.#refreshCells();
		this.statistics.queries++;
		if (!this.#fn.isValueLive(value))
			throw new Error("Static-value query references a dead SSA value");
		const full = this.#cache.get(value);
		const property =
			requestedKey === undefined
				? undefined
				: this.#propertyCache.get(requestedKey)?.get(value);
		const cached =
			property?.kind === "known"
				? property
				: full?.kind === "known" || requestedKey === undefined
					? full
					: property;
		if (cached !== undefined) {
			this.statistics.cacheHits++;
			return cached;
		}
		if (this.#visiting.has(value)) {
			this.statistics.cycleWidenings++;
			return { kind: "unknown", reason: "cycle-widening" };
		}
		if (this.statistics.visits >= this.#limit || this.#visiting.size >= 128) {
			this.statistics.budgetBailouts++;
			if (this.statistics.visits >= this.#limit) return this.#workLimit();
			return { kind: "unknown", reason: "work-limit" };
		}
		this.statistics.visits++;
		let result: CoreStaticValueResult;
		if (this.#exclusions?.has(value) && !this.#fn.hasActiveEditor)
			result = EXCLUDED_PRODUCER;
		else {
			this.#visiting.add(value);
			try {
				result = this.#describe(value, requestedKey);
				// Reusing a rejection requires a witness on this value. A join can
				// encounter a rejected incoming value without owning its proof.
				if (result === EXCLUDED_PRODUCER && !this.#exclusions?.has(value))
					result = UNSUPPORTED_PRODUCER;
			} finally {
				this.#visiting.delete(value);
			}
		}
		if (requestedKey === undefined) this.#cache.set(value, result);
		else this.#propertyCacheFor(requestedKey).set(value, result);
		if (result.kind === "known") this.#proofs.add(result);
		return result;
	}

	queryAt(
		value: CoreValueId,
		consumer: CoreInstructionId,
		demand?: { readonly property: string },
	): CoreStaticValueResult {
		return this.#queryAt(value, consumer, demand?.property);
	}

	#queryAt(
		value: CoreValueId,
		consumer: CoreInstructionId,
		requestedKey?: string,
	): CoreStaticValueResult {
		this.assertCurrent();
		if (this.#exclusions?.has(value) && !this.#fn.hasActiveEditor)
			return EXCLUDED_PRODUCER;
		this.#refreshCells();
		const key = this.#observationKey(value, consumer);
		const full = this.#observations.get(key);
		const property =
			requestedKey === undefined
				? full
				: this.#propertyObservations.get(requestedKey)?.get(key);
		const cached =
			property?.kind === "known" ? property : full?.kind === "known" ? full : property;
		if (cached !== undefined) return cached;
		// Recursive control flow widens before following backedges.
		(requestedKey === undefined
			? this.#observations
			: this.#propertyObservationsFor(requestedKey)
		).set(key, { kind: "unknown", reason: "cycle-widening" });
		const result = this.#observe(value, consumer, requestedKey);
		(requestedKey === undefined
			? this.#observations
			: this.#propertyObservationsFor(requestedKey)
		).set(key, result);
		if (result.kind === "known") this.#proofs.add(result);
		return result;
	}

	queryPropertyAt(
		value: CoreValueId,
		key: string | CoreValueId,
		consumer: CoreInstructionId,
	): CoreStaticProperty | undefined {
		const fact = this.#queryAt(
			value,
			consumer,
			typeof key === "string" ? key : undefined,
		);
		if (fact.kind === "unknown") return undefined;
		const intern = this.#program.staticDescriptions;
		const description = intern.description(fact.description);
		if (description.kind !== "array" && description.kind !== "object") return undefined;
		let member: StaticMember | undefined;
		if (description.kind === "array" && key === "length" && description.length !== null)
			member = {
				kind: "constant",
				description: intern.intern(staticNumberDescription(description.length)),
			};
		else {
			const property = this.ownProperty(fact, key, consumer);
			if (property !== undefined && property !== "absent") {
				if (property.descriptor.kind === "data") member = property.descriptor.value;
			} else if (property === "absent") {
				const inheritedKey = this.#primordialKey(key, consumer);
				if (
					fact.prototype.kind === "null" ||
					(inheritedKey !== undefined &&
						this.inherited(fact, inheritedKey)?.kind === "absent")
				)
					member = {
						kind: "constant",
						description: intern.intern({ kind: "undefined" }),
					};
			}
		}
		if (member?.kind !== "constant" && member?.kind !== "operand") return undefined;
		const operands: Array<CoreValueId> = [];
		if (member.kind === "operand") {
			operands.push(fact.operands[member.index]!);
			member = { kind: "operand", index: 0 };
		}
		const result = { member, operands };
		this.#propertyProofs.set(result, consumer);
		return result;
	}

	ownProperty(
		value: CoreStaticValue,
		key: string | CoreValueId,
		consumer: CoreInstructionId,
	): StaticPropertyDescription | "absent" | undefined {
		this.verify(value);
		const description = this.#program.staticDescriptions.description(value.description);
		if (description.kind !== "array" && description.kind !== "object") return undefined;
		if (typeof key === "string") {
			const property = description.properties.find((property) => property.key === key);
			if (property !== undefined) return property;
			if (description.kind === "array" && key === "length") return undefined;
			return mayHaveUnlistedOwnKey(description, key) ? undefined : "absent";
		}
		const symbol = this.#keyFact(key, consumer);
		if (symbol.kind !== "known" || symbol.brand !== "symbol") return undefined;
		let hasSymbolKeys = false;
		const property = description.properties.find((property) => {
			if (typeof property.key === "string") return false;
			hasSymbolKeys = true;
			let identity: StaticAllocationIdentity | undefined;
			if ("symbolOperand" in property.key) {
				const operand = value.operands[property.key.symbolOperand]!;
				if (operand === key) return true;
				const bound = this.#keyFact(operand, consumer);
				if (bound.kind !== "known" || bound.brand !== "symbol") return false;
				if (
					(bound.discriminator ?? bound.value) === (symbol.discriminator ?? symbol.value)
				)
					return true;
				identity = bound.identity;
			} else identity = value.allocationIdentities?.[property.key.symbolIdentitySlot];
			return sameStableSymbolIdentity(symbol.identity, identity);
		});
		if (property !== undefined) return property;
		// An unmatched Symbol can alias a listed Symbol key.
		return hasSymbolKeys || mayHaveUnlistedOwnKey(description, key)
			? undefined
			: "absent";
	}

	verifyProperty(value: CoreStaticProperty, consumer: CoreInstructionId): void {
		this.assertCurrent();
		this.#refreshCells();
		if (!this.#propertyProofs.has(value))
			throw new Error("Static-property proof is not owned by this analysis");
		if (this.#propertyProofs.get(value) !== consumer)
			throw new Error("Static-property proof belongs to a different observation");
		this.#verifyOperands(value.operands, consumer);
	}

	#arguments(instruction: CoreInstructionId): Array<CoreValueId> {
		const kernel = this.#fn.kernel,
			start = kernel.instructionOperandStart(instruction);
		return Array.from(
			{ length: kernel.instructionOperandCount(instruction) },
			(_, index) => kernel.operandAt(start + index),
		);
	}

	#observe(
		value: CoreValueId,
		consumer: CoreInstructionId,
		requestedKey?: string,
	): CoreStaticValueResult {
		const initial = this.#query(value, requestedKey);
		if (initial === EXCLUDED_PRODUCER && !this.#fn.hasActiveEditor) return initial;
		if (
			initial.kind === "unknown" &&
			this.#cells !== undefined &&
			this.#fn.kernel.valueDefinitionKind(value) === 1
		) {
			const definition = coreInstructionId(this.#fn.kernel.valueDefinitionOwner(value));
			if (
				["loadGlobal", "loadCaptured"].includes(
					this.#fn.instructionOpcodeName(definition),
				) &&
				this.#cells.contains(this.#fn, definition)
			) {
				this.#cellRevision = this.#cells.revision();
				return (
					this.#cells.query(this.#fn, definition, value, consumer, requestedKey) ??
					initial
				);
			}
		}
		// A pooled template is admitted only when every use preserves private immutable contents.
		if (
			initial.kind === "unknown" ||
			initial.state === "immutable-value" ||
			initial.state === "pooled-instance"
		)
			return initial;
		const intern = this.#program.staticDescriptions;
		const description = intern.description(initial.description);
		if (description.kind !== "array" && description.kind !== "object") return initial;
		let environmentDependencies = initial.environmentDependencies;
		const unknownContents = (): CoreStaticValue => ({
			...initial,
			environmentDependencies,
			description: intern.intern({
				...description,
				properties: [],
				ownKeysComplete: false,
				unknownOwnKeys: undefined,
				prototype: { kind: "unknown" },
				...(description.kind === "array" ? { length: null } : {}),
			}),
			prototype: { kind: "unknown" },
			operands: [],
			privateUntilObservation: false,
		});
		const discriminator = initial.discriminator ?? value;
		const isJoined = this.#fn.kernel.valueDefinitionKind(discriminator) === 0;
		if (initial.identity?.kind !== "fresh-per-evaluation" && !isJoined)
			return unknownContents();
		const root = isJoined
			? discriminator
			: initial.identity!.kind === "fresh-per-evaluation"
				? initial.identity!.value
				: value;
		const definition = coreInstructionId(this.#fn.kernel.valueDefinitionOwner(root));
		const startBlock = isJoined
			? coreBlockId(this.#fn.kernel.valueDefinitionOwner(root))
			: this.#fn.instructionBlock(definition);
		const endBlock = this.#fn.instructionBlock(consumer);
		const path: Array<CoreBlockId> = [endBlock];
		const cfg = this.#cfg();
		while (path[path.length - 1] !== startBlock) {
			if (++this.statistics.visits > this.#limit) return this.#workLimit();
			const predecessors = cfg.predecessors[path[path.length - 1]!] ?? [];
			const edge = predecessors[0];
			if (
				predecessors.length !== 1 ||
				edge === undefined ||
				cfg.edges.kind(edge) !== "ordinary" ||
				path.includes(cfg.edges.from(edge))
			)
				return unknownContents();
			path.push(cfg.edges.from(edge));
		}
		path.reverse();
		this.statistics.visits += description.properties.length;
		if (this.statistics.visits > this.#limit) return this.#workLimit();
		const propertyMap = new Map(
			description.properties.map((property) => [
				staticPropertyKey(property.key),
				property,
			]),
		);
		let prototype = description.prototype;
		let length = description.kind === "array" ? description.length : null;
		let complete = description.ownKeysComplete !== false;
		let unknownOwnKeys = description.unknownOwnKeys;
		let escaped = isJoined,
			started = isJoined;
		const bindings = [...initial.operands];
		const aliases = new Set<CoreValueId>([root]);
		const bindingIndices = new Map(bindings.map((input, index) => [input, index]));
		const symbolKeys: Array<{
			identity: StaticAllocationIdentity | undefined;
			value: CoreValueId;
			index: number;
		}> = [];
		const bind = (input: CoreValueId, deferred = false): StaticMember => {
			const fact = deferred ? undefined : this.query(input);
			if (
				fact?.kind === "known" &&
				fact.state === "immutable-value" &&
				["undefined", "null", "boolean", "number", "string", "bigint"].includes(
					intern.description(fact.description).kind,
				)
			)
				return { kind: "constant", description: fact.description };
			let index = bindingIndices.get(input);
			if (index === undefined) {
				index = bindings.length;
				bindings.push(input);
				bindingIndices.set(input, index);
			}
			return { kind: "operand", index };
		};
		const payload = (
			key: StaticPropertyDescription["key"],
			input: CoreValueId,
		): StaticMember => {
			// A data property can expose the receiver through a load outside the SSA alias set.
			escaped ||= aliases.has(input);
			return requestedKey !== undefined && requestedKey !== key
				? { kind: "unknown" }
				: bind(input, requestedKey !== undefined);
		};
		const propertyKey = (
			input: CoreValueId,
			consumer: CoreInstructionId,
		): StaticPropertyDescription["key"] | undefined => {
			const key = this.propertyKey(input, consumer);
			if (key === undefined || typeof key === "string") return key;
			const fact = this.#keyFact(key, consumer);
			if (fact.kind !== "known") return undefined;
			const identity = fact.identity;
			const identities = initial.allocationIdentities;
			if (identities !== undefined && identities.length > 0) {
				if (identity?.kind === "intrinsic") {
					const slot = identities.findIndex((key) =>
						sameStableSymbolIdentity(identity, key),
					);
					if (slot >= 0) return { symbolIdentitySlot: slot };
				} else if (
					(identity === undefined || identity.kind === "private-cell") &&
					identities.some((key) => key.kind === "intrinsic")
				) {
					return undefined;
				}
			}
			const canonical = fact.discriminator ?? fact.value;
			this.statistics.visits += symbolKeys.length;
			if (this.statistics.visits > this.#limit) {
				this.#workLimit();
				return undefined;
			}
			const prior = symbolKeys.find(
				(entry) =>
					entry.value === canonical || sameStableSymbolIdentity(entry.identity, identity),
			);
			if (prior !== undefined) return { symbolOperand: prior.index };
			const member = bind(input);
			if (member.kind !== "operand") return undefined;
			symbolKeys.push({ identity, value: canonical, index: member.index });
			return { symbolOperand: member.index };
		};
		const invalidate = () => {
			propertyMap.clear();
			complete = false;
			unknownOwnKeys = undefined;
			length = null;
			prototype = { kind: "unknown" };
		};
		for (const block of path)
			for (const instruction of this.#fn.instructionIds(block)) {
				if (!isJoined && instruction === definition) {
					started = true;
					continue;
				}
				if (!started) continue;
				if (instruction === consumer) {
					const selected =
						requestedKey === undefined
							? undefined
							: propertyMap.get(staticPropertyKey(requestedKey));
					if (
						selected?.descriptor.kind === "data" &&
						selected.descriptor.value.kind === "operand"
					) {
						const member = bind(bindings[selected.descriptor.value.index]!);
						propertyMap.set(staticPropertyKey(requestedKey!), {
							...selected,
							descriptor: { ...selected.descriptor, value: member },
						});
					}
					// Integer indices precede strings; stable sorting retains insertion order for strings
					// and symbols.
					const index = (key: StaticPropertyDescription["key"]) =>
						typeof key === "string" &&
						String(Number(key)) === key &&
						Number.isInteger(Number(key)) &&
						Number(key) >= 0 &&
						Number(key) < 4294967295
							? Number(key)
							: Infinity;
					this.statistics.visits += propertyMap.size;
					if (this.statistics.visits > this.#limit) return this.#workLimit();
					const properties = [...propertyMap.values()];
					properties.sort(
						(a, b) =>
							index(a.key) - index(b.key) ||
							(typeof a.key === "string" ? 0 : 1) - (typeof b.key === "string" ? 0 : 1),
					);
					return {
						...initial,
						prototype,
						environmentDependencies,
						operands: bindings,
						privateUntilObservation: !escaped,
						description: intern.intern({
							...description,
							prototype,
							properties,
							ownKeysComplete: complete,
							unknownOwnKeys,
							...(description.kind === "array" ? { length } : {}),
						}),
					};
				}
				if (++this.statistics.visits > this.#limit) return this.#workLimit();
				if (this.#fn.instructionCode(instruction) < 0) continue;
				const opcode = this.#fn.instructionOpcodeName(instruction),
					args = this.#arguments(instruction);
				const attributes = this.#fn.instructionAttributes(instruction);
				const touches = args.some((input) => aliases.has(input));
				if (opcode === "move" && aliases.has(args[0]!)) {
					const result = this.#fn.kernel.instructionResultStart(instruction);
					aliases.add(this.#fn.kernel.resultAt(result));
					continue;
				}
				if (
					initial.identity !== undefined &&
					["loadLocal", "loadGlobal", "loadCaptured"].includes(opcode)
				) {
					const output = this.#fn.kernel.resultAt(
						this.#fn.kernel.instructionResultStart(instruction),
					);
					const fact = this.#query(output, requestedKey);
					if (
						fact.kind === "known" &&
						fact.identity !== undefined &&
						sameStaticIdentity(fact.identity, initial.identity)
					)
						aliases.add(output);
				}
				if (opcode === "storeLocal" && touches) continue;
				const receiver = aliases.has(args[0]!);
				if (receiver && opcode === "setPrototype") {
					const fact = this.query(args[1]!);
					if (fact.kind === "known" && fact.brand === "null")
						prototype = { kind: "null" };
					else if (fact.kind === "known" && fact.canonical !== undefined)
						prototype = { kind: "intrinsic", id: fact.canonical };
					else {
						const member = bind(args[1]!);
						prototype =
							member.kind === "operand"
								? { kind: "operand", index: member.index }
								: { kind: "unknown" };
					}
					continue;
				}
				if (
					receiver &&
					[
						"defineProperty",
						"defineAccessor",
						"storeProperty",
						"storePropertyStatic",
						"deleteProperty",
						"loadProperty",
						"loadPropertyStatic",
					].includes(opcode)
				) {
					const key = opcode.endsWith("Static")
						? this.string(attributes.stringIndex as number)
						: propertyKey(args[1]!, instruction);
					if (key === undefined) {
						invalidate();
						continue;
					}
					const keyId = staticPropertyKey(key);
					const previous = propertyMap.get(keyId);
					if (opcode.startsWith("load")) {
						if (
							previous?.descriptor.kind !== "data" &&
							!(key === "length" && description.kind === "array")
						)
							invalidate();
						continue;
					}
					if (opcode === "deleteProperty") {
						if (previous?.configurable !== false) propertyMap.delete(keyId);
						continue;
					}
					const input = args[opcode === "storePropertyStatic" ? 1 : 2]!;
					if (key === "length" && description.kind === "array") {
						if (
							length === null ||
							attributes.writable === false ||
							opcode === "defineAccessor"
						) {
							invalidate();
							continue;
						}
						const constant = this.constant(input);
						if (
							constant?.kind !== "number" ||
							!Number.isInteger(constant.value) ||
							constant.value < 0 ||
							constant.value > 4294967295
						) {
							invalidate();
							continue;
						}
						length = constant.value;
						this.statistics.visits += propertyMap.size;
						if (this.statistics.visits > this.#limit) return this.#workLimit();
						for (const [id, property] of propertyMap) {
							if (
								typeof property.key === "string" &&
								/^(0|[1-9][0-9]*)$/.test(property.key) &&
								Number(property.key) < 4294967295 &&
								Number(property.key) >= length
							) {
								if (!property.configurable) {
									invalidate();
									break;
								}
								propertyMap.delete(id);
							}
						}
						continue;
					}
					if (opcode.startsWith("store") && previous?.descriptor.kind !== "data") {
						invalidate();
						continue;
					}
					if (
						opcode.startsWith("store") &&
						previous?.descriptor.kind === "data" &&
						!previous.descriptor.writable
					)
						continue;
					const property: StaticPropertyDescription =
						opcode === "defineAccessor"
							? {
									key,
									enumerable: attributes.enumerable === true,
									configurable: true,
									descriptor: {
										kind: "accessor",
										get:
											attributes.kind === "get"
												? requestedKey === undefined
													? bind(input)
													: { kind: "unknown" }
												: previous?.descriptor.kind === "accessor"
													? previous.descriptor.get
													: {
															kind: "constant",
															description: intern.intern({ kind: "undefined" }),
														},
										set:
											attributes.kind === "set"
												? requestedKey === undefined
													? bind(input)
													: { kind: "unknown" }
												: previous?.descriptor.kind === "accessor"
													? previous.descriptor.set
													: {
															kind: "constant",
															description: intern.intern({ kind: "undefined" }),
														},
									},
								}
							: {
									key,
									enumerable: opcode.startsWith("store")
										? previous!.enumerable
										: attributes.enumerable === true,
									configurable: opcode.startsWith("store")
										? previous!.configurable
										: attributes.configurable !== false,
									descriptor: {
										kind: "data",
										writable:
											opcode.startsWith("store") && previous?.descriptor.kind === "data"
												? previous.descriptor.writable
												: attributes.writable !== false,
										value: payload(key, input),
									},
								};
					propertyMap.set(keyId, property);
					if (
						description.kind === "array" &&
						length !== null &&
						typeof key === "string" &&
						/^(0|[1-9][0-9]*)$/.test(key) &&
						Number(key) < 4294967295
					)
						length = Math.max(length, Number(key) + 1);
					continue;
				}
				if (
					receiver &&
					opcode === "callKnown" &&
					!attributes.construct &&
					attributes.argumentMode === undefined &&
					description.kind === "array" &&
					length !== null &&
					length <= 4096 &&
					!escaped &&
					complete &&
					this.#context?.facts.world.primordialPolicy === "locked" &&
					!this.#context.facts.world.realms
				) {
					const operation = attributes.operation;
					const inheritedAbsent = (key: string) =>
						this.inherited({ ...initial, prototype }, key)?.kind === "absent";
					if (
						operation === "Array.prototype.push" &&
						length + args.length - 1 <= 4096 &&
						args.slice(1).every((_, index) => {
							const key = String(length! + index);
							return !propertyMap.has(staticPropertyKey(key)) && inheritedAbsent(key);
						})
					) {
						for (const input of args.slice(1)) {
							const key = String(length++);
							propertyMap.set(staticPropertyKey(key), {
								key,
								enumerable: true,
								configurable: true,
								descriptor: {
									kind: "data",
									writable: true,
									value: payload(key, input),
								},
							});
						}
						continue;
					}
					if (operation === "Array.prototype.pop") {
						const key = String(length - 1),
							property = propertyMap.get(staticPropertyKey(key));
						if (
							length === 0 ||
							(property?.descriptor.kind === "data" && property.configurable) ||
							(property === undefined && inheritedAbsent(key))
						) {
							propertyMap.delete(staticPropertyKey(key));
							length = Math.max(length - 1, 0);
							continue;
						}
					}
				}
				if (
					opcode === "defineProperty" &&
					!receiver &&
					(escaped || touches) &&
					initial.identity?.kind === "fresh-per-evaluation"
				) {
					const target = this.#query(args[0]!, requestedKey),
						key = this.query(args[1]!);
					const keyDescription =
						key.kind === "known" ? intern.description(key.description) : undefined;
					if (
						target.kind === "known" &&
						target.identity?.kind === "fresh-per-evaluation" &&
						target.identity.function === this.#fn.id &&
						initial.identity.function === this.#fn.id &&
						!sameStaticIdentity(target.identity, initial.identity) &&
						this.#fn.kernel.valueDefinitionKind(target.identity.value) === 1 &&
						[
							"createArray",
							"createObject",
							"createObjectShaped",
							"createObjectWithStaticKeys",
						].includes(
							this.#fn.instructionOpcodeName(
								coreInstructionId(
									this.#fn.kernel.valueDefinitionOwner(target.identity.value),
								),
							),
						) &&
						key.kind === "known" &&
						!["object", "array", "function"].includes(key.brand) &&
						(target.brand !== "array" ||
							key.brand !== "string" ||
							(keyDescription?.kind === "string" &&
								(keyDescription.codeUnits.length !== 6 ||
									keyDescription.codeUnits.some(
										(unit, index) => unit !== "length".charCodeAt(index),
									))))
					) {
						// Array length is excluded because its definition coerces the value.
						escaped ||= touches;
						continue;
					}
				}
				if (
					escaped &&
					!receiver &&
					this.#context !== undefined &&
					this.#context.facts.world.primordialPolicy === "locked" &&
					!this.#context.facts.world.realms &&
					(opcode === "loadProperty" || opcode === "loadPropertyStatic")
				) {
					const base = this.query(args[0]!);
					const key =
						opcode === "loadPropertyStatic"
							? this.string(attributes.stringIndex as number)
							: this.propertyKey(args[1]!, instruction);
					const primordialKey =
						key === undefined ? undefined : this.#primordialKey(key, instruction);
					if (
						base.kind === "known" &&
						base.canonical !== undefined &&
						["object", "array", "function"].includes(base.brand) &&
						primordialKey !== undefined
					) {
						const proof = provePrimordialAccess(
							this.#context.facts.world,
							{ kind: "intrinsic", id: base.canonical, realm: "current" },
							primordialKey,
						);
						// A data/absence proof excludes callbacks independently of the read's result.
						if (
							proof?.kind === "absent" ||
							(proof?.resolution !== undefined &&
								(proof.resolution.descriptor[1] & 8) === 0)
						) {
							environmentDependencies = [
								...new Set([...environmentDependencies, ...proof.dependencies]),
							];
							continue;
						}
					}
				}
				const descriptor = this.#fn.registry.byId(
					this.#fn.instructionOpcode(instruction),
				);
				const effects =
					this.#fn.instructionEffectRefinement(instruction)?.effects ??
					descriptor.effects;
				if (touches && !descriptor.observesOperands) escaped = true;
				if (
					(escaped || touches) &&
					(effects.callsUserCode ||
						effects.maySuspend ||
						effects.writes.includes("object-property") ||
						effects.writes.includes("array-element"))
				)
					invalidate();
			}
		return unknownContents();
	}

	verify(value: CoreStaticValue, consumer?: CoreInstructionId): void {
		this.assertCurrent();
		this.#refreshCells();
		if (!this.#proofs.has(value))
			throw new Error("Static-value proof is not owned by this analysis");
		const summary = this.#program.staticDescriptions.summary(value.description);
		for (const index of summary.identitySlots)
			if (value.allocationIdentities?.[index] === undefined)
				throw new Error("Static recipe has unbound allocation identities");
		for (const index of summary.operandSlots)
			if (value.operands[index] === undefined)
				throw new Error("Static recipe has an unbound SSA operand");
		this.#verifyOperands(
			[...value.operands, ...(value.construction?.arguments ?? [])],
			consumer,
		);
		if (
			(value.brand === "object" || value.brand === "array") &&
			value.state === "initial-allocation" &&
			(value.identity?.kind !== "fresh-per-evaluation" ||
				value.identity.function !== this.#fn.id ||
				!this.#fn.isValueLive(value.identity.value))
		)
			throw new Error("Static recipe lost its per-evaluation identity");
	}

	#verifyOperands(
		operands: ReadonlyArray<CoreValueId>,
		consumer?: CoreInstructionId,
	): void {
		for (const operand of operands) {
			if (!this.#fn.isValueLive(operand))
				throw new Error("Static recipe hides a dead SSA operand");
			if (consumer === undefined) continue;
			const owner = this.#fn.kernel.valueDefinitionOwner(operand);
			const definition =
				this.#fn.kernel.valueDefinitionKind(operand) === 1
					? coreInstructionId(owner)
					: undefined;
			const block =
				definition === undefined
					? coreBlockId(owner)
					: this.#fn.instructionBlock(definition);
			const useBlock = this.#fn.instructionBlock(consumer);
			if (block !== useBlock) {
				if (!this.#cfg().dominates(block, useBlock))
					throw new Error("Static recipe operand does not dominate its consumer");
			} else if (definition !== undefined) {
				let found = false;
				for (const instruction of this.#fn.instructionIds(block)) {
					if (instruction === consumer) break;
					if (instruction === definition) {
						found = true;
						break;
					}
				}
				if (!found) throw new Error("Static recipe operand follows its consumer");
			}
		}
	}

	#join(value: CoreValueId, facts: Array<CoreStaticValue>): CoreStaticValueResult {
		const first = facts[0];
		if (first === undefined || facts.some((fact) => fact.brand !== first.brand))
			return { kind: "unknown", reason: "conflicting-join" };
		const environmentDependencies = facts.every((fact) =>
			sameStaticList(
				fact.environmentDependencies,
				first.environmentDependencies,
				(a, b) => a === b,
			),
		)
			? first.environmentDependencies
			: [...new Set(facts.flatMap((fact) => fact.environmentDependencies))];
		const exactBrand = facts.every((fact) => fact.exactBrand === first.exactBrand)
			? first.exactBrand
			: undefined;
		const construction = facts.every(
			({ construction: other }) =>
				other === first.construction ||
				(other !== undefined &&
					first.construction !== undefined &&
					other.kind === first.construction.kind &&
					other.callee === first.construction.callee &&
					other.instruction === first.construction.instruction &&
					sameStaticList(
						other.arguments,
						first.construction.arguments,
						(a, b) => a === b,
					)),
		)
			? first.construction
			: undefined;
		const identity = facts.every((fact) =>
			sameStaticIdentity(fact.identity, first.identity),
		)
			? first.identity
			: undefined;
		if (
			facts.every(
				(fact) =>
					fact.description === first.description &&
					sameStaticList(fact.operands, first.operands, (a, b) => a === b) &&
					sameStaticList(
						fact.allocationIdentities,
						first.allocationIdentities,
						sameStaticIdentity,
					),
			)
		)
			return {
				...first,
				value,
				discriminator: value,
				environmentDependencies,
				identity,
				construction,
				exactBrand,
				state: first.state === "immutable-value" ? first.state : "joined-allocation",
			};
		if (
			["undefined", "null", "boolean", "number", "string", "bigint", "symbol"].includes(
				first.brand,
			)
		)
			return {
				kind: "known",
				value,
				discriminator: value,
				brand: first.brand,
				identity,
				prototype: { kind: "unknown" },
				state: "immutable-value",
				operands: [],
				environmentDependencies,
				description: this.#program.staticDescriptions.intern({
					kind: "engine-payload",
					format: "dynamic-result",
					targetContract: `primitive-join:${first.brand}`,
					contentsComplete: false,
					words: [],
				}),
			};
		const descriptions = facts.map((fact) =>
			this.#program.staticDescriptions.description(fact.description),
		);
		this.statistics.visits += descriptions.reduce(
			(sum, description) =>
				sum +
				(description.kind === "array" || description.kind === "object"
					? description.properties.length
					: 1),
			0,
		);
		if (this.statistics.visits > this.#limit) return this.#workLimit();
		const propertyMaps = descriptions.map(
			(description) =>
				new Map(
					description.kind === "array" || description.kind === "object"
						? description.properties.map((property) => [property.key, property])
						: [],
				),
		);
		const description = descriptions[0]!;
		if (description.kind !== "array" && description.kind !== "object")
			return { kind: "unknown", reason: "conflicting-join" };
		if (descriptions.some((other) => other.kind !== description.kind))
			return { kind: "unknown", reason: "conflicting-join" };
		const bindings: Array<CoreValueId> = [];
		const member = (values: Array<StaticMember>): StaticMember => {
			const initial = values[0]!;
			if (
				initial.kind === "constant" &&
				values.every(
					(other) =>
						other.kind === "constant" && other.description === initial.description,
				)
			)
				return initial;
			if (initial.kind === "operand") {
				const input = first.operands[initial.index]!;
				if (
					values.every(
						(other, index) =>
							other.kind === "operand" && facts[index]!.operands[other.index] === input,
					)
				) {
					let index = bindings.indexOf(input);
					if (index < 0) {
						index = bindings.length;
						bindings.push(input);
					}
					return { kind: "operand", index };
				}
			}
			return { kind: "unknown" };
		};
		const properties: Array<StaticPropertyDescription> = [];
		for (const property of description.properties) {
			if (typeof property.key !== "string") continue;
			const others = propertyMaps.map((properties) => properties.get(property.key));
			if (
				!others.every(
					(other): other is StaticPropertyDescription =>
						other !== undefined &&
						other.enumerable === property.enumerable &&
						other.configurable === property.configurable &&
						other.descriptor.kind === property.descriptor.kind,
				)
			)
				continue;
			const descriptor = property.descriptor;
			if (
				descriptor.kind === "data" &&
				others.every(
					(other) =>
						other.descriptor.kind === "data" &&
						other.descriptor.writable === descriptor.writable,
				)
			)
				properties.push({
					...property,
					descriptor: {
						...descriptor,
						value: member(
							others.map((other) =>
								other.descriptor.kind === "data"
									? other.descriptor.value
									: { kind: "unknown" },
							),
						),
					},
				});
		}
		const prototype =
			facts.every(
				({ prototype }) =>
					prototype.kind === first.prototype.kind &&
					(prototype.kind !== "intrinsic" ||
						(first.prototype.kind === "intrinsic" &&
							prototype.id === first.prototype.id)),
			) && first.prototype.kind !== "operand"
				? first.prototype
				: ({ kind: "unknown" } as const);
		const ownKeysComplete = descriptions.every(
			(other) =>
				(other.kind === "array" || other.kind === "object") &&
				other.ownKeysComplete !== false &&
				other.properties.length === properties.length,
		);
		let unknownOwnKeys: StaticUnknownOwnKeys | undefined;
		if (
			!ownKeysComplete &&
			descriptions.every(
				(other): other is Extract<StaticDescription, { kind: "array" | "object" }> =>
					(other.kind === "array" || other.kind === "object") &&
					(other.ownKeysComplete !== false || other.unknownOwnKeys !== undefined),
			)
		) {
			const visits = descriptions.reduce(
				(sum, other) =>
					sum + other.properties.length + (other.unknownOwnKeys?.named.length ?? 0),
				0,
			);
			if (this.statistics.visits + visits <= this.#limit) {
				this.statistics.visits += visits;
				const retained = new Set(properties.map((property) => property.key));
				const named = new Set<string>();
				let numeric = false;
				let symbols = false;
				for (const other of descriptions) {
					if (other.ownKeysComplete === false) {
						numeric ||= other.unknownOwnKeys!.numeric;
						symbols ||= other.unknownOwnKeys!.symbols;
						for (const key of other.unknownOwnKeys!.named)
							if (!retained.has(key)) named.add(key);
					}
					for (const property of other.properties) {
						if (typeof property.key !== "string") symbols = true;
						else if (!retained.has(property.key)) named.add(property.key);
					}
				}
				unknownOwnKeys = { numeric, named: [...named].sort(), symbols };
			} else this.statistics.budgetBailouts++;
		}
		return {
			...first,
			value,
			discriminator: value,
			environmentDependencies,
			identity,
			construction,
			exactBrand,
			prototype,
			state: "joined-allocation",
			operands: bindings,
			description: this.#program.staticDescriptions.intern({
				...description,
				prototype,
				properties,
				unknownOwnKeys,
				ownKeysComplete,
				...(description.kind === "array"
					? {
							length: descriptions.every(
								(other) => other.kind === "array" && other.length === description.length,
							)
								? description.length
								: null,
						}
					: {}),
			}),
		};
	}

	/**
	 * A syntactic over-approximation of `#describe`: false only when no producer
	 * path can yield a known value. A cycle assumes true, so a false result is exact.
	 */
	#mayDescribe(value: CoreValueId, visiting = new Set<CoreValueId>()): boolean {
		const cached = this.#describable.get(value);
		if (cached !== undefined) return cached;
		if (visiting.has(value)) return true;
		visiting.add(value);
		const result = this.#producerMayDescribe(value, visiting);
		visiting.delete(value);
		this.#describable.set(value, result);
		return result;
	}

	#producerMayDescribe(value: CoreValueId, visiting: Set<CoreValueId>): boolean {
		const fn = this.#fn;
		if (fn.kernel.valueDefinitionKind(value) === 0) {
			const block = coreBlockId(fn.kernel.valueDefinitionOwner(value));
			if (block === fn.entry) return false;
			const index = fn.kernel.valueDefinitionIndex(value);
			const cfg = this.#cfg();
			return (cfg.predecessors[block] ?? []).every((edge) => {
				const input = cfg.edges.argument(edge, index);
				return (
					cfg.edges.kind(edge) !== "exceptional" &&
					input !== undefined &&
					this.#mayDescribe(input, visiting)
				);
			});
		}
		const instruction = coreInstructionId(fn.kernel.valueDefinitionOwner(value));
		const header = fn.instructionHeader(instruction);
		if (typeof header === "string") return false;
		const opcode = header.opcode;
		const attributes = fn.kernel.instructionAttributes(instruction);
		const operand = (index: number) =>
			fn.kernel.operandAt(fn.kernel.instructionOperandStart(instruction) + index);
		switch (opcode) {
			case "callKnown":
				return attributes.argumentMode === undefined;
			case "toPropertyKey":
				return this.#mayDescribe(operand(1), visiting);
			// Calls need a described callee and primordial property reads a described base.
			case "call":
			case "construct":
			case "loadPropertyStatic":
			case "loadProperty":
			case "move":
				return this.#mayDescribe(operand(0), visiting);
			case "createFunction":
			case "createUndefined":
			case "createNull":
			case "createBoolean":
			case "createI32":
			case "createF64":
			case "createNumber":
			case "createString":
			case "createBigint":
			case "preparedStringCompare":
			case "preciseNumberSum":
			case "stringConcatLength":
			case "concatStrings":
			case "loadLocal":
			case "loadGlobal":
			case "loadCaptured":
			case "binary":
			case "unary":
			case "loadIntrinsic":
			case "loadGlobalProperty":
			case "loadPrimordial":
			case "createObject":
			case "createObjectShaped":
			case "createObjectWithStaticKeys":
			case "createArray":
			case "instantiateLiteralTemplate":
				return true;
			default:
				return false;
		}
	}

	#describe(value: CoreValueId, requestedKey?: string): CoreStaticValueResult {
		const fn = this.#fn;
		const program = this.#program;
		if (fn.kernel.valueDefinitionKind(value) === 0) {
			const block = coreBlockId(fn.kernel.valueDefinitionOwner(value));
			if (block === fn.entry) return this.#exclude(value, UNSUPPORTED_DEFINITION);
			const index = fn.kernel.valueDefinitionIndex(value);
			const cfg = this.#cfg();
			const incoming = cfg.predecessors[block] ?? [];
			const facts: Array<CoreStaticValue> = [];
			for (const edge of incoming) {
				const input = cfg.edges.argument(
					edge,
					cfg.edges.kind(edge) === "exceptional" ? index - 1 : index,
				);
				if (input === undefined || cfg.edges.kind(edge) === "exceptional")
					return { kind: "unknown", reason: "conflicting-join" };
				const fact = this.#queryAt(
					input,
					fn.blockTerminator(cfg.edges.from(edge)),
					requestedKey,
				);
				if (fact.kind === "unknown") return fact;
				facts.push(fact);
			}
			return this.#join(value, facts);
		}
		const instruction = coreInstructionId(fn.kernel.valueDefinitionOwner(value));
		if (fn.instructionCode(instruction) < 0)
			return this.#exclude(value, UNSUPPORTED_DEFINITION);
		const originalOpcode = fn.instructionOpcodeName(instruction);
		const attributes = fn.instructionAttributes(instruction);
		if (originalOpcode === "callKnown" && attributes.argumentMode !== undefined)
			return this.#exclude(value, UNSUPPORTED_DEFINITION);
		const knownOperation =
			originalOpcode === "callKnown" ? (attributes.operation as string) : undefined;
		const opcode =
			originalOpcode === "callKnown"
				? attributes.construct
					? "construct"
					: "call"
				: originalOpcode;

		const intern = program.staticDescriptions;
		if (opcode === "createFunction") {
			const functionIndex = attributes.functionIndex;
			if (typeof functionIndex !== "number")
				return { kind: "unknown", reason: "unsupported-producer" };
			return {
				...immutableStaticValue(
					value,
					intern.intern({
						kind: "function",
						codeIdentity: String(functionIndex),
						captures: [],
						capturesComplete: false,
					}),
					"function",
				),
				state: "initial-allocation",
				identity: { kind: "fresh-per-evaluation", function: fn.id, value },
			};
		}
		switch (opcode) {
			case "createUndefined":
				return immutableStaticValue(
					value,
					intern.intern({ kind: "undefined" }),
					"undefined",
				);
			case "createNull":
				return immutableStaticValue(value, intern.intern({ kind: "null" }), "null");
			case "createBoolean":
				return immutableStaticValue(
					value,
					intern.intern({ kind: "boolean", value: attributes.value === true }),
					"boolean",
				);
			case "createI32":
			case "createF64":
			case "createNumber":
				return immutableStaticValue(
					value,
					intern.intern(staticNumberDescription(attributes.value as number)),
					"number",
				);
			case "createString":
				return immutableStaticValue(
					value,
					intern.intern({
						kind: "string",
						codeUnits: program.stringConstants[attributes.stringIndex as number]!,
					}),
					"string",
				);
			case "createBigint":
				return immutableStaticValue(
					value,
					intern.intern({
						kind: "bigint",
						decimal: String(program.bigintConstants[attributes.bigintIndex as number]!),
					}),
					"bigint",
				);
		}
		if (
			opcode === "preparedStringCompare" ||
			opcode === "preciseNumberSum" ||
			opcode === "stringConcatLength" ||
			opcode === "concatStrings"
		)
			return immutableStaticValue(
				value,
				intern.intern({
					kind: "engine-payload",
					format: "dynamic-result",
					targetContract:
						opcode === "preciseNumberSum"
							? "Math.sumPrecise"
							: opcode === "preparedStringCompare"
								? "String.prototype.localeCompare"
								: opcode,
					contentsComplete: false,
					words: [],
				}),
				opcode === "concatStrings" ? "string" : "number",
			);
		if (
			opcode === "loadIntrinsic" &&
			(attributes.intrinsic === "NaN" || attributes.intrinsic === "Infinity")
		)
			return immutableStaticValue(
				value,
				intern.intern(
					staticNumberDescription(attributes.intrinsic === "NaN" ? NaN : Infinity),
				),
				"number",
			);
		if (opcode === "move" || opcode === "toPropertyKey") {
			const operand = fn.kernel.operandAt(
				fn.kernel.instructionOperandStart(instruction) + (opcode === "move" ? 0 : 1),
			);
			const input =
				opcode === "toPropertyKey"
					? this.#keyFact(operand, instruction)
					: this.#query(operand, requestedKey);
			if (input === EXCLUDED_PRODUCER) return this.#exclude(value, operand);
			// The base can still throw; a normal String/Symbol key preserves its identity.
			if (
				opcode === "toPropertyKey" &&
				input.kind === "known" &&
				input.brand !== "string" &&
				input.brand !== "symbol"
			)
				return { kind: "unknown", reason: "unsupported-producer" };
			return input.kind === "known" ? aliasedStaticValue(value, input) : input;
		}
		if (["loadLocal", "loadGlobal", "loadCaptured"].includes(opcode)) {
			const location: CoreExactMemoryLocation =
				opcode === "loadLocal"
					? { kind: "local-slot", slot: attributes.index as number }
					: opcode === "loadGlobal"
						? { kind: "global-slot", slot: attributes.index as number }
						: {
								kind: "captured-slot",
								owner: attributes.functionIndex as number,
								index: attributes.index as number,
							};
			const sources = (this.#memorySources ??= CoreMemoryValueSources.forFunction(fn));
			const writes = sources.slotWrites(location);
			if (writes.length === 0) {
				if (
					this.#exclusions !== undefined &&
					(opcode === "loadLocal" || !this.#cells?.contains(fn, instruction))
				)
					return this.#exclude(value, UNWRITTEN_SLOT);
				return UNSUPPORTED_PRODUCER;
			}
			// Memory versions cost more than most proofs they feed; compute them only for a describable write.
			const maySupply = writes.some((written) => this.#mayDescribe(written));
			const input = maySupply
				? this.#memory().valueForRead(instruction, location)
				: undefined;
			if (input !== undefined && input !== value) {
				const fact = this.#query(input, requestedKey);
				if (fact.kind === "known") return aliasedStaticValue(value, fact);
			}
			// Without a local initializer, a cell proof needs a later consumer's TDZ check.
			if (
				maySupply &&
				this.#cells !== undefined &&
				opcode !== "loadLocal" &&
				this.#cells.contains(this.#fn, instruction)
			) {
				this.#cellRevision = this.#cells.revision();
				const fact = this.#cells.query(
					this.#fn,
					instruction,
					value,
					instruction,
					requestedKey,
				);
				if (fact !== undefined) return fact;
			}
			return { kind: "unknown", reason: "unsupported-producer" };
		}

		switch (opcode) {
			case "binary":
			case "unary":
			case "loadIntrinsic":
			case "loadGlobalProperty":
			case "loadPrimordial":
			case "loadPropertyStatic":
			case "loadProperty":
			case "call":
			case "construct":
			case "createObject":
			case "createObjectShaped":
			case "createObjectWithStaticKeys":
			case "createArray":
			case "instantiateLiteralTemplate":
				break;
			default:
				return this.#exclude(value, UNSUPPORTED_DEFINITION);
		}

		const operandStart = fn.kernel.instructionOperandStart(instruction);
		const operands = Array.from(
			{ length: fn.kernel.instructionOperandCount(instruction) },
			(_, index) => fn.kernel.operandAt(operandStart + index),
		);
		if (knownOperation !== undefined && opcode === "call") operands.unshift(operands[0]!);
		if (
			opcode === "binary" ||
			(opcode === "unary" &&
				!["typeof", "tostring", "void"].includes(attributes.operator as string))
		) {
			const first = operands[0] === undefined ? undefined : this.constant(operands[0]);
			if (first?.kind === "number" || first?.kind === "bigint") {
				const kind = first.kind;
				const inputs: Array<ConstantValue> = [first];
				for (let index = 1; index < operands.length; index++) {
					const input = this.constant(operands[index]!);
					if (input === undefined) break;
					inputs.push(input);
				}
				if (inputs.length === operands.length) {
					const evaluated = evaluateConstantOperation(
						`${kind}.${opcode}:${attributes.operator as string}`,
						inputs,
					);
					if (evaluated.kind === "value") {
						const constant = evaluated.value;
						if (constant.kind === "number")
							return immutableStaticValue(
								value,
								intern.intern(staticNumberDescription(constant.value)),
								"number",
							);
						if (constant.kind === "bigint")
							return immutableStaticValue(
								value,
								intern.intern({ kind: "bigint", decimal: String(constant.value) }),
								"bigint",
							);
						if (constant.kind === "boolean")
							return immutableStaticValue(value, intern.intern(constant), "boolean");
					}
				}
			}
		}
		let operatorBrand: "number" | "boolean" | "string" | "bigint" | undefined;
		if (
			opcode === "binary" &&
			["+", "-", "*", "/", "%", "**", "&", "|", "^", "<<", ">>", ">>>"].includes(
				attributes.operator as string,
			)
		) {
			const inputs = operands.map((operand) => this.query(operand));
			if (
				attributes.operator === "+" &&
				inputs.some((input) => input.kind === "known" && input.brand === "string")
			)
				operatorBrand = "string";
			else if (
				attributes.operator !== ">>>" &&
				inputs.every((input) => input.kind === "known" && input.brand === "bigint")
			)
				operatorBrand = "bigint";
			else if (
				inputs.every(
					(input) =>
						input.kind === "known" &&
						["undefined", "null", "boolean", "number", "string"].includes(input.brand),
				)
			)
				operatorBrand = "number";
		}
		if (opcode === "unary") {
			operatorBrand =
				attributes.operator === "+"
					? "number"
					: attributes.operator === "!"
						? "boolean"
						: attributes.operator === "tostring" || attributes.operator === "typeof"
							? "string"
							: undefined;
			if (
				["tonumeric", "increment", "decrement", "-", "~"].includes(
					attributes.operator as string,
				)
			) {
				const input = this.query(operands[0]!);
				if (input.kind === "known") {
					if (input.brand === "bigint") operatorBrand = "bigint";
					else if (
						["undefined", "null", "boolean", "number", "string"].includes(input.brand)
					)
						operatorBrand = "number";
				}
			}
		}
		if (operatorBrand !== undefined)
			return immutableStaticValue(
				value,
				intern.intern({
					kind: "engine-payload",
					format: "dynamic-result",
					targetContract: operatorBrand,
					words: [],
					contentsComplete: false,
				}),
				operatorBrand,
			);

		if (this.#context?.facts.world.primordialPolicy === "locked") {
			let canonical: string | undefined;
			if (opcode === "loadIntrinsic") canonical = attributes.intrinsic as string;
			if (opcode === "loadGlobalProperty") {
				const name = this.string(attributes.nameStringIndex as number);
				if (this.#context.facts.immutableGlobalBindings.get(name)?.kind === "known")
					canonical = provePrimordialAccess(
						this.#context.facts.world,
						{ kind: "intrinsic", id: "globalThis", realm: "current" },
						name,
					)?.resolution?.value?.[0];
			}
			if (opcode === "loadPrimordial")
				canonical = primordialNodeAt(attributes.nodeIndex as number)?.[0];
			if (opcode === "loadPropertyStatic" || opcode === "loadProperty") {
				let key: PrimordialKey | undefined;
				if (opcode === "loadPropertyStatic")
					key = this.string(attributes.stringIndex as number);
				else {
					const propertyKey = this.propertyKey(operands[1]!, instruction);
					if (propertyKey !== undefined)
						key = this.#primordialKey(propertyKey, instruction);
				}
				if (key !== undefined) {
					const base = this.queryAt(operands[0]!, instruction);
					if (base === EXCLUDED_PRODUCER) return this.#exclude(value, operands[0]!);
					if (base.kind === "known")
						canonical = (
							base.canonical !== undefined && base.brand !== "symbol"
								? provePrimordialAccess(
										this.#context.facts.world,
										{ kind: "intrinsic", id: base.canonical, realm: "current" },
										key,
									)
								: this.inherited(base, key)
						)?.resolution?.value?.[0];
				}
			}
			const node = canonical === undefined ? undefined : primordialNode(canonical);
			if (
				node !== undefined &&
				primordialNodeAvailable(this.#context.facts.world, node[0])
			) {
				const symbol = (node[2] & 8) !== 0;
				const symbolDescription = symbol
					? node[5].find((alias) => /^Symbol\.[A-Za-z]+$/.test(alias))
					: undefined;
				return {
					...immutableStaticValue(
						value,
						intern.intern(
							symbol
								? {
										kind: "symbol",
										description: symbolDescription,
										reference: { kind: "well-known", key: node[0] },
									}
								: {
										kind: "engine-payload",
										format: "primordial-reference",
										targetContract: node[0],
										words: [],
									},
						),
						symbol
							? "symbol"
							: node[0] === "Array.prototype"
								? "array"
								: (node[2] & 2) !== 0
									? "function"
									: "object",
					),
					canonical: node[0],
					exactBrand: primitivePrototypeBrands.get(node[0]),
					identity: { kind: "intrinsic", key: node[0] },
					environmentDependencies: ["primordials.locked", "realm.current"],
				};
			}
			if (opcode === "call" && operands.length >= 2) {
				const callee =
					knownOperation === undefined
						? this.query(operands[0]!)
						: { kind: "known" as const, canonical: knownOperation };
				if (callee.kind === "known" && callee.canonical === "Function.prototype.bind") {
					const target = this.queryAt(operands[1]!, instruction);
					if (target.kind === "known" && target.brand === "function") {
						const node =
							target.canonical === undefined
								? undefined
								: primordialNode(target.canonical);
						const prototype: StaticPrototype =
							node !== undefined && node[1] >= 0
								? { kind: "intrinsic", id: primordialNodeAt(node[1])![0] }
								: target.prototype;
						if (prototype.kind === "intrinsic")
							return {
								kind: "known",
								value,
								brand: "function",
								exactBrand: "BoundFunction",
								prototype,
								description: intern.intern({
									kind: "object",
									prototype,
									properties: [],
									ownKeysComplete: false,
									unknownOwnKeys: {
										numeric: false,
										named: ["length", "name"],
										symbols: false,
									},
								}),
								identity: { kind: "fresh-per-evaluation", function: fn.id, value },
								state: "initial-allocation",
								operands: [],
								environmentDependencies: ["primordials.locked", "realm.current"],
							};
					}
				}
				if (
					callee.kind === "known" &&
					(callee.canonical === "Symbol" || callee.canonical === "Symbol.for")
				) {
					const input =
						operands[2] === undefined
							? { kind: "undefined" as const }
							: this.constant(operands[2]);
					const registered = callee.canonical === "Symbol.for";
					const converted = evaluateConstantBuiltin("String", undefined, [input]);
					const key =
						converted.kind === "value" && converted.value.kind === "string"
							? converted.value.value
							: undefined;
					const description = !registered && input?.kind === "undefined" ? null : key;
					return {
						...immutableStaticValue(
							value,
							intern.intern({
								kind: "symbol",
								registered,
								...(description === undefined ? {} : { description }),
								...(registered && key !== undefined
									? { reference: { kind: "registry", key } as const }
									: {}),
							}),
							"symbol",
						),
						identity: registered
							? key === undefined
								? undefined
								: { kind: "symbol-registry", key }
							: { kind: "fresh-per-evaluation", function: fn.id, value },
						environmentDependencies: registered ? ["symbol-registry"] : [],
					};
				}
			}
		}
		if (
			this.#context?.facts.world.primordialPolicy === "locked" &&
			(opcode === "construct" || opcode === "call")
		) {
			const callee =
				knownOperation === undefined
					? this.query(operands[0]!)
					: { kind: "known" as const, canonical: knownOperation };
			const canonical = callee.kind === "known" ? callee.canonical : undefined;
			if (callee === EXCLUDED_PRODUCER) return this.#exclude(value, operands[0]!);

			if (opcode === "call" && canonical !== undefined) {
				const arrayCopy =
					operands[1] === undefined || this.#context.facts.world.realms
						? undefined
						: coreStaticArrayCopyResult(
								program,
								fn,
								this,
								instruction,
								value,
								canonical,
								operands[1],
								operands.slice(2),
							);
				if (arrayCopy !== undefined) return arrayCopy;
				const stringResult =
					operands[1] === undefined || this.#context.facts.world.realms
						? undefined
						: coreStaticStringResult(
								program,
								fn,
								this,
								instruction,
								value,
								canonical,
								operands[1],
								operands.slice(2),
							);
				if (stringResult !== undefined) return stringResult;
				const freshArray =
					operands[1] === undefined || this.#context.facts.world.realms
						? undefined
						: coreStaticFreshArrayResult(
								program,
								fn,
								this,
								instruction,
								value,
								canonical,
								operands[1],
								operands.slice(2),
							);
				if (freshArray !== undefined) return freshArray;
				const primitiveBrand = primitiveResultBrands.get(
					builtinNormalResultKinds(canonical) ?? 0,
				);
				if (primitiveBrand !== undefined)
					return immutableStaticValue(
						value,
						intern.intern({
							kind: "engine-payload",
							format: "dynamic-result",
							targetContract: canonical,
							contentsComplete: false,
							words: [],
						}),
						primitiveBrand,
					);
				const factory = canonical.match(
					/^(Temporal\.(?:Instant|Duration|PlainDate|PlainTime|PlainDateTime|PlainYearMonth|PlainMonthDay|ZonedDateTime))\.(?:from|fromEpochMilliseconds|fromEpochNanoseconds)$/,
				)?.[1];
				const receiver =
					(canonical === "Array.from" || canonical === "Array.of") &&
					operands[1] !== undefined
						? this.query(operands[1])
						: undefined;
				const arrayFactory =
					(canonical === "Array.from" || canonical === "Array.of") &&
					receiver?.kind === "known" &&
					receiver.canonical === "Array";
				const iterator = this.#context.facts.world.realms
					? undefined
					: iteratorFactoryPrototypes.get(canonical);
				if (
					factory !== undefined ||
					iterator !== undefined ||
					arrayFactory ||
					canonical === "Intl.getCanonicalLocales" ||
					canonical === "Object.create"
				) {
					let prototype: StaticPrototype = {
						kind: "intrinsic",
						id:
							iterator ??
							`${factory ?? (arrayFactory || canonical === "Intl.getCanonicalLocales" ? "Array" : "Object")}.prototype`,
					};
					let complete =
						factory !== undefined || iterator !== undefined || canonical === "Array.of";
					if (canonical === "Object.create") {
						const input = operands[2] === undefined ? undefined : this.query(operands[2]);
						if (input?.kind === "known" && input.brand === "null")
							prototype = { kind: "null" };
						else if (input?.kind === "known" && input.canonical !== undefined)
							prototype = { kind: "intrinsic", id: input.canonical };
						else prototype = { kind: "unknown" };
						complete =
							operands[3] === undefined ||
							this.constant(operands[3])?.kind === "undefined";
					}
					const array = arrayFactory || canonical === "Intl.getCanonicalLocales";
					const elements = canonical === "Array.of" ? operands.slice(2) : [];
					const description = intern.intern(
						array
							? {
									kind: "array",
									prototype,
									length: canonical === "Array.of" ? elements.length : null,
									ownKeysComplete: complete,
									properties: elements.map((input, index) => ({
										key: String(index),
										enumerable: true,
										configurable: true,
										descriptor: {
											kind: "data",
											writable: true,
											value: { kind: "operand", index },
										},
									})),
								}
							: { kind: "object", prototype, ownKeysComplete: complete, properties: [] },
					);
					return {
						kind: "known",
						value,
						description,
						brand: array ? "array" : "object",
						exactBrand:
							iterator === undefined
								? (factory ?? (array ? "Array" : "Object"))
								: undefined,
						construction: {
							kind: "call",
							callee: canonical,
							instruction,
							arguments: operands.slice(2),
						},
						prototype,
						identity: { kind: "fresh-per-evaluation", function: fn.id, value },
						state: "initial-allocation",
						operands: elements,
						environmentDependencies: ["primordials.locked", "realm.current"],
					};
				}
			}

			if (
				canonical !== undefined &&
				STATIC_CONSTRUCTORS.has(canonical) &&
				(opcode === "construct" || canonical === "Array" || canonical === "Object")
			) {
				if (knownOperation !== undefined && opcode === "construct") {
					const target = this.query(operands[0]!);
					if (target.kind !== "known" || target.canonical !== canonical)
						return { kind: "unknown", reason: "unsupported-producer" };
				}
				const args = operands.slice(opcode === "construct" ? 1 : 2);
				// Object returns an existing object argument; its identity is never a new allocation.
				if (canonical === "Object" && args.length !== 0) {
					const argument = this.#query(args[0]!, requestedKey);
					if (
						argument.kind === "known" &&
						["object", "array", "function"].includes(argument.brand)
					)
						return { ...argument, value };
					if (
						argument.kind === "known" &&
						["number", "string", "boolean", "bigint", "symbol"].includes(argument.brand)
					) {
						const exactBrand =
							argument.brand === "bigint"
								? "BigInt"
								: argument.brand[0]!.toUpperCase() + argument.brand.slice(1);
						const prototype: StaticPrototype = {
							kind: "intrinsic",
							id: `${exactBrand}.prototype`,
						};
						return {
							kind: "known",
							value,
							description: intern.intern({
								kind: "object",
								prototype,
								properties: [],
								ownKeysComplete: argument.brand !== "string",
								unknownOwnKeys:
									argument.brand === "string"
										? { numeric: true, named: ["length"], symbols: false }
										: undefined,
							}),
							brand: "object",
							exactBrand,
							prototype,
							construction: {
								kind: opcode,
								callee: canonical,
								instruction,
								arguments: args,
							},
							identity: { kind: "fresh-per-evaluation", function: fn.id, value },
							state: "initial-allocation",
							operands: [],
							environmentDependencies: ["primordials.locked", "realm.current"],
						};
					}
					if (
						argument.kind === "unknown" ||
						!["undefined", "null"].includes(argument.brand)
					)
						return { kind: "unknown", reason: "unsupported-producer" };
				}
				const prototype: StaticPrototype = {
					kind: "intrinsic",
					id: `${canonical}.prototype`,
				};
				if (
					provePrimordialAccess(
						this.#context.facts.world,
						{ kind: "intrinsic", id: canonical, realm: "current" },
						"prototype",
					)?.resolution?.value?.[0] !== primordialNode(`${canonical}.prototype`)?.[0]
				)
					return { kind: "unknown", reason: "unsupported-producer" };
				let description: StaticDescriptionId;
				const bindings: Array<CoreValueId> = [];
				if (canonical === "Array") {
					let length: number | null = args.length;
					let elements = args;
					if (args.length === 1) {
						const constant = this.constant(args[0]!);
						const input = this.query(args[0]!);
						if (constant?.kind === "number") {
							length =
								Number.isInteger(constant.value) &&
								constant.value >= 0 &&
								constant.value <= 4294967295
									? constant.value
									: null;
							elements = [];
						} else if (input.kind === "unknown" || input.brand === "number") {
							length = null;
							elements = [];
						}
					}
					description = intern.intern({
						kind: "array",
						prototype,
						length,
						ownKeysComplete: length !== null,
						unknownOwnKeys:
							length === null
								? { numeric: true, named: ["length"], symbols: false }
								: undefined,
						properties: elements.map((input, index) => {
							bindings.push(input);
							return {
								key: String(index),
								enumerable: true,
								configurable: true,
								descriptor: {
									kind: "data",
									writable: true,
									value: { kind: "operand", index },
								},
							};
						}),
					});
				} else
					description = intern.intern({
						kind: "object",
						prototype,
						properties: [],
						ownKeysComplete:
							!["String", "RegExp"].includes(canonical) &&
							!canonical.endsWith("Array") &&
							!canonical.endsWith("Error"),
						unknownOwnKeys:
							canonical === "String"
								? { numeric: true, named: ["length"], symbols: false }
								: canonical === "RegExp"
									? { numeric: false, named: ["lastIndex"], symbols: false }
									: canonical.endsWith("Array")
										? { numeric: true, named: [], symbols: false }
										: canonical.endsWith("Error")
											? {
													numeric: false,
													symbols: false,
													named: [
														"message",
														"cause",
														"errors",
														"error",
														"suppressed",
														"stack",
													],
												}
											: undefined,
					});
				return {
					kind: "known",
					value,
					description,
					brand: canonical === "Array" ? "array" : "object",
					exactBrand: canonical,
					construction: { kind: opcode, callee: canonical, instruction, arguments: args },
					prototype,
					identity: { kind: "fresh-per-evaluation", function: fn.id, value },
					state: "initial-allocation",
					operands: bindings,
					environmentDependencies: ["primordials.locked", "realm.current"],
				};
			}
		}

		if (
			opcode !== "createObject" &&
			opcode !== "createObjectShaped" &&
			opcode !== "createObjectWithStaticKeys" &&
			opcode !== "createArray" &&
			opcode !== "instantiateLiteralTemplate"
		)
			return { kind: "unknown", reason: "unsupported-producer" };
		const bindings: Array<CoreValueId> = [];
		const member = (input: CoreValueId): StaticMember => {
			const fact = requestedKey === undefined ? this.query(input) : undefined;
			if (
				fact?.kind === "known" &&
				fact.state === "immutable-value" &&
				["undefined", "null", "boolean", "number", "string", "bigint"].includes(
					intern.description(fact.description).kind,
				) &&
				fact.operands.length === 0
			)
				return { kind: "constant", description: fact.description };
			const index = bindings.length;
			bindings.push(input);
			return { kind: "operand", index };
		};
		let description: StaticDescriptionId;
		const allocationIdentities: Array<StaticAllocationIdentity> = [];
		let brand: "array" | "object";
		if (
			opcode === "createObject" ||
			opcode === "createObjectShaped" ||
			opcode === "createObjectWithStaticKeys"
		) {
			brand = "object";
			const keys = (attributes.keyIndices ??
				attributes.keyStringIndices ??
				[]) as ReadonlyArray<number>;
			if (opcode !== "createObject" && keys.length !== operands.length)
				return { kind: "unknown", reason: "unsupported-producer" };
			this.statistics.visits += keys.length;
			if (this.statistics.visits > this.#limit) return this.#workLimit();
			const properties: Array<StaticPropertyDescription> = [];
			for (const [index, keyIndex] of keys.entries()) {
				let key: StaticPropertyDescription["key"];
				if (keyIndex < 0) {
					const symbol = primordialNodeAt(~keyIndex);
					if (symbol === undefined) return UNSUPPORTED_PRODUCER;
					key = { symbolIdentitySlot: allocationIdentities.length };
					allocationIdentities.push({ kind: "intrinsic", key: symbol[0] });
				} else {
					key = this.string(keyIndex);
				}
				properties.push({
					key,
					enumerable: true,
					configurable: true,
					descriptor: {
						kind: "data",
						writable: true,
						value:
							requestedKey === undefined || requestedKey === key
								? member(operands[index]!)
								: { kind: "unknown" },
					},
				});
			}
			description = intern.intern({
				kind: "object",
				prototype: { kind: "intrinsic", id: "Object.prototype" },
				properties,
			});
		} else if (opcode === "createArray") {
			brand = "array";
			const length = attributes.length as number;
			if (!Number.isSafeInteger(length) || length < 0 || length > 4294967295)
				return { kind: "unknown", reason: "work-limit" };
			description = intern.intern({
				kind: "array",
				prototype: { kind: "intrinsic", id: "Array.prototype" },
				length,
				properties: [],
			});
		} else if (opcode === "instantiateLiteralTemplate") {
			const offset = attributes.templateOffset as number;
			let position = offset;
			const read = (depth = 0): StaticMember | undefined => {
				if (++this.statistics.visits > this.#limit || depth > 128) return undefined;
				const start = position,
					tag = program.literalTemplateData[position++]!;
				let child: StaticDescriptionId;
				if (tag === 7) return { kind: "hole" };
				if (tag === 0 || tag === 11)
					child = intern.intern({ kind: tag === 0 ? "null" : "undefined" });
				else if (tag === 1 || tag === 2)
					child = intern.intern({ kind: "boolean", value: tag === 2 });
				else if (tag === 3)
					child = intern.intern(
						staticNumberDescription(program.literalTemplateData[position++]! | 0),
					);
				else if (tag === 4)
					child = intern.intern({
						kind: "number",
						low: program.literalTemplateData[position++]!,
						high: program.literalTemplateData[position++]!,
					});
				else if (tag === 5)
					child = intern.intern({
						kind: "string",
						codeUnits: program.stringConstants[program.literalTemplateData[position++]!]!,
					});
				else if (tag === 6)
					child = intern.intern({
						kind: "bigint",
						decimal: String(
							program.bigintConstants[program.literalTemplateData[position++]!]!,
						),
					});
				else if (tag === 8 || tag === 9) {
					const count = program.literalTemplateData[position++]!;
					const properties: Array<StaticPropertyDescription> = [];
					for (let index = 0; index < count; index++) {
						let key = String(index);
						if (tag === 9) {
							if (program.literalTemplateData[position++] !== 10) return undefined;
							key = this.string(program.literalTemplateData[position++]!);
						}
						const member = read(depth + 1);
						if (member === undefined) return undefined;
						if (member.kind !== "hole")
							properties.push({
								key,
								enumerable: true,
								configurable: true,
								descriptor: { kind: "data", writable: true, value: member },
							});
					}
					child = intern.intern(
						tag === 8
							? {
									kind: "array",
									length: count,
									prototype: { kind: "intrinsic", id: "Array.prototype" },
									properties,
								}
							: {
									kind: "object",
									prototype: { kind: "intrinsic", id: "Object.prototype" },
									properties,
								},
					);
					if (depth !== 0) {
						const identitySlot = allocationIdentities.length;
						allocationIdentities.push({
							kind: "template-child",
							function: fn.id,
							value,
							offset: start - offset,
						});
						return { kind: "allocation", description: child, identitySlot };
					}
				} else return undefined;
				return { kind: "constant", description: child };
			};
			const root = read();
			if (root?.kind !== "constant") return { kind: "unknown", reason: "work-limit" };
			brand = program.literalTemplateData[offset] === 8 ? "array" : "object";
			description = root.description;
		} else return { kind: "unknown", reason: "unsupported-producer" };
		return {
			kind: "known",
			value,
			description,
			brand,
			exactBrand: brand === "array" ? "Array" : "Object",
			prototype: {
				kind: "intrinsic",
				id: brand === "array" ? "Array.prototype" : "Object.prototype",
			},
			identity:
				opcode === "instantiateLiteralTemplate" &&
				typeof attributes.cacheSlot === "number"
					? { kind: "realm-pool", slot: attributes.cacheSlot }
					: { kind: "fresh-per-evaluation", function: fn.id, value },
			state:
				opcode === "instantiateLiteralTemplate" && attributes.cacheSlot !== undefined
					? "pooled-instance"
					: "initial-allocation",
			operands: bindings,
			allocationIdentities,
			environmentDependencies: ["current-realm"],
		};
	}

	#exclude(value: CoreValueId, dependency: StaticValueExclusion): CoreStaticValueResult {
		if (this.#exclusions === undefined || this.#fn.hasActiveEditor)
			return UNSUPPORTED_PRODUCER;
		if (!this.#exclusions.record(value, dependency)) return UNSUPPORTED_PRODUCER;
		this.#program.primaryTrace?.ownerOperation("exclusion-witness-write");
		return EXCLUDED_PRODUCER;
	}

	inherited(value: CoreStaticValue, key: PrimordialKey) {
		if (this.#context === undefined) return undefined;
		if (value.brand === "string" && typeof key === "string") {
			if (key === "length") return undefined;
			if (/^(0|[1-9][0-9]*)$/.test(key)) {
				const text = this.#program.staticDescriptions.description(value.description);
				if (text.kind !== "string" || Number(key) < text.codeUnits.length)
					return undefined;
			}
		}
		if (["string", "number", "boolean", "bigint", "symbol"].includes(value.brand)) {
			const prototype = {
				string: "String",
				number: "Number",
				boolean: "Boolean",
				bigint: "BigInt",
				symbol: "Symbol",
			}[value.brand as "string" | "number" | "boolean" | "bigint" | "symbol"];
			return provePrimordialAccess(
				this.#context.facts.world,
				{
					kind: "primitive",
					prototype: `${prototype}.prototype`,
					realm: "current",
					ownKeys: [],
					ownKeysComplete: true,
					stableUntilRead: true,
				},
				key,
			);
		}
		if (value.prototype.kind !== "intrinsic") return undefined;
		const description = this.#program.staticDescriptions.description(value.description);
		if (
			(description.kind !== "array" && description.kind !== "object") ||
			// Every array owns its length, even when the description does not know its value.
			(description.kind === "array" && key === "length") ||
			mayHaveUnlistedOwnKey(description, key) ||
			description.properties.some((property) =>
				typeof key === "string" ? property.key === key : typeof property.key !== "string",
			)
		)
			return undefined;
		return provePrimordialAccess(
			this.#context.facts.world,
			{
				kind: "fresh-allocation",
				prototype: value.prototype.id,
				realm: "current",
				ownKeys: [],
				ownKeysComplete: true,
				stableUntilRead: true,
			},
			key,
		);
	}

	string(index: number): string {
		return this.#program.stringConstantText(index);
	}

	// Constant primitive keys become text; Symbols retain the SSA value binding their identity.
	propertyKey(
		value: CoreValueId,
		consumer: CoreInstructionId,
	): string | CoreValueId | undefined {
		const fact = this.#keyFact(value, consumer);
		if (fact.kind !== "known") return undefined;
		if (fact.brand === "symbol") return value;
		if (fact.brand === "null" || fact.brand === "undefined") return fact.brand;
		const constant = this.descriptionConstant(fact.description);
		return constant === undefined
			? undefined
			: constant.kind === "undefined"
				? "undefined"
				: String(constant.value);
	}

	#keyFact(value: CoreValueId, consumer: CoreInstructionId): CoreStaticValueResult {
		const initial = this.query(value);
		return initial.kind === "unknown" ? this.queryAt(value, consumer) : initial;
	}

	#primordialKey(
		key: string | CoreValueId,
		consumer: CoreInstructionId,
	): PrimordialKey | undefined {
		if (typeof key === "string") return key;
		const symbol = this.#keyFact(key, consumer);
		return symbol.kind === "known" &&
			symbol.brand === "symbol" &&
			symbol.canonical !== undefined
			? { symbol: symbol.canonical }
			: undefined;
	}

	constant(value: CoreValueId, consumer?: CoreInstructionId): ConstantValue | undefined {
		const initial = this.query(value);
		const fact =
			initial.kind === "unknown" && consumer !== undefined
				? this.queryAt(value, consumer)
				: initial;
		if (fact.kind === "unknown") return undefined;
		return this.descriptionConstant(fact.description);
	}

	descriptionConstant(id: StaticDescriptionId): ConstantValue | undefined {
		const description = this.#program.staticDescriptions.description(id);
		switch (description.kind) {
			case "null":
				return { kind: "null", value: null };
			case "undefined":
				return { kind: "undefined" };
			case "boolean":
				return description;
			case "bigint":
				return { kind: "bigint", value: BigInt(description.decimal) };
			case "number": {
				const bits = new DataView(new ArrayBuffer(8));
				bits.setUint32(0, description.low, true);
				bits.setUint32(4, description.high, true);
				return { kind: "number", value: bits.getFloat64(0, true) };
			}
			case "string": {
				let result = "";
				for (let offset = 0; offset < description.codeUnits.length; offset += 1024)
					result += String.fromCharCode(
						...description.codeUnits.slice(offset, offset + 1024),
					);
				return { kind: "string", value: result };
			}
			default:
				return undefined;
		}
	}
}

function staticValueAnalysis(
	key: string,
	cellIndex: (input: CoreAnalysisComputation) => CoreStaticCellIndex,
): CoreAnalysisDefinition<CoreStaticValueAnalysis> {
	const definition: CoreAnalysisDefinition<CoreStaticValueAnalysis> = {
		key,
		scope: "function",
		functionDependencies: CORE_STATIC_VALUE_FUNCTION_DEPENDENCIES,
		programDependencies: CORE_STATIC_VALUE_PROGRAM_DEPENDENCIES,
		compute(input) {
			const { program, context, request, get } = input;
			if (request.scope !== "function")
				throw new Error("Expected function static-value analysis");
			const cells = cellIndex(input);
			const fn = program.function(request.function);
			return new CoreStaticValueAnalysis(
				program,
				fn,
				() => get(CORE_CONTROL_FLOW_BUNDLE_ANALYSIS, request).exceptional(),
				65536,
				context,
				() => get(CORE_LOCAL_MEMORY_VERSIONS_ANALYSIS, request),
				{
					contains: (fn, load) => cells.contains(fn, load),
					revision: () => cells.revision,
					query: (fn, load, value, consumer, requestedKey) =>
						cells.query(
							fn,
							load,
							value,
							consumer,
							(functionId) =>
								get(definition, {
									scope: "function",
									function: functionId,
								}),
							() =>
								get(CORE_CONTROL_FLOW_BUNDLE_ANALYSIS, {
									scope: "function",
									function: fn.id,
								}).exceptional(),
							requestedKey,
						),
				},
				fn.staticValueExclusions(context, () => new CoreStaticValueExclusions(context)),
			);
		},
	};
	return definition;
}

export const CORE_STATIC_VALUE_ANALYSIS = staticValueAnalysis(
	"static-value-descriptions",
	({ get }) => get(CORE_STATIC_CELL_INDEX, { scope: "program" }),
);

/**
 * The static-value analysis over a caller's own cell index, so the primary trace's probe
 * can prove facts without touching the program's shared index, its memos or its budgets.
 */
export function coreStaticValueAnalysisOver(
	key: string,
	cells: CoreStaticCellIndex,
): CoreAnalysisDefinition<CoreStaticValueAnalysis> {
	return staticValueAnalysis(key, () => cells);
}

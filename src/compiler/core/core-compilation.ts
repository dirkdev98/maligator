import type { FfiDirectEntry } from "../../build-config-values.ts";
import type { PlatformData } from "../../platform/catalog.ts";
import type { HostExportSelection } from "../frontend/host-export-uses.ts";
import type { ExternalModuleInterface } from "../frontend/module-graph.ts";
import type { SemanticProgram } from "../frontend/semantic-analysis.ts";
import type { SourceCallSite } from "../frontend/source-function-origins.ts";
import type { CompilerProgramFacts } from "../shared/compiler-facts.ts";
import type { VerifiedCoreOptimizationPlan } from "./core-ir-regions.ts";
import { coreFunctionId } from "./core-ir.ts";
import type { CoreFunctionId, CoreProgram, SealedCoreProgram } from "./core-ir.ts";
import { CorePrimaryOwnerOnly } from "./core-primary-reads.ts";
import { CORE_PROGRAM_FLOW_BODY } from "./core-store.ts";
import type { CoreFunctionStore } from "./core-store.ts";

/** A captured cell: its function index or negative per-iteration scope id, plus slot. */
export interface CoreCapturedSlotRef {
	readonly owner: number;
	readonly index: number;
}

export interface CoreInitializedCapturedRead extends CoreCapturedSlotRef {
	readonly function: number;
}

export interface CoreSourceBuiltinCell {
	readonly module: string;
	readonly kind:
		| "binding"
		| "default"
		| "namespace"
		| "instantiated"
		| "status"
		| "error"
		| "record";
	readonly name: string;
	readonly slot: number;
}

export interface CoreHostInstallCandidate {
	readonly installer: string;
	readonly selectiveInstaller?: string;
	readonly requiresCompleteModule?: true;
	readonly exports: ReadonlyArray<{
		readonly name: string;
		readonly slot: number;
		readonly constant?: PlatformData;
		/** Installer configuration; see `HostModuleSpec.installData`. */
		readonly data?: PlatformData;
		/** A C entry native code may call instead of the installed function. */
		readonly direct?: FfiDirectEntry;
	}>;
}

/**
 * A module binding, namespace cache slot, or CommonJS module that one image of a
 * relocatable program shares with another. Module paths are the identity the
 * loader matches imports against exports by.
 */
export interface CoreModuleLink {
	readonly kind: "binding" | "namespace" | "cjs";
	readonly module: string;
	/** The export name of a binding link; empty for namespace and CommonJS links. */
	readonly name: string;
	/** A global slot, or the CommonJS module id of a `cjs` link. */
	readonly slot: number;
}

export interface CoreModuleLinks {
	/** Slots the loader aliases to an earlier image's exports; never written here. */
	readonly imports: ReadonlyArray<CoreModuleLink>;
	/** Slots later images read and alias; their stores are externally observable. */
	readonly exports: ReadonlyArray<CoreModuleLink>;
	/** What later images compile against for each module this image publishes. */
	readonly interfaces: ReadonlyArray<CoreModuleInterface>;
}

export interface CoreModuleInterface extends ExternalModuleInterface {
	readonly module: string;
}

/**
 * Frontend-derived program information normalized before Core optimization.
 *
 * Core instructions and values never retain the semantic tree. The small pieces
 * of frontend information that whole-program analysis or image linking needs are
 * copied into this closed contract instead.
 */
export interface CoreProgramData {
	/** Private module lexical cells reset only during instantiation, before evaluation. */
	readonly moduleLexicalSlots?: ReadonlyArray<{
		readonly slot: number;
		readonly evaluator: number;
	}>;
	/**
	 * Slots of the ES module bindings of a closed program. Only Core instructions and
	 * host installers reach them: no global name lookup, eval or other image sees
	 * module scope.
	 */
	readonly moduleBindingSlots?: ReadonlyArray<number>;
	/** Only module evaluation can initialize these unobservable private-name cells. */
	readonly modulePrivateNames?: ReadonlyArray<{
		readonly slot: number;
		readonly evaluator: number;
	}>;
	readonly sourceCallSites?: ReadonlyArray<SourceCallSite>;
	readonly entrypointPath: string;
	readonly moduleEntry?: true;
	readonly moduleEvaluationOrder: ReadonlyArray<string>;
	/** Source text retained for stable profile-site identities and diagnostics. */
	readonly sourceFiles: ReadonlyArray<{
		readonly path: string;
		readonly contents: string;
	}>;
	readonly cjsModuleFunctionIndices: ReadonlyArray<number>;
	/** The module evaluator invokes each body only while its record is evaluating. */
	readonly esmEvaluationFunctionIndices?: ReadonlyArray<number>;
	readonly sourceBuiltinProviders?: ReadonlyArray<{
		readonly id: string;
		readonly functionIndex: number;
		readonly state: ReadonlyArray<CoreSourceBuiltinCell>;
		readonly imports: ReadonlyArray<{
			readonly module: string;
			readonly name: string;
			readonly slot: number;
		}>;
	}>;
	readonly pureModuleInitializers?: ReadonlyArray<{
		readonly functionIndex: number;
		readonly bindingSlots: ReadonlyArray<number>;
	}>;
	readonly hostInstallCandidates: ReadonlyArray<CoreHostInstallCandidate>;
	readonly inheritsHostComponents?: boolean;
	/** Source-immutable cells, plus graph-proven activation-private cells. */
	readonly singleAssignmentGlobalSlots: ReadonlyArray<number>;
	/** Captured const and named self bindings whose immutability survives runtime code. */
	readonly sourceImmutableCapturedSlots: ReadonlyArray<CoreCapturedSlotRef>;
	/** Module bindings that no function except their writers can read uninitialized. */
	readonly initializedModuleGlobalSlots?: ReadonlyArray<number>;
	/**
	 * A module's lexical binding slots and every module that imports it through eager
	 * static edges. Outside import cycles those importers' functions only run after
	 * the module finished evaluating, so they never read one of its bindings empty.
	 */
	readonly importedModuleBindings?: ReadonlyArray<CoreImportedModuleBindings>;
	/** Other top-level module `var` slots: only Core stores write them, after `undefined`. */
	readonly moduleVarGlobalSlots?: ReadonlyArray<number>;
	/** Captured cells that a function can only read after their initialization. */
	readonly initializedCapturedReads?: ReadonlyArray<CoreInitializedCapturedRead>;
	/** Top-level lexical bindings that a function can only read after their initialization. */
	readonly initializedModuleBindingReads?: ReadonlyArray<CoreInitializedModuleBindingReads>;
	readonly retainedHostInstallers: ReadonlyArray<string>;
	readonly builtinMemberNames?: ReadonlyArray<string>;
	readonly hostExportSelections?: ReadonlyArray<HostExportSelection>;
	/** Present only for an image of a relocatable program. */
	readonly moduleLinks?: CoreModuleLinks;
}

/**
 * One source file's top-level lexical binding slots in declaration order, and the
 * functions created only after the first `count` of them were initialized.
 */
export interface CoreInitializedModuleBindingReads {
	readonly slots: ReadonlyArray<number>;
	readonly functions: ReadonlyArray<{
		readonly function: number;
		readonly count: number;
	}>;
}

export interface CoreImportedModuleBindings {
	readonly slots: ReadonlyArray<number>;
	readonly importers: ReadonlyArray<string>;
	readonly readerFunctions?: ReadonlyArray<number>;
}

/** Analysis and diagnostics that accompany, but are not part of, canonical SSA. */
export interface CoreCompilationContext {
	readonly facts: CompilerProgramFacts;
	readonly data: CoreProgramData;
}

export function coreDeferredHostSlots(data: CoreProgramData): ReadonlySet<number> {
	return new Set(
		(data.sourceBuiltinProviders ?? []).flatMap((provider) =>
			provider.imports.map((entry) => entry.slot),
		),
	);
}

const closedGlobalSlotMembershipBySource = new WeakMap<
	ReadonlyArray<number>,
	ReadonlySet<number>
>();

export function coreClosedGlobalSlotMembership(
	context: CoreCompilationContext,
): ReadonlySet<number> {
	const slots = context.data.singleAssignmentGlobalSlots;
	let membership = closedGlobalSlotMembershipBySource.get(slots);
	if (membership === undefined) {
		membership = new Set(slots);
		closedGlobalSlotMembershipBySource.set(slots, membership);
	}
	return membership;
}

const initializedGlobalSlotMembershipBySource = new WeakMap<
	ReadonlyArray<number>,
	ReadonlySet<number>
>();

export function coreInitializedGlobalSlotMembership(
	context: CoreCompilationContext,
): ReadonlySet<number> {
	const slots = context.data.initializedModuleGlobalSlots;
	if (slots === undefined) return new Set();
	let membership = initializedGlobalSlotMembershipBySource.get(slots);
	if (membership === undefined) {
		membership = new Set(slots);
		initializedGlobalSlotMembershipBySource.set(slots, membership);
	}
	return membership;
}

const importedModuleBindingReadersBySource = new WeakMap<
	ReadonlyArray<CoreImportedModuleBindings>,
	ReadonlyMap<number, ReadonlySet<string | number>>
>();

/** Whether a function from the module at `readerPath` always reads `slot` initialized. */
function coreReadsImportedBindingInitialized(
	context: CoreCompilationContext,
	readerPath: string,
	functionIndex: number,
	slot: number,
): boolean {
	const bindings = context.data.importedModuleBindings;
	if (bindings === undefined) return false;
	let readers = importedModuleBindingReadersBySource.get(bindings);
	if (readers === undefined) {
		const map = new Map<number, ReadonlySet<string | number>>();
		for (const { slots, importers, readerFunctions } of bindings) {
			const set = new Set<string | number>([...importers, ...(readerFunctions ?? [])]);
			for (const bindingSlot of slots) map.set(bindingSlot, set);
		}
		readers = map;
		importedModuleBindingReadersBySource.set(bindings, readers);
	}
	const proven = readers.get(slot);
	return proven !== undefined && (proven.has(readerPath) || proven.has(functionIndex));
}

const initializedModuleBindingReadsBySource = new WeakMap<
	ReadonlyArray<CoreInitializedModuleBindingReads>,
	{
		readonly slotOrder: ReadonlyMap<
			number,
			{ readonly file: number; readonly order: number }
		>;
		readonly functionPrefix: ReadonlyMap<
			number,
			{ readonly file: number; readonly count: number }
		>;
	}
>();

/** Whether function `functionIndex` was created after its file initialized `slot`. */
export function coreReadsModuleBindingInitialized(
	context: CoreCompilationContext,
	functionIndex: number,
	slot: number,
): boolean {
	const reads = context.data.initializedModuleBindingReads;
	if (reads === undefined) return false;
	let index = initializedModuleBindingReadsBySource.get(reads);
	if (index === undefined) {
		const slotOrder = new Map<number, { file: number; order: number }>();
		const functionPrefix = new Map<number, { file: number; count: number }>();
		reads.forEach(({ slots, functions }, file) => {
			slots.forEach((bindingSlot, order) => slotOrder.set(bindingSlot, { file, order }));
			for (const { function: owner, count } of functions)
				functionPrefix.set(owner, { file, count });
		});
		index = { slotOrder, functionPrefix };
		initializedModuleBindingReadsBySource.set(reads, index);
	}
	const binding = index.slotOrder.get(slot);
	const prefix = index.functionPrefix.get(functionIndex);
	return (
		binding !== undefined &&
		prefix !== undefined &&
		binding.file === prefix.file &&
		binding.order < prefix.count
	);
}

/** Whether a function's reads of a module binding slot always find it initialized. */
export function coreReadsGlobalBindingInitialized(
	context: CoreCompilationContext,
	functionIndex: number,
	sourcePath: string,
	slot: number,
): boolean {
	return (
		coreReadsModuleBindingInitialized(context, functionIndex, slot) ||
		coreReadsImportedBindingInitialized(context, sourcePath, functionIndex, slot)
	);
}

const initializedCapturedReadMembershipBySource = new WeakMap<
	ReadonlyArray<CoreInitializedCapturedRead>,
	ReadonlySet<string>
>();

/** Keys `function:owner:index` of captured reads that cannot observe the TDZ. */
export function coreInitializedCapturedReadMembership(
	context: CoreCompilationContext,
): ReadonlySet<string> {
	const reads = context.data.initializedCapturedReads;
	if (reads === undefined) return new Set();
	let membership = initializedCapturedReadMembershipBySource.get(reads);
	if (membership === undefined) {
		membership = new Set(
			reads.map((read) => `${read.function}:${read.owner}:${read.index}`),
		);
		initializedCapturedReadMembershipBySource.set(reads, membership);
	}
	return membership;
}

/** Mutable construction boundary consumed only by Core optimization. */
export interface ConstructedCoreCompilation {
	readonly program: CoreProgram;
	readonly context: CoreCompilationContext;
}

/** Product compiler boundary: sealed Core SSA plus its explicit lowering plan. */
export interface CoreCompilation {
	readonly program: SealedCoreProgram;
	readonly context: CoreCompilationContext;
	readonly plan: VerifiedCoreOptimizationPlan;
}

interface CapturedSlotContribution {
	readonly mapped: ReadonlyArray<number>;
	readonly slots: ReadonlyMap<string, CoreCapturedSlotRef>;
}

function capturedSlotKey({ owner, index }: CoreCapturedSlotRef): string {
	return `${owner}:${index}`;
}

const capturedSlotScans = new WeakMap<
	CoreFunctionStore,
	{ readonly version: number; readonly contribution: CapturedSlotContribution }
>();

function capturedSlotsOf(fn: CoreFunctionStore): CapturedSlotContribution {
	const version = fn.hasActiveEditor ? undefined : fn.version("body");
	const cached = capturedSlotScans.get(fn);
	if (version !== undefined && cached?.version === version) return cached.contribution;
	const slots = new Map<string, CoreCapturedSlotRef>();
	for (const instruction of fn.instructionIds()) {
		if (fn.instructionKind(instruction) !== "operation") continue;
		const opcode = fn.instructionOpcodeName(instruction);
		if (opcode !== "loadCaptured" && opcode !== "storeCaptured") continue;
		const attributes = fn.instructionAttributes(instruction);
		const owner = attributes.functionIndex;
		const index = attributes.index;
		if (typeof owner === "number" && typeof index === "number") {
			const slot = { owner, index };
			slots.set(capturedSlotKey(slot), slot);
		}
	}
	const contribution = { mapped: fn.metadata.mappedArgumentSlots, slots };
	if (version !== undefined) capturedSlotScans.set(fn, { version, contribution });
	return contribution;
}

class ClosedCapturedSlots {
	readonly #contributions = new Map<CoreFunctionId, CapturedSlotContribution>();
	readonly #references = new Map<string, Map<CoreFunctionId, number>>();
	readonly #mapped = new Set<string>();
	#provisional = new Set<CoreFunctionId>();
	#revision = 0;
	#capacity = 0;
	#result: ReadonlyArray<CoreCapturedSlotRef> | undefined;

	readonly generation: number;
	readonly source: ReadonlyArray<CoreCapturedSlotRef>;

	constructor(program: CoreProgram, source: ReadonlyArray<CoreCapturedSlotRef>) {
		this.generation = program.generation;
		this.source = source;
		this.#revision = program.programFlowRevision;
	}

	#update(program: CoreProgram, id: CoreFunctionId): void {
		const previous = this.#contributions.get(id);
		const next = program.hasFunction(id)
			? capturedSlotsOf(program.function(id))
			: undefined;
		if (previous === undefined && (next?.slots.size ?? 0) === 0 && !next?.mapped.length)
			return;
		// Body edits also include metadata-only changes to mapped argument slots.
		if (
			previous !== undefined &&
			next !== undefined &&
			previous.mapped.length === next.mapped.length &&
			previous.mapped.every((slot, index) => slot === next.mapped[index]) &&
			previous.slots.size === next.slots.size
		) {
			const keys = next.slots.keys();
			if ([...previous.slots.keys()].every((key) => key === keys.next().value)) return;
		}
		this.#result = undefined;
		for (const index of previous?.mapped ?? []) this.#mapped.delete(`${id}:${index}`);
		for (const key of previous?.slots.keys() ?? []) {
			const users = this.#references.get(key)!;
			users.delete(id);
			if (users.size === 0) this.#references.delete(key);
		}
		this.#contributions.delete(id);
		if (next === undefined) return;
		this.#contributions.set(id, next);
		for (const index of next.mapped) this.#mapped.add(`${id}:${index}`);
		let position = 0;
		for (const key of next.slots.keys()) {
			const users = this.#references.get(key) ?? new Map<CoreFunctionId, number>();
			users.set(id, position++);
			this.#references.set(key, users);
		}
	}

	read(program: CoreProgram): ReadonlyArray<CoreCapturedSlotRef> {
		if (
			this.#revision === program.programFlowRevision &&
			this.#capacity === program.functionCapacity &&
			this.#provisional.size === 0 &&
			program.editingFunctions.size === 0
		)
			return (this.#result ??= this.#orderedSlots());
		// Rescan an open editor on every read and once more after it closes.
		const changed = this.#provisional;
		this.#provisional = new Set(program.editingFunctions);
		for (const id of this.#provisional) changed.add(id);
		for (
			let revision = this.#revision;
			revision < program.programFlowRevision;
			revision++
		)
			if ((program.programFlowDomainMaskAt(revision) & CORE_PROGRAM_FLOW_BODY) !== 0)
				changed.add(program.programFlowFunctionAt(revision));
		for (let id = this.#capacity; id < program.functionCapacity; id++)
			changed.add(coreFunctionId(id));
		for (const id of changed) this.#update(program, id);
		this.#revision = program.programFlowRevision;
		this.#capacity = program.functionCapacity;
		return (this.#result ??= this.#orderedSlots());
	}

	#orderedSlots(): ReadonlyArray<CoreCapturedSlotRef> {
		const retained = this.source.filter(
			(slot) => !this.#mapped.has(capturedSlotKey(slot)),
		);
		const seen = new Set(retained.map(capturedSlotKey));
		const additional: Array<{
			id: CoreFunctionId;
			position: number;
			slot: CoreCapturedSlotRef;
		}> = [];
		// Preserve the first occurrence in function and instruction order, even after
		// deleting one of several references to the same cell.
		for (const [key, users] of this.#references) {
			if (seen.has(key) || this.#mapped.has(key)) continue;
			let first: CoreFunctionId | undefined;
			for (const id of users.keys()) if (first === undefined || id < first) first = id;
			additional.push({
				id: first!,
				position: users.get(first!)!,
				slot: this.#contributions.get(first!)!.slots.get(key)!,
			});
		}
		additional.sort((a, b) => a.id - b.id || a.position - b.position);
		for (const { slot } of additional) retained.push(slot);
		return retained;
	}
}

const emptyCapturedSlots: ReadonlyArray<CoreCapturedSlotRef> = [];
const closedCapturedSlots = new WeakMap<CoreProgram, ClosedCapturedSlots>();

export function coreClosedCapturedValueSlots(
	program: CoreProgram,
	context: CoreCompilationContext | undefined,
): ReadonlyArray<CoreCapturedSlotRef> {
	const source = context?.data.sourceImmutableCapturedSlots ?? emptyCapturedSlots;
	if (context?.facts.closure.sourceClosure.kind !== "known") return source;
	if (program.primaryReads !== undefined)
		throw new CorePrimaryOwnerOnly("unprojected-capture-slots", "closed captured slots");
	let index = closedCapturedSlots.get(program);
	if (index?.generation !== program.generation || index.source !== source) {
		index = new ClosedCapturedSlots(program, source);
		closedCapturedSlots.set(program, index);
	}
	return index.read(program);
}

/** Normalize the only semantic-program fields retained after frontend lowering. */
export function coreProgramDataFromSemantic(
	semantic: Pick<SemanticProgram, "entrypointPath" | "files" | "graph">,
	data: Omit<
		CoreProgramData,
		"entrypointPath" | "moduleEntry" | "moduleEvaluationOrder" | "sourceFiles"
	>,
): CoreProgramData {
	const goal =
		semantic.graph?.modules.get(semantic.entrypointPath)?.goal ??
		semantic.files.find((file) => file.path === semantic.entrypointPath)?.type;
	return {
		entrypointPath: semantic.entrypointPath,
		...(goal === "module" ? { moduleEntry: true as const } : {}),
		moduleEvaluationOrder: [
			...(semantic.graph?.evaluationOrder ?? [semantic.entrypointPath]),
		],
		sourceFiles: semantic.files.map(({ path, contents }) => ({ path, contents })),
		...data,
	};
}

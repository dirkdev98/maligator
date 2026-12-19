import { unconfinedDynamicCode } from "../shared/compiler-facts.ts";
import { coreInitializedGlobalSlotMembership } from "./core-compilation.ts";
import type {
	CoreCompilationContext,
	ConstructedCoreCompilation,
} from "./core-compilation.ts";
import { CoreEditor } from "./core-editor.ts";
import type { CoreControlFlow } from "./core-ir-control-flow.ts";
import { coreFunctionId, coreInstructionId } from "./core-ir.ts";
import type {
	CoreFunctionId,
	CoreInstructionId,
	CoreOpcodeId,
	CoreValueId,
} from "./core-ir.ts";
import * as Op from "./core-opcode-ids.ts";
import { CorePrimaryOwnerOnly } from "./core-primary-reads.ts";
import { CORE_PROGRAM_FLOW_BODY } from "./core-store.ts";
import type { CoreFunctionStore, CoreProgram } from "./core-store.ts";

interface GlobalWrite {
	readonly slot: number;
	readonly instruction: CoreInstructionId;
	readonly value: CoreValueId;
	readonly empty: boolean;
}

interface GlobalWriteScan {
	readonly bodyVersion: number;
	readonly writes: ReadonlyArray<GlobalWrite>;
}

const scans = new WeakMap<CoreFunctionStore, GlobalWriteScan>();

function globalWrites(fn: CoreFunctionStore): ReadonlyArray<GlobalWrite> {
	const bodyVersion = fn.hasActiveEditor ? undefined : fn.version("body");
	const cached = scans.get(fn);
	if (bodyVersion !== undefined && cached?.bodyVersion === bodyVersion)
		return cached.writes;
	const empty = (value: CoreValueId): boolean => {
		if (fn.kernel.valueDefinitionKind(value) !== 1) return false;
		const definition = coreInstructionId(fn.kernel.valueDefinitionOwner(value));
		const opcode = fn.instructionOpcode(definition) | 0;
		return (
			opcode === Op.createEmpty ||
			(opcode === Op.move &&
				fn.kernel.instructionOperandCount(definition) === 1 &&
				empty(fn.kernel.operandAt(fn.kernel.instructionOperandStart(definition))))
		);
	};
	const writes: Array<GlobalWrite> = [];
	for (const instruction of fn
		.opcodeSites()
		.instructions([Op.storeGlobal as CoreOpcodeId])) {
		if (fn.kernel.instructionOperandCount(instruction) !== 1) continue;
		const slot = fn.instructionAttributes(instruction).index;
		if (typeof slot !== "number") continue;
		const value = fn.kernel.operandAt(fn.kernel.instructionOperandStart(instruction));
		writes.push({ slot, instruction, value, empty: empty(value) });
	}
	if (bodyVersion !== undefined) scans.set(fn, { bodyVersion, writes });
	return writes;
}

export interface CoreModuleGlobalWrites {
	readonly stores: ReadonlyArray<{
		readonly instruction: CoreInstructionId;
		readonly value: CoreValueId;
	}>;
	readonly resets: ReadonlyArray<CoreInstructionId>;
}

const lexicalSlotsByEvaluator = new WeakMap<
	NonNullable<CoreCompilationContext["data"]["moduleLexicalSlots"]>,
	ReadonlyMap<number, ReadonlyArray<number>>
>();

// Every function's value kinds ask for its cells, and only module evaluators own any.
function evaluatorLexicalSlots(
	context: CoreCompilationContext,
): ReadonlyMap<number, ReadonlyArray<number>> {
	const entries = context.data.moduleLexicalSlots;
	if (entries === undefined) return new Map();
	let byEvaluator = lexicalSlotsByEvaluator.get(entries);
	if (byEvaluator === undefined) {
		const map = new Map<number, Array<number>>();
		for (const { slot, evaluator } of entries) {
			const slots = map.get(evaluator) ?? [];
			slots.push(slot);
			map.set(evaluator, slots);
		}
		byEvaluator = map;
		lexicalSlotsByEvaluator.set(entries, byEvaluator);
	}
	return byEvaluator;
}

/**
 * The functions whose committed bodies assign each module lexical slot a value. The
 * program-flow log names every function an editor changed since the last refresh, and
 * functions still under an editor are scanned when asked about.
 */
class CoreLexicalWriterIndex {
	readonly #program: CoreProgram;
	readonly #slots: ReadonlySet<number>;
	readonly #writers = new Map<number, Set<CoreFunctionId>>();
	readonly #assigned = new Map<CoreFunctionId, ReadonlyArray<number>>();
	#generation = -1;
	#revision = 0;
	#capacity = 0;

	constructor(program: CoreProgram, slots: ReadonlySet<number>) {
		this.#program = program;
		this.#slots = slots;
	}

	/** Whether a function other than `owner` assigns `slot` a value. */
	assignedElsewhere(slot: number, owner: CoreFunctionId): boolean {
		this.#refresh();
		for (const writer of this.#writers.get(slot) ?? []) if (writer !== owner) return true;
		for (const id of this.#program.editingFunctions)
			if (id !== owner && this.#assignedSlots(this.#program.function(id)).includes(slot))
				return true;
		return false;
	}

	#assignedSlots(fn: CoreFunctionStore): ReadonlyArray<number> {
		return globalWrites(fn).flatMap((write) =>
			!write.empty && this.#slots.has(write.slot) ? [write.slot] : [],
		);
	}

	#scan(id: CoreFunctionId): void {
		for (const slot of this.#assigned.get(id) ?? []) this.#writers.get(slot)?.delete(id);
		this.#assigned.delete(id);
		if (!this.#program.hasFunction(id)) return;
		const slots = this.#assignedSlots(this.#program.function(id));
		if (slots.length === 0) return;
		this.#assigned.set(id, slots);
		for (const slot of slots) {
			const writers = this.#writers.get(slot) ?? new Set<CoreFunctionId>();
			writers.add(id);
			this.#writers.set(slot, writers);
		}
	}

	#refresh(): void {
		const program = this.#program;
		if (this.#generation !== program.generation) {
			// Finalizing the construction generation replaces every function and the log.
			this.#writers.clear();
			this.#assigned.clear();
			for (const id of program.functionIds()) this.#scan(id);
			this.#generation = program.generation;
		} else {
			for (
				let revision = this.#revision;
				revision < program.programFlowRevision;
				revision++
			)
				if ((program.programFlowDomainMaskAt(revision) & CORE_PROGRAM_FLOW_BODY) !== 0)
					this.#scan(program.programFlowFunctionAt(revision));
			for (let index = this.#capacity; index < program.functionCapacity; index++)
				this.#scan(coreFunctionId(index));
		}
		this.#revision = program.programFlowRevision;
		this.#capacity = program.functionCapacity;
	}
}

const lexicalWriterIndexes = new WeakMap<
	CoreProgram,
	{
		readonly entries: NonNullable<CoreCompilationContext["data"]["moduleLexicalSlots"]>;
		readonly index: CoreLexicalWriterIndex;
	}
>();

function lexicalWriterIndex(
	program: CoreProgram,
	entries: NonNullable<CoreCompilationContext["data"]["moduleLexicalSlots"]>,
): CoreLexicalWriterIndex {
	const cached = lexicalWriterIndexes.get(program);
	if (cached?.entries === entries) return cached.index;
	const index = new CoreLexicalWriterIndex(
		program,
		new Set(entries.map(({ slot }) => slot)),
	);
	lexicalWriterIndexes.set(program, { entries, index });
	return index;
}

const lexicalSlotSets = new WeakMap<
	NonNullable<CoreCompilationContext["data"]["moduleLexicalSlots"]>,
	ReadonlySet<number>
>();

/**
 * The module lexical slots `fn` assigns a value: all that the evaluator-private slot proof
 * reads from a function other than the evaluator. The primary trace's stale-answer probe
 * compares them before and after a session.
 */
export function coreAssignedLexicalSlots(
	context: CoreCompilationContext,
	fn: CoreFunctionStore,
): ReadonlyArray<number> {
	const entries = context.data.moduleLexicalSlots;
	if (entries === undefined) return [];
	let slots = lexicalSlotSets.get(entries);
	if (slots === undefined)
		lexicalSlotSets.set(entries, (slots = new Set(entries.map(({ slot }) => slot))));
	const lexical = slots;
	return globalWrites(fn).flatMap((write) =>
		!write.empty && lexical.has(write.slot) ? [write.slot] : [],
	);
}

/**
 * Whether a function other than evaluator `id` assigns lexical `slot` in the committed
 * program, which checks a global-slot-writer read recorded as data.
 */
export function coreLexicalSlotAssignedElsewhere(
	program: CoreProgram,
	context: CoreCompilationContext,
	id: CoreFunctionId,
	slot: number,
): boolean | undefined {
	const entries = context.data.moduleLexicalSlots;
	return entries === undefined
		? undefined
		: lexicalWriterIndex(program, entries).assignedElsewhere(slot, id);
}

/** The lexical slots of evaluator `id` that no other function assigns a value. */
function coreEvaluatorPrivateSlots(
	program: CoreProgram,
	context: CoreCompilationContext,
	id: CoreFunctionId,
): ReadonlyArray<number> {
	const entries = context.data.moduleLexicalSlots;
	if (
		unconfinedDynamicCode(context.facts) ||
		context.facts.closure.sourceClosure.kind !== "known" ||
		context.data.moduleLinks !== undefined ||
		entries === undefined
	)
		return [];
	const owned = evaluatorLexicalSlots(context).get(id);
	if (owned === undefined) return [];
	// Other functions may instantiate the TDZ, but cannot assign the binding.
	const writers = lexicalWriterIndex(program, entries);
	const reads = program.primaryReads;
	if (reads === undefined)
		return owned.filter((slot) => !writers.assignedElsewhere(slot, id));
	const local = program.primaryWorkingFunction!;
	if (
		local.id !== id &&
		(local.hasActiveEditor || program._primaryLocalFlowChanged(CORE_PROGRAM_FLOW_BODY))
	)
		throw new CorePrimaryOwnerOnly("global-slot-writer", String(id));
	return owned.filter((slot) => {
		const read = () => writers.assignedElsewhere(slot, id);
		const assigned = program._withPrimaryCommittedState(read);
		reads.record(
			"global-slot-writer",
			`${id}:${slot}`,
			() => read() === assigned,
			reads.journals ? { type: "global-slot-writer", fn: id, slot, assigned } : undefined,
		);
		return !assigned;
	});
}

/**
 * Every evaluator's private lexical slots, decided once before a batch opens editors.
 * A batch that only forwards loads and drops stores can keep using them: its edits
 * add no writer, so a slot private before stays private.
 */
export function coreEvaluatorPrivateSlotMap(
	program: CoreProgram,
	context: CoreCompilationContext,
): ReadonlyMap<CoreFunctionId, ReadonlySet<number>> {
	const slots = new Map<CoreFunctionId, ReadonlySet<number>>();
	for (const evaluator of evaluatorLexicalSlots(context).keys()) {
		const id = coreFunctionId(evaluator);
		if (!program.hasFunction(id)) continue;
		const own = coreEvaluatorPrivateSlots(program, context, id);
		if (own.length > 0) slots.set(id, new Set(own));
	}
	return slots;
}

/** Private lexical cells whose non-empty writers all belong to this evaluator. */
export function coreEvaluatorGlobalWrites(
	program: CoreProgram,
	context: CoreCompilationContext,
	fn: CoreFunctionStore,
	// Private slots decided before a batch of editors opened, whose edits add no stores.
	privateSlots?: ReadonlyMap<CoreFunctionId, ReadonlySet<number>>,
): ReadonlyMap<number, CoreModuleGlobalWrites> {
	const cells = new Map<
		number,
		{ stores: Array<GlobalWrite>; resets: Array<CoreInstructionId> }
	>();
	for (const slot of privateSlots?.get(fn.id) ??
		(privateSlots === undefined
			? coreEvaluatorPrivateSlots(program, context, fn.id)
			: []))
		cells.set(slot, { stores: [], resets: [] });
	if (cells.size === 0) return cells;
	for (const write of globalWrites(fn)) {
		const cell = cells.get(write.slot);
		if (cell === undefined) continue;
		if (write.empty) cell.resets.push(write.instruction);
		else cell.stores.push(write);
	}
	return cells;
}

/** A dominating value store must follow every explicit reset in the evaluator. */
export function coreModuleGlobalLoadInitialized(
	fn: CoreFunctionStore,
	control: CoreControlFlow,
	cell: CoreModuleGlobalWrites,
	load: CoreInstructionId,
): boolean {
	const precedes = (first: CoreInstructionId, second: CoreInstructionId): boolean => {
		const firstBlock = fn.instructionBlock(first);
		const secondBlock = fn.instructionBlock(second);
		if (firstBlock !== secondBlock)
			return control.instructionDominatesBlock(firstBlock, secondBlock);
		for (const instruction of fn.instructionIds(firstBlock)) {
			if (instruction === second) return false;
			if (instruction === first) return true;
		}
		return false;
	};
	return cell.stores.some(
		(store) =>
			precedes(store.instruction, load) &&
			cell.resets.every((reset) => precedes(reset, store.instruction)),
	);
}

/** Global slots an instruction other than a binding store reads or hands to the runtime. */
export function coreReferencedGlobalSlots(
	opcode: string,
	attributes: Readonly<Record<string, unknown>>,
): ReadonlyArray<number> {
	const slots: Array<number> = [];
	for (const key of ["index", "cacheSlot", "foreignSlot"])
		if (
			typeof attributes[key] === "number" &&
			(key !== "index" || opcode === "loadGlobal" || opcode === "loadGlobalIndex")
		)
			slots.push(attributes[key]);
	if (opcode === "createModuleNamespace" && Array.isArray(attributes.exports))
		for (const entry of attributes.exports as ReadonlyArray<unknown>)
			if (
				entry !== null &&
				typeof entry === "object" &&
				"slot" in entry &&
				typeof entry.slot === "number"
			)
				slots.push(entry.slot);
	return slots;
}

const readScans = new WeakMap<
	CoreFunctionStore,
	{ readonly bodyVersion: number; readonly slots: ReadonlyArray<number> }
>();

function globalSlotReads(fn: CoreFunctionStore): ReadonlyArray<number> {
	const bodyVersion = fn.hasActiveEditor ? undefined : fn.version("body");
	const cached = readScans.get(fn);
	if (bodyVersion !== undefined && cached?.bodyVersion === bodyVersion)
		return cached.slots;
	const slots: Array<number> = [];
	for (const instruction of fn.instructionIds()) {
		if (fn.instructionCode(instruction) < 0) continue;
		const opcode = fn.instructionOpcodeName(instruction);
		if (opcode !== "storeGlobal")
			slots.push(
				...coreReferencedGlobalSlots(opcode, fn.instructionAttributes(instruction)),
			);
	}
	if (bodyVersion !== undefined) readScans.set(fn, { bodyVersion, slots });
	return slots;
}

/**
 * Module binding slots that no instruction of `functions` reads. In a closed program
 * only Core instructions and host installers reach a module binding, so stores to one
 * of these write values no code can observe.
 */
export function coreUnreadModuleBindingSlots(
	program: CoreProgram,
	context: CoreCompilationContext,
	functions: Iterable<CoreFunctionId>,
	readSlots: (fn: CoreFunctionStore) => Iterable<number> = globalSlotReads,
): Set<number> {
	const unread = new Set(context.data.moduleBindingSlots ?? []);
	for (const { exports } of context.data.hostInstallCandidates)
		for (const { slot } of exports) unread.delete(slot);
	if (unread.size === 0) return unread;
	for (const id of functions)
		for (const slot of readSlots(program.function(id))) unread.delete(slot);
	return unread;
}

/** The stores of `fn` to slots in `unread`. */
export function coreUnreadModuleBindingStores(
	fn: CoreFunctionStore,
	unread: ReadonlySet<number>,
	candidates?: Iterable<CoreInstructionId>,
): Array<CoreInstructionId> {
	const stores: Array<CoreInstructionId> = [];
	if (unread.size === 0) return stores;
	for (const instruction of candidates ?? fn.instructionIds()) {
		if (candidates !== undefined && !fn.isInstructionLive(instruction)) continue;
		if (fn.instructionCode(instruction) !== Op.storeGlobal) continue;
		const slot = fn.instructionAttributes(instruction).index;
		if (typeof slot === "number" && unread.has(slot)) stores.push(instruction);
	}
	return stores;
}

/**
 * Whether a slot of a module initialization prefix holds a value whenever `fn` reads
 * it. The prefix stores every such slot before any code but its module's evaluation
 * body runs, and only instantiation stores the empty marker again, so any other
 * function reads them initialized, also when it assigns them.
 */
export function coreInitializedPrefixSlots(
	context: CoreCompilationContext,
	fn: CoreFunctionStore,
): (slot: number) => boolean {
	const initialized = coreInitializedGlobalSlotMembership(context);
	const evaluationBodies = context.data.esmEvaluationFunctionIndices;
	const runsBeforePrefix =
		evaluationBodies === undefined || evaluationBodies.includes(fn.id);
	let reset: ReadonlySet<number> | undefined;
	return (slot) => {
		if (!initialized.has(slot)) return false;
		reset ??= new Set(
			globalWrites(fn)
				.filter((write) => runsBeforePrefix || write.empty)
				.map((write) => write.slot),
		);
		return !reset.has(slot);
	};
}

/**
 * The dead-zone checks that are the only uses of a load of an initialized prefix slot,
 * such as the check before each assignment to it. They never throw and observe
 * nothing.
 */
function initializedSlotChecks(
	fn: CoreFunctionStore,
	load: CoreInstructionId,
	initialized: (slot: number) => boolean,
): ReadonlyArray<CoreInstructionId> | undefined {
	const slot = fn.instructionAttributes(load).index;
	if (
		fn.instructionCode(load) !== Op.loadGlobal ||
		typeof slot !== "number" ||
		fn.kernel.instructionResultCount(load) !== 1 ||
		!initialized(slot)
	)
		return undefined;
	const value = fn.kernel.resultAt(fn.kernel.instructionResultStart(load));
	if (fn.kernel.valueHandlerUseCount(value) !== 0) return undefined;
	const checks: Array<CoreInstructionId> = [];
	for (let use = fn.kernel.valueFirstUse(value); use >= 0; use = fn.kernel.useNext(use)) {
		if (fn.kernel.useLive(use) === 0) continue;
		const check = coreInstructionId(fn.kernel.useInstruction(use));
		if (
			fn.instructionCode(check) !== Op.throwIfTdz ||
			fn.kernel.instructionResultCount(check) !== 0
		)
			return undefined;
		checks.push(check);
	}
	return checks;
}

/**
 * The module bindings a namespace object is stored into, when storing is its only use.
 * Dropping it can leave its cache slot empty, which is safe while only the module's
 * namespace instructions read the slot: they create the object again, and nothing
 * observed this one. A slot shared with another image is excluded.
 */
function storedNamespaceTargets(
	fn: CoreFunctionStore,
	instruction: CoreInstructionId,
	sharedSlots: ReadonlySet<number>,
): ReadonlyArray<number> | undefined {
	const cacheSlot = fn.instructionAttributes(instruction).cacheSlot;
	if (typeof cacheSlot === "number" && sharedSlots.has(cacheSlot)) return undefined;
	const value = fn.kernel.resultAt(fn.kernel.instructionResultStart(instruction));
	if (fn.kernel.valueFirstHandlerUse(value) >= 0) return undefined;
	const targets: Array<number> = [];
	for (let use = fn.kernel.valueFirstUse(value); use >= 0; use = fn.kernel.useNext(use)) {
		const store = fn.kernel.useInstruction(use);
		const slot = fn.instructionAttributes(store).index;
		if (
			fn.instructionCode(store) !== Op.storeGlobal ||
			fn.kernel.useOperand(use) !== 0 ||
			typeof slot !== "number"
		)
			return undefined;
		targets.push(slot);
	}
	return targets;
}

/**
 * Drops the stores to module bindings nothing reads, so dead-code elimination can
 * remove the initializers that only fed them. A dead-zone check of an initialized
 * prefix slot reads nothing observable, so it goes with them instead of keeping the
 * binding read. So does a namespace object stored only into such bindings, which
 * also stops reading its exports.
 */
export function pruneUnreadModuleBindings(compilation: ConstructedCoreCompilation): void {
	const { program, context } = compilation;
	const probes = new Map<
		CoreFunctionId,
		Array<{
			readonly slot: number;
			readonly load: CoreInstructionId;
			readonly checks: ReadonlyArray<CoreInstructionId>;
		}>
	>();
	const namespaces: Array<{
		readonly function: CoreFunctionId;
		readonly instruction: CoreInstructionId;
		readonly targets: ReadonlyArray<number>;
		readonly slots: ReadonlyArray<number>;
		live: boolean;
	}> = [];
	const sharedSlots =
		context.data.moduleLinks === undefined
			? new Set(
					(context.data.sourceBuiltinProviders ?? []).flatMap((provider) =>
						provider.state.map((entry) => entry.slot),
					),
				)
			: undefined;
	const unread = coreUnreadModuleBindingSlots(
		program,
		context,
		program.functionIds(),
		(fn) => {
			const initialized = coreInitializedPrefixSlots(context, fn);
			const slots: Array<number> = [];
			for (const instruction of fn.instructionIds()) {
				if (fn.instructionCode(instruction) < 0) continue;
				const opcode = fn.instructionOpcodeName(instruction);
				if (opcode === "storeGlobal") continue;
				const targets =
					sharedSlots !== undefined && opcode === "createModuleNamespace"
						? storedNamespaceTargets(fn, instruction, sharedSlots)
						: undefined;
				if (targets !== undefined) {
					namespaces.push({
						function: fn.id,
						instruction,
						targets,
						slots: coreReferencedGlobalSlots(
							opcode,
							fn.instructionAttributes(instruction),
						),
						live: false,
					});
					continue;
				}
				const checks = initializedSlotChecks(fn, instruction, initialized);
				if (checks === undefined) {
					slots.push(
						...coreReferencedGlobalSlots(opcode, fn.instructionAttributes(instruction)),
					);
					continue;
				}
				const own = probes.get(fn.id) ?? [];
				own.push({
					slot: fn.instructionAttributes(instruction).index as number,
					load: instruction,
					checks,
				});
				probes.set(fn.id, own);
			}
			return slots;
		},
	);
	// A namespace stored into a read binding reads every export, which can make another
	// namespace's binding read in turn.
	for (let changed = true; changed;) {
		changed = false;
		for (const namespace of namespaces) {
			if (namespace.live || namespace.targets.every((slot) => unread.has(slot))) continue;
			namespace.live = true;
			changed = true;
			for (const slot of namespace.slots) unread.delete(slot);
		}
	}
	if (unread.size === 0 && namespaces.every((namespace) => namespace.live)) return;
	for (const id of program.functionIds()) {
		const stores = coreUnreadModuleBindingStores(program.function(id), unread);
		const checked = (probes.get(id) ?? []).filter((probe) => unread.has(probe.slot));
		const unused = namespaces.filter(
			(namespace) => namespace.function === id && !namespace.live,
		);
		if (stores.length === 0 && checked.length === 0 && unused.length === 0) continue;
		const editor = CoreEditor.open(program, id);
		for (const store of stores) editor.removeInstruction(store);
		for (const { instruction } of unused) editor.removeInstruction(instruction);
		for (const { load, checks } of checked) {
			for (const check of checks) editor.removeInstruction(check);
			editor.removeInstruction(load);
		}
		editor.commit();
	}
}

/** How a program reads and assigns its global slots, from each function's cached scans. */
export interface CoreGlobalSlotUses {
	/** Instructions that read each slot or hand it to the runtime. */
	readonly reads: ReadonlyMap<number, number>;
	/** The values each slot is assigned, besides its dead-zone marker. */
	readonly writes: ReadonlyMap<
		number,
		ReadonlyArray<{ readonly function: CoreFunctionId; readonly value: CoreValueId }>
	>;
}

export function coreGlobalSlotUses(program: CoreProgram): CoreGlobalSlotUses {
	const reads = new Map<number, number>();
	const writes = new Map<
		number,
		Array<{ function: CoreFunctionId; value: CoreValueId }>
	>();
	for (const id of program.functionIds()) {
		const fn = program.function(id);
		for (const slot of globalSlotReads(fn)) reads.set(slot, (reads.get(slot) ?? 0) + 1);
		for (const write of globalWrites(fn)) {
			if (write.empty) continue;
			const values = writes.get(write.slot) ?? [];
			values.push({ function: id, value: write.value });
			writes.set(write.slot, values);
		}
	}
	return { reads, writes };
}

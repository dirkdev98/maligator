import type { StaticDescription } from "../shared/static-values.ts";
import type { CoreAnalysisDefinition } from "./core-analysis-manager.ts";
import { coreReadsGlobalBindingInitialized } from "./core-compilation.ts";
import type { CoreCompilationContext } from "./core-compilation.ts";
import type { CoreControlFlow } from "./core-ir-control-flow.ts";
import { coreInstructionId, coreOpcodeId } from "./core-ir.ts";
import type {
	CoreFunctionId,
	CoreInstructionId,
	CoreOpcodeId,
	CoreValueId,
} from "./core-ir.ts";
import * as Op from "./core-opcode-ids.ts";
import { CorePrimaryOwnerOnly } from "./core-primary-reads.ts";
import { CORE_STATIC_CELL_BUDGET } from "./core-primary-trace.ts";
import type {
	CorePrimaryTrace,
	CoreStaticCellQueryResult,
} from "./core-primary-trace.ts";
import type { CoreStaticValue, CoreStaticValueAnalysis } from "./core-static-values.ts";
import type { CoreFunctionStore, CoreProgram } from "./core-store.ts";
import {
	CORE_PROGRAM_FLOW_BODY,
	CORE_PROGRAM_FLOW_CFG,
	CORE_PROGRAM_FLOW_EXCEPTION,
	CORE_PROGRAM_FLOW_MEMORY,
} from "./core-store.ts";

// Result bounds and lowering hints cannot change descriptors, aliases, or initialization order.
const CELL_PROOF_CHANGES =
	CORE_PROGRAM_FLOW_BODY |
	CORE_PROGRAM_FLOW_CFG |
	CORE_PROGRAM_FLOW_EXCEPTION |
	CORE_PROGRAM_FLOW_MEMORY;

interface CellAccess {
	readonly function: CoreFunctionId;
	readonly instruction: CoreInstructionId;
	readonly value: CoreValueId;
	readonly write: boolean;
}
interface CellReads {
	readonly reads: ReadonlyArray<Pick<CellAccess, "function" | "instruction">> | undefined;
	readonly visits: number;
	readonly exhausted: boolean;
	charged?: boolean;
}
interface CellReadKeys {
	readonly keys: ReadonlySet<string>;
	// A computed key may name any own property, or none.
	readonly computed: boolean;
}
function immutablePrimitive(fact: CoreStaticValue): boolean {
	return (
		fact.state === "immutable-value" &&
		["undefined", "null", "boolean", "number", "string", "bigint", "symbol"].includes(
			fact.brand,
		)
	);
}
// What `#stored` hands every reader of a proved fact, as comparable text: the writer's
// SSA ids and allocation bindings never reach a reader.
function answerText(fact: CoreStaticValue): string {
	const symbolIdentity =
		fact.brand === "symbol" &&
		(fact.identity?.kind === "intrinsic" || fact.identity?.kind === "symbol-registry");
	return JSON.stringify(
		{
			...fact,
			value: undefined,
			discriminator: undefined,
			identity: symbolIdentity
				? fact.identity
				: fact.identity !== undefined || fact.brand === "symbol"
					? "cell"
					: undefined,
			state: fact.state === "immutable-value" ? "immutable-value" : "stored-instance",
			construction: undefined,
			privateUntilObservation: undefined,
			operands: undefined,
			allocationIdentities: undefined,
		},
		(_, value: unknown) => (typeof value === "bigint" ? `${value}n` : value),
	);
}
function cellKey(
	fn: CoreFunctionStore,
	instruction: CoreInstructionId,
	opcode = fn.instructionOpcode(instruction) | 0,
): string | undefined {
	if (opcode === Op.loadGlobal || opcode === Op.storeGlobal) {
		const attributes = fn.instructionAttributes(instruction);
		return `global:${attributes.index as number}`;
	}
	if (opcode === Op.loadCaptured || opcode === Op.storeCaptured) {
		const attributes = fn.instructionAttributes(instruction);
		return `captured:${attributes.functionIndex as number}:${attributes.index as number}`;
	}
	return undefined;
}

// Every opcode that rebinds a scope or that `cellKey` names.
const CELL_SCAN_OPCODES: ReadonlyArray<CoreOpcodeId> = [
	Op.envPush,
	Op.envCopy,
	Op.loadGlobal,
	Op.storeGlobal,
	Op.loadCaptured,
	Op.storeCaptured,
].map(coreOpcodeId);

function hasInitializationCheck(
	fn: CoreFunctionStore,
	load: CoreInstructionId,
	value: CoreValueId,
	consumer: CoreInstructionId,
): boolean {
	if (load === consumer || fn.instructionBlock(load) !== fn.instructionBlock(consumer))
		return false;
	for (
		let instruction = fn.instructionNext(load);
		instruction !== undefined && instruction !== consumer;
		instruction = fn.instructionNext(instruction)
	) {
		if (
			fn.instructionCode(instruction) === Op.throwIfTdz &&
			fn.kernel.operandAt(fn.kernel.instructionOperandStart(instruction)) === value
		)
			return true;
	}
	return false;
}

/** Options of a private index, which the primary trace's stale-answer probe owns. */
export interface CoreStaticCellIndexOptions {
	/** Each shared visit budget; the probe's index never refuses work. */
	readonly budget: number;
	/** Whether the program's primary trace records this index's queries and refreshes. */
	readonly traced: boolean;
}

export class CoreStaticCellIndex {
	readonly #program: CoreProgram;
	readonly #budget: number;
	readonly #traced: boolean;
	readonly #closed: Set<string>;
	readonly #initialized: ReadonlySet<string>;
	readonly #initializedReads: ReadonlySet<string>;
	readonly #context: CoreCompilationContext;
	readonly #functions = new Map<CoreFunctionId, Map<string, Array<CellAccess>>>();
	readonly #reboundScopes = new Map<CoreFunctionId, ReadonlySet<number>>();
	readonly #cells = new Map<string, Map<CoreFunctionId, Array<CellAccess>>>();
	readonly #facts = new Map<
		string,
		{ fact: CoreStaticValue; write: CellAccess } | undefined
	>();
	readonly #prechecks = new Map<string, CellReads>();
	readonly #properties = new Map<string, Map<string, CoreStaticValue>>();
	#precheckWork = 0;
	// Counted for the primary trace: a refusal leaves the work counter unchanged.
	#precheckRefusals = 0;
	#revision = -1;
	#proofRevision: object = {};
	#dataVersion = -1;
	#proofWork = 0;
	constructor(
		program: CoreProgram,
		context: CoreCompilationContext,
		options: CoreStaticCellIndexOptions = {
			budget: CORE_STATIC_CELL_BUDGET,
			traced: true,
		},
	) {
		this.#program = program;
		this.#context = context;
		this.#budget = options.budget;
		this.#traced = options.traced;
		this.#closed = new Set([
			...context.data.singleAssignmentGlobalSlots.map((slot) => `global:${slot}`),
			...context.data.sourceImmutableCapturedSlots.map(
				(slot) => `captured:${slot.owner}:${slot.index}`,
			),
		]);
		this.#initialized = new Set(
			(context.data.initializedModuleGlobalSlots ?? []).map((slot) => `global:${slot}`),
		);
		this.#initializedReads = new Set(
			(context.data.initializedCapturedReads ?? []).map(
				(read) => `${read.function}:captured:${read.owner}:${read.index}`,
			),
		);
	}
	get revision(): object {
		if (this.#traced && this.#program.primaryReads !== undefined)
			return this.#projectRevision();
		this.#refresh();
		return this.#proofRevision;
	}

	#projectRevision(): object {
		const program = this.#program;
		const reads = program.primaryReads!;
		if (
			program._primaryLocalFlowChanged(CELL_PROOF_CHANGES) ||
			program.programVersion("data") !== program.primaryCommittedDataVersion
		)
			throw new CorePrimaryOwnerOnly("static-cell-local-edit", "proof revision");
		if (!reads.has("static-cell-revision", "memo")) {
			const revision = this.#revision;
			const proofRevision = this.#proofRevision;
			const dataVersion = this.#dataVersion;
			const isCurrent = () =>
				revision >= 0 &&
				proofRevision === this.#proofRevision &&
				dataVersion === program.primaryCommittedDataVersion &&
				!program._primaryCommittedFlowChangedSince(revision, CELL_PROOF_CHANGES);
			if (!isCurrent())
				throw new CorePrimaryOwnerOnly("static-cell-refresh", "proof revision");
			reads.record("static-cell-revision", "memo", isCurrent);
		}
		return this.#proofRevision;
	}
	#trace(): CorePrimaryTrace | undefined {
		return this.#traced ? this.#program.primaryTrace : undefined;
	}
	contains(fn: CoreFunctionStore, load: CoreInstructionId): boolean {
		const key = cellKey(fn, load);
		if (key !== undefined && this.#closed.has(key)) return true;
		// Callers ask before querying, so this is where reads are rejected locally.
		this.#trace()?.localQuery();
		return false;
	}
	#refresh(): void {
		if (
			this.#revision === this.#program.programFlowRevision &&
			this.#dataVersion === this.#program.programVersion("data")
		)
			return;
		const dirty = new Set<CoreFunctionId>();
		if (this.#revision < 0) for (const fn of this.#program.functionIds()) dirty.add(fn);
		else
			for (
				let revision = this.#revision;
				revision < this.#program.programFlowRevision;
				revision++
			)
				if ((this.#program.programFlowDomainMaskAt(revision) & CELL_PROOF_CHANGES) !== 0)
					dirty.add(this.#program.programFlowFunctionAt(revision));
		const dataVersion = this.#program.programVersion("data");
		const dataChanged = this.#dataVersion !== dataVersion;
		this.#revision = this.#program.programFlowRevision;
		if (dirty.size === 0 && !dataChanged) return;
		const trace = this.#trace();
		const startedAt = trace === undefined ? 0 : trace.enterShared();
		const cleared = {
			facts: this.#facts.size,
			prechecks: this.#prechecks.size,
			properties: this.#properties.size,
		};
		this.#dataVersion = dataVersion;
		this.#forget();
		let rescanned = 0;
		for (const functionId of dirty) {
			for (const key of this.#functions.get(functionId)?.keys() ?? [])
				this.#cells.get(key)?.delete(functionId);
			this.#functions.delete(functionId);
			this.#reboundScopes.delete(functionId);
			if (!this.#program.hasFunction(functionId)) continue;
			rescanned++;
			const fn = this.#program.function(functionId),
				found = new Map<string, Array<CellAccess>>();
			let reboundScopes: Set<number> | undefined;
			for (const instruction of fn.opcodeSites().instructions(CELL_SCAN_OPCODES)) {
				const opcode = fn.kernel.instructionOpcode(instruction) | 0;
				if (opcode === Op.envPush || opcode === Op.envCopy)
					(reboundScopes ??= new Set()).add(
						fn.instructionAttributes(instruction).scopeId as number,
					);
				const key = cellKey(fn, instruction, opcode);
				if (key === undefined || !this.#closed.has(key)) continue;
				const write = opcode === Op.storeGlobal || opcode === Op.storeCaptured;
				const value = write
					? fn.kernel.operandAt(fn.kernel.instructionOperandStart(instruction))
					: fn.kernel.resultAt(fn.kernel.instructionResultStart(instruction));
				if (
					write &&
					fn.kernel.valueDefinitionKind(value) === 1 &&
					fn.instructionOpcode(
						coreInstructionId(fn.kernel.valueDefinitionOwner(value)),
					) === Op.createEmpty
				)
					continue;
				const accesses = found.get(key) ?? [];
				accesses.push({ function: functionId, instruction, value, write });
				found.set(key, accesses);
			}
			if (reboundScopes !== undefined) this.#reboundScopes.set(functionId, reboundScopes);
			this.#functions.set(functionId, found);
			for (const [key, accesses] of found) {
				const cell = this.#cells.get(key) ?? new Map<CoreFunctionId, Array<CellAccess>>();
				cell.set(functionId, accesses);
				this.#cells.set(key, cell);
			}
		}
		trace?.refresh(startedAt, { dirty: [...dirty], dataChanged, cleared, rescanned });
	}
	query(
		fn: CoreFunctionStore,
		load: CoreInstructionId,
		value: CoreValueId,
		consumer: CoreInstructionId,
		getAnalysis: (fn: CoreFunctionId) => CoreStaticValueAnalysis,
		control: () => CoreControlFlow,
		requestedKey?: string,
	): CoreStaticValue | undefined {
		if (this.#traced && this.#program.primaryReads !== undefined)
			return this.#query(
				fn,
				load,
				value,
				consumer,
				getAnalysis,
				control,
				requestedKey,
				true,
			);
		const trace = this.#trace();
		return trace === undefined
			? this.#query(fn, load, value, consumer, getAnalysis, control, requestedKey)
			: this.#tracedQuery(
					trace,
					fn,
					load,
					value,
					consumer,
					getAnalysis,
					control,
					requestedKey,
				);
	}
	// Classifies the answer from the memo tables and budgets around an unchanged query.
	#tracedQuery(
		trace: CorePrimaryTrace,
		fn: CoreFunctionStore,
		load: CoreInstructionId,
		value: CoreValueId,
		consumer: CoreInstructionId,
		getAnalysis: (fn: CoreFunctionId) => CoreStaticValueAnalysis,
		control: () => CoreControlFlow,
		requestedKey: string | undefined,
	): CoreStaticValue | undefined {
		const key = cellKey(fn, load);
		if (key === undefined || !this.#closed.has(key)) {
			trace.localQuery();
			return undefined;
		}
		const startedAt = trace.enterShared();
		this.#refresh();
		const proofBefore = this.#proofWork,
			precheckBefore = this.#precheckWork,
			refusalsBefore = this.#precheckRefusals,
			factsBefore = this.#facts.size,
			prechecksBefore = this.#prechecks.size,
			propertiesBefore = this.#properties.size,
			hadFacts = this.#facts.has(key),
			hadProperties = this.#properties.has(key);
		const analyzed: Array<CoreFunctionId> = [];
		const result = this.#query(
			fn,
			load,
			value,
			consumer,
			(functionId) => {
				if (!analyzed.includes(functionId)) analyzed.push(functionId);
				return getAnalysis(functionId);
			},
			control,
			requestedKey,
		);
		const precheckRefused = this.#precheckRefusals !== refusalsBefore;
		let answer: Exclude<CoreStaticCellQueryResult, "memo-hit">;
		if (proofBefore >= this.#budget) answer = "denied-proof-budget";
		else if (result !== undefined) answer = "proved";
		else if (this.#facts.get(key) !== undefined || !this.#facts.has(key))
			answer = "tdz-reject";
		else if (this.#proofWork > this.#budget && proofBefore <= this.#budget)
			answer = "denied-proof-budget";
		else if (
			precheckRefused ||
			(this.#precheckWork > this.#budget && precheckBefore <= this.#budget)
		)
			answer = "denied-precheck-budget";
		else answer = "absent";
		const computed =
			(!hadFacts && this.#facts.has(key)) ||
			(requestedKey !== undefined && !hadProperties && this.#properties.has(key)) ||
			(answer === "tdz-reject" && !this.#facts.has(key));
		const writers: Array<CoreFunctionId> = [];
		const readers: Array<CoreFunctionId> = [];
		for (const [functionId, accesses] of this.#cells.get(key) ?? []) {
			if (accesses.some((access) => access.write)) writers.push(functionId);
			if (accesses.some((access) => !access.write)) readers.push(functionId);
		}
		trace.query(startedAt, {
			op: requestedKey === undefined ? "cell" : "property",
			key,
			requested: requestedKey,
			result: computed || answer === "denied-proof-budget" ? answer : "memo-hit",
			answer,
			writers,
			readers,
			analyzed,
			revision: this.#revision,
			dataVersion: this.#dataVersion,
			proof: [proofBefore, this.#proofWork],
			precheck: [precheckBefore, this.#precheckWork],
			precheckRefused,
			memo: {
				facts: this.#facts.size - factsBefore,
				prechecks: this.#prechecks.size - prechecksBefore,
				properties: this.#properties.size - propertiesBefore,
			},
		});
		return result;
	}
	#query(
		fn: CoreFunctionStore,
		load: CoreInstructionId,
		value: CoreValueId,
		consumer: CoreInstructionId,
		getAnalysis: (fn: CoreFunctionId) => CoreStaticValueAnalysis,
		control: () => CoreControlFlow,
		requestedKey: string | undefined,
		projected = false,
	): CoreStaticValue | undefined {
		const key = cellKey(fn, load);
		if (key === undefined || !this.#closed.has(key)) return undefined;
		if (projected) this.#projectRevision();
		else this.#refresh();
		const denied = this.#proofWork >= this.#budget;
		const reads = projected ? this.#program.primaryReads! : undefined;
		const query = projected
			? JSON.stringify([key, requestedKey ?? null, fn.id, load, value, consumer])
			: "";
		reads?.record(
			"static-cell-budget",
			"proof-visit-limit",
			() => this.#proofWork >= this.#budget === denied,
		);
		if (denied) {
			reads?.record("static-cell", query, () => true);
			return undefined;
		}

		const initializedBeforeRead = (): boolean =>
			(this.#initialized.has(key) &&
				!(
					this.#cells
						.get(key)
						?.get(fn.id)
						?.some((access) => access.write) ?? false
				)) ||
			this.#initializedReads.has(`${fn.id}:${key}`) ||
			(fn.instructionOpcode(load) === Op.loadGlobal &&
				coreReadsGlobalBindingInitialized(
					this.#context,
					fn.id,
					fn.metadata.sourcePath,
					fn.instructionAttributes(load).index as number,
				)) ||
			hasInitializationCheck(fn, load, value, consumer);
		let checkedInitialization: boolean | undefined;
		if (requestedKey !== undefined && this.#facts.get(key) === undefined) {
			checkedInitialization = initializedBeforeRead();
			if (checkedInitialization) {
				const properties = this.#properties.get(key);
				if (projected && properties === undefined)
					throw new CorePrimaryOwnerOnly("static-cell-memo-miss", query);
				const property =
					properties === undefined
						? this.#property(key, requestedKey, getAnalysis)
						: properties.get(requestedKey);
				if (projected)
					reads!.record(
						"static-cell",
						`property:${query}`,
						() => this.#properties.get(key) === properties,
					);
				if (property !== undefined) return this.#stored(property, fn, load, value, key);
			}
		}
		if (!this.#facts.has(key)) {
			const accesses = [...(this.#cells.get(key)?.values() ?? [])].flat(),
				writes = accesses.filter((access) => access.write);
			if (writes.length === 1 && writes[0]!.function !== fn.id) {
				checkedInitialization = initializedBeforeRead();
				// A different activation's initializer cannot prove this read has left the TDZ.
				if (!checkedInitialization) {
					if (reads !== undefined) this.#recordProjectedFact(key, query);
					return undefined;
				}
			}
			if (projected) throw new CorePrimaryOwnerOnly("static-cell-memo-miss", query);
			this.#prove(key, accesses, writes, getAnalysis);
		}
		if (reads !== undefined) this.#recordProjectedFact(key, query);
		const proof = this.#facts.get(key);
		if (proof === undefined) return undefined;
		const source = proof.fact;
		let initialized = false;
		if (immutablePrimitive(source) && proof.write.function === fn.id) {
			const writeBlock = fn.instructionBlock(proof.write.instruction);
			const loadBlock = fn.instructionBlock(load);
			if (writeBlock !== loadBlock)
				initialized = control().instructionDominatesBlock(writeBlock, loadBlock);
			else
				for (const instruction of fn.instructionIds(loadBlock)) {
					if (instruction === load) break;
					if (instruction === proof.write.instruction) {
						initialized = true;
						break;
					}
				}
		}
		if (!initialized) initialized = checkedInitialization ?? initializedBeforeRead();
		if (!initialized) return undefined;
		return this.#stored(source, fn, load, value, key);
	}
	#recordProjectedFact(key: string, query: string): void {
		const fact = this.#facts.get(key);
		const present = this.#facts.has(key);
		this.#program.primaryReads!.record(
			"static-cell",
			query,
			() => this.#facts.has(key) === present && this.#facts.get(key) === fact,
		);
	}

	// Memoizes the reader-independent proof of `key`: its single write's fact, if every
	// access only reads data from it.
	#prove(
		key: string,
		accesses: ReadonlyArray<CellAccess>,
		writes: ReadonlyArray<CellAccess>,
		getAnalysis: (fn: CoreFunctionId) => CoreStaticValueAnalysis,
	): void {
		this.#facts.set(key, undefined);
		if (writes.length !== 1) return;
		const write = writes[0]!,
			analysis = getAnalysis(write.function);
		const precheck = this.#precheck(key, accesses, write);
		if (precheck !== undefined && precheck.reads === undefined) return;
		const fact = analysis.queryAt(write.value, write.instruction);
		if (
			fact.kind === "known" &&
			fact.operands.length === 0 &&
			(fact.allocationIdentities?.length ?? 0) === 0 &&
			this.#readOnly(accesses, write, fact, getAnalysis, precheck)
		)
			this.#facts.set(key, { fact, write });
	}
	#forget(): void {
		this.#proofRevision = {};
		this.#facts.clear();
		this.#prechecks.clear();
		this.#properties.clear();
	}
	/** Closed cells `functionId` loads or stores in its current body. */
	keysOf(functionId: CoreFunctionId): ReadonlyArray<string> {
		this.#refresh();
		return [...(this.#functions.get(functionId)?.keys() ?? [])];
	}
	/** Functions that store to closed cell `key`. */
	writersOf(key: string): ReadonlyArray<CoreFunctionId> {
		this.#refresh();
		const writers: Array<CoreFunctionId> = [];
		for (const [functionId, accesses] of this.#cells.get(key) ?? [])
			if (accesses.some((access) => access.write)) writers.push(functionId);
		return writers;
	}
	/** The function whose closure the single write of closed cell `key` stores, if any. */
	writtenFunction(key: string): CoreFunctionId | undefined {
		this.#refresh();
		let found: CoreFunctionId | undefined;
		for (const [functionId, accesses] of this.#cells.get(key) ?? [])
			for (const access of accesses) {
				if (!access.write) continue;
				if (found !== undefined) return undefined;
				const fn = this.#program.function(functionId);
				if (fn.kernel.valueDefinitionKind(access.value) !== 1) return undefined;
				const definition = coreInstructionId(
					fn.kernel.valueDefinitionOwner(access.value),
				);
				if (fn.instructionOpcode(definition) !== Op.createFunction) return undefined;
				const target = fn.instructionAttributes(definition).functionIndex;
				if (
					typeof target !== "number" ||
					target < 0 ||
					!this.#program.hasFunction(target as CoreFunctionId)
				)
					return undefined;
				found = target as CoreFunctionId;
			}
		return found;
	}
	/**
	 * Everything about closed cell `key` that a query passes to a reader beyond the
	 * reader's own body: who writes it, the proved fact or its absence, and the property
	 * facts a reader can request, which the keys its readers load bound. Two states with
	 * the same text give every reader the same answer while no budget binds. `without`
	 * leaves one function's accesses out, as before that function touched the cell.
	 */
	sharedAnswer(
		key: string,
		getAnalysis: (fn: CoreFunctionId) => CoreStaticValueAnalysis,
		without?: CoreFunctionId,
	): string {
		this.#refresh();
		const cell = this.#cells.get(key);
		const detached = without === undefined ? undefined : cell?.get(without);
		if (detached !== undefined) {
			cell!.delete(without!);
			this.#forget();
		}
		try {
			const accesses = [...(cell?.values() ?? [])].flat(),
				writes = accesses.filter((access) => access.write);
			if (writes.length !== 1) return `${writes.length} writes`;
			const writer = `writer ${writes[0]!.function}`;
			if (!this.#facts.has(key)) this.#prove(key, accesses, writes, getAnalysis);
			const proof = this.#facts.get(key);
			if (proof !== undefined) return `${writer}; fact ${answerText(proof.fact)}`;
			const properties = this.#propertyMap(key, undefined, getAnalysis);
			let text = `${writer}; absent`;
			for (const property of [...properties.keys()].sort())
				text += `; ${property} ${answerText(properties.get(property)!)}`;
			return text;
		} finally {
			if (detached !== undefined) {
				cell!.set(without!, detached);
				this.#forget();
			}
		}
	}
	#stored(
		source: CoreStaticValue,
		fn: CoreFunctionStore,
		load: CoreInstructionId,
		value: CoreValueId,
		key: string,
	): CoreStaticValue {
		const owner = fn.instructionAttributes(load).functionIndex;
		// A loop can replace its captured environment within the reader's activation.
		const stableCell =
			typeof owner !== "number" || !this.#reboundScopes.get(fn.id)?.has(owner);
		return {
			...source,
			value,
			// A producer's SSA discriminator has no meaning in the reader's function.
			discriminator: undefined,
			identity:
				source.brand === "symbol" &&
				(source.identity?.kind === "intrinsic" ||
					source.identity?.kind === "symbol-registry")
					? source.identity
					: stableCell && (source.identity !== undefined || source.brand === "symbol")
						? { kind: "private-cell", function: fn.id, key }
						: undefined,
			state: source.state === "immutable-value" ? "immutable-value" : "stored-instance",
			construction: undefined,
			privateUntilObservation: false,
			operands: [],
			allocationIdentities: [],
		};
	}
	#allocation(write: CellAccess): boolean {
		const fn = this.#program.function(write.function);
		if (fn.kernel.valueDefinitionKind(write.value) !== 1) return false;
		const instruction = coreInstructionId(fn.kernel.valueDefinitionOwner(write.value));
		const opcode = fn.instructionOpcodeName(instruction);
		if (opcode === "instantiateLiteralTemplate") {
			const tag =
				this.#program.literalTemplateData[
					fn.instructionAttributes(instruction).templateOffset as number
				];
			return tag === 8 || tag === 9;
		}
		return [
			"createObject",
			"createObjectShaped",
			"createObjectWithStaticKeys",
			"createArray",
		].includes(opcode);
	}
	#precheck(
		key: string,
		accesses: ReadonlyArray<CellAccess>,
		write: CellAccess,
	): CellReads | undefined {
		const cached = this.#prechecks.get(key);
		if (cached !== undefined) return cached;
		// Primitive cells can escape safely; only definite allocations may be rejected early.
		if (!this.#allocation(write)) return undefined;
		if (this.#precheckWork >= this.#budget) {
			this.#precheckRefusals++;
			return undefined;
		}
		const result = this.#scanReads(accesses, write, this.#budget - this.#precheckWork);
		this.#precheckWork += result.visits;
		if (result.exhausted) return undefined;
		this.#prechecks.set(key, result);
		return result;
	}
	#charge(reads: CellReads): boolean {
		if (!reads.charged) {
			this.#proofWork += reads.visits;
			reads.charged = true;
		}
		return !reads.exhausted && this.#proofWork <= this.#budget;
	}
	#property(
		key: string,
		requestedKey: string,
		getAnalysis: (fn: CoreFunctionId) => CoreStaticValueAnalysis,
	): CoreStaticValue | undefined {
		return this.#propertyMap(key, requestedKey, getAnalysis).get(requestedKey);
	}
	// The first request fixes the map for the revision: its key joins the readers' keys.
	#propertyMap(
		key: string,
		requestedKey: string | undefined,
		getAnalysis: (fn: CoreFunctionId) => CoreStaticValueAnalysis,
	): ReadonlyMap<string, CoreStaticValue> {
		const cached = this.#properties.get(key);
		if (cached !== undefined) return cached;
		const properties = new Map<string, CoreStaticValue>();
		this.#properties.set(key, properties);
		const accesses = [...(this.#cells.get(key)?.values() ?? [])].flat();
		const writes = accesses.filter((access) => access.write);
		if (writes.length !== 1) return properties;
		const write = writes[0]!;
		const precheck = this.#precheck(key, accesses, write);
		// Reads in the initializer activation may predate the final descriptors or expose aliases.
		if (
			precheck?.reads === undefined ||
			precheck.reads.some((read) => read.function === write.function)
		)
			return properties;
		const reads = this.#readKeys(precheck, getAnalysis);
		const analysis = getAnalysis(write.function);
		const pending = new Map<string, CoreStaticValue>();
		const demanded = new Set(reads.keys);
		if (requestedKey !== undefined) demanded.add(requestedKey);
		for (const property of demanded) {
			const fact = this.#constantField(analysis, write, property);
			if (fact !== undefined) pending.set(property, fact);
		}
		// Every demanded projection carries the complete descriptor metadata.
		const [projected] = pending.values();
		if (
			projected === undefined ||
			!this.#readsOnlyData(
				this.#program.staticDescriptions.description(projected.description),
				reads,
			) ||
			!this.#charge(precheck)
		)
			return properties;
		for (const [property, fact] of pending) properties.set(property, fact);
		return properties;
	}
	// Proves one field on its own: a sibling holding an object blocks only its own proof.
	#constantField(
		analysis: CoreStaticValueAnalysis,
		write: CellAccess,
		property: string,
	): CoreStaticValue | undefined {
		const selected = analysis.queryPropertyAt(write.value, property, write.instruction);
		// Property-result uses need no alias walk only when they cannot expose an object.
		if (
			selected?.member.kind !== "constant" ||
			analysis.descriptionConstant(selected.member.description) === undefined
		)
			return undefined;
		analysis.verifyProperty(selected, write.instruction);
		const fact = analysis.queryAt(write.value, write.instruction, { property });
		if (
			fact.kind !== "known" ||
			fact.identity?.kind !== "fresh-per-evaluation" ||
			fact.identity.function !== write.function ||
			fact.identity.value !== write.value
		)
			return undefined;
		const summary = this.#program.staticDescriptions.summary(fact.description);
		return summary.operandSlots.length === 0 && summary.identitySlots.length === 0
			? fact
			: undefined;
	}
	#readOnly(
		accesses: ReadonlyArray<CellAccess>,
		write: CellAccess,
		fact: CoreStaticValue,
		getAnalysis: (fn: CoreFunctionId) => CoreStaticValueAnalysis,
		precheck?: CellReads,
	): boolean {
		if (immutablePrimitive(fact)) return true;
		const description = this.#program.staticDescriptions.description(fact.description);
		const root =
			fact.identity?.kind === "fresh-per-evaluation" &&
			fact.identity.function === write.function
				? fact.identity.value
				: write.value;
		const reads =
			precheck ?? this.#scanReads(accesses, write, this.#budget - this.#proofWork, root);
		if (!this.#charge(reads) || reads.reads === undefined) return false;
		return this.#readsOnlyData(description, this.#readKeys(reads, getAnalysis));
	}
	// A read runs code only through an accessor, which receives the record as its receiver.
	#readsOnlyData(description: StaticDescription, reads: CellReadKeys): boolean {
		if (reads.keys.size === 0 && !reads.computed) return true;
		if (description.kind !== "object" && description.kind !== "array") return false;
		const prototype = description.prototype;
		// A missed key continues to the prototype. Locked Object.prototype and Array.prototype
		// hold no accessor that writes its receiver.
		if (
			this.#context.facts.world.primordialPolicy === "locked" &&
			description.ownKeysComplete !== false &&
			description.properties.every((property) => property.descriptor.kind === "data") &&
			(prototype.kind === "null" ||
				(prototype.kind === "intrinsic" &&
					(prototype.id === "Object.prototype" || prototype.id === "Array.prototype")))
		)
			return true;
		return (
			!reads.computed &&
			[...reads.keys].every(
				(key) =>
					(description.kind === "array" && key === "length") ||
					description.properties.some(
						(property) => property.key === key && property.descriptor.kind === "data",
					),
			)
		);
	}
	#readKeys(
		reads: CellReads,
		getAnalysis: (fn: CoreFunctionId) => CoreStaticValueAnalysis,
	): CellReadKeys {
		const keys = new Set<string>();
		let computed = false;
		for (const read of reads.reads ?? []) {
			const fn = this.#program.function(read.function),
				instruction = read.instruction;
			const analysis = getAnalysis(fn.id);
			const isStatic = fn.instructionOpcode(instruction) === Op.loadPropertyStatic;
			const constant = isStatic
				? undefined
				: analysis.constant(
						fn.kernel.operandAt(fn.kernel.instructionOperandStart(instruction) + 1),
					);
			const key = isStatic
				? analysis.string(fn.instructionAttributes(instruction).stringIndex as number)
				: constant === undefined
					? undefined
					: constant.kind === "undefined"
						? "undefined"
						: String(constant.value);
			if (key === undefined) computed = true;
			else keys.add(key);
		}
		return { keys, computed };
	}
	#scanReads(
		accesses: ReadonlyArray<CellAccess>,
		write: CellAccess,
		limit: number,
		root = write.value,
	): CellReads {
		const reads: Array<Pick<CellAccess, "function" | "instruction">> = [];
		let visits = 0;
		const rejected = (exhausted = false): CellReads => ({
			reads: undefined,
			visits,
			exhausted,
		});

		for (const access of accesses) {
			const fn = this.#program.function(access.function),
				pending = access === write ? [root, access.value] : [access.value],
				seen = new Set<CoreValueId>();
			const initializers = new Set<CoreInstructionId>();
			if (access === write) {
				for (const instruction of fn.instructionIds(
					fn.instructionBlock(write.instruction),
				)) {
					if (instruction === write.instruction) break;
					initializers.add(instruction);
				}
			}
			while (pending.length > 0) {
				const value = pending.pop()!;
				if (seen.has(value)) continue;
				seen.add(value);
				if (fn.kernel.valueFirstHandlerUse(value) >= 0) return rejected();
				for (
					let use = fn.kernel.valueFirstUse(value);
					use >= 0;
					use = fn.kernel.useNext(use)
				) {
					if (++visits > limit) return rejected(true);
					const instruction = fn.kernel.useInstruction(use),
						operand = fn.kernel.useOperand(use);
					if (access.function === write.function && instruction === write.instruction)
						continue;
					if (fn.instructionCode(instruction) < 0) return rejected();
					const opcode = fn.instructionOpcodeName(instruction);
					if (opcode === "move") {
						pending.push(
							fn.kernel.resultAt(fn.kernel.instructionResultStart(instruction)),
						);
						continue;
					}
					if (
						opcode === "throwIfTdz" ||
						opcode === "typeofCompare" ||
						(opcode === "unary" &&
							fn.instructionAttributes(instruction).operator === "typeof") ||
						(opcode === "binary" &&
							["===", "!=="].includes(
								fn.instructionAttributes(instruction).operator as string,
							))
					)
						continue;
					if (
						initializers.has(instruction) &&
						operand === 0 &&
						["defineProperty", "defineAccessor", "setPrototype"].includes(opcode)
					)
						continue;
					if (["loadPropertyStatic", "loadProperty"].includes(opcode) && operand === 0) {
						reads.push({
							function: fn.id,
							instruction,
						});
						continue;
					}
					return rejected();
				}
			}
		}
		return { reads, visits, exhausted: false };
	}
}

export const CORE_STATIC_CELL_INDEX: CoreAnalysisDefinition<CoreStaticCellIndex> = {
	key: "static-private-cell-index",
	scope: "program",
	programDependencies: ["functions"],
	compute({ program, context }) {
		return program.staticCellIndex(
			context,
			() => new CoreStaticCellIndex(program, context),
		);
	},
};

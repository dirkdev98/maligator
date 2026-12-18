import type { StaticDescription, StaticDescriptionId } from "../shared/static-values.ts";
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
import type { CorePrimaryTableRelocation } from "./core-primary-program-writes.ts";
import type {
	CorePrimaryFallback,
	CorePrimaryReadEffect,
	CorePrimaryReads,
} from "./core-primary-reads.ts";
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
interface CellProof {
	readonly fact: CoreStaticValue;
	readonly write: CellAccess;
}
interface CellScan {
	readonly found: ReadonlyMap<string, ReadonlyArray<CellAccess>>;
	readonly rebound: ReadonlySet<number> | undefined;
}
interface CellVersion {
	// A store to the cell changed; every proof depends on its single write.
	writes: number;
	// A load changed; only proofs that walk the readers' uses depend on these.
	reads: number;
	// A function moved within the cell's access order, which a rejected scan's visits follow.
	order: number;
}
interface CellUse extends CellVersion {
	readsUsed: boolean;
	ordered: boolean;
}
interface CellTable<Value> {
	has(key: string): boolean;
	get(key: string): Value | undefined;
	set(key: string, value: Value): void;
}

/**
 * The memo, scans and budgets one proof reads and writes: the program's shared state, or
 * a private attempt's view of it. Hooks a shared state ignores tell an attempt which
 * outcomes its replay must reproduce.
 */
interface CellProofState {
	readonly facts: CellTable<CellProof | undefined>;
	readonly prechecks: CellTable<CellReads>;
	readonly properties: CellTable<Map<string, CoreStaticValue>>;
	proofWork: number;
	precheckWork: number;
	precheckRefusals: number;
	accesses(key: string): ReadonlyArray<CellAccess>;
	accessesOf(key: string, fn: CoreFunctionId): ReadonlyArray<CellAccess> | undefined;
	reboundScopes(fn: CoreFunctionId): ReadonlySet<number> | undefined;
	isCharged(reads: CellReads): boolean;
	charge(reads: CellReads): void;
	/** The proof work total must stay at or under the limit when this state replays. */
	requireProof(total: number): void;
	requirePrecheck(total: number): void;
	/** A scan walks the uses of `key`'s loads. */
	readsMatter(key: string): void;
	/** A rejected scan's visits depend on the order of `key`'s accesses. */
	orderMatters(key: string): void;
	exhausted(key: string): void;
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

function scanCells(fn: CoreFunctionStore, closed: ReadonlySet<string>): CellScan {
	const found = new Map<string, Array<CellAccess>>();
	let rebound: Set<number> | undefined;
	for (const instruction of fn.opcodeSites().instructions(CELL_SCAN_OPCODES)) {
		const opcode = fn.kernel.instructionOpcode(instruction) | 0;
		if (opcode === Op.envPush || opcode === Op.envCopy)
			(rebound ??= new Set()).add(
				fn.instructionAttributes(instruction).scopeId as number,
			);
		const key = cellKey(fn, instruction, opcode);
		if (key === undefined || !closed.has(key)) continue;
		const write = opcode === Op.storeGlobal || opcode === Op.storeCaptured;
		const value = write
			? fn.kernel.operandAt(fn.kernel.instructionOperandStart(instruction))
			: fn.kernel.resultAt(fn.kernel.instructionResultStart(instruction));
		if (
			write &&
			fn.kernel.valueDefinitionKind(value) === 1 &&
			fn.instructionOpcode(coreInstructionId(fn.kernel.valueDefinitionOwner(value))) ===
				Op.createEmpty
		)
			continue;
		const accesses = found.get(key) ?? [];
		accesses.push({ function: fn.id, instruction, value, write });
		found.set(key, accesses);
	}
	return { found, rebound };
}

function sameAccesses(
	left: ReadonlyArray<CellAccess> | undefined,
	right: ReadonlyArray<CellAccess> | undefined,
): boolean {
	if (left === right) return true;
	if (left === undefined || right === undefined || left.length !== right.length)
		return false;
	return left.every(
		(access, index) =>
			access.instruction === right[index]!.instruction &&
			access.value === right[index]!.value &&
			access.write === right[index]!.write,
	);
}

function sameScopes(
	left: ReadonlySet<number> | undefined,
	right: ReadonlySet<number> | undefined,
): boolean {
	if (left === right) return true;
	if (left === undefined || right === undefined || left.size !== right.size) return false;
	for (const scope of left) if (!right.has(scope)) return false;
	return true;
}

class SharedCells implements CellProofState {
	readonly functions = new Map<
		CoreFunctionId,
		ReadonlyMap<string, ReadonlyArray<CellAccess>>
	>();
	readonly rebound = new Map<CoreFunctionId, ReadonlySet<number>>();
	readonly cells = new Map<string, Map<CoreFunctionId, ReadonlyArray<CellAccess>>>();
	readonly facts = new Map<string, CellProof | undefined>();
	readonly prechecks = new Map<string, CellReads>();
	readonly properties = new Map<string, Map<string, CoreStaticValue>>();
	proofWork = 0;
	precheckWork = 0;
	// Counted for the primary trace: a refusal leaves the work counter unchanged.
	precheckRefusals = 0;
	revision = -1;
	dataVersion = -1;
	proofRevision: object = {};
	// Counts every change a held attempt may have consumed.
	mutations = 0;
	// Per-cell change counts. Kept from the first private attempt on, so serial pays nothing.
	versions: Map<string, CellVersion> | undefined;

	accesses(key: string): ReadonlyArray<CellAccess> {
		return [...(this.cells.get(key)?.values() ?? [])].flat();
	}
	accessesOf(key: string, fn: CoreFunctionId): ReadonlyArray<CellAccess> | undefined {
		return this.cells.get(key)?.get(fn);
	}
	reboundScopes(fn: CoreFunctionId): ReadonlySet<number> | undefined {
		return this.rebound.get(fn);
	}
	isCharged(reads: CellReads): boolean {
		return reads.charged === true;
	}
	charge(reads: CellReads): void {
		this.proofWork += reads.visits;
		reads.charged = true;
	}
	requireProof(): void {}
	requirePrecheck(): void {}
	readsMatter(): void {}
	orderMatters(): void {}
	exhausted(): void {}

	forget(): void {
		this.proofRevision = {};
		this.facts.clear();
		this.prechecks.clear();
		this.properties.clear();
		this.mutations++;
	}

	version(key: string): Readonly<CellVersion> {
		return this.versions?.get(key) ?? { writes: 0, reads: 0, order: 0 };
	}

	/** Replaces `functionId`'s accesses; serial order puts a rescanned function last. */
	setScan(functionId: CoreFunctionId, scan: CellScan | undefined): void {
		const before = this.functions.get(functionId);
		for (const [key, accesses] of before ?? []) {
			this.cells.get(key)?.delete(functionId);
			this.#touch(key, accesses, scan?.found.get(key));
		}
		this.functions.delete(functionId);
		this.rebound.delete(functionId);
		this.mutations++;
		if (scan === undefined) return;
		if (scan.rebound !== undefined) this.rebound.set(functionId, scan.rebound);
		this.functions.set(functionId, scan.found);
		for (const [key, accesses] of scan.found) {
			let cell = this.cells.get(key);
			if (cell === undefined)
				this.cells.set(
					key,
					(cell = new Map<CoreFunctionId, ReadonlyArray<CellAccess>>()),
				);
			cell.set(functionId, accesses);
			if (!before?.has(key)) this.#touch(key, undefined, accesses);
		}
	}

	#touch(
		key: string,
		before: ReadonlyArray<CellAccess> | undefined,
		after: ReadonlyArray<CellAccess> | undefined,
	): void {
		const versions = this.versions;
		if (versions === undefined) return;
		let version = versions.get(key);
		if (version === undefined)
			versions.set(key, (version = { writes: 0, reads: 0, order: 0 }));
		version.order++;
		const writes = (access: CellAccess) => access.write;
		const reads = (access: CellAccess) => !access.write;
		if (!sameAccesses((before ?? []).filter(writes), (after ?? []).filter(writes)))
			version.writes++;
		if (!sameAccesses((before ?? []).filter(reads), (after ?? []).filter(reads)))
			version.reads++;
	}
}

const ABSENT: unique symbol = Symbol("absent");

class AttemptTable<Value> implements CellTable<Value> {
	readonly #own = new Map<string, Value>();
	readonly #attempt: CellAttempt;
	readonly #base: ReadonlyMap<string, Value>;
	readonly #name: string;

	constructor(attempt: CellAttempt, base: ReadonlyMap<string, Value>, name: string) {
		this.#attempt = attempt;
		this.#base = base;
		this.#name = name;
	}
	has(key: string): boolean {
		return (
			this.#own.has(key) || this.#attempt.base(this.#name, this.#base, key) !== ABSENT
		);
	}
	get(key: string): Value | undefined {
		if (this.#own.has(key)) return this.#own.get(key);
		const value = this.#attempt.base(this.#name, this.#base, key);
		return value === ABSENT ? undefined : value;
	}
	set(key: string, value: Value): void {
		this.#own.set(key, value);
	}
	clear(): void {
		this.#own.clear();
	}
	update(replace: (value: Value) => Value): void {
		for (const [key, value] of this.#own) this.#own.set(key, replace(value));
	}
	publish(target: Map<string, Value>): void {
		for (const [key, value] of this.#own) target.set(key, value);
	}
}

/**
 * One private attempt's view of the shared cells: the committed scans as of dispatch with
 * the attempt's own function rescanned after its edits, a memo that starts from the
 * committed memo or from empty, and budget counters that run on from the committed ones.
 *
 * A held attempt cannot know whether earlier turns will clear the memo before its serial
 * turn. With turns pending it assumes they will, which serial does after nearly every
 * body edit, and the join checks that the committed memo indeed lacks every entry it
 * looked up. At the join, a cell's writers must be unchanged for every proof, its readers
 * only for proofs that walked their uses, and its access order only for a rejected walk,
 * whose visits stop where the rejection was found. Every limit check must come out the
 * same on the committed counters. Publication then leaves the shared state exactly as the
 * serial turn would.
 */
class CellAttempt implements CellProofState {
	readonly shared: SharedCells;
	readonly working: CoreFunctionStore;
	readonly #reads: CorePrimaryReads;
	readonly #budget: number;
	readonly #baseMemo: boolean;
	readonly #baseProofRevision: object;
	readonly #baseDataVersion: number;
	readonly #startProof: number;
	readonly #startPrecheck: number;
	readonly #startRefusals: number;
	readonly facts: AttemptTable<CellProof | undefined>;
	readonly prechecks: AttemptTable<CellReads>;
	readonly properties: AttemptTable<Map<string, CoreStaticValue>>;
	readonly #charged = new Set<CellReads>();
	readonly #lookups = new Map<string, () => boolean>();
	readonly #cells = new Map<string, CellUse>();
	readonly #rebound = new Map<CoreFunctionId, ReadonlySet<number> | undefined>();
	#sharedRevisionUsed = false;
	#needProof = 0;
	#needPrecheck = 0;
	#validatedAt = -1;
	proofWork: number;
	precheckWork: number;
	precheckRefusals: number;
	// Local journal entries and the data version this view has refreshed to.
	seen = 0;
	dataVersion: number;
	proofRevision: object = {};
	// A local edit or data append cleared the memo, as serial would at the same query.
	forgotten = false;
	scan: CellScan | undefined;

	constructor(
		shared: SharedCells,
		working: CoreFunctionStore,
		reads: CorePrimaryReads,
		budget: number,
	) {
		this.shared = shared;
		this.working = working;
		this.#reads = reads;
		this.#budget = budget;
		this.#baseMemo = !reads.pending;
		this.#baseProofRevision = shared.proofRevision;
		this.#baseDataVersion = shared.dataVersion;
		this.dataVersion = shared.dataVersion;
		this.proofWork = this.#startProof = shared.proofWork;
		this.precheckWork = this.#startPrecheck = shared.precheckWork;
		this.precheckRefusals = this.#startRefusals = shared.precheckRefusals;
		this.facts = new AttemptTable(this, shared.facts, "facts");
		this.prechecks = new AttemptTable(this, shared.prechecks, "prechecks");
		this.properties = new AttemptTable(this, shared.properties, "properties");
	}

	base<Value>(
		name: string,
		table: ReadonlyMap<string, Value>,
		key: string,
	): Value | typeof ABSENT {
		if (this.forgotten) return ABSENT;
		const lookup = `${name}:${key}`;
		if (!this.#baseMemo) {
			if (!this.#lookups.has(lookup)) this.#lookups.set(lookup, () => !table.has(key));
			return ABSENT;
		}
		const present = table.has(key);
		const value = table.get(key);
		if (!this.#lookups.has(lookup))
			this.#lookups.set(
				lookup,
				() => table.has(key) === present && table.get(key) === value,
			);
		return present ? value! : ABSENT;
	}

	get revision(): object {
		if (this.forgotten || !this.#baseMemo) return this.proofRevision;
		this.#sharedRevisionUsed = true;
		return this.shared.proofRevision;
	}

	forget(): void {
		this.forgotten = true;
		this.proofRevision = {};
		this.facts.clear();
		this.prechecks.clear();
		this.properties.clear();
	}

	#consume(key: string): CellUse {
		let seen = this.#cells.get(key);
		if (seen === undefined)
			this.#cells.set(
				key,
				(seen = { ...this.shared.version(key), readsUsed: false, ordered: false }),
			);
		return seen;
	}

	accesses(key: string): ReadonlyArray<CellAccess> {
		this.#consume(key);
		const own = this.scan === undefined ? undefined : this.working.id;
		const accesses: Array<CellAccess> = [];
		for (const [functionId, found] of this.shared.cells.get(key) ?? [])
			if (functionId !== own) accesses.push(...found);
		const local = this.scan?.found.get(key);
		if (local !== undefined) accesses.push(...local);
		return accesses;
	}
	accessesOf(key: string, fn: CoreFunctionId): ReadonlyArray<CellAccess> | undefined {
		if (this.scan !== undefined && fn === this.working.id)
			return this.scan.found.get(key);
		this.#consume(key);
		return this.shared.cells.get(key)?.get(fn);
	}
	reboundScopes(fn: CoreFunctionId): ReadonlySet<number> | undefined {
		if (this.scan !== undefined && fn === this.working.id) return this.scan.rebound;
		const scopes = this.shared.rebound.get(fn);
		if (!this.#rebound.has(fn)) this.#rebound.set(fn, scopes);
		return scopes;
	}
	isCharged(reads: CellReads): boolean {
		return reads.charged === true || this.#charged.has(reads);
	}
	charge(reads: CellReads): void {
		this.proofWork += reads.visits;
		this.#charged.add(reads);
	}
	requireProof(total: number): void {
		this.#needProof = Math.max(this.#needProof, total - this.#startProof);
	}
	requirePrecheck(total: number): void {
		this.#needPrecheck = Math.max(this.#needPrecheck, total - this.#startPrecheck);
	}
	readsMatter(key: string): void {
		this.#consume(key).readsUsed = true;
	}
	orderMatters(key: string): void {
		this.#consume(key).ordered = true;
	}
	exhausted(key: string): void {
		// Committed counters can only be higher, so the replay would stop at another visit.
		this.#reads.block("static-cell-budget", key);
	}

	/** Revalidates against the shared state the owner refreshed for this turn. */
	validate(): CorePrimaryFallback | undefined {
		const shared = this.shared;
		this.#validatedAt = shared.mutations;
		if (this.#sharedRevisionUsed && shared.proofRevision !== this.#baseProofRevision)
			return "static-cell-revision";
		for (const isCurrent of this.#lookups.values())
			if (!isCurrent()) return "static-cell";
		for (const [key, seen] of this.#cells) {
			const version = shared.version(key);
			if (
				version.writes !== seen.writes ||
				(seen.readsUsed && version.reads !== seen.reads) ||
				(seen.ordered && version.order !== seen.order)
			)
				return "static-cell-scan";
		}
		for (const [fn, scopes] of this.#rebound)
			if (!sameScopes(shared.rebound.get(fn), scopes)) return "static-cell-scan";
		for (const reads of this.#charged)
			if (reads.charged === true) return "static-cell-budget";
		if (
			shared.proofWork + this.#needProof > this.#budget ||
			shared.precheckWork + this.#needPrecheck > this.#budget
		)
			return "static-cell-budget";
		return undefined;
	}

	isCurrent(): boolean {
		return this.shared.mutations === this.#validatedAt;
	}

	/** A fact can name a description this turn staged; the memo must hold its committed ID. */
	relocate(relocation: CorePrimaryTableRelocation): void {
		const committed = (fact: CoreStaticValue): CoreStaticValue => {
			const description = relocation.resolve(
				"description",
				fact.description,
			) as StaticDescriptionId;
			return description === fact.description ? fact : { ...fact, description };
		};
		this.facts.update((proof) => {
			if (proof === undefined) return proof;
			const fact = committed(proof.fact);
			return fact === proof.fact ? proof : { ...proof, fact };
		});
		this.properties.update((properties) => {
			let relocated: Map<string, CoreStaticValue> | undefined;
			for (const [key, fact] of properties) {
				const moved = committed(fact);
				if (moved !== fact) (relocated ??= new Map(properties)).set(key, moved);
			}
			return relocated ?? properties;
		});
	}

	/** Replays the attempt right after its journal joined the committed program flow. */
	publish(): void {
		const shared = this.shared;
		shared.proofWork += this.proofWork - this.#startProof;
		shared.precheckWork += this.precheckWork - this.#startPrecheck;
		shared.precheckRefusals += this.precheckRefusals - this.#startRefusals;
		for (const reads of this.#charged) reads.charged = true;
		if (this.scan !== undefined) shared.setScan(this.working.id, this.scan);
		if (this.forgotten) {
			shared.forget();
			shared.proofRevision = this.proofRevision;
		}
		this.facts.publish(shared.facts);
		this.prechecks.publish(shared.prechecks);
		this.properties.publish(shared.properties);
		// The owner refreshed to the committed flow before this turn's journal followed it.
		shared.revision += this.seen;
		shared.dataVersion += this.dataVersion - this.#baseDataVersion;
		shared.mutations++;
	}
}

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

let nextIndex = 0;

export class CoreStaticCellIndex {
	readonly #program: CoreProgram;
	readonly #budget: number;
	readonly #traced: boolean;
	readonly #closed: Set<string>;
	readonly #initialized: ReadonlySet<string>;
	readonly #initializedReads: ReadonlySet<string>;
	readonly #context: CoreCompilationContext;
	readonly #shared = new SharedCells();
	readonly #effect = `static-cells:${nextIndex++}`;
	#attemptDepth = 0;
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
		const attempt = this.#attempt();
		if (attempt !== undefined) {
			this.#refreshAttempt(attempt);
			return attempt.revision;
		}
		this.#refresh();
		return this.#shared.proofRevision;
	}

	// The program's own index answers a private attempt from that attempt's view.
	#attempt(): CellAttempt | undefined {
		if (!this.#traced) return undefined;
		const reads = this.#program.primaryReads;
		return reads?.effect(this.#effect, () => {
			const program = this.#program;
			// The owner's refresh at dispatch, which serial runs at the next query anyway.
			reads.owner(() => program._withPrimaryCommittedState(() => this.#refresh()));
			const shared = this.#shared;
			shared.versions ??= new Map();
			const attempt = new CellAttempt(
				shared,
				program.primaryWorkingFunction!,
				reads,
				this.#budget,
			);
			const effect: CorePrimaryReadEffect = {
				validate: () => {
					this.#refresh();
					return attempt.validate();
				},
				relocate: (relocation) => attempt.relocate(relocation),
				isCurrent: () => attempt.isCurrent(),
				publish: () => attempt.publish(),
			};
			return { value: attempt, effect };
		});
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
		const program = this.#program;
		const shared = this.#shared;
		if (
			shared.revision === program.programFlowRevision &&
			shared.dataVersion === program.programVersion("data")
		)
			return;
		const dirty = new Set<CoreFunctionId>();
		if (shared.revision < 0) for (const fn of program.functionIds()) dirty.add(fn);
		else
			for (
				let revision = shared.revision;
				revision < program.programFlowRevision;
				revision++
			)
				if ((program.programFlowDomainMaskAt(revision) & CELL_PROOF_CHANGES) !== 0)
					dirty.add(program.programFlowFunctionAt(revision));
		const dataVersion = program.programVersion("data");
		const dataChanged = shared.dataVersion !== dataVersion;
		shared.revision = program.programFlowRevision;
		if (dirty.size === 0 && !dataChanged) return;
		const trace = this.#trace();
		const startedAt = trace === undefined ? 0 : trace.enterShared();
		const cleared = {
			facts: shared.facts.size,
			prechecks: shared.prechecks.size,
			properties: shared.properties.size,
		};
		shared.dataVersion = dataVersion;
		shared.forget();
		let rescanned = 0;
		for (const functionId of dirty) {
			if (!program.hasFunction(functionId)) {
				shared.setScan(functionId, undefined);
				continue;
			}
			rescanned++;
			shared.setScan(functionId, scanCells(program.function(functionId), this.#closed));
		}
		trace?.refresh(startedAt, { dirty: [...dirty], dataChanged, cleared, rescanned });
	}
	// Mirrors `#refresh` over the attempt's own journal and data appends.
	#refreshAttempt(attempt: CellAttempt): void {
		const program = this.#program;
		const journal = program._primaryLocalFlow;
		const dataVersion = program.programVersion("data");
		if (attempt.seen === journal.length && attempt.dataVersion === dataVersion) return;
		let dirty = false;
		for (let index = attempt.seen; index < journal.length; index++)
			if ((journal[index]!.mask & CELL_PROOF_CHANGES) !== 0) dirty = true;
		const dataChanged = attempt.dataVersion !== dataVersion;
		attempt.seen = journal.length;
		if (!dirty && !dataChanged) return;
		attempt.dataVersion = dataVersion;
		attempt.forget();
		if (dirty) attempt.scan = scanCells(attempt.working, this.#closed);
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
		const reads = this.#traced ? this.#program.primaryReads : undefined;
		if (reads !== undefined) {
			const key = cellKey(fn, load);
			if (key === undefined || !this.#closed.has(key)) return undefined;
			const attempt = this.#attempt()!;
			const proofBefore = attempt.proofWork;
			const precheckBefore = attempt.precheckWork;
			this.#attemptDepth++;
			try {
				return reads.withinCellProof(() =>
					this.#query(
						attempt,
						fn,
						load,
						value,
						consumer,
						getAnalysis,
						control,
						requestedKey,
					),
				);
			} finally {
				// Nested queries' work is part of the outermost one's.
				if (--this.#attemptDepth === 0) {
					const trace = this.#program.primaryTrace;
					trace?.ownerOperation(
						"static-cell-proof-visits",
						attempt.proofWork - proofBefore,
					);
					trace?.ownerOperation(
						"static-cell-precheck-visits",
						attempt.precheckWork - precheckBefore,
					);
				}
			}
		}
		const trace = this.#trace();
		return trace === undefined
			? this.#query(
					this.#shared,
					fn,
					load,
					value,
					consumer,
					getAnalysis,
					control,
					requestedKey,
				)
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
		const shared = this.#shared;
		const startedAt = trace.enterShared();
		this.#refresh();
		const proofBefore = shared.proofWork,
			precheckBefore = shared.precheckWork,
			refusalsBefore = shared.precheckRefusals,
			factsBefore = shared.facts.size,
			prechecksBefore = shared.prechecks.size,
			propertiesBefore = shared.properties.size,
			hadFacts = shared.facts.has(key),
			hadProperties = shared.properties.has(key);
		const analyzed: Array<CoreFunctionId> = [];
		const result = this.#query(
			shared,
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
		const precheckRefused = shared.precheckRefusals !== refusalsBefore;
		let answer: Exclude<CoreStaticCellQueryResult, "memo-hit">;
		if (proofBefore >= this.#budget) answer = "denied-proof-budget";
		else if (result !== undefined) answer = "proved";
		else if (shared.facts.get(key) !== undefined || !shared.facts.has(key))
			answer = "tdz-reject";
		else if (shared.proofWork > this.#budget && proofBefore <= this.#budget)
			answer = "denied-proof-budget";
		else if (
			precheckRefused ||
			(shared.precheckWork > this.#budget && precheckBefore <= this.#budget)
		)
			answer = "denied-precheck-budget";
		else answer = "absent";
		const computed =
			(!hadFacts && shared.facts.has(key)) ||
			(requestedKey !== undefined && !hadProperties && shared.properties.has(key)) ||
			(answer === "tdz-reject" && !shared.facts.has(key));
		const writers: Array<CoreFunctionId> = [];
		const readers: Array<CoreFunctionId> = [];
		for (const [functionId, accesses] of shared.cells.get(key) ?? []) {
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
			revision: shared.revision,
			dataVersion: shared.dataVersion,
			proof: [proofBefore, shared.proofWork],
			precheck: [precheckBefore, shared.precheckWork],
			precheckRefused,
			memo: {
				facts: shared.facts.size - factsBefore,
				prechecks: shared.prechecks.size - prechecksBefore,
				properties: shared.properties.size - propertiesBefore,
			},
		});
		return result;
	}
	#query(
		state: CellProofState,
		fn: CoreFunctionStore,
		load: CoreInstructionId,
		value: CoreValueId,
		consumer: CoreInstructionId,
		getAnalysis: (fn: CoreFunctionId) => CoreStaticValueAnalysis,
		control: () => CoreControlFlow,
		requestedKey: string | undefined,
	): CoreStaticValue | undefined {
		const key = cellKey(fn, load);
		if (key === undefined || !this.#closed.has(key)) return undefined;
		if (state === this.#shared) this.#refresh();
		else this.#refreshAttempt(state as CellAttempt);
		// Exhaustion is permanent, so a denial needs no check at the replay.
		if (state.proofWork >= this.#budget) return undefined;
		state.requireProof(state.proofWork + 1);

		const initializedBeforeRead = (): boolean =>
			(this.#initialized.has(key) &&
				!(state.accessesOf(key, fn.id)?.some((access) => access.write) ?? false)) ||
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
		if (requestedKey !== undefined && state.facts.get(key) === undefined) {
			checkedInitialization = initializedBeforeRead();
			if (checkedInitialization) {
				const properties = state.properties.get(key);
				const property =
					properties === undefined
						? this.#property(state, key, requestedKey, getAnalysis)
						: properties.get(requestedKey);
				if (property !== undefined)
					return this.#stored(state, property, fn, load, value, key);
			}
		}
		if (!state.facts.has(key)) {
			const accesses = state.accesses(key),
				writes = accesses.filter((access) => access.write);
			if (writes.length === 1 && writes[0]!.function !== fn.id) {
				checkedInitialization = initializedBeforeRead();
				// A different activation's initializer cannot prove this read has left the TDZ.
				if (!checkedInitialization) return undefined;
			}
			this.#prove(state, key, accesses, writes, getAnalysis);
		}
		const proof = state.facts.get(key);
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
		return this.#stored(state, source, fn, load, value, key);
	}

	// Memoizes the reader-independent proof of `key`: its single write's fact, if every
	// access only reads data from it.
	#prove(
		state: CellProofState,
		key: string,
		accesses: ReadonlyArray<CellAccess>,
		writes: ReadonlyArray<CellAccess>,
		getAnalysis: (fn: CoreFunctionId) => CoreStaticValueAnalysis,
	): void {
		state.facts.set(key, undefined);
		if (writes.length !== 1) return;
		const write = writes[0]!,
			analysis = getAnalysis(write.function);
		const precheck = this.#precheck(state, key, accesses, write);
		if (precheck !== undefined && precheck.reads === undefined) return;
		const fact = analysis.queryAt(write.value, write.instruction);
		if (
			fact.kind === "known" &&
			fact.operands.length === 0 &&
			(fact.allocationIdentities?.length ?? 0) === 0 &&
			this.#readOnly(state, key, accesses, write, fact, getAnalysis, precheck)
		)
			state.facts.set(key, { fact, write });
	}
	/** Closed cells `functionId` loads or stores in its current body. */
	keysOf(functionId: CoreFunctionId): ReadonlyArray<string> {
		this.#refresh();
		return [...(this.#shared.functions.get(functionId)?.keys() ?? [])];
	}
	/** Functions that store to closed cell `key`. */
	writersOf(key: string): ReadonlyArray<CoreFunctionId> {
		this.#refresh();
		const writers: Array<CoreFunctionId> = [];
		for (const [functionId, accesses] of this.#shared.cells.get(key) ?? [])
			if (accesses.some((access) => access.write)) writers.push(functionId);
		return writers;
	}
	/** The function whose closure the single write of closed cell `key` stores, if any. */
	writtenFunction(key: string): CoreFunctionId | undefined {
		this.#refresh();
		let found: CoreFunctionId | undefined;
		for (const [functionId, accesses] of this.#shared.cells.get(key) ?? [])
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
		const shared = this.#shared;
		const cell = shared.cells.get(key);
		const detached = without === undefined ? undefined : cell?.get(without);
		if (detached !== undefined) {
			cell!.delete(without!);
			shared.forget();
		}
		try {
			const accesses = shared.accesses(key),
				writes = accesses.filter((access) => access.write);
			if (writes.length !== 1) return `${writes.length} writes`;
			const writer = `writer ${writes[0]!.function}`;
			if (!shared.facts.has(key)) this.#prove(shared, key, accesses, writes, getAnalysis);
			const proof = shared.facts.get(key);
			if (proof !== undefined) return `${writer}; fact ${answerText(proof.fact)}`;
			const properties = this.#propertyMap(shared, key, undefined, getAnalysis);
			let text = `${writer}; absent`;
			for (const property of [...properties.keys()].sort())
				text += `; ${property} ${answerText(properties.get(property)!)}`;
			return text;
		} finally {
			if (detached !== undefined) {
				cell!.set(without!, detached);
				shared.forget();
			}
		}
	}
	#stored(
		state: CellProofState,
		source: CoreStaticValue,
		fn: CoreFunctionStore,
		load: CoreInstructionId,
		value: CoreValueId,
		key: string,
	): CoreStaticValue {
		const owner = fn.instructionAttributes(load).functionIndex;
		// A loop can replace its captured environment within the reader's activation.
		const stableCell =
			typeof owner !== "number" || !state.reboundScopes(fn.id)?.has(owner);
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
		state: CellProofState,
		key: string,
		accesses: ReadonlyArray<CellAccess>,
		write: CellAccess,
	): CellReads | undefined {
		const cached = state.prechecks.get(key);
		if (cached !== undefined) return cached;
		// Primitive cells can escape safely; only definite allocations may be rejected early.
		if (!this.#allocation(write)) return undefined;
		if (state.precheckWork >= this.#budget) {
			state.precheckRefusals++;
			return undefined;
		}
		state.requirePrecheck(state.precheckWork + 1);
		const result = this.#scanReads(
			state,
			key,
			accesses,
			write,
			this.#budget - state.precheckWork,
		);
		state.precheckWork += result.visits;
		if (result.exhausted) return undefined;
		state.requirePrecheck(state.precheckWork);
		state.prechecks.set(key, result);
		return result;
	}
	#charge(state: CellProofState, reads: CellReads): boolean {
		if (!state.isCharged(reads)) state.charge(reads);
		if (reads.exhausted || state.proofWork > this.#budget) return false;
		state.requireProof(state.proofWork);
		return true;
	}
	#property(
		state: CellProofState,
		key: string,
		requestedKey: string,
		getAnalysis: (fn: CoreFunctionId) => CoreStaticValueAnalysis,
	): CoreStaticValue | undefined {
		return this.#propertyMap(state, key, requestedKey, getAnalysis).get(requestedKey);
	}
	// The first request fixes the map for the revision: its key joins the readers' keys.
	#propertyMap(
		state: CellProofState,
		key: string,
		requestedKey: string | undefined,
		getAnalysis: (fn: CoreFunctionId) => CoreStaticValueAnalysis,
	): ReadonlyMap<string, CoreStaticValue> {
		const cached = state.properties.get(key);
		if (cached !== undefined) return cached;
		const properties = new Map<string, CoreStaticValue>();
		state.properties.set(key, properties);
		const accesses = state.accesses(key);
		const writes = accesses.filter((access) => access.write);
		if (writes.length !== 1) return properties;
		const write = writes[0]!;
		const precheck = this.#precheck(state, key, accesses, write);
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
			!this.#charge(state, precheck)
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
		state: CellProofState,
		key: string,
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
			precheck ??
			this.#scanReads(state, key, accesses, write, this.#budget - state.proofWork, root);
		if (!this.#charge(state, reads) || reads.reads === undefined) return false;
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
		state: CellProofState,
		key: string,
		accesses: ReadonlyArray<CellAccess>,
		write: CellAccess,
		limit: number,
		root = write.value,
	): CellReads {
		state.readsMatter(key);
		const reads: Array<Pick<CellAccess, "function" | "instruction">> = [];
		let visits = 0;
		const rejected = (exhausted = false): CellReads => {
			state.orderMatters(key);
			if (exhausted) state.exhausted(key);
			return { reads: undefined, visits, exhausted };
		};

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

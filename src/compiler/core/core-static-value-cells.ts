import type {
	StaticDescription,
	StaticDescriptionId,
	StaticDescriptionInterner,
} from "../shared/static-values.ts";
import { CoreAnalysisManager } from "./core-analysis-manager.ts";
import type { CoreAnalysisDefinition } from "./core-analysis-manager.ts";
import { coreReadsGlobalBindingInitialized } from "./core-compilation.ts";
import type { CoreCompilationContext } from "./core-compilation.ts";
import { CORE_CONTROL_FLOW_BUNDLE_ANALYSIS } from "./core-ir-control-flow.ts";
import type { CoreControlFlow } from "./core-ir-control-flow.ts";
import { CORE_LOCAL_MEMORY_VERSIONS_ANALYSIS } from "./core-ir-memory.ts";
import { coreInstructionId, coreOpcodeId } from "./core-ir.ts";
import type {
	CoreFunctionId,
	CoreInstructionId,
	CoreOpcodeId,
	CoreValueId,
} from "./core-ir.ts";
import * as Op from "./core-opcode-ids.ts";
import { CoreOptimizationReportBuilder } from "./core-optimization-report.ts";
import type { CorePrimaryTableRelocation } from "./core-primary-program-writes.ts";
import type {
	CorePrimaryFallback,
	CorePrimaryReadEffect,
	CorePrimaryReads,
	CorePrimaryWitnessReplay,
} from "./core-primary-reads.ts";
import { CORE_STATIC_CELL_BUDGET } from "./core-primary-trace.ts";
import type {
	CorePrimaryTrace,
	CoreStaticCellQueryResult,
} from "./core-primary-trace.ts";
import {
	CoreStaticValueAnalysis,
	CoreStaticValueExclusions,
} from "./core-static-values.ts";
import type { CoreStaticValue } from "./core-static-values.ts";
import type {
	CoreFunctionStore,
	CoreFunctionVersions,
	CoreProgram,
} from "./core-store.ts";
import {
	CORE_PROGRAM_FLOW_BODY,
	CORE_PROGRAM_FLOW_CFG,
	CORE_PROGRAM_FLOW_EXCEPTION,
	CORE_PROGRAM_FLOW_MEMORY,
	coreFunctionVersionsAreCurrent,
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
type CellRead = Pick<CellAccess, "function" | "instruction">;
interface CellReads {
	// Consumers derive only a key set and writer membership from these, so a join recheck
	// may put them in serial order.
	readonly reads: Array<CellRead> | undefined;
	// A join recheck sets the visits its walk took on the committed bodies, which later
	// charges of a memoized result must use.
	visits: number;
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
	// Any function's accesses were rescanned, which can change what a use walk visits.
	order: number;
}
type CellCounter = "precheck" | "proof";
type CellAnalyses = (fn: CoreFunctionId) => CoreStaticValueAnalysis;
/** A proof's read of one function's facts or body, which a join can repeat on another. */
type CellForeignRead<Result> = (
	facts: () => CoreStaticValueAnalysis,
	store: () => CoreFunctionStore,
) => Result;
interface CellStep {
	readonly visits: number;
	readonly outcome: "done" | "rejected" | "exhausted";
}
interface CellOwnStep extends CellStep {
	readonly reads: ReadonlyArray<CoreInstructionId>;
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
	/** The store a use walk or a read-key derivation reads for `fn`. */
	walked(fn: CoreFunctionId): CoreFunctionStore;
	/** Starts recording a use walk that the join may repeat on the committed state. */
	walk(
		key: string,
		write: CellAccess,
		root: CoreValueId,
		counter: CellCounter,
	): CellWalk | undefined;
	/** The recorded walk that produced `reads`, if this state recorded one. */
	walkOf(reads: CellReads): CellWalk | undefined;
	/**
	 * Reads `fn`'s facts or body for a proof. An attempt journals a read of another
	 * function, so the join can replay it on the committed function.
	 */
	foreign<Result>(
		fn: CoreFunctionId,
		getAnalysis: CellAnalyses,
		read: CellForeignRead<Result>,
	): Result;
	isCharged(reads: CellReads): boolean;
	charge(reads: CellReads): void;
	/** The proof work total must stay at or under the limit when this state replays. */
	requireProof(total: number): void;
	requirePrecheck(total: number): void;
	/** A limit check denied work because a counter had reached the budget. */
	refused(): void;
	exhausted(key: string): void;
}

/**
 * One use walk of a private attempt, with what the join needs to walk it again in serial
 * order: the working function's steps, which the join cannot repeat once the session has
 * edited on, and the committed stores the other steps read.
 */
class CellWalk {
	readonly key: string;
	readonly write: CellAccess;
	readonly root: CoreValueId;
	readonly counter: CellCounter;
	// The attempt's work on `counter` before this walk, past the committed value at dispatch.
	readonly offset: number;
	// The working function's accesses when the attempt had rescanned it; serial order puts
	// them last. Otherwise the walk read its committed accesses in place.
	readonly rescanned: boolean;
	readonly own: ReadonlyArray<CellAccess> | undefined;
	readonly steps = new Map<CoreInstructionId, CellOwnStep>();
	readonly foreign = new Map<
		CoreFunctionId,
		{ readonly store: CoreFunctionStore; readonly versions: CoreFunctionVersions }
	>();
	// Each read's key as the attempt derived it; `undefined` for a computed key.
	readonly keys = new Map<string, string | undefined>();
	derived: CellReadKeys | undefined;
	result: CellReads | undefined;
	readonly #working: CoreFunctionId;
	readonly #walkOf: Map<CellReads, CellWalk>;

	constructor(
		key: string,
		write: CellAccess,
		root: CoreValueId,
		counter: CellCounter,
		offset: number,
		working: CoreFunctionId,
		own: ReadonlyArray<CellAccess> | undefined | false,
		walkOf: Map<CellReads, CellWalk>,
	) {
		this.key = key;
		this.write = write;
		this.root = root;
		this.counter = counter;
		this.offset = offset;
		this.#working = working;
		this.rescanned = own !== false;
		this.own = own === false ? undefined : own;
		this.#walkOf = walkOf;
	}

	/** Records one access's step: the working function's in full, another's store. */
	step(
		access: CellAccess,
		store: CoreFunctionStore,
		step: CellStep,
		reads: ReadonlyArray<CellRead>,
		from: number,
	): void {
		if (access.function === this.#working) {
			const own: Array<CoreInstructionId> = [];
			for (let index = from; index < reads.length; index++)
				own.push(reads[index]!.instruction);
			this.steps.set(access.instruction, { ...step, reads: own });
		} else if (!this.foreign.has(access.function))
			this.foreign.set(access.function, { store, versions: store.versions });
	}

	finish(result: CellReads): void {
		this.result = result;
		this.#walkOf.set(result, this);
	}
}

/**
 * Every read an attempt's proofs made of one other function's analysis or body, with the
 * committed store and witness they read. While both stay, the reads stand. Otherwise the
 * join replays them on the committed function, which serial would have read, and they
 * stand when every result is the same.
 */
class CellForeign {
	readonly id: CoreFunctionId;
	readonly store: CoreFunctionStore;
	readonly versions: CoreFunctionVersions;
	readonly witness: CoreStaticValueExclusions | undefined;
	readonly witnessRevision: number | undefined;
	readonly reads: Array<{
		readonly read: CellForeignRead<unknown>;
		readonly result: string;
	}> = [];
	// A cell query ran inside one of the reads, so its effects cannot be replayed alone.
	nested = false;

	constructor(id: CoreFunctionId, store: CoreFunctionStore) {
		this.id = id;
		this.store = store;
		this.versions = store.versions;
		this.witness = store._staticValueWitness();
		this.witnessRevision = this.witness?.revision;
	}
}

class CellReplayRefused extends Error {}

// Comparable text of a read's result. Description IDs become their content: the attempt
// numbers descriptions it interned past the table it was dispatched with, so an ID alone
// can name different content at the join. Bigint constants have no JSON form of their own.
function resultText(result: unknown, descriptions: StaticDescriptionInterner): string {
	return result === undefined
		? "undefined"
		: JSON.stringify(result, (key, value: unknown) =>
				typeof value === "bigint"
					? `${value}n`
					: key === "description" && typeof value === "number"
						? descriptions.description(value as StaticDescriptionId)
						: value,
			);
}

function readId(read: CellRead): string {
	return `${read.function}:${read.instruction}`;
}

function sameReads(
	left: ReadonlyArray<CellRead>,
	right: ReadonlyArray<CellRead>,
): boolean {
	if (left.length !== right.length) return false;
	const order = (a: CellRead, b: CellRead) =>
		a.function - b.function || a.instruction - b.instruction;
	const sortedLeft = [...left].sort(order);
	const sortedRight = [...right].sort(order);
	return sortedLeft.every(
		(read, index) =>
			read.function === sortedRight[index]!.function &&
			read.instruction === sortedRight[index]!.instruction,
	);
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
	readonly #program: CoreProgram;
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

	constructor(program: CoreProgram) {
		this.#program = program;
	}

	accesses(key: string): ReadonlyArray<CellAccess> {
		return [...(this.cells.get(key)?.values() ?? [])].flat();
	}
	accessesOf(key: string, fn: CoreFunctionId): ReadonlyArray<CellAccess> | undefined {
		return this.cells.get(key)?.get(fn);
	}
	reboundScopes(fn: CoreFunctionId): ReadonlySet<number> | undefined {
		return this.rebound.get(fn);
	}
	walked(fn: CoreFunctionId): CoreFunctionStore {
		return this.#program.function(fn);
	}
	walk(): undefined {
		return undefined;
	}
	walkOf(): undefined {
		return undefined;
	}
	foreign<Result>(
		fn: CoreFunctionId,
		getAnalysis: CellAnalyses,
		read: CellForeignRead<Result>,
	): Result {
		return read(
			() => getAnalysis(fn),
			() => this.#program.function(fn),
		);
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
	refused(): void {}
	exhausted(): void {}

	forget(): void {
		this.proofRevision = {};
		this.facts.clear();
		this.prechecks.clear();
		this.properties.clear();
		this.mutations++;
	}

	version(key: string): Readonly<CellVersion> {
		return this.versions?.get(key) ?? { writes: 0, order: 0 };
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
		if (version === undefined) versions.set(key, (version = { writes: 0, order: 0 }));
		version.order++;
		const writes = (access: CellAccess) => access.write;
		if (!sameAccesses((before ?? []).filter(writes), (after ?? []).filter(writes)))
			version.writes++;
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
 * looked up. At the join, every proved cell must keep its accesses. The proofs' reads of
 * other functions whose committed body or witness changed are replayed there and must
 * give the same results. A use walk whose cell was rescanned, or whose other functions
 * changed, is walked again over the committed accesses in serial order and must find the
 * same outcome, reads and read keys; its visits replace the attempt's in the counters and
 * the memo. Every limit check must come out the same on the committed counters.
 * Publication then leaves the shared state exactly as the serial turn would.
 */
class CellAttempt implements CellProofState {
	readonly shared: SharedCells;
	readonly working: CoreFunctionStore;
	readonly #program: CoreProgram;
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
	readonly #cells = new Map<string, Readonly<CellVersion>>();
	readonly #rebound = new Map<CoreFunctionId, ReadonlySet<number> | undefined>();
	readonly #walks: Array<CellWalk> = [];
	readonly #walkOf = new Map<CellReads, CellWalk>();
	readonly #foreign = new Map<CoreFunctionId, CellForeign>();
	#sharedRevisionUsed = false;
	#needProof = 0;
	#needPrecheck = 0;
	#validatedAt = -1;
	#validation: CorePrimaryFallback | undefined;
	#refused = false;
	// What the join's walks on committed bodies add to the attempt's own counter work.
	#shift: Record<CellCounter, number> = { precheck: 0, proof: 0 };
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
		program: CoreProgram,
		working: CoreFunctionStore,
		reads: CorePrimaryReads,
		budget: number,
	) {
		this.shared = shared;
		this.#program = program;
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

	#consume(key: string): void {
		if (!this.#cells.has(key)) this.#cells.set(key, { ...this.shared.version(key) });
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
	// Reads the dispatch-time store without recording a dependency: the walk that reads it
	// records the store, and the join walks it again when it changed.
	walked(fn: CoreFunctionId): CoreFunctionStore {
		if (fn === this.working.id) return this.working;
		const store = this.#program._primaryCommittedFunction(fn);
		if (store === undefined) throw new Error(`Unknown Core function ${fn}`);
		return store;
	}
	walk(
		key: string,
		write: CellAccess,
		root: CoreValueId,
		counter: CellCounter,
	): CellWalk {
		const walk = new CellWalk(
			key,
			write,
			root,
			counter,
			counter === "precheck"
				? this.precheckWork - this.#startPrecheck
				: this.proofWork - this.#startProof,
			this.working.id,
			this.scan === undefined ? false : this.scan.found.get(key),
			this.#walkOf,
		);
		this.#walks.push(walk);
		return walk;
	}
	walkOf(reads: CellReads): CellWalk | undefined {
		return this.#walkOf.get(reads);
	}
	foreign<Result>(
		fn: CoreFunctionId,
		getAnalysis: CellAnalyses,
		read: CellForeignRead<Result>,
	): Result {
		if (fn === this.working.id)
			return read(
				() => getAnalysis(fn),
				() => this.working,
			);
		let journal = this.#foreign.get(fn);
		if (journal === undefined)
			this.#foreign.set(fn, (journal = new CellForeign(fn, this.walked(fn))));
		const store = journal.store;
		const result = this.#reads.withinReplayable(fn, () =>
			read(
				() => getAnalysis(fn),
				() => store,
			),
		);
		journal.reads.push({
			read,
			result: resultText(result, this.#program.staticDescriptions),
		});
		return result;
	}
	/** A cell query ran inside a replayable read of `fn`. */
	nestedIn(fn: CoreFunctionId): void {
		this.#foreign.get(fn)!.nested = true;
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
	refused(): void {
		this.#refused = true;
	}
	exhausted(key: string): void {
		// Committed counters can only be higher, so the replay would stop at another visit.
		this.#reads.block("static-cell-budget", key);
	}

	/** Revalidates against the shared state the owner refreshed for this turn. */
	validate(): CorePrimaryFallback | undefined {
		this.#validatedAt = this.shared.mutations;
		return (this.#validation = this.#validate());
	}

	#validate(): CorePrimaryFallback | undefined {
		const shared = this.shared;
		if (this.#sharedRevisionUsed && shared.proofRevision !== this.#baseProofRevision)
			return "static-cell-revision";
		for (const isCurrent of this.#lookups.values())
			if (!isCurrent()) return "static-cell";
		for (const [key, seen] of this.#cells)
			if (shared.version(key).writes !== seen.writes) return "static-cell-scan";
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

	/**
	 * Repeats, on the committed state, every foreign read and use walk whose inputs changed.
	 * A walk may take other visits than the attempt's when it finds the same reads; serial
	 * would then have charged those visits from that walk on. `rewalk` gets the most that
	 * earlier walks raised its counter by, so its limit is at most serial's. Limit checks
	 * that passed must still pass with every raise; checks that refused stay refused only
	 * while no walk lowered a counter.
	 */
	recheck(
		replay: (journal: CellForeign) => boolean,
		rewalk: (walk: CellWalk, raised: number) => number | undefined,
	): CorePrimaryFallback | undefined {
		// The records name writes and uses of the scan `validate` accepted; a diagnosing join
		// still asks after a failed validation, when the committed bodies may lack them.
		if (this.#validation !== undefined) return undefined;
		for (const journal of this.#foreign.values()) {
			if (this.#foreignIsCurrent(journal)) continue;
			this.#reads.rechecks++;
			if (!replay(journal)) return "static-cell-replay";
		}
		const shift = { precheck: 0, proof: 0 };
		const raised = { precheck: 0, proof: 0 };
		let lowered = false;
		const visits = new Map<CellReads, number>();
		for (const walk of this.#walks) {
			const result = walk.result;
			// An exhausted walk already stopped the attempt.
			if (result === undefined || result.exhausted || this.#walkIsCurrent(walk)) continue;
			this.#reads.rechecks++;
			const walked = rewalk(walk, raised[walk.counter]);
			if (walked === undefined) return "static-cell-walk";
			const delta = walked - result.visits;
			if (delta === 0) continue;
			visits.set(result, walked);
			// Precheck visits count when walked; any walk's visits count for proof once charged.
			const counters: Array<CellCounter> = [];
			if (walk.counter === "precheck") counters.push("precheck");
			if (this.#charged.has(result)) counters.push("proof");
			for (const counter of counters) {
				shift[counter] += delta;
				if (delta > 0) raised[counter] += delta;
				else lowered = true;
			}
		}
		if (visits.size === 0) return undefined;
		const shared = this.shared;
		if (
			(lowered && this.#refused) ||
			shared.proofWork + this.#needProof + raised.proof > this.#budget ||
			shared.precheckWork + this.#needPrecheck + raised.precheck > this.#budget
		)
			return "static-cell-walk";
		for (const [result, walked] of visits) result.visits = walked;
		this.#shift = shift;
		this.#reads.correctOperation("static-cell-precheck-visits", shift.precheck);
		this.#reads.correctOperation("static-cell-proof-visits", shift.proof);
		return undefined;
	}

	#foreignIsCurrent(journal: CellForeign): boolean {
		const current = this.#program._primaryCommittedFunction(journal.id);
		return (
			current === journal.store &&
			coreFunctionVersionsAreCurrent(current, journal.versions) &&
			current._staticValueWitness() === journal.witness &&
			journal.witness?.revision === journal.witnessRevision
		);
	}

	/** Hands a rebuilt witness for `fn` to the witness fork's publication. */
	replayWitness(fn: CoreFunctionId, replay: CorePrimaryWitnessReplay): void {
		this.#reads.replayWitness(fn, replay);
	}

	#walkIsCurrent(walk: CellWalk): boolean {
		if (this.shared.version(walk.key).order !== this.#cells.get(walk.key)?.order)
			return false;
		for (const [id, { store, versions }] of walk.foreign) {
			const current = this.#program._primaryCommittedFunction(id);
			if (
				current === undefined ||
				current.generation !== store.generation ||
				!coreFunctionVersionsAreCurrent(current, versions)
			)
				return false;
		}
		return true;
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
		shared.proofWork += this.proofWork - this.#startProof + this.#shift.proof;
		shared.precheckWork += this.precheckWork - this.#startPrecheck + this.#shift.precheck;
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
	readonly #shared: SharedCells;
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
		this.#shared = new SharedCells(program);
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
		return reads?.effect(this.#effect, "static-cell-attempt", () => {
			const program = this.#program;
			// The owner's refresh at dispatch, which serial runs at the next query anyway.
			reads.owner(() => program._withPrimaryCommittedState(() => this.#refresh()));
			const shared = this.#shared;
			shared.versions ??= new Map();
			const attempt = new CellAttempt(
				shared,
				program,
				program.primaryWorkingFunction!,
				reads,
				this.#budget,
			);
			const effect: CorePrimaryReadEffect = {
				validate: () => {
					this.#refresh();
					return attempt.validate();
				},
				recheck: () =>
					attempt.recheck(
						(journal) => this.#replay(attempt, journal),
						(walk, raised) => this.#rewalk(attempt, walk, raised),
					),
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
			const replayable = reads.replayable;
			if (replayable !== undefined) attempt.nestedIn(replayable);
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
		// Exhaustion is permanent, so a denial needs no check unless a join walk lowers it.
		if (state.proofWork >= this.#budget) {
			state.refused();
			return undefined;
		}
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
		const write = writes[0]!;
		const precheck = this.#precheck(state, key, accesses, write, getAnalysis);
		if (precheck !== undefined && precheck.reads === undefined) return;
		// Only a fact needs the writer's analysis; a rejected precheck leaves it unread. The
		// proof reads nothing more of a fact it cannot use, so a replay compares only that.
		const fact = state.foreign(write.function, getAnalysis, (facts) => {
			const fact = facts().queryAt(write.value, write.instruction);
			return fact.kind === "known" &&
				fact.operands.length === 0 &&
				(fact.allocationIdentities?.length ?? 0) === 0
				? fact
				: undefined;
		});
		if (
			fact !== undefined &&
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
	#allocation(fn: CoreFunctionStore, write: CellAccess): boolean {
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
		getAnalysis: CellAnalyses,
	): CellReads | undefined {
		const cached = state.prechecks.get(key);
		if (cached !== undefined) return cached;
		// Primitive cells can escape safely; only definite allocations may be rejected early.
		if (
			!state.foreign(write.function, getAnalysis, (_, store) =>
				this.#allocation(store(), write),
			)
		)
			return undefined;
		if (state.precheckWork >= this.#budget) {
			state.precheckRefusals++;
			state.refused();
			return undefined;
		}
		state.requirePrecheck(state.precheckWork + 1);
		const result = this.#scanReads(state, key, accesses, write, "precheck");
		state.precheckWork += result.visits;
		if (result.exhausted) return undefined;
		state.requirePrecheck(state.precheckWork);
		state.prechecks.set(key, result);
		return result;
	}
	#charge(state: CellProofState, reads: CellReads): boolean {
		if (!state.isCharged(reads)) state.charge(reads);
		if (reads.exhausted) return false;
		if (state.proofWork > this.#budget) {
			state.refused();
			return false;
		}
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
		const precheck = this.#precheck(state, key, accesses, write, getAnalysis);
		// Reads in the initializer activation may predate the final descriptors or expose aliases.
		if (
			precheck?.reads === undefined ||
			precheck.reads.some((read) => read.function === write.function)
		)
			return properties;
		const reads = this.#readKeys(state, precheck, getAnalysis);
		const pending = new Map<string, CoreStaticValue>();
		const demanded = new Set(reads.keys);
		if (requestedKey !== undefined) demanded.add(requestedKey);
		for (const property of demanded) {
			const fact = state.foreign(write.function, getAnalysis, (facts) =>
				this.#constantField(facts(), write, property),
			);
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
		const reads = precheck ?? this.#scanReads(state, key, accesses, write, "proof", root);
		if (!this.#charge(state, reads) || reads.reads === undefined) return false;
		return this.#readsOnlyData(description, this.#readKeys(state, reads, getAnalysis));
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
		state: CellProofState,
		reads: CellReads,
		getAnalysis: (fn: CoreFunctionId) => CoreStaticValueAnalysis,
	): CellReadKeys {
		const walk = state.walkOf(reads);
		const keys = new Set<string>();
		let computed = false;
		for (const read of reads.reads ?? []) {
			// The join rechecks the reads of an attempt's own walk together with that walk.
			const fn =
				walk === undefined
					? this.#program.function(read.function)
					: state.walked(read.function);
			const key = this.#readKey(state, fn, read.instruction, getAnalysis);
			walk?.keys.set(readId(read), key);
			if (key === undefined) computed = true;
			else keys.add(key);
		}
		const result = { keys, computed };
		if (walk !== undefined) walk.derived = result;
		return result;
	}
	// A static key needs no analysis of its reader, so the proof depends on none of its facts.
	#readKey(
		state: CellProofState,
		fn: CoreFunctionStore,
		instruction: CoreInstructionId,
		getAnalysis: CellAnalyses,
	): string | undefined {
		if (fn.instructionOpcode(instruction) === Op.loadPropertyStatic)
			return this.#program.stringConstantText(
				fn.instructionAttributes(instruction).stringIndex as number,
			);
		const constant = state.foreign(fn.id, getAnalysis, (facts, store) => {
			const reader = store();
			return facts().constant(
				reader.kernel.operandAt(reader.kernel.instructionOperandStart(instruction) + 1),
			);
		});
		return constant === undefined
			? undefined
			: constant.kind === "undefined"
				? "undefined"
				: String(constant.value);
	}
	#scanReads(
		state: CellProofState,
		key: string,
		accesses: ReadonlyArray<CellAccess>,
		write: CellAccess,
		counter: CellCounter,
		root = write.value,
	): CellReads {
		const limit =
			this.#budget - (counter === "precheck" ? state.precheckWork : state.proofWork);
		const walk = state.walk(key, write, root, counter);
		const reads: Array<CellRead> = [];
		let visits = 0;
		let result: CellReads | undefined;
		for (const access of accesses) {
			const fn = state.walked(access.function);
			const from = reads.length;
			const step = this.#walkAccess(fn, access, write, root, reads, limit - visits);
			visits += step.visits;
			walk?.step(access, fn, step, reads, from);
			if (step.outcome !== "done") {
				const exhausted = step.outcome === "exhausted";
				if (exhausted) state.exhausted(key);
				result = { reads: undefined, visits, exhausted };
				break;
			}
		}
		result ??= { reads, visits, exhausted: false };
		walk?.finish(result);
		return result;
	}
	// Walks the uses of one access in `fn` for at most `limit` visits, appending its reads.
	#walkAccess(
		fn: CoreFunctionStore,
		access: CellAccess,
		write: CellAccess,
		root: CoreValueId,
		reads: Array<CellRead>,
		limit: number,
	): CellStep {
		const pending = access === write ? [root, access.value] : [access.value],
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
		let visits = 0;
		while (pending.length > 0) {
			const value = pending.pop()!;
			if (seen.has(value)) continue;
			seen.add(value);
			if (fn.kernel.valueFirstHandlerUse(value) >= 0)
				return { visits, outcome: "rejected" };
			for (
				let use = fn.kernel.valueFirstUse(value);
				use >= 0;
				use = fn.kernel.useNext(use)
			) {
				if (++visits > limit) return { visits, outcome: "exhausted" };
				const instruction = fn.kernel.useInstruction(use),
					operand = fn.kernel.useOperand(use);
				if (access.function === write.function && instruction === write.instruction)
					continue;
				if (fn.instructionCode(instruction) < 0) return { visits, outcome: "rejected" };
				const opcode = fn.instructionOpcodeName(instruction);
				if (opcode === "move") {
					pending.push(fn.kernel.resultAt(fn.kernel.instructionResultStart(instruction)));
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
					reads.push({ function: fn.id, instruction });
					continue;
				}
				return { visits, outcome: "rejected" };
			}
		}
		return { visits, outcome: "done" };
	}
	/**
	 * Replays `journal`'s reads on the committed function with a fresh analysis that forks
	 * its committed witness, as serial would read it at this turn. A read that would run a
	 * cell query is refused, since its memo and budget effects would need a replay of their
	 * own. When every result matches, publication installs the replay's witness. The
	 * descriptions it interned are dropped: the attempt publishes its own, which hold the
	 * same content for everything a result refers to, and description IDs order nothing.
	 */
	#replay(attempt: CellAttempt, journal: CellForeign): boolean {
		const program = this.#program;
		if (journal.nested || !program.hasFunction(journal.id)) return false;
		const store = program.function(journal.id);
		const base = store._staticValueWitness();
		const context = this.#context;
		const witness =
			base?.context === context ? base.fork() : new CoreStaticValueExclusions(context);
		let analysis: CoreStaticValueAnalysis | undefined;
		const facts = () => (analysis ??= this.#replayAnalysis(store, witness));
		const matches = program._withDescriptionOverlay((descriptions) => {
			try {
				for (const { read, result } of journal.reads)
					if (
						resultText(
							read(facts, () => store),
							descriptions,
						) !== result
					)
						return false;
				return true;
			} catch (error) {
				if (error instanceof CellReplayRefused) return false;
				throw error;
			}
		});
		if (!matches) return false;
		if (analysis !== undefined)
			attempt.replayWitness(journal.id, {
				store,
				base,
				baseRevision: base?.revision,
				witness,
				install: base?.context !== context || witness.revision !== base.revision,
			});
		return true;
	}
	#replayManager: CoreAnalysisManager | undefined;
	// Mirrors the static-value analysis a session builds, over a cell index that refuses.
	#replayAnalysis(
		store: CoreFunctionStore,
		witness: CoreStaticValueExclusions,
	): CoreStaticValueAnalysis {
		const program = this.#program;
		const context = this.#context;
		const manager = (this.#replayManager ??= new CoreAnalysisManager(
			program,
			context,
			new CoreOptimizationReportBuilder(program, "off"),
		));
		const request = { scope: "function", function: store.id } as const;
		return new CoreStaticValueAnalysis(
			program,
			store,
			() => manager.get(CORE_CONTROL_FLOW_BUNDLE_ANALYSIS, request).exceptional(),
			65536,
			context,
			() => manager.get(CORE_LOCAL_MEMORY_VERSIONS_ANALYSIS, request),
			{
				contains: (fn, load) => {
					const key = cellKey(fn, load);
					return key !== undefined && this.#closed.has(key);
				},
				revision: () => this.revision,
				query: () => {
					throw new CellReplayRefused();
				},
			},
			witness,
		);
	}
	/**
	 * Walks `walk` again over the committed accesses in serial order, within the limit the
	 * committed counters leave it after `raised` more work. Serial repeats the working
	 * function's recorded steps while every earlier answer matched, so only other functions
	 * are walked on their committed bodies. The walk holds when its outcome, reads and read
	 * keys match; its reads then take serial order, so the published memo is the one serial
	 * leaves, and it returns the visits serial would charge.
	 */
	#rewalk(attempt: CellAttempt, walk: CellWalk, raised: number): number | undefined {
		const shared = this.#shared;
		const program = this.#program;
		const own = attempt.working.id;
		const accesses: Array<CellAccess> = [];
		for (const [functionId, found] of shared.cells.get(walk.key) ?? [])
			if (!walk.rescanned || functionId !== own) accesses.push(...found);
		if (walk.own !== undefined) accesses.push(...walk.own);
		const recorded = walk.write;
		const write = accesses.find(
			(access) =>
				access.write &&
				access.function === recorded.function &&
				access.instruction === recorded.instruction &&
				access.value === recorded.value,
		);
		if (write === undefined) return undefined;
		const limit =
			this.#budget -
			walk.offset -
			raised -
			(walk.counter === "precheck" ? shared.precheckWork : shared.proofWork);
		const reads: Array<CellRead> = [];
		let visits = 0;
		let outcome: CellStep["outcome"] = "done";
		for (const access of accesses) {
			let step: CellStep;
			if (access.function === own) {
				const ownStep = walk.steps.get(access.instruction);
				if (ownStep === undefined) return undefined;
				// A shorter limit stops the same walk at its first visit past it.
				if (ownStep.visits > limit - visits)
					step = { visits: limit - visits + 1, outcome: "exhausted" };
				else {
					step = ownStep;
					for (const instruction of ownStep.reads)
						reads.push({ function: own, instruction });
				}
			} else
				step = this.#walkAccess(
					program.function(access.function),
					access,
					write,
					walk.root,
					reads,
					limit - visits,
				);
			visits += step.visits;
			if (step.outcome !== "done") {
				outcome = step.outcome;
				break;
			}
		}
		const result = walk.result!;
		if (
			outcome === "exhausted" ||
			(outcome === "rejected") !== (result.reads === undefined)
		)
			return undefined;
		if (result.reads === undefined) return visits;
		if (!sameReads(result.reads, reads)) return undefined;
		if (walk.derived !== undefined && !this.#sameKeys(walk, reads, own)) return undefined;
		result.reads.splice(0, result.reads.length, ...reads);
		return visits;
	}
	#sameKeys(
		walk: CellWalk,
		reads: ReadonlyArray<CellRead>,
		own: CoreFunctionId,
	): boolean {
		const derived = walk.derived!;
		const keys = new Set<string>();
		let computed = false;
		for (const read of reads) {
			const fn =
				read.function === own ? undefined : this.#program.function(read.function);
			let key: string | undefined;
			if (
				fn !== undefined &&
				fn.instructionOpcode(read.instruction) === Op.loadPropertyStatic
			)
				key = this.#program.stringConstantText(
					fn.instructionAttributes(read.instruction).stringIndex as number,
				);
			else {
				// A computed key came from its reader's analysis, which the attempt recorded
				// as a read of the reader's whole function.
				const id = readId(read);
				if (!walk.keys.has(id)) return false;
				key = walk.keys.get(id);
			}
			if (key === undefined) computed = true;
			else keys.add(key);
		}
		return (
			computed === derived.computed &&
			keys.size === derived.keys.size &&
			[...keys].every((key) => derived.keys.has(key))
		);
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

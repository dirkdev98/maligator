import { findOwnData } from "./available.ts";
import { dominatorTree } from "./dominators.ts";
import type { DominatorTree } from "./dominators.ts";
import {
	blockOf,
	compact,
	definesValue,
	FamilyFlag,
	familyIr,
	hasFamilyFlag,
	hasLoop,
	indexPhis,
	indexPredecessors,
	indexTakers,
	indexUses,
	lacksFamilyFlag,
	leaveWith,
	leftWith,
	NO_PHIS,
	NO_SOURCE,
	observeStructuralSkips,
	Op,
	PLACED_POSITIONS,
	rewrittenOperations,
	sameEdges,
} from "./ir.ts";
import type {
	FamilyIr,
	Graph,
	PhiIndex,
	PredecessorIndex,
	TakerIndex,
	UseIndex,
} from "./ir.ts";
import { LIMITS, shareOf } from "./limits.ts";
import type { LimitsProfile } from "./limits.ts";
import { liveness } from "./liveness.ts";
import type { Liveness } from "./liveness.ts";
import { analyzeLoopChecks, findLoops, repeatedBlocks } from "./loops.ts";
import type { LoopChecks, Loops } from "./loops.ts";
import { fresh, Scratch } from "./scratch.ts";
import type { Allocator } from "./scratch.ts";
import {
	analyzeInt32,
	findProofs,
	NO_PROOFS,
	guessesResults,
	inferInt32,
	kindsIn,
	noWork,
	provesSame,
	solveTypes,
} from "./types.ts";
import type { Int32Facts, Proofs, SolvedTypes, SolverWork } from "./types.ts";
import { buildValueFates, buildValueSources } from "./value-answers.ts";
import type { ValueFates, ValueSources } from "./value-answers.ts";
import { ANY } from "./value-types.ts";
import { verifySsa } from "./verify-ssa.ts";

/** What a pass can ask about a family, with what each answer is. */
interface AnswerTypes {
	phis: PhiIndex;
	uses: UseIndex;
	takers: TakerIndex;
	/** The block of each operation. */
	blocks: Int32Array;
	predecessors: PredecessorIndex;
	dominators: DominatorTree;
	loops: Loops;
	loopChecks: LoopChecks;
	/** Where each value that isn't a constant is live, whatever register it may get. */
	liveness: Liveness;
	/** Where each value comes from. */
	sources: ValueSources;
	/** What happens to each value. */
	fates: ValueFates;
	/** What the branches that lead to a block prove there. */
	proofs: Proofs;
	/**
	 * The named accesses that reach an own, writable data property for certain, increasing. The
	 * effects of such an access are fewer than those of any other.
	 */
	ownData: Int32Array;
	/** The types that hold whatever `Math` calls return. */
	types: SolvedTypes;
	/** The types that hold while every `MathCall` and guarded callee is the one expected. */
	speculativeTypes: SolvedTypes;
	/** Which Numbers to keep as int32. */
	int32: SolvedInt32;
	/** Their bounds, as the exits that each needs. */
	ranges: SolvedRanges;
}

export type Question = keyof AnswerTypes;

type TypeQuestion = "types" | "speculativeTypes";

/** The questions whose answer a quota pays for, which `FamilyAnalysis` has a method for each. */
type SolvedQuestion = TypeQuestion | "int32" | "ranges";

function isTypeQuestion(question: Question): question is TypeQuestion {
	return question === "types" || question === "speculativeTypes";
}

interface SolvedInt32 {
	readonly values: Uint8Array;
	/** What solving it takes from a quota that has as much. */
	readonly revisits: number;
}

interface SolvedRanges {
	readonly facts: Int32Facts;
	readonly revisits: number;
	/** What the quota had left when the solve began. */
	readonly quota: number;
	/** Whether that was enough, so that any larger one gives the same. */
	readonly finished: boolean;
}

/** Which part of the compiler works on a revision. */
export type AnalysisConsumer =
	| "optimize"
	| "calls"
	| "suspend"
	| "entries"
	| "arm64"
	| "x64"
	| "portable";

/**
 * Why a revision's answers are gone: a pass replaced its IR, its consumer left it
 * unfinished, as after a throw, its last consumer was done, the worker needed the
 * room before the next consumer came, or the quota ran out before the types were as
 * narrow as the next consumer may need them.
 */
export type AnswerLoss = "replaced" | "cancelled" | "finished" | "evicted" | "too wide";

/**
 * What a rewrite changed, each reason including those before it. Up to `transfers` every
 * operation keeps its ID and every edge stays.
 */
export type RewriteReason =
	/** Source positions, and what no question looks at. */
	| "positions"
	/** What some operations do with the operands they had, or the kinds they give. */
	| "values"
	/** Which values some operations read, but not what a jump passes or a suspension saves. */
	| "operands"
	/** Those as well. */
	| "transfers"
	/** A graph of the revision was laid out, so that every operation may have another ID. */
	| "layout"
	/** Anything. */
	| "control flow";

/** What a pass can say of a family that it made by itself. */
export type InPlaceReason = Exclude<RewriteReason, "layout">;

export interface AnalysisCounters {
	readonly scansSkipped: Readonly<Partial<Record<FamilyFlag, number>>>;
	readonly indexBuilds: Readonly<Partial<Record<Question, number>>>;
	readonly reused: Readonly<Partial<Record<Question, number>>>;
	readonly invalidations: Readonly<Partial<Record<RewriteReason, number>>>;
	/** The answers that rewrites dropped, per question and reason. */
	readonly lost: Readonly<
		Partial<Record<Question, Readonly<Partial<Record<RewriteReason, number>>>>>
	>;
	/** The solves that went on from what was left of an earlier one. */
	readonly restarts: Readonly<Partial<Record<Question, number>>>;
}

export interface QuestionCounts {
	requests: number;
	computations: number;
	/** Operations and blocks the computations stepped over, prefix sums included. */
	visits: number;
	/** The operations they looked at out of turn, which is what a quota pays for. */
	revisits: number;
	/** The visits that took back what was assumed, once a quota had run out. */
	safety: number;
	/** Bytes of the computed columns, each zeroed when the revision ends. */
	bytes: number;
}

/** What one consumer asked of a revision, reported to the observer when it is done. */
export interface AnalysisReport {
	/** The revision, whose identity joins what its consumers asked at different times. */
	readonly ir: FamilyIr;
	readonly consumer: AnalysisConsumer;
	readonly questions: Readonly<Record<Question, QuestionCounts>>;
	readonly ended: AnswerLoss | "handed over";
	/**
	 * Bytes this worker held for columns when the consumer was done: those in its buffer, and
	 * the buffers that this consumer took over and that wait for another one.
	 */
	readonly liveBytes: number;
	/** The first question computed again after its answer was lost, and to what. */
	readonly rebuilt?: { readonly question: Question; readonly because: AnswerLoss };
	/** Counts since this worker's observer began, including work outside a consumer. */
	readonly counters: AnalysisCounters;
}

let observer: ((report: AnalysisReport) => void) | undefined;
let counters:
	| {
			scansSkipped: Partial<Record<FamilyFlag, number>>;
			indexBuilds: Partial<Record<Question, number>>;
			reused: Partial<Record<Question, number>>;
			invalidations: Partial<Record<RewriteReason, number>>;
			lost: Partial<Record<Question, Partial<Record<RewriteReason, number>>>>;
			restarts: Partial<Record<Question, number>>;
	  }
	| undefined;

type StorageEvent = "published" | "carried" | "read" | AnswerLoss;
type ObserveStorage = (
	consumer: AnalysisConsumer | undefined,
	question: Question,
	event: StorageEvent,
	copied: number,
	owned: number,
	producer?: AnalysisConsumer,
	publishedWhileWaiting?: number,
) => void;

let storageObserver: ObserveStorage | undefined;
let storageOrdinal = 0;
let published = new WeakMap<
	object,
	{
		producer: AnalysisConsumer | undefined;
		copied: number;
		bytes: number;
		ordinal: number;
		read: boolean;
	}
>();

/** Reports the storage published for another consumer and its first subsequent use. */
export function observeAnalysisStorage(observe: ObserveStorage | undefined): void {
	storageObserver = observe;
	storageOrdinal = 0;
	published = new WeakMap();
}

function readStored(
	consumer: AnalysisConsumer | undefined,
	question: Question,
	answer: object,
): void {
	const first = published.get(answer);
	if (first === undefined || first.read) return;
	first.read = true;
	storageObserver?.(
		consumer,
		question,
		"read",
		first.copied,
		first.bytes,
		first.producer,
		storageOrdinal - first.ordinal,
	);
}

function reportStored(
	consumer: AnalysisConsumer | undefined,
	answers: Answers,
	taken: Answers,
	kept: Answers,
	freshColumns: boolean,
): void {
	if (storageObserver === undefined) return;
	for (const question of QUESTION_NAMES) {
		const answer = answers[question];
		const saved = kept[question];
		if (saved === undefined || answer === undefined) continue;
		if (answer === taken[question]) {
			storageObserver(consumer, question, "carried", 0, 0);
			continue;
		}
		let copied = 0;
		const rule = ruleOf(question);
		rule.copy(answer, (column) => {
			copied += column.byteLength;
			return column;
		});
		const owned = rule.owns?.bytes(answer) ?? 0;
		if (copied + owned === 0) continue;
		const transferred = {
			producer: consumer,
			copied: freshColumns ? 0 : copied,
			bytes: copied + owned,
			ordinal: ++storageOrdinal,
			read: false,
		};
		storageObserver(
			consumer,
			question,
			"published",
			transferred.copied,
			transferred.bytes,
		);
		published.set(saved, transferred);
	}
}

function count<Key extends string | number>(
	counts: Partial<Record<Key, number>> | undefined,
	key: Key,
	amount = 1,
): void {
	if (counts !== undefined) counts[key] = (counts[key] ?? 0) + amount;
}

/**
 * Diagnostic mode: reports every analysis that begins from now on. Counting is per
 * worker and off unless a tool or test asks for it.
 */
export function observeAnalyses(
	observe: ((report: AnalysisReport) => void) | undefined,
): void {
	observer = observe;
	losses = new WeakMap();
	counters =
		observe === undefined
			? undefined
			: {
					scansSkipped: {},
					indexBuilds: {},
					reused: {},
					invalidations: {},
					lost: {},
					restarts: {},
				};
	observeStructuralSkips(
		observe === undefined ? undefined : (flag) => count(counters?.scansSkipped, flag),
	);
}

/** One analysis's counts, for the observer it began under. */
interface Diary {
	readonly observe: (report: AnalysisReport) => void;
	readonly questions: Record<Question, QuestionCounts>;
	/** Why each answer that earlier work on this family had is gone. */
	readonly lost: Map<Question, AnswerLoss>;
	rebuilt: AnalysisReport["rebuilt"];
}

/** What revisions lost under this observer, however many families came in between. */
let losses = new WeakMap<FamilyIr, ReadonlyMap<Question, AnswerLoss>>();

function openDiary(
	observe: Diary["observe"],
	lost: ReadonlyMap<Question, AnswerLoss> | undefined,
): Diary {
	const none = (): QuestionCounts => ({
		requests: 0,
		computations: 0,
		visits: 0,
		revisits: 0,
		safety: 0,
		bytes: 0,
	});
	return {
		observe,
		questions: Object.fromEntries(
			QUESTION_NAMES.map((question) => [question, none()]),
		) as Record<Question, QuestionCounts>,
		lost: new Map(lost),
		rebuilt: undefined,
	};
}

/**
 * The buffer every analysis of this worker computes in. Compilation neither runs user
 * code nor nests, so one buffer and one live analysis serve every family.
 */
const buffer = new Scratch();
let live: FamilyAnalysis | undefined;

/** What computing an answer took, as `QuestionCounts` has it. */
interface Cost {
	visits: number;
	bytes: number;
}

/** What a rewrite did to a revision, for the rule that says what is left of an answer. */
interface Change {
	readonly reason: RewriteReason;
	readonly from: FamilyIr;
	readonly to: FamilyIr;
	/** Whether both have the same blocks with the same edges between them. */
	readonly keepsEdges: boolean;
	/** For a new layout: the new ID of each operation, or -1 for one that is gone. */
	readonly places: Int32Array | undefined;
	/**
	 * The operations, as the new revision numbers them, that may give something else for the
	 * same kinds of operands or that read another value. Undefined when nobody can tell.
	 */
	readonly changed: () => ReadonlyArray<number> | undefined;
	/** For columns that don't have to last longer than the analysis that ends. */
	readonly alloc: Allocator;
}

type Column = <View extends Int32Array | Uint8Array | Float64Array>(view: View) => View;

/** All there is to one question. */
interface Rule<Answer> {
	/** Computes the answer from the revision and what it asks about that itself. */
	build(analysis: FamilyAnalysis, alloc: Allocator, cost: Cost): Answer;
	/** The answer with `column` applied to each typed array in it, always in the same order. */
	copy(answer: Answer, column: Column): Answer;
	/** Whether the next stage uses this after the current consumer finishes. */
	readonly handoff?: (consumer: AnalysisConsumer) => boolean;
	/** What still holds after a rewrite: the answer, a part to go on from, or undefined. */
	keep(answer: Answer, change: Change): Answer | undefined;
	/** For an answer that has storage of its own, which `copy` then leaves as it is. */
	readonly owns?: {
		bytes(answer: Answer): number;
		/** All that it says of one value, for the checked configuration to compare. */
		about(answer: Answer, value: number): unknown;
	};
}

const keepIndex = <Answer>(answer: Answer, { reason }: Change): Answer | undefined =>
	reason === "positions" || reason === "values" ? answer : undefined;

const keepTransfers = <Answer>(answer: Answer, change: Change): Answer | undefined =>
	change.reason === "operands" ? answer : keepIndex(answer, change);

const keepEdges = <Answer>(answer: Answer, { keepsEdges }: Change): Answer | undefined =>
	keepsEdges ? answer : undefined;

const keepAll = <Answer>(answer: Answer, { reason }: Change): Answer | undefined =>
	reason === "positions" ? answer : undefined;

/** A question that is solved with a quota has its own way to an answer. */
function hasQuota(): never {
	throw new Error("this question is asked with a quota");
}

/**
 * Every question about a family. The entry of one has all that the compiler knows about it:
 * how to compute an answer, which columns to copy when that has to outlast the worker's
 * buffer, and what a rewrite leaves of it.
 */
const QUESTIONS: { readonly [Asked in Question]: Rule<AnswerTypes[Asked]> } = {
	phis: {
		build({ ir }, alloc, cost) {
			const phis = indexPhis(ir, alloc, cost);
			cost.bytes += phiBytes(phis);
			return phis;
		},
		copy: ({ phiStart, phiValues, phiJumps }, column) => ({
			phiStart: column(phiStart),
			phiValues: column(phiValues),
			phiJumps: column(phiJumps),
		}),
		keep: keepTransfers,
	},
	uses: {
		build({ ir }, alloc, cost) {
			const uses = indexUses(ir, alloc);
			cost.visits += 3 * ir.length;
			cost.bytes += uses.userStart.byteLength + uses.users.byteLength;
			return uses;
		},
		copy: ({ userStart, users }, column) => ({
			userStart: column(userStart),
			users: column(users),
		}),
		keep: keepIndex,
	},
	takers: {
		build(analysis, alloc, cost) {
			const { ir, phis } = analysis;
			const found = indexTakers(ir, phis, alloc);
			cost.visits += 2 * (ir.length + phis.phiValues.length);
			cost.bytes +=
				found.takerStart.byteLength +
				found.takers.byteLength +
				found.takerJumps.byteLength;
			return found;
		},
		copy: ({ takerStart, takers, takerJumps }, column) => ({
			takerStart: column(takerStart),
			takers: column(takers),
			takerJumps: column(takerJumps),
		}),
		handoff: (consumer) => consumer !== "optimize",
		keep: keepTransfers,
	},
	blocks: {
		build({ ir }, alloc, cost) {
			const blocks = blockOf(ir, alloc);
			cost.visits += ir.length;
			cost.bytes += blocks.byteLength;
			return blocks;
		},
		copy: (blocks, column) => column(blocks),
		// A layout that moves nothing out of its block is too rare to look for.
		keep: (blocks, { reason }) =>
			reason === "layout" || reason === "control flow" ? undefined : blocks,
	},
	predecessors: {
		build({ ir }, alloc, cost) {
			const found = indexPredecessors(ir, alloc);
			cost.visits += 3 * ir.blocks;
			cost.bytes += found.predecessorStart.byteLength + found.predecessors.byteLength;
			return found;
		},
		copy: ({ predecessorStart, predecessors }, column) => ({
			predecessorStart: column(predecessorStart),
			predecessors: column(predecessors),
		}),
		keep: keepEdges,
	},
	dominators: {
		build({ ir }, alloc, cost) {
			const tree = dominatorTree(ir, alloc);
			// Its linking, evaluation and numbering passes, and their temporary columns.
			cost.visits += 6 * ir.blocks;
			cost.bytes += 4 * (9 * ir.blocks + 3 * tree.reachable);
			return tree;
		},
		copy: ({ reachable, start, end }, column) => ({
			reachable,
			start: column(start),
			end: column(end),
		}),
		keep: keepEdges,
	},
	loops: {
		build(analysis, alloc, cost) {
			const found = findLoops(analysis, alloc);
			if (found === undefined) throw new Error(`${analysis.ir.name} has no loop`);
			cost.visits += 2 * analysis.ir.blocks;
			cost.bytes += 17 * analysis.ir.blocks;
			return found;
		},
		copy: ({ innermost, parent, start, end, repeats }, column) => ({
			innermost: column(innermost),
			parent: column(parent),
			start: column(start),
			end: column(end),
			repeats: column(repeats),
		}),
		keep: keepEdges,
	},
	loopChecks: {
		build(analysis, alloc, cost) {
			const checks = analyzeLoopChecks(analysis, alloc);
			cost.visits += analysis.ir.length + analysis.ir.blocks + checks.steps;
			QUESTIONS.loopChecks.copy(checks, (view) => {
				cost.bytes += view.byteLength;
				return view;
			});
			return checks;
		},
		copy: ({ count, proofOf, header, receiver, limit, extra, steps }, column) => ({
			count,
			proofOf: column(proofOf),
			header: column(header),
			receiver: column(receiver),
			limit: column(limit),
			extra: column(extra),
			steps,
		}),
		keep: keepAll,
	},
	liveness: {
		build(analysis, alloc, cost) {
			const live = liveness(analysis, alloc);
			cost.visits += analysis.ir.length + live.ranges.length;
			QUESTIONS.liveness.copy(live, (view) => {
				cost.bytes += view.byteLength;
				return view;
			});
			return live;
		},
		copy: ({ end, rangeIndex, ranges, weight, blockWeight }, column) => ({
			end: column(end),
			rangeIndex: column(rangeIndex),
			ranges: column(ranges),
			weight: column(weight),
			blockWeight: column(blockWeight),
		}),
		keep: keepAll,
	},
	sources: {
		build(analysis, _alloc, cost) {
			const sources = buildValueSources(analysis);
			cost.visits += sources.visits;
			cost.bytes += sources.bytes;
			return sources;
		},
		copy: (sources) => sources,
		handoff: (consumer) => consumer !== "optimize",
		keep: keepAll,
		owns: {
			bytes: ({ bytes }) => bytes,
			about: (sources, value) => sources.of(value),
		},
	},
	fates: {
		build(analysis, _alloc, cost) {
			const fates = buildValueFates(analysis);
			cost.bytes += fates.bytes;
			return fates;
		},
		copy: (fates) => fates,
		keep: keepAll,
		owns: {
			bytes: ({ bytes }) => bytes,
			about: (fates, value) => [...fates.of(value)],
		},
	},
	proofs: {
		build: (analysis, alloc, cost) => findProofs(analysis.ir, analysis, alloc, cost),
		copy: (proofs, column) => ({
			conditions: column(proofs.conditions),
			factStart: column(proofs.factStart),
			factValues: column(proofs.factValues),
			factBlocks: column(proofs.factBlocks),
			factTests: column(proofs.factTests),
			factKinds: column(proofs.factKinds),
			factRelations: column(proofs.factRelations),
			factOthers: column(proofs.factOthers),
			testsKinds: proofs.testsKinds,
		}),
		// A test that reads another value, and a branch with another test, are as good as new, and
		// a layout moves the operations that all of it names. Finding them again is one look at
		// the end of each block.
		keep(proofs, change) {
			if (change.reason === "positions") return proofs;
			if (change.reason !== "values") return undefined;
			const isSame = (index: number) => provesSame(change.from, change.to, index);
			return change.changed()?.every(isSame) === true ? proofs : undefined;
		},
	},
	ownData: {
		build(analysis, alloc, cost) {
			const accesses = findOwnData(analysis);
			cost.visits += 2 * analysis.ir.length;
			cost.bytes += accesses.byteLength;
			return accesses;
		},
		copy: (accesses, column) => column(accesses),
		// The walk that proves them has a budget and forgets what a block with several ways in may
		// have changed, so what it finds of a rewritten family doesn't follow from this.
		keep: keepAll,
	},
	types: { build: hasQuota, copy: copyTypes, keep: keepTypes },
	speculativeTypes: { build: hasQuota, copy: copyTypes, keep: keepTypes },
	int32: {
		build: hasQuota,
		copy: ({ values, revisits }, column) => ({ values: column(values), revisits }),
		keep: keepAll,
	},
	ranges: {
		build: hasQuota,
		copy: ({ facts, ...rest }, column) => ({
			...rest,
			facts: {
				hazards: column(facts.hazards),
				nonNegative: column(facts.nonNegative),
				wrapped: column(facts.wrapped),
				wide: column(facts.wide),
				bounds: facts.bounds && {
					low: column(facts.bounds.low),
					high: column(facts.bounds.high),
				},
			},
		}),
		keep: keepAll,
	},
};

const QUESTION_NAMES = Object.keys(QUESTIONS) as ReadonlyArray<Question>;

/** The rule of a question that the code asking for it doesn't know. */
function ruleOf(question: Question): Rule<unknown> {
	return QUESTIONS[question];
}

function copyTypes(solved: SolvedTypes, column: Column): SolvedTypes {
	const { first, kinds, changed, tested } = solved;
	const kept = column(first);
	return {
		...solved,
		first: kept,
		kinds: kinds === first ? kept : kinds && column(kinds),
		changed: changed && column(changed),
		tested: column(tested),
	};
}

/**
 * Has the types follow a rewrite. What `first` says of an operation follows from that one and
 * those before it, so it holds until one of them changes, and `solveTypes` evaluates only
 * what the changed ones reach. What read a value that a branch tested counts as changed, since
 * the branch can be gone or the reader elsewhere. What a loop widens depends on the order in
 * which that goes around, so the finished types only hold while nothing changes at all.
 */
function keepTypes(solved: SolvedTypes, change: Change): SolvedTypes | undefined {
	const { reason, from, to, places, alloc } = change;
	if (reason === "positions") return solved;
	const changed = change.changed();
	if (changed === undefined) return undefined;
	if (places === undefined && changed.length === 0) return solved;
	const pending = [...changed];
	for (const before of [solved.changed ?? [], solved.tested])
		for (const index of before) {
			const place = places === undefined ? index : places[index]!;
			if (place >= 0) pending.push(place);
		}
	let { first } = solved;
	if (places !== undefined) {
		// A jump that the layout added gives nothing, as any other that this leaves out.
		first = alloc.uint8(to.length).fill(ANY);
		for (let index = 0; index < from.length; index++)
			if (places[index]! >= 0) first[places[index]!] = solved.first[index]!;
	}
	return {
		first,
		kinds: undefined,
		revisits: 0,
		changed: Int32Array.from(pending),
		tested: new Int32Array(),
	};
}

/** Every field is always there, so the getters below read one hidden class. */
type Answers = { [Asked in Question]: AnswerTypes[Asked] | undefined };

const NO_ANSWERS = Object.fromEntries(
	QUESTION_NAMES.map((question) => [question, undefined]),
) as Answers;

function copyAnswers(from = NO_ANSWERS, keepsSolved = true): Answers {
	const solved = keepsSolved ? from : NO_ANSWERS;
	return {
		phis: from.phis,
		uses: from.uses,
		takers: from.takers,
		blocks: from.blocks,
		predecessors: from.predecessors,
		dominators: from.dominators,
		loops: from.loops,
		loopChecks: from.loopChecks,
		liveness: from.liveness,
		sources: from.sources,
		fates: from.fates,
		proofs: from.proofs,
		ownData: from.ownData,
		types: solved.types,
		speculativeTypes: solved.speculativeTypes,
		int32: solved.int32,
		ranges: solved.ranges,
	};
}

/**
 * Gets a value that a phi receives, the jump that passes it, and which of the edges into the
 * phi's block that is, in the order of the blocks they come from. Returns whether to go on.
 */
type VisitInput = (value: number, jump: number, edge: number) => boolean;

const NO_REVISITS = { revisits: 0, safety: 0 };

interface Waiting {
	readonly answers: Answers;
	/** The size of the buffers that the columns keep alive, however little they use of them. */
	readonly bytes: number;
}

/**
 * Bounds the buffers that wait for a next consumer. In a cold build most families wait
 * from their module's outline until every module has one; a few thousand families stay
 * below this, and what a larger application loses is computed again.
 */
const MAX_WAITING_BYTES = 8 * 1024 * 1024;

const WAITING_BATCH_BYTES = MAX_WAITING_BYTES / 16;
const WAITING_BATCH_ENTRIES = 1024;

/** Where the answers of a family are until its next consumer takes them. */
interface Left {
	readonly batch: WaitingBatch;
	readonly at: number;
}

/**
 * Answers that lose their room together when others need it, in the order in which they
 * were left. Only the batch holds them, so one that is emptied lets go of all at once.
 */
interface WaitingBatch {
	readonly entries: Array<Waiting | undefined>;
	/** Of the entries that nobody took. */
	bytes: number;
}

const waitingBatches: Array<WaitingBatch> = [];
let waitingBytes = 0;

function waitingFor(ir: FamilyIr): Waiting | undefined {
	const left = leftWith(ir) as Left | undefined;
	return left?.batch.entries[left.at];
}

function leaveWaiting(ir: FamilyIr, waiting: Waiting): void {
	takeWaiting(ir);
	const { bytes } = waiting;
	while (waitingBytes + bytes > MAX_WAITING_BYTES) {
		const oldest = waitingBatches.shift()!;
		waitingBytes -= oldest.bytes;
		oldest.entries.length = 0;
	}
	let batch = waitingBatches.at(-1);
	if (
		batch === undefined ||
		batch.bytes + bytes > WAITING_BATCH_BYTES ||
		batch.entries.length === WAITING_BATCH_ENTRIES
	) {
		batch = { entries: [], bytes: 0 };
		waitingBatches.push(batch);
	}
	leaveWith(ir, { batch, at: batch.entries.push(waiting) - 1 } satisfies Left);
	batch.bytes += bytes;
	waitingBytes += bytes;
}

/** Where a column of this type can start in a buffer of which `used` bytes are taken. */
function alignedTo(view: { readonly BYTES_PER_ELEMENT: number }, used: number): number {
	return Math.ceil(used / view.BYTES_PER_ELEMENT) * view.BYTES_PER_ELEMENT;
}

/**
 * Keeps `answers` for the next consumer of `ir`. What is in `taken`, which an earlier
 * consumer handed over, is off the worker's buffer already. Each other column is copied
 * into one new buffer of exactly their size. An aside already allocated its columns off
 * scratch, so it leaves those columns where they are.
 */
function wait(
	ir: FamilyIr,
	answers: Answers,
	taken: Waiting,
	from?: AnalysisConsumer,
	freshColumns = false,
	producer = from,
): void {
	let copied = 0;
	let bytes = 0;
	let retainsTaken = false;
	let kept: Record<Question, unknown> = answers;
	const columns: Array<Question> = [];
	const size: Column = (view) => {
		if (freshColumns) bytes += view.byteLength;
		else copied = alignedTo(view, copied) + view.byteLength;
		return view;
	};
	for (const question of QUESTION_NAMES) {
		const answer = answers[question];
		if (answer === undefined) continue;
		const rule = ruleOf(question);
		if (from !== undefined && rule.handoff?.(from) === false) {
			if (kept === answers) kept = copyAnswers(answers);
			kept[question] = undefined;
		} else if (answer === taken.answers[question]) {
			retainsTaken = true;
		} else if (rule.owns !== undefined) {
			bytes += rule.owns.bytes(answer);
		} else {
			const before = copied;
			rule.copy(answer, size);
			if (copied !== before) columns.push(question);
		}
	}
	bytes += copied + (retainsTaken ? taken.bytes : 0);
	if (bytes === 0 || bytes > MAX_WAITING_BYTES) return;
	if (copied !== 0) {
		if (kept === answers) kept = copyAnswers(answers);
		const copies = new ArrayBuffer(copied);
		let used = 0;
		const copy: Column = (view) => {
			const at = alignedTo(view, used);
			used = at + view.byteLength;
			return copyInto(copies, at, view);
		};
		for (const question of columns)
			kept[question] = ruleOf(question).copy(answers[question], copy);
	}
	leaveWaiting(ir, { answers: kept as Answers, bytes });
	if (storageObserver !== undefined)
		reportStored(producer, answers, taken.answers, kept as Answers, freshColumns);
}

function copyInto<View extends Int32Array | Uint8Array | Float64Array>(
	buffer: ArrayBuffer,
	at: number,
	view: View,
): View {
	const Copy = view.constructor as new (
		buffer: ArrayBuffer,
		at: number,
		length: number,
	) => View;
	const copy = new Copy(buffer, at, view.length);
	copy.set(view);
	return copy;
}

const NO_WAITING: Waiting = { answers: NO_ANSWERS, bytes: 0 };

function takeWaiting(ir: FamilyIr): Waiting {
	const left = leftWith(ir) as Left | undefined;
	if (left === undefined) return NO_WAITING;
	leaveWith(ir, undefined);
	const { batch, at } = left;
	const waiting = batch.entries[at];
	if (waiting === undefined) return NO_WAITING;
	batch.entries[at] = undefined;
	batch.bytes -= waiting.bytes;
	if (batch.bytes === 0) waitingBatches.splice(waitingBatches.indexOf(batch), 1);
	waitingBytes -= waiting.bytes;
	return waiting;
}

function phiBytes({ phiStart, phiValues, phiJumps }: PhiIndex): number {
	return phiStart.byteLength + phiValues.byteLength + phiJumps.byteLength;
}

/** Calls `visit` with the inputs of `phi` until it returns false. */
function visitInputs(
	{ phiStart, phiValues, phiJumps }: PhiIndex,
	phi: number,
	visit: VisitInput,
): void {
	const first = phiStart[phi]!;
	const end = phiStart[phi + 1]!;
	for (let at = first; at < end; at++)
		if (!visit(phiValues[at]!, phiJumps[at]!, at - first)) return;
}

function retained(answers: Answers, change: Change): Answers {
	if (change.reason === "positions") return answers;
	if (change.reason === "control flow") return copyAnswers();
	const kept: Record<Question, unknown> = copyAnswers();
	for (const question of QUESTION_NAMES)
		if (answers[question] !== undefined)
			kept[question] = ruleOf(question).keep(answers[question], change);
	return kept as Answers;
}

function recordInvalidation(
	answers: Answers,
	kept: Answers,
	reason: RewriteReason,
): void {
	if (counters === undefined) return;
	let lost = 0;
	for (const question of QUESTION_NAMES)
		if (answers[question] !== undefined && kept[question] === undefined) {
			lost++;
			count((counters.lost[question] ??= {}), reason);
		}
	count(counters.invalidations, reason, lost);
}

/** What an in-place rewrite did, of which the reason says that it kept the IDs and edges. */
function changeInPlace(
	from: FamilyIr,
	to: FamilyIr,
	reason: InPlaceReason,
	changed: ReadonlyArray<number> | undefined,
	alloc: Allocator,
): Change {
	return {
		reason,
		from,
		to,
		keepsEdges: reason !== "control flow",
		places: undefined,
		changed: () => changed,
		alloc,
	};
}

let checked = false;

/**
 * The checked configuration: what the compiler otherwise trusts is proven again by another
 * route. An answer that outlives a rewrite is computed again from nothing and compared, and
 * what a pass publishes about a function is checked against its final body. A pass that was
 * wrong fails there, instead of in the program that a later pass gets wrong because of it.
 * Per worker, and off unless a tool or test asks for it.
 */
export function checkAnswers(on: boolean): void {
	checked = on;
}

/** Whether this worker compiles in the checked configuration. */
export function checksAnswers(): boolean {
	return checked;
}

function checkSame(
	ir: FamilyIr,
	question: Question,
	kept: unknown,
	computed: unknown,
): void {
	const columnsOf = (answer: unknown) => {
		const columns: Array<Int32Array | Uint8Array | Float64Array> = [];
		if (answer !== undefined)
			ruleOf(question).copy(answer, (view) => {
				columns.push(view);
				return view;
			});
		return columns;
	};
	const expected = columnsOf(computed);
	const found = columnsOf(kept);
	const isSame = (column: ArrayLike<number>, other: ArrayLike<number>) => {
		if (column.length !== other.length) return false;
		for (let index = 0; index < column.length; index++)
			if (!Object.is(column[index], other[index])) return false;
		return true;
	};
	const { owns } = ruleOf(question);
	const textOf = (answer: unknown) =>
		JSON.stringify(
			Array.from(ir.op, (op, value) =>
				definesValue(op) ? owns?.about(answer, value) : 0,
			),
		);
	if (
		found.length !== expected.length ||
		!found.every((column, at) => isSame(column, expected[at]!)) ||
		(owns !== undefined && textOf(kept) !== textOf(computed))
	)
		throw new Error(`${ir.name}: what a rewrite kept of ${question} no longer holds`);
}

/**
 * What the passes may look at again in one family for work that they can leave out: a
 * share of the operations it was lowered to. They share it in the order they run, from
 * lowering through the plan of the family to its machine code, so a pass gets what those
 * before it left. That follows from the family alone, so neither workers nor caches can
 * change the outcome.
 */
export class OptionalRevisits {
	#left: number;

	constructor(left: number) {
		this.#left = left;
	}

	static of(
		ir: FamilyIr,
		{ revisits }: LimitsProfile = LIMITS.standard,
	): OptionalRevisits {
		return new OptionalRevisits(shareOf(revisits, ir.length, hasLoop(ir)));
	}

	/** Those that objects which only some paths need get for themselves. */
	static forLate(
		ir: FamilyIr,
		{ late }: LimitsProfile = LIMITS.standard,
	): OptionalRevisits {
		return new OptionalRevisits(shareOf(late, ir.length, hasLoop(ir)));
	}

	get left(): number {
		return this.#left;
	}

	/** Takes that many, or returns false when fewer are left. */
	spend(visits = 1): boolean {
		if (this.#left < visits) return false;
		this.#left -= visits;
		return true;
	}
}

/**
 * Owns every answer about one revision of a family. An answer is computed on its
 * first request and kept until the revision ends, so passes ask where they read
 * instead of preparing answers they may not need. A revision is one `FamilyIr`
 * object: a rewritten family is another revision even with equal lengths and names.
 *
 * An analysis ends when a pass replaces its revision, when its consumer finishes or
 * hands over, and when the worker begins another one first. The optimizer hands over:
 * a backend starts with what was computed about the SSA it returned, also when other
 * families were compiled in between. A rewrite names what it changed, and `QUESTIONS` says
 * per answer what that leaves of it. Saying too much costs a computation, and saying too
 * little a wrong program, which `checkAnswers` finds.
 *
 * A consumer that could do without the types passes the quota that they may take from. It
 * pays the same for types that an earlier consumer left, or that were only brought up to
 * date after a rewrite, since whether those are still there depends on what else the worker
 * did. Types that ran out of the quota hold, but another consumer may need narrower ones, so
 * only what the quota had no say in outlives the analysis.
 *
 * Scratch views expire when an analysis ends. Answers that survive are kept off that
 * buffer, within the worker's budget. A consumer never keeps views beyond its own work
 * or in a module's resident families.
 */
export class FamilyAnalysis {
	readonly ir: FamilyIr;
	/** Nobody, for what the checked configuration computes again. */
	readonly #consumer: AnalysisConsumer | undefined;
	readonly #diary: Diary | undefined;
	readonly #revisits: OptionalRevisits | undefined;
	/** The worker's buffer, or `fresh` for an analysis next to the live one. */
	readonly #alloc: Allocator;
	/** What an earlier consumer left. This one pays for what a quota solved when it asks. */
	#taken: Waiting;
	#answers: Answers;
	readonly #tooWide = new Set<TypeQuestion>();
	#guesses: boolean | undefined;
	#repeats: { readonly ir: FamilyIr; readonly blocks: Uint8Array } | undefined;
	#laidOut:
		| (Pick<Change, "changed"> & {
				readonly ir: FamilyIr;
				readonly places: Int32Array | undefined;
		  })
		| undefined;

	private constructor(
		ir: FamilyIr,
		consumer: AnalysisConsumer | undefined,
		revisits: OptionalRevisits | undefined,
		taken: Waiting,
		previous: Diary | undefined,
		alloc: Allocator = buffer,
	) {
		this.ir = ir;
		this.#consumer = consumer;
		this.#revisits = revisits;
		this.#alloc = alloc;
		this.#taken = taken;
		// Each consumer pays for the solved answers it reads.
		this.#answers = copyAnswers(taken.answers, false);
		if (observer !== undefined && consumer !== undefined)
			this.#diary = openDiary(
				observer,
				previous?.observe === observer ? previous.lost : losses.get(ir),
			);
	}

	/** Whether something in the family catches what its operations throw. */
	get hasHandlers(): boolean {
		return hasFamilyFlag(this.ir, FamilyFlag.handlers);
	}

	/**
	 * Starts on `ir`, with the answers an earlier consumer handed over. Whatever
	 * analysis is still live on this worker ends. That is how a consumer that threw
	 * gives up its views, so no consumer has to catch.
	 */
	static begin(
		ir: FamilyIr,
		consumer: AnalysisConsumer,
		revisits?: OptionalRevisits,
	): FamilyAnalysis {
		if (live !== undefined) live.#end("cancelled");
		live = new FamilyAnalysis(ir, consumer, revisits, takeWaiting(ir), undefined);
		return live;
	}

	/**
	 * Checks `ir` between two stages, and leaves the dominator tree that takes for its next
	 * consumer.
	 */
	static verify(ir: FamilyIr): void {
		const dominators = verifySsa(ir);
		if (
			dominators === undefined ||
			live?.ir === ir ||
			waitingFor(ir)?.answers.dominators !== undefined
		)
			return;
		const taken = takeWaiting(ir);
		const answers = copyAnswers(taken.answers);
		answers.dominators = dominators;
		wait(ir, answers, taken);
	}

	/**
	 * Leaves the answers that a rewrite kept for the new revision's next consumer. `reason` and
	 * `changed` are as for `replace`.
	 */
	static revise(
		from: FamilyIr,
		to: FamilyIr,
		reason: InPlaceReason,
		changed?: ReadonlyArray<number>,
	): void {
		if (from === to) return;
		if (live?.ir === from) live.handOver();
		if (waitingFor(from) === undefined) return;
		const taken = takeWaiting(from);
		const change = changeInPlace(from, to, reason, changed, fresh);
		const kept = retained(taken.answers, change);
		recordInvalidation(taken.answers, kept, reason);
		wait(to, kept, taken);
		if (checked) FamilyAnalysis.#check(to);
	}

	/**
	 * Visits the inputs of a phi in any revision, for a consumer that follows a value out of
	 * the family it works on.
	 */
	static visitPhi(
		ir: FamilyIr,
		consumer: AnalysisConsumer,
		phi: number,
		visit: VisitInput,
	): void {
		if (lacksFamilyFlag(ir, FamilyFlag.phis) || ir.op[phi] !== Op.Phi) return;
		visitInputs(FamilyAnalysis.answer(ir, consumer, "phis"), phi, visit);
	}

	/**
	 * An answer about any revision. The analysis that is live stays so: what nobody left is
	 * computed off its buffer and waits for the next consumer of `ir`. Only that is reported.
	 */
	static answer<Asked extends Exclude<Question, SolvedQuestion | "loops">>(
		ir: FamilyIr,
		consumer: AnalysisConsumer,
		question: Asked,
	): AnswerTypes[Asked] {
		if (live?.ir === ir) return live.ask(question);
		const left = waitingFor(ir)?.answers[question];
		if (left !== undefined) {
			count(counters?.reused, question);
			if (storageObserver !== undefined) readStored(consumer, question, left);
			return left;
		}
		const taken = takeWaiting(ir);
		const aside = new FamilyAnalysis(ir, consumer, undefined, taken, undefined, fresh);
		const answer = aside.ask(question);
		wait(ir, aside.#handoffAnswers(), taken, undefined, true, consumer);
		const others = live === undefined ? 0 : live.#taken.bytes;
		aside.#report("handed over", buffer.bytes + others + waitingBytes);
		return answer;
	}

	/** The answer to `question` that waits for the next consumer of `ir`, and stays there. */
	static left<Asked extends Question>(ir: FamilyIr, question: Asked): Answers[Asked] {
		return waitingFor(ir)?.answers[question];
	}

	/** Computes what waits for `ir` after a rewrite again and compares. */
	static #check(ir: FamilyIr): void {
		const kept = waitingFor(ir)?.answers;
		if (kept === undefined) return;
		const again = FamilyAnalysis.#afresh(ir);
		for (const question of QUESTION_NAMES) {
			if (kept[question] === undefined) continue;
			// The rest of a solve that has to go on is compared once it did.
			if (isTypeQuestion(question) && kept[question]?.kinds === undefined) continue;
			checkSame(ir, question, kept[question], again.#answerLike(question, kept));
		}
	}

	#answerLike(question: Question, { ranges }: Answers): unknown {
		if (isTypeQuestion(question)) return this.#solve(question);
		if (question !== "int32" && question !== "ranges") return this.ask(question);
		this.int32(new OptionalRevisits(Infinity));
		if (question === "ranges") this.ranges(new OptionalRevisits(ranges!.quota));
		return this.#answers[question];
	}

	/** An analysis that starts from nothing and that no observer hears of. */
	static #afresh(ir: FamilyIr, revisits?: OptionalRevisits): FamilyAnalysis {
		return new FamilyAnalysis(ir, undefined, revisits, NO_WAITING, undefined, fresh);
	}

	/**
	 * Continues with what a pass returned: the same analysis when it changed nothing. For
	 * what `layOut` made there is nothing to add. Any other family needs the reason that says
	 * what the pass left as it was, or no answer survives. `changed` are the operations that
	 * may give something else for the same kinds of operands or that read another value.
	 * Without those the types end as well.
	 */
	replace(
		ir: FamilyIr,
		reason?: InPlaceReason,
		changed?: ReadonlyArray<number>,
	): FamilyAnalysis {
		if (ir === this.ir) return this;
		this.#assertLive();
		const laidOut = this.#laidOut;
		const change: Change =
			reason === undefined && laidOut?.ir === ir
				? {
						...laidOut,
						reason: "layout",
						from: this.ir,
						to: ir,
						keepsEdges: sameEdges(this.ir, ir),
						alloc: this.#alloc,
					}
				: changeInPlace(this.ir, ir, reason ?? "control flow", changed, this.#alloc);
		if (change.reason !== "control flow" || counters !== undefined) {
			const answers = this.#handoffAnswers();
			const kept = retained(answers, change);
			recordInvalidation(answers, kept, change.reason);
			if (change.reason !== "control flow") {
				wait(ir, kept, this.#taken, undefined, false, this.#consumer);
				this.#taken = NO_WAITING;
				if (checked) FamilyAnalysis.#check(ir);
			}
		}
		this.#end("replaced");
		live = new FamilyAnalysis(
			ir,
			this.#consumer,
			this.#revisits,
			takeWaiting(ir),
			this.#diary,
		);
		return live;
	}

	/**
	 * `compact` for a graph of this revision, which `replace` then knows how to go on from.
	 * The graph may have more operations, blocks and entries in its tables, but what was in a
	 * table stays the same. A pass that knows which operations it made into others, or gave
	 * other values to read, lists them as `changed`, and otherwise they are looked for. It
	 * doesn't have to list new operations, phis, or what reads a value that `replace` stands
	 * in for.
	 */
	layOut(
		graph: Graph,
		replace?: (value: number) => number,
		changed?: Iterable<number>,
	): FamilyIr {
		this.#assertLive();
		const before = this.ir;
		const keepsTypes =
			this.#answers.types !== undefined ||
			this.#taken.answers.types !== undefined ||
			this.#answers.speculativeTypes !== undefined ||
			this.#taken.answers.speculativeTypes !== undefined;
		const places = keepsTypes ? this.#alloc.int32(graph.op.length) : undefined;
		const ir = compact(graph, replace, places);
		this.#laidOut = {
			ir,
			places,
			changed: () => {
				// The kinds of a parameter are in the signature and not in its operation.
				if (places === undefined || ir.signature !== before.signature) return undefined;
				const found: Array<number> = [];
				const add = (index: number) => {
					if (places[index]! >= 0) found.push(places[index]!);
				};
				for (const index of changed ?? rewrittenOperations(before, graph)) add(index);
				for (let index = before.length; index < places.length; index++) add(index);
				if (replace !== undefined)
					for (let value = 0; value < before.length; value++) {
						const by = replace(value);
						if (by !== value) add(by);
					}
				return found;
			},
		};
		return ir;
	}

	/** Ends the analysis without a next consumer. */
	finish(): void {
		this.#end("finished");
	}

	/** Ends the analysis and leaves its answers to the revision's next consumer. */
	handOver(): void {
		this.#assertLive();
		wait(this.ir, this.#handoffAnswers(), this.#taken, this.#consumer);
		// What this consumer took over waits again.
		this.#taken = NO_WAITING;
		this.#end("handed over");
	}

	#handoffAnswers(): Answers {
		const answers = this.#answers;
		const left = this.#taken.answers;
		for (const question of this.#tooWide) {
			const solved = answers[question];
			if (left[question]?.kinds !== undefined) {
				answers[question] = left[question];
				this.#tooWide.delete(question);
			}
			// The next one may have a larger quota to widen them with.
			else if (solved !== undefined)
				answers[question] = { ...solved, kinds: undefined, revisits: 0 };
		}
		answers.types ??= left.types;
		answers.speculativeTypes ??= left.speculativeTypes;
		answers.int32 ??= left.int32;
		answers.ranges ??= left.ranges;
		return answers;
	}

	/** Zeroed arrays for the consumer's own columns, which end with this analysis. */
	get scratch(): Allocator {
		this.#assertLive();
		return this.#alloc;
	}

	/** The answer to a question that takes no quota, for those without a getter. */
	ask<Asked extends Exclude<Question, SolvedQuestion>>(
		question: Asked,
	): AnswerTypes[Asked] {
		if (question === "phis") return this.phis as AnswerTypes[Asked];
		if (this.#diary !== undefined) this.#requested(question);
		return this.#answers[question] ?? this.#compute(question);
	}

	get phis(): PhiIndex {
		if (this.#diary !== undefined) this.#requested("phis");
		if (lacksFamilyFlag(this.ir, FamilyFlag.phis)) {
			this.#assertLive();
			return NO_PHIS;
		}
		return this.#answers.phis ?? this.#compute("phis");
	}

	/** A value answer can first read a dependency after its analysis ends. */
	readLater<Asked extends "phis" | "takers">(question: Asked): () => AnswerTypes[Asked] {
		const { ir } = this;
		const consumer = this.#consumer;
		return consumer === undefined
			? () => FamilyAnalysis.#afresh(ir).ask(question)
			: () => FamilyAnalysis.answer(ir, consumer, question);
	}

	/** Visits the inputs of a phi in this revision. */
	visitPhi(phi: number, visit: VisitInput): void {
		visitInputs(this.phis, phi, visit);
	}

	get uses(): UseIndex {
		if (this.#diary !== undefined) this.#requested("uses");
		return this.#answers.uses ?? this.#compute("uses");
	}

	get takers(): TakerIndex {
		if (this.#diary !== undefined) this.#requested("takers");
		return this.#answers.takers ?? this.#compute("takers");
	}

	/** The block of each operation. */
	get blockOf(): Int32Array {
		if (this.#diary !== undefined) this.#requested("blocks");
		return this.#answers.blocks ?? this.#compute("blocks");
	}

	get predecessors(): PredecessorIndex {
		if (this.#diary !== undefined) this.#requested("predecessors");
		return this.#answers.predecessors ?? this.#compute("predecessors");
	}

	get dominators(): DominatorTree {
		if (this.#diary !== undefined) this.#requested("dominators");
		return this.#answers.dominators ?? this.#compute("dominators");
	}

	/** What the family runs again, or undefined when no edge leads back. */
	get loops(): Loops | undefined {
		if (this.#diary !== undefined) this.#requested("loops");
		if (hasLoop(this.ir)) return this.#answers.loops ?? this.#compute("loops");
		this.#assertLive();
		return undefined;
	}

	/**
	 * Per block: 1 when a loop may run it again. What `loops` says of that, for any family.
	 * Only to read: the families without a loop share one array.
	 */
	get repeats(): Uint8Array {
		const { ir } = this;
		if (!hasLoop(ir)) {
			this.#assertLive();
			return zeroes(ir.blocks);
		}
		const { loops } = this.#answers;
		if (loops !== undefined) return this.loops!.repeats;
		if (this.#repeats?.ir !== ir)
			this.#repeats = { ir, blocks: repeatedBlocks(this, this.scratch) };
		return this.#repeats.blocks;
	}

	/** Which checks of element accesses a guard before their loop can answer. */
	get loopChecks(): LoopChecks {
		if (this.#diary !== undefined) this.#requested("loopChecks");
		return this.#answers.loopChecks ?? this.#compute("loopChecks");
	}

	get liveness(): Liveness {
		if (this.#diary !== undefined) this.#requested("liveness");
		return this.#answers.liveness ?? this.#compute("liveness");
	}

	/** Where each value comes from. */
	get sources(): ValueSources {
		if (this.#diary !== undefined) this.#requested("sources");
		return this.#answers.sources ?? this.#compute("sources");
	}

	/** What happens to each value. */
	get fates(): ValueFates {
		if (this.#diary !== undefined) this.#requested("fates");
		return this.#answers.fates ?? this.#compute("fates");
	}

	/** What the branches that lead to a block prove there. */
	get proofs(): Proofs {
		if (this.#diary !== undefined) this.#requested("proofs");
		if (lacksFamilyFlag(this.ir, FamilyFlag.branches)) {
			this.#assertLive();
			return NO_PROOFS;
		}
		return this.#answers.proofs ?? this.#compute("proofs");
	}

	/** The named accesses that reach an own, writable data property for certain. */
	get ownData(): Int32Array {
		if (this.#diary !== undefined) this.#requested("ownData");
		return this.#answers.ownData ?? this.#compute("ownData");
	}

	/**
	 * Takes an answer that a pass came by on its way, so that nobody has to compute it. It has
	 * to be the very one that computing it gives, or a program would depend on who compiled it.
	 */
	found<Asked extends Exclude<Question, SolvedQuestion>>(
		question: Asked,
		answer: AnswerTypes[Asked],
	): void {
		this.#assertLive();
		if (checked)
			checkSame(this.ir, question, answer, FamilyAnalysis.#afresh(this.ir).ask(question));
		(this.#answers as Record<Question, unknown>)[question] = answer;
	}

	/**
	 * The narrowest types that hold without assumptions, for a value wherever it is read. What
	 * represents the value goes by these, and what one block may assume of it by `kindsIn`.
	 */
	get types(): Uint8Array {
		if (this.#diary !== undefined) this.#requested("types");
		return (this.#answers.types ?? this.#solve("types")).kinds!;
	}

	/** The kinds that a value can have where an operation in `block` reads it. */
	kindsIn(value: number, block: number): number {
		return kindsIn(this, value, this.types[value]!, block);
	}

	get guessesResults(): boolean {
		return (this.#guesses ??= guessesResults(this.ir));
	}

	/** Those for code that leaves when a guess about a call fails. */
	get speculativeTypes(): Uint8Array {
		// Without a guess to assume, both questions have one answer.
		if (!this.guessesResults) return this.types;
		if (this.#diary !== undefined) this.#requested("speculativeTypes");
		const solved = this.#answers.speculativeTypes;
		if (solved !== undefined) return solved.kinds!;
		const settled = hasFamilyFlag(this.ir, FamilyFlag.suspend) ? this.types : undefined;
		return this.#solve("speculativeTypes", settled).kinds!;
	}

	#solve(question: TypeQuestion, settled?: Uint8Array): SolvedTypes {
		this.#assertLive();
		const left = this.#taken.answers[question];
		if (left?.kinds !== undefined && this.#revisits?.spend(left.revisits) !== false) {
			count(counters?.reused, question);
			if (storageObserver !== undefined) readStored(this.#consumer, question, left);
			return (this.#answers[question] = left);
		}
		// Going on after a rewrite makes up for nothing that was lost.
		const goesOn = left !== undefined && left.kinds === undefined;
		if (!goesOn || this.#diary?.lost.get(question) === "too wide") this.#begin(question);
		if (left !== undefined) {
			count(counters?.restarts, question);
			if (storageObserver !== undefined) readStored(this.#consumer, question, left);
		}
		const work = noWork();
		const speculate = question === "speculativeTypes";
		const quota = this.#revisits?.left;
		const solved = solveTypes(
			this.ir,
			this,
			speculate,
			this.#alloc,
			work,
			this.#revisits,
			left,
			settled,
		);
		if (!work.finished) this.#tooWide.add(question);
		if (checked && left !== undefined)
			checkSame(
				this.ir,
				question,
				solved,
				FamilyAnalysis.#afresh(
					this.ir,
					quota === undefined ? undefined : new OptionalRevisits(quota),
				).#solve(question, settled),
			);
		this.#computed(question, work.visits, work.bytes, work);
		return (this.#answers[question] = solved);
	}

	/**
	 * Which Numbers to keep as int32, as `inferInt32` has it. `revisits` pays the same for an
	 * answer that was there. Whoever asks can't write into it, and that goes for `ranges` too.
	 */
	int32(revisits: OptionalRevisits): Uint8Array {
		if (this.#diary !== undefined) this.#requested("int32");
		if (this.#answers.int32 !== undefined) return this.#answers.int32.values;
		const left = this.#taken.answers.int32;
		if (left !== undefined) {
			this.#assertLive();
			revisits.spend(Math.min(left.revisits, revisits.left));
			count(counters?.reused, "int32");
			if (storageObserver !== undefined) readStored(this.#consumer, "int32", left);
			return (this.#answers.int32 = left).values;
		}
		this.#begin("int32");
		const work = noWork();
		const values = inferInt32(this.ir, this, revisits, this.#alloc, work);
		this.#computed("int32", work.visits, work.bytes, work);
		this.#answers.int32 = { values, revisits: work.needed };
		return values;
	}

	/** The exits that those Numbers need, as `analyzeInt32` has them. */
	ranges(revisits: OptionalRevisits): Int32Facts {
		const int32 = this.int32(revisits);
		if (this.#diary !== undefined) this.#requested("ranges");
		if (this.#answers.ranges !== undefined) return this.#answers.ranges.facts;
		const left = this.#taken.answers.ranges;
		const quota = revisits.left;
		// A quota that runs out shapes the answer, so only the same one gives it again.
		if (
			left !== undefined &&
			(quota === left.quota || (left.finished && quota > left.revisits))
		) {
			revisits.spend(left.revisits);
			count(counters?.reused, "ranges");
			if (storageObserver !== undefined) readStored(this.#consumer, "ranges", left);
			return (this.#answers.ranges = left).facts;
		}
		this.#begin("ranges");
		const work = noWork();
		const facts = analyzeInt32(this.ir, this, int32, revisits, this.#alloc, work);
		this.#computed("ranges", work.visits, work.bytes, work);
		const spent = work.revisits;
		this.#answers.ranges = { facts, revisits: spent, quota, finished: work.finished };
		return facts;
	}

	#compute<Asked extends Exclude<Question, SolvedQuestion>>(
		question: Asked,
	): AnswerTypes[Asked] {
		this.#begin(question);
		const cost = { visits: 0, bytes: 0 };
		const answer = ruleOf(question).build(this, this.#alloc, cost);
		(this.#answers as Record<Question, unknown>)[question] = answer;
		this.#computed(question, cost.visits, cost.bytes);
		return answer as AnswerTypes[Asked];
	}

	/** Counts a request. For a diary only, as the passes ask in their hottest loops. */
	#requested(question: Question): void {
		this.#diary!.questions[question].requests++;
		const answer = this.#answers[question];
		if (answer !== undefined) {
			count(counters?.reused, question);
			if (storageObserver !== undefined && answer === this.#taken.answers[question])
				readStored(this.#consumer, question, answer);
		}
	}

	/** Runs before a computation asks for what it needs itself, so a rebuild names its cause. */
	#begin(question: Question): void {
		this.#assertLive();
		const because = this.#diary?.lost.get(question);
		if (because !== undefined) {
			this.#diary!.rebuilt ??= { question, because };
			storageObserver?.(this.#consumer, question, because, 0, 0);
		}
	}

	#computed(
		question: Question,
		visits: number,
		bytes: number,
		{ revisits, safety }: Pick<SolverWork, "revisits" | "safety"> = NO_REVISITS,
	): void {
		const diary = this.#diary;
		if (diary === undefined) return;
		const counts = diary.questions[question];
		counts.computations++;
		if (ruleOf(question).build !== hasQuota) count(counters?.indexBuilds, question);
		counts.visits += visits;
		counts.revisits += revisits;
		counts.safety += safety;
		counts.bytes += bytes;
	}

	#assertLive(): void {
		if (live !== this && this.#alloc === buffer)
			throw new Error(`the analysis of ${this.ir.name} was used after it ended`);
	}

	#end(ended: AnalysisReport["ended"]): void {
		this.#assertLive();
		live = undefined;
		const liveBytes = buffer.bytes + this.#taken.bytes + waitingBytes;
		buffer.reset();
		this.#report(ended, liveBytes);
		this.#answers = copyAnswers();
	}

	#report(ended: AnalysisReport["ended"], liveBytes: number): void {
		const diary = this.#diary;
		if (diary === undefined || diary.observe !== observer) return;
		const left = this.#taken.answers;
		for (const question of QUESTION_NAMES) {
			if (this.#answers[question] === undefined && left[question] === undefined) continue;
			const endedHere =
				this.#alloc === buffer &&
				this.#consumer !== undefined &&
				ruleOf(question).handoff?.(this.#consumer) === false;
			diary.lost.set(
				question,
				ended === "handed over" ? (endedHere ? "finished" : "evicted") : ended,
			);
		}
		if (ended === "handed over" || ended === "replaced")
			for (const question of this.#tooWide) diary.lost.set(question, "too wide");
		losses.set(this.ir, diary.lost);
		const { questions, rebuilt } = diary;
		observer({
			ir: this.ir,
			consumer: this.#consumer!,
			questions,
			ended,
			liveBytes,
			counters: counters!,
			...(rebuilt === undefined ? {} : { rebuilt }),
		});
	}
}

/** What no loop runs again, for the families without one. Grows to the most blocks asked for. */
let noRepeats = new Uint8Array(256);

function zeroes(blocks: number): Uint8Array {
	if (blocks > noRepeats.length) noRepeats = new Uint8Array(2 * blocks);
	return noRepeats;
}

/** Repositions source offsets in an otherwise identical lowered family. */
export function rebasePositions(
	ir: FamilyIr,
	place: (offset: number) => number,
): FamilyIr {
	const rebase = (position: number) => {
		return position === NO_SOURCE || position >= PLACED_POSITIONS
			? position
			: place(position);
	};
	const entry = rebase(ir.entry);
	let moved = entry !== ir.entry;
	const position = ir.position.map((offset) => {
		const next = rebase(offset);
		moved ||= next !== offset;
		return next;
	});
	if (!moved) return ir;
	const placed = familyIr({ ...ir, entry }, { ...ir, position }, ir);
	FamilyAnalysis.revise(ir, placed, "positions");
	return placed;
}

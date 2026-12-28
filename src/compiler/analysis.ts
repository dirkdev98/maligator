import { dominatorTree } from "./dominators.ts";
import type { DominatorTree } from "./dominators.ts";
import {
	blockOf,
	CALLBACK_POSITIONS,
	COPIED_POSITIONS,
	FamilyFlag,
	familyIr,
	hasFamilyFlag,
	hasLoop,
	indexPhis,
	indexPredecessors,
	indexTakers,
	indexUses,
	lacksFamilyFlag,
	mayThrow,
	NO_PHIS,
	NO_SOURCE,
	observeStructuralSkips,
	Op,
} from "./ir.ts";
import type { FamilyIr, PhiIndex, PredecessorIndex, TakerIndex, UseIndex } from "./ir.ts";
import { LIMITS, shareOf } from "./limits.ts";
import type { LimitsProfile } from "./limits.ts";
import { analyzeLoopChecks, repeatedBlocks } from "./loops.ts";
import type { LoopChecks } from "./loops.ts";
import { Scratch } from "./scratch.ts";
import type { Allocator } from "./scratch.ts";
import { inferTypes, guessesResults, noWork } from "./types.ts";
import type { SolverWork } from "./types.ts";

/** What a pass can ask about a family. */
export type Question =
	| "phis"
	| "uses"
	| "takers"
	| "blocks"
	| "predecessors"
	| "dominators"
	/** Which blocks a loop may run again. */
	| "repeats"
	| "loopChecks"
	/** The types that hold whatever `Math` calls return. */
	| "types"
	/** The types that hold while every `MathCall` and guarded callee is the one expected. */
	| "speculativeTypes"
	/** Which Numbers to keep as int32, and their bounds. Code generation solves both itself. */
	| OwnQuestion;

type OwnQuestion = "int32" | "ranges";

type TypeQuestion = "types" | "speculativeTypes";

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
 * What a rewrite changed. Operand edits with fixed jump arguments and saved
 * values keep the phi and taker indexes. Edits to those transfers keep the CFG.
 */
export type RewriteReason =
	| "positions"
	| "values"
	| "operands"
	| "transfers"
	| "control flow";

export interface AnalysisCounters {
	readonly scansSkipped: Readonly<Partial<Record<FamilyFlag, number>>>;
	readonly indexBuilds: Readonly<Partial<Record<Question, number>>>;
	readonly reused: Readonly<Partial<Record<Question, number>>>;
	readonly invalidations: Readonly<Partial<Record<RewriteReason, number>>>;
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
	  }
	| undefined;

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
			: { scansSkipped: {}, indexBuilds: {}, reused: {}, invalidations: {} };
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
		questions: {
			phis: none(),
			uses: none(),
			takers: none(),
			blocks: none(),
			predecessors: none(),
			dominators: none(),
			repeats: none(),
			loopChecks: none(),
			types: none(),
			speculativeTypes: none(),
			int32: none(),
			ranges: none(),
		},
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

/** Every field is always there, so the getters below read one hidden class. */
interface Answers {
	phis: PhiIndex | undefined;
	uses: UseIndex | undefined;
	takers: TakerIndex | undefined;
	blocks: Int32Array | undefined;
	predecessors: PredecessorIndex | undefined;
	dominators: DominatorTree | undefined;
	repeats: Uint8Array | undefined;
	loopChecks: LoopChecks | undefined;
	types: SolvedTypes | undefined;
	speculativeTypes: SolvedTypes | undefined;
}

/**
 * Gets a value that a phi receives, the jump that passes it, and which of the edges into the
 * phi's block that is, in the order of the blocks they come from. Returns whether to go on.
 */
type VisitInput = (value: number, jump: number, edge: number) => boolean;

const NO_REVISITS = { revisits: 0, safety: 0 };

interface SolvedTypes {
	readonly kinds: Uint8Array;
	/** The operations that the solve evaluated again. */
	readonly revisits: number;
}

function noAnswers(): Answers {
	return {
		phis: undefined,
		uses: undefined,
		takers: undefined,
		blocks: undefined,
		predecessors: undefined,
		dominators: undefined,
		repeats: undefined,
		loopChecks: undefined,
		types: undefined,
		speculativeTypes: undefined,
	};
}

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

/** The answers of revisions whose next consumer has not begun, as copies off the buffer. */
let waiting = new WeakMap<FamilyIr, Waiting>();
let waitingBytes = 0;

/**
 * `answers` with what `int32` and `uint8` make of each column, the bytes after the words.
 * Those that are in `taken` as well stay as they are.
 */
function mapColumns(
	answers: Answers,
	taken: Answers,
	int32: (view: Int32Array) => Int32Array,
	uint8: (view: Uint8Array) => Uint8Array,
): Answers {
	const { phis, uses, takers, blocks, predecessors, dominators, loopChecks } = answers;
	const { types, speculativeTypes, repeats } = answers;
	return {
		phis:
			phis === taken.phis
				? phis
				: phis && {
						phiStart: int32(phis.phiStart),
						phiValues: int32(phis.phiValues),
						phiJumps: int32(phis.phiJumps),
					},
		uses:
			uses === taken.uses
				? uses
				: uses && { userStart: int32(uses.userStart), users: int32(uses.users) },
		takers:
			takers === taken.takers
				? takers
				: takers && {
						takerStart: int32(takers.takerStart),
						takers: int32(takers.takers),
						takerJumps: int32(takers.takerJumps),
					},
		blocks: blocks === taken.blocks ? blocks : blocks && int32(blocks),
		predecessors:
			predecessors === taken.predecessors
				? predecessors
				: predecessors && {
						predecessorStart: int32(predecessors.predecessorStart),
						predecessors: int32(predecessors.predecessors),
					},
		dominators:
			dominators === taken.dominators
				? dominators
				: dominators && {
						reachable: dominators.reachable,
						start: int32(dominators.start),
						end: int32(dominators.end),
					},
		loopChecks:
			loopChecks === taken.loopChecks
				? loopChecks
				: loopChecks && {
						count: loopChecks.count,
						proofOf: int32(loopChecks.proofOf),
						header: int32(loopChecks.header),
						receiver: int32(loopChecks.receiver),
						limit: int32(loopChecks.limit),
						extra: int32(loopChecks.extra),
						steps: loopChecks.steps,
					},
		types:
			types === taken.types
				? types
				: types && { kinds: uint8(types.kinds), revisits: types.revisits },
		speculativeTypes:
			speculativeTypes === taken.speculativeTypes
				? speculativeTypes
				: speculativeTypes && {
						kinds: uint8(speculativeTypes.kinds),
						revisits: speculativeTypes.revisits,
					},
		repeats: repeats === taken.repeats ? repeats : repeats && uint8(repeats),
	};
}

/** The size of the columns that `mapColumns` maps. */
function bytesToCopy(answers: Answers, taken: Answers): number {
	const { phis, uses, takers, blocks, predecessors, dominators, loopChecks } = answers;
	const { types, speculativeTypes, repeats } = answers;
	let bytes = 0;
	if (phis !== undefined && phis !== taken.phis) bytes += phiBytes(phis);
	if (uses !== undefined && uses !== taken.uses)
		bytes += uses.userStart.byteLength + uses.users.byteLength;
	if (takers !== undefined && takers !== taken.takers)
		bytes +=
			takers.takerStart.byteLength +
			takers.takers.byteLength +
			takers.takerJumps.byteLength;
	if (blocks !== undefined && blocks !== taken.blocks) bytes += blocks.byteLength;
	if (predecessors !== undefined && predecessors !== taken.predecessors)
		bytes +=
			predecessors.predecessorStart.byteLength + predecessors.predecessors.byteLength;
	if (dominators !== undefined && dominators !== taken.dominators)
		bytes += dominators.start.byteLength + dominators.end.byteLength;
	if (loopChecks !== undefined && loopChecks !== taken.loopChecks)
		bytes +=
			loopChecks.proofOf.byteLength +
			loopChecks.header.byteLength +
			loopChecks.receiver.byteLength +
			loopChecks.limit.byteLength +
			loopChecks.extra.byteLength;
	if (types !== undefined && types !== taken.types) bytes += types.kinds.byteLength;
	if (speculativeTypes !== undefined && speculativeTypes !== taken.speculativeTypes)
		bytes += speculativeTypes.kinds.byteLength;
	if (repeats !== undefined && repeats !== taken.repeats) bytes += repeats.byteLength;
	return bytes;
}

/**
 * Keeps `answers` for the next consumer of `ir`. What is in `taken`, which an earlier
 * consumer handed over, is off the worker's buffer already. Each other column is copied
 * into one new buffer of exactly their size, since thousands of small columns wait at once
 * and an allocation of its own would cost more than its copy. No two revisions share a
 * buffer, so taking the answers of one gives back all that they were charged for.
 */
function wait(ir: FamilyIr, answers: Answers, taken: Waiting): void {
	const copied = bytesToCopy(answers, taken.answers);
	const retainsTaken =
		taken.bytes > 0 &&
		ANSWER_KEYS.some(
			(key) => answers[key] !== undefined && answers[key] === taken.answers[key],
		);
	const bytes = copied + (retainsTaken ? taken.bytes : 0);
	if (bytes === 0 || bytes > MAX_WAITING_BYTES) return;
	if (waitingBytes + bytes > MAX_WAITING_BYTES) {
		waiting = new WeakMap();
		waitingBytes = 0;
	}
	if (copied === 0) {
		waiting.set(ir, { answers, bytes });
		waitingBytes += bytes;
		return;
	}
	const copies = new ArrayBuffer(copied);
	let used = 0;
	const kept = mapColumns(
		answers,
		taken.answers,
		(view) => {
			const copy = new Int32Array(copies, used, view.length);
			copy.set(view);
			used += view.byteLength;
			return copy;
		},
		(view) => {
			const copy = new Uint8Array(copies, used, view.length);
			copy.set(view);
			used += view.byteLength;
			return copy;
		},
	);
	waiting.set(ir, { answers: kept, bytes });
	waitingBytes += bytes;
}

const ANSWER_KEYS = Object.keys(noAnswers()) as Array<keyof Answers>;

function nothingWaited(): Waiting {
	return { answers: noAnswers(), bytes: 0 };
}

function takeWaiting(ir: FamilyIr): Waiting {
	const found = waiting.get(ir);
	if (found === undefined) return nothingWaited();
	waiting.delete(ir);
	waitingBytes -= found.bytes;
	return found;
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

function retained(answers: Answers, reason: RewriteReason): Answers {
	if (reason === "positions") return answers;
	if (reason === "control flow") return noAnswers();
	return {
		...answers,
		phis: reason === "transfers" ? undefined : answers.phis,
		takers: reason === "transfers" ? undefined : answers.takers,
		uses: reason === "values" ? answers.uses : undefined,
		loopChecks: undefined,
		types: undefined,
		speculativeTypes: undefined,
	};
}

function recordInvalidation(
	answers: Answers,
	kept: Answers,
	reason: RewriteReason,
): void {
	if (counters === undefined) return;
	let lost = 0;
	for (const key of ANSWER_KEYS)
		if (answers[key] !== undefined && kept[key] === undefined) lost++;
	count(counters.invalidations, reason, lost);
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
 * families were compiled in between. Rewrites that keep operation IDs name what changed
 * so a later consumer can still use the answers that do not depend on it.
 *
 * A consumer that could do without the types passes the quota that they may take from. It
 * pays the same for types that an earlier consumer left, since whether those are still there
 * depends on what else the worker did. Types that ran out of the quota hold, but another
 * consumer may need narrower ones, so they end with the analysis.
 *
 * Scratch views expire when an analysis ends. Answers that survive are kept off that
 * buffer, within the worker's budget. A consumer never keeps views beyond its own work
 * or in a module's resident families.
 */
export class FamilyAnalysis {
	readonly ir: FamilyIr;
	readonly #consumer: AnalysisConsumer;
	readonly #diary: Diary | undefined;
	readonly #revisits: OptionalRevisits | undefined;
	/** What an earlier consumer left, whose types this one pays for when it asks for them. */
	#taken: Waiting;
	#answers: Answers;
	readonly #tooWide: Array<TypeQuestion> = [];

	private constructor(
		ir: FamilyIr,
		consumer: AnalysisConsumer,
		revisits: OptionalRevisits | undefined,
		taken: Waiting,
		previous: Diary | undefined,
	) {
		this.ir = ir;
		this.#consumer = consumer;
		this.#revisits = revisits;
		this.#taken = taken;
		this.#answers = { ...taken.answers, types: undefined, speculativeTypes: undefined };
		if (observer !== undefined)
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
	 * gives up its views, so no consumer has to catch. `dominators` is the tree of `ir` if
	 * its verifier just made that, whose columns only have to last as long as this analysis.
	 */
	static begin(
		ir: FamilyIr,
		consumer: AnalysisConsumer,
		revisits?: OptionalRevisits,
		dominators?: DominatorTree,
	): FamilyAnalysis {
		if (live !== undefined) live.#end("cancelled");
		live = new FamilyAnalysis(ir, consumer, revisits, takeWaiting(ir), undefined);
		live.#answers.dominators ??= dominators;
		return live;
	}

	/** Leaves the answers that a rewrite kept for the new revision's next consumer. */
	static revise(from: FamilyIr, to: FamilyIr, reason: RewriteReason): void {
		if (from === to) return;
		if (live?.ir === from) live.handOver();
		if (!waiting.has(from)) return;
		const taken = takeWaiting(from);
		const kept = retained(taken.answers, reason);
		recordInvalidation(taken.answers, kept, reason);
		wait(to, kept, taken);
	}

	/**
	 * Visits the inputs of a phi in any revision, for a consumer that follows a value out of
	 * the family it works on. The analysis that is live stays so: phis that nobody left are
	 * computed off its buffer and wait for the next consumer of `ir`. Only those are reported.
	 */
	static visitPhi(
		ir: FamilyIr,
		consumer: AnalysisConsumer,
		phi: number,
		visit: VisitInput,
	): void {
		if (lacksFamilyFlag(ir, FamilyFlag.phis) || ir.op[phi] !== Op.Phi) return;
		const left = live?.ir !== ir ? waiting.get(ir)?.answers.phis : undefined;
		if (left !== undefined) count(counters?.reused, "phis");
		const phis =
			live?.ir === ir ? live.phis : (left ?? FamilyAnalysis.#leavePhis(ir, consumer));
		visitInputs(phis, phi, visit);
	}

	/** The answer to `question` that waits for the next consumer of `ir`, and stays there. */
	static left<Asked extends "phis" | "uses" | "takers">(
		ir: FamilyIr,
		question: Asked,
	): Answers[Asked] {
		return waiting.get(ir)?.answers[question];
	}

	static #leavePhis(ir: FamilyIr, consumer: AnalysisConsumer): PhiIndex {
		const taken = takeWaiting(ir);
		const work = observer === undefined ? undefined : { visits: 0 };
		const phis = indexPhis(ir, undefined, work);
		wait(ir, { ...taken.answers, phis }, taken);
		if (observer === undefined || work === undefined) return phis;
		count(counters?.indexBuilds, "phis");
		const diary = openDiary(observer, losses.get(ir));
		const because = diary.lost.get("phis");
		Object.assign(diary.questions.phis, {
			requests: 1,
			computations: 1,
			visits: work.visits,
			bytes: phiBytes(phis),
		});
		diary.lost.set("phis", "evicted");
		losses.set(ir, diary.lost);
		observer({
			ir,
			consumer,
			questions: diary.questions,
			ended: "handed over",
			liveBytes:
				buffer.bytes + (live === undefined ? 0 : live.#taken.bytes) + waitingBytes,
			counters: counters!,
			...(because === undefined ? {} : { rebuilt: { question: "phis", because } }),
		});
		return phis;
	}

	/** Continues with what a pass returned: the same analysis when it changed nothing. */
	replace(ir: FamilyIr, reason: RewriteReason): FamilyAnalysis {
		if (ir === this.ir) return this;
		this.#assertLive();
		if (reason !== "control flow" || counters !== undefined) {
			const answers = this.#handoffAnswers();
			const kept = retained(answers, reason);
			recordInvalidation(answers, kept, reason);
			if (reason !== "control flow") {
				wait(ir, kept, this.#taken);
				this.#taken = nothingWaited();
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

	/** Ends this consumer. A following layout may replace every index of its revision. */
	finish(rewrite?: "control flow"): void {
		if (rewrite !== undefined && counters !== undefined)
			recordInvalidation(this.#handoffAnswers(), noAnswers(), rewrite);
		this.#end(rewrite === undefined ? "finished" : "replaced");
	}

	/** Ends the analysis and leaves its answers to the revision's next consumer. */
	handOver(): void {
		this.#assertLive();
		wait(this.ir, this.#handoffAnswers(), this.#taken);
		// What this consumer took over waits again.
		this.#taken = nothingWaited();
		this.#end("handed over");
	}

	#handoffAnswers(): Answers {
		for (const question of this.#tooWide) {
			this.#answers[question] = undefined;
			if (this.#taken.answers[question] === undefined)
				this.#diary?.lost.set(question, "too wide");
		}
		this.#answers.types ??= this.#taken.answers.types;
		this.#answers.speculativeTypes ??= this.#taken.answers.speculativeTypes;
		return this.#answers;
	}

	/** Zeroed arrays for the consumer's own columns, which end with this analysis. */
	get scratch(): Allocator {
		this.#assertLive();
		return buffer;
	}

	get phis(): PhiIndex {
		if (this.#diary !== undefined) this.#requested("phis", this.#answers.phis);
		if (lacksFamilyFlag(this.ir, FamilyFlag.phis)) {
			this.#assertLive();
			return NO_PHIS;
		}
		if (this.#answers.phis === undefined) {
			this.#begin("phis");
			const work = this.#diary === undefined ? undefined : { visits: 0 };
			const phis = indexPhis(this.ir, buffer, work);
			this.#answers.phis = phis;
			if (work !== undefined) this.#computed("phis", work.visits, phiBytes(phis));
		}
		return this.#answers.phis;
	}

	/** Visits the inputs of a phi in this revision. */
	visitPhi(phi: number, visit: VisitInput): void {
		visitInputs(this.phis, phi, visit);
	}

	get uses(): UseIndex {
		if (this.#diary !== undefined) this.#requested("uses", this.#answers.uses);
		if (this.#answers.uses === undefined) {
			this.#begin("uses");
			const uses = indexUses(this.ir, buffer);
			this.#answers.uses = uses;
			this.#computed(
				"uses",
				3 * this.ir.length,
				uses.userStart.byteLength + uses.users.byteLength,
			);
		}
		return this.#answers.uses;
	}

	get takers(): TakerIndex {
		if (this.#diary !== undefined) this.#requested("takers", this.#answers.takers);
		if (this.#answers.takers === undefined) {
			this.#begin("takers");
			const { phis } = this;
			const takers = indexTakers(this.ir, phis, buffer);
			this.#answers.takers = takers;
			this.#computed(
				"takers",
				2 * (this.ir.length + phis.phiValues.length),
				takers.takerStart.byteLength +
					takers.takers.byteLength +
					takers.takerJumps.byteLength,
			);
		}
		return this.#answers.takers;
	}

	/** The block of each operation. */
	get blockOf(): Int32Array {
		if (this.#diary !== undefined) this.#requested("blocks", this.#answers.blocks);
		if (this.#answers.blocks === undefined) {
			this.#begin("blocks");
			this.#answers.blocks = blockOf(this.ir, buffer);
			this.#computed("blocks", this.ir.length, this.#answers.blocks.byteLength);
		}
		return this.#answers.blocks;
	}

	get predecessors(): PredecessorIndex {
		if (this.#diary !== undefined)
			this.#requested("predecessors", this.#answers.predecessors);
		if (this.#answers.predecessors === undefined) {
			this.#begin("predecessors");
			const found = indexPredecessors(this.ir, buffer);
			this.#answers.predecessors = found;
			this.#computed(
				"predecessors",
				3 * this.ir.blocks,
				found.predecessorStart.byteLength + found.predecessors.byteLength,
			);
		}
		return this.#answers.predecessors;
	}

	get dominators(): DominatorTree {
		if (this.#diary !== undefined)
			this.#requested("dominators", this.#answers.dominators);
		if (this.#answers.dominators === undefined) {
			this.#begin("dominators");
			const tree = dominatorTree(this.ir, buffer);
			this.#answers.dominators = tree;
			// Its linking, evaluation and numbering passes, and their temporary columns.
			const { blocks } = this.ir;
			this.#computed("dominators", 6 * blocks, 4 * (9 * blocks + 3 * tree.reachable));
		}
		return this.#answers.dominators;
	}

	/** Per block: 1 when a loop may run it again. */
	get repeats(): Uint8Array {
		if (this.#diary !== undefined) this.#requested("repeats", this.#answers.repeats);
		if (this.#answers.repeats === undefined) {
			this.#begin("repeats");
			const repeats = repeatedBlocks(this, buffer);
			this.#answers.repeats = repeats;
			this.#computed("repeats", this.ir.blocks, repeats.byteLength);
		}
		return this.#answers.repeats;
	}

	/** Which checks of element accesses a guard before their loop can answer. */
	get loopChecks(): LoopChecks {
		if (this.#diary !== undefined)
			this.#requested("loopChecks", this.#answers.loopChecks);
		if (this.#answers.loopChecks === undefined) {
			this.#begin("loopChecks");
			const before = buffer.bytes;
			const checks = analyzeLoopChecks(this, buffer);
			this.#answers.loopChecks = checks;
			this.#computed(
				"loopChecks",
				this.ir.length + this.ir.blocks + checks.steps,
				buffer.bytes - before,
			);
		}
		return this.#answers.loopChecks;
	}

	/** `inferTypes` without assumptions. */
	get types(): Uint8Array {
		if (this.#diary !== undefined) this.#requested("types", this.#answers.types);
		return (this.#answers.types ??= this.#solve("types", false)).kinds;
	}

	/** `inferTypes` for code that leaves when a guess about a call fails. */
	get speculativeTypes(): Uint8Array {
		// Without a guess to assume, both questions have one answer.
		if (!guessesResults(this.ir)) return this.types;
		if (this.#diary !== undefined)
			this.#requested("speculativeTypes", this.#answers.speculativeTypes);
		return (this.#answers.speculativeTypes ??= this.#solve("speculativeTypes", true))
			.kinds;
	}

	/** Adds what its consumer did to answer a question itself. */
	record(question: OwnQuestion, work: SolverWork): void {
		if (this.#diary === undefined) return;
		this.#diary.questions[question].requests++;
		this.#computed(question, work.visits, work.bytes, work);
	}

	#solve(question: TypeQuestion, speculate: boolean): SolvedTypes {
		this.#assertLive();
		const left = this.#taken.answers[question];
		if (left !== undefined && this.#revisits?.spend(left.revisits) !== false) {
			count(counters?.reused, question);
			return left;
		}
		this.#begin(question);
		const work = noWork();
		const kinds = inferTypes(this.ir, this, speculate, buffer, work, this.#revisits);
		if (!work.finished) this.#tooWide.push(question);
		this.#computed(question, work.visits, work.bytes, work);
		return { kinds, revisits: work.revisits };
	}

	/** Counts a request. For a diary only, as the passes ask in their hottest loops. */
	#requested(question: Question, found: unknown): void {
		this.#diary!.questions[question].requests++;
		if (found !== undefined) count(counters?.reused, question);
	}

	/** Runs before a computation asks for what it needs itself, so a rebuild names its cause. */
	#begin(question: Question): void {
		this.#assertLive();
		const because = this.#diary?.lost.get(question);
		if (because !== undefined) this.#diary!.rebuilt ??= { question, because };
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
		if (
			question !== "types" &&
			question !== "speculativeTypes" &&
			Object.hasOwn(this.#answers, question)
		)
			count(counters?.indexBuilds, question);
		counts.visits += visits;
		counts.revisits += revisits;
		counts.safety += safety;
		counts.bytes += bytes;
	}

	#assertLive(): void {
		if (live !== this)
			throw new Error(`the analysis of ${this.ir.name} was used after it ended`);
	}

	#end(ended: AnalysisReport["ended"]): void {
		this.#assertLive();
		live = undefined;
		const answers = this.#answers;
		const left = this.#taken.answers;
		this.#answers = noAnswers();
		const liveBytes = buffer.bytes + this.#taken.bytes + waitingBytes;
		buffer.reset();
		const diary = this.#diary;
		if (diary === undefined || diary.observe !== observer) return;
		// Handed over answers are only missed when they were evicted.
		for (const question of ANSWER_KEYS)
			if (answers[question] !== undefined || left[question] !== undefined)
				diary.lost.set(question, ended === "handed over" ? "evicted" : ended);
		losses.set(this.ir, diary.lost);
		const { questions, rebuilt } = diary;
		observer({
			ir: this.ir,
			consumer: this.#consumer,
			questions,
			ended,
			liveBytes,
			counters: counters!,
			...(rebuilt === undefined ? {} : { rebuilt }),
		});
	}
}

/** Repositions source offsets in an otherwise identical lowered family. */
export function rebasePositions(
	ir: FamilyIr,
	place: (offset: number) => number,
): FamilyIr {
	const rebase = (position: number) => {
		if (position === NO_SOURCE || position >= COPIED_POSITIONS) return position;
		if (position < CALLBACK_POSITIONS) return place(position);
		const offset = place(position - CALLBACK_POSITIONS);
		return offset === NO_SOURCE ? offset : offset + CALLBACK_POSITIONS;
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

/**
 * The block from which on the value of operation `index` in `block` can be read, or -1 if
 * there is none. A handler does not get the value of the operation that ends a checked
 * block, so that one's home is the block the check continues in.
 */
export function homeOf(analysis: FamilyAnalysis, index: number, block: number): number {
	const { ir } = analysis;
	const last = ir.blockStart[block + 1]! - 1;
	if (ir.op[last] !== Op.Check || !mayThrow(ir.op[index]!)) return block;
	const { predecessorStart } = analysis.predecessors;
	const next = ir.b[last]!;
	return predecessorStart[next + 1]! - predecessorStart[next]! === 1 ? next : -1;
}

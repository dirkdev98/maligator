import { dominatorTree } from "./dominators.ts";
import type { DominatorTree } from "./dominators.ts";
import {
	blockOf,
	forEachValueOperand,
	indexPhis,
	indexPredecessors,
	indexTakers,
	indexUses,
} from "./ir.ts";
import type { FamilyIr, PhiIndex, PredecessorIndex, TakerIndex, UseIndex } from "./ir.ts";
import { LIMITS, shareOf } from "./limits.ts";
import type { LimitsProfile } from "./limits.ts";
import { analyzeLoopChecks } from "./loops.ts";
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
	 * Bytes of columns this worker held when the consumer was done: in the buffer, taken
	 * over by this consumer, and waiting for another one.
	 */
	readonly liveBytes: number;
	/** The first question computed again after its answer was lost, and to what. */
	readonly rebuilt?: { readonly question: Question; readonly because: AnswerLoss };
}

let observer: ((report: AnalysisReport) => void) | undefined;

/**
 * Diagnostic mode: reports every analysis that begins from now on. Counting is per
 * worker and off unless a tool or test asks for it.
 */
export function observeAnalyses(
	observe: ((report: AnalysisReport) => void) | undefined,
): void {
	observer = observe;
	losses = new WeakMap();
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
	loopChecks: LoopChecks | undefined;
	types: SolvedTypes | undefined;
	speculativeTypes: SolvedTypes | undefined;
}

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
		loopChecks: undefined,
		types: undefined,
		speculativeTypes: undefined,
	};
}

interface Waiting {
	readonly answers: Answers;
	readonly bytes: number;
}

/**
 * Bounds the columns that wait for a next consumer. In a cold build most families wait
 * from their module's outline until every module has one; a few thousand families stay
 * below this, and what a larger application loses is computed again.
 */
const MAX_WAITING_BYTES = 8 * 1024 * 1024;

/** The answers of revisions whose next consumer has not begun, as copies off the buffer. */
let waiting = new WeakMap<FamilyIr, Waiting>();
let waitingBytes = 0;

/**
 * Thousands of small columns wait at once, and each allocation of its own would cost
 * more than its copy. They share chunks, each of which goes with the last view of it.
 */
const CHUNK_BYTES = 64 * 1024;
let chunk = new ArrayBuffer(0);
let chunkUsed = 0;

/** The offset of a view of `bytes` in the current chunk, or in a new one. */
function chunkRoom(bytes: number): number {
	const aligned = (bytes + 7) & ~7;
	if (chunkUsed + aligned > chunk.byteLength) {
		chunk = new ArrayBuffer(CHUNK_BYTES);
		chunkUsed = 0;
	}
	chunkUsed += aligned;
	return chunkUsed - aligned;
}

function int32Copy(view: Int32Array): Int32Array {
	if (view.byteLength > CHUNK_BYTES / 4) return view.slice();
	const offset = chunkRoom(view.byteLength);
	const copy = new Int32Array(chunk, offset, view.length);
	copy.set(view);
	return copy;
}

function uint8Copy(view: Uint8Array): Uint8Array {
	if (view.byteLength > CHUNK_BYTES / 4) return view.slice();
	const offset = chunkRoom(view.byteLength);
	const copy = new Uint8Array(chunk, offset, view.length);
	copy.set(view);
	return copy;
}

function wait(ir: FamilyIr, answers: Answers): void {
	let bytes = 0;
	// What an earlier consumer handed over is off the buffer already.
	const int32 = (view: Int32Array): Int32Array => {
		bytes += view.byteLength;
		return buffer.owns(view) ? int32Copy(view) : view;
	};
	const solved = ({ kinds, revisits }: SolvedTypes): SolvedTypes => {
		bytes += kinds.byteLength;
		return { kinds: buffer.owns(kinds) ? uint8Copy(kinds) : kinds, revisits };
	};
	const { phis, uses, takers, blocks, predecessors, dominators, loopChecks } = answers;
	const { types, speculativeTypes } = answers;
	const kept: Answers = {
		phis: phis && {
			phiStart: int32(phis.phiStart),
			phiValues: int32(phis.phiValues),
			phiJumps: int32(phis.phiJumps),
		},
		uses: uses && { userStart: int32(uses.userStart), users: int32(uses.users) },
		takers: takers && {
			takerStart: int32(takers.takerStart),
			takers: int32(takers.takers),
		},
		blocks: blocks && int32(blocks),
		predecessors: predecessors && {
			predecessorStart: int32(predecessors.predecessorStart),
			predecessors: int32(predecessors.predecessors),
		},
		dominators: dominators && {
			reachable: dominators.reachable,
			start: int32(dominators.start),
			end: int32(dominators.end),
		},
		loopChecks: loopChecks && {
			count: loopChecks.count,
			proofOf: int32(loopChecks.proofOf),
			header: int32(loopChecks.header),
			receiver: int32(loopChecks.receiver),
			limit: int32(loopChecks.limit),
			extra: int32(loopChecks.extra),
			steps: loopChecks.steps,
		},
		types: types && solved(types),
		speculativeTypes: speculativeTypes && solved(speculativeTypes),
	};
	if (bytes === 0 || bytes > MAX_WAITING_BYTES) return;
	if (waitingBytes + bytes > MAX_WAITING_BYTES) {
		waiting = new WeakMap();
		waitingBytes = 0;
	}
	waiting.set(ir, { answers: kept, bytes });
	waitingBytes += bytes;
}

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

/** Whether two equally long revisions read the same values at every operation. */
function readsTheSame(one: FamilyIr, other: FamilyIr): boolean {
	const readBy = (ir: FamilyIr, index: number): string => {
		const values: Array<number> = [];
		forEachValueOperand(ir, index, (value) => values.push(value));
		return values.join();
	};
	for (let index = 0; index < one.length; index++)
		if (one.op[index] !== other.op[index] && readBy(one, index) !== readBy(other, index))
			return false;
	return true;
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
		ir: Pick<FamilyIr, "length">,
		{ revisits }: LimitsProfile = LIMITS.standard,
	): OptionalRevisits {
		return new OptionalRevisits(shareOf(revisits, ir.length));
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
 * families were compiled in between. So does a backend that emits a family again.
 * Linking replaces callees without moving an operation, so what it returns starts with what
 * that leaves true (`relink`).
 *
 * A consumer that could do without the types passes the quota that they may take from. It
 * pays the same for types that an earlier consumer left, since whether those are still there
 * depends on what else the worker did. Types that ran out of the quota hold, but another
 * consumer may need narrower ones, so they end with the analysis.
 *
 * The answers are views of a buffer that the worker's next analysis reuses. Ending an
 * analysis zeroes them and makes further requests throw. A consumer never stores them
 * beyond its own work, and never in a module's resident families.
 */
export class FamilyAnalysis {
	readonly ir: FamilyIr;
	readonly #consumer: AnalysisConsumer;
	readonly #diary: Diary | undefined;
	readonly #revisits: OptionalRevisits | undefined;
	#answers: Answers;
	#takenBytes: number;
	/** The types that an earlier consumer left, until this one asks for them. */
	readonly #left: Pick<Answers, TypeQuestion>;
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
		const { answers } = taken;
		this.#left = { types: answers.types, speculativeTypes: answers.speculativeTypes };
		answers.types = undefined;
		answers.speculativeTypes = undefined;
		this.#answers = answers;
		this.#takenBytes = taken.bytes;
		if (observer !== undefined)
			this.#diary = openDiary(
				observer,
				previous?.observe === observer ? previous.lost : losses.get(ir),
			);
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
	 * Leaves what waits for `from` to `to`, which has the same operations in the same blocks
	 * but may compute something else from what they read, or no longer read all of it.
	 */
	static relink(from: FamilyIr, to: FamilyIr): void {
		const { answers } = takeWaiting(from);
		answers.types = undefined;
		answers.speculativeTypes = undefined;
		if (!readsTheSame(from, to)) {
			answers.uses = undefined;
			answers.loopChecks = undefined;
		}
		wait(to, answers);
	}

	/** Continues with what a pass returned: the same analysis when it changed nothing. */
	replace(ir: FamilyIr): FamilyAnalysis {
		if (ir === this.ir) return this;
		this.#end("replaced");
		live = new FamilyAnalysis(
			ir,
			this.#consumer,
			this.#revisits,
			nothingWaited(),
			this.#diary,
		);
		return live;
	}

	/** Ends the analysis of a revision that no later consumer reads. */
	finish(): void {
		this.#end("finished");
	}

	/** Ends the analysis and leaves its answers to the revision's next consumer. */
	handOver(): void {
		this.#assertLive();
		for (const question of this.#tooWide) {
			this.#answers[question] = undefined;
			if (this.#left[question] === undefined) this.#diary?.lost.set(question, "too wide");
		}
		this.#answers.types ??= this.#left.types;
		this.#answers.speculativeTypes ??= this.#left.speculativeTypes;
		wait(this.ir, this.#answers);
		// What this consumer took over waits again.
		this.#takenBytes = 0;
		this.#end("handed over");
	}

	/** Zeroed arrays for the consumer's own columns, which end with this analysis. */
	get scratch(): Allocator {
		this.#assertLive();
		return buffer;
	}

	get phis(): PhiIndex {
		if (this.#diary !== undefined) this.#diary.questions.phis.requests++;
		if (this.#answers.phis === undefined) {
			this.#begin("phis");
			const { length, blocks } = this.ir;
			const phis = indexPhis(this.ir, buffer);
			this.#answers.phis = phis;
			this.#computed(
				"phis",
				2 * blocks + length,
				phis.phiStart.byteLength + phis.phiValues.byteLength + phis.phiJumps.byteLength,
			);
		}
		return this.#answers.phis;
	}

	get uses(): UseIndex {
		if (this.#diary !== undefined) this.#diary.questions.uses.requests++;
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
		if (this.#diary !== undefined) this.#diary.questions.takers.requests++;
		if (this.#answers.takers === undefined) {
			this.#begin("takers");
			const { phis } = this;
			const takers = indexTakers(this.ir, phis, buffer);
			this.#answers.takers = takers;
			this.#computed(
				"takers",
				2 * (this.ir.length + phis.phiValues.length),
				takers.takerStart.byteLength + takers.takers.byteLength,
			);
		}
		return this.#answers.takers;
	}

	/** The block of each operation. */
	get blockOf(): Int32Array {
		if (this.#diary !== undefined) this.#diary.questions.blocks.requests++;
		if (this.#answers.blocks === undefined) {
			this.#begin("blocks");
			this.#answers.blocks = blockOf(this.ir, buffer);
			this.#computed("blocks", this.ir.length, this.#answers.blocks.byteLength);
		}
		return this.#answers.blocks;
	}

	get predecessors(): PredecessorIndex {
		if (this.#diary !== undefined) this.#diary.questions.predecessors.requests++;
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
		if (this.#diary !== undefined) this.#diary.questions.dominators.requests++;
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

	/** Which checks of element accesses a guard before their loop can answer. */
	get loopChecks(): LoopChecks {
		if (this.#diary !== undefined) this.#diary.questions.loopChecks.requests++;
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
		if (this.#diary !== undefined) this.#diary.questions.types.requests++;
		return (this.#answers.types ??= this.#solve("types", false)).kinds;
	}

	/** `inferTypes` for code that leaves when a guess about a call fails. */
	get speculativeTypes(): Uint8Array {
		// Without a guess to assume, both questions have one answer.
		if (!guessesResults(this.ir)) return this.types;
		if (this.#diary !== undefined) this.#diary.questions.speculativeTypes.requests++;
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
		const left = this.#left[question];
		if (left !== undefined && this.#revisits?.spend(left.revisits) !== false) return left;
		this.#begin(question);
		const work = noWork();
		const kinds = inferTypes(this.ir, this, speculate, buffer, work, this.#revisits);
		if (!work.finished) this.#tooWide.push(question);
		this.#computed(question, work.visits, work.bytes, work);
		return { kinds, revisits: work.revisits };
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
		const left: Partial<Answers> = this.#left;
		this.#answers = noAnswers();
		const liveBytes = buffer.bytes + this.#takenBytes + waitingBytes;
		buffer.reset();
		const diary = this.#diary;
		if (diary === undefined || diary.observe !== observer) return;
		// Handed over answers are only missed when they were evicted.
		for (const question of Object.keys(answers) as Array<keyof Answers>)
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
			...(rebuilt === undefined ? {} : { rebuilt }),
		});
	}
}

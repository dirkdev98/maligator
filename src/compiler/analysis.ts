import { dominatorTree } from "./dominators.ts";
import type { DominatorTree } from "./dominators.ts";
import { blockOf, indexPhis, indexPredecessors, indexUses } from "./ir.ts";
import type { FamilyIr, PhiIndex, PredecessorIndex, UseIndex } from "./ir.ts";
import { Scratch } from "./scratch.ts";
import type { Allocator } from "./scratch.ts";
import { inferTypes } from "./types.ts";

/** What a pass can ask about a family. */
export type Question =
	| "phis"
	| "uses"
	| "blocks"
	| "predecessors"
	| "dominators"
	/** The types that hold whatever `Math` calls return. */
	| "types"
	/** The types that hold while every `MathCall` returns a Number. */
	| "speculativeTypes";

/** Which part of the compiler works on a revision. */
export type AnalysisConsumer = "optimize" | "suspend" | "arm64" | "x64" | "portable";

/**
 * Why a revision's answers are gone: a pass replaced its IR, its consumer left it
 * unfinished, as after a throw, its last consumer was done, or the worker needed the
 * room before the next consumer came.
 */
export type AnswerLoss = "replaced" | "cancelled" | "finished" | "evicted";

export interface QuestionCounts {
	requests: number;
	computations: number;
	/** Operations and blocks the computations stepped over, prefix sums included. */
	visits: number;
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
		bytes: 0,
	});
	return {
		observe,
		questions: {
			phis: none(),
			uses: none(),
			blocks: none(),
			predecessors: none(),
			dominators: none(),
			types: none(),
			speculativeTypes: none(),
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

interface Answers {
	phis?: PhiIndex;
	uses?: UseIndex;
	blocks?: Int32Array;
	predecessors?: PredecessorIndex;
	dominators?: DominatorTree;
	types?: Uint8Array;
	speculativeTypes?: Uint8Array;
}

interface Waiting {
	readonly answers: Answers;
	readonly bytes: number;
}

/**
 * Bounds the columns that wait for a next consumer. Few revisions leave an optimizer
 * unchanged after it asked about them, so a whole application stays far below this.
 */
const MAX_WAITING_BYTES = 1024 * 1024;

/** The answers of revisions whose next consumer has not begun, as copies off the buffer. */
let waiting = new WeakMap<FamilyIr, Waiting>();
let waitingBytes = 0;

function wait(ir: FamilyIr, answers: Answers): void {
	let bytes = 0;
	const copy = (value: unknown): unknown => {
		if (ArrayBuffer.isView(value)) {
			bytes += value.byteLength;
			return (value as Int32Array).slice();
		}
		if (typeof value !== "object" || value === null) return value;
		return Object.fromEntries(
			Object.entries(value).map(([name, part]) => [name, copy(part)]),
		);
	};
	const copied = copy(answers) as Answers;
	if (bytes === 0 || bytes > MAX_WAITING_BYTES) return;
	if (waitingBytes + bytes > MAX_WAITING_BYTES) {
		waiting = new WeakMap();
		waitingBytes = 0;
	}
	waiting.set(ir, { answers: copied, bytes });
	waitingBytes += bytes;
}

function takeWaiting(ir: FamilyIr): Waiting {
	const found = waiting.get(ir);
	if (found === undefined) return { answers: {}, bytes: 0 };
	waiting.delete(ir);
	waitingBytes -= found.bytes;
	return found;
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
 *
 * The answers are views of a buffer that the worker's next analysis reuses. Ending an
 * analysis zeroes them and makes further requests throw. A consumer never stores them
 * beyond its own work, and never in a module's resident families.
 */
export class FamilyAnalysis {
	readonly ir: FamilyIr;
	readonly #consumer: AnalysisConsumer;
	readonly #diary: Diary | undefined;
	#answers: Answers;
	readonly #takenBytes: number;

	private constructor(
		ir: FamilyIr,
		consumer: AnalysisConsumer,
		taken: Waiting,
		previous: Diary | undefined,
	) {
		this.ir = ir;
		this.#consumer = consumer;
		this.#answers = taken.answers;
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
	static begin(ir: FamilyIr, consumer: AnalysisConsumer): FamilyAnalysis {
		if (live !== undefined) live.#end("cancelled");
		live = new FamilyAnalysis(ir, consumer, takeWaiting(ir), undefined);
		return live;
	}

	/** Continues with what a pass returned: the same analysis when it changed nothing. */
	replace(ir: FamilyIr): FamilyAnalysis {
		if (ir === this.ir) return this;
		this.#end("replaced");
		live = new FamilyAnalysis(ir, this.#consumer, { answers: {}, bytes: 0 }, this.#diary);
		return live;
	}

	/** Ends the analysis of a revision that no later consumer reads. */
	finish(): void {
		this.#end("finished");
	}

	/** Ends the analysis and leaves its answers to the revision's next consumer. */
	handOver(): void {
		this.#assertLive();
		wait(this.ir, this.#answers);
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

	/** `inferTypes` without assumptions. */
	get types(): Uint8Array {
		if (this.#diary !== undefined) this.#diary.questions.types.requests++;
		return (this.#answers.types ??= this.#solve("types", false));
	}

	/** `inferTypes` for code that leaves when a `MathCall` returns something else. */
	get speculativeTypes(): Uint8Array {
		if (this.#diary !== undefined) this.#diary.questions.speculativeTypes.requests++;
		return (this.#answers.speculativeTypes ??= this.#solve("speculativeTypes", true));
	}

	#solve(question: "types" | "speculativeTypes", speculate: boolean): Uint8Array {
		this.#begin(question);
		const work = { visits: 0 };
		const types = inferTypes(this.ir, this.phis, speculate, buffer, work);
		this.#computed(question, work.visits, types.byteLength);
		return types;
	}

	/** Runs before a computation asks for what it needs itself, so a rebuild names its cause. */
	#begin(question: Question): void {
		this.#assertLive();
		const because = this.#diary?.lost.get(question);
		if (because !== undefined) this.#diary!.rebuilt ??= { question, because };
	}

	#computed(question: Question, visits: number, bytes: number): void {
		const diary = this.#diary;
		if (diary === undefined) return;
		const counts = diary.questions[question];
		counts.computations++;
		counts.visits += visits;
		counts.bytes += bytes;
	}

	#assertLive(): void {
		if (live !== this)
			throw new Error(`the analysis of ${this.ir.name} was used after it ended`);
	}

	#end(ended: AnalysisReport["ended"]): void {
		this.#assertLive();
		live = undefined;
		const answered = Object.keys(this.#answers) as Array<Question>;
		this.#answers = {};
		const liveBytes = buffer.bytes + this.#takenBytes + waitingBytes;
		buffer.reset();
		const diary = this.#diary;
		if (diary === undefined || diary.observe !== observer) return;
		// Handed over answers are only missed when they were evicted.
		for (const question of answered)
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

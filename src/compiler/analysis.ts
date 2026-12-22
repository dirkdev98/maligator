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
	/** The types that hold whatever `Math` calls return. */
	| "types"
	/** The types that hold while every `MathCall` returns a Number. */
	| "speculativeTypes";

/** Which part of the compiler works on a revision. */
export type AnalysisConsumer = "optimize" | "suspend" | "arm64" | "x64" | "portable";

/**
 * Why a revision's answers are gone while it was worked on: a pass replaced its IR, or
 * its consumer left it unfinished, as after a throw or a far-branch retry.
 */
export type AnswerLoss = "replaced" | "cancelled";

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
	readonly family: string;
	readonly consumer: AnalysisConsumer;
	readonly operations: number;
	readonly questions: Readonly<Record<Question, QuestionCounts>>;
	readonly ended: AnswerLoss | "finished";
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
	lastEnded = undefined;
	dropKept();
}

/** One analysis's counts, and why each answer its predecessors had is gone. */
interface Diary {
	readonly questions: Record<Question, QuestionCounts>;
	readonly lost: Map<Question, AnswerLoss>;
	rebuilt: AnalysisReport["rebuilt"];
}

/** The last analysis that ended under observation, to recognize a retry of its IR. */
let lastEnded: { readonly ir: FamilyIr; readonly diary: Diary } | undefined;

function openDiary(previous: Diary | undefined): Diary {
	const none = (): QuestionCounts => ({
		requests: 0,
		computations: 0,
		visits: 0,
		bytes: 0,
	});
	return {
		questions: {
			phis: none(),
			uses: none(),
			blocks: none(),
			predecessors: none(),
			types: none(),
			speculativeTypes: none(),
		},
		lost: new Map(previous?.lost),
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
	types?: Uint8Array;
	speculativeTypes?: Uint8Array;
}

/** What the last consumer computed, when it finished and no other revision began since. */
let kept: { readonly ir: FamilyIr; readonly answers: Answers } | undefined;

function dropKept(): void {
	if (kept === undefined) return;
	kept = undefined;
	buffer.reset();
}

/**
 * Owns every answer about one revision of a family. An answer is computed on its
 * first request and kept until the revision ends, so passes ask where they read
 * instead of preparing answers they may not need. A revision is one `FamilyIr`
 * object: a rewritten family is another revision even with equal lengths and names.
 *
 * A revision ends when a pass replaces it, when a consumer leaves it unfinished, or
 * when the worker begins another one. Until then a finished consumer's answers go to
 * the revision's next consumer: a backend starts with what the optimizer computed
 * for the SSA it returned.
 *
 * The answers are views of a buffer that the worker's next revision reuses. Ending a
 * revision zeroes them. A consumer never stores them beyond its own work, and never
 * in a module's resident families, and its own requests throw once it has finished.
 */
export class FamilyAnalysis {
	readonly ir: FamilyIr;
	readonly #consumer: AnalysisConsumer;
	readonly #diary: Diary | undefined;
	#answers: Answers;

	private constructor(
		ir: FamilyIr,
		consumer: AnalysisConsumer,
		answers: Answers,
		previous: Diary | undefined,
	) {
		this.ir = ir;
		this.#consumer = consumer;
		this.#answers = answers;
		if (observer !== undefined)
			this.#diary = openDiary(
				previous ?? (lastEnded?.ir === ir ? lastEnded.diary : undefined),
			);
	}

	/**
	 * Starts on `ir`, with the answers its last consumer left when that one finished.
	 * Whatever analysis is still live on this worker ends. That is how a consumer that
	 * threw gives up its views, so no consumer has to catch.
	 */
	static begin(ir: FamilyIr, consumer: AnalysisConsumer): FamilyAnalysis {
		if (live !== undefined) live.#end("cancelled");
		let answers: Answers = {};
		if (kept?.ir === ir) {
			({ answers } = kept);
			kept = undefined;
		} else dropKept();
		live = new FamilyAnalysis(ir, consumer, answers, undefined);
		return live;
	}

	/** Continues with what a pass returned: the same analysis when it changed nothing. */
	replace(ir: FamilyIr): FamilyAnalysis {
		if (ir === this.ir) return this;
		this.#end("replaced");
		live = new FamilyAnalysis(ir, this.#consumer, {}, this.#diary);
		return live;
	}

	/** Leaves the answers to the next consumer of this revision. */
	finish(): void {
		this.#assertLive();
		live = undefined;
		kept = { ir: this.ir, answers: this.#answers };
		this.#answers = {};
		this.#report("finished");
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

	#end(ended: AnswerLoss): void {
		this.#assertLive();
		live = undefined;
		if (this.#diary !== undefined)
			for (const question of Object.keys(this.#answers) as Array<Question>)
				this.#diary.lost.set(question, ended);
		this.#answers = {};
		buffer.reset();
		this.#report(ended);
	}

	#report(ended: AnalysisReport["ended"]): void {
		const diary = this.#diary;
		if (diary === undefined || observer === undefined) return;
		const { questions, rebuilt } = diary;
		observer({
			family: this.ir.name,
			consumer: this.#consumer,
			operations: this.ir.length,
			questions,
			ended,
			...(rebuilt === undefined ? {} : { rebuilt }),
		});
		lastEnded = { ir: this.ir, diary };
	}
}

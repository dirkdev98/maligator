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
 * Why an analysis ended: a pass replaced its IR, its consumer was done, or another
 * family began before either, as after a throw or a far-branch retry.
 */
export type AnalysisEnd = "replaced" | "finished" | "cancelled";

export interface QuestionCounts {
	requests: number;
	computations: number;
	/** Operations and blocks the computations stepped over, prefix sums included. */
	visits: number;
	/** Bytes of the computed columns, each zeroed when the analysis ends. */
	bytes: number;
}

/** What one analysis did, reported to the observer when it ends. */
export interface AnalysisReport {
	readonly family: string;
	readonly consumer: AnalysisConsumer;
	readonly operations: number;
	readonly questions: Readonly<Record<Question, QuestionCounts>>;
	readonly ended: AnalysisEnd;
	/**
	 * The first question computed again after an earlier revision of the same family
	 * had its answer, and what had ended that answer.
	 */
	readonly rebuilt?: { readonly question: Question; readonly because: AnalysisEnd };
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
}

/** One analysis's counts, and why each answer its predecessors had is gone. */
interface Diary {
	readonly questions: Record<Question, QuestionCounts>;
	readonly lost: Map<Question, AnalysisEnd>;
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

/**
 * Owns every answer about one revision of a family. An answer is computed on its
 * first request and kept until the revision ends, so passes ask where they read
 * instead of preparing answers they may not need. A revision is one `FamilyIr`
 * object: a rewritten family is another revision even with equal lengths and names.
 *
 * The answers are views of a buffer that the worker's next analysis reuses. Ending an
 * analysis zeroes them and makes further requests throw; a consumer never stores
 * them beyond its own work, and never in a module's resident families.
 */
export class FamilyAnalysis {
	readonly ir: FamilyIr;
	readonly #consumer: AnalysisConsumer;
	readonly #diary: Diary | undefined;
	#phis: PhiIndex | undefined;
	#uses: UseIndex | undefined;
	#blocks: Int32Array | undefined;
	#predecessors: PredecessorIndex | undefined;
	#types: Uint8Array | undefined;
	#speculativeTypes: Uint8Array | undefined;

	private constructor(
		ir: FamilyIr,
		consumer: AnalysisConsumer,
		previous: Diary | undefined,
	) {
		this.ir = ir;
		this.#consumer = consumer;
		if (observer !== undefined)
			this.#diary = openDiary(
				previous ?? (lastEnded?.ir === ir ? lastEnded.diary : undefined),
			);
	}

	/**
	 * Starts on `ir`, ending whatever analysis is still live on this worker. That is
	 * how a consumer that threw gives up its views, so no consumer has to catch.
	 */
	static begin(ir: FamilyIr, consumer: AnalysisConsumer): FamilyAnalysis {
		if (live !== undefined) live.#end("cancelled");
		live = new FamilyAnalysis(ir, consumer, undefined);
		return live;
	}

	/** Continues with what a pass returned: the same analysis when it changed nothing. */
	replace(ir: FamilyIr): FamilyAnalysis {
		if (ir === this.ir) return this;
		this.#end("replaced");
		live = new FamilyAnalysis(ir, this.#consumer, this.#diary);
		return live;
	}

	finish(): void {
		this.#end("finished");
	}

	/** Zeroed arrays for the consumer's own columns, which end with this analysis. */
	get scratch(): Allocator {
		this.#assertLive();
		return buffer;
	}

	get phis(): PhiIndex {
		if (this.#diary !== undefined) this.#diary.questions.phis.requests++;
		if (this.#phis === undefined) {
			this.#begin("phis");
			const { length, blocks } = this.ir;
			const phis = indexPhis(this.ir, buffer);
			this.#phis = phis;
			this.#computed(
				"phis",
				2 * blocks + length,
				phis.phiStart.byteLength + phis.phiValues.byteLength + phis.phiJumps.byteLength,
			);
		}
		return this.#phis;
	}

	get uses(): UseIndex {
		if (this.#diary !== undefined) this.#diary.questions.uses.requests++;
		if (this.#uses === undefined) {
			this.#begin("uses");
			const uses = indexUses(this.ir, buffer);
			this.#uses = uses;
			this.#computed(
				"uses",
				3 * this.ir.length,
				uses.userStart.byteLength + uses.users.byteLength,
			);
		}
		return this.#uses;
	}

	/** The block of each operation. */
	get blockOf(): Int32Array {
		if (this.#diary !== undefined) this.#diary.questions.blocks.requests++;
		if (this.#blocks === undefined) {
			this.#begin("blocks");
			this.#blocks = blockOf(this.ir, buffer);
			this.#computed("blocks", this.ir.length, this.#blocks.byteLength);
		}
		return this.#blocks;
	}

	get predecessors(): PredecessorIndex {
		if (this.#diary !== undefined) this.#diary.questions.predecessors.requests++;
		if (this.#predecessors === undefined) {
			this.#begin("predecessors");
			const found = indexPredecessors(this.ir, buffer);
			this.#predecessors = found;
			this.#computed(
				"predecessors",
				3 * this.ir.blocks,
				found.predecessorStart.byteLength + found.predecessors.byteLength,
			);
		}
		return this.#predecessors;
	}

	/** `inferTypes` without assumptions. */
	get types(): Uint8Array {
		if (this.#diary !== undefined) this.#diary.questions.types.requests++;
		return (this.#types ??= this.#solve("types", false));
	}

	/** `inferTypes` for code that leaves when a `MathCall` returns something else. */
	get speculativeTypes(): Uint8Array {
		if (this.#diary !== undefined) this.#diary.questions.speculativeTypes.requests++;
		return (this.#speculativeTypes ??= this.#solve("speculativeTypes", true));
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

	#end(ended: AnalysisEnd): void {
		this.#assertLive();
		live = undefined;
		this.#phis = undefined;
		this.#uses = undefined;
		this.#blocks = undefined;
		this.#predecessors = undefined;
		this.#types = undefined;
		this.#speculativeTypes = undefined;
		buffer.reset();
		const diary = this.#diary;
		if (diary === undefined || observer === undefined) return;
		const { questions, lost, rebuilt } = diary;
		observer({
			family: this.ir.name,
			consumer: this.#consumer,
			operations: this.ir.length,
			questions,
			ended,
			...(rebuilt === undefined ? {} : { rebuilt }),
		});
		for (const question of Object.keys(questions) as Array<Question>)
			if (questions[question].computations > 0) lost.set(question, ended);
		lastEnded = { ir: this.ir, diary };
	}
}

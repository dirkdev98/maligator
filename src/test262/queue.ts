import type { Test262Attempt } from "./inventory.ts";
import type { Test262Observation } from "./verdict.ts";

/** What a participant reports for one case. */
export type Test262CaseOutcome<M> =
	| {
			readonly kind: "observed";
			readonly observation: Test262Observation;
			readonly measurements?: M;
			/** The participant's compiler state is suspect after this case; replace it. */
			readonly recycle?: boolean;
	  }
	| {
			readonly kind: "infrastructure";
			readonly cause: Test262Attempt["cause"];
			readonly detail: string;
	  };

/**
 * One case worker. `run` calls `compiled` once its build has finished, which ends
 * the compile deadline; a participant that dies mid-case resolves with a
 * `worker-lost` infrastructure outcome instead of rejecting.
 */
export interface Test262Participant<T, M> {
	run(item: T, compiled: () => void): Promise<Test262CaseOutcome<M>>;
	terminate(): Promise<void>;
}

export interface Test262QueueResult<T, M> {
	readonly item: T;
	readonly observation: Test262Observation;
	readonly measurements?: M;
	readonly attempts?: ReadonlyArray<Test262Attempt>;
}

export interface Test262QueueOptions<T, M> {
	readonly items: ReadonlyArray<T>;
	readonly participants: number;
	readonly compileDeadlineMs: number;
	readonly start: () => Test262Participant<T, M>;
	/** Execution order only; results are keyed by item, never by completion. */
	readonly shuffleSeed?: number;
	/** Fail-fast development mode: after a result this accepts, start nothing new. */
	readonly stopAfter?: (result: Test262QueueResult<T, M>) => boolean;
	readonly onResult?: (result: Test262QueueResult<T, M>) => void;
}

const COMPILE_TIMEOUT: Test262Observation = {
	verdict: "TIMEOUT",
	layer: "timeout",
	actual: { phase: "compile" },
	reason: "compile deadline exceeded",
};

/** A seeded permutation, so a shuffled order is reproducible from the report. */
export function shuffleTest262Order<T>(items: ReadonlyArray<T>, seed: number): Array<T> {
	let state = seed >>> 0;
	const random = () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let mixed = Math.imul(state ^ (state >>> 15), state | 1);
		mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
		return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
	};
	const shuffled = [...items];
	for (let index = shuffled.length - 1; index > 0; index--) {
		const other = Math.floor(random() * (index + 1));
		[shuffled[index], shuffled[other]] = [shuffled[other]!, shuffled[index]!];
	}
	return shuffled;
}

type Attempt<M> =
	| {
			readonly kind: "done";
			readonly outcome: Test262CaseOutcome<M> & { kind: "observed" };
	  }
	| {
			readonly kind: "fault";
			readonly attempt: Test262Attempt;
	  };

/**
 * Runs every case to a verdict. A case's own failure, including a compiler exception,
 * a crash or a deadline, is its verdict and the queue goes on. Only an infrastructure
 * fault (a failed spawn, a lost worker or a kill the runner did not send) earns one
 * rerun, alone in a fresh participant after the queue drains; a second fault leaves
 * the case UNKNOWN with both attempts recorded. Cases a fail-fast stop never started
 * are returned in `notRun`.
 */
export async function runTest262Queue<T, M>(
	options: Test262QueueOptions<T, M>,
): Promise<{ results: Array<Test262QueueResult<T, M>>; notRun: Array<T> }> {
	const order =
		options.shuffleSeed === undefined
			? [...options.items]
			: shuffleTest262Order(options.items, options.shuffleSeed);
	const results: Array<Test262QueueResult<T, M>> = [];
	const faulted: Array<{ item: T; attempt: Test262Attempt }> = [];
	let next = 0;
	let stopped = false;

	const record = (result: Test262QueueResult<T, M>) => {
		results.push(result);
		options.onResult?.(result);
		if (options.stopAfter?.(result)) stopped = true;
	};

	/** One attempt in `participant`; returns the participant to keep using, if any. */
	async function attempt(
		participant: Test262Participant<T, M>,
		item: T,
	): Promise<{ result: Attempt<M>; reusable: boolean }> {
		let timer: NodeJS.Timeout | undefined;
		let expired = false;
		const deadline = new Promise<"expired">((resolve) => {
			timer = setTimeout(() => {
				expired = true;
				resolve("expired");
			}, options.compileDeadlineMs);
		});
		const compiled = () => clearTimeout(timer);
		try {
			const outcome = await Promise.race([participant.run(item, compiled), deadline]);
			if (outcome === "expired" || expired) {
				await participant.terminate();
				return {
					result: {
						kind: "done",
						outcome: { kind: "observed", observation: COMPILE_TIMEOUT },
					},
					reusable: false,
				};
			}
			if (outcome.kind === "infrastructure") {
				await participant.terminate();
				return {
					result: {
						kind: "fault",
						attempt: { cause: outcome.cause, detail: outcome.detail },
					},
					reusable: false,
				};
			}
			if (outcome.recycle) await participant.terminate();
			return { result: { kind: "done", outcome }, reusable: !outcome.recycle };
		} finally {
			clearTimeout(timer);
		}
	}

	async function lane() {
		let participant: Test262Participant<T, M> | undefined;
		try {
			while (!stopped && next < order.length) {
				const item = order[next++]!;
				participant ??= options.start();
				const { result, reusable } = await attempt(participant, item);
				if (!reusable) participant = undefined;
				if (result.kind === "fault") faulted.push({ item, attempt: result.attempt });
				else
					record({
						item,
						observation: result.outcome.observation,
						...(result.outcome.measurements === undefined
							? {}
							: { measurements: result.outcome.measurements }),
					});
			}
		} finally {
			await participant?.terminate();
		}
	}

	await Promise.all(
		Array.from(
			{ length: Math.max(1, Math.min(options.participants, order.length)) },
			lane,
		),
	);
	for (const { item, attempt: first } of faulted) {
		const participant = options.start();
		let second: Attempt<M>;
		try {
			({ result: second } = await attempt(participant, item));
		} finally {
			await participant.terminate();
		}
		if (second.kind === "fault")
			record({
				item,
				observation: {
					verdict: "UNKNOWN",
					layer: "unknown",
					reason: `interrupted twice: ${first.cause}, then ${second.attempt.cause}`,
				},
				attempts: [first, second.attempt],
			});
		else
			record({
				item,
				observation: second.outcome.observation,
				...(second.outcome.measurements === undefined
					? {}
					: { measurements: second.outcome.measurements }),
				attempts: [first],
			});
	}
	return { results, notRun: order.slice(next) };
}

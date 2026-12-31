import type {
	CloseMessage,
	InitMessage,
	FamilyAssignment,
	FamilyOffer,
	FamilyReply,
	ReadyMessage,
	ReleaseMessage,
	ReplyEnvelope,
	RequestEnvelope,
	SavedMessage,
	SaveMessage,
	WorkerTotals,
} from "./protocol.ts";

/**
 * The transport between the scheduler and its helper threads, bound per host at
 * bootstrap through the package's `#driver/helper-host` and `#driver/helper-port`
 * imports: the `maligator` condition selects `maligator:workers`, every other host
 * `node:worker_threads`. Neither binding imports the other host's modules, so each
 * host starts without the other's implementation. Scheduling, the protocol and
 * `JobHandler` are shared; only thread lifecycle, message admission and memory
 * enforcement differ.
 */

/** What the coordinator posts to a helper. */
export type HelperInbound =
	| InitMessage
	| RequestEnvelope
	| FamilyAssignment
	| FamilyReply
	| ReleaseMessage
	| SaveMessage
	| CloseMessage;

/** What a helper posts to the coordinator. */
export type HelperOutbound =
	| ReadyMessage
	| FamilyOffer
	| FamilyReply
	| ReplyEnvelope
	| SavedMessage
	| WorkerTotals;

/**
 * Where a helper thread reports. `failed` may come before `exited`; `exited` comes
 * once, after the host joined the thread, for a thread that failed to start too.
 */
export interface HelperEvents {
	message(message: HelperOutbound): void;
	failed(cause: string): void;
	exited(code: number): void;
}

export interface HelperThread {
	/** The host's identity of the thread: Node's `threadId`, the native `Worker.id`. */
	readonly id: number;
	/**
	 * Admits a message to the helper's queue. Throws when the host refuses it, such as
	 * a value it cannot clone or, on the native host, a message over the queue limits or
	 * one for a thread that has exited; nothing is delivered then.
	 */
	post(message: HelperInbound, transfer?: ReadonlyArray<ArrayBuffer>): void;
	/** Ends the thread and resolves once the host joined it; also after it exited. */
	terminate(): Promise<void>;
	/** Lets the process end while the thread still waits for messages. */
	leave(): void;
}

/** How helper memory is bounded on a host, recorded in the build trace. */
interface HelperMemory {
	readonly host: "node" | "native";
	/** Limits the host enforces, by name. */
	readonly enforced: Readonly<Record<string, number>>;
	/** Limits the build asks for that this host does not enforce, and why. */
	readonly unenforced: ReadonlyArray<string>;
}

export interface HelperHost {
	readonly name: "node" | "native";
	/**
	 * Whether a helper that reaches `heapLimitMb` stops with an error and is lost
	 * like any other, instead of growing until the system ends the whole process.
	 */
	readonly heapLimit: boolean;
	/**
	 * Measured real time from starting a helper to its first job. On-demand spawning
	 * starts a helper only for queued work that outweighs it.
	 */
	readonly startupUs: number;
	/**
	 * Measured CPU a new helper spends warming up its own copy of the compiler, during
	 * which its jobs run several times slower than the coordinator's; zero where
	 * helpers run compiled code from their first job. On-demand spawning waits for a
	 * queue that outlasts it, and where it is not zero the coordinator keeps work an
	 * idle helper could start, since its warm isolate finishes sooner.
	 */
	readonly warmupUs: number;
	/**
	 * Estimated lowering work in a batch of families that a job lends to an idle helper, enough to
	 * cover the messages. A host where no batch does lends none, which `Infinity` says.
	 */
	readonly familyBatchUs: number;
	/**
	 * Helpers `--workers auto` starts at most. Each Node helper warms up its own copy
	 * of the compiler, which costs more CPU than a fifth participant saves; a native
	 * helper runs compiled code from its first job.
	 */
	readonly automaticHelpers: number;
	start(heapLimitMb: number, events: HelperEvents): HelperThread;
	memory(heapLimitMb: number): HelperMemory;
	/**
	 * Encodes and decodes a message with the host's transport codec, for exact
	 * message sizes in the trace; absent where the codec is not reachable from
	 * JavaScript.
	 */
	readonly measure?: (message: unknown) => {
		readonly bytes: number;
		readonly ms: number;
	};
}

/** The helper's end of its channel to the coordinator. */
export interface ParentPort {
	listen(receive: (message: HelperInbound) => void, failed: () => void): void;
	/** Throws when the host refuses the message, as `HelperThread.post` does. */
	post(message: HelperOutbound, transfer?: ReadonlyArray<ArrayBuffer>): void;
}

/**
 * A helper whose thread the host refused to create. It reports the refusal and its
 * exit like a thread that failed during startup, so the scheduler loses it the same
 * way and needs no separate path.
 */
export function refusedHelper(error: unknown, events: HelperEvents): HelperThread {
	queueMicrotask(() => {
		events.failed(`failed to start: ${describeError(error)}`);
		events.exited(1);
	});
	return {
		id: 0,
		post() {
			throw new Error("the helper thread was never started");
		},
		terminate: () => Promise.resolve(),
		leave() {},
	};
}

export function describeError(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

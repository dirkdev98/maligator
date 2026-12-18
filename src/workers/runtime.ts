import {
	Worker,
	MessageChannel,
	MessagePort,
	receiveMessageOnPort,
	capabilities,
	createWorkerUrl,
	parentPort,
	workerData,
	poolEntry,
} from "maligator:internal/workers";
import type { Worker as NativeWorker } from "maligator:internal/workers";
import type {
	MapOptions,
	PoolOptions,
	RunOptions,
	WorkerPool,
	WorkerUrl,
} from "maligator:workers";

export interface TaskRequest {
	readonly id: number;
	readonly name: string;
	readonly args: ReadonlyArray<unknown>;
}

/** Startup data of each pool worker. */
export interface PoolWorkerData {
	readonly entry: WorkerUrl;
	// Holds the sequence number of the worker's last cancelled task.
	readonly control: Int32Array<SharedArrayBuffer>;
}

// Numbers the tasks one worker receives; pool-worker.ts counts identically. Zero is
// the initial control value and never a task's sequence, so a stale cancellation can
// only match again after 2^32 further tasks on that worker.
function nextTaskSequence(sequence: number): number {
	const next = (sequence + 1) | 0;
	return next === 0 ? 1 : next;
}

export interface TaskResponse {
	readonly id: number;
	readonly ok: boolean;
	readonly value: unknown;
}

interface WorkerSlot {
	readonly handle: NativeWorker<TaskRequest, TaskResponse>;
	readonly control: Int32Array<SharedArrayBuffer>;
	sequence: number;
	job: Job | undefined;
}

interface Job {
	readonly id: number;
	// The task's number on its worker, once started.
	sequence: number;
	readonly resolve: (value: unknown) => void;
	readonly reject: (reason: unknown) => void;
	readonly signal: AbortSignal | undefined;
	settled: boolean;
	admitted: boolean;
	worker: WorkerSlot | undefined;
	abort: (() => void) | undefined;
	ticket: number | undefined;
}

export {
	Worker,
	MessageChannel,
	MessagePort,
	receiveMessageOnPort,
	capabilities,
	createWorkerUrl,
	parentPort,
	workerData,
};

export { transfer } from "./transfer.ts";

const signalAborted = (
	Object.getOwnPropertyDescriptor(AbortSignal.prototype, "aborted") as {
		get: (this: AbortSignal) => boolean;
	}
).get;
const signalReason = (
	Object.getOwnPropertyDescriptor(AbortSignal.prototype, "reason") as {
		get: (this: AbortSignal) => unknown;
	}
).get;
// oxlint-disable-next-line typescript/unbound-method -- Called with each submitted signal, bypassing overridable instance methods.
const addAbortListener = EventTarget.prototype.addEventListener;
// oxlint-disable-next-line typescript/unbound-method -- Called with each submitted signal, bypassing overridable instance methods.
const removeAbortListener = EventTarget.prototype.removeEventListener;
const workerPrototype = (Worker as typeof Worker & { prototype: NativeWorker }).prototype;
// oxlint-disable-next-line typescript/unbound-method -- Called with each private worker handle, bypassing overridable instance methods.
const refWorker = workerPrototype.ref;
// oxlint-disable-next-line typescript/unbound-method -- Called with each private worker handle, bypassing overridable instance methods.
const unrefWorker = workerPrototype.unref;

function positiveInteger(
	value: number | undefined,
	fallback: number,
	name: string,
	allowZero = false,
): number {
	const result = value === undefined ? fallback : value;
	if (!Number.isSafeInteger(result) || result < (allowZero ? 0 : 1)) {
		throw new RangeError(
			`${name} must be ${allowZero ? "a nonnegative" : "a positive"} safe integer`,
		);
	}
	return result;
}

function namedError(name: string, message: string): Error {
	const error = new Error(message);
	error.name = name;
	return error;
}

function abortReason(signal: AbortSignal): unknown {
	const reason = signalReason.call(signal);
	return reason === undefined
		? namedError("AbortError", "Worker task was cancelled")
		: reason;
}

export function createPool<Module>(
	entry: WorkerUrl<Module>,
	options: PoolOptions = {},
): WorkerPool<Module> {
	const available = capabilities();
	if (!available.threads)
		throw namedError("NotSupportedError", "Workers require a threaded host");
	const size = positiveInteger(options.size, available.parallelism ?? 1, "size");
	const maxQueuedTasks = positiveInteger(
		options.maxQueuedTasks,
		size * 4,
		"maxQueuedTasks",
		true,
	);
	const maxQueuedBytes = positiveInteger(
		options.maxQueuedBytes,
		64 * 1024 * 1024,
		"maxQueuedBytes",
	);
	const maxMessageBytes = positiveInteger(
		options.maxMessageBytes,
		maxQueuedBytes,
		"maxMessageBytes",
	);
	const queue = new MessageChannel<TaskRequest>({
		maxQueuedMessages: maxQueuedTasks + size,
		maxQueuedBytes,
		maxMessageBytes,
	});
	queue.port1.unref();
	queue.port2.unref();
	const jobs = new Map<number, Job>();
	const workers: Array<WorkerSlot> = [];
	// Ready workers without a job; the most recently freed one runs next.
	const idle: Array<WorkerSlot> = [];
	// Jobs posted to the queue mailbox, in its order; cancelled ones are skipped.
	const pending: Array<Job | undefined> = [];
	let pendingHead = 0;
	let state: "open" | "closing" | "terminating" | "closed" = "open";
	let ready = false;
	let nextId = 1;
	let queued = 0;
	let admitting = 0;
	let active = 0;
	let completed = 0;
	let failed = 0;
	let cancelled = 0;
	let referenced = true;
	let workerHandlesReferenced: boolean | undefined;
	let shutdown: Promise<void> | undefined;
	let shutdownResolve: (() => void) | undefined;
	let shutdownReject: ((reason: unknown) => void) | undefined;
	let shuttingDown = false;
	let retiring = false;

	function updateReferences() {
		// Exiting workers keep the owner alive, or its loop could end before close() settles.
		const desired = referenced && (!ready || jobs.size > 0 || retiring);
		if (workerHandlesReferenced === desired) return;
		for (const worker of workers) {
			if (desired) refWorker.call(worker.handle);
			else unrefWorker.call(worker.handle);
		}
		workerHandlesReferenced = desired;
	}

	function detachAbort(job: Job): void {
		if (job.signal !== undefined)
			removeAbortListener.call(job.signal, "abort", job.abort!);
	}

	function settle(job: Job, ok: boolean, value: unknown): void {
		if (job.settled) return;
		job.settled = true;
		detachAbort(job);
		if (ok) job.resolve(value);
		else job.reject(value);
	}

	function shutdownPromise(): Promise<void> {
		if (shutdown === undefined) {
			shutdown = new Promise<void>((resolve, reject) => {
				shutdownResolve = resolve;
				shutdownReject = reject;
			});
			void shutdown.catch(() => {});
		}
		return shutdown;
	}

	function finishShutdown() {
		if (
			shuttingDown ||
			(state !== "closing" && state !== "terminating") ||
			jobs.size !== 0
		)
			return;
		shuttingDown = true;
		queue.port1.close();
		queue.port2.close();
		// A terminated worker skips its `exit` listeners, which own cleanup such as removing
		// the scratch and cache pins it registered. A drained pool has only idle workers,
		// so closing their ports lets each exit the way `process.exit()` does instead.
		const graceful = state === "closing" && ready;
		if (graceful) {
			retiring = true;
			updateReferences();
		}
		void Promise.all(
			workers.map((worker) => {
				if (!graceful) return worker.handle.terminate();
				worker.handle.port.close();
				return worker.handle.closed;
			}),
		).then(
			() => {
				state = "closed";
				shutdownResolve!();
			},
			(error: unknown) => {
				state = "closed";
				shutdownReject!(error);
			},
		);
	}

	function failPool(error: unknown): void {
		if (state === "closed" || state === "terminating") return;
		state = "terminating";
		void shutdownPromise();
		// A failed worker may have changed persistent module state; accepted tasks are never replayed.
		for (const job of jobs.values()) {
			cancelRunning(job);
			if (!job.settled) {
				failed++;
				settle(job, false, error);
			}
		}
		jobs.clear();
		queued = 0;
		active = 0;
		updateReferences();
		finishShutdown();
	}

	function nextPending(): Job | undefined {
		while (pendingHead < pending.length) {
			const job = pending[pendingHead]!;
			pending[pendingHead++] = undefined;
			if (pendingHead >= 1024 && pendingHead * 2 >= pending.length) {
				pending.splice(0, pendingHead);
				pendingHead = 0;
			}
			if (!job.settled) return job;
		}
		pending.length = 0;
		pendingHead = 0;
		return undefined;
	}

	function start(worker: WorkerSlot, job: Job): void {
		active++;
		worker.sequence = nextTaskSequence(worker.sequence);
		job.sequence = worker.sequence;
		worker.job = job;
		job.worker = worker;
	}

	function cancelRunning(job: Job): void {
		const worker = job.worker;
		if (worker === undefined) return;
		Atomics.store(worker.control, 0, job.sequence);
		Atomics.notify(worker.control, 0);
	}

	// Queued snapshots move to workers natively, so each task is serialized once.
	function dispatch() {
		if (!ready || state === "terminating" || state === "closed") return;
		while (queued > 0 && idle.length > 0) {
			const job = nextPending();
			if (job === undefined) break;
			queued--;
			const worker = idle.pop()!;
			let ticket: number | undefined;
			try {
				ticket = queue.port2._forward(worker.handle.port);
			} catch (error) {
				idle.push(worker);
				jobs.delete(job.id);
				failed++;
				settle(job, false, error);
				continue;
			}
			if (ticket !== job.ticket) {
				failPool(namedError("InvalidStateError", "Worker pool queue lost its order"));
				return;
			}
			start(worker, job);
		}
		updateReferences();
		finishShutdown();
	}

	function onResponse(worker: WorkerSlot, response: TaskResponse): void {
		const job = worker.job;
		if (job === undefined || response.id !== job.id) return;
		worker.job = undefined;
		active--;
		jobs.delete(job.id);
		idle.push(worker);
		dispatch();
		if (!job.settled) {
			if (response.ok) completed++;
			else failed++;
			settle(job, response.ok, response.value);
		}
	}

	try {
		for (let index = 0; index < size; index++) {
			const control = new Int32Array(new SharedArrayBuffer(4));
			const data: PoolWorkerData = { entry, control };
			const handle = new Worker<TaskRequest, TaskResponse>(poolEntry, {
				name: options.name === undefined ? undefined : `${options.name}-${index + 1}`,
				data,
				maxQueuedMessages: 2,
				maxQueuedBytes,
				maxMessageBytes,
			});
			const worker: WorkerSlot = { handle, control, sequence: 0, job: undefined };
			workers.push(worker);
			workerHandlesReferenced = undefined;
			handle.port.on("message", (response) => onResponse(worker, response));
			handle.addEventListener("error", (event) =>
				failPool(
					event.error ?? namedError("WorkerError", event.message ?? "Worker failed"),
				),
			);
			void handle.closed.then((exit) => {
				if (!shuttingDown && state !== "closed")
					failPool(
						exit.error ??
							namedError("WorkerError", `Worker exited with code ${exit.code}`),
					);
			}, failPool);
		}
	} catch (error) {
		queue.port1.close();
		queue.port2.close();
		for (const worker of workers) void worker.handle.terminate();
		throw error;
	}

	const readyPromise = Promise.all(workers.map((worker) => worker.handle.ready)).then(
		() => {
			ready = true;
			for (let index = workers.length - 1; index >= 0; index--)
				idle.push(workers[index]!);
			dispatch();
		},
		(error: unknown) => {
			failPool(error);
			throw error;
		},
	);
	void readyPromise.catch(() => {});

	function run(
		name: string,
		args: ReadonlyArray<unknown> = [],
		runOptions: RunOptions = {},
	): Promise<unknown> {
		if (state !== "open") throw namedError("InvalidStateError", "Worker pool is closed");
		if (typeof name !== "string" || !Array.isArray(args))
			throw new TypeError("run requires an export name and an argument array");
		if (jobs.size + admitting >= maxQueuedTasks + (ready ? size : 0)) {
			throw namedError("QueueFullError", "Worker pool queue is full");
		}
		// Clone getters can submit recursively before the outer snapshot commits.
		admitting++;
		try {
			return submit(name, args, runOptions);
		} finally {
			admitting--;
		}
	}

	function submit(
		name: string,
		args: ReadonlyArray<unknown>,
		runOptions: RunOptions,
	): Promise<unknown> {
		const signal = runOptions.signal;
		if (signal !== undefined && signalAborted.call(signal)) throw abortReason(signal);
		if (nextId > Number.MAX_SAFE_INTEGER)
			throw new RangeError("Worker task identifiers are exhausted");
		const id = nextId++;
		let resolve: ((value: unknown) => void) | undefined;
		let reject: ((reason: unknown) => void) | undefined;
		const result = new Promise<unknown>((resolveResult, rejectResult) => {
			resolve = resolveResult;
			reject = rejectResult;
		});
		const job: Job = {
			id,
			sequence: 0,
			resolve: resolve!,
			reject: reject!,
			signal,
			settled: false,
			admitted: false,
			worker: undefined,
			abort: undefined,
			ticket: undefined,
		};
		job.abort = () => {
			if (job.settled || !job.admitted) return;
			cancelRunning(job);
			cancelled++;
			settle(job, false, abortReason(signal!));
			if (job.worker === undefined) {
				queue.port1._discard(job.ticket!);
				jobs.delete(id);
				queued--;
			}
			dispatch();
		};
		// This local mailbox owns the admitted snapshot even while every executor is busy.
		if (signal !== undefined)
			addAbortListener.call(signal, "abort", job.abort, { once: true });
		let direct: WorkerSlot | undefined;
		try {
			const transferList = Object.freeze(Array.from(runOptions.transfer ?? []));
			if (state !== "open")
				throw namedError("InvalidStateError", "Worker pool is closed");
			if (signal !== undefined && signalAborted.call(signal)) throw abortReason(signal);
			const request: TaskRequest = { id, name, args };
			// With nothing queued an idle worker takes the task directly. Clone getters
			// may re-enter run, so the worker is claimed before serialization starts.
			direct = ready && queued === 0 ? idle.pop() : undefined;
			if (direct !== undefined) {
				const ticket = direct.handle.port.postMessage(request, transferList);
				// A clone getter may have shut the pool down, sending its workers away.
				if (ticket === undefined || shuttingDown)
					throw namedError("InvalidStateError", "Worker pool is closed");
			} else {
				job.ticket = queue.port1.postMessage(request, transferList);
				if (job.ticket === undefined)
					throw namedError("InvalidStateError", "Worker pool is closed");
			}
		} catch (error) {
			if (direct !== undefined) idle.push(direct);
			detachAbort(job);
			throw error;
		}
		jobs.set(id, job);
		job.admitted = true;
		if (direct !== undefined) {
			start(direct, job);
		} else {
			queued++;
			pending.push(job);
		}
		if (signal !== undefined && signalAborted.call(signal)) job.abort();
		dispatch();
		return result;
	}

	async function* map(
		name: string,
		inputs: Iterable<ReadonlyArray<unknown>> | AsyncIterable<ReadonlyArray<unknown>>,
		mapOptions: MapOptions<ReadonlyArray<unknown>> = {},
	): AsyncGenerator<unknown, void, unknown> {
		const window = positiveInteger(mapOptions.window, size, "window");
		const controller = new AbortController();
		const signal = mapOptions.signal;
		const abort = () => controller.abort(signalReason.call(signal!));
		if (signal !== undefined) {
			if (signalAborted.call(signal)) abort();
			else addAbortListener.call(signal, "abort", abort, { once: true });
		}
		const source = inputs as Partial<AsyncIterable<ReadonlyArray<unknown>>> &
			Iterable<ReadonlyArray<unknown>>;
		const iterator = (source[Symbol.asyncIterator]?.() ?? source[Symbol.iterator]()) as
			| Iterator<ReadonlyArray<unknown>, unknown>
			| AsyncIterator<ReadonlyArray<unknown>, unknown>;
		const pending: Array<Promise<{ ok: boolean; value: unknown }>> = [];
		let exhausted = false;
		let inputIndex = 0;
		try {
			while (!exhausted || pending.length > 0) {
				while (!exhausted && pending.length < window) {
					const item = await iterator.next();
					exhausted = item.done === true;
					if (exhausted) break;
					const result = run(name, item.value as ReadonlyArray<unknown>, {
						signal: controller.signal,
						transfer:
							mapOptions.transfer?.(item.value as ReadonlyArray<unknown>, inputIndex++) ??
							[],
					});
					// Observe every rejection immediately while preserving ordered yields.
					pending.push(
						result.then(
							(value) => ({ ok: true, value }),
							(value: unknown) => ({ ok: false, value }),
						),
					);
				}
				if (pending.length > 0) {
					const result = await pending.shift()!;
					if (!result.ok) throw result.value;
					yield result.value;
				}
			}
		} finally {
			controller.abort();
			if (signal !== undefined) removeAbortListener.call(signal, "abort", abort);
			if (!exhausted && iterator.return !== undefined) await iterator.return();
		}
	}

	return Object.freeze({
		ready: readyPromise,
		// The declared module type supplies the argument/result relationship erased by transport.
		run: run as WorkerPool<Module>["run"],
		map: map as WorkerPool<Module>["map"],
		close() {
			const result = shutdownPromise();
			if (state === "open") state = "closing";
			finishShutdown();
			return result;
		},
		terminate() {
			const result = shutdownPromise();
			if (state !== "closed" && state !== "terminating") {
				state = "terminating";
				for (const job of jobs.values()) {
					cancelRunning(job);
					if (!job.settled) {
						cancelled++;
						settle(job, false, namedError("AbortError", "Worker pool was terminated"));
					}
				}
				jobs.clear();
				queued = 0;
				active = 0;
				updateReferences();
				finishShutdown();
			}
			return result;
		},
		stats() {
			return { size, active, queued, completed, failed, cancelled };
		},
		ref() {
			referenced = true;
			updateReferences();
			return this;
		},
		unref() {
			referenced = false;
			updateReferences();
			return this;
		},
		hasRef() {
			return referenced;
		},
	});
}

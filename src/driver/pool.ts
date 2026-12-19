import { Worker } from "node:worker_threads";
import type { JobHandler } from "./job.ts";
import type { JobReply, JobRequest } from "./protocol.ts";
import type { Trace, WorkerLaunch } from "./trace.ts";

/**
 * Runs module jobs on owners. A module is assigned to one owner on its first job
 * and every later job for it goes back there, because the owner keeps its lowered
 * families resident until they are emitted.
 */
export interface Executor {
	/** Chooses the owner of a new module. */
	assign(): number;
	submit(owner: number, request: JobRequest): Promise<JobReply>;
	close(): Promise<void>;
}

/**
 * The single-threaded control: the same jobs on the coordinator thread. The compiler
 * loads on the first job, so a build that compiles nothing never pays for it.
 */
export class InProcessExecutor implements Executor {
	readonly #storeRoot: string;
	#handler: JobHandler | undefined;

	constructor(storeRoot: string) {
		this.#storeRoot = storeRoot;
	}

	assign(): number {
		return 0;
	}

	async submit(_owner: number, request: JobRequest): Promise<JobReply> {
		if (!this.#handler) {
			const { JobHandler } = await import("./job.ts");
			this.#handler = new JobHandler(this.#storeRoot, 0);
		}
		return this.#handler.handle(request);
	}

	async close(): Promise<void> {}
}

interface Slot {
	readonly worker: Worker;
	assigned: number;
	readonly waiting: Map<
		number,
		{ resolve: (reply: JobReply) => void; reject: (error: Error) => void }
	>;
}

/**
 * A bounded pool of `worker_threads`, started on demand. A new module goes to the
 * owner with the fewest modules, and an idle slot starts a worker before an owner
 * takes a second module, so independent leaves land on different threads.
 */
export class ThreadPool implements Executor {
	readonly #size: number;
	readonly #storeRoot: string;
	readonly #trace: Trace;
	readonly #slots: Array<Slot> = [];

	constructor(size: number, storeRoot: string, trace: Trace) {
		if (!Number.isInteger(size) || size < 1)
			throw new Error(`invalid worker count ${size}`);
		this.#size = size;
		this.#storeRoot = storeRoot;
		this.#trace = trace;
	}

	/** Starts workers ahead of the first job, so their startup overlaps the coordinator's own work. */
	prestart(count: number): void {
		while (this.#slots.length < Math.min(count, this.#size)) this.#spawn();
	}

	assign(): number {
		const idle = this.#slots.findIndex((slot) => slot.assigned === 0);
		let owner = idle;
		if (owner === -1 && this.#slots.length < this.#size) owner = this.#spawn();
		if (owner === -1) {
			owner = this.#slots.reduce(
				(best, slot, index) =>
					slot.assigned < this.#slots[best]!.assigned ? index : best,
				0,
			);
		}
		this.#slots[owner]!.assigned++;
		return owner;
	}

	submit(owner: number, request: JobRequest): Promise<JobReply> {
		const slot = this.#slots[owner];
		if (!slot) throw new Error(`no worker ${owner}`);
		return new Promise((resolve, reject) => {
			slot.waiting.set(request.job, { resolve, reject });
			slot.worker.postMessage(request);
		});
	}

	async close(): Promise<void> {
		await Promise.all(this.#slots.map((slot) => slot.worker.terminate()));
	}

	#spawn(): number {
		const index = this.#slots.length;
		const startMs = this.#trace.now();
		const worker = new Worker(new URL("./worker.ts", import.meta.url), {
			workerData: { storeRoot: this.#storeRoot },
		});
		const record: WorkerLaunch = {
			index,
			threadId: worker.threadId,
			startMs,
			readyMs: undefined,
		};
		this.#trace.workers.push(record);
		this.#trace.count("workerLaunches");
		const slot: Slot = { worker, assigned: 0, waiting: new Map() };
		const failAll = (error: Error) => {
			for (const { reject } of slot.waiting.values()) reject(error);
			slot.waiting.clear();
		};
		worker.on("message", (message: JobReply | { ready: true }) => {
			if ("ready" in message) {
				record.readyMs = this.#trace.now();
				return;
			}
			const waiter = slot.waiting.get(message.job);
			slot.waiting.delete(message.job);
			waiter?.resolve(message);
		});
		worker.on("error", failAll);
		worker.on("exit", (code) => {
			if (slot.waiting.size > 0)
				failAll(new Error(`worker ${index} exited with ${code}`));
		});
		this.#slots.push(slot);
		return index;
	}
}

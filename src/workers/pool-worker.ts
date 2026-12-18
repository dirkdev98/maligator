import { parentPort, workerData, failCurrent } from "maligator:internal/workers";
import type { MessagePort } from "maligator:internal/workers";
import type { TaskContext } from "maligator:workers";
import type { PoolWorkerData, TaskRequest, TaskResponse } from "./runtime.ts";
import { unwrapTransfer } from "./transfer.ts";

// Only createPool launches this bootstrap and supplies its private request protocol.
const data = workerData as PoolWorkerData;
const control = data.control;
const port = parentPort as MessagePort<TaskResponse, TaskRequest>;
// oxlint-disable-next-line import/no-dynamic-require -- Node runs this worker; the pool names the task module.
const taskModule = (await import(data.entry.href)) as Record<string, unknown>;
let active = false;
let sequence = 0;
let controller: AbortController | undefined;

// Counts like runtime.ts, which stores a task's sequence in `control` to cancel it.
function nextTaskSequence(value: number): number {
	const next = (value + 1) | 0;
	return next === 0 ? 1 : next;
}

function abortIfCancelled(): void {
	if (active && Atomics.load(control, 0) === sequence) controller!.abort();
}

// One waiter for the worker's lifetime delivers cancellation to awaiting tasks;
// running code polls `control` through throwIfCancelled.
function watchCancellation(): void {
	for (;;) {
		const wait = Atomics.waitAsync(control, 0, Atomics.load(control, 0));
		if (wait.async) {
			void wait.value.then(() => {
				abortIfCancelled();
				watchCancellation();
			});
			return;
		}
		abortIfCancelled();
	}
}
watchCancellation();

// The pool closes this port once it has drained, so exit like a process would: unlike
// termination, that runs the task module's `exit` listeners.
port.addEventListener("close", () => process.exit(), { once: true });

port.on("message", async (request) => {
	if (active) throw new Error("Task executor received overlapping work");
	active = true;
	sequence = nextTaskSequence(sequence);
	const taskSequence = sequence;
	const taskController = new AbortController();
	controller = taskController;
	function throwIfCancelled() {
		if (Atomics.load(control, 0) !== taskSequence) return;
		if (!taskController.signal.aborted) taskController.abort();
		const error = new Error("Worker task was cancelled");
		error.name = "AbortError";
		throw error;
	}
	try {
		throwIfCancelled();
		const task = taskModule[request.name];
		if (typeof task !== "function")
			throw new TypeError(`Worker export ${request.name} is not callable`);
		const result = unwrapTransfer(
			await (task as (context: TaskContext, ...args: Array<unknown>) => unknown)(
				{ signal: taskController.signal, throwIfCancelled },
				...request.args,
			),
		);
		throwIfCancelled();
		port.postMessage({ id: request.id, ok: true, value: result.value }, result.transfer);
	} catch (error) {
		try {
			port.postMessage({ id: request.id, ok: false, value: error });
		} catch {
			try {
				port.postMessage({
					id: request.id,
					ok: false,
					value: new Error("Worker task failed with an uncloneable value"),
				});
			} catch {
				failCurrent();
			}
		}
	} finally {
		active = false;
		controller = undefined;
	}
});

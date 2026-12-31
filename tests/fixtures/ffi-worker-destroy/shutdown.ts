import process from "node:process";
import * as c from "maligator:ffi/worker";

c.worker_expect_clean_shutdown();
const mode = process.argv[2];
if (mode === "mandatory") {
	c.worker_hold();
	try {
		for (let value = 0; value < 64; value++)
			void c.worker_close_async(c.worker_open(value)!);
		void c.worker_close_async(c.worker_native_open(91)!);
		c.worker_wait_started();
	} finally {
		c.worker_unblock_later();
	}
} else if (mode === "queued") {
	c.worker_hold();
	// Collecting the handle would close it on this thread, which then waits for the held worker.
	let rejected: { resource: ReturnType<typeof c.worker_open>; value: number } | undefined;
	try {
		for (let value = 0; value < 4096 && rejected === undefined; value++) {
			const resource = c.worker_open(value)!;
			c.worker_watch(resource, () => {});
			void c.worker_close_async(resource).catch((error: unknown) => {
				if (!(error instanceof Error) || !error.message.includes("scheduled"))
					throw error;
				rejected = { resource, value };
			});
			await Promise.resolve();
		}
	} finally {
		c.worker_unblock_later();
	}
	if (rejected === undefined)
		throw new Error("worker queue did not reject within the test budget");
	if (c.worker_value(rejected.resource!) !== rejected.value)
		throw new Error("rejected close lost its handle");
} else {
	if (mode === "running") c.worker_hold();
	const resource = c.worker_open(19)!;
	if (mode === "running") c.worker_watch_direct(resource, () => {});
	else c.worker_watch(resource, () => {});
	void c.worker_close_async(resource);
	if (mode === "running") {
		c.worker_wait_started();
		c.worker_unblock_later();
	} else {
		c.worker_wait_finished();
	}
}
throw new Error("worker shutdown requested");

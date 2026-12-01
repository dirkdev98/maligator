import * as c from "maligator:ffi/results";

let firstDone!: () => void;
const first = new Promise<void>((resolve) => {
	firstDone = resolve;
});
void c.result_cancel_async((index) => {
	if (index !== 0) return "unexpected second callback";
	firstDone();
	return "kept";
});
await first;
// Stay in this microtask while the worker starts its second callback.
c.result_cancel_wait_started();
throw new Error("pointer shutdown requested");

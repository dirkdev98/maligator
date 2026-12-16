import { createHook, executionAsyncResource } from "node:async_hooks";

if (process.env.MAL_TEST_PROMISE_ALL === "promise-init") {
	const promise = Promise.resolve(2);
	let initCount = 0;
	const hook = createHook({
		init(_id, type) {
			if (type === "PROMISE") initCount++;
		},
	});
	hook.enable();
	const result = Promise.all([1, promise]);
	hook.disable();
	console.log(initCount, ...(await result));
} else {
	const pending = Promise.withResolvers();
	const result = Promise.all([1, pending.promise]);
	let sawReaction = false;
	const hook = createHook({
		before() {
			if (executionAsyncResource() instanceof Promise) sawReaction = true;
		},
	});
	hook.enable();
	pending.resolve(2);
	await new Promise((resolve) =>
		queueMicrotask(() => {
			hook.disable();
			resolve();
		}),
	);
	console.log(sawReaction, ...(await result));
}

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
} else if (process.env.MAL_TEST_PROMISE_ALL === "late-hooks") {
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
} else {
	const inputs = [7];
	const result = Promise.all(
		process.env.MAL_TEST_PROMISE_ALL === "late-generic-hooks" ? new Set(inputs) : inputs,
	);
	const initialized = new Set();
	const events = [];
	let dependent;
	let reactionId;
	const hook = createHook({
		init(id, type) {
			if (type === "PROMISE") initialized.add(id);
		},
		before(id) {
			const resource = executionAsyncResource();
			if (!(resource instanceof Promise)) return;
			dependent = resource;
			reactionId = id;
			events.push("before");
		},
		promiseResolve(id) {
			if (id === reactionId) events.push("resolve");
		},
		after(id) {
			if (id === reactionId) events.push("after");
		},
	});
	hook.enable();
	queueMicrotask(() => {
		hook.disable();
		console.log(events.join(","), initialized.has(reactionId));
		dependent?.then((value) => console.log(value));
		result.then((values) => console.log(...values));
	});
}

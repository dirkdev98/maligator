import { createHook, executionAsyncResource } from "node:async_hooks";

const scenario = process.env.MAL_TEST_FIXED_ALL;

if (scenario === "ordered") {
	const pending = Promise.withResolvers();
	const events = [];
	const ready = Promise.resolve({ label: "ready" });
	queueMicrotask(() => events.push("before"));
	const result = Promise.all([pending.promise, ready, true]);
	queueMicrotask(() => {
		events.push("settle");
		pending.resolve("pending");
	});
	const [first, second, third] = await result;
	events.push(first, second.label, third);
	console.log(JSON.stringify(events));
} else if (scenario === "thenable") {
	const events = [];
	const item = {
		get then() {
			events.push("getter");
			return (resolve) => resolve(2);
		},
	};
	const [first, second] = await Promise.all([Promise.resolve(1), item]);
	console.log(JSON.stringify([events, first, second]));
} else if (scenario === "iterator") {
	const iterate = Array.prototype[Symbol.iterator];
	Array.prototype[Symbol.iterator] = function* () {
		yield this[1];
		yield this[0];
	};
	const result = Promise.all([Promise.resolve("left"), Promise.resolve("right")]);
	Array.prototype[Symbol.iterator] = iterate;
	console.log(JSON.stringify(await result));
} else if (scenario === "patched") {
	const all = Promise.all;
	Promise.all = function (values) {
		return [
			this === Promise,
			Array.isArray(values),
			Object.keys(values).join(","),
			values[1],
		];
	};
	const result = Promise.all([Promise.resolve("left"), "right"]);
	Promise.all = all;
	console.log(JSON.stringify(result));
} else if (scenario === "capture") {
	const all = Promise.all;
	function replace() {
		Promise.all = () => ["replacement"];
		return Promise.resolve("right");
	}
	const result = Promise.all([Promise.resolve("left"), replace()]);
	Promise.all = all;
	console.log(JSON.stringify(await result));
} else if (scenario === "race-pending") {
	const left = Promise.withResolvers();
	const right = Promise.withResolvers();
	const result = Promise.race([left.promise, right.promise]);
	queueMicrotask(() => right.resolve({ winner: "right" }));
	queueMicrotask(() => left.resolve({ winner: "left" }));
	console.log(JSON.stringify(await result));
} else if (scenario === "race-rejection") {
	const first = Promise.reject("first");
	const second = Promise.resolve("second");
	try {
		console.log(await Promise.race([first, second]));
	} catch (reason) {
		console.log("rejected", reason);
	}
} else if (scenario === "race-empty") {
	let state = "pending";
	Promise.race([]).then(
		() => {
			state = "fulfilled";
		},
		() => {
			state = "rejected";
		},
	);
	await new Promise((resolve) => setImmediate(resolve));
	console.log(state);
} else if (scenario === "race-thenable") {
	const slow = new Promise(() => {});
	const effects = [];
	const thenable = {
		get then() {
			effects.push("get");
			return (resolve) => {
				effects.push("call");
				resolve("thenable");
			};
		},
	};
	console.log(JSON.stringify([await Promise.race([slow, thenable]), effects]));
} else if (scenario === "race-capture-one" || scenario === "race-capture-two") {
	const race = Promise.race;
	const first = Promise.resolve("captured");
	const second = Promise.resolve("second");
	let evaluates = 0;
	function replace() {
		evaluates++;
		Promise.race = function (values) {
			return [this === Promise, Array.isArray(values), Object.keys(values).join(",")];
		};
		return first;
	}
	try {
		const result =
			scenario === "race-capture-one"
				? Promise.race([replace()])
				: Promise.race([replace(), second]);
		const later = Promise.race([first, second]);
		console.log(JSON.stringify([await result, evaluates, later]));
	} finally {
		Promise.race = race;
	}
} else if (scenario === "race-iterator") {
	const iterate = Array.prototype[Symbol.iterator];
	const left = Promise.resolve("left");
	const right = Promise.resolve("right");
	let calls = 0;
	function replaceIterator() {
		Array.prototype[Symbol.iterator] = function* () {
			calls++;
			yield this[1];
			yield this[0];
		};
		return left;
	}
	const result = Promise.race([replaceIterator(), right]);
	Array.prototype[Symbol.iterator] = iterate;
	console.log(JSON.stringify([await result, calls]));
} else if (scenario === "race-argument-hooks") {
	const left = Promise.resolve("left");
	const right = Promise.resolve("right");
	let inits = 0;
	const hook = createHook({
		init(_id, type) {
			if (type === "PROMISE") inits++;
		},
	});
	function enableHooks() {
		hook.enable();
		return left;
	}
	const result = Promise.race([enableHooks(), right]);
	hook.disable();
	console.log(JSON.stringify([await result, inits]));
} else if (scenario === "race-late-hooks") {
	const ready = Promise.resolve("ready");
	const canceled = new Promise(() => {});
	const result = Promise.race([ready, canceled]);
	const events = [];
	const initialized = new Set();
	let reaction;
	let reactionId;
	const hook = createHook({
		init(id, type) {
			if (type === "PROMISE") initialized.add(id);
		},
		before(id) {
			const resource = executionAsyncResource();
			if (!(resource instanceof Promise)) return;
			reaction = resource;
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
		console.log(JSON.stringify([events, initialized.has(reactionId)]));
		reaction?.then((value) => console.log(value));
		result.then((value) => console.log(value));
	});
}

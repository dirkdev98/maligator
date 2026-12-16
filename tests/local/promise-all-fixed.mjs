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
}
